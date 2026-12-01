// ── EKY Fire Radar offline helper (service worker, scope "/") ──
// Opt-in for now: only registered on phones that opened the site with ?offline=on (js/offline.js).
//
// What it does:
//   • Same-site pages, CSS, JS, images: network first (pages 3 s, files 4 s) → stored copy if no answer.
//     Every good network answer refreshes the stored copy, so updates arrive on the next visit with signal.
//   • Worker /kdf/incident (fire history): network first (6 s) → stored copy.
//   • Everything else (the live /kdf list, weather data, map tiles, other sites): untouched.
//     The fire list is saved by the page itself (js/kdf/app.js), so it knows how old it is.
//   • /maps/* (saved fire-map PDFs) is served by maps/sw.js — a more specific scope wins there.
//   • After the first install the page sends {type:'warm', urls} with everything it loaded, so the
//     files that loaded before this helper existed get stored too.
//
// KILL SWITCH: set KILL = true and push. Every phone drops this helper + its storage on its next
// visit with signal (browsers re-check sw.js on each page load).
const KILL = false;
const VERSION = 'shell-v1';
const WORKER = 'https://dark-recipe-12d3.bengeverdt.workers.dev';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('shell-') && (KILL || k !== VERSION)) await caches.delete(k);
  if (KILL) { await self.registration.unregister(); return; }
  await self.clients.claim();
})()));

// Store pages under the address the site really serves them at: Pages 308-redirects
// /kdf.html → /kdf and /index.html → /, and iOS refuses redirected responses for page loads.
function pageKey(url) {
  let p = url.pathname;
  if (p.endsWith('/index.html')) p = p.slice(0, -10);
  else if (p.endsWith('.html')) p = p.slice(0, -5);
  return p || '/';
}
const fileKey = url => url.pathname + url.search;
const timeout = ms => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));

async function networkFirst(req, key, ms) {
  const cache = await caches.open(VERSION);
  const net = fetch(req).then(r => {
    // never store redirects or errors
    if (r.ok && r.type !== 'opaqueredirect' && !r.redirected) cache.put(key, r.clone()).catch(() => {});
    return r;
  });
  net.catch(() => {});                                   // a late failure after the timeout is fine
  try {
    return await Promise.race([net, timeout(ms)]);
  } catch {
    const hit = await cache.match(key);
    if (hit) return hit;
    return net;                                          // nothing stored → keep waiting on the network
  }
}

const OFFLINE_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>No signal</title><body style="margin:0;padding:24px;font:17px/1.5 -apple-system,system-ui,sans-serif;background:#0b0e15;color:#e6e9f2">
<h1 style="font-size:22px">No signal</h1><p>This page isn't saved on this phone.</p>
<p><a href="/kdf" style="color:#ff6b35;font-weight:600">Open FIRES (saved) →</a></p></body>`;

self.addEventListener('fetch', e => {
  if (KILL) return;
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    if (url.pathname.startsWith('/maps/') || url.pathname.startsWith('/test/')) return;
    if (req.mode === 'navigate') {
      e.respondWith(networkFirst(req, pageKey(url), 3000).catch(async () =>
        new Response(OFFLINE_PAGE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
    } else {
      e.respondWith(networkFirst(req, fileKey(url), 4000));
    }
    return;
  }
  if (url.origin === WORKER && url.pathname === '/kdf/incident') {
    e.respondWith(networkFirst(req, req.url, 6000));
  }
});

// Store the files the page loaded before this helper was running
self.addEventListener('message', e => {
  if (KILL || e.data?.type !== 'warm' || !Array.isArray(e.data.urls)) return;
  e.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    for (const u of e.data.urls.slice(0, 80)) {
      try {
        const url = new URL(u, self.location.origin);
        if (url.origin !== self.location.origin || url.pathname.startsWith('/maps/') || url.pathname.startsWith('/test/')) continue;
        const isPage = e.data.pages?.includes(u);
        const key = isPage ? pageKey(url) : fileKey(url);
        if (await cache.match(key)) continue;
        const r = await fetch(url, { cache: 'no-cache' });
        if (r.ok && !r.redirected) await cache.put(key, r);
      } catch { /* skip */ }
    }
  })());
});
