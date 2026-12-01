// ── KDF FIRES page: "MAP FOR AVENZA" section on the fire card ──
// Tap → the phone builds a 9 mi topo + roads/trails/streams PDF around KDF's blurred circle
// (js/prep/mapkit.js) → OPEN MAP shows it in Safari's PDF viewer → Share → Avenza.
// Online only for now (step 1); offline storage comes later.
// Build state lives here, per fire, so the drawer's 2-minute refresh never wipes a build in progress.

import { esc } from './util.js';

const builds = new Map();   // fire number → { state:'building'|'done'|'error', label, pct, url, file, info, msg }
let busy = null;            // one build at a time (phone memory)
let mapkit = null;          // loaded on first tap — keeps the fires page light
let current = null;         // fire whose card last drew this section
const showing = num => document.getElementById('kdfDrawer')?.dataset.num === num;

function render(i) {
  const el = document.getElementById('kdMap');
  if (!el || !showing(i.number)) return;
  current = i;
  const b = builds.get(i.number);
  let h = '<h4><span>MAP FOR AVENZA</span></h4>';
  if (!b) {
    h += busy
      ? `<div class="km-note">Busy building the ${esc(busy)} map — one at a time.</div>`
      : `<button class="km-btn" id="kmBuild">🗺 BUILD MAP FOR AVENZA</button>
         <div class="km-note">9 × 9 mi topo + roads, tracks, trails, streams and KDF's circle · about 15 MB · takes 30–60 s.
           Needs signal. Keep the screen on while it builds.</div>`;
  } else if (b.state === 'building') {
    h += `<div class="km-bar"><div style="width:${b.pct || 2}%"></div></div><div class="km-note">${esc(b.label)}</div>`;
  } else if (b.state === 'done') {
    h += `<a class="km-btn km-open" href="${b.url}" target="_blank" rel="noopener">OPEN MAP → Share → Avenza</a>
          <div class="km-row">
            <button class="km-sec" id="kmShare">AirDrop / share file</button>
            <button class="km-sec" id="kmBuild">Rebuild</button>
          </div>
          <div class="km-note">${esc(b.info)}</div>`;
  } else {
    h += `<button class="km-btn" id="kmBuild">TRY AGAIN</button><div class="km-note km-bad">Map failed: ${esc(b.msg)}</div>`;
  }
  el.innerHTML = h;
  el.querySelector('#kmBuild')?.addEventListener('click', () => build(i));
  el.querySelector('#kmShare')?.addEventListener('click', () => share(i));
}

async function build(i) {
  if (busy) return;
  const old = builds.get(i.number);
  if (old?.url) URL.revokeObjectURL(old.url);
  const b = { state: 'building', label: 'Starting…', pct: 1 };
  builds.set(i.number, b);
  busy = i.name;
  render(i);
  try {
    mapkit ||= await import('../prep/mapkit.js');
    const r = await mapkit.buildFireMap(
      { name: i.name, number: i.number, county: i.county, lat: i.lat, lon: i.lon, radius: i.radius },
      { onProgress: p => {
          if (p.stage === 'tiles') { b.pct = Math.round(p.done / p.total * 90); b.label = `Topo map pieces ${p.done} / ${p.total}…`; }
          else if (p.stage === 'overlays') { b.pct = 92; b.label = 'Roads, trails, streams…'; }
          else { b.pct = 97; b.label = 'Writing the PDF…'; }
          render(i);
        } });
    const notes = [];
    if (r.missing) notes.push(`${r.missing} topo pieces missing (grey squares)`);
    if (r.failed.length) notes.push(`no ${r.failed.join(', ')} — source didn't answer, try Rebuild`);
    const at = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    Object.assign(b, { state: 'done', file: r.file, url: URL.createObjectURL(r.file),
      info: `Built ${at} · ${r.sizeMB.toFixed(1)} MB · ${Math.round(r.secs)} s${notes.length ? ' · ' + notes.join(' · ') : ''}. ` +
            `Kept until you leave or reload this page.` });
  } catch (e) {
    Object.assign(b, { state: 'error', msg: e.message || String(e) });
  }
  busy = null;
  render(i);
  if (current && current.number !== i.number) render(current);   // other card was showing "busy"
}

async function share(i) {
  const b = builds.get(i.number);
  if (!b?.file) return;
  try {
    if (!navigator.canShare?.({ files: [b.file] })) throw new Error("this browser can't share files");
    await navigator.share({ files: [b.file] });
  } catch (e) {
    if (e.name === 'AbortError') return;
    const n = document.querySelector('#kdMap .km-note');
    if (n && showing(i.number)) n.textContent = 'Share failed: ' + e.message;
  }
}

export function mapSectionHTML() { return '<div class="kd-sec" id="kdMap"></div>'; }
export function renderMapSection(i) { render(i); }
