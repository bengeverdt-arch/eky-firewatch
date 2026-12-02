// ── EKY Fire Radar offline helper (service worker, scope "/") ──
// On for everyone (js/offline.js ON_BY_DEFAULT). A phone can opt out with ?offline=off.
//
// What it does:
//   • Page loads (navigations): network first, 3 s → stored copy if no answer. A late network answer
//     is NOT stored (its new HTML would sit beside old stored files).
//   • The page's files (CSS, JS, images) follow the page — all-or-nothing, so new and old code never mix:
//       page came from the network → files from the network (stored copy only on a real network error)
//       page came from storage      → files from storage first (network only if not stored)
//     Every good network answer refreshes the stored copy, so updates arrive on the next visit with signal.
//   • Worker /kdf/incident (fire history): network → stored copy only on a real network error
//     (marked x-fw-saved: 1). Newest 30 kept.
//   • The Weather page (/) is never served from storage — without signal it gets a "use FIRES" page.
//   • Everything else (the live /kdf list, weather data, map tiles, other sites): untouched.
//     The fire list is saved by the page itself (js/kdf/app.js), so it knows how old it is.
//   • /maps/* (saved fire-map PDFs) is served by maps/sw.js — a more specific scope wins there.
//   • After install the page sends {type:'warm', urls} with everything it loaded, so files that
//     loaded before this helper existed get stored too.
//
// KILL SWITCH: set KILL = true here AND in js/offline.js, push. Every phone drops this helper +
// its storage on its next visit with signal.
// VERSION: bumping it is safe — the new cache is seeded from the old one before the old is deleted.
const KILL = false;
const VERSION = 'shell-v2';
const WORKER = 'https://dark-recipe-12d3.bengeverdt.workers.dev';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  const olds = (await caches.keys()).filter(k => k.startsWith('shell-') && (KILL || k !== VERSION));
  if (!KILL) {
    const cur = await caches.open(VERSION);
    for (const k of olds) {                                   // carry stored copies over
      const old = await caches.open(k);
      for (const req of await old.keys()) if (!(await cur.match(req))) await cur.put(req, await old.match(req));
    }
  }
  for (const k of olds) await caches.delete(k);
  if (KILL) { await self.registration.unregister(); return; }
  await self.clients.claim();
})()));

// Store pages under the address the site really serves them at: Pages 308-redirects
// /kdf.html → /kdf, /kdf/ → /kdf, /index.html → /, and iOS refuses redirected responses for page loads.
function pageKey(url) {
  let p = url.pathname;
  if (p.endsWith('/index.html')) p = p.slice(0, -10);
  else if (p.endsWith('.html')) p = p.slice(0, -5);
  p = p.replace(/\/+$/, '');
  return p || '/';
}
const fileKey = url => url.pathname + url.search;
const timeout = ms => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));
const storable = r => r.ok && r.type !== 'opaqueredirect' && !r.redirected;

// Pages answered from storage: client id → time. Files for those clients come from storage first.
// (Browsers without resultingClientId just use the network-error fallback in file().)
const fromStore = new Map();
const servedFromStore = e => fromStore.has(e.clientId);
const HISTORY_KEEP = 30;

function savedCopy(r) {
  const h = new Headers(r.headers); h.set('x-fw-saved', '1');
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}

async function navigate(e, url) {
  const cache = await caches.open(VERSION);
  const key = pageKey(url);
  let late = false;                                           // answered from storage → don't store this one
  const net = fetch(e.request).then(r => { if (!late && storable(r)) cache.put(key, r.clone()).catch(() => {}); return r; });
  net.catch(() => {});
  try {
    return await Promise.race([net, timeout(3000)]);
  } catch {
    late = true;
    const hit = key === '/' ? null : await cache.match(key);   // Weather page never from storage
    if (hit) {
      if (e.resultingClientId) { fromStore.set(e.resultingClientId, Date.now()); if (fromStore.size > 20) fromStore.delete(fromStore.keys().next().value); }
      return hit;
    }
    late = false;                                             // nothing stored → the network answer is the page
    return net.catch(() => offlinePage(key));
  }
}

async function file(e, url) {
  const cache = await caches.open(VERSION);
  const key = fileKey(url);
  if (servedFromStore(e)) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  try {
    const r = await fetch(e.request);                         // no timer: never mix old files into a fresh page
    if (storable(r)) cache.put(key, r.clone()).catch(() => {});
    return r;
  } catch (err) {
    const hit = await cache.match(key);
    if (hit) return hit;
    throw err;
  }
}

async function history(e) {
  const cache = await caches.open(VERSION);
  try {
    const r = await fetch(e.request);                         // no timer: slow signal still gets fresh history
    if (r.ok) e.waitUntil(cache.put(e.request.url, r.clone()).then(() => trimHistory(cache)).catch(() => {}));
    return r;
  } catch (err) {
    const hit = await cache.match(e.request.url);
    if (hit) return savedCopy(hit);
    throw err;
  }
}
async function trimHistory(cache) {
  const keys = (await cache.keys()).filter(k => k.url.startsWith(WORKER + '/kdf/incident'));
  for (const k of keys.slice(0, Math.max(0, keys.length - HISTORY_KEEP))) await cache.delete(k);   // oldest first
}

function offlinePage(key) {
  const weather = key === '/';
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>No signal</title><body style="margin:0;padding:24px;font:17px/1.5 -apple-system,system-ui,sans-serif;background:#0b0e15;color:#e6e9f2">
<h1 style="font-size:22px">No signal</h1><p>${weather ? 'The Weather page needs signal.' : "This page isn't saved on this phone."}</p>
<p><a href="/kdf" style="color:#ff6b35;font-weight:600">Open FIRES (works offline) →</a></p></body>`,
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

self.addEventListener('fetch', e => {
  if (KILL) return;
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    if (url.pathname.startsWith('/maps/') || url.pathname.startsWith('/test/')) return;
    e.respondWith(req.mode === 'navigate' ? navigate(e, url) : file(e, url));
    return;
  }
  if (url.origin === WORKER && url.pathname === '/kdf/incident') e.respondWith(history(e));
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
        if (isPage && pageKey(url) === '/') continue;           // Weather page is never stored
        const key = isPage ? pageKey(url) : fileKey(url);
        if (await cache.match(key)) continue;
        const r = await fetch(url, { cache: 'no-cache' });
        if (storable(r)) await cache.put(key, r);
      } catch { /* skip */ }
    }
  })());
});
