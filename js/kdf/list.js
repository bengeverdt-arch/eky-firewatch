// ── KDF FIRES page: sidebar (filter chips, sort, incident cards) ──
import { kstate, saveFilters } from './state.js';
import { FILTER_STATUSES, statusColor, esc, ago, fmtAcres, cardinal, fmtDT } from './util.js';
import { TRACKING_SINCE } from './history.js';

// Incidents passing the status filters. Statuses we don't filter on (Out, Closed, anything new
// KDF invents) are always shown, so nothing silently disappears.
export function visibleIncidents() {
  return kstate.incidents.filter(i =>
    (i.inFeed || kstate.showDropped) && // also enforced client-side, in case a reload after toggling failed
    (kstate.filters.has(i.status) || !FILTER_STATUSES.includes(i.status)));
}

export function sortedVisible() {
  const list = visibleIncidents();
  const s = kstate.sort;
  return list.sort((a, b) =>
    s === 'new'  ? (b.discovered || 0) - (a.discovered || 0) :
    s === 'size' ? (b.size ?? -1) - (a.size ?? -1) :
                   a.dist - b.dist);
}

export function renderChips() {
  const counts = {}; // fires currently on KDF's list only — dropped fires keep a stale "last status"
  for (const i of kstate.incidents) if (i.inFeed) counts[i.status] = (counts[i.status] || 0) + 1;
  document.getElementById('kdfChips').innerHTML = FILTER_STATUSES.map(s => `
    <button class="kchip ${kstate.filters.has(s) ? 'on' : ''}" data-status="${s}" style="--c:${statusColor(s)}"
            aria-pressed="${kstate.filters.has(s)}"><i></i>${s.toUpperCase()} <b>${counts[s] || 0}</b></button>`).join('');
}

// Visible line saying where distances are measured from (a title attribute is invisible on phones)
function renderFrom() {
  const el = document.getElementById('kdfFrom');
  if (!el) return;
  const src = kstate.me.source, g = kstate.gpsState;
  el.textContent =
    src === 'gps'    ? 'Straight-line distances from your GPS position.' :
    src === 'manual' ? 'Distances from your saved pin. Tap the GPS button on the map to use GPS instead.' :
    g === 'blocked'  ? 'GPS is blocked for this site — distances from London, KY. Allow location in your browser settings.' :
    g === 'locating' ? 'Finding your GPS position… distances from London, KY for now.' :
    g === 'nofix'    ? 'No GPS fix yet — distances from London, KY for now.' :
                       'GPS is off — distances from London, KY. Tap the GPS button on the map to turn it on.';
  el.classList.toggle('warn', src !== 'gps');
}

export function renderList(list) {
  const total = kstate.incidents.length;
  renderFrom();
  document.getElementById('kdfCount').textContent = total ? `${list.length} OF ${total}` : '—';
  const el = document.getElementById('kdfList');
  if (!kstate.meta && !kstate.lastLoadOk) {
    el.innerHTML = `<div class="kempty">Loading KDF incidents…</div>`;
    return;
  }
  if (!list.length) {
    el.innerHTML = total
      ? `<div class="kempty">No incidents match these filters.<br>Tap a status above to show more.</div>`
      : `<div class="kempty">KDF isn't listing any fires right now.</div>`;
    return;
  }
  const meLabel = ` from ${kstate.me.label}`;
  const droppedNote = !kstate.showDropped || kstate.incidents.some(i => !i.inFeed) ? ''
    : kstate.meta?.source === 'live'
      ? `<div class="kempty">Can't show recently dropped fires while our 5-min recorder is down.</div>`
      : `<div class="kempty">No fires have left KDF's list in the last 2 weeks.<br>Tracking began ${fmtDT(TRACKING_SINCE)}.</div>`;
  el.innerHTML = list.map(i => `
    <button class="kcard ${kstate.selected === i.number ? 'sel' : ''} ${i.inFeed ? '' : 'gone'}" data-num="${esc(i.number)}" style="--c:${i.inFeed ? statusColor(i.status) : 'var(--st-out)'}">
      <span class="kc-name"><span>${esc(i.name.toUpperCase())}</span>
        <span class="kc-dist" title="Straight-line distance to the center of KDF's approximate area,${esc(meLabel)}">~${Math.round(i.dist)} mi ${cardinal(i.brg)}</span></span>
      <span class="kc-line">${i.inFeed
        ? `<span class="kpill" style="--c:${statusColor(i.status)}">${esc(i.status.toUpperCase())}</span>`
        : `<span class="kpill kpill-gone">LAST: ${esc(i.status.toUpperCase())}</span>`}
        ${fmtAcres(i.size)} ac · ${i.contained != null ? `${Math.round(i.contained)}% contained` : 'containment —'}</span>
      <span class="kc-line">${esc(i.county || '—')} Co · ${esc(i.branch || '—')} branch · found ${ago(i.discovered)}</span>
      ${i.inFeed ? '' : `<span class="kc-line kc-gone">Left KDF's public list ${fmtDT(i.droppedAt)} — last status shown</span>`}
    </button>`).join('') + droppedNote;
}

export function initList({ select, rerender }) {
  document.getElementById('kdfChips').addEventListener('click', e => {
    const b = e.target.closest('[data-status]'); if (!b) return;
    const s = b.dataset.status;
    kstate.filters.has(s) ? kstate.filters.delete(s) : kstate.filters.add(s);
    saveFilters(); rerender();
  });
  const sortEl = document.getElementById('kdfSort');
  sortEl.value = kstate.sort;
  sortEl.addEventListener('change', () => { kstate.sort = sortEl.value; saveFilters(); rerender(); });
  document.getElementById('kdfList').addEventListener('click', e => {
    const c = e.target.closest('[data-num]'); if (c) select(c.dataset.num, true);
  });
  // Phone: tapping anywhere on the collapsed sheet opens it (capture phase, so a half-visible
  // chip can't toggle a filter by accident). When open, tapping the header background closes it.
  const side = document.getElementById('kdfSide');
  const phone = () => window.matchMedia('(max-width: 760px)').matches;
  side.addEventListener('click', e => {
    if (!phone() || !e.target.closest('.kgrab, .kside-head')) return;
    if (!side.classList.contains('up')) { e.stopPropagation(); e.preventDefault(); side.classList.add('up'); return; }
    if (!e.target.closest('button, select, label')) side.classList.remove('up');
  }, true);
  // Swipe on the grab handle / header: up opens, down closes
  let y0 = null;
  side.addEventListener('touchstart', e => { if (phone() && e.target.closest('.kgrab, .kside-head')) y0 = e.touches[0].clientY; }, { passive: true });
  side.addEventListener('touchend', e => {
    if (y0 == null) return;
    const dy = e.changedTouches[0].clientY - y0; y0 = null;
    if (dy < -30) side.classList.add('up'); else if (dy > 30) side.classList.remove('up');
  }, { passive: true });
}
