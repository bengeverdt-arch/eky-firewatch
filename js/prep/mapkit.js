// ── Offline map kit: one geospatial PDF per fire, for Avenza Maps ──
// Built on the phone at tap time:
//   USGS Topo tiles (public domain, JPEG) → embedded as-is, one PDF image per tile (no canvas →
//   no iOS canvas-size cap, no re-compression) + roads/trails/streams as vector lines + KDF's
//   blurred circle + steep-slope shading (worked out on the phone from AWS Terrain Tiles = USGS 3DEP
//   elevation) + place and stream names (USGS GNIS / NHD).
//   Georeferenced with ISO 32000 /Measure /GEO (WGS84 corners).
//   Same build also writes a KML of the vector layers (Avenza flattens PDF layers; KML imports
//   as features you can hide/show and tap).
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
const GNIS = 'https://carto.nationalmap.gov/arcgis/rest/services/geonames/MapServer/5';   // Landforms: valleys, summits, gaps, ridges…
// Elevation: AWS Terrain Tiles ("terrarium" PNG, open data, CORS *; US = USGS 3DEP). z13 ≈ 15 m pixels —
// checked 2026-12-02 against USGS's own server-side slope: >45 % share 44.6 vs 44.7 %.
// (USGS's ImageServer slope took 90 s / 504'd for a 9 mi box → not usable from a phone.)
const DEM_Z = 13;
const DEM_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const SLOPE_COL = [null, [255, 225, 0, 38], [225, 60, 0, 52]];    // r g b alpha(0-255): 30–45 % faint yellow, >45 % light orange-red (EKY: ~45 % of ground is >45 %)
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

// Both signals (Safari < 17.4 has no AbortSignal.any)
function anySignal(...sigs) {
  if (AbortSignal.any) return AbortSignal.any(sigs);
  const c = new AbortController();
  for (const x of sigs) { if (x.aborted) { c.abort(x.reason); break; } x.addEventListener('abort', () => c.abort(x.reason), { once: true }); }
  return c.signal;
}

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
  if (src === 'gnis') {                                              // straight from USGS (CORS *), small answer
    const d = await getJSON(`${GNIS}/query?where=1%3D1&geometry=${bb}&geometryType=esriGeometryEnvelope&inSR=4326` +
      `&spatialRel=esriSpatialRelIntersects&outFields=gaz_name,gaz_featureclass&returnGeometry=true&outSR=4326&f=geojson`, {}, 30000);
    if (!Array.isArray(d.features)) throw new Error('bad response');
    return d;
  }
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

// GeoJSON lines → { lines: [[lon,lat]…], names: [name per line] }
const featsOf = (gj, prop) => {
  const lines = [], names = [];
  for (const f of gj?.features || []) {
    const g = f.geometry; if (!g) continue;
    const parts = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    const nm = prop ? String(f.properties?.[prop] || '').trim() : '';
    for (const p of parts) { lines.push(p); names.push(nm); }
  }
  return { lines, names };
};
const joinFeats = (...fs) => ({ lines: fs.flatMap(f => f.lines), names: fs.flatMap(f => f.names) });

// PNG → raw pixels without a canvas. Safari's fingerprint protection can add noise to canvas
// read-back (getImageData); elevation is R×256 m, so ±1 of noise = 256 m cliffs everywhere.
// Handles what terrarium tiles use: 8-bit RGB / RGBA, not interlaced.
async function decodePng(buf) {
  const u = new Uint8Array(buf), dv = new DataView(buf);
  if (u[0] !== 0x89 || u[1] !== 0x50) throw new Error('not png');
  let w = 0, h = 0, ct = 0, idat = [], o = 8;
  while (o < u.length) {
    const len = dv.getUint32(o), type = String.fromCharCode(u[o + 4], u[o + 5], u[o + 6], u[o + 7]);
    if (type === 'IHDR') {
      w = dv.getUint32(o + 8); h = dv.getUint32(o + 12); ct = u[o + 17];
      if (u[o + 16] !== 8 || (ct !== 2 && ct !== 6) || u[o + 20] !== 0) throw new Error('png format');
    } else if (type === 'IDAT') idat.push(u.subarray(o + 8, o + 8 + len));
    else if (type === 'IEND') break;
    o += 12 + len;
  }
  const raw = new Uint8Array(await new Response(new Blob(idat).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  const bpp = ct === 6 ? 4 : 3, stride = w * bpp, out = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride, up = row - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x], A = x >= bpp ? out[row + x - bpp] : 0, B = y ? out[up + x] : 0, C = x >= bpp && y ? out[up + x - bpp] : 0;
      let p;
      if (f === 0) p = 0; else if (f === 1) p = A; else if (f === 2) p = B; else if (f === 3) p = (A + B) >> 1;
      else { const q = A + B - C, pa = Math.abs(q - A), pb = Math.abs(q - B), pc = Math.abs(q - C); p = pa <= pb && pa <= pc ? A : pb <= pc ? B : C; }
      out[row + x] = (v + p) & 255;
    }
  }
  return { w, h, bpp, px: out };
}

// Steep-slope shading: one image over the whole page, on the same Web-Mercator grid as the topo
// tiles (z13 pixel = 8 × 8 page points). Slope = Horn's method on the elevation, in percent.
async function fetchSlope(g, signal) {
  const sh = g.z - DEM_Z, k = 2 ** sh;                               // z16 → z13: 8 topo px per DEM px
  const X0 = g.tx0 >> sh, X1 = (g.tx0 + g.cols - 1) >> sh, Y0 = g.ty0 >> sh, Y1 = (g.ty0 + g.rows - 1) >> sh;
  const MW = (X1 - X0 + 1) * 256, MH = (Y1 - Y0 + 1) * 256;
  const elev = new Float32Array(MW * MH);
  const jobs = [];
  for (let y = Y0; y <= Y1; y++) for (let x = X0; x <= X1; x++) jobs.push({ x, y });
  let next = 0, bad = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < jobs.length) {
      const j = jobs[next++];
      let ok = false;
      for (let i = 0; i < 3 && !ok; i++) {
        if (i) await sleep(500 * i);
        if (signal.aborted) throw signal.reason;
        try {
          const r = await fetch(DEM_URL(DEM_Z, j.x, j.y), { mode: 'cors', signal: anySignal(signal, AbortSignal.timeout(30000)) });
          if (!r.ok) continue;
          const t = await decodePng(await r.arrayBuffer());
          if (t.w !== 256 || t.h !== 256) continue;
          const ox0 = (j.x - X0) * 256, oy0 = (j.y - Y0) * 256;
          for (let yy = 0; yy < 256; yy++) for (let xx = 0; xx < 256; xx++) {
            const q = (yy * 256 + xx) * t.bpp;
            elev[(oy0 + yy) * MW + ox0 + xx] = t.px[q] * 256 + t.px[q + 1] + t.px[q + 2] / 256 - 32768;
          }
          ok = true;
        } catch (e) { if (signal.aborted) throw e; }
      }
      if (!ok) bad++;
    }
  }));
  if (bad) return null;                                              // a hole would read as flat ground — skip the layer
  for (let i = 0; i < elev.length; i += 97) if (!(elev[i] > -100 && elev[i] < 2100)) return null;   // KY: 79–1263 m → junk data

  // Output = exactly the page's box: topo px (tx0*256 …) / k
  const w = g.cols * 256 / k, h = g.rows * 256 / k;
  const ox = g.tx0 * 256 / k - X0 * 256, oy = g.ty0 * 256 / k - Y0 * 256;
  const W13 = 256 * 2 ** DEM_Z, mPerDeg = 2 * Math.PI * 6378137 / W13;
  const E = (x, y) => elev[Math.min(MH - 1, Math.max(0, y)) * MW + Math.min(MW - 1, Math.max(0, x))];
  const n = w * h, rgb = new Uint8Array(n * 3), alpha = new Uint8Array(n);
  let steep = 0;
  for (let yy = 0; yy < h; yy++) {
    const my = oy + yy, gy = Y0 * 256 + my;                          // global z13 pixel row
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (gy + 0.5) / W13)));
    const d8 = 8 * mPerDeg * Math.cos(lat);                          // ground size of one pixel × 8 (Horn)
    for (let xx = 0; xx < w; xx++) {
      const mx = ox + xx;
      const a = E(mx - 1, my - 1), b = E(mx, my - 1), c = E(mx + 1, my - 1), d = E(mx - 1, my), f = E(mx + 1, my),
            gg = E(mx - 1, my + 1), hh = E(mx, my + 1), ii = E(mx + 1, my + 1);
      const dzdx = ((c + 2 * f + ii) - (a + 2 * d + gg)) / d8, dzdy = ((gg + 2 * hh + ii) - (a + 2 * b + c)) / d8;
      const pct = Math.hypot(dzdx, dzdy) * 100;
      const cls = pct >= 45 ? 2 : pct >= 30 ? 1 : 0;
      if (!cls) continue;
      const o = yy * w + xx, col = SLOPE_COL[cls];
      rgb[o * 3] = col[0]; rgb[o * 3 + 1] = col[1]; rgb[o * 3 + 2] = col[2]; alpha[o] = col[3]; steep++;
    }
  }
  return { w, h, steep: steep / n, rgb: await deflate(rgb), alpha: await deflate(alpha) };
}

// Starts every source now; the returned function waits (at most ms) and assembles what has arrived.
function startOverlays(bounds) {
  const { n, s, w, e } = bounds;
  const bb = [w, s, e, n].map(v => v.toFixed(5)).join(',');        // fixed → same URL per fire → worker cache hits
  const srcs = ['nhd', 'roads', 'sec', 'pri', 'rail', 'gnis', 'osm'];
  const res = srcs.map(() => null);                                  // null = still waiting
  const ps = srcs.map((s, k) => getLayer(s, bb).then(
    value => { res[k] = { status: 'fulfilled', value }; }, () => { res[k] = { status: 'rejected' }; }));
  // OSM (Overpass) is often overloaded: once USGS/Census are in, give it only 25 s more
  const coreThenGrace = Promise.all(ps.filter((_, k) => srcs[k] !== 'osm')).then(() => sleep(25000));
  return async ms => {
    await Promise.race([Promise.all(ps), sleep(ms), coreThenGrace]);
    return assembleOverlays(srcs, res.slice());
  };
}

// Widths are in page points (1 pt = 1 tile pixel). Draw order = bottom first.
function assembleOverlays(srcs, res) {
  const ok = k => { const r = res[srcs.indexOf(k)]; return r?.status === 'fulfilled' ? r.value : null; };
  const osmWays = (ok('osm')?.elements || []).filter(x => x.type === 'way' && x.geometry);
  const osmBy = test => {
    const ws = osmWays.filter(x => test(x.tags || {}));
    return { lines: ws.map(x => x.geometry.map(p => [p.lon, p.lat])), names: ws.map(x => String(x.tags?.name || '').trim()) };
  };
  const out = [
    { name: 'Streams (USGS)',      ...featsOf(ok('nhd'), 'gnis_name'), style: { rgb: [0.1, 0.45, 0.9], w: 2.6 } },
    { name: 'Railroads (Census)',  ...featsOf(ok('rail'), 'NAME'), style: { rgb: [0.15, 0.15, 0.15], w: 2.8, dash: [8, 6] } },
    { name: 'Roads (Census)',      ...featsOf(ok('roads'), 'NAME'), style: { rgb: [0.85, 0.2, 0.05], w: 3.2, halo: 6 } },
    { name: 'Highways (Census)',   ...joinFeats(featsOf(ok('sec'), 'NAME'), featsOf(ok('pri'), 'NAME')), style: { rgb: [0.75, 0, 0], w: 6, halo: 9.2 } },
    { name: 'Service roads (OSM)', ...osmBy(t => t.highway === 'service'), style: { rgb: [0.95, 0.55, 0], w: 2.4, halo: 4.8 } },
    { name: 'Dirt tracks (OSM)',   ...osmBy(t => t.highway === 'track'),   style: { rgb: [0.45, 0.25, 0.05], w: 3.6, dash: [10, 6], halo: 6.4 } },
    { name: 'Trails/paths (OSM)',  ...osmBy(t => t.highway !== 'track' && t.highway !== 'service'), style: { rgb: [0.5, 0, 0.75], w: 2.6, dash: [3, 5], halo: 5.2 } },
  ].filter(l => l.lines.length);
  // Named landforms (GNIS). Several points for one name (e.g. a holler's mouth + head) → label the middle.
  out.places = (ok('gnis')?.features || []).map(f => {
    const g = f.geometry, pts = g?.type === 'MultiPoint' ? g.coordinates : g?.type === 'Point' ? [g.coordinates] : [];
    const name = String(f.properties?.gaz_name || '').trim();
    if (!pts.length || !name) return null;
    return { name, cls: f.properties?.gaz_featureclass || '', at: [pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length] };
  }).filter(Boolean);
  out.failed = [['streams', 'nhd'], ['roads', 'roads'], ['highways', 'sec'], ['tracks/trails', 'osm'], ['place names', 'gnis']]
    .filter(([, k]) => res[srcs.indexOf(k)]?.status !== 'fulfilled').map(([label]) => label);
  return out;
}

// ── Labels ──
const textW = (t, sz) => ascii(t).length * sz * 0.58;                // Helvetica-Bold average width
// Position along a polyline (page points)
function pointAt(pts, d) {
  for (let j = 1; j < pts.length; j++) {
    const L = Math.hypot(pts[j][0] - pts[j - 1][0], pts[j][1] - pts[j - 1][1]);
    if (d <= L || j === pts.length - 1) {
      const t = L ? Math.min(1, Math.max(0, d / L)) : 0;
      return [pts[j - 1][0] + (pts[j][0] - pts[j - 1][0]) * t, pts[j - 1][1] + (pts[j][1] - pts[j - 1][1]) * t];
    }
    d -= L;
  }
  return pts[0];
}
// Stream names along their lines: up to 4 per name, ≥ ~3 mi apart, never on top of another label
function streamLabels(lay, toPt, keepOut, sz) {
  const by = new Map();
  lay.lines.forEach((ln, k) => {
    const nm = lay.names[k]; if (!nm || ln.length < 2) return;
    const pts = ln.map(toPt); let L = 0;
    for (let j = 1; j < pts.length; j++) L += Math.hypot(pts[j][0] - pts[j - 1][0], pts[j][1] - pts[j - 1][1]);
    if (!by.has(nm)) by.set(nm, []);
    by.get(nm).push({ pts, L });
  });
  const longest = segs => segs.reduce((a, x) => Math.max(a, x.L), 0);
  const placed = [];
  for (const [nm, segs] of [...by].sort((a, b) => longest(b[1]) - longest(a[1]))) {   // big creeks get first pick
    const w = textW(nm, sz), mine = [];
    for (const sg of segs.sort((a, b) => b.L - a.L)) {
      if (sg.L < w * 1.15 || mine.length >= 4) break;
      const at = pointAt(sg.pts, sg.L / 2), p1 = pointAt(sg.pts, (sg.L - w) / 2), p2 = pointAt(sg.pts, (sg.L + w) / 2);
      if (keepOut(at, w)) continue;
      if (mine.some(m => Math.hypot(m.x - at[0], m.y - at[1]) < 2600)) continue;
      if (placed.some(m => Math.hypot(m.x - at[0], m.y - at[1]) < (m.w + w) / 2 * 0.6 + sz)) continue;
      let a = Math.atan2(p2[1] - p1[1], p2[0] - p1[0]);
      if (a > Math.PI / 2) a -= Math.PI;
      if (a < -Math.PI / 2) a += Math.PI;                             // never upside down
      const lb = { x: at[0], y: at[1], a, text: nm, w, off: sz * 0.75 };   // sits just above the line
      mine.push(lb); placed.push(lb);
    }
  }
  return placed;
}
// One label: white outline, then the color. a = angle (radians), off = shift "up" from the anchor.
function labelOps(lb, font, sz, rgb) {
  const t = pdfStr(lb.text), cs = Math.cos(lb.a || 0), sn = Math.sin(lb.a || 0), w = textW(lb.text, sz);
  const ax = lb.x - sn * (lb.off || 0), ay = lb.y + cs * (lb.off || 0);
  const dx = lb.left ? 0 : w / 2;                                    // left = text starts at the anchor
  const ox = ax - cs * dx + sn * sz * 0.35, oy = ay - sn * dx - cs * sz * 0.35;
  const tm = `${cs.toFixed(4)} ${sn.toFixed(4)} ${(-sn).toFixed(4)} ${cs.toFixed(4)} ${ox.toFixed(1)} ${oy.toFixed(1)} Tm`;
  return `BT /${font} ${sz} Tf ${tm} 1 Tr 1 1 1 RG ${(sz * 0.24).toFixed(1)} w ${t} Tj ET\n` +
         `BT /${font} ${sz} Tf ${tm} 0 Tr ${rgb.join(' ')} rg ${t} Tj ET\n`;
}

// ── KML of the vector layers (Avenza imports it into the fire's map as real features) ──
const xmlEsc = t => String(t).replace(/[<>&'"]/g, ch => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[ch]));
const kmlCol = rgb => 'ff' + rgb.slice().reverse().map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
const kmlCoords = line => line.map(p => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(' ');
function makeKml(fire, overlays, circle) {
  const styles = overlays.map((l, i) =>
    `<Style id="s${i}"><LineStyle><color>${kmlCol(l.style.rgb)}</color><width>${Math.max(2, Math.round(l.style.w * 0.8))}</width></LineStyle></Style>`);
  const folders = overlays.map((l, i) => `<Folder><name>${xmlEsc(l.name)}</name>` + l.lines.map((ln, k) =>
    `<Placemark>${l.names[k] ? `<name>${xmlEsc(l.names[k])}</name>` : ''}<styleUrl>#s${i}</styleUrl><LineString><coordinates>${kmlCoords(ln)}</coordinates></LineString></Placemark>`).join('') + '</Folder>');
  const places = (overlays.places || []).map(p =>
    `<Placemark><name>${xmlEsc(p.name)}</name><description>${xmlEsc(p.cls)} (USGS name)</description><styleUrl>#pl</styleUrl><Point><coordinates>${p.at[0].toFixed(5)},${p.at[1].toFixed(5)}</coordinates></Point></Placemark>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${xmlEsc(`${fire.name} #${fire.number} - layers`)}</name>
<description>EKY Fire Radar. Roads: Census TIGER. Tracks/trails: OpenStreetMap contributors. Streams and names: USGS.</description>
${styles.join('\n')}
<Style id="kdf"><LineStyle><color>${kmlCol([0.85, 0, 0])}</color><width>4</width></LineStyle></Style>
<Style id="pl"><IconStyle><color>ff00468c</color><scale>0.8</scale></IconStyle><LabelStyle><color>ff00468c</color></LabelStyle></Style>
<Folder><name>KDF blurred area (fire is inside)</name>
<Placemark><name>KDF blurred area - fire is somewhere inside</name><styleUrl>#kdf</styleUrl><LineString><coordinates>${kmlCoords(circle)}</coordinates></LineString></Placemark>
<Placemark><name>KDF circle center (NOT the fire)</name><Point><coordinates>${fire.lon.toFixed(5)},${fire.lat.toFixed(5)}</coordinates></Point></Placemark>
</Folder>
${places ? `<Folder><name>Place names (USGS)</name>${places}</Folder>` : ''}
${folders.join('\n')}
</Document></kml>
`;
}

// ── PDF writer ──
async function deflate(bytes) {
  const out = new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate')));
  return new Uint8Array(await out.arrayBuffer());
}
const ascii = t => String(t ?? '').replace(/[^\x20-\x7E]/g, '?');
const pdfStr = t => '(' + ascii(t).replace(/[()\\]/g, '\\$&') + ')';

function kdfCircle(fire) {
  const R = fire.radius || 5000, circle = [];
  for (let k = 0; k <= 96; k++) {
    const a = k / 96 * 2 * Math.PI;
    circle.push([fire.lon + R * Math.cos(a) / (111320 * Math.cos(fire.lat * Math.PI / 180)), fire.lat + R * Math.sin(a) / 110574]);
  }
  return circle;
}

const STREAM_SZ = 17, PLACE_SZ = 20;
const STREAM_RGB = [0.05, 0.3, 0.75], PLACE_RGB = [0.45, 0.22, 0];

function makePdf(g, tiles, overlays, fire, slope) {
  const PW = g.cols * 256, PH = g.rows * 256;                      // 1 pt per tile pixel
  const x0 = g.tx0 * 256, y0 = g.ty0 * 256;
  const toPt = ([lon, lat]) => [lonToX(lon, g.W) - x0, PH - (latToY(lat, g.W) - y0)];
  const { n, s, w, e } = g.bounds;
  const f8 = v => v.toFixed(8);

  // Extra layer: KDF's blurred circle + its center
  const circle = kdfCircle(fire);
  const layers = [...overlays, { name: 'KDF blurred area (fire is inside)', lines: [circle], style: { rgb: [0.85, 0, 0], w: 5, dash: [18, 10], halo: 9 }, center: true }];

  // Names: keep them off the legend box (top-left) and the page edge
  const legendH = 24 + 3 * 34 + (layers.length + 4) * 26 + 30;
  const keepOut = ([x, y], w) => x < 40 + w / 2 || y < 40 || x > PW - 40 - w / 2 || y > PH - 40 ||
    (x - w / 2 < 12 + 900 + 20 && y > PH - 12 - legendH - 30);
  const streamLay = overlays.find(l => l.name.startsWith('Streams'));
  const sLabels = streamLay ? streamLabels(streamLay, toPt, keepOut, STREAM_SZ) : [];
  const pLabels = (overlays.places || []).map(p => {
    const [x, y] = toPt(p.at), mark = p.cls !== 'Valley';             // hollers: name only; knobs/gaps/ridges: a mark + name
    return { x: mark ? x + 12 : x, y, text: p.name, w: textW(p.name, PLACE_SZ), mark, px: x, py: y, left: mark, cls: p.cls };
  }).filter(l => !keepOut([l.left ? l.x + l.w / 2 : l.x, l.y], l.w));
  {                                                                   // drop names that would sit on another name
    const taken = sLabels.map(b => ({ cx: b.x, cy: b.y, w: b.w }));
    for (let k = pLabels.length - 1; k >= 0; k--) {
      const l = pLabels[k], cx = l.left ? l.x + l.w / 2 : l.x;
      if (taken.some(t => Math.abs(t.cx - cx) < (t.w + l.w) / 2 && Math.abs(t.cy - l.y) < PLACE_SZ * 1.4)) pLabels.splice(k, 1);
      else taken.push({ cx, cy: l.y, w: l.w });
    }
  }
  const labelLayers = [
    ...(sLabels.length ? [{ name: 'Stream names (USGS)', labels: sLabels, font: 'F3', sz: STREAM_SZ, rgb: STREAM_RGB }] : []),
    ...(pLabels.length ? [{ name: 'Hollers, knobs, gaps (USGS names)', labels: pLabels, font: 'F2', sz: PLACE_SZ, rgb: PLACE_RGB }] : []),
  ];
  const layerNames = ['USGS Topo', ...(slope ? ['Steep ground (USGS 3DEP)'] : []), ...layers.map(l => l.name), ...labelLayers.map(l => l.name)];
  let oc = 1;                                                        // next optional-content layer number

  let c = '/OC /L0 BDC\n';
  tiles.forEach((t, i) => {
    const X = t.c * 256, Y = PH - (t.r + 1) * 256;
    c += t.bytes ? `q 256 0 0 256 ${X} ${Y} cm /T${i} Do Q\n` : `q 0.9 0.9 0.9 rg ${X} ${Y} 256 256 re f Q\n`;
  });
  c += 'EMC\n1 J 1 j\n';
  if (slope) c += `/OC /L${oc++} BDC q ${PW} 0 0 ${PH} 0 0 cm /SL Do Q EMC\n`;
  layers.forEach(l => {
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
    c += `/OC /L${oc++} BDC q\n`;
    if (st.halo) c += `1 1 1 RG ${st.halo} w [] 0 d\n${paths}S\n`;
    c += `${st.rgb.join(' ')} RG ${st.w} w [${(st.dash || []).join(' ')}] 0 d\n${paths}S\n`;
    if (l.center) {
      const [cx, cy] = toPt([fire.lon, fire.lat]);
      c += `[] 0 d 1 1 1 RG 8 w ${cx - 22} ${cy} m ${cx + 22} ${cy} l ${cx} ${cy - 22} m ${cx} ${cy + 22} l S\n` +
           `0.85 0 0 RG 4 w ${cx - 20} ${cy} m ${cx + 20} ${cy} l ${cx} ${cy - 20} m ${cx} ${cy + 20} l S\n`;
    }
    c += 'Q EMC\n';
  });
  labelLayers.forEach(l => {
    c += `/OC /L${oc++} BDC q [] 0 d\n`;
    for (const lb of l.labels) {
      if (lb.mark) c += lb.cls === 'Summit'
        ? `1 1 1 RG 2.5 w ${l.rgb.join(' ')} rg ${lb.px - 7} ${lb.py - 5} m ${lb.px + 7} ${lb.py - 5} l ${lb.px} ${lb.py + 7} l h B\n`
        : `1 1 1 RG 2.5 w ${l.rgb.join(' ')} rg ${lb.px - 5} ${lb.py - 5} 10 10 re B\n`;
      c += labelOps(lb, l.font, l.sz, l.rgb);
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
  const legend = [...(slope ? [{ name: 'Steep: yellow 30-45 %, orange-red over 45 %', slopeKey: true }] : []), ...layers,
    ...labelLayers.map(l => ({ name: l.name, sample: l }))];
  const lh = 26, bw = 900, bh = 24 + head.length * 34 + legend.length * lh + 30;
  c += `q 1 1 1 rg 0.5 0.5 0.5 RG 1.5 w [] 0 d 12 ${PH - 12 - bh} ${bw} ${bh} re B\n`;
  let y = PH - 54;
  head.forEach(([t, sz, bold]) => { c += `BT /${bold ? 'F2' : 'F1'} ${sz} Tf ${bold ? '0.7 0 0' : '0 0 0'} rg 30 ${y} Td ${pdfStr(t)} Tj ET\n`; y -= 34; });
  legend.forEach(l => {
    if (l.slopeKey) {                                                // swatches as they look over the topo
      const [a, b] = [SLOPE_COL[1], SLOPE_COL[2]].map(k => k.slice(0, 3).map(v => (1 - k[3] / 255 + v / 255 * k[3] / 255).toFixed(3)).join(' '));
      c += `[] 0 d ${a} rg 30 ${y - 2} 28 16 re f ${b} rg 62 ${y - 2} 28 16 re f\n`;
    } else if (l.sample) {
      c += `[] 0 d BT /${l.sample.font} 15 Tf 1 Tr 1 1 1 RG 3 w 30 ${y} Td (Name) Tj ET BT /${l.sample.font} 15 Tf 0 Tr ${l.sample.rgb.join(' ')} rg 30 ${y} Td (Name) Tj ET\n`;
    } else {
      const st = l.style;
      if (st.halo) c += `1 1 1 RG ${st.halo} w [] 0 d 30 ${y + 6} m 90 ${y + 6} l S\n`;
      c += `${st.rgb.join(' ')} RG ${st.w} w [${(st.dash || []).join(' ')}] 0 d 30 ${y + 6} m 90 ${y + 6} l S\n`;
    }
    c += `BT /F1 16 Tf 0 0 0 rg 104 ${y} Td ${pdfStr(l.name)} Tj ET\n`;
    y -= lh;
  });
  c += `BT /F1 12 Tf 0.3 0.3 0.3 rg 30 ${y + 4} Td (Topo, slope, streams, names: USGS. Roads: Census TIGER. Tracks/trails: OpenStreetMap contributors.) Tj ET Q\n`;

  return { c, PW, PH, layerNames, f8, bounds: { n, s, w, e } };
}

async function writePdf(g, tiles, overlays, fire, slope) {
  const { c, PW, PH, layerNames, f8, bounds: { n, s, w, e } } = makePdf(g, tiles, overlays, fire, slope);
  const cz = await deflate(new TextEncoder().encode(c));
  const wkt = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';

  // 1 catalog · 2 pages · 3 page · 4 content · 5 measure · 6 font · 7 bold font · 8 info · OCGs · tile images
  const OCG0 = 9, IMG0 = OCG0 + layerNames.length;
  const props = layerNames.map((_, i) => `/L${i} ${OCG0 + i} 0 R`).join(' ');
  const refs = layerNames.map((_, i) => `${OCG0 + i} 0 R`).join(' ');
  let nextObj = IMG0;                                                // object numbers only for tiles that exist
  tiles.forEach(t => { t.obj = t.bytes ? nextObj++ : 0; });
  const F3 = nextObj++, SL = slope ? nextObj++ : 0, SM = slope ? nextObj++ : 0;   // after the tiles
  const xobj = tiles.map((t, i) => t.bytes ? `/T${i} ${t.obj} 0 R` : '').join(' ') + (slope ? ` /SL ${SL} 0 R` : '');
  const objs = [
    `<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [${refs}] /D << /Order [${refs}] /ON [${refs}] >> >> >>`,
    `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Contents 4 0 R ` +
      `/Resources << /XObject << ${xobj} >> /Font << /F1 6 0 R /F2 7 0 R /F3 ${F3} 0 R >> /Properties << ${props} >> >> ` +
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
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-BoldOblique /Encoding /WinAnsiEncoding >>`,
    ...(slope ? [
      { dict: `<< /Type /XObject /Subtype /Image /Width ${slope.w} /Height ${slope.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Interpolate true /SMask ${SM} 0 R /Filter /FlateDecode /Length ${slope.rgb.length} >>`, data: slope.rgb },
      { dict: `<< /Type /XObject /Subtype /Image /Width ${slope.w} /Height ${slope.h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Interpolate true /Filter /FlateDecode /Length ${slope.alpha.length} >>`, data: slope.alpha },
    ] : []),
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

export const mapFileName = (fire, ext = 'pdf') =>
  `${ascii(fire.name).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'Fire'}-${ascii(fire.number)}.${ext}`;

// fire: { name, number, county, lat, lon, radius }  (lat/lon = KDF's blurred center)
// onProgress({ stage, done, total })  →  { file, kml, sizeMB, missing, failed:[layer labels], secs }
export async function buildFireMap(fire, { onProgress = () => {}, signal } = {}) {
  const t0 = performance.now();
  const g = tileGrid(fire.lat, fire.lon);
  const overlaysWithin = startOverlays(g.bounds);                   // in parallel with tiles
  const slopeStop = new AbortController();                          // stopped if it isn't done in time (memory)
  const slopeP = fetchSlope(g, signal ? anySignal(signal, slopeStop.signal) : slopeStop.signal).catch(() => null);
  const tiles = await fetchTiles(g, (done, total, pass) => onProgress({ stage: pass || 'tiles', done, total }), signal);
  const missing = tiles.filter(t => !t.bytes).length;
  if (missing > tiles.length * 0.25) throw new Error(`USGS map server not answering (${missing}/${tiles.length} pieces missing)`);
  onProgress({ stage: 'overlays' });
  const overlays = await overlaysWithin(OVERLAY_WAIT_MS);
  const slope = await Promise.race([slopeP, sleep(15000).then(() => null)]);   // usually long done by now
  slopeStop.abort();
  if (!slope) overlays.failed.push('slope shading');
  onProgress({ stage: 'pdf' });
  const blob = await writePdf(g, tiles, overlays, fire, slope);
  const file = new File([blob], mapFileName(fire), { type: 'application/pdf' });
  const kml = new File([makeKml(fire, overlays, kdfCircle(fire))], mapFileName(fire, 'kml'), { type: 'application/vnd.google-earth.kml+xml' });
  return { file, kml, sizeMB: blob.size / 1048576, missing, failed: overlays.failed, secs: (performance.now() - t0) / 1000 };
}
