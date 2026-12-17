/* Service worker: makes the app installable and lets the shell open offline. Network first, so a deploy is picked up
   on the next load; the cache is only a fallback. API, auth and streams are never cached. */
const CACHE = 'news-shell-v68';
const SHELL = ['/map/world-dark.jpg', '/', '/sphere-ui.css', '/style.css', '/vendor/leaflet/leaflet.css', '/pass.js', '/vendor/leaflet/leaflet.js', '/filter.js', '/app.js', '/traffic.js', '/elections.js', '/happenings.js', '/context.js', '/vaultadd.js', '/clipboard.js', '/mobile.js', '/tv.js', '/tv-app.js', '/anime.js', '/statusview.js', '/notes.js', '/board.js', '/schedule.js', '/firewall.js', '/desktop.js', '/boot.js', '/mfc.png', '/favicon.svg', '/manifest.webmanifest'];

const SHELL_PATHS = new Set(SHELL);

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', (e) => {
  const req = e.request; if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // map tiles and the rest go straight through
  if (/^\/(api|auth|admin|vault|streamwall|marketwall|\.within\.website)/.test(url.pathname)) return;
  e.respondWith(fetch(req).then((res) => {
    // Only the shell itself is kept: caching every page (each /e/<id> share link, ?e=..., ?perf=1) grew the cache
    // until the next version bump.
    if (res.ok && SHELL_PATHS.has(url.pathname) && !/no-store/i.test(res.headers.get('cache-control') || '')) caches.open(CACHE).then((c) => c.put(url.pathname, res.clone())).catch(() => {});
    return res;
  }).catch(() => caches.match(url.pathname).then((hit) => hit || (req.mode === 'navigate' ? caches.match('/') : undefined)).then((r) => r || Response.error())));
});
