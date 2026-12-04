// ── NWS Fire Weather Brief (FWF text product) fetch + rendering ──
import { state } from './state.js';
import { workerFetch } from './api.js';
import { DIAG, esc } from './diag.js';

export function openBrief()  { document.getElementById('briefPanel').classList.remove('hidden'); }
export function closeBrief() { document.getElementById('briefPanel').classList.add('hidden'); }

// ── Red banner: driven by the ACTIVE NWS alerts for this location (wx.js calls setBriefAlerts),
// not by words in the brief text (the FWF mentions "Red Flag" in its criteria/outlook too).
const BANNER_EVENTS = ['Red Flag Warning', 'Fire Weather Watch'];
let fireAlerts = []; // event names currently in effect, e.g. ['Red Flag Warning']

export function setBriefAlerts(alerts) {
  fireAlerts = [...new Set((alerts || []).map(a => String(a.event || '').trim())
    .filter(e => BANNER_EVENTS.includes(e)))];
  renderBanner();
}

function renderBanner() {
  const alertEl = document.getElementById('briefAlert');
  const btn     = document.getElementById('briefBtn');
  const box     = document.querySelector('.briefbox');
  const on = fireAlerts.length > 0;
  if (alertEl) {
    alertEl.textContent = on ? `⚠ ${fireAlerts.join(' + ').toUpperCase()} IN EFFECT for this location (NWS alert)` : '';
    alertEl.classList.toggle('show', on);
  }
  if (btn) {
    btn.classList.toggle('redflag', on);
    btn.textContent = on ? '⚠ FIRE BRIEF' : '📋 FIRE BRIEF';
    btn.title = on ? `${fireAlerts.join(' + ')} in effect` : '';
  }
  if (box) box.classList.toggle('redflag', on);
}

// ── Brief text: fixed-width tables keep their columns (no wrap, sideways scroll);
// hard-wrapped prose is re-flowed so it wraps to the phone width.
const tableLike = l => /\S {2,}\S/.test(l) || /^ {4,}\S.* {2,}/.test(l);
function renderBriefText(text) {
  const lines = text.split('\n');
  const blocks = []; // { table: bool, lines: [] }
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].replace(/\s+$/, '');
    let t = tableLike(l);
    // A blank line between two table rows (e.g. header row, blank, data rows) stays in the table
    if (!l && blocks[blocks.length - 1]?.table) {
      const next = lines.slice(i + 1).find(x => x.trim());
      if (next && tableLike(next)) t = true;
    }
    const last = blocks[blocks.length - 1];
    if (last && last.table === t) last.lines.push(l); else blocks.push({ table: t, lines: [l] });
  }
  return blocks.map(b => {
    if (b.table) return `<div class="bt-table">${esc(b.lines.join('\n'))}</div>`;
    // Prose: join a hard-wrapped line onto the previous one only when it clearly continues the
    // sentence. Zone codes, issue times, .HEADERS, $$ and && always stand on their own line.
    const paras = []; let cur = null;
    const caps = !/[a-z]/.test(b.lines.join(''));                 // old ALL-CAPS products
    for (const raw of b.lines) {
      const l = raw.trim();
      if (!l) { cur = null; paras.push(null); continue; }
      // starts its own line: zone codes, issue times, .HEADERS, $$, && — and nothing joins onto
      // the first group, though a .HEADER... line's own sentence may continue on the next line
      const fresh  = /^(?:[A-Z]{2}Z\d|\d{3,4} (?:AM|PM)\b|\.|\$\$|&&)/.test(l);
      const locked = fresh && !/^\./.test(l);
      const join = cur && !cur.locked && !fresh && (caps
        ? cur.prevLen >= 45 && !/[.!?:]$/.test(cur.text)            // no case to go on → length only
        : /^[a-z(]/.test(l)                                          // sentence goes on
          || (cur.prevLen >= 45 && /[,;-]$/.test(cur.text))          // wrapped list ("Corbin," / "Knox-")
          || (cur.prevLen >= 45 && /[a-z]$/.test(cur.text) && /^\d/.test(l)));
      if (join) { cur.text += (cur.text.endsWith('-') ? '' : ' ') + l; cur.prevLen = raw.length; }
      else { cur = { text: l, prevLen: raw.length, locked }; paras.push(cur); }
    }
    return paras.map(p => p ? `<div class="bt-prose">${esc(p.text)}</div>` : '<div class="bt-gap"></div>').join('');
  }).join('');
}

export async function fetchFireBrief() {
  DIAG.info('FWF', 'Fetching NWS Fire Weather Forecast for local fire weather zone');

  const data = await workerFetch(`/fire-brief?lat=${state.LAT}&lon=${state.LON}`, 'FWF');
  const metaEl  = document.getElementById('briefMeta');
  const textEl  = document.getElementById('briefText');

  if (!data || !data.text) {
    DIAG.warn('FWF', 'No fire brief available');
    if (metaEl) metaEl.textContent = 'Unavailable';
    if (textEl) textEl.textContent = 'Fire weather brief unavailable. Check NWS Jackson KY (weather.gov/jkl/fire) directly.';
    return;
  }

  DIAG.ok('FWF', `Loaded FWF ${data.office} zone ${data.zone} (${data.filtered ? 'filtered' : 'full product — zone not found'}), issued ${data.issuedAt}`);

  if (metaEl) {
    const ts = data.issuedAt ? new Date(data.issuedAt) : null;
    const tsStr = ts
      ? ts.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      : '—';
    const office = (data.office || '').replace(/^K/, '');
    const area   = data.filtered && data.zoneAreas ? ` · ${data.zoneAreas}` : ' · full product';
    metaEl.textContent = `${office} · Issued ${tsStr}${area}`;
  }

  if (textEl) {
    // Strip teletype header lines, keep readable content
    const lines = data.text.split('\n');
    const startIdx = lines.findIndex(l => /FIRE WEATHER|SYNOPSIS|DISCUSSION|FORECAST/.test(l.toUpperCase()));
    const cleaned = (startIdx > 0 ? lines.slice(startIdx) : lines).join('\n').trim();
    textEl.innerHTML = renderBriefText(cleaned || data.text);
  }
}
