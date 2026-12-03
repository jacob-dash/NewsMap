// Doujin/Media Vault under /vault: a private library, so every path (pages, pictures, video, API) needs a session.
import { config } from '../config.js';
import { isAuthed, requireAuth, session } from '../auth.js';
import { rateLimit } from '../security.js';
import { proxyVault, proxyVaultAt, openForGithub, isVaultOwner, browserFinds, addBrowserFinds } from '../vault.js';

export function vaultRoutes(app) {
  if (!config.vault.dir) return;
  const writes = rateLimit('vault-write', 120);
  // The plus button on the anime page: tabs open in this PC's browsers that the vault does not hold yet.
  const finds = (work) => (req, res) => { res.set('Cache-Control', 'no-store'); work().then((r) => res.json(r)).catch((e) => res.status(502).json({ error: String(e?.message || e).slice(0, 160) })); };
  app.get('/api/vault/browsers', requireAuth, rateLimit('vault-scan', 20), finds(async () => { const r = await browserFinds(); return { browsers: r.browsers, found: r.found, fresh: { galleries: r.fresh.galleries.length, videos: r.fresh.videos.length }, locked: r.locked, open: config.vault.url }; }));
  app.post('/api/vault/browsers', requireAuth, rateLimit('vault-scan-add', 6), finds(addBrowserFinds));
  app.use('/vault', (req, res, next) => {
    // With a public name the vault has one entrance: /vault here just points there.
    if (config.vault.host) return res.redirect(302, `https://${config.vault.host}${req.url.startsWith('/') && !req.url.startsWith('//') ? req.url : '/'}`);
    res.set('X-Robots-Tag', 'noindex, nofollow');
    if (!isAuthed(req)) {
      res.set('Cache-Control', 'no-store');
      // Opening a page sends the visitor to the sign-in form and back; anything else just gets refused.
      if (req.method === 'GET' && req.accepts(['json', 'html']) === 'html') return res.redirect(`/admin?next=${encodeURIComponent(req.originalUrl)}`);
      return res.status(401).json({ error: 'login required' });
    }
    const go = () => (req.method !== 'GET' && req.method !== 'HEAD' ? writes(req, res, next) : next());
    // The owner's GitHub session opens it here too; any other session gets the passphrase screen.
    const s = session(req);
    if (!isVaultOwner(s) || !isAction(req)) return go();
    openForGithub(s).then(go, go);
  }, proxyVault);
}

// Whether a request is something the owner did. The vault's page polls a few endpoints by itself (queue, stats,
// status, lock state); those must not unlock it, or an open tab would undo the idle lock with nobody there. The
// lock screen marks a real click or key press with ?wake=1.
const BACKGROUND = /^\/api\/(status|stats|queue|vault\/state)\/?$/;
const isAction = (req) => !(req.method === 'GET' && BACKGROUND.test(req.path)) || req.query?.wake === '1';

// Sends a browser to GitHub sign-in and back; an API call gets a 401 that the vault's page turns into the same.
function signIn(req, res) {
  res.set('Cache-Control', 'no-store');
  if (req.method === 'GET' && req.accepts(['json', 'html']) === 'html') return res.redirect(`/auth/github?next=${encodeURIComponent(req.originalUrl)}`);
  return res.status(401).json({ error: 'Sign in with GitHub', login: '/auth/github?next=%2F' });
}

function refused(req, res) {
  res.set('Cache-Control', 'no-store');
  if (req.accepts(['json', 'html']) === 'html') return res.status(403).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not allowed</title><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#0d0d0d;color:#d9d9d9;font:15px system-ui,sans-serif"><p>That account is not allowed here.</p>');
  return res.status(403).json({ error: 'That account is not allowed here' });
}

// The vault's own public name (VAULT_HOST): the vault is the whole site and nothing of NewsMap is reachable there
// but GitHub sign-in. Only the owner's GitHub account (VAULT_GITHUB_IDS, by numeric id) gets in; a password or
// Google session, or any other GitHub account, does not, even from this PC. Every request from the owner unlocks a
// locked vault and counts as use, so opening a doujin, turning a page or playing a video keeps it open. Installed
// before NewsMap's static files and routes, which would otherwise answer /, /app.js and /api/... on this name.
export function vaultHostGate(app) {
  if (!config.vault.dir || !config.vault.host) return;
  if (!config.loginRemoteGithub) console.warn('[vault] VAULT_HOST is set but LOGIN_REMOTE=github is not: nobody can sign in there');
  const writes = rateLimit('vault-write', 120);
  app.use((req, res, next) => {
    if (String(req.headers.host || '').toLowerCase() !== config.vault.host) return next();
    res.set('X-Robots-Tag', 'noindex, nofollow');
    if (req.method === 'GET' && /^\/auth\/github(\/callback)?$/.test(req.path)) return next();
    const s = session(req);
    // Signed in with GitHub before sessions carried the account id: once more, then it is known.
    if (s?.v !== 'github' || !s.g) return signIn(req, res);
    if (!isVaultOwner(s)) { console.log(`[vault] refused GitHub account ${s.u} (${s.g}) on ${config.vault.host}`); return refused(req, res); }
    const proxy = () => (req.method !== 'GET' && req.method !== 'HEAD' ? writes(req, res, () => proxyVaultAt(req, res, '')) : proxyVaultAt(req, res, ''));
    if (!isAction(req)) return proxy();
    openForGithub(s).then(proxy, proxy);
  });
}
