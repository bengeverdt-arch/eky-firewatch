// ── KDF FIRES page: shared helpers (no DOM, no Leaflet) ──

export const WORKER = 'https://dark-recipe-12d3.bengeverdt.workers.dev';
// The worker's edge cache is keyed by URL and survives worker deploys. Bump this when a /kdf*
// response shape changes so the page never reads a pre-deploy cached copy.
// (Constant per release — never per request, or the 60 s cache stops protecting D1.)
export const API_V = 1;
export const DEFAULT_LOC = { lat: 37.129, lon: -84.083, label: 'London, KY (default)', source: 'default' };

// Ongoing = still being worked. Controlled/Out/Closed are not.
export const ONGOING = new Set(['Reported', 'Active', 'Contained']);
export const FILTER_STATUSES = ['Reported', 'Active', 'Contained', 'Controlled'];

// Status → CSS variable (defined in css/kdf.css). Unknown statuses fall back to "other".
const ST_VAR = { reported: '--st-reported', active: '--st-active', contained: '--st-contained',
                 controlled: '--st-controlled', out: '--st-out', closed: '--st-out' };
export function statusColor(status) {
  const v = ST_VAR[String(status || '').toLowerCase()] || '--st-other';
  return getComputedStyle(document.documentElement).getPropertyValue(v).trim() || '#8c97b5';
}

// Escape anything from the feed before it goes into innerHTML
export function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── Time ──
export const toDate = s => (s ? new Date(s) : null);
export function fmtDT(d) {
  if (!d || isNaN(d)) return '—';
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
export function fmtTime(d) {
  if (!d || isNaN(d)) return '—';
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}
export function ago(d) {
  if (!d || isNaN(d)) return '—';
  const m = Math.round((Date.now() - d) / 60000);
  if (m < 1)  return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} hr ago`;
  return `${Math.floor(h / 24)}d ${h % 24}h ago`;
}
export const minutesSince = d => (d && !isNaN(d) ? (Date.now() - d) / 60000 : Infinity);

// ── Geo ──
const R_MI = 3958.8;
const rad = x => x * Math.PI / 180, deg = x => x * 180 / Math.PI;
export function distMi(lat1, lon1, lat2, lon2) {
  const dLa = rad(lat2 - lat1), dLo = rad(lon2 - lon1);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLo / 2) ** 2;
  return 2 * R_MI * Math.asin(Math.sqrt(h));
}
// Initial great-circle bearing, 0–360° clockwise from true north
export function bearing(lat1, lon1, lat2, lon2) {
  const y = Math.sin(rad(lon2 - lon1)) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lon2 - lon1));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}
// Point at distance (mi) and bearing from a start point
export function destination(lat, lon, brgDeg, mi) {
  const d = mi / R_MI, b = rad(brgDeg), la1 = rad(lat), lo1 = rad(lon);
  const la2 = Math.asin(Math.sin(la1) * Math.cos(d) + Math.cos(la1) * Math.sin(d) * Math.cos(b));
  const lo2 = lo1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la1), Math.cos(d) - Math.sin(la1) * Math.sin(la2));
  return [deg(la2), ((deg(lo2) + 540) % 360) - 180];
}
const CARD = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const cardinal = b => CARD[Math.round(((b % 360) + 360) % 360 / 22.5) % 16];
export const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

// ── Numbers ──
export function fmtAcres(v) {
  if (v == null || isNaN(v)) return '—';
  if (v < 10) return String(Math.round(v * 100) / 100);
  return Math.round(v).toLocaleString();
}
export const fmtNum = v => (v == null || isNaN(v) ? '—' : String(Math.round(v)));

// ── Fetch with timeout ──
// Errors from a dead/slow connection get err.network = true (the health strip says "NO CONNECTION"
// only for those). opts.res = {} → filled with { headers } of the answer (e.g. x-fw-saved from sw.js).
export async function fetchJSON(path, timeoutMs = 15000, opts = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  const netErr = msg => Object.assign(new Error(msg), { network: true });
  try {
    let res;
    try { res = await fetch(`${WORKER}${path}`, { signal: ctl.signal }); }
    catch (e) { throw e.name === 'AbortError' ? netErr(`timed out after ${timeoutMs / 1000}s`) : netErr(e.message || 'network error'); }
    if (opts.res) opts.res.headers = res.headers;
    const body = await res.json().catch(e => {               // bad JSON → null; connection died mid-answer → network
      if (e.name === 'AbortError') throw netErr(`timed out after ${timeoutMs / 1000}s`);
      if (e.name === 'TypeError') throw netErr(e.message || 'network error');
      return null;
    });
    if (!res.ok || !body || body.error) {
      const msg = body?.message ? `${body.message}${body.detail ? ` (${body.detail})` : ''}` : `HTTP ${res.status}`;
      throw new Error(msg);
    }
    return body;
  } finally {
    clearTimeout(t);
  }
}

// Safe localStorage (private windows / blocked storage)
export const store = {
  get(k)    { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};
