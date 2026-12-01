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

// ── Geospatial PDF ──
// One page, one JPEG, a /VP viewport with /Measure /GEO. GPTS are lat/lon of the 4 corners in
// WGS84. (The image is Web Mercator; treating it as linear in lat over a few miles is off by ~1 m.)
export async function makeGeoPdf(m) {
  const jpgBlob = await new Promise(r => m.canvas.toBlob(r, 'image/jpeg', 0.85));
  const jpg = new Uint8Array(await jpgBlob.arrayBuffer());
  const PW = +(m.W * 0.5).toFixed(2), PH = +(m.H * 0.5).toFixed(2);   // page in points
  const f = v => v.toFixed(8);
  const { n, s, w, e } = m.bounds;
  const wkt = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';
  const content = `q ${PW} 0 0 ${PH} 0 0 cm /Im0 Do Q`;
  const objs = [
    `<< /Type /Catalog /Pages 2 0 R >>`,
    `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R ` +
      `/VP [<< /Type /Viewport /Name (Map) /BBox [0 0 ${PW} ${PH}] /Measure 6 0 R >>] >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    null,   // image, binary — filled below
    `<< /Type /Measure /Subtype /GEO /Bounds [0 0 0 1 1 1 1 0] /LPTS [0 0 0 1 1 1 1 0] ` +
      `/GPTS [${f(s)} ${f(w)} ${f(n)} ${f(w)} ${f(n)} ${f(e)} ${f(s)} ${f(e)}] ` +
      `/GCS << /Type /GEOGCS /EPSG 4326 /WKT (${wkt}) >> /PDU [/MI /SQMI /DEG] >>`,
  ];
  const enc = new TextEncoder();
  const parts = []; const offsets = []; let len = 0;
  const push = b => { parts.push(b); len += b.length; };
  push(enc.encode('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n'));
  objs.forEach((o, i) => {
    offsets.push(len);
    if (i === 4) {
      push(enc.encode(`5 0 obj\n<< /Type /XObject /Subtype /Image /Width ${m.W} /Height ${m.H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`));
      push(jpg);
      push(enc.encode('\nendstream\nendobj\n'));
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
