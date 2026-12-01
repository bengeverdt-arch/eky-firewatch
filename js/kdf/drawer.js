// ── KDF FIRES page: incident detail drawer ──
import { kstate } from './state.js';
import { statusColor, esc, fmtDT, ago, fmtAcres, fmtNum, cardinal, API_V } from './util.js';
import { loadHistory, renderHistory, renderHistoryError } from './history.js';
import { setResponded, attachHold } from '../responded.js';
import { mapSectionHTML, renderMapSection } from './mapbtn.js';

// "✓ responded" — deliberately faint, press-and-hold only. Hidden if the log can't be reached.
function renderResp(i) {
  const el = document.getElementById('kdResp');
  if (!el) return;
  if (!kstate.respondedOk) { el.hidden = true; return; }
  const mark = kstate.responded.get(i.number);
  el.hidden = false;
  el.innerHTML = `<button class="resp-hold ${mark ? 'on' : ''}" id="kdRespBtn"
      title="Press and hold to ${mark ? 'remove this fire from' : 'add this fire to'} the crew response list (Weather tab, bottom)">
      ${mark ? `✓ RESPONDED · ${fmtDT(new Date(mark))} · hold to undo` : '✓ responded'}</button>`;
  const btn = document.getElementById('kdRespBtn');
  // Only ever re-draw into the drawer if it still shows THIS fire (the user may have moved on
  // while a slow save was in flight — never put fire A's button on fire B's card)
  const stillThisFire = () => document.getElementById('kdfDrawer').dataset.num === i.number && btn.isConnected;
  attachHold(btn, async () => {
    btn.textContent = 'saving…';
    try {
      const fires = await setResponded(i.number, !mark);
      kstate.responded = new Map(fires.map(f => [f.number, f.marked_at]));
      kstate.respondedSavedAt = Date.now();
    } catch (e) {
      if (stillThisFire()) btn.textContent = `couldn't save (${e.message})`;
      setTimeout(() => { if (stillThisFire()) renderResp(i); }, 2500);
      return;
    }
    if (document.getElementById('kdfDrawer').dataset.num === i.number) renderResp(i);
  });
}

// Fill the HISTORY section without blocking the drawer. Skips if the user has moved on to a
// different fire by the time the request returns.
// On a refresh of the same fire (keepOnError), a failed fetch keeps the last good timeline.
async function fillHistory(i, keepOnError) {
  const el = document.getElementById('kdHistory');
  if (!el) return;
  const stillThisFire = () => document.getElementById('kdfDrawer').dataset.num === i.number;
  try {
    const data = await loadHistory(i.number, API_V);
    const now = document.getElementById('kdHistory');
    if (now && stillThisFire()) {
      renderHistory(now, i, data);
      // No fresh fire list right now → the offline helper may have answered with a stored copy
      if (kstate.lastLoadError || kstate.fromSaved)
        now.insertAdjacentHTML('beforeend', '<div class="kd-note km-bad">No signal — this history may be a saved copy.</div>');
    }
  } catch (e) {
    const now = document.getElementById('kdHistory');
    if (now && stillThisFire() && !keepOnError) renderHistoryError(now, e.message);
  }
}

let onClose = () => {};
export function initDrawer({ close }) {
  onClose = close;
  const d = document.getElementById('kdfDrawer');
  d.addEventListener('click', e => { if (e.target.closest('[data-close]')) onClose(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && d.classList.contains('open')) onClose(); });
}

export function isOpen() { return document.getElementById('kdfDrawer').classList.contains('open'); }

export function openDrawer(i) {
  const c = i.inFeed ? statusColor(i.status) : statusColor('Out'); // left KDF's list → grey, not a live status color
  const d0 = document.getElementById('kdfDrawer');
  const sameFire = d0.classList.contains('open') && d0.dataset.num === i.number;
  // Refreshing the fire already shown: keep its timeline in place so the drawer doesn't shrink/jump
  const prevHistory = sameFire ? document.getElementById('kdHistory')?.innerHTML : null;
  const radiusMi = i.radius ? Math.max(1, Math.round(i.radius / 1609)) : 3;
  const from = kstate.me.source === 'gps' ? 'you' : esc(kstate.me.label);
  const d = document.getElementById('kdfDrawer');
  d.style.setProperty('--c', c);
  d.innerHTML = `
    <div class="kd-head">
      <div>
        <div class="kd-name">${esc(i.name.toUpperCase())}</div>
        <div class="kd-num">#${esc(i.number)}${i.code ? ` · ${esc(i.code)}` : ''}</div>
      </div>
      <button class="kd-x" data-close aria-label="Close">✕</button>
    </div>
    <div class="kd-sub">
      ${i.inFeed
        ? `<span class="kpill" style="--c:${c}">${esc(i.status.toUpperCase())}</span>`
        : `<span class="kpill kpill-gone">LEFT KDF LIST</span> <span class="kpill kpill-gone">LAST: ${esc(i.status.toUpperCase())}</span>`}
      &nbsp;${esc(i.county || '—')} County · ${esc(i.branch || '—')} branch<br>
      ${Math.round(i.dist)} mi ${cardinal(i.brg)} of ${from} · location approx. ±${radiusMi} mi
    </div>
    ${mapSectionHTML()}
    <div class="kd-stats">
      <div class="kd-stat"><div class="k">SIZE</div><div class="v">${fmtAcres(i.size)}<small>${i.size != null ? 'ac' : ''}</small></div></div>
      <div class="kd-stat"><div class="k">CONTAINED</div><div class="v">${fmtNum(i.contained)}<small>${i.contained != null ? '%' : ''}</small></div></div>
      <div class="kd-stat"><div class="k">RESOURCES</div><div class="v">${fmtNum(i.resources)}</div></div>
    </div>
    <div class="kd-sec"><h4>DETAILS</h4><div class="kd-kv">
      <span>Discovered</span><span>${fmtDT(i.discovered)} <em>(${ago(i.discovered)})</em></span>
      <span>Status set</span><span>${fmtDT(i.statusAt)}</span>
      <span>KDF last edit</span><span>${fmtDT(i.sourceUpdated)}</span>
      ${i.inFeed ? '' : `<span>Left KDF list</span><span>${fmtDT(i.droppedAt)}</span>`}
      <span>Agency</span><span>${esc((i.unit || '—').replace(/^KYKYS - /, ''))}</span>
    </div></div>
    <div class="kd-sec" id="kdHistory"><h4><span>HISTORY</span></h4><div class="kd-note">Loading…</div></div>
    <div class="kd-foot">
      <a class="kd-link" href="https://kdf.firesponse.com/public/" target="_blank" rel="noopener">KDF OFFICIAL MAP ↗</a>
      <a class="kd-link" href="https://www.google.com/maps/dir/?api=1&destination=${i.lat},${i.lon}" target="_blank" rel="noopener"
         title="Goes to the center of KDF's blurred area — not the fire itself">DIRECTIONS TO APPROX. AREA ↗</a>
    </div>
    <div class="kd-disc">KDF blurs fire locations about ${radiusMi} mi on purpose. The fire is somewhere inside the circle,
      not at its center. Get the exact location and your assignment from dispatch.</div>
    <div class="kd-resp" id="kdResp" hidden></div>`;
  d.classList.add('open');
  document.body.classList.add('kdf-drawer-open');
  // Only jump to the top when a different fire is opened — not on the 2-minute refresh
  if (prevHistory) document.getElementById('kdHistory').innerHTML = prevHistory;
  if (d.dataset.num !== i.number) d.scrollTop = 0;
  d.dataset.num = i.number;
  fillHistory(i, sameFire);
  renderResp(i);
  renderMapSection(i);
}

export function closeDrawerEl() {
  document.getElementById('kdfDrawer').classList.remove('open');
  document.body.classList.remove('kdf-drawer-open');
}
