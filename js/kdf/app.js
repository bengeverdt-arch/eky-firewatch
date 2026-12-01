// ── KDF FIRES page: entry point ──
import { kstate } from './state.js';
import { ONGOING, DEFAULT_LOC, fetchJSON, toDate, distMi, bearing, minutesSince, ago, fmtTime, esc, store } from './util.js';
import { initMap, setBasemap, toggleImagery, drawMe, drawIncidents, fitAll, flyTo, toggleFirms, togglePerim } from './map.js';
import { initList, renderChips, renderList, sortedVisible } from './list.js';
import { initDrawer, openDrawer, closeDrawerEl, isOpen } from './drawer.js';

const REFRESH_MS = 2 * 60 * 1000; // worker caches /kdf 60 s; the poller updates every 5 min
// The worker's edge cache is keyed by URL and survives worker deploys. Bump this when the
// /kdf response shape changes so the page never reads a pre-deploy cached copy.
// (Constant per release — never per request, or the 60 s cache stops protecting D1.)
export const API_V = 1;
// Health thresholds (minutes since the last successful poll). Poller runs every 5 min.
const FRESH_MIN = 12, DELAYED_MIN = 30;
const KNOWN_STATUSES = ['Reported', 'Active', 'Contained', 'Controlled', 'Out', 'Closed'];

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
    ongoing: ONGOING.has(status),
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
  withGeo();
  renderChips();
  const list = sortedVisible();
  renderList(list);
  drawIncidents(list);
  renderHealth();
}

// ── Health strip: the one place a broken collector becomes visible ──
function renderHealth() {
  const el = document.getElementById('kdfHealth');
  const m = kstate.meta;
  const set = (cls, html) => { el.className = `kh ${cls}`; el.innerHTML = `<span class="kh-dot"></span>${html}`; };
  const n = kstate.incidents.length, on = kstate.incidents.filter(i => i.ongoing && i.inFeed).length;
  const counts = `${n} incident${n === 1 ? '' : 's'} · ${on} ongoing`;

  if (!m) {
    if (kstate.lastLoadError) set('bad', `Can't reach KDF data (${esc(kstate.lastLoadError)}). Retrying every 2 min.`);
    else set('warn', 'Loading KDF data…');
    return;
  }
  const lastOk = toDate(m.last_ok?.ran_at);
  const okMin = minutesSince(lastOk);
  const pollErr = m.last_poll && !m.last_poll.ok ? m.last_poll.error : null;
  const loadNote = kstate.lastLoadError
    ? ` · <b>page refresh failed ${esc(kstate.lastLoadError)} — showing data loaded ${fmtTime(kstate.lastLoadOk)}</b>` : '';

  if (m.source === 'db' && !m.stale && okMin <= FRESH_MIN) {
    set('ok', `KDF data current · checked ${ago(lastOk)} · ${counts}${loadNote}`);
  } else if (m.source === 'db' && !m.stale && okMin <= DELAYED_MIN) {
    set('warn', `KDF check delayed — last good check ${ago(lastOk)}${pollErr ? ` (${esc(pollErr)})` : ''} · ${counts}${loadNote}`);
  } else if (m.source === 'live') {
    const why = lastOk ? `history collector last worked ${ago(lastOk)}` : 'history collector has not run yet';
    set('warn', `Showing KDF's live list directly — ${why}${pollErr ? ` (${esc(pollErr)})` : ''} · ${counts}${loadNote}`);
  } else {
    set('bad', `KDF data may be OUT OF DATE — last good check ${lastOk ? `${fmtTime(lastOk)} (${ago(lastOk)})` : 'unknown'}` +
        `${m.live_error ? `; KDF not responding (${esc(m.live_error)})` : ''} · ${counts}${loadNote}`);
  }
}

// ── Data load ──
let loading = false;
async function load() {
  if (loading) return;
  loading = true;
  try {
    const d = await fetchJSON(`/kdf?v=${API_V}`);
    if (!Array.isArray(d.features)) throw new Error('bad response');
    kstate.incidents = d.features.map(normalize).filter(Boolean);
    kstate.meta = d.meta || null;
    kstate.lastLoadOk = new Date();
    kstate.lastLoadError = null;
    // Selected incident vanished from the list → close its drawer
    if (kstate.selected && !kstate.incidents.some(i => i.number === kstate.selected)) closeDrawer();
  } catch (e) {
    kstate.lastLoadError = e.message; // keep showing the previous incidents
  } finally {
    loading = false;
  }
  render();
  if (kstate.selected && isOpen()) {
    const i = kstate.incidents.find(x => x.number === kstate.selected);
    if (i) openDrawer(i); // refresh drawer numbers in place
  }
}

// ── Selection ──
function select(num, fly) {
  const i = kstate.incidents.find(x => x.number === num);
  if (!i) return;
  kstate.selected = num;
  render();
  if (fly) flyTo(i);
  document.getElementById('kdfSide').classList.remove('up');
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
function initLocation() {
  try {
    const saved = JSON.parse(store.get('fwManualLoc') || 'null');
    if (saved && typeof saved.lat === 'number' && typeof saved.lon === 'number') {
      kstate.me = { lat: saved.lat, lon: saved.lon, label: 'your set location', source: 'manual' };
      return;
    }
  } catch { /* ignore */ }
  kstate.me = { ...DEFAULT_LOC };
  navigator.geolocation?.getCurrentPosition(p => {
    kstate.me = { lat: p.coords.latitude, lon: p.coords.longitude, label: 'you', source: 'gps' };
    drawMe(); render();
  }, () => { /* stay on default */ }, { timeout: 10000, maximumAge: 120000 });
}

// ── Theme (shared with the weather page via localStorage 'fwTheme') ──
function applyThemeButton() {
  const light = document.documentElement.classList.contains('light');
  document.getElementById('themeBtn').textContent = light ? '🌙 NIGHT' : '☀ DAY';
}
function toggleTheme() {
  const light = document.documentElement.classList.toggle('light');
  store.set('fwTheme', light ? 'light' : 'dark');
  applyThemeButton();
  setBasemap();
  render(); // status colors are theme-dependent
  if (kstate.selected && isOpen()) { const i = kstate.incidents.find(x => x.number === kstate.selected); if (i) openDrawer(i); }
}

function tick() {
  document.getElementById('clk').textContent = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  renderHealth(); // keep "checked N min ago" honest between loads
}

// ── Boot ──
window.addEventListener('DOMContentLoaded', async () => {
  if (store.get('fwTheme') === 'light') document.documentElement.classList.add('light');
  applyThemeButton();
  document.getElementById('themeBtn').addEventListener('click', toggleTheme);
  document.getElementById('bFirms').addEventListener('click', e => toggleFirms(e.currentTarget));
  document.getElementById('bPerim').addEventListener('click', e => togglePerim(e.currentTarget));
  document.getElementById('bImg').addEventListener('click', e => toggleImagery(e.currentTarget));
  document.getElementById('bFit').addEventListener('click', () => fitAll(sortedVisible()));

  initLocation();
  initMap({ select, background: closeDrawer });
  initList({ select, rerender: render });
  initDrawer({ close: closeDrawer });
  drawMe();
  render();

  tick(); setInterval(tick, 30000);
  await load();
  const linked = hashNumber();
  if (linked && kstate.incidents.some(i => i.number === linked)) select(linked, true);
  else fitAll(sortedVisible());
  setInterval(load, REFRESH_MS);
  // Coming back to the tab after a while → refresh right away
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && minutesSince(kstate.lastLoadOk) > 1) load();
  });
});
