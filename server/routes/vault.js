// Doujin/Media Vault under /vault: a private library, so every path (pages, pictures, video, API) needs a session.
import { config } from '../config.js';
import { isAuthed, requireAuth } from '../auth.js';
import { rateLimit } from '../security.js';
import { proxyVault, browserFinds, addBrowserFinds } from '../vault.js';

export function vaultRoutes(app) {
  if (!config.vault.dir) return;
  const writes = rateLimit('vault-write', 120);
  // The plus button on the anime page: tabs open in this PC's browsers that the vault does not hold yet.
  const finds = (work) => (req, res) => { res.set('Cache-Control', 'no-store'); work().then((r) => res.json(r)).catch((e) => res.status(502).json({ error: String(e?.message || e).slice(0, 160) })); };
  app.get('/api/vault/browsers', requireAuth, rateLimit('vault-scan', 20), finds(async () => { const r = await browserFinds(); return { browsers: r.browsers, found: r.found, fresh: { galleries: r.fresh.galleries.length, videos: r.fresh.videos.length }, locked: r.locked, open: config.vault.url }; }));
  app.post('/api/vault/browsers', requireAuth, rateLimit('vault-scan-add', 6), finds(addBrowserFinds));
  app.use('/vault', (req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    if (!isAuthed(req)) {
      res.set('Cache-Control', 'no-store');
      // Opening a page sends the visitor to the sign-in form and back; anything else just gets refused.
      if (req.method === 'GET' && req.accepts(['json', 'html']) === 'html') return res.redirect(`/admin?next=${encodeURIComponent(req.originalUrl)}`);
      return res.status(401).json({ error: 'login required' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return writes(req, res, next);
    next();
  }, proxyVault);
}
