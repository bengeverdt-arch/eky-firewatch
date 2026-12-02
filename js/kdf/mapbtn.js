// ── KDF FIRES page: "MAP FOR AVENZA" section on the fire card ──
// Tap → the phone builds a 9 mi topo + roads/trails/streams PDF around KDF's blurred circle
// (js/prep/mapkit.js) → saved in Cache Storage at /maps/<Fire-Name>-<number>.pdf and served by
// maps/sw.js (scope /maps/ only) → OPEN MAP shows it in Safari's PDF viewer with the fire's name
// → Share → Avenza. A KML of the same layers is saved beside it (/maps/<…>.kml) so Avenza can
// import roads/tracks/streams/names as features you can hide and tap.
// Saved maps survive reloads. No service worker available → in-memory blob link.
// Build state lives here, per fire, so the drawer's 2-minute refresh never wipes a build in progress.

import { esc } from './util.js';

const KEEP = 3;             // maps kept (~15 MB each) — oldest dropped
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
  })();
}
const mapsCache = () => caches.open(MAPS);
const numOf = path => (path.match(/-(\w+)\.pdf$/) || [])[1];
const kmlOf = path => path.replace(/\.pdf$/, '.kml');

// Saved maps (PDFs), newest first. kml = path of its layers file, if one was saved with it.
async function savedEntries() {
  const c = await mapsCache();
  const reqs = await c.keys(), paths = new Set(reqs.map(q => new URL(q.url).pathname));
  const out = [];
  for (const req of reqs) {
    const path = new URL(req.url).pathname;
    if (!path.endsWith('.pdf')) continue;
    const r = await c.match(req);
    out.push({ req, path, num: numOf(path), kml: paths.has(kmlOf(path)) ? kmlOf(path) : null,
      built: new Date(r.headers.get('X-Built') || 0), size: +r.headers.get('Content-Length') || 0 });
  }
  return out.sort((a, b) => b.built - a.built);                       // newest first
}
async function dropEntry(c, e) { await c.delete(e.req); await c.delete(kmlOf(e.path)); }

async function trimSaved() {
  const c = await mapsCache();
  for (const e of (await savedEntries()).slice(KEEP)) {
    await dropEntry(c, e);
    const b = builds.get(e.num);
    if (b?.state === 'done' && b.href === e.path) builds.delete(e.num);
  }
  // Layers files whose map is gone
  const pdfs = new Set((await c.keys()).map(q => new URL(q.url).pathname).filter(p => p.endsWith('.pdf')));
  for (const q of await c.keys()) { const p = new URL(q.url).pathname; if (p.endsWith('.kml') && !pdfs.has(p.replace(/\.kml$/, '.pdf'))) await c.delete(q); }
}

// Card opened with no build in memory → maybe a map from earlier is still saved on the phone
async function restore(i) {
  checked.add(i.number);
  if (!(await mapsWorker())) return;
  const e = (await savedEntries()).find(x => x.num === i.number);
  if (!e || builds.has(i.number)) return;
  builds.set(i.number, { state: 'done', href: e.path, kmlHref: e.kml,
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
          ${b.kmlHref ? `<a class="km-btn km-kml" href="${esc(b.kmlHref)}" download="${esc(b.kmlFile?.name || b.kmlHref.split('/').pop())}">LAYERS FILE (KML) → Avenza</a>
          <div class="km-row"><button class="km-sec" id="kmShareKml">AirDrop / share layers file</button></div>
          <div class="km-note">Optional, after the map is in Avenza: tap LAYERS FILE → Download → open it from Safari's
            downloads (↓) → Share → Avenza → pick this fire's map. Roads, tracks, trails, streams and names come in as
            layers you can hide, show and tap.</div>`
          : '<div class="km-note">Rebuild to also get the layers file (KML) for Avenza.</div>'}
          ${busy ? busyNote() : ''}`;
  } else if (busy) {
    h += busyNote();
  } else if (b?.state === 'error') {
    h += `<button class="km-btn" id="kmBuild">TRY AGAIN</button><div class="km-note km-bad">Map failed: ${esc(b.msg)}</div>`;
  } else {
    h += `<button class="km-btn" id="kmBuild">🗺 BUILD MAP FOR AVENZA</button>
          <div class="km-note">9 × 9 mi topo + roads, tracks, trails, streams, holler/creek names, steep-ground shading
            and KDF's circle (+ a layers file) · about 15 MB · takes 15–60 s.
            Needs signal. Keep the screen on while it builds.</div>`;
  }
  el.innerHTML = h;
  el.querySelector('#kmBuild')?.addEventListener('click', () => build(i));
  el.querySelector('#kmShare')?.addEventListener('click', () => share(i));
  el.querySelector('#kmShareKml')?.addEventListener('click', () => share(i, true));
}

// Save the PDF (+ its KML) where maps/sw.js serves them. Returns the PDF's /maps/ path, or null (→ blob fallback).
async function store(i, file, kml) {
  if (!(await mapsWorker())) return null;
  try {
    const c = await mapsCache();
    for (const e of await savedEntries()) if (e.num === i.number) await dropEntry(c, e);   // older copy of this fire
    const path = `/maps/${file.name}`, built = new Date().toISOString();
    await c.put(path, new Response(file, { headers: {
      'Content-Type': 'application/pdf', 'Content-Length': String(file.size), 'X-Built': built } }));
    if (kml) try {                                                   // the map matters more — a full phone skips only this
      await c.put(`/maps/${kml.name}`, new Response(kml, { headers: {
        'Content-Type': 'application/vnd.google-earth.kml+xml', 'Content-Length': String(kml.size),
        'Content-Disposition': `attachment; filename="${kml.name}"`, 'X-Built': built } }));
    } catch { /* no layers file this time */ }
    // A phone still running the older /maps/ helper (PDF only) → fetch the new one now
    navigator.serviceWorker.getRegistration('/maps/').then(r => r?.update()).catch(() => {});
    navigator.storage?.persist?.().catch(() => {});
    await trimSaved();
    dispatchEvent(new Event('fw-maps-changed'));                     // "Maps on this phone" line
    return path;
  } catch { return null; }                                           // quota etc. → blob link still works this visit
}

async function build(i) {
  if (busy) return;
  const prev = builds.get(i.number);
  const b = { state: 'building', label: 'Starting…', pct: 1, prev: prev?.state === 'done' ? prev : null };
  builds.delete(i.number);                                           // re-insert → newest last (the in-memory trim relies on it)
  builds.set(i.number, b);
  busy = i.name;
  render(i);
  let lock = null;
  try { lock = await navigator.wakeLock?.request('screen'); } catch { /* not supported / denied — fine */ }
  try {
    mapkit ||= await import('../prep/mapkit.js');
    const r = await mapkit.buildFireMap(
      { name: i.name, number: i.number, county: i.county, lat: i.lat, lon: i.lon, radius: i.radius },
      { onProgress: p => {
          if (p.stage === 'tiles') { b.pct = Math.round(p.done / p.total * 90); b.label = `Topo map pieces ${p.done} / ${p.total}…`; }
          else if (p.stage === 'retry') { b.pct = 90; b.label = `Re-trying missed pieces… ${p.done} / ${p.total}`; }
          else if (p.stage === 'overlays') { b.pct = 92; b.label = 'Roads, trails, streams… (up to 1 min)'; }
          else { b.pct = 97; b.label = 'Writing the PDF…'; }
          render(i);
        } });
    b.label = 'Saving…'; render(i);
    const path = await store(i, r.file, r.kml);
    const notes = [];
    if (r.missing) notes.push(`${r.missing} topo pieces missing (grey squares)`);
    if (r.failed.length) notes.push(`no ${r.failed.join(', ')} — source didn't answer, try Rebuild later`);
    if (b.prev?.file) URL.revokeObjectURL(b.prev.href);
    if (b.prev?.kmlFile) URL.revokeObjectURL(b.prev.kmlHref);
    Object.assign(b, { state: 'done', prev: null,
      href: path || URL.createObjectURL(r.file), file: path ? null : r.file,
      kmlHref: path ? kmlOf(path) : URL.createObjectURL(r.kml), kmlFile: path ? null : r.kml,
      info: `${path ? 'Saved on this phone' : 'Not saved — kept until you leave this page'} · built ${fmtWhen(new Date())} · ` +
            `${r.sizeMB.toFixed(1)} MB · ${Math.round(r.secs)} s${notes.length ? ' · ' + notes.join(' · ') : ''}.` });
    // in-memory (blob) maps: keep only the newest KEEP
    const mem = [...builds.entries()].filter(([, x]) => x.state === 'done' && x.file);
    for (const [num, x] of mem.slice(0, Math.max(0, mem.length - KEEP))) {
      URL.revokeObjectURL(x.href); if (x.kmlFile) URL.revokeObjectURL(x.kmlHref); builds.delete(num);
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
}

async function share(i, kml = false) {
  const b = builds.get(i.number);
  const href = kml ? b?.kmlHref : b?.href;
  if (!href) return;
  try {
    let file = kml ? b.kmlFile : b.file;
    if (!file) {
      const r = await (await mapsCache()).match(href);
      if (!r) throw new Error((kml ? 'layers file' : 'map') + ' no longer saved — tap Rebuild');
      file = new File([await r.blob()], href.split('/').pop(), { type: kml ? 'application/vnd.google-earth.kml+xml' : 'application/pdf' });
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
  try { return (await savedEntries()).map(e => ({ number: e.num, built: e.built })); } catch { return []; }
}

export function mapSectionHTML() { return '<div class="kd-sec" id="kdMap"></div>'; }
export function renderMapSection(i) { render(i); }
