// ── KDF FIRES page: EN ROUTE mode (Phase 4) ──
// "Which ongoing KDF fire am I most likely headed to?" Uses the phone's GPS track to get a
// direction of travel, then ranks ongoing fires by how closely their bearing lines up with it.
// Situational awareness only — never an assignment.
import { kstate } from './state.js';
import { esc, distMi, bearing, angDiff, cardinal, destination, statusColor } from './util.js';

const BASELINE_MI   = 0.3;   // heading = bearing over the last ~0.3 mi (smooths winding roads)
const MIN_SPEED_MPS = 2.2;   // ~5 mph — below this the GPS "heading" field is noise
const CONE_DEG = 20, CONE_MI = 60;
const GOOD_DEG = 15, OK_DEG = 35, BEHIND_DEG = 90;

let active = false, watchId = null, wakeLock = null, coneLayer = null;
let track = [];               // recent fixes { lat, lon, t }
let heading = null;           // degrees, or null until known
let headingSrc = '';          // 'gps' | 'track' | 'sim'
let gpsError = null;
let hooks = { select: () => {}, relocate: () => {} };
const simMode = new URLSearchParams(location.search).has('sim');

export const isActive = () => active;

export function initEnroute(h) {
  hooks = { ...hooks, ...h };
  document.getElementById('routeBtn').addEventListener('click', toggle);
  document.getElementById('route').addEventListener('click', e => {
    const n = e.target.closest('[data-num]'); if (n) hooks.select(n.dataset.num, true);
    if (e.target.closest('[data-route-close]')) toggle();
  });
  const sim = document.getElementById('routeSim');
  if (simMode) {
    // Test mode (kdf.html?sim=1[&hdg=90]): heading comes from a slider, panel opens on load
    sim.hidden = false;
    const input = sim.querySelector('input');
    const h0 = parseInt(new URLSearchParams(location.search).get('hdg'), 10);
    if (h0 >= 0 && h0 < 360) input.value = h0;
    input.addEventListener('input', e => { heading = +e.target.value; headingSrc = 'sim'; update(); });
    toggle();
  }
  document.addEventListener('visibilitychange', () => {
    if (active && document.visibilityState === 'visible' && !wakeLock) requestWakeLock(); // lock is dropped when hidden
  });
}

async function requestWakeLock() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); wakeLock?.addEventListener('release', () => { wakeLock = null; }); }
  catch { wakeLock = null; }
}

function toggle() {
  active = !active;
  const btn = document.getElementById('routeBtn');
  btn.classList.toggle('act', active);
  btn.textContent = active ? '🧭 EN ROUTE · ON' : '🧭 EN ROUTE';
  document.getElementById('route').classList.toggle('open', active);
  document.body.classList.toggle('kdf-route-open', active);
  if (active) start(); else stop();
}

function start() {
  track = []; gpsError = null;
  if (simMode) { heading = +document.querySelector('#routeSim input').value; headingSrc = 'sim'; update(); return; }
  heading = null;
  requestWakeLock();
  if (!navigator.geolocation) { gpsError = 'This device has no GPS / location access.'; update(); return; }
  watchId = navigator.geolocation.watchPosition(onFix, err => {
    gpsError = err.code === 1 ? 'Location permission is off for this site — turn it on to use EN ROUTE.'
                              : `Can't get a GPS fix (${err.message}).`;
    update();
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
  update();
}

function stop() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  try { wakeLock?.release(); } catch { /* ignore */ }
  wakeLock = null;
  coneLayer?.clearLayers();
}

function onFix(pos) {
  gpsError = null;
  const { latitude: lat, longitude: lon, heading: h, speed } = pos.coords;
  const fix = { lat, lon, t: pos.timestamp };
  track.push(fix);
  // keep fixes from roughly the last couple of miles / 10 minutes
  track = track.filter(p => fix.t - p.t < 10 * 60000).slice(-120);
  hooks.relocate(lat, lon);

  // Prefer a bearing over a short baseline of actual travel; fall back to the GPS heading field
  const anchor = [...track].reverse().find(p => distMi(p.lat, p.lon, lat, lon) >= BASELINE_MI);
  if (anchor) { heading = bearing(anchor.lat, anchor.lon, lat, lon); headingSrc = 'track'; }
  else if (typeof h === 'number' && !isNaN(h) && (speed ?? 0) >= MIN_SPEED_MPS) { heading = h; headingSrc = 'gps'; }
  update();
}

// Re-rank (called on every fix, and by app.js after each data refresh)
export function update() {
  if (!active) return;
  const body = document.getElementById('routeBody');
  const { me } = kstate;
  drawCone();

  if (gpsError) { body.innerHTML = `<div class="rt-wait">${esc(gpsError)}</div>`; return; }
  if (heading == null) {
    body.innerHTML = `<div class="rt-wait">Waiting for you to start moving…<br>
      <small>Direction of travel comes from your last ~${BASELINE_MI} mi of driving.</small></div>`;
    return;
  }

  const cands = kstate.incidents.filter(i => i.ongoing && i.inFeed)
    .map(i => {
      const d = distMi(me.lat, me.lon, i.lat, i.lon), b = bearing(me.lat, me.lon, i.lat, i.lon);
      return { i, d, b, off: angDiff(heading, b) };
    })
    .sort((a, b) => a.off - b.off || a.d - b.d);

  if (!cands.length) {
    body.innerHTML = `<div class="rt-wait">No ongoing KDF fires right now<br><small>(nothing Reported, Active, or Contained).</small></div>`;
    return;
  }
  const ahead = cands.filter(c => c.off <= BEHIND_DEG);
  const top = ahead[0];
  const hdgTxt = `Heading ${Math.round(heading)}° ${cardinal(heading)}${headingSrc === 'sim' ? ' (simulated)' : ''}`;
  if (!top) {
    body.innerHTML = `<div class="rt-top"><div class="rt-kicker">NO ONGOING FIRE AHEAD OF YOU</div>
      <div class="rt-meta">${hdgTxt}. Every ongoing fire is more than ${BEHIND_DEG}° off your direction of travel.</div></div>
      ${altList(cands.slice(0, 3))}`;
    return;
  }
  const kicker = top.off <= GOOD_DEG ? 'LINES UP WITH YOUR HEADING'
               : top.off <= OK_DEG   ? 'ROUGHLY AHEAD OF YOU'
               : 'CLOSEST MATCH — NOT A STRONG LINE-UP';
  body.innerHTML = `
    <button class="rt-top" data-num="${esc(top.i.number)}" style="--c:${statusColor(top.i.status)}">
      <div class="rt-kicker">${kicker}</div>
      <div class="rt-name ${top.off > OK_DEG ? 'weak' : ''}">${esc(top.i.name.toUpperCase())}</div>
      <div class="rt-meta">${Math.round(top.d)} mi ${cardinal(top.b)} · ${Math.round(top.off)}° off heading · ${esc(top.i.county || '—')} Co · ${esc(top.i.status)}</div>
    </button>
    ${altList(cands.filter(c => c !== top).slice(0, 3))}
    <div class="rt-hdg">${hdgTxt}</div>`;
}

function altList(list) {
  if (!list.length) return '';
  return `<div class="rt-alt">${list.map(c => `
    <button data-num="${esc(c.i.number)}"><span>${esc(c.i.name)}</span>
      <span>${Math.round(c.d)} mi · ${Math.round(c.off)}° off</span></button>`).join('')}</div>`;
}

function drawCone() {
  const { map, me } = kstate;
  if (!map) return;
  coneLayer = coneLayer || L.layerGroup().addTo(map);
  coneLayer.clearLayers();
  if (!active || heading == null) return;
  const pts = [[me.lat, me.lon]];
  for (let a = heading - CONE_DEG; a <= heading + CONE_DEG + 0.01; a += 4) pts.push(destination(me.lat, me.lon, a, CONE_MI));
  L.polygon(pts, { color: '#ff4500', weight: 1, fillColor: '#ff4500', fillOpacity: 0.07, dashArray: '4 4', interactive: false }).addTo(coneLayer);
}
