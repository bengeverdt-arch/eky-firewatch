// ── Entry point: init, clock, tabs, loadAll, auto-refresh ──
import { state } from './state.js';
import { DIAG, openDiag, closeDiag, copyLog, setSplash, dismissSplash } from './diag.js';
import { fetchNWS, showLocation } from './wx.js';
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

    // Location next (uses the last GPS fix if recent, so this is usually instant)
    ({ refine } = (await resolveLocation()) || {});
    showLocation();

    fetchFireBrief(); // non-blocking
    loadRespLog();    // non-blocking — keeps the response-log count fresh
    const wxP   = safe('NWS',  fetchNWS());
    const femsP = safe('FEMS', fetchFEMS(wxP));   // fallback estimate waits for wxP internally
    const fcP   = safe('FCST', fetchForecast());

    await wxP;
    refreshFrontNote(); recalc();
    await Promise.all([femsP, fcP, mapP]);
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

// ── Init ──
window.addEventListener('DOMContentLoaded', () => {
  // Restore saved theme before map init so basemap starts correct
  if (localStorage.getItem('fwTheme') === 'light') {
    document.documentElement.classList.add('light');
    document.getElementById('themeBtn').textContent = '🌙 NIGHT MODE';
  }

  DIAG.info('INIT','Dashboard loaded, initializing Leaflet map');
  initGlossary();
  initLeafletMap();
  loadAll();
  loadRespLog(); // just fills the count on the collapsed bar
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
