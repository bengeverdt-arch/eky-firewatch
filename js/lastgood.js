// ── Last good readings, saved on this phone ──
// Shown only when live data fails, always marked as saved with their time. They are never put into
// state.wx, so the Red Flag check, front note and 1-hr estimate can't use them as current.
const WX_KEY = 'fwLastWx', FUEL_KEY = 'fwLastFuel';
const WX_MAX_MS = 6 * 3600e3, WX_MAX_MI = 10;   // weather: 6 h, and only near where it was saved
const FUEL_MAX_MS = 24 * 3600e3;                // fuel moisture and fire danger: 24 h, per station
export const FUEL_FAST_MS = 6 * 3600e3;         // the 10-hr changes within hours

const read = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } };
const miles = (a, b, c, d) => Math.hypot((a - c) * 69, (b - d) * 69 * Math.cos(a * Math.PI / 180));

export function saveWx(lat, lon, wx, sources, timestamp) {
  const at = Date.parse(timestamp);
  if (wx.temp == null && wx.rh == null && wx.wind == null) return;
  write(WX_KEY, { lat, lon, wx, sources, at: isNaN(at) ? Date.now() : at });
}
export function loadWx(lat, lon) {
  const s = read(WX_KEY);
  return s?.wx && Date.now() - s.at < WX_MAX_MS && miles(lat, lon, s.lat, s.lon) <= WX_MAX_MI ? s : null;
}

export function saveFuel(station, fm) {
  const { fm10, fm100, fm1000, erc, bi, kbdi, obsDate } = fm;
  if ([fm10, fm100, fm1000, erc].every(v => v == null)) return;
  const all = read(FUEL_KEY) || {};
  for (const k of Object.keys(all)) if (!(Date.now() - all[k]?.at < FUEL_MAX_MS)) delete all[k];
  all[station] = { fm10, fm100, fm1000, erc, bi, kbdi, obsDate, name: fm.station, at: fm.nowAt ? +fm.nowAt : Date.now() };
  write(FUEL_KEY, all);
}
export function loadFuel(station) {
  const s = read(FUEL_KEY)?.[station];
  return s && Date.now() - s.at < FUEL_MAX_MS ? s : null;
}
