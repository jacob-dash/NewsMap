// Doujin/Media Vault under /vault: a private library, so every path (pages, pictures, video, API) needs a session.
import { config } from '../config.js';
import { isAuthed } from '../auth.js';
import { rateLimit } from '../security.js';
import { proxyVault } from '../vault.js';

export function vaultRoutes(app) {
  if (!config.vault.dir) return;
  const writes = rateLimit('vault-write', 120);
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
