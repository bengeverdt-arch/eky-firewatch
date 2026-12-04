// ── EKY Fire Radar offline helper (service worker, scope "/") ──
// On for everyone (js/offline.js ON_BY_DEFAULT). A phone can opt out with ?offline=off.
//
// What it does:
//   • Page loads (navigations): network first, 3 s → stored copy if no answer. A late network answer
//     is not stored on its own (its new HTML would sit beside old stored files): instead, in the
//     background, the page AND every file it uses (HTML src/href + JS imports) are fetched again and
//     stored together only if all of them arrive — so code updates still reach phones on weak signal.
//   • The page's files (CSS, JS, images) follow the page:
//       page came from the network → files from the network; stored copy on a network error or after
//                                    7 s with no answer (weak signal must not hang the page)
//       page came from storage      → files from storage first (network only if not stored)
//     Every good network answer refreshes the stored copy, so updates arrive on the next visit with signal.
//   • Worker /kdf/incident (fire history): network → stored copy on a network error or after 8 s
//     (the page gives up at 12 s), marked x-fw-saved: 1. Newest 30 kept.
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
const VERSION = 'shell-v3';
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
const FILE_WAIT_MS = 7000, HISTORY_WAIT_MS = 8000;

function savedCopy(r) {
  const h = new Headers(r.headers); h.set('x-fw-saved', '1');
  h.set('Access-Control-Expose-Headers', 'x-fw-saved');        // cross-origin: lets the page read the mark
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
      // Slow network, not a dead one → when the page does arrive, refresh it + its files for next time
      e.waitUntil(net.then(r => refreshPage(cache, key, url, r, Date.now())).catch(() => {}));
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
  // Clone + store inside the same .then that resolves the fetch, before anyone reads the body
  const net = fetch(e.request).then(r => { if (storable(r)) cache.put(key, r.clone()).catch(() => {}); return r; });
  net.catch(() => {});
  // JS modules: the page came from the network (new version), so a stored module may be the OLD
  // version → mixed modules fail to link and the page dies. Wait for the network; stored copy
  // only when the network actually fails (offline).
  const isModule = /\.m?js$/i.test(url.pathname);
  try {
    return await (isModule ? net : Promise.race([net, timeout(FILE_WAIT_MS)]));
  } catch (err) {
    const hit = await cache.match(key);
    if (hit) { e.waitUntil(net.catch(() => {})); return hit; } // weak signal → stored copy; a late answer still refreshes it
    return net;                                               // nothing stored → keep waiting for the network (or its error)
  }
}

// Background refresh after a page was answered from storage on slow signal. Stores the new page
// and its files only if every one of them arrived (all-or-nothing → stored copies never mix versions).
const ASSET = /\.(?:js|mjs|css|png|jpe?g|svg|webp|gif|ico|json|woff2?)(?:\?|$)/i;
const REFRESH_SETTLE_MS = 20000; // page shown from storage is still loading its stored files → don't swap them yet
async function refreshPage(cache, key, pageUrl, res, shownAt) {
  if (!storable(res)) return;
  const page = res.clone();
  const html = await res.text();
  const local = (ref, base) => {
    try {
      const u = new URL(ref, base);
      if (u.origin !== self.location.origin || u.pathname.startsWith('/maps/') || u.pathname.startsWith('/test/')) return null;
      return ASSET.test(u.pathname + u.search) ? u : null;
    } catch { return null; }
  };
  // strict = named in the page's HTML: must arrive. Found by scanning JS text (could be a comment):
  // a 404 there is skipped; a network failure anywhere stops the refresh (throws).
  const todo = [], seen = new Set();
  const add = (u, strict) => { if (u && !seen.has(fileKey(u))) { seen.add(fileKey(u)); todo.push({ u, strict }); } };
  for (const m of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"'#]+)["']/gi)) add(local(m[1], pageUrl), true);
  const got = [];
  // Fetch in parallel waves (weak signal: one-by-one would take minutes); each wave adds the
  // imports found in the JS it fetched.
  for (let done = 0; done < todo.length && done < 120;) {
    const wave = todo.slice(done, 120); done += wave.length;
    const rs = await Promise.all(wave.map(({ u }) => fetch(u, { cache: 'no-cache' })));   // a network failure throws → nothing stored
    for (let k = 0; k < wave.length; k++) {
      const { u, strict } = wave[k], r = rs[k];
      if (!storable(r)) { if (strict) return; continue; }    // a page file missing → keep the old set as it is
      if (/\.m?js$/i.test(u.pathname)) {                      // follow the module's own imports
        const js = await r.clone().text();
        for (const m of js.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g)) add(local(m[1], u), false);
      }
      got.push([fileKey(u), r]);
    }
  }
  const settle = REFRESH_SETTLE_MS - (Date.now() - shownAt);
  if (settle > 0) await new Promise(ok => setTimeout(ok, settle));
  for (const [k, r] of got) await cache.put(k, r);
  await cache.put(key, page);
}

async function history(e) {
  const cache = await caches.open(VERSION);
  const net = fetch(e.request);
  // Store every good answer, even one that arrives after the saved copy was shown (clone first, in
  // the .then registered before anyone else reads the body)
  e.waitUntil(net.then(r => r.ok ? cache.put(e.request.url, r.clone()).then(() => trimHistory(cache)) : null).catch(() => {}));
  try {
    return await Promise.race([net, timeout(HISTORY_WAIT_MS)]);
  } catch (err) {
    const hit = await cache.match(e.request.url);
    if (hit) return savedCopy(hit);
    return net;                                               // nothing saved → keep waiting for the network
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
