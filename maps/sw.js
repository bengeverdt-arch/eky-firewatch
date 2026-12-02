// Fire-map file server. Scope is /maps/ ONLY — it never touches the rest of the site.
// js/kdf/mapbtn.js stores each built PDF in Cache Storage at /maps/<Fire-Name>-<number>.pdf;
// (+ its layers file <…>.kml) and this serves them from there, so Safari's PDF viewer (and Avenza) get a real file name
// instead of "Unknown", and the map still opens after a reload (or with no signal).
// Same pattern as the step-0 spike (test/sw/), proven offline on the user's iPhone 2026-12-01.
const MAPS = 'fire-maps';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || !/\.(pdf|kml)$/.test(url.pathname)) return;
  e.respondWith((async () => {
    const hit = await (await caches.open(MAPS)).match(url.pathname);
    return hit || new Response('This map is not saved on this phone. Go back to the fire card and tap BUILD MAP.',
      { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  })());
});
