// ── Entry point: init, clock, tabs, loadAll, auto-refresh ──
import { state } from './state.js';
import { DIAG, openDiag, closeDiag, copyLog, setSplash, dismissSplash } from './diag.js';
import { fetchNWS, fetchAlerts, showLocation } from './wx.js';
import { fetchFEMS, changeStation } from './fems.js';
import { fetchForecast, refreshFrontNote } from './forecast.js';
import { initLeafletMap, loadFireData, toggleMapLayer, swapBasemap, toggleImagery, enterPinMode, toggleRadarPlay, stepRadar } from './map.js';
import { resolveLocation, setManualLocation, clearManualLocation, toggleGpsPref, refineGps } from './geo.js';
import { recalc } from './calc.js';
import { fetchFireBrief, openBrief, closeBrief } from './firebrief.js';
import { openGlossary, closeGlossary, initGlossary } from './glossary.js';
import { toggleFmLayer, stepFmDay } from './fmlayer.js';
import { toggleRespLog, loadRespLog } from './responselog.js';
import { primeGpsPrompt, gpsDenied, showGpsHelp } from './gpsbtn.js';

// ── Clock ──
function tick() {
  const s = new Date().toLocaleTimeString('en-US',{hour12:true,hour:'2-digit',minute:'2-digit',second:'2-digit'})
          + ' · ' + new Date().toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'});
  document.getElementById('clk').textContent = s;
  document.getElementById('fTime').textContent = s;
}
setInterval(tick, 1000); tick();

// ── Main data load ──
let loading = false, loadAgain = false;
export async function loadAll() {
  // Refresh / timer / GPS toggle / pin-drop can overlap a running load. Don't drop the request:
  // run once more after the current load so a tap made mid-load always takes effect.
  if (loading) { loadAgain = true; return; }
  loading = true;
  const btn = document.getElementById('refBtn');
  if(btn) btn.classList.add('spin');
  DIAG.info('MAIN', `Load started at ${new Date().toISOString()}`);
  DIAG.info('MAIN', `User agent: ${navigator.userAgent.substring(0,80)}`);

  // No splash screen: every panel shows its own "Loading…" and fills in as soon as its data
  // arrives. Everything that can run in parallel does.
  const safe = (label, p) => Promise.resolve(p).catch(e => DIAG.err(label, 'Load failed', e.message));
  let refine = false;
  try {
    // Fire map layers don't depend on location — start them immediately
    const mapP = state.kyMap ? safe('MAP', loadFireData()) : Promise.resolve();

    // Location next (uses the last GPS fix if recent, so this is usually instant).
    // rawsReady = RAWS auto-select, which waits on the USGS elevation lookup (2–8 s) — only FEMS needs it.
    let rawsReady;
    ({ refine, rawsReady } = (await resolveLocation()) || {});
    showLocation();

    fetchFireBrief(); // non-blocking
    loadRespLog();    // non-blocking — keeps the response-log count fresh
    const wxP   = safe('NWS',  fetchNWS());
    const alP   = safe('NWS-ALRT', fetchAlerts());    // independent of /nws — a Red Flag must show even if obs fail
    const fcP   = safe('FCST', fetchForecast());
    // fallback estimate waits for wxP internally
    const femsP = safe('FEMS', Promise.resolve(rawsReady).then(() => fetchFEMS(wxP)));

    await wxP;
    refreshFrontNote(); recalc();
    await Promise.all([femsP, fcP, alP, mapP]);
    refreshFrontNote(); recalc();
    DIAG.info('MAIN','Load complete');
  } catch (e) {
    DIAG.err('MAIN', 'Load failed', e.message);
  } finally {
    if(btn) btn.classList.remove('spin');
    loading = false;
  }
  if (loadAgain) { loadAgain = false; return loadAll(); }
  // Loaded with a cached GPS fix → take a fresh one now; reload only if we actually moved
  if (refine && await refineGps()) loadAll();
}

// ── Theme toggle ──
function toggleTheme() {
  const isLight = document.documentElement.classList.toggle('light');
  localStorage.setItem('fwTheme', isLight ? 'light' : 'dark');
  document.getElementById('themeBtn').textContent = isLight ? '🌙 NIGHT MODE' : '☀ DAY MODE';
  swapBasemap(isLight);
}

// ── Header "⋯" menu (DAY MODE + DIAGNOSTICS) — closes on outside tap, Esc, or after a choice ──
function initHeaderMenu() {
  const wrap = document.getElementById('hMenu'), btn = document.getElementById('hMenuBtn'), list = document.getElementById('hMenuList');
  if (!wrap || !btn || !list) return;
  const set = open => {
    list.hidden = !open; btn.setAttribute('aria-expanded', String(open));
    if (open) { // open toward whichever side has room (the button wraps to the left edge on phones)
      const r = btn.getBoundingClientRect();
      const toRight = r.left + 200 < innerWidth;
      list.style.left = toRight ? '0' : 'auto'; list.style.right = toRight ? 'auto' : '0';
    }
  };
  btn.addEventListener('click', e => { e.stopPropagation(); set(list.hidden); });
  list.addEventListener('click', e => { if (e.target.closest('button')) set(false); });
  document.addEventListener('click', e => { if (!list.hidden && !wrap.contains(e.target)) set(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !list.hidden) { set(false); btn.focus(); } });
}

// ── Init ──
window.addEventListener('DOMContentLoaded', () => {
  // Restore saved theme before map init so basemap starts correct
  if (localStorage.getItem('fwTheme') === 'light') {
    document.documentElement.classList.add('light');
    document.getElementById('themeBtn').textContent = '🌙 NIGHT MODE';
  }

  DIAG.info('INIT','Dashboard loaded, initializing Leaflet map');
  initGlossary();
  initHeaderMenu();
  // A map failure (Leaflet didn't load, WebGL/tiles error, …) must not stop the weather data
  // or the 10-minute refresh below from running.
  try { initLeafletMap(); }
  catch (e) {
    state.kyMap = null;
    DIAG.err('MAP', 'Map failed to start — weather data still loads', e.message);
    const st = document.getElementById('mapStatus');
    if (st) st.textContent = 'Fire map unavailable (failed to load). Weather, fuel moisture and forecast still update.';
  }
  loadAll();
  setInterval(loadAll, 10*60*1000); // auto-refresh every 10 minutes
});

// ── Expose functions needed by inline HTML event handlers ──
window.loadAll           = loadAll;
window.openDiag       = openDiag;
window.closeDiag      = closeDiag;
window.copyLog        = copyLog;
window.changeStation  = changeStation;
window.toggleMapLayer       = toggleMapLayer;
window.toggleImagery        = toggleImagery;
window.enterPinMode         = () => enterPinMode((lat, lon) => { setManualLocation(lat, lon); loadAll(); });
window.useGPS               = () => { clearManualLocation(); loadAll(); };
window.toggleGPS            = async () => {
  const s = document.getElementById('gpsBtn')?.dataset.state;
  if (s !== 'on') primeGpsPrompt();      // turning GPS on: request from inside the tap so the prompt can show
  if ((s === 'blocked' || s === 'nofix') && await gpsDenied()) { showGpsHelp(() => loadAll()); return; }
  toggleGpsPref(); loadAll();
};
window.toggleRespLog        = toggleRespLog;
window.toggleRadarPlay      = toggleRadarPlay;
window.stepRadar            = stepRadar;
window.toggleFmLayer        = toggleFmLayer;
window.stepFmDay            = stepFmDay;
window.openBrief      = openBrief;
window.closeBrief     = closeBrief;
window.toggleTheme    = toggleTheme;
window.openGlossary   = openGlossary;
window.closeGlossary  = closeGlossary;

// ── Buttons: data-act="name" (+ optional data-arg) instead of inline onclick= ──
// The site's security policy (_headers) blocks inline handlers, so every tap goes through here.
// Capture phase: Leaflet popups/controls stop clicks from bubbling, which would hide them from us.
const ACTIONS = {
  closeBrief:    () => closeBrief(),
  openBrief:     () => openBrief(),
  openGlossary:  () => openGlossary(),
  closeGlossary: () => closeGlossary(),
  glossBackdrop: (el, e) => { if (e.target === el) closeGlossary(); },
  openDiag:      () => openDiag(),
  closeDiag:     () => closeDiag(),
  copyLog:       () => copyLog(),
  retryAll:      () => { closeDiag(); loadAll(); },
  loadAll:       () => loadAll(),
  toggleTheme:   () => toggleTheme(),
  toggleGPS:     () => window.toggleGPS(),
  pin:           () => window.enterPinMode(),
  layer:         el => toggleMapLayer(el.dataset.arg, el),
  fmLayer:       el => toggleFmLayer(el.dataset.arg, el),
  fmDay:         el => stepFmDay(Number(el.dataset.arg)),
  radarPlay:     () => toggleRadarPlay(),
  radarStep:     el => stepRadar(Number(el.dataset.arg)),
  imagery:       el => toggleImagery(el),
  respLog:       () => toggleRespLog(),
  station:       el => changeStation(el.dataset.arg),
};
document.addEventListener('click', e => {
  const el = e.target.closest?.('[data-act]');
  const fn = el && ACTIONS[el.dataset.act];
  if (!fn) return;
  if (el.tagName === 'A') e.preventDefault();
  if (el.disabled) return;
  fn(el, e);
}, true);
document.getElementById('rawsSelect')?.addEventListener('change', e => changeStation(e.target.value));
