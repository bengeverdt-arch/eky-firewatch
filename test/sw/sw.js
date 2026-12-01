// THROWAWAY step-0 spike: offline PDF → Safari viewer → Share → Avenza.
// Scope is /test/sw/ only — cannot affect the rest of the site.
const VER = 'swtest-v1';
const SHELL = 'swtest-shell-' + VER;
const MAPS = 'swtest-maps';            // not versioned: stored maps survive SW updates
const SCOPE = new URL('./', self.location).pathname;   // "/test/sw/"
const SHELL_URLS = [SCOPE];            // "/test/sw/" (index.html 308s → never cache that)

// iOS refuses redirected responses for navigations → rebuild a clean Response.
async function clean(res) {
  if (!res.redirected) return res;
  const body = await res.blob();
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(SHELL);
    for (const u of SHELL_URLS) {
      const r = await fetch(u, { cache: 'reload' });
      if (r.ok) await c.put(u, await clean(r));
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys())
      if (k.startsWith('swtest-shell-') && k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

function timeout(ms) { return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)); }

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;

  // Stored maps: cache only. Never hit the network (server has no such file).
  if (url.pathname.startsWith(SCOPE + 'maps/')) {
    e.respondWith((async () => {
      const hit = await (await caches.open(MAPS)).match(url.pathname);
      return hit || new Response('Map not saved on this phone yet. Go back and tap SAVE MAP.', {
        status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    })());
    return;
  }

  // Everything else in scope: network-first, 3 s timeout, fall back to cache.
  e.respondWith((async () => {
    const c = await caches.open(SHELL);
    const key = e.request.mode === 'navigate' ? SCOPE : url.pathname;
    try {
      const r = await clean(await Promise.race([fetch(e.request), timeout(3000)]));
      if (r.ok && url.pathname.startsWith(SCOPE)) c.put(key, r.clone());
      return r;
    } catch (err) {
      const hit = await c.match(key);
      return hit || new Response('Offline and not cached', { status: 503 });
    }
  })());
});
