// Doujin/Media Vault under /vault: a private library, so every path (pages, pictures, video, API) needs a session.
import { config } from '../config.js';
import { isAuthed, requireAuth, session } from '../auth.js';
import { rateLimit } from '../security.js';
import { proxyVault, proxyVaultAt, wakeForGithub, isVaultOwner, vaultLockState, browserFinds, addBrowserFinds, UPLOAD } from '../vault.js';

// Unlocking. Nothing a plain GET does opens a locked vault: only the lock screen's own POST to /api/vault/wake, from
// the vault's own page (same Origin, Sec-Fetch-Site same-origin), asks for the GitHub unlock. A link, a redirect, an
// <img> or a form on another site (a sibling *.spherein.space page included) can neither unlock it nor change
// anything in it. Reading and watching still count as use in the engine, which keeps the idle lock away.
const WAKE = '/api/vault/wake';
const isRead = (req) => req.method === 'GET' || req.method === 'HEAD';
// A write (or the wake) the vault's own page made: the browser says so with Origin and Sec-Fetch-Site. `origin`: the
// exact origin expected; without it, the request's own Host (behind sameOrigin, which already pins that to ours).
export function ownWrite(req, origin) {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  const o = String(req.headers.origin || '');
  if (!o) return false;
  if (origin) return o === origin;
  try { return new URL(o).host === String(req.headers.host || '').toLowerCase(); } catch { return false; }
}
// The page shell opened by the owner straight from the address bar, a bookmark or the vault itself may start the lock
// screen's wake on its own; one reached from another site waits for a click or key press in the vault.
const autoWake = (req) => [undefined, 'none', 'same-origin'].includes(req.headers['sec-fetch-site']);
const refuse = (res, status, error) => res.status(status).set('Cache-Control', 'no-store').json({ error });
const wake = (req, res, s) => {
  res.set('Cache-Control', 'no-store');
  wakeForGithub(s).then((st) => res.json(st), () => refuse(res, 502, 'The vault is not running'));
};

// Guest links (vault name only): the library may be read while the owner has it open, nothing else. No unlock, no
// writes of any kind (adding, favourites, deleting, settings, passphrase, lock), no queue, stats or lock state.
const GUEST_READ = /^\/api\/(?:(?:galleries|videos|images)(?:\/\d{1,12})?|images\/tags|tags|suggest)\/?$/;
// Express leaves req.path percent-encoded and the engine decodes it, so /%61pi/queue would pass a test of the raw path
// and reach /api/queue. A guest path is decoded first, and any that still holds a '%' (encoded, or double-encoded) is
// refused: the library's own paths never need one (file names are plain, see the engine's SAFE_NAME).
export const guestMay = (req) => {
  if (!isRead(req) || String(req.path).includes('%')) return false;
  let p;
  try { p = decodeURIComponent(req.path); } catch { return false; }
  return !p.startsWith('/api/') || GUEST_READ.test(p);
};
async function guest(req, res, proxy) {
  if (!guestMay(req)) return refuse(res, 403, 'Guests can only browse the library');
  // The page shell and its files are not library content. Everything else only while the vault is already open (the
  // engine refuses it when locked as well; this is the second lock).
  if (req.path.startsWith('/api/') || req.path.startsWith('/media/')) {
    let st = null;
    try { st = await vaultLockState(); } catch { /* not running: the proxy says so */ }
    if (st?.mode === 'locked') return refuse(res, 403, 'The vault is locked. Only its owner can open it.');
  }
  proxy();
}

// The Images page uploads one picture per request, so a dump of a few hundred needs a far higher budget than other writes.
const writeLimit = () => {
  const writes = rateLimit('vault-write', 120), uploads = rateLimit('vault-upload', 2000);
  return (req, res, next) => (req.method === 'POST' && UPLOAD.test(req.path) ? uploads : writes)(req, res, next);
};

export function vaultRoutes(app) {
  if (!config.vault.enabled) return;
  const writes = writeLimit();
  // The plus button on the anime page: tabs open in this PC's browsers that the vault does not hold yet.
  const finds = (work) => (req, res) => { res.set('Cache-Control', 'no-store'); work().then((r) => res.json(r)).catch((e) => res.status(502).json({ error: String(e?.message || e).slice(0, 160) })); };
  // Reads this PC's browser profiles: the desktop agent only (full role).
  if (config.desktopAgent) app.get('/api/vault/browsers', requireAuth, rateLimit('vault-scan', 20), finds(async () => { const r = await browserFinds(); return { browsers: r.browsers, found: r.found, fresh: { galleries: r.fresh.galleries.length, videos: r.fresh.videos.length }, locked: r.locked, open: config.vault.url }; }));
  if (config.desktopAgent) app.post('/api/vault/browsers', requireAuth, rateLimit('vault-scan-add', 6), finds(addBrowserFinds));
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
    if (isRead(req)) return next();
    if (!ownWrite(req)) return refuse(res, 403, 'Cross-site request refused');
    const s = session(req);
    // The owner's GitHub session opens it here too; any other session gets the passphrase screen.
    if (req.method === 'POST' && req.path === WAKE) return writes(req, res, () => wake(req, res, s));
    writes(req, res, next);
  }, (req, res) => proxyVault(req, res, { autoWake: isVaultOwner(session(req)) && autoWake(req), guest: !!session(req)?.guest }));
}

// Sends a browser to the spherein.space gateway's sign-in; an API call gets a 401 (the vault's page then opens /admin
// on this name, which lands here again and redirects).
function signIn(req, res) {
  res.set('Cache-Control', 'no-store');
  if (req.method === 'GET' && req.accepts(['json', 'html']) === 'html') return res.redirect('/.sphere/login');
  return res.status(401).json({ error: 'Sign in at spherein.space', login: '/.sphere/login' });
}

function refused(req, res) {
  res.set('Cache-Control', 'no-store');
  if (req.accepts(['json', 'html']) === 'html') return res.status(403).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not allowed</title><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#0d0d0d;color:#d9d9d9;font:15px system-ui,sans-serif"><p>That account is not allowed here.</p>');
  return res.status(403).json({ error: 'That account is not allowed here' });
}

// The vault's own public name (VAULT_HOST): the vault is the whole site and nothing of NewsMap is reachable there.
// Only the owner's GitHub account (VAULT_GITHUB_IDS, by numeric id, from the
// gateway's assertion) gets in; any other account does not, and neither does a request from this PC (it is not
// addressed to a loopback name, and this PC's owner has no GitHub id). A guest link (the gateway's guest
// assertion) may read the library while it is open, nothing more (see guest above). Installed before NewsMap's static
// files and routes, which would otherwise answer /, /app.js and /api/... on this name.
export function vaultHostGate(app) {
  if (!config.vault.enabled || !config.vault.host) return;
  const writes = writeLimit();
  const origin = `https://${config.vault.host}`;
  app.use((req, res, next) => {
    if (String(req.headers.host || '').toLowerCase() !== config.vault.host) return next();
    res.set('X-Robots-Tag', 'noindex, nofollow');
    const s = session(req);
    // Not the gateway's assertion for an allowlisted account: off to the gateway's sign-in.
    if (s?.v !== 'github' || !s.g) return signIn(req, res);
    if (s.guest) return guest(req, res, () => proxyVaultAt(req, res, ''));
    if (!isVaultOwner(s)) { console.log(`[vault] refused GitHub account ${s.u} (${s.g}) on ${config.vault.host}`); return refused(req, res); }
    if (isRead(req)) return proxyVaultAt(req, res, '', { autoWake: autoWake(req) });
    if (!ownWrite(req, origin)) return refuse(res, 403, 'Cross-site request refused');
    if (req.method === 'POST' && req.path === WAKE) return writes(req, res, () => wake(req, res, s));
    writes(req, res, () => proxyVaultAt(req, res, ''));
  });
}
