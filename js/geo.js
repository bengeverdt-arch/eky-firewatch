// ── Browser geolocation + RAWS auto-selection ──
// resolveLocation() only decides WHERE (state.LAT/LON + RAWS station).
// loadAll() in main.js does all data fetching afterward, once, in order.
import { state, RAWS_STATIONS } from './state.js';
import { DIAG } from './diag.js';
import { updateUserMarker, updateMapRawsSelection } from './map.js';
import { gpsPrefOn, setGpsPref, renderGpsBtn } from './gpsbtn.js';

let gpsFail = null;   // 'blocked' | 'nofix' | null — why the last GPS attempt failed
let gpsAcc  = null;   // accuracy (m) of the last GPS fix
// updating: a recent (≤ 30 min) cached fix is in use while a fresh fix is still pending
function gpsButton(stateName, updating = false) {
  const el = document.getElementById('gpsBtn');
  renderGpsBtn(el, stateName, gpsAcc);
  if (el && updating && stateName === 'on') {
    el.textContent = el.dataset.compact === '1' ? '◉ GPS…' : '◉ GPS · updating…';
    el.title = 'Using your last GPS fix (under 30 min old) while a fresh fix comes in. Tap to turn GPS off.';
  }
}

// Last good GPS fix, so the page can load data immediately instead of waiting up to 10 s for
// a fresh fix. A fresh fix is then taken in the background (refineGps).
const LAST_KEY = 'fwLastGps', LAST_MAX_MS = 30 * 60000;
function saveLastFix(pos) {
  try { localStorage.setItem(LAST_KEY, JSON.stringify({ lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy, t: Date.now() })); } catch { /* ignore */ }
}
function lastFix() {
  try {
    const f = JSON.parse(localStorage.getItem(LAST_KEY) || 'null');
    if (f && typeof f.lat === 'number' && typeof f.lon === 'number' && Date.now() - f.t < LAST_MAX_MS) return f;
  } catch { /* ignore */ }
  return null;
}

const DEFAULT_LOC = { lat: 37.129, lon: -84.083 }; // London, KY

function haverMi(lat1, lon1, lat2, lon2) {
  const R = 3958.8;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 +
    Math.cos(lat1*Math.PI/180) * Math.cos(lat2*Math.PI/180) * Math.sin(dLon/2)**2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

async function getUserElevation(lat, lon) {
  try {
    // units=Feet: the service defaults to METERS (227.8 vs 747 ft at 37.6,-83.7), and RAWS
    // station elevations here are feet. 6 s cap (USGS often takes 2–8 s) so it can't hold up the page for long.
    const res = await fetch(
      `https://epqs.nationalmap.gov/v1/json?x=${lon}&y=${lat}&wkid=4326&units=Feet&includeDate=false`,
      { signal: AbortSignal.timeout ? AbortSignal.timeout(6000) : undefined }
    );
    if (!res.ok) return null;
    const d = await res.json();
    const v = parseFloat(d.value);
    return isNaN(v) ? null : v; // elevation in feet
  } catch {
    return null;
  }
}

// Score a RAWS station by distance + elevation match.
// Lower score = better fit.
// Elevation diff of 300 ft counts as 1 extra mile in the score.
function scoreStation(s, lat, lon, userElev) {
  const distMi   = haverMi(lat, lon, s.lat, s.lon);
  const elevDiff = userElev != null ? Math.abs(s.elev - userElev) / 300 : 0;
  return distMi + elevDiff;
}

function gpsPosition() {
  return new Promise(resolve => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      pos => { gpsFail = null; gpsAcc = pos.coords.accuracy; saveLastFix(pos); resolve(pos); },
      err => {
        gpsFail = err.code === 1 ? 'blocked' : 'nofix';
        DIAG.warn('GEO', `GPS unavailable (${err.message}) — using London KY default`); resolve(null);
      },
      { timeout: 10000, maximumAge: 60000 }
    );
  });
}

// Pick best RAWS for the current location (no fetch — loadAll fetches FEMS after)
async function selectRaws() {
  const startStation = state.FEMS_STATION; // user may pick a station while elevation loads
  const userElev = await getUserElevation(state.LAT, state.LON);
  if (userElev != null) DIAG.info('GEO', `Ground elevation: ${Math.round(userElev)} ft`);
  else DIAG.warn('GEO', 'Elevation unavailable — scoring by distance only');

  let best = null, bestScore = Infinity;
  for (const s of RAWS_STATIONS) {
    const score = scoreStation(s, state.LAT, state.LON, userElev);
    if (score < bestScore) { bestScore = score; best = s; }
  }
  if (state.FEMS_STATION !== startStation) { DIAG.info('GEO', 'Station picked by hand during lookup — kept'); return; }
  if (best && best.id !== state.FEMS_STATION) {
    const distMi  = haverMi(state.LAT, state.LON, best.lat, best.lon).toFixed(1);
    const elevStr = userElev != null ? `, your elev ~${Math.round(userElev)} ft` : '';
    DIAG.ok('GEO', `Auto-selected RAWS: ${best.name} — ${distMi} mi, ${best.elev} ft${elevStr}`);
    state.FEMS_STATION = best.id;
    updateMapRawsSelection(best.id);
    const sel = document.getElementById('rawsSelect');
    if (sel) sel.value = best.id;
  }
}

// Decide location: saved manual pin → GPS → London default.
// RAWS auto-select only runs when the location actually moved, so a station
// the user picked by hand survives the 10-minute refresh.
export async function resolveLocation() {
  const prev = { lat: state.LAT, lon: state.LON, src: state.locationSource };

  let loc = null, src = 'default';
  const saved = localStorage.getItem('fwManualLoc');
  if (saved) {
    try {
      const { lat, lon } = JSON.parse(saved);
      if (typeof lat === 'number' && typeof lon === 'number') { loc = { lat, lon }; src = 'manual'; }
    } catch { localStorage.removeItem('fwManualLoc'); }
  }
  let refine = false;
  if (!loc && gpsPrefOn()) {
    const cached = lastFix();
    if (cached) {
      // Load with the recent fix now; take a fresh one in the background after the data is up
      loc = { lat: cached.lat, lon: cached.lon }; src = 'gps'; gpsAcc = cached.acc; refine = true;
      DIAG.info('GEO', `Using last GPS fix from ${Math.round((Date.now() - cached.t) / 60000)} min ago; refreshing in background`);
    } else {
      DIAG.info('GEO', 'Requesting GPS location');
      gpsButton('locating');
      const pos = await gpsPosition();
      if (pos) { loc = { lat: pos.coords.latitude, lon: pos.coords.longitude }; src = 'gps'; }
      else if (!navigator.geolocation) gpsFail = 'nofix';
    }
  }
  if (!loc) loc = DEFAULT_LOC;
  gpsButton(src === 'manual' ? 'pin' : src === 'gps' ? 'on' : !gpsPrefOn() ? 'off' : (gpsFail || 'nofix'), refine);

  state.LAT = loc.lat;
  state.LON = loc.lon;
  state.locationSource = src;
  if (src !== 'default') DIAG.ok('GEO', `${src === 'gps' ? 'GPS' : 'Manual pin'}: ${loc.lat.toFixed(4)}, ${loc.lon.toFixed(4)}`);

  updateUserMarker(state.LAT, state.LON);

  const moved = !state.located || src !== prev.src ||
    haverMi(prev.lat, prev.lon, state.LAT, state.LON) > 0.5;
  state.located = true;
  // Not awaited: the elevation lookup can take 2–8 s and only the FEMS station choice needs it.
  // loadAll starts NWS / forecast / alerts now and waits on rawsReady only before FEMS.
  const rawsReady = moved ? selectRaws() : Promise.resolve();
  return { refine, rawsReady };
}

// Background GPS check after a load that used the cached fix.
// Returns true if the caller should reload (moved > 0.5 mi, or GPS is now blocked).
export async function refineGps() {
  if (state.locationSource !== 'gps') return false;
  const pos = await gpsPosition();
  // The user may have turned GPS off / dropped a pin while we waited — don't override that
  if (state.locationSource !== 'gps' || !gpsPrefOn() || localStorage.getItem('fwManualLoc')) return false;
  if (!pos) {
    if (gpsFail === 'blocked') {                // permission revoked → stop pretending we have GPS
      try { localStorage.removeItem(LAST_KEY); } catch { /* ignore */ }
      return true;
    }
    gpsButton('on');                            // no fresh fix; keep the recent one
    return false;
  }
  const d = haverMi(state.LAT, state.LON, pos.coords.latitude, pos.coords.longitude);
  gpsButton('on');
  if (d > 0.5) { DIAG.info('GEO', `Moved ${d.toFixed(1)} mi since last fix — reloading`); return true; }
  return false;
}

// ── Manual location (pin-drop) ──
export function setManualLocation(lat, lon) {
  localStorage.setItem('fwManualLoc', JSON.stringify({ lat, lon }));
  DIAG.ok('GEO', `Manual pin saved: ${lat.toFixed(4)}, ${lon.toFixed(4)}`);
}

export function clearManualLocation() {
  localStorage.removeItem('fwManualLoc');
  DIAG.info('GEO', 'Manual location cleared — requesting GPS');
}

// GPS toggle: ON → clear any pin and use GPS; OFF → keep pin if any, else London. Caller reloads.
export function toggleGpsPref() {
  if (state.locationSource === 'gps') {
    setGpsPref(false);
    DIAG.info('GEO', 'GPS turned off');
  } else {
    setGpsPref(true);
    clearManualLocation();
  }
}
