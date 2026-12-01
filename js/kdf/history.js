// ── KDF FIRES page: per-incident change history (Phase 3) ──
// Reads /kdf/incident?n= (worker, D1) and renders a plain-language timeline into the drawer.
import { esc, fmtDT, fmtAcres, fmtNum, fetchJSON, statusColor } from './util.js';

// Our collector started recording on this date. Anything earlier comes only from KDF's own
// timestamps (discovered, status set), not from observed changes.
export const TRACKING_SINCE = new Date('2026-12-01T14:15:00Z');

const cache = new Map(); // number → { at, data }
const CACHE_MS = 2 * 60 * 1000;

export async function loadHistory(number, apiV) {
  const hit = cache.get(number);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const data = await fetchJSON(`/kdf/incident?n=${encodeURIComponent(number)}&v=${apiV}`, 12000);
  cache.set(number, { at: Date.now(), data });
  return data;
}

const FIELD_LABEL = { name: 'name', county: 'county', branch: 'KDF branch', lat_approx: 'map area', lon_approx: 'map area',
                      discovered_at: 'discovery time' };

// One event → list of plain-language lines
function describe(e, isFirst) {
  const lines = [];
  if (e.change_type === 'new') {
    const what = `${esc(e.status || '—')}, ${fmtAcres(e.size)} ac${e.contained != null ? `, ${fmtNum(e.contained)}% contained` : ''}`;
    lines.push(isFirst && new Date(e.seen_at) - TRACKING_SINCE < 15 * 60000
      ? `Tracking started — already listed as ${what}`
      : `Appeared on KDF's list — ${what}`);
    return lines;
  }
  if (e.change_type === 'dropped') {
    lines.push(`Left KDF's public list (last status: ${esc(e.status || '—')})`);
    return lines;
  }
  if (e.change_type === 'returned') lines.push(`Back on KDF's public list`);
  const f = new Set(e.changed_fields || []);
  if (f.has('status'))    lines.push(`Status ${esc(e.prev_status || '—')} → <b>${esc(e.status || '—')}</b>`);
  if (f.has('size'))      lines.push(`Size ${fmtAcres(e.prev_size)} → <b>${fmtAcres(e.size)} ac</b>`);
  if (f.has('contained')) lines.push(`Containment ${fmtNum(e.prev_contained)}% → <b>${fmtNum(e.contained)}%</b>`);
  if (f.has('resources')) lines.push(`Resources ${fmtNum(e.prev_resources)} → <b>${fmtNum(e.resources)}</b>`);
  const other = [...new Set([...f].map(k => FIELD_LABEL[k]).filter(Boolean))];
  if (other.length) lines.push(`KDF changed the ${other.join(', ')}`);
  if (!lines.length) lines.push('KDF updated the record');
  return lines;
}

export function renderHistory(el, incident, data) {
  const events = data?.events || [];
  const rows = [];
  if (incident.discovered && incident.discovered < TRACKING_SINCE)
    rows.push({ t: incident.discovered, c: statusColor('Reported'), html: 'Discovered (per KDF)' });
  events.forEach((e, idx) => {
    const c = e.change_type === 'dropped' ? 'var(--muted2)' : statusColor(e.status);
    rows.push({ t: new Date(e.seen_at), c, html: describe(e, idx === 0).join('<br>') });
  });
  el.innerHTML = `
    <h4><span>HISTORY</span><span>${events.length} change${events.length === 1 ? '' : 's'} recorded</span></h4>
    ${rows.length ? `<ul class="kd-tl">${rows.map(r =>
      `<li style="--c:${r.c}"><span class="t">${fmtDT(r.t)}</span><span>${r.html}</span></li>`).join('')}</ul>`
      : `<div class="kd-note">No changes recorded yet.</div>`}
    <div class="kd-note">Times are when our tracker noticed the change (it checks KDF every 5 min).
      Tracking began ${fmtDT(TRACKING_SINCE)} — earlier changes weren't recorded.</div>`;
  el.hidden = false;
}

export function renderHistoryError(el, msg) {
  el.innerHTML = `<h4><span>HISTORY</span></h4><div class="kd-note">History unavailable right now (${esc(msg)}).</div>`;
  el.hidden = false;
}
