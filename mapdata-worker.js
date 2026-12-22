// ── /mapdata — relay for the offline fire-map kit (js/prep/mapkit.js) ──
// GET /mapdata?src=nhd|roads|sec|pri|rail|osm&bbox=w,s,e,n[&offset=N]
// The worker builds the upstream query itself (fixed sources, bbox size-checked), so this is not an
// open proxy. Bodies are passed through unparsed (free-plan CPU limit). Edge-cached by URL for a day:
// the client rounds the bbox, so every phone building the same fire's map shares one cached copy.

import { savedTrails } from './trails-worker.js';

const ARC = {
  nhd:   ['https://hydro.nationalmap.gov/arcgis/rest/services/nhd/MapServer/6', 'gnis_name'],
  roads: ['https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Transportation/MapServer/8', 'NAME,MTFCC'],
  sec:   ['https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Transportation/MapServer/6', 'NAME'],
  pri:   ['https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Transportation/MapServer/2', 'NAME'],
  rail:  ['https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Transportation/MapServer/9', 'NAME'],
};
// overpass-api.de fails fast (502 "at capacity") when busy; mail.ru answered in ~11 s on 2026-12-01
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter'];
const UA = 'EKY-FireWatch/2.4 (cloudflare-worker; offline map kit)';
// Must finish inside the client's 55 s relay timeout, or the client gives up and nothing gets cached
const OSM_BUDGET_MS = 48000, ARC_TIMEOUT_MS = 45000;

// Check only the first byte and the last 2 KB, return the raw bytes — no full-body decode (free-plan CPU)
async function bodyCheck(r, badTail) {
  const buf = await r.arrayBuffer();
  const b = new Uint8Array(buf);
  if (b[0] !== 0x7B) return null;                                            // not "{"
  const head = new TextDecoder().decode(b.subarray(0, 12));
  const tail = new TextDecoder().decode(b.subarray(Math.max(0, b.length - 2000)));
  if (head.startsWith('{"error"') || (badTail && badTail.test(tail))) return null;
  return buf;
}

// KY + a margin; at most 0.2° per side (a 9 mi box is ~0.17° wide)
function parseBbox(s) {
  const b = String(s || '').split(',').map(Number);
  if (b.length !== 4 || b.some(v => !Number.isFinite(v))) return null;
  const [w, so, e, n] = b;
  if (!(w < e && so < n && e - w <= 0.2 && n - so <= 0.2)) return null;
  if (so < 35.5 || n > 40 || w < -90.5 || e > -80.5) return null;
  return b;
}

// Tracks/trails/service roads for a box: first good answer from the public mirrors, else null
export async function fetchOsm(bb) {
  const [w, s, e, n] = bb;
  const q = `[out:json][timeout:25];(` +
    `way["highway"~"^(track|path|bridleway)$"](${s},${w},${n},${e});` +
    `way["highway"="service"]["service"!~"parking_aisle|driveway|drive-through"](${s},${w},${n},${e});` +
    `);out geom;`;
  const until = Date.now() + OSM_BUDGET_MS;
  for (const u of OVERPASS) {
    const left = until - Date.now();
    if (left < 5000) break;
    try {
      const r = await fetch(u, { method: 'POST', body: 'data=' + encodeURIComponent(q), signal: AbortSignal.timeout(Math.min(25000, left)),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA } });
      if (!r.ok) continue;   // overloaded mirrors answer 429/502/504 fast → next one
      // Overpass reports timeouts/overload as 200 + "remark" with partial data — don't cache that
      const buf = await bodyCheck(r, /"remark"\s*:\s*"[^"]*(error|timed out|out of memory)/i);
      if (buf) return buf;
    } catch { /* next mirror */ }
  }
  return null;
}

export async function handleMapdata(url, CORS, err, env) {
  const src = url.searchParams.get('src');
  const bb = parseBbox(url.searchParams.get('bbox'));
  const offset = Math.max(0, Math.min(20000, parseInt(url.searchParams.get('offset') || '0', 10) || 0));
  if (!bb) return err('bad bbox', 'w,s,e,n within KY, ≤0.2° per side', 400);
  const headers = { ...CORS, 'Content-Type': 'application/json' };

  if (src === 'osm') {
    const own = await savedTrails(env, url.searchParams.get('bbox'));   // saved ahead by the cron
    if (own) return new Response(own, { headers: { ...headers, 'X-Trails': 'saved' } });
    const buf = await fetchOsm(bb);
    if (buf) return new Response(buf, { headers });
    return err('Overpass unavailable', 'all mirrors failed', 502);
  }

  const a = ARC[src];
  if (!a) return err('bad src', Object.keys(ARC).concat('osm').join('|'), 400);
  const q = `${a[0]}/query?where=1%3D1&geometry=${bb.join(',')}&geometryType=esriGeometryEnvelope&inSR=4326` +
    `&spatialRel=esriSpatialRelIntersects&outFields=${a[1]}&returnGeometry=true&outSR=4326&geometryPrecision=5` +
    `&resultOffset=${offset}&f=geojson`;
  // One attempt (NHD alone can take ~26 s for a 9 mi box); ArcGIS errors come back as 200 + {"error"…}
  try {
    const r = await fetch(q, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(ARC_TIMEOUT_MS) });
    const buf = r.ok ? await bodyCheck(r) : null;
    if (buf) return new Response(buf, { headers });
  } catch { /* fall through */ }
  return err('Map data source unavailable', src, 502);
}
