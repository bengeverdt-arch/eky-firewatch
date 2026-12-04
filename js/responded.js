// ── Crew response log: shared by the Fires page (mark) and the Weather page (list) ──
// One shared list in the worker's database. No passcode (user's call) — marking is a deliberate
// press-and-hold so a casual tap does nothing.

const WORKER = 'https://dark-recipe-12d3.bengeverdt.workers.dev';
export const HOLD_MS = 1500;

export async function fetchResponded(timeoutMs = 12000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${WORKER}/kdf/responded`, { signal: ctl.signal, cache: 'no-store' });
    const d = await res.json().catch(() => null);
    if (!res.ok || !d || d.error || !Array.isArray(d.fires)) throw new Error(d?.message || `HTTP ${res.status}`);
    return d.fires;
  } finally { clearTimeout(t); }
}

// Form-encoded POST = a "simple" CORS request (no preflight)
export async function setResponded(number, on, timeoutMs = 12000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${WORKER}/kdf/responded`, {
      method: 'POST', cache: 'no-store', signal: ctl.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ n: number, on: on ? '1' : '0' }).toString(),
    });
    const d = await res.json().catch(() => null);
    if (!res.ok || !d || d.error || !Array.isArray(d.fires)) throw new Error(d?.message || `HTTP ${res.status}`);
    return d.fires;
  } catch (e) {
    throw e.name === 'AbortError' ? new Error('no connection') : e;
  } finally { clearTimeout(t); }
}

// Press-and-hold: onDone fires only after HOLD_MS of continuous press. The element gets class
// 'holding' while pressed (CSS animates a fill over HOLD_MS). Moving off / lifting early cancels.
export function attachHold(el, onDone) {
  let timer = null, x0 = 0, y0 = 0;
  const cancel = () => { clearTimeout(timer); timer = null; el.classList.remove('holding'); };
  el.addEventListener('pointerdown', e => {
    if (e.button > 0) return;
    cancel();
    x0 = e.clientX; y0 = e.clientY;
    el.classList.add('holding');
    // Button redrawn/removed mid-hold (page refresh) → its lift-off can never reach us: don't act
    timer = setTimeout(() => { timer = null; el.classList.remove('holding'); if (el.isConnected) onDone(); }, HOLD_MS);
  });
  // A finger that moves more than ~10 px is scrolling, not holding (touch keeps sending events to
  // the element it started on, so pointerleave alone wouldn't catch a swipe-then-rest)
  el.addEventListener('pointermove', e => {
    if (timer && Math.hypot(e.clientX - x0, e.clientY - y0) > 10) cancel();
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => el.addEventListener(ev, cancel));
  el.addEventListener('contextmenu', e => e.preventDefault()); // long-press menu on phones
  el.addEventListener('click', e => e.preventDefault());       // a plain tap does nothing
}
