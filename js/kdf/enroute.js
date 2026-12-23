// ── KDF FIRES page: EN ROUTE mode (Phase 4) ──
// "Which ongoing KDF fire am I most likely headed to?" Uses the phone's GPS track to get a
// direction of travel, then ranks ongoing fires by how closely their bearing lines up with it.
// Situational awareness only — never an assignment.
//
// Honesty rules baked in:
//  - KDF blurs each fire ±5 km, so fires within a few degrees of each other can't be told apart.
//    When several line up, we say so instead of picking one.
//  - Inaccurate GPS fixes never create a "direction of travel".
//  - Stopped / winding road / lost signal are stated, and strong wording is suppressed.
import { kstate } from './state.js';
import { esc, distMi, bearing, angDiff, cardinal, destination, statusColor } from './util.js';

const BASELINE_MI   = 0.3;   // heading = bearing over the last ~0.3 mi of travel
const LONG_MI       = 1.0;   // second, longer chord to detect winding roads
const WINDING_DEG   = 30;    // chords disagree by more than this → "winding road"
const MAX_ACC_M     = 50;    // ignore fixes less accurate than this for direction
const MIN_SPEED_MPS = 2.2;   // ~5 mph — below this the GPS "heading" field is noise
const STOP_M = 30, STOP_MS = 60000; // no 30 m of movement for 60 s → "stopped"
const TRACK_MS = 15 * 60000, TRACK_MAX = 900;
const CONE_DEG = 20, CONE_MI = 60;
const GOOD_DEG = 15, OK_DEG = 35, BEHIND_DEG = 90;
const M_PER_MI = 1609.34;

let active = false, watchId = null, wakeLock = null, coneLayer = null, tickTimer = null;
let track = [];               // accurate recent fixes { lat, lon, t, acc }
let heading = null;           // degrees, or null until known
let headingSrc = '';          // 'track' | 'long' | 'gps' | 'sim'
let winding = false, turnedAround = false;
let lastMove = null;          // { lat, lon, t } last point we moved ≥ STOP_M from
let gpsError = null, gpsFatal = false;
let lastHtml = '', lastMini = '';
let mini = false;             // shrunk to the slim bar: panel hidden, everything else keeps running
let hooks = { select: () => {}, relocate: () => {}, restore: () => {} };
const simMode = new URLSearchParams(location.search).has('sim');

export const isActive = () => active;

export function initEnroute(h) {
  hooks = { ...hooks, ...h };
  document.getElementById('routeBtn').addEventListener('click', toggle); // the only on/off switch
  document.getElementById('routeMini').addEventListener('click', () => { hooks.closeList?.(); setMini(false); });
  document.getElementById('route').addEventListener('click', e => {
    // Picking a fire shrinks the panel too, or it would cover the fire it just flew to
    const n = e.target.closest('[data-num]'); if (n) { hooks.select(n.dataset.num, true); setMini(true); }
    if (e.target.closest('[data-route-shrink]')) setMini(true);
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
    // the browser drops the lock when the page is hidden; take it back when visible again
    if (active && !simMode && !gpsFatal && document.visibilityState === 'visible' && !wakeLock) requestWakeLock();
  });
}

let lockGen = 0; // only the newest request may keep its lock
async function requestWakeLock() {
  if (!navigator.wakeLock) return;
  const gen = ++lockGen;
  try { await wakeLock?.release(); } catch { /* ignore */ }
  wakeLock = null;
  try {
    const lock = await navigator.wakeLock.request('screen');
    // turned off, superseded, or another request already won while we waited → give it back
    if (!active || gpsFatal || gen !== lockGen || wakeLock) { lock.release().catch(() => {}); return; }
    wakeLock = lock;
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
  } catch { wakeLock = null; }
}
function releaseWakeLock() {
  lockGen++; // cancels any request still in flight
  const l = wakeLock; wakeLock = null;
  try { l?.release(); } catch { /* ignore */ }
}

function toggle() {
  active = !active;
  if (active) hooks.closeList?.(); // phone: the full-screen list would hide the panel
  const btn = document.getElementById('routeBtn');
  btn.classList.toggle('act', active); // outlined = on (text stays short for the phone header)
  btn.setAttribute('aria-pressed', String(active));
  setMini(false);
  if (active) start(); else stop();
}

// Full panel ⇄ slim bar. Display only: GPS, direction, cone and wake lock don't change.
function setMini(on) {
  mini = active && on;
  document.getElementById('route').classList.toggle('open', active && !mini);
  document.getElementById('routeMini').hidden = !mini;
  document.body.classList.toggle('kdf-route-open', active && !mini);
  document.body.classList.toggle('kdf-route-mini', mini);
}

function start() {
  track = []; lastMove = null; gpsError = null; gpsFatal = false; winding = false; lastHtml = lastMini = '';
  if (simMode) { heading = +document.querySelector('#routeSim input').value; headingSrc = 'sim'; update(); return; }
  heading = null;
  if (!navigator.geolocation) { gpsError = 'This device has no GPS / location access.'; gpsFatal = true; update(); return; }
  requestWakeLock();
  watchId = navigator.geolocation.watchPosition(onFix, onGpsError, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
  tickTimer = setInterval(update, 15000); // keeps "stopped N min" honest when fixes are sparse
  update();
}

function stop() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  clearInterval(tickTimer); tickTimer = null;
  releaseWakeLock();
  coneLayer?.clearLayers();
  if (!simMode) hooks.restore(); // e.g. go back to the saved pin's distances
}

function onGpsError(err) {
  if (err.code === 1) {
    // Permission denied: nothing will ever arrive — stop GPS and let the screen sleep
    gpsError = 'Location permission is off for this site — turn it on in your browser settings to use EN ROUTE.';
    gpsFatal = true;
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    releaseWakeLock();
  } else {
    gpsError = 'GPS signal lost';
  }
  update();
}

function onFix(pos) {
  gpsError = null;
  const { latitude: lat, longitude: lon, heading: h, speed, accuracy } = pos.coords;
  const acc = Number.isFinite(accuracy) ? accuracy : 9999;
  if (acc <= 500) hooks.relocate(lat, lon); // good enough for distances

  const t = pos.timestamp || Date.now();
  // "Moving?" uses any usable fix (poor-GPS driving shouldn't read as stopped); the jitter
  // threshold grows with the fix's own uncertainty
  if (acc <= 500 && (!lastMove || distMi(lastMove.lat, lastMove.lon, lat, lon) * M_PER_MI >= Math.max(STOP_M, acc))) lastMove = { lat, lon, t };
  if (acc > MAX_ACC_M) { update(); return; } // too coarse to tell direction from
  const fix = { lat, lon, t, acc };
  track.push(fix);
  track = track.filter(p => t - p.t < TRACK_MS).slice(-TRACK_MAX);

  // Newest fix far enough back to give a real chord (padded by both fixes' accuracy)
  const anchorAt = mi => [...track].reverse().find(p =>
    distMi(p.lat, p.lon, lat, lon) >= mi + (p.acc + acc) / M_PER_MI);
  const a1 = anchorAt(BASELINE_MI), a2 = anchorAt(LONG_MI);
  const hShort = a1 ? bearing(a1.lat, a1.lon, lat, lon) : null;
  const hLong  = a2 ? bearing(a2.lat, a2.lon, lat, lon) : null;
  const chordDiff = hShort != null && hLong != null ? angDiff(hShort, hLong) : 0;
  turnedAround = chordDiff > 120;                     // U-turn: the long chord points the old way
  winding = chordDiff > WINDING_DEG && !turnedAround;

  if (turnedAround)       { heading = hShort; headingSrc = 'track'; } // trust the new direction, hedged
  else if (winding)       { heading = hLong;  headingSrc = 'long'; }  // overall direction beats the current switchback
  else if (hShort != null){ heading = hShort; headingSrc = 'track'; }
  else if (typeof h === 'number' && Number.isFinite(h) && (speed ?? 0) >= MIN_SPEED_MPS) { heading = h; headingSrc = 'gps'; }
  update();
}

const stoppedFor = () => (simMode || !lastMove) ? 0 : Date.now() - lastMove.t;

// Angular tolerance within which two fires can't be told apart: KDF's blur radius seen from
// this distance, plus margin. ±5 km is ~17° at 10 mi, ~2° at 90 mi → floor at 10°.
function blurDeg(c) {
  const rMi = (c.i.radius || 5000) / M_PER_MI;
  return Math.max(10, Math.atan2(rMi, Math.max(c.d, 0.1)) * 180 / Math.PI + 5);
}

// Re-rank (called on every fix, every 15 s, and by app.js after each data refresh)
export function update() {
  if (!active) return;
  drawCone();
  const { html, bar } = buildHtml();
  if (html !== lastHtml) { document.getElementById('routeBody').innerHTML = html; lastHtml = html; }
  const m = miniHtml(bar);
  if (m !== lastMini) { document.getElementById('routeMini').innerHTML = m; lastMini = m; }
}

// Slim bar: k = small line on top (how sure), t = fire or message, d = distance, warn = amber
function miniHtml({ k = 'EN ROUTE', t, d = '', warn = false }) {
  return `<span class="rm-ico">🧭</span><span class="rm-main"><span class="rm-k${warn ? ' warn' : ''}">${k}</span><span class="rm-t">${esc(t)}</span></span>
    <span class="rm-d">${d}</span><span class="rm-ar">▾</span>`;
}

// → { html: full panel, bar: slim bar } from the same ranking, so the two can never disagree
function buildHtml() {
  const { me } = kstate;
  if (gpsError && (gpsFatal || heading == null)) return {
    html: `<div class="rt-wait">${esc(gpsError)}${gpsFatal ? '' : '<br><small>Waiting for a fix…</small>'}</div>`,
    bar: { k: 'NOT TRACKING', t: gpsFatal ? 'Location is off: tap for details' : 'GPS signal lost, waiting for a fix', warn: true } };
  if (heading == null) {
    return { html: `<div class="rt-wait">Waiting for you to start moving…<br>
      <small>Direction of travel comes from your last ~${BASELINE_MI} mi of driving with a good GPS fix.</small></div>`,
      bar: { t: 'Waiting for you to start moving…' } };
  }

  const cands = kstate.incidents.filter(i => i.ongoing && i.inFeed)
    .map(i => {
      const d = distMi(me.lat, me.lon, i.lat, i.lon), b = bearing(me.lat, me.lon, i.lat, i.lon);
      return { i, d, b, off: angDiff(heading, b) };
    })
    .sort((a, b) => a.off - b.off);

  const stopMs = stoppedFor();
  const stopped = stopMs > STOP_MS;
  const notes = [];
  if (stopped) notes.push(`Stopped — showing your last direction of travel (${Math.round(stopMs / 60000) || 1} min ago)`);
  if (winding) notes.push('Winding road — using your overall direction over the last mile');
  if (turnedAround) notes.push('Direction changed — re-checking');
  if (gpsError) notes.push(`${esc(gpsError)} — showing last known`);
  if (headingSrc === 'gps') notes.push('Direction from GPS compass — less steady until you\'ve driven a bit');
  const hdgTxt = `Heading ${Math.round(heading)}° ${cardinal(heading)}${headingSrc === 'sim' ? ' (simulated)' : ''}`;
  // Uncertainty notes are big + amber — they change how much to trust the line above
  const noteHtml = `${notes.length ? `<div class="rt-warn">⚠ ${notes.join('<br>⚠ ')}</div>` : ''}<div class="rt-hdg">${hdgTxt}</div>`;
  const weakCtx = stopped || winding || turnedAround || !!gpsError || headingSrc === 'gps';

  // Slim bar: say what weakens the answer before naming a fire
  const barWarn = gpsError ? 'GPS LOST · LAST KNOWN' : stopped ? 'STOPPED · LAST DIRECTION' : turnedAround ? 'DIRECTION CHANGED · RE-CHECKING'
                : winding || headingSrc === 'gps' ? 'POSSIBLY AHEAD · UNCERTAIN' : '';

  if (!cands.length)
    return { bar: { t: 'No ongoing KDF fires right now' }, html: `<div class="rt-wait">No ongoing KDF fires right now<br><small>(nothing Reported, Active, or Contained on KDF's list).</small></div>` };

  const ahead = cands.filter(c => c.off <= BEHIND_DEG);
  if (!ahead.length) {
    return { bar: { k: barWarn || 'EN ROUTE', t: 'No ongoing fire ahead of you', warn: !!barWarn },
      html: `<div class="rt-top"><div class="rt-kicker">NO ONGOING FIRE AHEAD OF YOU</div>
      <div class="rt-meta">Every ongoing fire is more than ${BEHIND_DEG}° off your direction of travel.</div></div>
      ${altList(cands.slice(0, 3))}${noteHtml}` };
  }

  // Fires that line up about as well as the best one, given the blur → can't tell them apart
  const best = ahead[0];
  const group = ahead.filter(c => c.off - best.off <= blurDeg(c)).sort((a, b) => a.d - b.d);
  const rest = ahead.filter(c => !group.includes(c)).concat(cands.filter(c => c.off > BEHIND_DEG));

  if (group.length > 1) {
    return { bar: { k: barWarn || "CAN'T TELL WHICH", t: `${group.length} fires in this direction`, d: `from ~${Math.round(group[0].d)} mi`, warn: true },
      html: `<div class="rt-top rt-multi"><div class="rt-kicker">${weakCtx ? 'POSSIBLY ' : ''}${group.length} FIRES IN THIS DIRECTION — CAN'T TELL WHICH</div>
        <div class="rt-meta">KDF blurs locations ~3 mi, so these line up about equally. Nearest first:</div></div>
      <div class="rt-alt rt-group">${group.map(c => candBtn(c, true)).join('')}</div>
      ${altList(rest.slice(0, 2))}${noteHtml}` };
  }

  const top = best;
  const kicker = weakCtx && top.off <= OK_DEG ? 'POSSIBLY AHEAD — DIRECTION UNCERTAIN'
               : top.off <= GOOD_DEG ? 'LINES UP WITH YOUR HEADING'
               : top.off <= OK_DEG   ? 'ROUGHLY AHEAD OF YOU'
               : 'CLOSEST MATCH — NOT A STRONG LINE-UP';
  const weakName = top.off > OK_DEG || weakCtx;
  return { bar: { k: top.off <= OK_DEG ? barWarn || kicker : gpsError ? 'GPS LOST · WEAK MATCH' : stopped ? 'STOPPED · WEAK MATCH' : 'CLOSEST MATCH · NOT STRONG', t: top.i.name, d: `~${Math.round(top.d)} mi ${cardinal(top.b)}`, warn: weakName },
    html: `
    <button class="rt-top" data-num="${esc(top.i.number)}" style="--c:${statusColor(top.i.status)}">
      <div class="rt-kicker">${kicker}</div>
      <div class="rt-name ${weakName ? 'weak' : ''}">${esc(top.i.name.toUpperCase())}</div>
      <div class="rt-meta">~${Math.round(top.d)} mi ${cardinal(top.b)} · ${Math.round(top.off)}° off heading · ${esc(top.i.county || '—')} Co · ${esc(top.i.status)}</div>
    </button>
    ${altList(rest.slice(0, 3))}${noteHtml}` };
}

function candBtn(c, strong) {
  return `<button data-num="${esc(c.i.number)}" class="${strong ? 'strong' : ''}"><span>${esc(c.i.name)}</span>
    <span>~${Math.round(c.d)} mi · ${Math.round(c.off)}° off</span></button>`;
}
function altList(list) {
  return list.length ? `<div class="rt-alt">${list.map(c => candBtn(c, false)).join('')}</div>` : '';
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
