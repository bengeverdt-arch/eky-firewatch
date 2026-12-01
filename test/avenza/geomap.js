// ── Offline map builder (TEST) ──
// Stitches public-domain USGS Topo tiles into one image around a point, then writes it out as
// (a) a geospatial PDF (ISO 32000 /Measure /GEO, WGS84 corners) and (b) a GeoTIFF (EPSG:3857).
// Both are meant to be opened in Avenza Maps. Runs in the browser — no server work.

const TILE_URL = (z, x, y) => `https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/${z}/${y}/${x}`;
const MERC_HALF = 20037508.342789244;   // half the Web Mercator world width, meters
const MAX_PX = 4096;                    // iOS Safari canvas limit is ~16.7M pixels; stay well under

const lonToX = (lon, N) => (lon + 180) / 360 * N;
const latToY = (lat, N) => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * N; };
const xToLon = (x, N) => x / N * 360 - 180;
const yToLat = (y, N) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / N))) * 180 / Math.PI;

async function fetchTile(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { mode: 'cors' });
      if (r.ok) return await createImageBitmap(await r.blob());
    } catch { /* retry */ }
  }
  return null;
}

// Build the stitched map. halfMi = half the box width in miles.
export async function buildMap({ lat, lon, halfMi = 1.5, z = 16, onProgress = () => {} }) {
  const N = 256 * 2 ** z;
  const mPerPx = (2 * MERC_HALF / N) * Math.cos(lat * Math.PI / 180);   // ground meters per pixel
  let half = Math.round(halfMi * 1609.344 / mPerPx);
  half = Math.min(half, MAX_PX / 2);
  const W = 2 * half, H = 2 * half;
  const x0 = Math.round(lonToX(lon, N)) - half;
  const y0 = Math.round(latToY(lat, N)) - half;

  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#e8e8e8'; ctx.fillRect(0, 0, W, H);

  const jobs = [];
  for (let ty = Math.floor(y0 / 256); ty <= Math.floor((y0 + H - 1) / 256); ty++)
    for (let tx = Math.floor(x0 / 256); tx <= Math.floor((x0 + W - 1) / 256); tx++) jobs.push({ tx, ty });

  let done = 0, missing = 0, next = 0;
  async function worker() {
    while (next < jobs.length) {
      const { tx, ty } = jobs[next++];
      const img = await fetchTile(TILE_URL(z, tx, ty));
      if (img) { ctx.drawImage(img, tx * 256 - x0, ty * 256 - y0); img.close?.(); } else missing++;
      onProgress(++done, jobs.length);
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));

  // Small corner label so it's obvious in Avenza which file this is
  const label = `TEST MAP · USGS Topo z${z} · ${new Date().toISOString().slice(0, 16).replace('T', ' ')}Z`;
  ctx.font = 'bold 22px sans-serif';
  const tw = ctx.measureText(label).width;
  ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.fillRect(8, H - 40, tw + 20, 32);
  ctx.fillStyle = '#b00000'; ctx.fillText(label, 18, H - 16);

  return {
    canvas, W, H, z, N, x0, y0, mPerPx, tiles: jobs.length, missing,
    bounds: { n: yToLat(y0, N), s: yToLat(y0 + H, N), w: xToLon(x0, N), e: xToLon(x0 + W, N) },
  };
}

// ── Vector overlays (roads, tracks, trails, streams) ──
// All public data, fetched as lines so they stay sharp at any zoom in Avenza.
const ARC = (base, lyr, fields, bb) => `${base}/${lyr}/query?where=1%3D1&geometry=${bb}&geometryType=esriGeometryEnvelope&inSR=4326` +
  `&spatialRel=esriSpatialRelIntersects&outFields=${fields}&returnGeometry=true&outSR=4326&f=geojson`;
const TIGER = 'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Transportation/MapServer';
const NHD = 'https://hydro.nationalmap.gov/arcgis/rest/services/nhd/MapServer';
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];

const getJSON = async (url, opt = {}) => { const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); };
const linesOf = gj => (gj.features || []).flatMap(f => {
  const g = f.geometry; if (!g) return [];
  return g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
});

// Returns [{ name, lines:[[ [lon,lat], ... ]], style }] in draw order (bottom first). Failed sources are skipped.
export async function fetchOverlays(bounds) {
  const { n, s, w, e } = bounds;
  const bb = `${w},${s},${e},${n}`;
  const osmQ = `[out:json][timeout:25];(` +
    `way["highway"~"^(track|path|bridleway)$"](${s},${w},${n},${e});` +
    `way["highway"="service"]["service"!~"parking_aisle|driveway|drive-through"](${s},${w},${n},${e});` +
    `);out geom;`;
  const osm = async () => {
    for (const u of OVERPASS) {
      try { return await getJSON(u, { method: 'POST', body: 'data=' + encodeURIComponent(osmQ), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }); }
      catch { /* try next mirror */ }
    }
    throw new Error('overpass down');
  };
  const [streams, local, sec, pri, rail, o] = await Promise.allSettled([
    getJSON(ARC(NHD, 6, 'gnis_name', bb)),
    getJSON(ARC(TIGER, 8, 'NAME,MTFCC', bb)),
    getJSON(ARC(TIGER, 6, 'NAME', bb)),
    getJSON(ARC(TIGER, 2, 'NAME', bb)),
    getJSON(ARC(TIGER, 9, 'NAME', bb)),
    osm(),
  ]);
  const ok = r => r.status === 'fulfilled' ? r.value : null;
  const osmWays = (ok(o)?.elements || []).filter(x => x.type === 'way' && x.geometry);
  const osmBy = test => osmWays.filter(x => test(x.tags || {})).map(x => x.geometry.map(p => [p.lon, p.lat]));
  const out = [
    { name: 'Streams (USGS)',      lines: ok(streams) && linesOf(ok(streams)), style: { rgb: [0.1, 0.45, 0.9], w: 1.3 } },
    { name: 'Railroads (Census)',  lines: ok(rail) && linesOf(ok(rail)),       style: { rgb: [0.15, 0.15, 0.15], w: 1.4, dash: [4, 3] } },
    { name: 'Roads (Census)',      lines: ok(local) && linesOf(ok(local)),     style: { rgb: [0.85, 0.2, 0.05], w: 1.6, halo: 3 } },
    { name: 'Highways (Census)',   lines: [...(ok(sec) ? linesOf(ok(sec)) : []), ...(ok(pri) ? linesOf(ok(pri)) : [])], style: { rgb: [0.75, 0, 0], w: 3, halo: 4.6 } },
    { name: 'Service roads (OSM)', lines: ok(o) && osmBy(t => t.highway === 'service'), style: { rgb: [0.95, 0.55, 0], w: 1.2, halo: 2.4 } },
    { name: 'Dirt tracks (OSM)',   lines: ok(o) && osmBy(t => t.highway === 'track'),   style: { rgb: [0.45, 0.25, 0.05], w: 1.8, dash: [5, 3], halo: 3.2 } },
    { name: 'Trails/paths (OSM)',  lines: ok(o) && osmBy(t => t.highway !== 'track' && t.highway !== 'service'), style: { rgb: [0.5, 0, 0.75], w: 1.3, dash: [1.5, 2.5], halo: 2.6 } },
  ].filter(l => l.lines && l.lines.length);
  out.failed = [['streams', streams], ['roads', local], ['highways', sec], ['OSM', o]].filter(([, r]) => r.status !== 'fulfilled').map(([k]) => k);
  return out;
}

// ── Geospatial PDF ──
// One page: topo JPEG + optional vector overlays, each in its own PDF layer (Avenza can toggle them).
// A /VP viewport with /Measure /GEO; GPTS are lat/lon of the 4 corners in WGS84.
// (The image is Web Mercator; treating it as linear in lat over a few miles is off by ~1 m.)
export async function makeGeoPdf(m, overlays = []) {
  const jpgBlob = await new Promise(r => m.canvas.toBlob(r, 'image/jpeg', 0.85));
  const jpg = new Uint8Array(await jpgBlob.arrayBuffer());
  const K = 0.5;                                              // points per pixel
  const PW = +(m.W * K).toFixed(2), PH = +(m.H * K).toFixed(2);
  const f = v => v.toFixed(8);
  const { n, s, w, e } = m.bounds;
  const wkt = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';
  const toPt = ([lon, lat]) => [(lonToX(lon, m.N) - m.x0) * K, PH - (latToY(lat, m.N) - m.y0) * K];
  const esc = t => t.replace(/[()\\]/g, '\\$&');

  // objects: 1 catalog, 2 pages, 3 page, 4 content, 5 image, 6 measure, 7 font, 8.. one OCG per layer
  const layerNames = ['USGS Topo', ...overlays.map(l => l.name)];
  const ocg = i => 8 + i;
  let c = `/OC /L0 BDC q ${PW} 0 0 ${PH} 0 0 cm /Im0 Do Q EMC\n1 J 1 j\n`;
  overlays.forEach((l, i) => {
    const paths = l.lines.map(line => {
      let d = '', last = null;
      line.forEach((p, k) => {
        const [x, y] = toPt(p);
        if (k && k < line.length - 1 && Math.abs(x - last[0]) < 0.4 && Math.abs(y - last[1]) < 0.4) return;
        d += `${x.toFixed(1)} ${y.toFixed(1)} ${k ? 'l' : 'm'}\n`; last = [x, y];
      });
      return d;
    }).join('');
    const st = l.style;
    c += `/OC /L${i + 1} BDC q\n`;
    if (st.halo) c += `1 1 1 RG ${st.halo} w [] 0 d\n${paths}S\n`;
    c += `${st.rgb.join(' ')} RG ${st.w} w [${(st.dash || []).join(' ')}] 0 d\n${paths}S\nQ EMC\n`;
  });
  // Legend (top-left)
  if (overlays.length) {
    const bh = 22 + overlays.length * 13, bw = 230;
    c += `q 1 1 1 rg 0.6 0.6 0.6 RG 0.5 w [] 0 d 6 ${PH - 6 - bh} ${bw} ${bh} re B\n`;
    overlays.forEach((l, i) => {
      const y = PH - 20 - i * 13, st = l.style;
      if (st.halo) c += `1 1 1 RG ${st.halo} w [] 0 d 12 ${y + 3} m 34 ${y + 3} l S\n`;
      c += `${st.rgb.join(' ')} RG ${st.w} w [${(st.dash || []).join(' ')}] 0 d 12 ${y + 3} m 34 ${y + 3} l S\n`;
      c += `BT /F1 8 Tf 0 0 0 rg 40 ${y} Td (${esc(l.name)}) Tj ET\n`;
    });
    c += `BT /F1 6 Tf 0.3 0.3 0.3 rg 12 ${PH - bh} Td (Roads: Census TIGER. Tracks/trails: OpenStreetMap contributors. Streams: USGS NHD.) Tj ET Q\n`;
  }
  const cz = await deflate(new TextEncoder().encode(c));

  const props = layerNames.map((_, i) => `/L${i} ${ocg(i)} 0 R`).join(' ');
  const refs = layerNames.map((_, i) => `${ocg(i)} 0 R`).join(' ');
  const objs = [
    `<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [${refs}] /D << /Order [${refs}] /ON [${refs}] >> >> >>`,
    `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Contents 4 0 R ` +
      `/Resources << /XObject << /Im0 5 0 R >> /Font << /F1 7 0 R >> /Properties << ${props} >> >> ` +
      `/VP [<< /Type /Viewport /Name (Map) /BBox [0 0 ${PW} ${PH}] /Measure 6 0 R >>] >>`,
    { dict: `<< /Length ${cz.length} /Filter /FlateDecode >>`, data: cz },
    { dict: `<< /Type /XObject /Subtype /Image /Width ${m.W} /Height ${m.H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>`, data: jpg },
    `<< /Type /Measure /Subtype /GEO /Bounds [0 0 0 1 1 1 1 0] /LPTS [0 0 0 1 1 1 1 0] ` +
      `/GPTS [${f(s)} ${f(w)} ${f(n)} ${f(w)} ${f(n)} ${f(e)} ${f(s)} ${f(e)}] ` +
      `/GCS << /Type /GEOGCS /EPSG 4326 /WKT (${wkt}) >> /PDU [/MI /SQMI /DEG] >>`,
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`,
    ...layerNames.map(nm => `<< /Type /OCG /Name (${esc(nm)}) >>`),
  ];
  const enc = new TextEncoder();
  const parts = []; const offsets = []; let len = 0;
  const push = b => { parts.push(b); len += b.length; };
  push(enc.encode('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n'));
  objs.forEach((o, i) => {
    offsets.push(len);
    if (typeof o === 'object') {
      push(enc.encode(`${i + 1} 0 obj\n${o.dict}\nstream\n`)); push(o.data); push(enc.encode('\nendstream\nendobj\n'));
    } else push(enc.encode(`${i + 1} 0 obj\n${o}\nendobj\n`));
  });
  const xref = len;
  let x = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach(o => { x += `${String(o).padStart(10, '0')} 00000 n \n`; });
  x += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  push(enc.encode(x));
  return new Blob(parts, { type: 'application/pdf' });
}

// ── GeoTIFF (EPSG:3857, deflate-compressed RGB strips) ──
async function deflate(bytes) {
  const cs = new CompressionStream('deflate');   // zlib format = TIFF compression 8
  const out = new Response(new Blob([bytes]).stream().pipeThrough(cs));
  return new Uint8Array(await out.arrayBuffer());
}

export async function makeGeoTiff(m) {
  const { W, H } = m;
  const rgba = m.canvas.getContext('2d').getImageData(0, 0, W, H).data;
  const ROWS = 64;
  const strips = [];
  for (let r = 0; r < H; r += ROWS) {
    const rows = Math.min(ROWS, H - r);
    const raw = new Uint8Array(W * rows * 3);
    for (let i = 0, p = r * W * 4; i < raw.length; i += 3, p += 4) { raw[i] = rgba[p]; raw[i + 1] = rgba[p + 1]; raw[i + 2] = rgba[p + 2]; }
    strips.push(await deflate(raw));
  }
  const res = 2 * MERC_HALF / m.N;                 // meters per pixel in projected units
  const X0 = m.x0 * res - MERC_HALF, Y0 = MERC_HALF - m.y0 * res;

  // tag: [id, type, values]  types: 3 SHORT, 4 LONG, 12 DOUBLE
  const tags = [
    [256, 4, [W]], [257, 4, [H]], [258, 3, [8, 8, 8]], [259, 3, [8]], [262, 3, [2]],
    [273, 4, strips.map(() => 0)], [277, 3, [3]], [278, 4, [ROWS]], [279, 4, strips.map(s => s.length)], [284, 3, [1]],
    [33550, 12, [res, res, 0]],
    [33922, 12, [0, 0, 0, X0, Y0, 0]],
    [34735, 3, [1, 1, 0, 4, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 3857, 3076, 0, 1, 9001]],
  ];
  const SZ = { 3: 2, 4: 4, 12: 8 };
  const ifdStart = 8, ifdLen = 2 + tags.length * 12 + 4;
  let extra = ifdStart + ifdLen;                    // out-of-line values go after the IFD
  const extraAt = tags.map(([, t, v]) => { const n = SZ[t] * v.length; if (n <= 4) return -1; const at = extra; extra += n + (n & 1); return at; });
  let dataAt = extra;
  const stripOffsets = strips.map(s => { const at = dataAt; dataAt += s.length; return at; });
  tags[5][2] = stripOffsets;

  const head = new DataView(new ArrayBuffer(extra));
  head.setUint16(0, 0x4949); head.setUint16(2, 42, true); head.setUint32(4, ifdStart, true);
  head.setUint16(ifdStart, tags.length, true);
  const put = (dv, at, t, v) => { if (t === 3) dv.setUint16(at, v, true); else if (t === 4) dv.setUint32(at, v, true); else dv.setFloat64(at, v, true); };
  tags.forEach(([id, t, v], i) => {
    const e = ifdStart + 2 + i * 12;
    head.setUint16(e, id, true); head.setUint16(e + 2, t, true); head.setUint32(e + 4, v.length, true);
    if (extraAt[i] < 0) v.forEach((x, k) => put(head, e + 8 + k * SZ[t], t, x));
    else { head.setUint32(e + 8, extraAt[i], true); v.forEach((x, k) => put(head, extraAt[i] + k * SZ[t], t, x)); }
  });
  head.setUint32(ifdStart + 2 + tags.length * 12, 0, true);
  return new Blob([head.buffer, ...strips], { type: 'image/tiff' });
}
