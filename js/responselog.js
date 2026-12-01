// ── Weather page: "Fires we responded to" list (bottom of the page) ──
import { fetchResponded, setResponded, attachHold } from './responded.js';

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = s => { const d = s ? new Date(s) : null; return d && !isNaN(d) ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—'; };
const ac = v => (v == null || isNaN(v)) ? '—' : (v < 10 ? String(Math.round(v * 100) / 100) : Math.round(v).toLocaleString());

let open = false, fires = null;

function line(f) {
  return `${f.name || 'Unnamed'} · #${f.number} · ${f.county || '—'} Co · ${ac(f.size_now ?? f.size_at_mark)} ac · discovered ${fmtDate(f.discovered_at)}`;
}

function render(msg) {
  const body = document.getElementById('respLogBody');
  const count = document.getElementById('respLogCount');
  if (count) count.textContent = fires ? `(${fires.length})` : '';
  if (!body || !open) return;
  if (msg) { body.innerHTML = `<div class="rl-empty">${esc(msg)}</div>`; return; }
  if (!fires) { body.innerHTML = `<div class="rl-empty">Loading…</div>`; return; }
  if (!fires.length) {
    body.innerHTML = `<div class="rl-empty">No fires marked yet. On the FIRES tab, open a fire and press and hold “✓ responded” at the bottom of its card.</div>`;
    return;
  }
  body.innerHTML = `
    <div class="rl-actions">
      <span>${fires.length} fire${fires.length === 1 ? '' : 's'} · newest first · shared list</span>
      <button class="rl-copy" id="rlCopy">📋 COPY LIST</button>
    </div>
    ${fires.map(f => {
      const grew = f.size_now != null && f.size_at_mark != null && f.size_now !== f.size_at_mark;
      const now = f.in_feed === 0 ? 'left KDF’s list' : (f.status_now || f.status_at_mark || '—');
      return `<div class="rl-row">
        <div class="rl-main">
          <div class="rl-name">${esc((f.name || 'Unnamed').toUpperCase())}</div>
          <div class="rl-sub">#${esc(f.number)} · ${esc(f.county || '—')} Co · discovered ${fmtDate(f.discovered_at)}</div>
          <div class="rl-sub">${grew ? `${ac(f.size_at_mark)} ac when marked → <b>${ac(f.size_now)} ac</b> now` : `<b>${ac(f.size_now ?? f.size_at_mark)} ac</b>`} · status: ${esc(now)}</div>
        </div>
        <div class="rl-side">
          <div class="rl-date">marked ${fmtDate(f.marked_at)}</div>
          <button class="rl-remove resp-hold" data-num="${esc(f.number)}" title="Press and hold to remove from the list">hold to remove</button>
        </div>
      </div>`;
    }).join('')}`;
  document.getElementById('rlCopy')?.addEventListener('click', copyList);
  body.querySelectorAll('.rl-remove').forEach(b => attachHold(b, async () => {
    b.textContent = 'removing…';
    try { fires = await setResponded(b.dataset.num, false); render(); }
    catch (e) {                          // keep the list; show the problem on that row only
      b.textContent = `couldn't remove (${e.message})`;
      setTimeout(() => { if (b.isConnected) b.textContent = 'hold to remove'; }, 3000);
    }
  }));
}

async function copyList() {
  const btn = document.getElementById('rlCopy');
  const text = 'Fires we responded to\n' + fires.map(f => `${fmtDate(f.marked_at)} — ${line(f)}`).join('\n');
  try { await navigator.clipboard.writeText(text); if (btn) btn.textContent = '✓ COPIED'; }
  catch { if (btn) btn.textContent = 'COPY FAILED'; }
  setTimeout(() => { if (btn) btn.textContent = '📋 COPY LIST'; }, 2000);
}

export async function loadRespLog() {
  try { fires = await fetchResponded(); render(); }
  catch (e) {
    if (fires) return; // a refresh failed (bad signal) — keep showing the list we already have
    fires = null;
    // An older worker answers this URL with its route list (HTTP 200, no "fires") → not set up yet
    render(/HTTP 200/.test(e.message) ? 'Response log isn’t switched on yet (worker update pending).'
                                      : `Response log unavailable right now (${e.message}).`);
  }
}

export function toggleRespLog() {
  open = !open;
  document.getElementById('respLogBody').hidden = !open;
  document.getElementById('respLogBtn').setAttribute('aria-expanded', String(open));
  render();
  if (open) loadRespLog();
}
