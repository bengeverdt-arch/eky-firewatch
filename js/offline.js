// ── Offline mode switch (registers /sw.js) ──
// Loaded as its own <script type="module"> on the FIRES and Weather pages — independent of the
// page's app code, so ?offline=off and the kill switch work even if the app itself fails to start.
// ON for everyone (since 2026-12-02). A phone opts out with ?offline=off (removes the helper + its
// stored copies), back in with ?offline=on.
// KILL: set true here AND in sw.js to remove the helper from every phone.
const ON_BY_DEFAULT = true;
const KILL = false;
const FLAG = 'fwOffline';
const get = () => { try { return localStorage.getItem(FLAG); } catch { return null; } };
const set = v => { try { v ? localStorage.setItem(FLAG, v) : localStorage.removeItem(FLAG); } catch { /* ignore */ } };

export function offlineOn() {
  const v = get();
  return !KILL && (v === 'on' || (ON_BY_DEFAULT && v !== 'off'));
}

async function removeRoot() {
  const reg = await navigator.serviceWorker.getRegistration('/');
  if (reg && new URL(reg.scope).pathname === '/') await reg.unregister();
  for (const k of await caches.keys()) if (k.startsWith('shell-')) await caches.delete(k);
}

// Wait for a registration's worker to become active (resolves false after 10 s)
function whenActive(reg) {
  if (reg.active) return Promise.resolve(true);
  const w = reg.installing || reg.waiting;
  if (!w) return Promise.resolve(false);
  return new Promise(res => {
    const t = setTimeout(() => res(!!reg.active), 10000);
    w.addEventListener('statechange', () => { if (w.state === 'activated') { clearTimeout(t); res(true); } });
  });
}

// Hand the helper everything this page loaded so far (files that loaded before it was running)
function warm(reg) {
  const here = location.origin;
  const urls = [location.pathname, ...performance.getEntriesByType('resource').map(r => r.name)]
    .filter(u => { try { return new URL(u, here).origin === here; } catch { return false; } });
  reg.active?.postMessage({ type: 'warm', urls: [...new Set(urls)], pages: [location.pathname] });
}

export async function initOffline() {
  if (!('serviceWorker' in navigator) || !window.caches) return false;
  const q = new URLSearchParams(location.search).get('offline');
  if (q === 'on' || q === 'off') {
    set(q);
    const u = new URL(location.href); u.searchParams.delete('offline');
    history.replaceState(null, '', u.pathname + u.search + u.hash);
  }
  try {
    if (!offlineOn()) { await removeRoot(); return false; }
    // Ask Safari not to wipe stored data under storage pressure (it still clears after ~7 days unused)
    // iPhone/iPad only: Firefox desktop would show every visitor a permission popup
    const iOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (iOS) navigator.storage?.persist?.().catch(() => {});
    let reg;
    try { reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' }); }
    catch { reg = await navigator.serviceWorker.getRegistration('/'); }   // no signal: keep the one we have
    if (!reg || !(await whenActive(reg))) return false;
    if (document.readyState === 'complete') setTimeout(() => warm(reg), 1500);
    else addEventListener('load', () => setTimeout(() => warm(reg), 1500), { once: true });
    return true;
  } catch { return false; }
}

initOffline();
