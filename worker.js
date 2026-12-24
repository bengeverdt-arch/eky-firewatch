/**
 * EKY Fire Watch - Cloudflare Worker Backend  v2.8
 * =================================================
 * DEPLOY: Paste into Cloudflare Workers dashboard and Save & Deploy.
 *
 * ENDPOINTS:
 *  GET /nws?lat=&lon=      → Nearest current weather per value (NWS stations, airports by area, RAWS)
 *  GET /fems?station=      → Dead fuel moisture + NFDRS from RAWS (latest daily obs + FEMS forecast + latest hourly obs `now`)
 *  GET /forecast?lat=&lon= → NWS 5-day fire weather forecast
 *  GET /alerts?lat=&lon=   → Active NWS fire weather alerts
 *  GET /firms              → NASA FIRMS VIIRS thermal hotspots
 *  GET /fire-brief?lat=&lon= → NWS FWF text product, filtered to the location's fire wx zone
 *  GET /fems-clim?station=&date= → 20-yr ERC/BI history for ±15 days around date
 *  GET /fm-stations?stations=a,b → Dead FM obs + FEMS forecast for many RAWS at once
 *  GET /fm-grid?day=0..6     → WFAS 2.5 km 100-hr dead FM forecast grid, clipped to KY
 *  GET /kdf[?dropped=1&days=14] → KDF incidents (D1 history, live-feed fallback) — see kdf-worker.js
 *  GET /kdf/incident?n=      → One KDF incident + its change history
 *  GET /kdf/health           → KDF poller status
 *  GET|POST /kdf/responded   → crew "responded" log (POST n=&on=1|0), never cached
 *  GET /mapdata?src=&bbox=   → Roads/streams/tracks for the offline fire map (see mapdata-worker.js)
 *  GET /health               → Health check
 *
 * CRON: every 5 min → pollKDF() records new/changed/dropped KDF incidents in D1 (env.DB).
 */

import { pollKDF, handleKdf, handleKdfIncident, handleKdfHealth, handleKdfResponded } from './kdf-worker.js';
import { handleMapdata } from './mapdata-worker.js';
import { saveTrails } from './trails-worker.js';

// Routes that must never be served from / written to the edge cache (they change on user action,
// or are a live check). Only routes listed in CACHE_TTL are ever cached — unknown paths aren't.
const NO_CACHE = new Set(['/kdf/responded', '/health']);

// Routes that take ?lat=&lon= — validated and rounded before the cache key is formed
const COORD_ROUTES = new Set(['/nws', '/forecast', '/alerts', '/fire-brief']);

const UPSTREAM_TIMEOUT_MS = 10000;
const SLOW_UPSTREAM_MS    = 25000; // /fems-clim (20-yr CSV) and /fm-stations — slow, but edge-cached 24 h
const OBS_MAX_AGE_MS      = 2 * 3600e3; // /nws ignores observations older than 2 h
const MAX_STATION_MI      = 25;         // /nws never uses a station (NWS or METAR) farther than this

const DEFAULT_LAT = 37.129;
const DEFAULT_LON = -84.083;
const NWS_UA = 'EKY-FireWatch/2.0 (cloudflare-worker)';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
  'X-Content-Type-Options': 'nosniff',
};

// Edge-cache key = path + only the params that route reads, in a fixed order. Junk params
// (&x=random) would otherwise make every request miss the cache and hit NWS/FEMS/Overpass.
// v = the page's small cache-busting version number (kept, digits only).
const KEY_PARAMS = {
  '/nws': ['lat', 'lon'], '/forecast': ['lat', 'lon'], '/alerts': ['lat', 'lon'], '/fire-brief': ['lat', 'lon'],
  '/fems': ['station'], '/fems-clim': ['station', 'date'], '/fm-stations': ['stations', 'v'], '/fm-grid': ['day', 'v'],
  '/firms': [], '/kdf': ['dropped', 'days', 'v'], '/kdf/incident': ['n', 'v'], '/kdf/health': [],
  '/mapdata': ['src', 'bbox', 'offset'],
};
function cacheKeyFor(url) {
  const k = new URL(url.origin + url.pathname);
  for (const p of KEY_PARAMS[url.pathname] || []) {
    let v = url.searchParams.get(p);
    if (v == null) continue;
    if (p === 'v' && !/^\d{1,2}$/.test(v)) continue;
    if (p === 'stations') v = [...new Set(v.split(','))].sort().join(',');
    k.searchParams.set(p, v);
  }
  return new Request(k.toString());
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS });
}

// Default 502: nearly every err() here is "an upstream source failed". Never put raw upstream
// bodies in detail — a short reason (e.g. "HTTP 503") only.
function err(message, detail = '', status = 502) {
  return json({ error: true, message, detail }, status);
}

// Every upstream fetch goes through this so a hung source can't hold the request open.
// A timeout rejects with a TimeoutError, which the router turns into a 504.
// The timer also covers reading the body, so big FEMS downloads get a longer limit (SLOW_UPSTREAM_MS).
function upstream(resource, init = {}, ms = UPSTREAM_TIMEOUT_MS) {
  return fetch(resource, { ...init, signal: AbortSignal.timeout(ms) });
}

// Validate ?lat=&lon= and round to 3 decimals (~100 m) in place, so GPS jitter shares one
// cache entry. Missing → default location (unchanged). Returns an error string, or null if OK.
function normCoords(url) {
  for (const [k, max] of [['lat', 90], ['lon', 180]]) {
    const raw = url.searchParams.get(k);
    if (raw == null || raw.trim() === '') { url.searchParams.delete(k); continue; }
    const v = Number(raw);
    if (!Number.isFinite(v) || Math.abs(v) > max) return `${k} must be a number between -${max} and ${max}`;
    url.searchParams.set(k, String(Math.round(v * 1000) / 1000));
  }
  return null;
}

function getCoords(url) {
  const lat = parseFloat(url.searchParams.get('lat')) || DEFAULT_LAT;
  const lon = parseFloat(url.searchParams.get('lon')) || DEFAULT_LON;
  return { lat, lon };
}

// RAWS station id for /fems and /fems-clim: one station, digits only. Missing → London default.
function getStation(url) {
  const s = (url.searchParams.get('station') ?? '').trim();
  if (s === '') return '157201';
  return /^\d{3,8}$/.test(s) ? s : null;
}

// Haversine distance in miles
function haverDist(lat1, lon1, lat2, lon2) {
  const R = 3958.8;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 +
    Math.cos(lat1 * Math.PI/180) * Math.cos(lat2 * Math.PI/180) * Math.sin(dLon/2)**2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

// Unit conversions
const C2F    = c => c != null ? Math.round(c * 9/5 + 32) : null;
const kt2mph = k => k != null ? Math.round(k * 1.15078) : null;
const m2in   = m => m != null ? Math.round(m * 39.3701 * 100) / 100 : null;
// NWS sometimes reports precipitationLastHour in mm instead of m — handle both
function nwsPrecip2in(obs) {
  if (!obs) return null;
  const v = obs.value;
  if (v == null) return null;
  const unit = obs.unitCode || '';
  const inches = unit.includes('mm')
    ? Math.round(v * 0.0393701 * 100) / 100
    : Math.round(v * 39.3701 * 100) / 100;
  // >3 in/hr is physically implausible for EKY — treat as bad sensor, skip station
  return inches > 3 ? null : inches;
}

// NWS changed wind speed unit from m/s to km/h - handle both
function nwsSpeed2mph(obs) {
  if (!obs) return null;
  const v = obs.value;
  if (v == null) return null;
  const unit = obs.unitCode || '';
  if (unit.includes('km_h') || unit.includes('km/h')) return Math.round(v * 0.621371);
  return Math.round(v * 2.237); // assume m/s
}

// Relative humidity from temp + dewpoint (Celsius), Magnus formula
function rhFromTD(t, td) {
  if (t == null || td == null) return null;
  const v = 100 * Math.exp(17.625 * td / (243.04 + td)) / Math.exp(17.625 * t / (243.04 + t));
  return Math.round(Math.min(100, Math.max(0, v)));
}

// Cache TTL per endpoint (seconds)
const CACHE_TTL = {
  '/nws':        480,   // 8 min
  '/fems':       480,   // 8 min (daily summary + latest hourly obs)
  '/forecast':   1800,  // 30 min
  '/alerts':     300,   // 5 min
  '/firms':      600,   // 10 min
  '/fire-brief':  1800,  // 30 min
  '/fems-clim':   86400, // 24 hr - history only changes once a year
  '/fm-stations': 900,   // 15 min - FEMS daily obs + forecast + latest hourly obs
  '/fm-grid':     10800, // 3 hr - WFAS grids regenerate once a day
  '/kdf':           60,  // 1 min - poller refreshes D1 every 5 min
  '/kdf/incident':  60,
  '/kdf/health':    30,
  '/mapdata':    86400, // 24 hr - roads/streams/tracks barely change; one copy per fire box
};

// ─────────────────────────────────────────────
// ROUTING
// ─────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS });
    }

    if (COORD_ROUTES.has(url.pathname)) {
      const bad = normCoords(url);
      if (bad) return err('Invalid location', bad, 400);
    }

    const cache    = caches.default;
    const cacheKey = cacheKeyFor(url);
    const cacheable = request.method === 'GET' && !NO_CACHE.has(url.pathname) && url.pathname in CACHE_TTL;
    const cached   = cacheable ? await cache.match(cacheKey) : null;
    if (cached) {
      const resp = new Response(cached.body, cached);
      resp.headers.set('X-Cache', 'HIT');
      return resp;
    }

    let response;
    try {
      switch (url.pathname) {
        case '/nws':        response = await handleNWS(url, ctx);        break;
        case '/fems':       response = await handleFEMS(url);       break;
        case '/forecast':   response = await handleForecast(url);   break;
        case '/alerts':     response = await handleAlerts(url);     break;
        case '/firms':      response = await handleFIRMS();         break;
        case '/fire-brief':  response = await handleFireBrief(url);   break;
        case '/fems-clim':   response = await handleFemsClim(url);   break;
        case '/fm-stations': response = await handleFmStations(url); break;
        case '/fm-grid':     response = await handleFmGrid(url);     break;
        case '/kdf':          response = await handleKdf(url, env, json, err);         break;
        case '/kdf/incident': response = await handleKdfIncident(url, env, json, err); break;
        case '/kdf/health':   response = await handleKdfHealth(url, env, json);        break;
        case '/kdf/responded': response = await handleKdfResponded(request, env, json, err); break;
        case '/mapdata':      response = await handleMapdata(url, CORS, err, env);           break;
        case '/health':      response = json({ ok: true, ts: new Date().toISOString(), version: '2.8' }); break;
        default:
          response = json({
            name: 'EKY Fire Watch API', version: '2.8',
            endpoints: ['/nws', '/fems', '/forecast', '/alerts', '/firms', '/fire-brief', '/fems-clim', '/fm-stations', '/fm-grid', '/kdf', '/kdf/incident', '/kdf/health', '/kdf/responded', '/mapdata', '/health'],
          });
      }
    } catch (e) {
      // Thrown errors here are almost always an upstream fetch/parse failing. e.message can quote
      // the upstream body (JSON parse errors do), so only the error name goes back to the client.
      console.error(`[${url.pathname}] ${e.name}: ${e.message}`);
      // (AbortError too: some runtimes report an AbortSignal.timeout() that way; nothing else aborts)
      response = (e.name === 'TimeoutError' || e.name === 'AbortError')
        ? err('Upstream source timed out', `no answer in ${UPSTREAM_TIMEOUT_MS / 1000}s`, 504)
        : err('Upstream request failed', e.name || 'Error', 502);
    }

    // Only clean 200s are cached — errors (400/404/502/504…) are never stored
    if (response.status === 200 && cacheable) {
      const ttl     = response.headers.has('X-Partial') ? PARTIAL_TTL_S : CACHE_TTL[url.pathname] || 480;
      const toCache = response.clone();
      ctx.waitUntil(
        cache.put(cacheKey, new Response(toCache.body, {
          ...toCache,
          headers: { ...Object.fromEntries(toCache.headers), 'Cache-Control': `max-age=${ttl}` },
        }))
      );
    }

    response.headers.set('X-Cache', 'MISS');
    return response;
  },

  // Cron Trigger (wrangler.toml [triggers]). Throws on failure so the run shows as failed.
  async scheduled(event, env, ctx) {
    // Minutes 0,5,10… = fire list; 2,7,12… = saved trails (own run, own CPU limit)
    if (new Date(event.scheduledTime).getUTCMinutes() % 5 === 2) await saveTrails(env);
    else await pollKDF(env);
  },
};

// ─────────────────────────────────────────────
// CURRENT WEATHER: three independent sources, nearest usable reading per value
//   1. NWS stations near the point (api.weather.gov)
//   2. Airports by area (aviationweather.gov) — not limited to NWS's station list, and asked even when
//      api.weather.gov is down. NWS's list for Jackson KY leaves out Hazard airport, 13 mi away.
//   3. RAWS weather (FEMS), hourly; wind is measured at 20 ft, airports' at 10 m
// Every source function returns reports of one shape and never throws; null = the source did not answer.
// ─────────────────────────────────────────────
const NWS_BUDGET_MS = 7000;  // all NWS calls together; stations that answered by then are used
const METAR_MS      = 15000; // longer than ANSWER_MS: a slow reply is still kept for the next request
const GRACE_MS      = 1500;
const RAWS_WX_MS    = 15000;
const ANSWER_MS     = 7500;  // the reply goes out by then with whatever has arrived...
const EMPTY_MS      = 10000; // ...or by then if nothing has (the fire card gives up at 12 s)
const NEAR_ENOUGH   = 15;    // mi: temp, RH and wind all this close = don't wait for a slow source
const PARTIAL_TTL_S = 60;    // an answer with a source missing is kept this long, not the usual 8 min
const RAWS_WX_STATIONS = [
  { id: '157201', name: 'Peabody', lat: 37.13769, lon: -83.57789 },
  { id: '152001', name: 'Triangle Mtn', lat: 38.177, lon: -83.40681 },
  { id: '154801', name: 'Big Sandy', lat: 37.74883, lon: -82.64122 },
  { id: '156001', name: 'Jackson Co AP', lat: 37.59194, lon: -83.31475 },
  { id: '154401', name: 'Pilgrim', lat: 37.43614, lon: -83.96033 },
  { id: '157002', name: 'Big Swag', lat: 36.87267, lon: -84.42325 },
  { id: '159801', name: 'Yellow Creek', lat: 36.60361, lon: -83.69611 },
  { id: '159501', name: 'Alpine', lat: 36.79556, lon: -85.38028 },
  { id: '156502', name: 'Houchin Meadow', lat: 37.13167, lon: -86.14806 },
  { id: '150703', name: 'Crittenden', lat: 38.76917, lon: -84.60194 },
  { id: '151191', name: 'Greenville', lat: 37.2734, lon: -87.20219 },
  { id: '55522265', name: 'Ft Campbell', lat: 36.71557, lon: -87.73376 },
  { id: '159901', name: 'KYLBL', lat: 36.77805, lon: -88.05713 },
];
const freshObs = t => { const age = Date.now() - Date.parse(t); return age <= OBS_MAX_AGE_MS && age > -15 * 60000; };

async function nwsReports(lat, lon) {
  const end = Date.now() + NWS_BUDGET_MS;
  const get = u => upstream(u, { headers: { 'User-Agent': NWS_UA } }, Math.max(1, end - Date.now())).then(r => r.ok ? r.json() : null);
  try {
    const stationsUrl = (await get(`https://api.weather.gov/points/${lat},${lon}`))?.properties?.observationStations;
    const list = stationsUrl && await get(stationsUrl);
    if (!list) return null;
    const near = (list.features || []).slice(0, 8);
    const got = await Promise.all(near.map(f => get(`https://api.weather.gov/stations/${f.properties.stationIdentifier}/observations/latest`)
      .then(d => ({ f, o: d?.properties })).catch(() => ({ f }))));
    if (near.length && got.every(g => !g.o)) return null;
    return got.filter(g => g.o && g.f.geometry?.coordinates).map(({ f, o }) => ({
      id: f.properties.stationIdentifier, name: f.properties.name, source: 'NWS', time: o.timestamp,
      lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0],
      temp: C2F(o.temperature?.value), dew: C2F(o.dewpoint?.value),
      rh: o.relativeHumidity?.value != null ? Math.round(o.relativeHumidity.value) : null,
      wind: nwsSpeed2mph(o.windSpeed), gust: nwsSpeed2mph(o.windGust), windDir: o.windDirection?.value ?? null,
      precip: nwsPrecip2in(o.precipitationLastHour),
      pressure: o.barometricPressure?.value, visibility: o.visibility?.value, rawText: o.rawMessage,
    }));
  } catch (e) { console.error(`[nws] ${e.name}: ${e.message}`); return null; }
}

// Last good reply of a feed: used as is while fresh, and up to 90 min when the feed fails or is slow.
// Every reading still has to pass the 2 h age limit, by the time the station took it.
// load() → reports, or null when the feed failed.
async function keepLast(name, freshMs, load) {
  const key  = new Request(`https://wx-last.internal/${name}`);
  const kept = await caches.default.match(key).then(r => r?.json()).catch(() => null);
  if (kept && Date.now() - kept.at < freshMs) return kept.reports;
  const reports = await load().catch(e => { console.error(`[${name}] ${e.name}: ${e.message}`); return null; });
  if (!reports && kept) return Object.assign(kept.reports, { failed: true });   // usable, but the feed is down
  if (!reports?.length && kept?.reports.length) return kept.reports;            // suddenly empty
  if (!reports) return null;
  await caches.default.put(key, new Response(JSON.stringify({ at: Date.now(), reports }),
    { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=5400' } })).catch(() => {});
  return reports;
}

// One request per 2-degree tile (plus the distance cap), so everyone in an area shares it
const TILE = 2;
async function metarReports(lat, lon) {
  const la = Math.floor(lat / TILE) * TILE, lo = Math.floor(lon / TILE) * TILE;
  const dLat = MAX_STATION_MI * 1.1 / 69;
  const dLon = dLat / Math.max(0.1, Math.cos(Math.min(89, Math.max(Math.abs(la), Math.abs(la + TILE))) * Math.PI / 180));
  const box = [la - dLat, lo - dLon, la + TILE + dLat, lo + TILE + dLon].map(v => v.toFixed(2)).join(',');
  return keepLast(`metar/${la},${lo}`, 4 * 60000, async () => {
    const res = await upstream(`https://aviationweather.gov/api/data/metar?bbox=${box}&format=json&hours=2`, {}, METAR_MS);
    if (!res.ok) return null;
    const body = await res.text();             // an empty body = no airports in the box
    const rows = body.trim() ? JSON.parse(body) : [];
    if (!Array.isArray(rows)) return null;
    // temp/dewp °C, wspd/wgst kt (wgst absent when no gust), wdir number or "VRB", obsTime epoch s,
    // precip inches in the last hour (absent when none reported; 0.005 = trace)
    return rows.filter(m => m.lat != null && m.lon != null && m.obsTime).map(m => ({
      id: m.icaoId, name: m.name || m.icaoId, source: 'METAR', time: new Date(m.obsTime * 1000).toISOString(), lat: m.lat, lon: m.lon,
      temp: C2F(m.temp), dew: C2F(m.dewp), rh: rhFromTD(m.temp, m.dewp),
      wind: kt2mph(m.wspd), gust: kt2mph(m.wgst), windDir: typeof m.wdir === 'number' ? m.wdir : null,
      precip: typeof m.precip === 'number' && m.precip >= 0 && m.precip <= 3 ? (m.precip < 0.01 ? 0 : Math.round(m.precip * 100) / 100) : null,
    }));
  });
}

// stations: [{ id (WIMS), name, lat, lon }]. FEMS drops leading zeros from ids in its replies.
async function rawsReports(stations) {
  if (!stations.length) return [];
  const iso = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
  return keepLast(`raws/${stations.map(s => s.id).sort().join(',')}`, 8 * 60000, async () => {
    const res = await upstream(`https://fems.fs2c.usda.gov/api/ext-climatology/download-weather?stationIds=${stations.map(s => s.id).join(',')}` +
      `&startDate=${iso(Date.now() - 3 * 3600e3)}&endDate=${iso(Date.now())}&dataFormat=csv&dataset=observation&dateTimeFormat=UTC`, {}, RAWS_WX_MS);
    if (res.status === 400) return [];        // FEMS's answer when none of these stations has data
    if (!res.ok) return null;
    const rows = (await res.text()).trim().split(/\r?\n/).map(l => l.replace(/"/g, '').split(',').map(v => v.trim()));
    const col = n => rows[0].findIndex(h => h.startsWith(n));
    const I = { id: col('StationId'), t: col('DateTime'), type: col('ObservationType'), temp: col('Temperature'), rh: col('RelativeHumidity'),
                precip: col('Precipitation'), wind: col('WindSpeed'), dir: col('WindAzimuth'), gust: col('GustSpeed') };
    if (I.id < 0 || I.t < 0 || I.temp < 0) return null;
    const num = (r, i, lo, hi) => { const n = i < 0 ? NaN : parseFloat(r[i]); return n >= lo && n <= hi ? n : null; };
    const byId = new Map(stations.map(s => [String(s.id).replace(/^0+/, ''), s]));
    return rows.slice(1).filter(r => r[I.type] === 'O' && byId.has(r[I.id])).map(r => {
      const s = byId.get(r[I.id]), temp = num(r, I.temp, -80, 135), rh = num(r, I.rh, 1, 100);
      // Dew point from temperature and humidity (Magnus), °F
      const c = temp == null ? null : (temp - 32) * 5 / 9, g = c == null || rh == null ? null : Math.log(rh / 100) + 17.625 * c / (243.04 + c);
      return { id: s.id, name: `${s.name} RAWS`, source: 'RAWS', time: r[I.t], lat: s.lat, lon: s.lon,
        temp, rh, dew: g == null ? null : C2F(243.04 * g / (17.625 - g)), wind: num(r, I.wind, 0, 150), gust: num(r, I.gust, 0, 200),
        windDir: num(r, I.dir, 0, 360), precip: num(r, I.precip, 0, 3) };
    });
  });
}

// Nearest usable reading per value, newest first at one station. Gust and direction always come from the
// report that gave the wind.
function mergeReports(reports, lat, lon) {
  const all = reports.filter(r => freshObs(r.time)).map(r => ({ ...r, dist: haverDist(lat, lon, r.lat, r.lon) }));
  const place = new Map();   // the same airport comes from two sources with slightly different coordinates
  for (const r of all) place.set(r.id, Math.min(place.get(r.id) ?? Infinity, r.dist));
  all.forEach(r => { r.dist = place.get(r.id); });
  all.sort((a, b) => a.dist - b.dist || Date.parse(b.time) - Date.parse(a.time));
  const out = { temp: null, rh: null, wind: null, gust: null, windDir: null, dew: null, precip: null }, sources = {}, capped = [];
  for (const k of ['temp', 'rh', 'wind', 'dew', 'precip']) {
    const r = all.find(x => x[k] != null && x.dist <= MAX_STATION_MI);
    if (!r) { if (all.some(x => x[k] != null)) capped.push(k, ...(k === 'wind' ? ['gust'] : [])); continue; }
    const src = { id: r.id, name: r.name, distMi: Math.round(r.dist * 10) / 10, source: r.source, time: r.time };
    out[k] = r[k]; sources[k] = src;
    if (k === 'wind') {
      out.gust = r.gust; out.windDir = r.windDir;
      if (r.gust != null) sources.gust = { ...src };
      if (r.windDir != null) sources.windDir = { ...src };
    }
  }
  return { out, sources, capped, near: all.filter(r => r.dist <= MAX_STATION_MI) };
}

async function handleNWS(url, ctx) {
  const { lat, lon } = getCoords(url);
  const near3 = m => ['temp', 'rh', 'wind'].every(k => m.sources[k]?.distMi <= NEAR_ENOUGH);
  const rawsNear = () => rawsReports(RAWS_WX_STATIONS.map(s => ({ ...s, d: haverDist(lat, lon, s.lat, s.lon) }))
    .filter(s => s.d <= MAX_STATION_MI).sort((a, b) => a.d - b.d).slice(0, 4));

  // All three run side by side. Done when all have answered, or GRACE_MS after temp, RH and wind are
  // there from near by: one slow source must not hold up a full answer, but a far station must not win just
  // because the near one's source is slower (aviationweather.gov takes 5 s for an area
  // nobody asked about recently). The feeds may finish after the reply, so the next request finds them kept.
  const got = {};
  const merged = () => mergeReports(Object.values(got).flatMap(r => r || []), lat, lon);
  await new Promise(done => {
    let open = 3, timer = null;
    let late = setTimeout(() => {
      if (Object.keys(merged().sources).length) done();
      else late = setTimeout(done, EMPTY_MS - ANSWER_MS);
    }, ANSWER_MS);
    const back = k => r => {
      got[k] = r; open--;
      if (!open) { clearTimeout(timer); clearTimeout(late); done(); }
      else if (!timer && near3(merged())) timer = setTimeout(done, GRACE_MS);
    };
    nwsReports(lat, lon).then(back('nws'));
    const metarP = metarReports(lat, lon), rawsP = rawsNear();
    metarP.then(back('metar'));
    rawsP.then(back('raws'));
    ctx.waitUntil(Promise.all([metarP, rawsP]));
  });
  const { out, sources, capped: far, near } = merged();
  // "None within the cap" is only known when all three answered
  const missing = ['nws', 'metar', 'raws'].filter(k => !got[k] || got[k].failed);
  const capped  = missing.length ? [] : far;

  if (!Object.keys(sources).length) {
    return !missing.length
      ? err('No recent observations near location', `no station within ${MAX_STATION_MI} mi reported in the last 2 h`)
      : err('Weather sources not answering', `no answer: ${missing.join(', ')}`);
  }
  const primary = sources.temp ?? sources.wind ?? Object.values(sources)[0];
  const first   = near.find(r => r.pressure != null) || {};
  const res = json({
    station:    { id: primary.id, name: primary.name },
    // Oldest time among the values actually shown — not just the nearest station's
    timestamp:  Object.values(sources).map(s => s.time).sort((a, b) => new Date(a) - new Date(b))[0],
    ...out,
    pressure:   first.pressure,
    visibility: first.visibility,
    rawText:    first.rawText,
    sources,   // per value: { id, name, distMi, source: 'NWS' | 'METAR' | 'RAWS', time }
    capped,    // values null because no station within capMi had them (e.g. ['wind','gust'])
    capMi:      MAX_STATION_MI,
    answered:   Object.fromEntries(['nws', 'metar', 'raws'].map(k => [k, k in got ? !missing.includes(k) : null])),   // null = not waited for
  });
  if (missing.length) res.headers.set('X-Partial', '1');   // the cache keeps it for PARTIAL_TTL_S only
  return res;
}

// ─────────────────────────────────────────────
// FEMS RAWS - DEAD FUEL MOISTURE + NFDRS
// ─────────────────────────────────────────────
// FEMS HOURLY NFDRS observations (public for the most recent ~2 weeks, no login) — latest hour
// with data per station, for "fuel moisture now". Never throws: any failure → {} so callers fall
// back to the daily summary. Window = last 6 h, full ISO times (date-only returns just 00:00Z).
// FEMS rounds endDate up to the next hour → an empty row per station; rows without FM are skipped.
const FEMS_HOURLY_MS = 8000;

// ── Bad-value check, station by station ──
// Runs here on every fresh answer from FEMS; nothing outside the worker and the page is involved.
// FEMS's fuel model sometimes restarts from its default values (KBDI 100, 1000-hr near 30 %) at a
// station, which makes 100-hr, 1000-hr, ERC, BI and KBDI wrong for months. It did so nationwide on
// 2025-01-01 and 2026-12-15 (the second since corrected), and at single stations on 2026-12-23. It is
// not yearly: 12 stations with up to 20 years of record show no other January 1 restart.
// Limits come from 63,000 station-days at 76 stations (Sep 2024 to Dec 2026) and 215,000 at 43 stations with
// long records. Largest one-day changes that look real: KBDI +67 (Washington coast, June 2021 heat wave);
// 1000-hr +8.7 and -3; 100-hr +14.5 and -10.5; ERC +17.
// Not caught: faults smaller than the limits below, and a KBDI that falls when it did not rain (one heavy
// storm really can drop it by 200 with no sign in the daily fuel moisture minimums).
const CHECK_DAYS  = 120;  // after a restart, everything slow is hidden this long
const KBDI_DAYS   = 365;  // KBDI has no such time limit of its own, so it is followed for a year
const GAP_DAYS    = 14;   // longer silence: the model starts over (seasonal stations do so every spring)
const SETTLE_DAYS = 42;   // one 1000-hr time lag after such a start before values are shown
const OLD_DAYS    = 3;    // newest daily values older than this are not shown as current
const FROZEN_DAYS = 4;    // same 100-hr and 1000-hr this many days running (real ones: never over 2, snow aside)
const dayMs = d => Date.parse(`${String(d).slice(0, 10)}T00:00:00Z`);
const LIMITS = { fm1: [0.1, 60], fm10: [0.1, 60], fm100: [0.1, 60], fm1000: [0.1, 60], erc: [0, 200], bi: [0, 400], kbdi: [0, 800] };
const impossible = (k, v) => v != null && (v < LIMITS[k][0] || v > LIMITS[k][1]);
const nearDefault = k => k >= 95 && k <= 125;
// While FEMS flags snow on the ground it holds fuels at fixed values: 1-hr 32.64, 10-hr 25.24, 100-hr 23.25
const isSnow = r => r?.fm1 != null && Math.abs(r.fm1 - 32.64) < 0.06 && Math.abs((r.fm10 ?? 0) - 25.24) < 0.3;

// Does the model restart between two consecutive rows? A big 1000-hr rise alone is not proof: long rain, or
// a rain gauge that will not stop, can add 5 to 9 points in a day (Jackson Co KY 2025-06-23, Pilgrim KY
// 2014-09-02), and that dries out within weeks. So KBDI must be near its default too, or the 1000-hr must
// land near its own (29+; rain on the day of a restart can already have pulled KBDI below 100). With the
// 100-hr soaked the day before, the rise is taken as rain (Pilgrim KY 2014-08-20, WVU Research Forest 2025-07-20).
const femsRestart = (a, b) => {
  const rise = b.kbdi - a.kbdi, wetter = b.fm1000 - a.fm1000, dry = (a.fm100 ?? 0) < 26;
  return (dry && wetter > 5 && b.fm1000 >= 25.5 && (nearDefault(b.kbdi) || nearDefault(a.kbdi))) ||
    (dry && wetter > 3 && b.fm1000 >= 29 && b.kbdi <= 125) ||
    (rise > 45 && b.kbdi >= 95 && b.kbdi <= 110 && wetter > -0.5) ||   // real heat that lifts KBDI this fast also dries the 1000-hr
    // KBDI falls to the default. Heavy rain does this too, but spreads the 1000-hr rise over days.
    (rise < -60 && nearDefault(b.kbdi) && wetter > 3.3 && b.fm1000 >= 22.5);
};

// rows: [{ date, type, fm1, fm10, fm100, fm1000, erc, bi, kbdi }] from startDate on; now: latest hourly reading or null.
// → { ok: true } or { ok: false, hide: 'all' | 'kbdi' | 'every', why, date }   ('all' = the slow values; 'every' = 1-hr and 10-hr too)
//   why: 'jump' | 'gap' (record starts over) | 'range' (impossible value) | 'frozen' | 'old' | 'none'
function femsCheck(rows, startDate, now) {
  const no = (why, date, hide = 'all') => ({ ok: false, hide, why, date });
  const DAY = 86400000, today = Date.now();
  const full = r => r.kbdi != null && r.fm1000 != null;
  const byDate = (a, b) => a.date < b.date ? -1 : 1;
  const obs  = rows.filter(r => r.type !== 'F' && full(r)).sort(byDate);
  if (!obs.length) return no('none', null);
  const last = obs[obs.length - 1].date;
  const seq  = [...obs];
  if (now && full(now) && now.time.slice(0, 10) >= last) seq.push({ ...now, date: now.time.slice(0, 10) });
  // Predicted rows continue from the model's current state, so they show a restart too
  seq.push(...rows.filter(r => r.type === 'F' && r.date > last && full(r)).sort(byDate));

  let began = dayMs(seq[0].date) - dayMs(startDate) > GAP_DAYS * DAY ? seq[0].date : null;
  let jump = null, kbdiBad = null, kbdiUp = false;
  for (let i = 1; i < seq.length; i++) {
    const b = seq[i], a = seq[i - 1], days = Math.max(1, (dayMs(b.date) - dayMs(a.date)) / DAY);
    // Ground soaked to KBDI 0 after an upward error: the true value is 0 as well, so KBDI is right again
    if (kbdiBad && kbdiUp && b.kbdi === 0) kbdiBad = null;
    if (days > GAP_DAYS) { began = b.date; continue; }
    const d = k => a[k] == null || b[k] == null ? 0 : b[k] - a[k], more = days - 1;   // skipped days may add up
    const wild = femsRestart(a, b) || d('fm1000') > 10 + 2 * more || d('fm1000') < -5 - 2 * more ||
                 d('fm100') > 16 + 2 * more || d('fm100') < -13 - 4 * more || d('erc') > 28 + 8 * more;
    // A jump that is not a restart fades as the fuels adjust, so it hides values for a shorter time
    if (wild && today - dayMs(b.date) <= (femsRestart(a, b) ? CHECK_DAYS : SETTLE_DAYS) * DAY) jump ||= b.date;
    if (femsRestart(a, b) || d('kbdi') > 85 + 40 * more) {
      kbdiUp = d('kbdi') > 0 && (!kbdiBad || kbdiUp);
      kbdiBad ||= b.date;
    }
  }
  const odd = seq.find(r => today - dayMs(r.date) <= OLD_DAYS * 2 * DAY && ['fm100', 'fm1000', 'erc', 'bi', 'kbdi'].some(k => impossible(k, r[k])));
  if (odd) return no('range', odd.date);
  if (jump) return no('jump', jump);
  if (today - dayMs(last) > (OLD_DAYS + 1) * DAY) return no('old', last);       // + 1: today counts from midnight UTC
  let same = obs.length - 1;
  while (same > 0 && obs[same].fm1000 === obs[same - 1].fm1000 && obs[same].fm100 === obs[same - 1].fm100) same--;
  const end = obs[obs.length - 1];
  if (obs.length - same >= FROZEN_DAYS && end.fm100 != null && !obs.slice(same).some(isSnow)) {
    // 1-hr and 10-hr stuck too: nothing from this station is a reading
    const all = obs.slice(same).every(r => r.fm1 === end.fm1 && r.fm10 === end.fm10);
    return no('frozen', obs[same].date, all ? 'every' : 'all');
  }
  if (began && today - dayMs(began) < SETTLE_DAYS * DAY) return no('gap', began);
  if (kbdiBad) return no('jump', kbdiBad, 'kbdi');
  return { ok: true };
}

// Blank what the check rejected, so a wrong number never leaves the worker
function femsScrub(rec, check) {
  if (!rec) return rec;
  const out = { ...rec };
  for (const k of ['fm1', 'fm10', 'fm1hr', 'fm10hr']) if (k in out && impossible(k.replace('hr', ''), out[k])) out[k] = null;
  if (check.ok) return out;
  if (check.hide === 'every') for (const k of ['fm1', 'fm10', 'fm1hr', 'fm10hr']) if (k in out) out[k] = null;
  for (const k of check.hide === 'kbdi' ? ['kbdi'] : ['fm100', 'fm1000', 'erc', 'bi', 'kbdi', 'fm100hr', 'fm1000hr'])
    if (k in out) out[k] = null;
  return out;
}

async function femsHourlyNow(ids) {
  try {
    const now = new Date();
    const iso = d => d.toISOString().slice(0, 19) + 'Z';
    const apiUrl = `https://fems.fs2c.usda.gov/api/ext-climatology/download-nfdr?stationIds=${ids.join(',')}` +
      `&startDate=${iso(new Date(now.getTime() - 6 * 3600e3))}&endDate=${iso(now)}` +
      `&dataFormat=csv&dataset=observation&fuelModels=Y&dateTimeFormat=UTC`;
    const res = await upstream(apiUrl, {}, FEMS_HOURLY_MS);
    if (!res.ok) return {};
    const lines = (await res.text()).trim().split('\n').filter(l => l.trim());
    if (lines.length < 2) return {};
    const header = lines[0].replace(/"/g, '').split(',').map(h => h.trim());
    const ci = name => header.indexOf(name);
    const I = { id: ci('stationId'), t: ci('observationTime'), type: ci('NFDRType'),
                fm1: ci('oneHR_TL_FuelMoisture'), fm10: ci('tenHR_TL_FuelMoisture'),
                fm100: ci('hundredHR_TL_FuelMoisture'), fm1000: ci('thousandHR_TL_FuelMoisture'), kbdi: ci('kbdi') };
    if (I.id < 0 || I.t < 0 || I.fm10 < 0) return {};
    const num = (r, i) => { if (i < 0) return null; const n = parseFloat(r[i]); return isNaN(n) ? null : Math.round(n * 10) / 10; };
    const out = {};
    for (const l of lines.slice(1)) {
      const r = l.replace(/"/g, '').split(',').map(v => v.trim());
      if (I.type >= 0 && r[I.type] !== 'O') continue;
      const rec = { time: r[I.t], fm1: num(r, I.fm1), fm10: num(r, I.fm10), fm100: num(r, I.fm100), fm1000: num(r, I.fm1000), kbdi: num(r, I.kbdi) };
      if (!r[I.id] || !rec.time || (rec.fm1 == null && rec.fm10 == null)) continue;
      if (!out[r[I.id]] || rec.time > out[r[I.id]].time) out[r[I.id]] = rec;
    }
    return out;
  } catch (e) {
    console.error(`[fems-hourly] ${e.name}: ${e.message}`);
    return {};
  }
}

async function handleFEMS(url) {
  const station = getStation(url);
  if (!station) return err('Invalid station', 'one RAWS station id, digits only', 400);
  const now     = new Date();
  const start   = new Date(now.getTime() - KBDI_DAYS * 86400000).toISOString().slice(0, 10);
  const recent  = new Date(now.getTime() - 14 * 86400000).toISOString().slice(0, 10); // older rows only feed the check
  // dataset=all returns observed rows (NFDRType "O") plus FEMS-predicted rows ("F")
  // for today through ~7 days out. Window end extends a week to capture the forecast.
  const fEnd    = new Date(now.getTime() + 8 * 86400000).toISOString().slice(0, 10);
  const apiUrl  = `https://fems.fs2c.usda.gov/api/ext-climatology/download-nfdr-daily-summary/?dataset=all&startDate=${start}&endDate=${fEnd}&dataFormat=csv&stationIds=${station}&fuelModels=Y`;

  // Hourly "now" runs alongside the daily summary; it never fails the request
  const hourlyP = femsHourlyNow([station]);
  const res = await upstream(apiUrl);
  if (!res.ok) return err('FEMS fetch failed', `HTTP ${res.status}`);

  const csv = await res.text();
  if (!csv || csv.length < 50) return err('FEMS returned empty response');

  const lines = csv.trim().split('\n').filter(l => l.trim().length > 0);
  if (lines.length < 2) return err('FEMS CSV has no data rows', `Got ${lines.length} lines`);

  const header = lines[0].replace(/"/g, '').split(',').map(h => h.trim());
  const ci     = name => header.findIndex(h => h === name);
  // Text column by header name; falls back to the old fixed position if FEMS renames it
  const colOr  = (name, fallback) => { const i = ci(name); return i >= 0 ? i : fallback; };
  const nameIdx = colOr('StationName', 0);
  const dateIdx = colOr('ObservationTime', 1);

  const rows    = lines.slice(1).map(l => l.replace(/"/g, '').split(','));
  const typeIdx = ci('NFDRType');
  const typeOf  = r => (typeIdx >= 0 ? r[typeIdx]?.trim() : '') || '';

  const numAt = (r, name) => {
    const idx = ci(name);
    if (idx < 0) return null;
    const v = r[idx]?.trim();
    if (!v || v === '') return null;
    const n = parseFloat(v);
    return isNaN(n) ? null : n;
  };
  const hasData = r => ['1HrFM', '10HrFM', 'ERC', 'KBDI'].some(col => numAt(r, col) != null);

  // Latest observed row with data (forecast rows are excluded so "current" stays measured)
  const dateOf = r => r[dateIdx]?.trim() || '';
  let row = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (typeOf(rows[i]) !== 'F' && dateOf(rows[i]) >= recent && hasData(rows[i])) { row = rows[i]; break; }
  }

  if (!row) return err('FEMS no valid data rows', `${rows.length} rows checked, all empty`);

  const getV = name => numAt(row, name);

  const hourNow = (await hourlyP)[station] || null;
  const check = femsCheck(rows.map(r => ({ date: dateOf(r), type: typeOf(r), fm1: numAt(r, '1HrFM'), fm10: numAt(r, '10HrFM'), fm100: numAt(r, '100HrFM'),
    fm1000: numAt(r, '1000HrFM'), erc: numAt(r, 'ERC'), bi: numAt(r, 'BI'), kbdi: numAt(r, 'KBDI') })), start, hourNow);

  // FEMS-predicted NFDRS values (from NWS gridded forecast run through NFDRS)
  const r1 = v => v != null ? Math.round(v * 10) / 10 : null;
  const forecast = rows
    .filter(r => typeOf(r) === 'F' && hasData(r))
    .map(r => ({
      date:   r[dateIdx]?.trim() || '',
      fm1:    r1(numAt(r, '1HrFM')),
      fm10:   r1(numAt(r, '10HrFM')),
      fm100:  r1(numAt(r, '100HrFM')),
      fm1000: r1(numAt(r, '1000HrFM')),
      erc:    r1(numAt(r, 'ERC')),
      bi:     r1(numAt(r, 'BI')),
      ic:     r1(numAt(r, 'IC')),
      sc:     r1(numAt(r, 'SC')),
      kbdi:   numAt(r, 'KBDI'),
    }))
    .map(r => femsScrub(r, check));

  return json(femsScrub({
    check,   // see femsCheck; rejected values are already null
    snow: isSnow(hourNow || { fm1: getV('1HrFM'), fm10: getV('10HrFM') }),
    forecast,
    stationName: row[nameIdx]?.trim() || 'Unknown',
    stationId:   station,
    obsDate:     row[dateIdx]?.trim() || '',
    header,
    fm1hr:    getV('1HrFM'),
    fm10hr:   getV('10HrFM'),
    fm100hr:  getV('100HrFM'),
    fm1000hr: getV('1000HrFM'),
    erc:      getV('ERC'),
    bi:       getV('BI'),
    kbdi:     getV('KBDI'),
    ic:       getV('IC'),
    sc:       getV('SC'),
    fuelModel: row[ci('FuelModel')]?.trim() || null,
    // Latest HOURLY observation (FEMS NFDRS hourly): { time (UTC ISO), fm1, fm10, fm100, fm1000, kbdi } or null
    now: femsScrub(hourNow, check),
  }, check));
}

// ─────────────────────────────────────────────
// NWS 5-DAY FIRE WEATHER FORECAST
// ─────────────────────────────────────────────
async function handleForecast(url) {
  const { lat, lon } = getCoords(url);

  const ptRes = await upstream(`https://api.weather.gov/points/${lat},${lon}`,
    { headers: { 'User-Agent': NWS_UA } });
  if (!ptRes.ok) return err('NWS points failed for forecast', `HTTP ${ptRes.status}`);
  const ptData = await ptRes.json();

  const fcstUrl    = ptData?.properties?.forecast;
  const hourlyUrl  = ptData?.properties?.forecastHourly;
  if (!fcstUrl) return err('No forecast URL from NWS');

  const [fcRes, hrRes] = await Promise.all([
    upstream(fcstUrl,   { headers: { 'User-Agent': NWS_UA } }),
    hourlyUrl ? upstream(hourlyUrl, { headers: { 'User-Agent': NWS_UA } }).catch(() => null) : Promise.resolve(null),
  ]);
  if (!fcRes.ok) return err('NWS forecast fetch failed', `HTTP ${fcRes.status}`);
  const fcData = await fcRes.json();

  // Build a date→minRH map from hourly periods (afternoon window = peak fire weather)
  const hourlyRH = new Map();
  if (hrRes?.ok) {
    const hrData = await hrRes.json().catch(() => null); // hourly is optional — never fail the forecast
    for (const p of (hrData?.properties?.periods || [])) {
      const date = p.startTime.slice(0, 10);
      const hour = new Date(p.startTime).getUTCHours();
      // Local Kentucky hours roughly 14–21 UTC cover the 9am–4pm fire weather window
      if (hour >= 14 && hour <= 21) {
        const rh = p.relativeHumidity?.value;
        if (rh != null) {
          const cur = hourlyRH.get(date);
          hourlyRH.set(date, cur == null ? rh : Math.min(cur, rh)); // keep min (worst case)
        }
      }
    }
  }

  const periods = fcData?.properties?.periods;
  if (!periods?.length) return err('No forecast periods from NWS');

  // Parse "10 to 20 mph" → 20 (worst case for fire weather)
  function parseWind(str) {
    if (!str) return null;
    const nums = str.match(/\d+/g);
    return nums ? Math.max(...nums.map(Number)) : null;
  }

  // Build day map - daytime period takes priority for fire weather params
  const dayMap = new Map();
  for (const p of periods) {
    const date = p.startTime.slice(0, 10);
    if (p.isDaytime) {
      dayMap.set(date, {
        date,
        maxTemp:    p.temperature,
        wind:       parseWind(p.windSpeed),
        windDir:    p.windDirection,
        rh:         p.relativeHumidity?.value ?? null,
        precip:     p.probabilityOfPrecipitation?.value ?? null,
        shortFcast: p.shortForecast,
        periodName: p.name,       // NWS period this day's values came from ("Tonight", "Friday"…)
        isDaytime:  !!p.isDaytime,
      });
    } else {
      const existing = dayMap.get(date);
      if (existing) {
        // Night RH is usually the day's HIGH — keep it only as a last resort (after the hourly min)
        if (existing.rh == null) existing.nightRh = p.relativeHumidity?.value ?? null;
      } else {
        // "Tonight" case - no daytime period for this date yet
        dayMap.set(date, {
          date,
          maxTemp:    p.temperature,
          wind:       parseWind(p.windSpeed),
          windDir:    p.windDirection,
          rh:         p.relativeHumidity?.value ?? null,
          precip:     p.probabilityOfPrecipitation?.value ?? null,
          shortFcast: p.shortForecast,
          periodName: p.name,       // NWS period this day's values came from ("Tonight", "Friday"…)
          isDaytime:  !!p.isDaytime,
        });
      }
    }
  }

  // Fill any still-null RH from hourly data
  for (const [date, day] of dayMap) {
    if (day.rh == null && hourlyRH.has(date)) day.rh = hourlyRH.get(date);
    if (day.rh == null && day.nightRh != null) day.rh = day.nightRh;
    delete day.nightRh;
  }

  const days = [...dayMap.values()].slice(0, 5);

  // Trend line: plain facts from the forecast days above — no ratings or judgments. The only
  // reference added is the official NWS Jackson Red Flag criteria, when a value reaches them.
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const dayLbl = d => DOW[new Date(d.date + 'T12:00:00Z').getUTCDay()] + (d.isDaytime ? '' : ' night');
  // RH change is daytime-only (min RH), so a humid "Tonight" can't pose as the starting point
  const rhDays  = days.filter(d => d.rh != null && d.isDaytime);
  const wndDays = days.filter(d => d.wind != null);
  const parts = [];
  if (rhDays.length >= 2) {
    const a = rhDays[0], b = rhDays[rhDays.length - 1], dlt = Math.round(b.rh - a.rh);
    parts.push(`Min RH ${a.rh}% ${dayLbl(a)} → ${b.rh}% ${dayLbl(b)} (${dlt === 0 ? 'no change' : `${dlt > 0 ? '+' : '−'}${Math.abs(dlt)} pts`}).`);
  }
  const lowRH = rhDays.length ? rhDays.reduce((m, d) => d.rh < m.rh ? d : m) : null;
  if (lowRH) parts.push(`Lowest RH ${lowRH.rh}% ${dayLbl(lowRH)}.`);
  const maxW = wndDays.length ? wndDays.reduce((m, d) => d.wind > m.wind ? d : m) : null;
  if (maxW) parts.push(`Max wind ${maxW.wind} mph ${dayLbl(maxW)}.`);
  if ((lowRH && lowRH.rh <= 25) || (maxW && maxW.wind >= 15))
    parts.push('NWS Jackson Red Flag criteria: RH ≤ 25%, 20-ft wind ≥ 15 mph, 10-hr FM ≤ 8%.');
  const trend = parts.length ? parts.join(' ') : 'No RH or wind values in this forecast.';

  // updateTime = when the forecaster last issued this forecast (points has no generatedAt)
  return json({ days, trend, generated: fcData?.properties?.updateTime ?? fcData?.properties?.generatedAt ?? null });
}

// ─────────────────────────────────────────────
// NWS ALERTS
// ─────────────────────────────────────────────
async function handleAlerts(url) {
  const { lat, lon } = getCoords(url);
  const res = await upstream(`https://api.weather.gov/alerts/active?point=${lat},${lon}`,
    { headers: { 'User-Agent': NWS_UA } });
  if (!res.ok) return err('NWS alerts failed', `HTTP ${res.status}`);
  const data = await res.json();

  const alerts = (data.features || []).map(f => ({
    event:    f.properties.event,
    headline: f.properties.headline,
    severity: f.properties.severity,
    urgency:  f.properties.urgency,
    onset:    f.properties.onset,
    expires:  f.properties.expires,
    isFire:   /fire|red flag/i.test(f.properties.event),
    // Full NWS text (for tap-to-expand) + issue time and affected areas
    description: f.properties.description ?? null,
    instruction: f.properties.instruction ?? null,
    sent:        f.properties.sent ?? null,
    areaDesc:    f.properties.areaDesc ?? null,
  }));
  // Fire-related alerts first; otherwise keep NWS order (stable sort)
  alerts.sort((a, b) => b.isFire - a.isFire);

  return json({ count: alerts.length, alerts });
}

// ─────────────────────────────────────────────
// NASA FIRMS - VIIRS THERMAL HOTSPOTS
// ─────────────────────────────────────────────
async function handleFIRMS() {
  // Time-enabled ESRI service — use time= epoch parameter (not WHERE clause)
  const now   = Date.now();
  const start = now - 48 * 3600 * 1000;
  const bbox  = '-89.5,36.4,-81.9,39.1';
  const url   = `https://services9.arcgis.com/RHVPKKiFTONKtxq3/arcgis/rest/services/Satellite_VIIRS_Thermal_Hotspots_and_Fire_Activity/FeatureServer/0/query?where=1%3D1&time=${start}%2C${now}&outFields=bright_ti4,frp,daynight,acq_date,acq_time,confidence&geometry=${bbox}&geometryType=esriGeometryEnvelope&spatialRel=esriSpatialRelIntersects&inSR=4326&outSR=4326&f=geojson`;

  const res = await upstream(url);
  if (!res.ok) return err('NASA FIRMS fetch failed', `HTTP ${res.status}`);
  const geojson = await res.json();
  if (geojson?.error) return err('NASA FIRMS service error', `ArcGIS error ${geojson.error.code ?? ''}`.trim());
  if (!geojson?.features) return err('FIRMS returned invalid GeoJSON');

  // acq_utc: satellite pass time, ISO 8601 UTC. This service returns acq_time as a full epoch-ms
  // date field (checked 2026-12-04); classic FIRMS gives HHMM UTC to add to acq_date (midnight UTC).
  const features = geojson.features.map(f => {
    const p = f.properties || {};
    const t = p.acq_time, d = p.acq_date;
    let ms = null;
    if (typeof t === 'number' && t >= 1e10) ms = t;
    else if (t != null && /^\d{1,4}$/.test(String(t)) && typeof d === 'number') {
      const hhmm = String(t).padStart(4, '0');
      ms = d + (+hhmm.slice(0, 2) * 60 + +hhmm.slice(2)) * 60000;
    }
    return { ...f, properties: { ...p, acq_utc: ms != null && Number.isFinite(ms) ? new Date(ms).toISOString() : null } };
  });

  return json({
    count:    features.length,
    features,
    type:     'FeatureCollection',
    source:   'NASA FIRMS VIIRS',
    fetched:  new Date().toISOString(),
  });
}

// ─────────────────────────────────────────────
// NWS FWF - FIRE WEATHER FORECAST TEXT PRODUCT
// Office + fire weather zone come from the NWS points lookup for the
// requested location (SE KY / London → JKL, zone KYZ080). The product is
// filtered to headline + discussion, the zone group covering that location,
// and the days 3-7 outlook.
// ─────────────────────────────────────────────

// Expand a UGC header like "KYZ068-069-080-084>088-114-116-192115-" into zone IDs
function parseUGC(ugc) {
  const zones = new Set();
  let prefix = '';
  const addRange = (a, b) => {
    for (let i = +a; i <= (b ? +b : +a); i++) zones.add(prefix + String(i).padStart(3, '0'));
  };
  for (const tok of ugc.replace(/\s+/g, '').split('-')) {
    let m = tok.match(/^([A-Z]{2}[ZC])(\d{3})(?:>(\d{3}))?$/);
    if (m) { prefix = m[1]; addRange(m[2], m[3]); continue; }
    m = tok.match(/^(\d{3})(?:>(\d{3}))?$/);
    if (m && prefix) addRange(m[1], m[2]);
    // 6-digit expiration timestamp falls through — ignored
  }
  return zones;
}

async function handleFireBrief(url) {
  const { lat, lon } = getCoords(url);

  let office = 'JKL', zone = 'KYZ080'; // London / Laurel Co defaults
  try {
    const ptRes = await upstream(`https://api.weather.gov/points/${lat},${lon}`,
      { headers: { 'User-Agent': NWS_UA } });
    if (ptRes.ok) {
      const p = (await ptRes.json())?.properties;
      if (p?.cwa) office = p.cwa;
      const fz = (p?.fireWeatherZone || '').split('/').pop();
      if (fz) zone = fz;
    }
  } catch (_) { /* keep defaults */ }

  const listRes = await upstream(
    `https://api.weather.gov/products/types/FWF/locations/${office}`,
    { headers: { 'User-Agent': NWS_UA } }
  );
  if (!listRes.ok) return err('FWF product list failed', `HTTP ${listRes.status}`);
  const listData = await listRes.json();

  const productId = listData?.['@graph']?.[0]?.id;
  if (!productId) return err(`No FWF products found for ${office} office`);

  const prodRes = await upstream(
    `https://api.weather.gov/products/${productId}`,
    { headers: { 'User-Agent': NWS_UA } }
  );
  if (!prodRes.ok) return err('FWF product fetch failed', `HTTP ${prodRes.status}`);
  const prodData = await prodRes.json();
  const fullText = prodData.productText || '';

  // Split into $$-delimited segments; zone segments start with a UGC header
  const UGC_RE = /^([A-Z]{2}[ZC]\d{3}[0-9A-Z>\-\n]*?\d{6}-)[ \t]*$/m;
  const chunks = fullText.split(/^\$\$[ \t]*$/m);
  let intro = '', zoneSeg = null, zoneAreas = null, extended = '';

  chunks.forEach((chunk, i) => {
    const m = chunk.match(UGC_RE);
    if (!m) {
      if (i === 0) intro = chunk;
      else if (/FORECAST FOR DAYS|EXTENDED/i.test(chunk)) extended = chunk;
      return;
    }
    if (i === 0) intro = chunk.slice(0, m.index);
    if (!zoneSeg && parseUGC(m[1]).has(zone)) {
      zoneSeg   = chunk.slice(m.index + m[0].length);
      // First non-blank line after UGC = county list ("Rockcastle-Jackson-Laurel-...")
      const areaLines = [];
      for (const l of zoneSeg.split('\n').map(s => s.trim())) {
        if (!l) { if (areaLines.length) break; continue; }
        if (/^Including/i.test(l)) break;
        areaLines.push(l);
      }
      zoneAreas = areaLines.join('').replace(/-$/, '').split('-').join(', ');
    }
  });

  const filtered = zoneSeg != null;
  const text = filtered
    ? [intro.trim(), zoneSeg.trim(), extended.trim()].filter(Boolean).join('\n\n')
    : fullText;

  return json({
    issuedAt:  prodData.issuanceTime,
    office:    prodData.issuingOffice,
    productId,
    zone,
    zoneAreas,
    filtered,
    text,
  });
}

// ─────────────────────────────────────────────
// FEMS CLIMATOLOGY - how today's ERC/BI compares
// Pulls every observed day for the last 20 full years, keeps the
// days within ±15 days of the requested date's day-of-year, and
// returns the sorted ERC and BI values so the page can compute
// "higher than X% of days at this time of year".
// ─────────────────────────────────────────────
async function handleFemsClim(url) {
  const station = getStation(url);
  if (!station) return err('Invalid station', 'one RAWS station id, digits only', 400);
  const date    = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return err('date must be YYYY-MM-DD', '', 400);
  const lastYr  = new Date().getUTCFullYear() - 1;
  const firstYr = lastYr - 19;
  const apiUrl  = `https://fems.fs2c.usda.gov/api/ext-climatology/download-nfdr-daily-summary/?dataset=all&startDate=${firstYr}-01-01&endDate=${lastYr}-12-31&dataFormat=csv&stationIds=${station}&fuelModels=Y`;

  const res = await upstream(apiUrl, {}, SLOW_UPSTREAM_MS);
  if (!res.ok) return err('FEMS history fetch failed', `HTTP ${res.status}`);
  const lines = (await res.text()).trim().split(/\r?\n/);
  if (lines.length < 2) return err('FEMS history empty');

  const header = lines[0].replace(/"/g, '').split(',').map(h => h.trim());
  const iDate = header.indexOf('ObservationTime');
  const iType = header.indexOf('NFDRType');
  const iERC  = header.indexOf('ERC');
  const iBI   = header.indexOf('BI');
  const iK    = header.indexOf('KBDI');
  const iT    = header.indexOf('1000HrFM');
  const iH    = header.indexOf('100HrFM');
  if (iDate < 0 || iERC < 0 || iBI < 0) return err('FEMS history: unexpected columns', 'ObservationTime/ERC/BI missing');

  const doy = d => Math.floor((Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) - Date.UTC(+d.slice(0, 4), 0, 0)) / 86400000);
  const target = doy(date);
  const near   = d => { const x = Math.abs(doy(d) - target); return Math.min(x, 365 - x) <= 15; };

  const erc = [], bi = [];
  const years = new Set();
  const hist = lines.slice(1).map(l => l.replace(/"/g, '').split(','))
    .filter(r => r[iDate] && !(iType >= 0 && r[iType] === 'F')).sort((a, b) => a[iDate] < b[iDate] ? -1 : 1);
  let prev = null, skipTo = 0;
  for (const r of hist) {
    const d = r[iDate].slice(0, 10);
    // Days just after a restart of the fuel model are wrong (ERC reads near 0), so they are not history
    const cur = { date: d, kbdi: parseFloat(r[iK]), fm1000: parseFloat(r[iT]), fm100: parseFloat(r[iH]) || null };
    if (!isNaN(cur.kbdi) && !isNaN(cur.fm1000)) {
      if (prev && dayMs(d) - dayMs(prev.date) <= GAP_DAYS * 86400000 && femsRestart(prev, cur)) skipTo = dayMs(d) + SETTLE_DAYS * 86400000;
      prev = cur;
    }
    if (!near(d) || dayMs(d) < skipTo) continue;
    const e = parseFloat(r[iERC]), b = parseFloat(r[iBI]);
    if (!isNaN(e) && !impossible('erc', e)) { erc.push(e); years.add(d.slice(0, 4)); }
    if (!isNaN(b) && !impossible('bi', b)) bi.push(b);
  }
  if (erc.length < 100) return err('Not enough history at this station', `${erc.length} days`);

  const yrs = [...years].sort();
  return json({
    station, date, fuelModel: 'Y',
    firstYear: +yrs[0], lastYear: +yrs[yrs.length - 1], years: yrs.length,
    erc: erc.sort((a, b) => a - b),
    bi:  bi.sort((a, b) => a - b),
  });
}

// ─────────────────────────────────────────────
// FUEL MOISTURE MAP LAYERS
// ─────────────────────────────────────────────

// Dead fuel moisture for many RAWS in one FEMS request — latest observed row
// plus FEMS-predicted rows (today → ~7 days) per station.
async function handleFmStations(url) {
  const ids = (url.searchParams.get('stations') || '')
    .split(',').map(s => s.trim()).filter(s => /^\d+$/.test(s)).slice(0, 30);
  if (!ids.length) return err('No valid station ids', '', 400);

  const now   = new Date();
  const start = new Date(now.getTime() - 4 * 86400000).toISOString().slice(0, 10);
  const end   = new Date(now.getTime() + 8 * 86400000).toISOString().slice(0, 10);
  const apiUrl = `https://fems.fs2c.usda.gov/api/ext-climatology/download-nfdr-daily-summary/?dataset=all&startDate=${start}&endDate=${end}&dataFormat=csv&stationIds=${ids.join(',')}&fuelModels=Y`;

  const hourlyP = femsHourlyNow(ids);   // never fails the request
  const res = await upstream(apiUrl, {}, SLOW_UPSTREAM_MS);
  if (!res.ok) return err('FEMS fetch failed', `HTTP ${res.status}`);
  const lines = (await res.text()).trim().split('\n').filter(l => l.trim());
  if (lines.length < 2) return err('FEMS returned no rows');

  const header = lines[0].replace(/"/g, '').split(',').map(h => h.trim());
  const ci = name => header.indexOf(name);
  const I = { name: ci('StationName'), date: ci('ObservationTime'), type: ci('NFDRType'), id: ci('StationId'),
              fm1: ci('1HrFM'), fm10: ci('10HrFM'), fm100: ci('100HrFM'), fm1000: ci('1000HrFM'),
              t1: ci('Min1HrFMTime'), t10: ci('Min10HrFMTime') };
  const num = (r, i) => {
    if (i < 0) return null;
    const n = parseFloat(r[i]);
    return isNaN(n) ? null : Math.round(n * 10) / 10;
  };

  const stations = {};
  for (const l of lines.slice(1)) {
    const r = l.replace(/"/g, '').split(',').map(v => v.trim());
    const id = r[I.id];
    if (!id) continue;
    // FEMS daily summary: 1-hr/10-hr are the day's MINIMUM; tN = hour (0-23) it occurs
    const rec = { date: r[I.date], fm1: num(r, I.fm1), fm10: num(r, I.fm10), fm100: num(r, I.fm100), fm1000: num(r, I.fm1000),
                  t1: num(r, I.t1), t10: num(r, I.t10) };
    if (rec.fm1 == null && rec.fm10 == null) continue;
    const st = stations[id] || (stations[id] = { name: r[I.name], obs: null, forecast: [] });
    if (r[I.type] === 'F') st.forecast.push(rec);
    else if (!st.obs || rec.date > st.obs.date) st.obs = rec;
  }
  for (const st of Object.values(stations)) st.forecast.sort((a, b) => a.date.localeCompare(b.date));
  // Latest hourly observation per station ("now"); null when FEMS hourly has nothing recent
  const hourly = await hourlyP;
  for (const [id, st] of Object.entries(stations)) st.now = hourly[id] || null;

  return json({ source: 'FEMS NFDRS (observed + FEMS forecast; now = FEMS hourly)', stations });
}

// WFAS (USFS) 100-hr dead fuel moisture forecast, 2.5 km NDFD grid.
// Files are national (~11 MB each); we byte-range only the rows covering KY
// and resample to a regular grid whose rows are evenly spaced in Web Mercator,
// so the client can draw it as one image overlay without distortion.
// (WFAS's 2.5 km 1000-hr grid is NOT used: on 2026-11-20 it read ~35% where
// FEMS stations and WFAS's own station-based map read ~18%.)
const WFAS_MOIST = 'https://www.wfas.net/data/moistures';
const FMGRID_BOX = { s: 36.45, n: 39.2, w: -89.65, e: -81.9, step: 0.025 };

async function handleFmGrid(url) {
  const day = parseInt(url.searchParams.get('day') || '0', 10);
  if (!(day >= 0 && day <= 6)) return err('day must be 0-6', '', 400);
  const base = `${WFAS_MOIST}/fm100_day${day}`;

  const hdrRes = await upstream(`${base}.hdr`);
  if (!hdrRes.ok) return err('WFAS header fetch failed', `HTTP ${hdrRes.status}`);
  const H = {};
  for (const line of (await hdrRes.text()).split('\n')) {
    const [k, v] = line.trim().split(/\s+/);
    if (k) H[k.toLowerCase()] = v;
  }
  const nc = +H.ncols, nr = +H.nrows, cs = +H.cellsize, xll = +H.xllcorner, yll = +H.yllcorner;
  const nodata = +H.nodata_value, little = (H.byteorder || 'lsbfirst').toLowerCase() === 'lsbfirst';
  if (!nc || !nr || !cs) return err('WFAS header unreadable');

  // NDFD Lambert Conformal Conic on a sphere (from the .prj): R 6371000,
  // standard parallel 25°, origin 25°N, central meridian -95°.
  const R = 6371000, p = 25 * Math.PI / 180, n = Math.sin(p);
  const F = Math.cos(p) * Math.tan(Math.PI / 4 + p / 2) ** n / n;
  const rho0 = R * F / Math.tan(Math.PI / 4 + p / 2) ** n;
  const toRC = (lat, lon) => {
    const rho = R * F / Math.tan(Math.PI / 4 + lat * Math.PI / 360) ** n;
    const th = n * (lon + 95) * Math.PI / 180;
    const x = rho * Math.sin(th), y = rho0 - rho * Math.cos(th);
    return [nr - 1 - Math.floor((y - yll) / cs), Math.floor((x - xll) / cs)];
  };

  // Output grid: columns even in lon, rows even in Mercator Y
  const B = FMGRID_BOX;
  const mY = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
  const iY = y => (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI;
  const nx = Math.round((B.e - B.w) / B.step);
  const ny = Math.round((B.n - B.s) / B.step);
  const yN = mY(B.n), yS = mY(B.s);

  const idx = new Int32Array(nx * ny * 2);
  let rMin = Infinity, rMax = -Infinity;
  for (let j = 0; j < ny; j++) {
    const lat = iY(yN - (j + 0.5) * (yN - yS) / ny);
    for (let i = 0; i < nx; i++) {
      const lon = B.w + (i + 0.5) * B.step;
      const [r, c] = toRC(lat, lon);
      idx[(j * nx + i) * 2] = r; idx[(j * nx + i) * 2 + 1] = c;
      if (r < rMin) rMin = r;
      if (r > rMax) rMax = r;
    }
  }
  rMin = Math.max(0, rMin); rMax = Math.min(nr - 1, rMax);

  const first = rMin * nc * 4, last = (rMax + 1) * nc * 4 - 1;
  const fltRes = await upstream(`${base}.flt`, { headers: { Range: `bytes=${first}-${last}` } });
  if (fltRes.status !== 206 && fltRes.status !== 200) return err('WFAS grid fetch failed', `HTTP ${fltRes.status}`);
  const buf = await fltRes.arrayBuffer();
  const dv = new DataView(buf);
  const skip = fltRes.status === 200 ? first : 0; // server ignored Range → full file

  // Values in tenths of a percent; -1 = no data (outside CONUS / water)
  const vals = new Array(nx * ny);
  for (let k = 0; k < nx * ny; k++) {
    const r = idx[k * 2], c = idx[k * 2 + 1];
    let v = -1;
    if (r >= rMin && r <= rMax && c >= 0 && c < nc) {
      const off = skip + ((r - rMin) * nc + c) * 4;
      if (off + 4 <= buf.byteLength) {
        const f = dv.getFloat32(off, little);
        if (isFinite(f) && f !== nodata && f > 0 && f < 100) v = Math.round(f * 10);
      }
    }
    vals[k] = v;
  }

  // Date the grid was produced (WFAS runs once each morning) → day 0 = that date
  const lm = fltRes.headers.get('Last-Modified') || hdrRes.headers.get('Last-Modified');
  const issued = lm ? new Date(lm).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) : null;
  const valid = issued
    ? new Date(new Date(issued + 'T12:00:00Z').getTime() + day * 86400000).toISOString().slice(0, 10)
    : null;

  return json({
    source: 'USFS WFAS — NFDRS 100-hr dead fuel moisture forecast (NWS NDFD 2.5 km grid)',
    var: 'fm100', day, issued, valid, lastModified: lm,
    bounds: { s: B.s, n: B.n, w: B.w, e: B.e }, nx, ny, scale: 0.1,
    values: vals,
  });
}
