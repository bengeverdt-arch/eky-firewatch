// ── KDF FIRES page: per-incident change history (Phase 3) ──
// Reads /kdf/incident?n= (worker, D1) and renders a plain-language timeline into the drawer.
import { esc, fmtDT, fmtAcres, fmtNum, fetchJSON, statusColor } from './util.js';

// Our collector started recording on this date. Anything earlier comes only from KDF's own
// timestamps (discovered, status set), not from observed changes.
export const TRACKING_SINCE = new Date('2026-12-01T14:15:00Z');

const cache = new Map(); // number → { at, data }
const CACHE_MS = 2 * 60 * 1000;

// → { data, saved } — saved = the offline helper (sw.js) answered with its stored copy (x-fw-saved: 1)
export async function loadHistory(number, apiV) {
  const hit = cache.get(number);
  if (hit && Date.now() - hit.at < CACHE_MS) return { data: hit.data, saved: false };
  const res = {};
  const data = await fetchJSON(`/kdf/incident?n=${encodeURIComponent(number)}&v=${apiV}`, 12000, { res });
  const saved = res.headers?.get('x-fw-saved') === '1';
  if (!saved) cache.set(number, { at: Date.now(), data });   // a stored copy isn't "fresh" — ask again next time
  return { data, saved };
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
  const f = new Set(Array.isArray(e.changed_fields) ? e.changed_fields : []);
  // "X → Y", or "first reported: Y" / "no longer reported" when one side is missing
  const chg = (label, prev, cur, fmt, unit) => {
    if (prev == null && cur == null) return null;
    if (prev == null) return `${label} first reported: <b>${fmt(cur)}${unit}</b>`;
    if (cur == null)  return `${label} no longer reported (was ${fmt(prev)}${unit})`;
    return `${label} ${fmt(prev)}${unit} → <b>${fmt(cur)}${unit}</b>`;
  };
  const txt = v => esc(v);
  if (f.has('status'))    lines.push(chg('Status', e.prev_status, e.status, txt, ''));
  if (f.has('size'))      lines.push(chg('Size', e.prev_size, e.size, fmtAcres, ' ac'));
  if (f.has('contained')) lines.push(chg('Containment', e.prev_contained, e.contained, fmtNum, '%'));
  if (f.has('resources')) lines.push(chg('Resources', e.prev_resources, e.resources, fmtNum, ''));
  for (let k = lines.length - 1; k >= 0; k--) if (lines[k] == null) lines.splice(k, 1);
  const other = [...new Set([...f].filter(k => Object.hasOwn(FIELD_LABEL, k)).map(k => FIELD_LABEL[k]))];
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
    <h4><span>HISTORY</span><span>${events.length} tracker event${events.length === 1 ? '' : 's'}</span></h4>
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
