// ── KDF FIRES page: "MAP FOR AVENZA" section on the fire card ──
// Tap → the phone builds a 9 mi topo + roads/trails/streams PDF around KDF's blurred circle
// (js/prep/mapkit.js) → saved in Cache Storage at /maps/<Fire-Name>-<number>.pdf and served by
// maps/sw.js (scope /maps/ only) → OPEN MAP shows it in Safari's PDF viewer with the fire's name
// → Share → Avenza.
// Saved maps survive reloads. No service worker available → in-memory blob link.
// Auto (OFF by default — per-phone checkbox in the ☰ list, saved as fwAutoMaps='on'):
// with fresh data + a GPS/pin location, ongoing fires within AUTO_MI build by themselves
// (nearest first, one at a time, only while this page is open — iPhone Safari can't run in the
// background). A saved map is deleted KEEP_AFTER_H after its fire leaves KDF's list — by the
// worker's drop time when the list carries it (+ DROPPED on), otherwise only once the fire has been
// off the list that long AND this phone itself saw it missing that long ago (fwMapMissing).
// kdf.html?automaps=on|off also sets it.
// Build state lives here, per fire, so the drawer's 2-minute refresh never wipes a build in progress.

import { esc, store as ls } from './util.js';

const KEEP = 3;             // in-memory maps kept when phone storage isn't available
const CAP = 12;             // saved maps max (~15 MB each ≈ 180 MB) — oldest dropped
const KEEP_AFTER_H = 48;    // saved map deleted this long after its fire leaves KDF's list
const PIN_KEEP_D = 7;       // 📍 pin maps (pin.js) have no fire to follow → deleted this long after they were built
export const AUTO_MI = 30;  // ongoing fires this close (air miles) get a map built automatically
const SEEN = 'fwMapSeen';   // localStorage: fire number → last time it was on KDF's list (ms)
const MISSING = 'fwMapMissing'; // localStorage: fire number → first time a fresh list on this phone lacked it (ms)
const MAPS = 'fire-maps';   // Cache Storage name, shared with maps/sw.js
const builds = new Map();   // fire number → { state:'building'|'done'|'error', label, pct, href, file?, info, msg, prev }
const checked = new Set();  // fire numbers already looked up in storage
let busy = null;            // name of the fire being built — one at a time (phone memory)
let mapkit = null;          // loaded on first tap — keeps the fires page light
let current = null;         // fire whose card last drew this section
const showing = num => document.getElementById('kdfDrawer')?.dataset.num === num;
const busyNote = () => `<div class="km-note">Busy building the ${esc(busy)} map — one at a time.</div>`;
const fmtWhen = d => d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// ── Storage + the /maps/ service worker ──
// A success is remembered; a failure (e.g. no signal to register) is not — the next call tries again.
let swReady = null;
function mapsWorker() {
  return swReady ||= (async () => {
    if (!('serviceWorker' in navigator) || !window.caches) return false;
    try {
      // Already installed → good to go (registering again needs signal; do it in the background)
      const have = await navigator.serviceWorker.getRegistration('/maps/');
      if (have?.active && new URL(have.scope).pathname === '/maps/') {
        navigator.serviceWorker.register('/maps/sw.js', { scope: '/maps/' }).catch(() => {});
        return true;
      }
      const reg = await navigator.serviceWorker.register('/maps/sw.js', { scope: '/maps/' });
      if (reg.active) return true;
      // This page is outside /maps/, so serviceWorker.ready never fires here — watch the worker itself
      const w = reg.installing || reg.waiting;
      if (w) await new Promise(res => {
        const t = setTimeout(res, 8000);
        w.addEventListener('statechange', () => { if (w.state === 'activated') { clearTimeout(t); res(); } });
      });
      return !!reg.active;
    } catch { return false; }
  })().then(ok => { if (!ok) swReady = null; return ok; });
}
const mapsCache = () => caches.open(MAPS);
const numOf = path => (path.match(/-(\w+)\.pdf$/) || [])[1];

// Saved maps (PDFs), newest first.
async function savedEntries() {
  const c = await mapsCache();
  const reqs = await c.keys();
  const out = [];
  for (const req of reqs) {
    const path = new URL(req.url).pathname;
    if (!path.endsWith('.pdf')) continue;
    const r = await c.match(req);
    out.push({ req, path, num: numOf(path),
      built: new Date(r.headers.get('X-Built') || 0), size: +r.headers.get('Content-Length') || 0 });
  }
  return out.sort((a, b) => b.built - a.built);                       // newest first
}
async function dropEntry(c, e) { await c.delete(e.req); }

const jsonGet = k => { try { return JSON.parse(ls.get(k) || '{}') || {}; } catch { return {}; } };

// listed = fire list from a FRESH load (never the saved copy — no signal must never delete maps).
// Without it only the CAP applies.
async function trimSaved(listed = null) {
  const c = await mapsCache();
  const all = await savedEntries();
  const gone = new Set(all.slice(CAP));
  if (listed) {
    const now = Date.now(), keep = KEEP_AFTER_H * 36e5;
    const seen = jsonGet(SEEN), missing = jsonGet(MISSING), nextSeen = {}, nextMissing = {};
    const byNum = new Map(listed.map(i => [i.number, i]));
    for (const e of all) {
      if (e.num?.startsWith('pin')) { if (now - e.built >= PIN_KEEP_D * 864e5) gone.add(e); continue; }
      const i = byNum.get(e.num);
      if (i?.inFeed) { nextSeen[e.num] = now; continue; }          // still on KDF's list → keep, reset the clock
      nextSeen[e.num] = seen[e.num] || +e.built;
      nextMissing[e.num] = missing[e.num] || now;                 // first time this phone saw it missing
      const dropT = i?.droppedAt ? +i.droppedAt : NaN;            // worker's own drop time (+ DROPPED list)
      const off = Number.isFinite(dropT)
        ? now - dropT >= keep
        : now - nextSeen[e.num] >= keep && now - nextMissing[e.num] >= keep;
      if (off) gone.add(e);
    }
    ls.set(SEEN, JSON.stringify(nextSeen));
    ls.set(MISSING, JSON.stringify(nextMissing));
  }
  for (const e of gone) {
    await dropEntry(c, e);
    const b = builds.get(e.num);
    if (b?.state === 'done' && b.href === e.path) builds.delete(e.num);
  }
  // KML layers files from 2026-12-02 builds (feature cut) — clear them off the phone
  for (const q of await c.keys()) if (new URL(q.url).pathname.endsWith('.kml')) await c.delete(q);
}

// Card opened with no build in memory → maybe a map from earlier is still saved on the phone
async function restore(i) {
  checked.add(i.number);
  if (!(await mapsWorker())) return;
  const e = (await savedEntries()).find(x => x.num === i.number);
  if (!e || builds.has(i.number)) return;
  builds.set(i.number, { state: 'done', href: e.path,
    info: `Saved on this phone · built ${fmtWhen(e.built)} · ${(e.size / 1048576).toFixed(1)} MB.` });
  if (current) render(current);
}

function render(i) {
  const el = document.getElementById('kdMap');
  if (!el || !showing(i.number)) return;
  current = i;
  const b = builds.get(i.number);
  if (!b && !checked.has(i.number)) restore(i);
  let h = '<h4><span>MAP FOR AVENZA</span></h4>';
  if (b?.state === 'building') {
    h += `<div class="km-bar"><div style="width:${b.pct || 2}%"></div></div><div class="km-note">${esc(b.label)}</div>`;
  } else if (b?.state === 'done') {
    h += `<a class="km-btn km-open" href="${esc(b.href)}" target="_blank">OPEN MAP → Share → Avenza</a>
          <div class="km-row">
            <button class="km-sec" id="kmShare">AirDrop / share file</button>
            ${busy ? '' : '<button class="km-sec" id="kmBuild">Rebuild</button>'}
          </div>
          <div class="km-note">${esc(b.info)} <a class="km-alt" href="${esc(b.href)}">Map didn't open? Tap here.</a></div>
          ${busy ? busyNote() : ''}`;
  } else if (busy) {
    h += busyNote();
  } else if (b?.state === 'error') {
    h += `<button class="km-btn" id="kmBuild">TRY AGAIN</button><div class="km-note km-bad">Map failed: ${esc(b.msg)}</div>`;
  } else {
    h += `<button class="km-btn" id="kmBuild">🗺 BUILD MAP FOR AVENZA</button>
          <div class="km-note">9 × 9 mi topo + roads, tracks, trails, streams, holler/creek names
            and ${i.pin ? 'your pin' : "KDF's circle"} · about 15 MB · takes 15–60 s.
            Needs signal. Keep the screen on while it builds.
            ${i.pin ? `Pin maps are deleted from this page after ${PIN_KEEP_D} days; a copy in Avenza stays.` : `Saved maps are deleted automatically 48 h after the fire leaves KDF's list.
            ${autoOn() ? `Ongoing fires within ${AUTO_MI} mi of you build by themselves while this page is open.`
                       : `Tip: turn on AUTO-DOWNLOAD MAPS in the ☰ list to get fires within ${AUTO_MI} mi automatically.`}`}</div>`;
  }
  el.innerHTML = h;
  el.querySelector('#kmBuild')?.addEventListener('click', () => build(i));
  el.querySelector('#kmShare')?.addEventListener('click', () => share(i));
}

// Save the PDF where maps/sw.js serves it. Returns the PDF's /maps/ path, or null (→ blob fallback).
async function store(i, file) {
  if (!(await mapsWorker())) return null;
  try {
    const c = await mapsCache();
    const path = `/maps/${file.name}`, built = new Date().toISOString();
    // Save the new map first — if storage is full the older copy stays rather than leaving none
    await c.put(path, new Response(file, { headers: {
      'Content-Type': 'application/pdf', 'Content-Length': String(file.size), 'X-Built': built } }));
    for (const e of await savedEntries()) if (e.num === i.number && e.path !== path) await dropEntry(c, e); // older copy (fire renamed)
    navigator.storage?.persist?.().catch(() => {});
    await trimSaved();
    dispatchEvent(new Event('fw-maps-changed'));                     // "Maps on this phone" line
    return path;
  } catch { return null; }                                           // quota etc. → blob link still works this visit
}

// → true if this call ran the build (false = another map was already building)
async function build(i, auto = false) {
  if (busy) return false;
  const prev = builds.get(i.number);
  const b = { state: 'building', label: 'Starting…', pct: 1, prev: prev?.state === 'done' ? prev : null };
  builds.delete(i.number);                                           // re-insert → newest last (the in-memory trim relies on it)
  builds.set(i.number, b);
  busy = i.name;
  render(i);
  dispatchEvent(new Event('fw-maps-changed'));                       // "building … map" on the maps line
  let lock = null;
  try { lock = await navigator.wakeLock?.request('screen'); } catch { /* not supported / denied — fine */ }
  try {
    mapkit ||= await import('../prep/mapkit.js');
    const r = await mapkit.buildFireMap(
      { name: i.name, number: i.number, county: i.county, lat: i.lat, lon: i.lon, radius: i.radius, pin: i.pin },
      { onProgress: p => {
          if (p.stage === 'tiles') { b.pct = Math.round(p.done / p.total * 90); b.label = `Topo map pieces ${p.done} / ${p.total}…`; }
          else if (p.stage === 'retry') { b.pct = 90; b.label = `Re-trying missed pieces… ${p.done} / ${p.total}`; }
          else if (p.stage === 'overlays') { b.pct = 92; b.label = 'Roads, trails, streams… (up to 1 min)'; }
          else { b.pct = 97; b.label = 'Writing the PDF…'; }
          render(i);
        } });
    b.label = 'Saving…'; render(i);
    const path = await store(i, r.file);
    const notes = [];
    if (r.missing) notes.push(`${r.missing} topo pieces missing (grey squares)`);
    if (r.failed.length) notes.push(`no ${r.failed.join(', ')} — source didn't answer, try Rebuild later`);
    if (b.prev?.file) URL.revokeObjectURL(b.prev.href);
    Object.assign(b, { state: 'done', prev: null,
      href: path || URL.createObjectURL(r.file), file: path ? null : r.file,
      info: `${auto ? `Built automatically (within ${AUTO_MI} mi of you) · ` : ''}` +
            `${path ? 'Saved on this phone' : 'Not saved — kept until you leave this page'} · built ${fmtWhen(new Date())} · ` +
            `${r.sizeMB.toFixed(1)} MB · ${Math.round(r.secs)} s${notes.length ? ' · ' + notes.join(' · ') : ''}.` });
    // in-memory (blob) maps: keep only the newest KEEP
    const mem = [...builds.entries()].filter(([, x]) => x.state === 'done' && x.file);
    for (const [num, x] of mem.slice(0, Math.max(0, mem.length - KEEP))) {
      URL.revokeObjectURL(x.href); builds.delete(num);
    }
  } catch (e) {
    const msg = e.message || String(e);
    if (b.prev) {                                                   // failed rebuild → keep the map we had
      builds.delete(i.number);
      builds.set(i.number, { ...b.prev, info: `Rebuild failed (${msg}) — this is the earlier map. ${b.prev.info}` });
    } else Object.assign(b, { state: 'error', msg });
  } finally {
    lock?.release?.().catch(() => {});
  }
  busy = null;
  render(i);
  if (current && current.number !== i.number) render(current);   // other card was showing "busy"
  dispatchEvent(new Event('fw-maps-changed'));
  return true;
}

// ── Auto-build + cleanup, called by app.js after each fire-list load and when you've moved ──
// { incidents (with .dist from you), me: { source }, fresh: true only for a list just loaded over the network }
export function autoOn() {
  const q = new URLSearchParams(location.search).get('automaps');
  if (q === 'off' || q === 'on') ls.set('fwAutoMaps', q);
  return ls.get('fwAutoMaps') === 'on';
}
export function setAutoOn(on) { ls.set('fwAutoMaps', on ? 'on' : 'off'); }
const autoFails = new Map();   // fire number → { n, t } — retry a failed auto build after 10 min, 3 tries max
let lastSync = null;
export async function syncMaps(args) {
  lastSync = args;
  const { incidents, me, fresh } = args;
  if (!fresh || navigator.onLine === false || !window.caches) return;
  if (!(await mapsWorker())) return;
  let saved;
  try {
    const before = (await savedEntries()).length;
    await trimSaved(incidents);
    saved = await savedEntries();
    if (saved.length !== before) dispatchEvent(new Event('fw-maps-changed'));
  } catch { return; }
  if (busy || !autoOn() || document.hidden || saved.length >= CAP) return;
  if (me.source !== 'gps' && me.source !== 'manual') return;       // London default isn't "you"
  const have = new Set(saved.map(e => e.num)), now = Date.now();
  const pick = incidents
    .filter(i => i.inFeed && i.ongoing && i.dist <= AUTO_MI && !have.has(i.number))
    .filter(i => {
      const s = builds.get(i.number)?.state;
      if (s === 'building' || s === 'done') return false;
      const f = autoFails.get(i.number);
      return !f || (f.n < 3 && now - f.t > 10 * 60000);
    })
    .sort((a, b) => a.dist - b.dist)[0];
  if (!pick) return;
  if (!(await build(pick, true))) return;                          // another build got there first — not a failure
  if (builds.get(pick.number)?.state !== 'done') {
    const f = autoFails.get(pick.number);
    autoFails.set(pick.number, { n: (f?.n || 0) + 1, t: Date.now() });
    return;
  }
  autoFails.delete(pick.number);
  if (lastSync) syncMaps(lastSync);                                 // next nearest fire (newest list/location)
}

// Name of the fire whose map is building right now, or null
export const buildingNow = () => busy;

async function share(i) {
  const b = builds.get(i.number);
  const href = b?.href;
  if (!href) return;
  try {
    let file = b.file;
    if (!file) {
      const r = await (await mapsCache()).match(href);
      if (!r) throw new Error('map no longer saved — tap Rebuild');
      file = new File([await r.blob()], href.split('/').pop(), { type: 'application/pdf' });
    }
    if (!navigator.canShare?.({ files: [file] })) throw new Error("this browser can't share files");
    await navigator.share({ files: [file] });
  } catch (e) {
    if (e.name === 'AbortError') return;
    const n = document.querySelector('#kdMap .km-note');
    if (n && showing(i.number)) n.textContent = 'Share failed: ' + e.message;
  }
}

// Fire numbers with a map saved on this phone, newest first (reads storage only — works offline)
export async function savedMaps() {
  if (!window.caches) return [];
  try {
    return (await savedEntries()).map(e => ({ number: e.num, built: e.built, path: e.path,
      // "Highway-846-261893566.pdf" → "Highway 846" (for fires no longer in the list on screen)
      name: e.path.split('/').pop().replace(/-?\w+\.pdf$/, '').replace(/-+/g, ' ').trim() }));
  } catch { return []; }
}

export function mapSectionHTML() { return '<div class="kd-sec" id="kdMap"></div>'; }
export function renderMapSection(i) { render(i); }
