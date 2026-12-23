// ── KDF FIRES page: entry point ──
import { kstate, saveFilters } from './state.js';
import { ONGOING, DEFAULT_LOC, API_V, fetchJSON, toDate, distMi, bearing, minutesSince, ago, fmtTime, esc, store } from './util.js';
import { initMap, setBasemap, toggleImagery, drawMe, drawIncidents, fitAll, flyTo, toggleFirms, mapNote } from './map.js';
import { initList, renderChips, renderList, renderFrom, sortedVisible, setListOpen } from './list.js';
import { initDrawer, openDrawer, closeDrawerEl, isOpen, updateDrawerDist } from './drawer.js';
import { initEnroute, update as updateRoute, isActive as routeActive } from './enroute.js';
import { initPin, dropPin, pinLabel, refreshPinWeather } from './pin.js';
import { savePin, gpsPrefOn, setGpsPref, renderGpsBtn, primeGpsPrompt, gpsDenied, showGpsHelp } from '../gpsbtn.js';
import { fetchResponded } from '../responded.js';
import { savedMaps, syncMaps, buildingNow, autoOn, setAutoOn } from './mapbtn.js';

// Web fonts start as media="print" so they never hold up the first paint (no signal = no wait).
// Switching media here (after parsing) doesn't block either. Was an inline onload=, which the
// security policy in _headers now blocks.
const fontCss = document.getElementById('fontCss');
if (fontCss) fontCss.media = 'all';

// Crew response log state for the drawer's "✓ responded" control
async function loadResponded() {
  const started = Date.now();
  try {
    const fires = await fetchResponded();
    // A save made after this request started is newer than what we just got — keep it
    if ((kstate.respondedSavedAt || 0) > started) return;
    kstate.responded = new Map(fires.map(f => [f.number, f.marked_at]));
    kstate.respondedOk = true;
  } catch {
    kstate.respondedOk = false; // hides the control rather than showing a broken one
  }
}

const REFRESH_MS = 2 * 60 * 1000; // worker caches /kdf 60 s; the poller updates every 5 min
// Health thresholds (minutes since the last successful poll). Poller runs every 5 min.
const FRESH_MIN = 12, DELAYED_MIN = 30;
const KNOWN_STATUSES = ['Reported', 'Active', 'Contained', 'Controlled', 'Out', 'Closed'];
const DROPPED_DAYS = 14; // "Show recently dropped" = fires that left KDF's list in the last 2 weeks

// ── Last good fire list, saved on the phone so the page has something to show with no signal ──
const SAVE_KEY = 'fwKdfLast', SAVE_MAX_DAYS = 7;
function saveList(d) {
  try { store.set(SAVE_KEY, JSON.stringify({ t: Date.now(), d })); } catch { /* storage full — skip */ }
}
// allIncidents = everything /kdf sent (incl. recently dropped); incidents = what the screen shows
function setIncidents(features) {
  kstate.allIncidents = features.map(normalize).filter(Boolean);
  applyDropped();
}
// + DROPPED on/off → screen list from what we already have (works with no signal)
function applyDropped() {
  const all = kstate.allIncidents;
  if (!all) return; // nothing loaded or saved yet → keep "loading"
  kstate.incidents = kstate.showDropped ? all : all.filter(i => i.inFeed);
}
function restoreList() {
  try {
    const s = JSON.parse(store.get(SAVE_KEY) || 'null');
    if (!s || !Array.isArray(s.d?.features) || Date.now() - s.t > SAVE_MAX_DAYS * 864e5) return;
    setIncidents(s.d.features);
    kstate.meta = s.d.meta || null;
    kstate.lastLoadOk = new Date(s.t);   // the health strip ages everything from this
    kstate.fromSaved = true;             // until the first fresh load succeeds
  } catch { /* ignore */ }
}

// ── "✓ Maps on this phone: …" (top of the fire list) ──
async function renderMaps() {
  const el = document.getElementById('kdfMaps');
  const maps = await savedMaps(), building = buildingNow();
  if (kstate.savedMapCount !== maps.length) { kstate.savedMapCount = maps.length; renderHealth(); mapNote(); }
  if (!maps.length && !building) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = (maps.length ? '✓ MAPS ON THIS PHONE: ' + maps.map(m => {
    const i = kstate.incidents.find(x => x.number === m.number);
    if (i) return `<button class="kmap-link" data-n="${esc(i.number)}">${esc(i.name)}</button>`;
    // Fire not in the list on screen (left KDF's list / dropped fires hidden) → open its saved PDF directly
    return `<a class="kmap-link" href="${esc(m.path)}" target="_blank">${esc(pinLabel(m.number, m.name) || m.name || '#' + m.number)} (map)</a>`;
  }).join(' · ') : '') +
    (building ? `<span class="kmap-busy">${maps.length ? ' · ' : ''}⟳ building ${esc(building)} map…</span>` : '');
}

// Auto-build maps of nearby fires + clear old ones (js/kdf/mapbtn.js). Runs after each load,
// and when you've moved 2+ mi (or first get a GPS fix) between loads.
let autoAt = null;
function autoMaps(force) {
  const { lat, lon, source } = kstate.me;
  if (!force && autoAt && autoAt.source === source && distMi(autoAt.lat, autoAt.lon, lat, lon) < 2) return;
  autoAt = { lat, lon, source };
  // fresh = the list on screen came over the network, without error, less than 5 min ago
  const fresh = !kstate.lastLoadError && !kstate.fromSaved && !!kstate.lastLoadOk && minutesSince(kstate.lastLoadOk) < 5;
  syncMaps({ incidents: kstate.allIncidents || kstate.incidents, me: kstate.me, fresh }).catch(() => {});
}

// ── Normalize one /kdf feature into what the UI uses ──
function normalize(f) {
  const p = f.properties || {};
  const [lon, lat] = f.geometry?.coordinates || [];
  if (typeof lat !== 'number' || typeof lon !== 'number' || !p.number) return null;
  // KDF capitalizes statuses today; normalize case so "active" can't slip past filters/colors
  const raw = String(p.status || 'Unknown');
  const status = KNOWN_STATUSES.find(s => s.toLowerCase() === raw.toLowerCase()) || raw;
  return {
    number: String(p.number), code: p.code, name: p.name || 'Unnamed', status,
    ongoing: ONGOING.has(status) && p.in_feed !== 0, // a fire that left KDF's list isn't "ongoing" for us
    county: p.county, branch: p.branch, unit: p.protecting_unit,
    discovered: toDate(p.discovered_at || p.reported_at), statusAt: toDate(p.status_updated_at),
    sourceUpdated: toDate(p.source_updated_at), firstSeen: toDate(p.first_seen_at),
    droppedAt: toDate(p.dropped_at), inFeed: p.in_feed !== 0,
    size: p.size, contained: p.contained, resources: p.resources,
    radius: p.radius_m || 5000, lat, lon,
  };
}

function withGeo() {
  const { me } = kstate;
  for (const i of kstate.incidents) {
    i.dist = distMi(me.lat, me.lon, i.lat, i.lon);
    i.brg = bearing(me.lat, me.lon, i.lat, i.lon);
  }
}

// ── Render everything from state ──
function render() {
  renderHealth(); // first, so a map drawing error can never leave the strip stale
  withGeo();
  const list = sortedVisible();
  // Selected fire filtered out of view → close its drawer rather than leave it orphaned
  if (kstate.selected && !list.some(i => i.number === kstate.selected)) {
    closeDrawerEl(); kstate.selected = null; setHash(null);
  }
  renderChips();
  renderList(list);
  drawIncidents(list);
  renderHealth();
  if (routeActive()) updateRoute();
}

// En-route GPS fixes arrive ~1/s. Move "you" every fix, but only re-render the list/map when
// you've moved a bit or every 10 s.
// oldFixAt: time of a saved earlier fix used as a stand-in until a live one arrives (null = live fix)
let lastRelocate = { lat: null, lon: null, t: 0 };
function relocate(lat, lon, oldFixAt = null) {
  const wasGps = kstate.me.source === 'gps';
  const wasOld = kstate.gpsOldFixAt != null;
  kstate.me = { lat, lon, label: 'you', source: 'gps' };
  kstate.gpsOldFixAt = oldFixAt;
  const moved = !wasGps || lastRelocate.lat == null ? Infinity : distMi(lastRelocate.lat, lastRelocate.lon, lat, lon);
  drawMe();
  if (moved > 0.05 || Date.now() - lastRelocate.t > 10000 || wasOld !== (oldFixAt != null)) {
    lastRelocate = { lat, lon, t: Date.now() };
    render();
    autoMaps(false);
  } else {
    withGeo();
    updateRoute();
  }
  refreshDrawerDist();
}
// Open fire card: keep its "N mi NE of you" line in step with the moving GPS position
function refreshDrawerDist() {
  if (!kstate.selected || !isOpen()) return;
  const i = kstate.incidents.find(x => x.number === kstate.selected);
  if (i) updateDrawerDist(i);
}

// ── Health strip: the one place a broken connection or recorder becomes visible ──
// Two separate clocks matter:
//   - lastLoadOk: when THIS PAGE last got data from the worker (truck lost signal?)
//   - meta.last_ok: when the worker's 5-min recorder last read KDF successfully
function renderHealth() {
  const el = document.getElementById('kdfHealth');
  const m = kstate.meta;
  const set = (cls, html) => { el.className = `kh ${cls}`; el.innerHTML = `<span class="kh-dot"></span><span>${html}</span>`; };
  const n = kstate.incidents.filter(i => i.inFeed).length, on = kstate.incidents.filter(i => i.ongoing).length;
  const counts = `${n} fire${n === 1 ? '' : 's'} listed · ${on} ongoing`;

  // 0. Phone says no signal, showing the saved list
  if (kstate.lastLoadError && kstate.lastLoadOk && navigator.onLine === false) {
    const maps = kstate.savedMapCount ? ` · ${kstate.savedMapCount} map${kstate.savedMapCount === 1 ? '' : 's'} saved — open from the fire card` : '';
    set('bad', `NO SIGNAL — fire list from ${fmtTime(kstate.lastLoadOk)} (${ago(kstate.lastLoadOk)})${maps}`);
    return;
  }
  // Saved list on screen, first fresh load still in flight (weak signal can take up to 15 s)
  if (kstate.fromSaved && !kstate.lastLoadError) {
    set('warn', `Saved fire list from ${fmtTime(kstate.lastLoadOk)} (${ago(kstate.lastLoadOk)}) — checking for updates… · ${counts}`);
    return;
  }
  // 1. This page can't get the list from the worker. "NO CONNECTION" only when it really is the
  //    connection (network error / timeout); a worker or KDF problem says so with its reason.
  if (kstate.lastLoadError) {
    const why = esc(kstate.lastLoadError);
    if (!kstate.lastLoadOk) {
      set('bad', kstate.lastLoadNet ? `Can't reach KDF data (${why}). Retrying every 2 min.`
                                    : `KDF data unavailable (${why}). Retrying every 2 min.`);
      return;
    }
    const pageMin = minutesSince(kstate.lastLoadOk);
    if (pageMin > DELAYED_MIN || !m || kstate.fromSaved) {   // a saved copy is never "current"
      const from = `showing KDF data from ${fmtTime(kstate.lastLoadOk)} (${ago(kstate.lastLoadOk)})`;
      set('bad', `${kstate.lastLoadNet ? `NO CONNECTION — ${from}` : `KDF data unavailable (${why}) — ${from}`}. Retrying every 2 min. · ${counts}`);
      return;
    }
  }
  if (!m) { set('warn', 'Loading KDF data…'); return; }

  const lostConn = !kstate.lastLoadError ? ''
    : kstate.lastLoadNet ? `Connection lost — showing data from ${fmtTime(kstate.lastLoadOk)}. `
    : `KDF data unavailable (${esc(kstate.lastLoadError)}) — showing data from ${fmtTime(kstate.lastLoadOk)}. `;
  const lastOk = toDate(m.last_ok?.ran_at);
  const okMin = minutesSince(lastOk);
  const pollErr = m.last_poll && !m.last_poll.ok && m.last_poll.error ? ` (${esc(m.last_poll.error)})` : '';

  // 2. Worker data, judged by how old KDF's latest read is
  if (m.source === 'db' && !m.stale && okMin <= FRESH_MIN) {
    if (lostConn) set('warn', `${lostConn}KDF data current · updated ${ago(lastOk)} · ${counts}`);
    // All good → phones get a one-line version (map space); problems always get the full text
    else set('ok', `<span class="kh-long">KDF data current · updated ${ago(lastOk)} · ${counts}</span>` +
                   `<span class="kh-short">KDF current · ${ago(lastOk)} · ${n} fire${n === 1 ? '' : 's'} · ${on} ongoing</span>`);
  } else if (m.source === 'db' && !m.stale && okMin <= DELAYED_MIN) {
    set('warn', `${lostConn}KDF updates delayed — last update ${ago(lastOk)}${pollErr} · ${counts}`);
  } else if (m.source === 'live') {
    const rec = lastOk ? `last worked ${ago(lastOk)}` : `isn't running yet`;
    set('warn', `${lostConn}Live from KDF · our 5-min recorder ${rec}${pollErr}, so fire history may have gaps · ${counts}`);
  } else {
    set('bad', `${lostConn}KDF data may be OUT OF DATE — last update ${lastOk ? `${fmtTime(lastOk)} (${ago(lastOk)})` : 'unknown'}` +
        `${m.live_error ? ` · KDF not responding` : ''} · ${counts}`);
  }
}

// ── Data load ──
let loading = false, loadAgain = false;
async function load() {
  if (loading) { loadAgain = true; return; } // e.g. toggled "show dropped" mid-load → reload after
  loading = true;
  const respP = loadResponded(); // in parallel with /kdf; awaited before the drawer re-renders
  try {
    // Always ask for recently dropped fires: saved-map cleanup needs their drop time even when
    // + DROPPED is off (they are filtered out of the screen list below)
    const d = await fetchJSON(`/kdf?v=${API_V}&dropped=1&days=${DROPPED_DAYS}`);
    if (!Array.isArray(d.features)) throw new Error('bad response');
    setIncidents(d.features);
    kstate.meta = d.meta || null;
    kstate.lastLoadOk = new Date();
    kstate.lastLoadError = null;
    kstate.lastLoadNet = false;
    kstate.fromSaved = false;
    saveList(d);
    // Selected incident vanished from the list → close its drawer
    if (kstate.selected && !kstate.incidents.some(i => i.number === kstate.selected)) closeDrawer();
  } catch (e) {
    kstate.lastLoadError = e.message; // keep showing the previous incidents
    kstate.lastLoadNet = !!e.network || navigator.onLine === false;
  } finally {
    loading = false;
  }
  if (loadAgain) { loadAgain = false; return load(); }
  render();
  renderMaps();
  autoMaps(true);
  const refreshDrawer = () => {
    if (!kstate.selected || !isOpen()) return;
    const i = kstate.incidents.find(x => x.number === kstate.selected);
    if (i) openDrawer(i); // refresh drawer numbers in place
  };
  refreshDrawer();
  // The response log can be slow on bad signal — never hold the fire list for it
  respP.then(refreshDrawer);
}

// ── Selection ──
let closeKey = () => {}; // set once the map key is wired up; the key must not cover the fire card
function select(num, fly) {
  const i = kstate.incidents.find(x => x.number === num);
  if (!i) return;
  // Make sure the chosen fire is actually visible (e.g. opened from a link while its status is filtered off)
  if (!kstate.filters.has(i.status) && ['Reported', 'Active', 'Contained', 'Controlled'].includes(i.status)) kstate.filters.add(i.status);
  kstate.selected = num;
  render();
  if (fly) flyTo(i);
  setListOpen(false); // phone: picking a fire from the list shows it on the map
  closeKey();
  openDrawer(i);
  setHash(num);
}
function closeDrawer() {
  closeDrawerEl();
  if (kstate.selected) { kstate.selected = null; render(); }
  setHash(null);
}
// Link to a specific fire: kdf.html#n=<incident number>
function setHash(num) {
  try { history.replaceState(null, '', num ? `#n=${encodeURIComponent(num)}` : location.pathname + location.search); } catch { /* ignore */ }
}
const hashNumber = () => (location.hash.match(/^#n=([\w-]{1,40})$/) || [])[1] || null;

// ── Location: saved pin from the weather page → GPS → London ──
function savedPin() {
  try {
    const s = JSON.parse(store.get('fwManualLoc') || 'null');
    if (s && typeof s.lat === 'number' && typeof s.lon === 'number')
      return { lat: s.lat, lon: s.lon, label: 'your set location', source: 'manual' };
  } catch { /* ignore */ }
  return null;
}
// ── GPS toggle (shared rule with the Weather page, see js/gpsbtn.js) ──
let gpsWatch = null, gpsState = 'off', gpsAcc = null;
// Position now in use (this watch) and the last fine (≤500 m) fix — decide whether a coarse fix may move "you"
let gpsCur = null, gpsGood = null;
const GOOD_M = 500, GOOD_STALE_MS = 2 * 60000;
const gpsBtnEl = () => document.getElementById('gpsBtn');
function setGpsState(s) { gpsState = s; kstate.gpsState = s; renderGpsBtn(gpsBtnEl(), s, gpsAcc); refreshPinWeather(); }

function startGps() {
  if (!navigator.geolocation) { setGpsState('nofix'); return; }
  if (gpsWatch != null) return;
  gpsCur = gpsGood = null;
  // Start from a recent fix (either page saves it) so distances are right immediately. Until a live
  // fix arrives the distance lines say how old it is ("GPS fix 18 min old").
  try {
    const f = JSON.parse(store.get('fwLastGps') || 'null');
    if (f && Date.now() - f.t < 30 * 60000) {
      gpsAcc = f.acc; gpsCur = { lat: f.lat, lon: f.lon, acc: f.acc, t: f.t };
      if (f.acc <= GOOD_M) gpsGood = gpsCur;
      relocate(f.lat, f.lon, f.t); setGpsState('on');
    }
  } catch { /* ignore */ }
  if (gpsState !== 'on') setGpsState('locating');
  gpsWatch = navigator.geolocation.watchPosition(p => {
    const lat = p.coords.latitude, lon = p.coords.longitude, acc = p.coords.accuracy, now = Date.now();
    // A coarse cell fix (1–3 km, common in rural EKY with no Wi-Fi) is still far better than
    // London. Once a fine fix exists, a coarse one is only used if it clearly says you've moved
    // (farther away than both accuracies together) or the last fine fix is over 2 min old —
    // otherwise "you" would freeze at the old spot while driving out of Wi-Fi/GPS coverage.
    if (!(acc <= GOOD_M) && gpsCur) {
      const apartM = distMi(gpsCur.lat, gpsCur.lon, lat, lon) * 1609.34;
      const goodStale = !gpsGood || now - gpsGood.t > GOOD_STALE_MS;
      if (!goodStale && !(apartM > (acc || 0) + (gpsCur.acc || 0))) return;
    }
    gpsAcc = acc;
    gpsCur = { lat, lon, acc, t: now };
    if (acc <= GOOD_M) gpsGood = gpsCur;
    store.set('fwLastGps', JSON.stringify({ lat, lon, acc, t: now }));
    if (routeActive()) { setGpsState('on'); return; } // EN ROUTE's high-accuracy watch owns the position
    relocate(lat, lon);
    setGpsState('on');
  }, err => {
    if (err.code === 1) { stopGps(); setGpsState('blocked'); fallBack(); }
    else if (gpsState !== 'on') setGpsState('nofix'); // keep a good earlier fix if we had one
  }, { enableHighAccuracy: false, maximumAge: 60000, timeout: 20000 });
}
function stopGps() {
  if (gpsWatch != null) navigator.geolocation.clearWatch(gpsWatch);
  gpsWatch = null;
}
// Not using GPS → saved pin, else London
function fallBack() {
  kstate.me = savedPin() || { ...DEFAULT_LOC };
  kstate.gpsOldFixAt = null;
  lastRelocate = { lat: null, lon: null, t: 0 }; // next GPS fix must re-render, even at the same spot
  drawMe(); render();
  refreshDrawerDist();
  autoMaps(false);
}

// Pin card → this spot is "me" on both pages until GPS is turned back on
function usePinnedSpot(lat, lon) {
  if (!savePin(lat, lon)) return false;
  stopGps(); setGpsState('pin');
  if (!routeActive()) fallBack();   // EN ROUTE needs the live position; it switches to the pin when turned off
  return true;
}

async function toggleGps() {
  if (gpsState === 'blocked' || gpsState === 'nofix') {
    primeGpsPrompt();                       // inside the tap → lets the browser show its prompt
    if (await gpsDenied()) { showGpsHelp(() => { stopGps(); startGps(); }); return; }
  }
  if (gpsState === 'on' || gpsState === 'locating') {
    setGpsPref(false); stopGps();
    setGpsState(savedPin() ? 'pin' : 'off');
    fallBack();
  } else {
    setGpsPref(true);
    try { localStorage.removeItem('fwManualLoc'); } catch { /* ignore */ } // GPS on replaces the pin (same as Weather page)
    stopGps(); startGps();
  }
}

// After EN ROUTE turns off: go back to whatever the GPS toggle says
function restoreLocation() {
  if (gpsWatch != null && gpsState === 'on') return; // GPS on — keep live position
  fallBack();
}

function initLocation() {
  const pin = savedPin();
  if (pin) { kstate.me = pin; setGpsState('pin'); return; }
  kstate.me = { ...DEFAULT_LOC };
  if (gpsPrefOn()) startGps(); else setGpsState('off');
}

// ── Theme (shared with the weather page via localStorage 'fwTheme') ──
// Theme is picked on the Weather page; if it changes there while this page is open in another
// tab, follow it here.
window.addEventListener('storage', e => { if (e.key === 'fwTheme') applyTheme(e.newValue === 'light'); });
function applyTheme(light) {
  if (document.documentElement.classList.contains('light') === light) return;
  document.documentElement.classList.toggle('light', light);
  setBasemap();
  render(); // status colors are theme-dependent
  if (kstate.selected && isOpen()) { const i = kstate.incidents.find(x => x.number === kstate.selected); if (i) openDrawer(i); }
}

function tick() {
  document.getElementById('clk').textContent = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  renderHealth(); // keep "checked N min ago" honest between loads
  if (kstate.gpsOldFixAt != null) { renderFrom(); refreshDrawerDist(); } // "GPS fix N min old" keeps counting
}

// ── Boot ──
window.addEventListener('DOMContentLoaded', async () => {
  // Day/night is chosen on the Weather page only (no room in this header); this page follows it
  if (store.get('fwTheme') === 'light') document.documentElement.classList.add('light');
  document.getElementById('gpsBtn').addEventListener('click', toggleGps);
  document.getElementById('bFirms').addEventListener('click', e => toggleFirms(e.currentTarget));
  document.getElementById('bImg').addEventListener('click', e => toggleImagery(e.currentTarget));
  document.getElementById('bFit').addEventListener('click', () => fitAll(sortedVisible()));
  // Phone: layer buttons live behind one "☰ LAYERS" button (frees two rows of map)
  const layersBtn = document.getElementById('bLayers'), layers = document.getElementById('kdfLayers');
  layersBtn.addEventListener('click', e => {
    e.stopPropagation();
    const open = layers.classList.toggle('open');
    layersBtn.setAttribute('aria-expanded', String(open));
  });
  const closeLayers = () => { layers.classList.remove('open'); layersBtn.setAttribute('aria-expanded', 'false'); };
  layers.addEventListener('click', closeLayers);           // picking a layer closes the menu
  // Map key: phone → "? KEY" button opens it (hidden otherwise); desktop → always shown, "?" adds
  // what each status means. Same .open class either way.
  const legend = document.getElementById('kdfLegend'), keyBtn = document.getElementById('bKey'), keyX = document.getElementById('bKeyX');
  const setKey = open => {
    legend.classList.toggle('open', open);
    document.body.classList.toggle('kdf-key-open', open);
    for (const b of [keyBtn, keyX]) b.setAttribute('aria-expanded', String(open));
    keyX.textContent = open ? '✕' : '?';
  };
  closeKey = () => { if (legend.classList.contains('open')) setKey(false); };
  // List or EN ROUTE opening on a phone covers/hides "? KEY" — close the key with it
  new MutationObserver(() => {
    if (document.body.classList.contains('kdf-list-open') || document.body.classList.contains('kdf-route-open')) closeKey();
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  keyBtn.addEventListener('click', e => { e.stopPropagation(); setKey(!legend.classList.contains('open')); });
  keyX.addEventListener('click', e => { e.stopPropagation(); setKey(!legend.classList.contains('open')); });
  document.addEventListener('click', e => { if (!e.target.closest('#kdfLayers, #bLayers')) closeLayers(); });
  const dropped = document.getElementById('kdfDropped');
  dropped.checked = kstate.showDropped;
  document.body.classList.toggle('kdf-show-dropped', kstate.showDropped);
  dropped.addEventListener('change', () => {
    kstate.showDropped = dropped.checked;
    document.body.classList.toggle('kdf-show-dropped', kstate.showDropped);
    saveFilters(); applyDropped(); render(); load();
  });

  // (offline helper switch = js/offline.js, loaded as its own script in kdf.html)
  document.getElementById('kdfMaps').addEventListener('click', e => {
    const b = e.target.closest('[data-n]'); if (b) select(b.dataset.n, true);
  });
  const auto = document.getElementById('kdfAuto');            // auto-download maps (off by default)
  auto.checked = autoOn();
  auto.addEventListener('change', () => {
    setAutoOn(auto.checked);
    autoMaps(true);
    if (kstate.selected && isOpen()) { const i = kstate.incidents.find(x => x.number === kstate.selected); if (i) openDrawer(i); }
  });
  addEventListener('fw-maps-changed', renderMaps);
  addEventListener('online', () => load());
  addEventListener('offline', renderHealth);

  restoreList();                       // last saved fire list first → instant, and works with no signal
  initLocation();
  initMap({ select, background: closeDrawer, pin: dropPin });
  initPin({ start: closeDrawer, opened: () => {
    if (kstate.selected) { kstate.selected = null; render(); }
    setHash(null); setListOpen(false); closeKey();
  }, useForWeather: usePinnedSpot, isWeatherSpot: (lat, lon) => { const s = savedPin(); return !!s && s.lat === lat && s.lon === lon; } });
  initList({ select, rerender: render });
  initDrawer({ close: closeDrawer });
  initEnroute({ select, relocate, restore: restoreLocation, closeList: () => setListOpen(false) });
  drawMe();
  render();

  tick(); setInterval(tick, 30000);
  await load();
  const linked = hashNumber();
  if (linked && kstate.incidents.some(i => i.number === linked)) select(linked, true);
  else { if (linked) setHash(null); fitAll(sortedVisible()); } // unknown/old link → just show everything
  setInterval(load, REFRESH_MS);
  // A #n= link followed while the page is already open
  window.addEventListener('hashchange', () => {
    const n = hashNumber();
    if (n && n !== kstate.selected && kstate.incidents.some(i => i.number === n)) select(n, true);
  });
  // Coming back to the tab after a while → refresh right away
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && minutesSince(kstate.lastLoadOk) > 1) load();
  });
});
