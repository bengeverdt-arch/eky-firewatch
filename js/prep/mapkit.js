// ── Offline map kit: one geospatial PDF per fire, for Avenza Maps ──
// Built on the phone at tap time:
//   USGS Topo tiles (public domain, JPEG) → embedded as-is, one PDF image per tile (no canvas →
//   no iOS canvas-size cap, no re-compression) + roads/trails/streams as vector lines + KDF's
//   blurred circle. Georeferenced with ISO 32000 /Measure /GEO (WGS84 corners).
// Proven on the user's iPhone (2026-12-01): Safari PDF viewer → Share → Avenza imports with location.

import { WORKER } from '../kdf/util.js';

export const MAP_Z = 16;      // USGS Topo max (z17 404s)
export const BOX_MI = 9;      // KDF blur radius is 5 km (6.2 mi across) + margin to drive in

const TILE_URL = (z, x, y) => `https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/${z}/${y}/${x}`;
const MERC_HALF = 20037508.342789244;
const lonToX = (lon, W) => (lon + 180) / 360 * W;
const latToY = (lat, W) => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * W; };
const xToLon = (x, W) => x / W * 360 - 180;
const yToLat = (y, W) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / W))) * 180 / Math.PI;

// Whole tiles covering a box of boxMi × boxMi centered on lat/lon. The page = the tile grid.
export function tileGrid(lat, lon, boxMi = BOX_MI, z = MAP_Z) {
  const W = 256 * 2 ** z;                                            // world width in pixels
  const mPerPx = (2 * MERC_HALF / W) * Math.cos(lat * Math.PI / 180);
  const half = boxMi / 2 * 1609.344 / mPerPx;
  const cx = lonToX(lon, W), cy = latToY(lat, W);
  const tx0 = Math.floor((cx - half) / 256), tx1 = Math.floor((cx + half) / 256);
  const ty0 = Math.floor((cy - half) / 256), ty1 = Math.floor((cy + half) / 256);
  const cols = tx1 - tx0 + 1, rows = ty1 - ty0 + 1;
  return {
    z, W, mPerPx, tx0, ty0, cols, rows, count: cols * rows,
    bounds: { n: yToLat(ty0 * 256, W), s: yToLat((ty1 + 1) * 256, W), w: xToLon(tx0 * 256, W), e: xToLon((tx1 + 1) * 256, W) },
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchTile(url, signal) {
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(400 * i);                                     // backoff: iOS fails fetches instantly while backgrounded
    try {
      const r = await fetch(url, { mode: 'cors', signal });
      if (r.ok) {
        const b = new Uint8Array(await r.arrayBuffer());
        if (b[0] === 0xFF && b[1] === 0xD8) return b;                 // JPEG only (PDF DCTDecode)
        return null;
      }
    } catch (e) { if (signal?.aborted) throw e; }
  }
  return null;
}

async function fetchTiles(g, onProgress, signal) {
  const jobs = [];
  for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) jobs.push({ r, c });
  let next = 0, done = 0;
  async function worker() {
    while (next < jobs.length) {
      const j = jobs[next++];
      j.bytes = await fetchTile(TILE_URL(g.z, g.tx0 + j.c, g.ty0 + j.r), signal);
      onProgress(++done, jobs.length);
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));

  // One slower second pass over whatever failed (screen lock, flaky cell)
  const retry = jobs.filter(j => !j.bytes);
  if (retry.length) {
    await sleep(1500);
    let k = 0, fixed = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (k < retry.length) {
        const j = retry[k++];
        j.bytes = await fetchTile(TILE_URL(g.z, g.tx0 + j.c, g.ty0 + j.r), signal);
        onProgress(jobs.length - retry.length + ++fixed, jobs.length, 'retry');
      }
    }));
  }
  return jobs;
}

// ── Roads / trails / streams ──
// Asked of our worker first (/mapdata: cached per fire box, retries flaky Overpass mirrors, no CORS
// trouble). If the worker route is missing or fails, go straight to the source.
const ARC_SRC = {
  nhd:   ['https://hydro.nationalmap.gov/arcgis/rest/services/nhd/MapServer/6', 'gnis_name'],
  roads: ['https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Transportation/MapServer/8', 'NAME,MTFCC'],
  sec:   ['https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Transportation/MapServer/6', 'NAME'],
  pri:   ['https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Transportation/MapServer/2', 'NAME'],
  rail:  ['https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Transportation/MapServer/9', 'NAME'],
};
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter'];
const OVERLAY_WAIT_MS = 60000;   // after the tiles finish, wait at most this long for roads/streams, then ship what arrived
const osmQuery = ([w, s, e, n]) => `[out:json][timeout:25];(` +
  `way["highway"~"^(track|path|bridleway)$"](${s},${w},${n},${e});` +
  `way["highway"="service"]["service"!~"parking_aisle|driveway|drive-through"](${s},${w},${n},${e});` +
  `);out geom;`;
const arcURL = (src, bb, offset) => `${ARC_SRC[src][0]}/query?where=1%3D1&geometry=${bb}&geometryType=esriGeometryEnvelope&inSR=4326` +
  `&spatialRel=esriSpatialRelIntersects&outFields=${ARC_SRC[src][1]}&returnGeometry=true&outSR=4326&geometryPrecision=5` +
  `&resultOffset=${offset}&f=geojson`;

const getJSON = async (url, opt = {}, ms = 30000) => {
  const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
};

async function getOne(src, bb, offset) {
  // Overpass reports overload/timeouts as 200 + "remark" with partial data → treat as failed
  const valid = d => d && (src === 'osm'
    ? Array.isArray(d.elements) && !/error|timed out|out of memory/i.test(d.remark || '')
    : Array.isArray(d.features));
  const relay = async () => {
    const d = await getJSON(`${WORKER}/mapdata?src=${src}&bbox=${bb}&offset=${offset}`, {}, 55000);
    if (!valid(d)) throw new Error('bad relay response');
    return d;
  };
  if (src === 'osm') {
    // Race the relay against the phone asking mirrors directly; first good answer wins.
    // (2026-12-01: mail.ru blocks Cloudflare's IPs but allows browsers with CORS; overpass-api.de
    //  406s browser user-agents — so it is relay-only.)
    const direct = u => getJSON(u, { method: 'POST', body: 'data=' + encodeURIComponent(osmQuery(bb.split(',').map(Number))),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, 40000)
      .then(d => { if (!valid(d)) throw new Error('bad'); return d; });
    try { return await Promise.any([relay(), ...OVERPASS.filter(u => !u.includes('overpass-api.de')).map(direct)]); }
    catch { throw new Error('OSM unavailable'); }
  }
  try { return await relay(); } catch { /* fall through to direct */ }
  const d = await getJSON(arcURL(src, bb, offset));
  if (!valid(d)) throw new Error('bad response');
  return d;
}

// ArcGIS caps rows per request (NHD: 2000) → page with resultOffset
async function getLayer(src, bb) {
  if (src === 'osm') return getOne(src, bb, 0);
  const features = [];
  for (let page = 0, off = 0; page < 6; page++) {
    const d = await getOne(src, bb, off);
    features.push(...d.features);
    const more = d.exceededTransferLimit || d.properties?.exceededTransferLimit;
    if (!more || !d.features.length) break;
    off += d.features.length;
  }
  return { features };
}

const linesOf = gj => (gj?.features || []).flatMap(f => {
  const g = f.geometry; if (!g) return [];
  return g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
});

// Starts every source now; the returned function waits (at most ms) and assembles what has arrived.
function startOverlays(bounds) {
  const { n, s, w, e } = bounds;
  const bb = [w, s, e, n].map(v => v.toFixed(5)).join(',');        // fixed → same URL per fire → worker cache hits
  const srcs = ['nhd', 'roads', 'sec', 'pri', 'rail', 'osm'];
  const res = srcs.map(() => null);                                  // null = still waiting
  const ps = srcs.map((s, k) => getLayer(s, bb).then(
    value => { res[k] = { status: 'fulfilled', value }; }, () => { res[k] = { status: 'rejected' }; }));
  // OSM (Overpass) is often overloaded: once USGS/Census are in, give it only 15 s more
  const coreThenGrace = Promise.all(ps.filter((_, k) => srcs[k] !== 'osm')).then(() => sleep(15000));
  return async ms => {
    await Promise.race([Promise.all(ps), sleep(ms), coreThenGrace]);
    return assembleOverlays(srcs, res.slice());
  };
}

// Widths are in page points (1 pt = 1 tile pixel). Draw order = bottom first.
function assembleOverlays(srcs, res) {
  const ok = k => { const r = res[srcs.indexOf(k)]; return r?.status === 'fulfilled' ? r.value : null; };
  const osmWays = (ok('osm')?.elements || []).filter(x => x.type === 'way' && x.geometry);
  const osmBy = test => osmWays.filter(x => test(x.tags || {})).map(x => x.geometry.map(p => [p.lon, p.lat]));
  const out = [
    { name: 'Streams (USGS)',      lines: linesOf(ok('nhd')),  style: { rgb: [0.1, 0.45, 0.9], w: 2.6 } },
    { name: 'Railroads (Census)',  lines: linesOf(ok('rail')), style: { rgb: [0.15, 0.15, 0.15], w: 2.8, dash: [8, 6] } },
    { name: 'Roads (Census)',      lines: linesOf(ok('roads')), style: { rgb: [0.85, 0.2, 0.05], w: 3.2, halo: 6 } },
    { name: 'Highways (Census)',   lines: [...linesOf(ok('sec')), ...linesOf(ok('pri'))], style: { rgb: [0.75, 0, 0], w: 6, halo: 9.2 } },
    { name: 'Service roads (OSM)', lines: osmBy(t => t.highway === 'service'), style: { rgb: [0.95, 0.55, 0], w: 2.4, halo: 4.8 } },
    { name: 'Dirt tracks (OSM)',   lines: osmBy(t => t.highway === 'track'),   style: { rgb: [0.45, 0.25, 0.05], w: 3.6, dash: [10, 6], halo: 6.4 } },
    { name: 'Trails/paths (OSM)',  lines: osmBy(t => t.highway !== 'track' && t.highway !== 'service'), style: { rgb: [0.5, 0, 0.75], w: 2.6, dash: [3, 5], halo: 5.2 } },
  ].filter(l => l.lines.length);
  out.failed = [['streams', 'nhd'], ['roads', 'roads'], ['highways', 'sec'], ['tracks/trails', 'osm']]
    .filter(([, k]) => res[srcs.indexOf(k)]?.status !== 'fulfilled').map(([label]) => label);
  return out;
}

// ── PDF writer ──
async function deflate(bytes) {
  const out = new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate')));
  return new Uint8Array(await out.arrayBuffer());
}
const ascii = t => String(t ?? '').replace(/[^\x20-\x7E]/g, '?');
const pdfStr = t => '(' + ascii(t).replace(/[()\\]/g, '\\$&') + ')';

function makePdf(g, tiles, overlays, fire) {
  const PW = g.cols * 256, PH = g.rows * 256;                      // 1 pt per tile pixel
  const x0 = g.tx0 * 256, y0 = g.ty0 * 256;
  const toPt = ([lon, lat]) => [lonToX(lon, g.W) - x0, PH - (latToY(lat, g.W) - y0)];
  const { n, s, w, e } = g.bounds;
  const f8 = v => v.toFixed(8);

  // Extra layer: KDF's blurred circle + its center
  const R = fire.radius || 5000, circle = [];
  for (let k = 0; k <= 96; k++) {
    const a = k / 96 * 2 * Math.PI;
    circle.push([fire.lon + R * Math.cos(a) / (111320 * Math.cos(fire.lat * Math.PI / 180)), fire.lat + R * Math.sin(a) / 110574]);
  }
  const layers = [...overlays, { name: 'KDF blurred area (fire is inside)', lines: [circle], style: { rgb: [0.85, 0, 0], w: 5, dash: [18, 10], halo: 9 }, center: true }];
  const layerNames = ['USGS Topo', ...layers.map(l => l.name)];

  let c = '/OC /L0 BDC\n';
  tiles.forEach((t, i) => {
    const X = t.c * 256, Y = PH - (t.r + 1) * 256;
    c += t.bytes ? `q 256 0 0 256 ${X} ${Y} cm /T${i} Do Q\n` : `q 0.9 0.9 0.9 rg ${X} ${Y} 256 256 re f Q\n`;
  });
  c += 'EMC\n1 J 1 j\n';
  layers.forEach((l, i) => {
    const paths = l.lines.map(line => {
      let d = '', last = null;
      line.forEach((p, k) => {
        const [x, y] = toPt(p);
        if (k && k < line.length - 1 && Math.abs(x - last[0]) < 0.8 && Math.abs(y - last[1]) < 0.8) return;
        d += `${x.toFixed(1)} ${y.toFixed(1)} ${k ? 'l' : 'm'}\n`; last = [x, y];
      });
      return d;
    }).join('');
    const st = l.style;
    c += `/OC /L${i + 1} BDC q\n`;
    if (st.halo) c += `1 1 1 RG ${st.halo} w [] 0 d\n${paths}S\n`;
    c += `${st.rgb.join(' ')} RG ${st.w} w [${(st.dash || []).join(' ')}] 0 d\n${paths}S\n`;
    if (l.center) {
      const [cx, cy] = toPt([fire.lon, fire.lat]);
      c += `[] 0 d 1 1 1 RG 8 w ${cx - 22} ${cy} m ${cx + 22} ${cy} l ${cx} ${cy - 22} m ${cx} ${cy + 22} l S\n` +
           `0.85 0 0 RG 4 w ${cx - 20} ${cy} m ${cx + 20} ${cy} l ${cx} ${cy - 20} m ${cx} ${cy + 20} l S\n`;
    }
    c += 'Q EMC\n';
  });

  // Title + legend (top-left), always on
  const built = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    .replace(/[  ]/g, ' ');                              // narrow no-break space before AM/PM → "?" in WinAnsi
  const head = [
    [`${ascii(fire.name).toUpperCase()}  #${ascii(fire.number)}`, 30, true],
    [`${ascii(fire.county || '')} County, KY  -  map built ${built}`, 16],
    [`Red dashed circle = KDF's blurred area. The fire is somewhere inside it, not at the cross.`, 16],
  ];
  const lh = 26, bw = 900, bh = 24 + head.length * 34 + layers.length * lh + 30;
  c += `q 1 1 1 rg 0.5 0.5 0.5 RG 1.5 w [] 0 d 12 ${PH - 12 - bh} ${bw} ${bh} re B\n`;
  let y = PH - 54;
  head.forEach(([t, sz, bold]) => { c += `BT /${bold ? 'F2' : 'F1'} ${sz} Tf ${bold ? '0.7 0 0' : '0 0 0'} rg 30 ${y} Td ${pdfStr(t)} Tj ET\n`; y -= 34; });
  layers.forEach(l => {
    const st = l.style;
    if (st.halo) c += `1 1 1 RG ${st.halo} w [] 0 d 30 ${y + 6} m 90 ${y + 6} l S\n`;
    c += `${st.rgb.join(' ')} RG ${st.w} w [${(st.dash || []).join(' ')}] 0 d 30 ${y + 6} m 90 ${y + 6} l S\n`;
    c += `BT /F1 16 Tf 0 0 0 rg 104 ${y} Td ${pdfStr(l.name)} Tj ET\n`;
    y -= lh;
  });
  c += `BT /F1 12 Tf 0.3 0.3 0.3 rg 30 ${y + 4} Td (Topo: USGS. Roads: Census TIGER. Tracks/trails: OpenStreetMap contributors. Streams: USGS NHD.) Tj ET Q\n`;

  return { c, PW, PH, layerNames, f8, bounds: { n, s, w, e } };
}

async function writePdf(g, tiles, overlays, fire) {
  const { c, PW, PH, layerNames, f8, bounds: { n, s, w, e } } = makePdf(g, tiles, overlays, fire);
  const cz = await deflate(new TextEncoder().encode(c));
  const wkt = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';

  // 1 catalog · 2 pages · 3 page · 4 content · 5 measure · 6 font · 7 bold font · 8 info · OCGs · tile images
  const OCG0 = 9, IMG0 = OCG0 + layerNames.length;
  const props = layerNames.map((_, i) => `/L${i} ${OCG0 + i} 0 R`).join(' ');
  const refs = layerNames.map((_, i) => `${OCG0 + i} 0 R`).join(' ');
  let nextObj = IMG0;                                                // object numbers only for tiles that exist
  tiles.forEach(t => { t.obj = t.bytes ? nextObj++ : 0; });
  const xobj = tiles.map((t, i) => t.bytes ? `/T${i} ${t.obj} 0 R` : '').join(' ');
  const objs = [
    `<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [${refs}] /D << /Order [${refs}] /ON [${refs}] >> >> >>`,
    `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Contents 4 0 R ` +
      `/Resources << /XObject << ${xobj} >> /Font << /F1 6 0 R /F2 7 0 R >> /Properties << ${props} >> >> ` +
      `/VP [<< /Type /Viewport /Name (Map) /BBox [0 0 ${PW} ${PH}] /Measure 5 0 R >>] >>`,
    { dict: `<< /Length ${cz.length} /Filter /FlateDecode >>`, data: cz },
    `<< /Type /Measure /Subtype /GEO /Bounds [0 0 0 1 1 1 1 0] /LPTS [0 0 0 1 1 1 1 0] ` +
      `/GPTS [${f8(s)} ${f8(w)} ${f8(n)} ${f8(w)} ${f8(n)} ${f8(e)} ${f8(s)} ${f8(e)}] ` +
      `/GCS << /Type /GEOGCS /EPSG 4326 /WKT (${wkt}) >> /PDU [/MI /SQMI /DEG] >>`,
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`,
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>`,
    `<< /Title ${pdfStr(`${fire.name} #${fire.number} - fire map`)} /Creator (EKY Fire Radar) /Producer (EKY Fire Radar mapkit) >>`,
    ...layerNames.map(nm => `<< /Type /OCG /Name ${pdfStr(nm)} >>`),
    ...tiles.filter(t => t.bytes).map(t =>
      ({ dict: `<< /Type /XObject /Subtype /Image /Width 256 /Height 256 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${t.bytes.length} >>`, data: t.bytes })),
  ];
  const enc = new TextEncoder();
  const parts = [], offsets = []; let len = 0;
  const push = b => { parts.push(b); len += b.length; };
  push(enc.encode('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n'));
  objs.forEach((o, i) => {
    offsets.push(len);
    if (typeof o === 'object') { push(enc.encode(`${i + 1} 0 obj\n${o.dict}\nstream\n`)); push(o.data); push(enc.encode('\nendstream\nendobj\n')); }
    else push(enc.encode(`${i + 1} 0 obj\n${o}\nendobj\n`));
  });
  const xref = len;
  let x = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach(o => { x += `${String(o).padStart(10, '0')} 00000 n \n`; });
  x += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 8 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  push(enc.encode(x));
  return new Blob(parts, { type: 'application/pdf' });
}

export const mapFileName = fire =>
  `${ascii(fire.name).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'Fire'}-${ascii(fire.number)}.pdf`;

// fire: { name, number, county, lat, lon, radius }  (lat/lon = KDF's blurred center)
// onProgress({ stage, done, total })  →  { file, sizeMB, missing, failed:[layer labels], secs }
export async function buildFireMap(fire, { onProgress = () => {}, signal } = {}) {
  const t0 = performance.now();
  const g = tileGrid(fire.lat, fire.lon);
  const overlaysWithin = startOverlays(g.bounds);                   // in parallel with tiles
  const tiles = await fetchTiles(g, (done, total, pass) => onProgress({ stage: pass || 'tiles', done, total }), signal);
  const missing = tiles.filter(t => !t.bytes).length;
  if (missing > tiles.length * 0.25) throw new Error(`USGS map server not answering (${missing}/${tiles.length} pieces missing)`);
  onProgress({ stage: 'overlays' });
  const overlays = await overlaysWithin(OVERLAY_WAIT_MS);
  onProgress({ stage: 'pdf' });
  const blob = await writePdf(g, tiles, overlays, fire);
  const file = new File([blob], mapFileName(fire), { type: 'application/pdf' });
  return { file, sizeMB: blob.size / 1048576, missing, failed: overlays.failed, secs: (performance.now() - t0) / 1000 };
}
