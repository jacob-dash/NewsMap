/* Service worker: makes the app installable and lets the shell open offline. Network first, so a deploy is picked up
   on the next load; the cache is only a fallback. API, auth and streams are never cached. */
const CACHE = 'news-shell-v39';
const SHELL = ['/map/world-dark.jpg', '/', '/style.css', '/app.js', '/traffic.js', '/elections.js', '/happenings.js', '/context.js', '/vaultadd.js', '/clipboard.js', '/anime.js', '/notes.js', '/schedule.js', '/firewall.js', '/desktop.js', '/boot.js', '/mfc.png', '/favicon.svg', '/manifest.webmanifest'];

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', (e) => {
  const req = e.request; if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const own = url.origin === self.location.origin;
  if (own && /^\/(api|auth|admin|vault|streamwall|marketwall|\.within\.website)/.test(url.pathname)) return;
  if (!own && !/cdnjs\.cloudflare\.com/.test(url.host)) return; // map tiles and the rest go straight through
  e.respondWith(fetch(req).then((res) => {
    if ((res.ok || res.type === 'opaque') && !/no-store/i.test(res.headers.get('cache-control') || '')) caches.open(CACHE).then((c) => c.put(req, res.clone())).catch(() => {});
    return res;
  }).catch(() => caches.match(req).then((hit) => hit || (req.mode === 'navigate' ? caches.match('/') : undefined))));
});
