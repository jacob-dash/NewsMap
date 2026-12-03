// Access control for the /admin page and the signed-in add-ons.
//
// Three ways in, all configured in .env (and, unless LOGIN_LOCAL_ONLY=false, only from this PC or the local network):
//   - ADMIN_PASSWORD        a shared password (quick start)
//   - ADMIN_PASSWORD_HASH   the same, stored as an scrypt hash made with `node scripts/hash-password.mjs`
//   - OAUTH_GOOGLE_* / OAUTH_GITHUB_* + ADMIN_USERS   "Continue with Google / GitHub", allowlisted by e-mail or login
//
// A successful login sets an HttpOnly cookie carrying a signed, expiring session (HMAC-SHA256 over who, how and
// until when). The signing secret is SESSION_SECRET or, failing that, derived from the configured credentials, so
// changing the password or the OAuth secrets signs everyone out. Password attempts are rate-limited per address.
import crypto from 'node:crypto';
import net from 'node:net';
import { promisify } from 'node:util';
import { config } from './config.js';
import { persistEnv } from './settings.js';
import { allowAttempt, clientKey, verifyCaptcha } from './security.js';
import { isRevoked, revokeSession } from './session-revocations.js';

const scrypt = promisify(crypto.scrypt);
let passwordBusy = false;

const COOKIE = 'nm_auth', OAUTH_COOKIE = 'nm_oauth';
const MAX_ATTEMPTS = 10, WINDOW_MS = 10 * 60_000;
const attempts = new Map(); // ip -> { n, t }
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const secure = config.publicUrl.startsWith('https://');

const passwordEnabled = () => Boolean(config.adminPassword || config.adminPasswordHash);
export const providers = () => ['google', 'github'].filter((p) => config.oauth[p].id && config.oauth[p].secret);
export const authEnabled = () => passwordEnabled() || providers().length > 0;
const secret = () => sha256(`${config.sessionSecret}|nm-session|${config.adminPasswordHash}|${config.oauth.google.secret}|${config.oauth.github.secret}`).toString('hex');

function safeEq(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function sign(payloadObj) { const p = b64u(JSON.stringify(payloadObj)); return `${p}.${crypto.createHmac('sha256', secret()).update(p).digest('base64url')}`; }
function verify(token) {
  const i = String(token || '').lastIndexOf('.'); if (i < 0) return null;
  const p = token.slice(0, i), sig = token.slice(i + 1);
  if (!safeEq(sig, crypto.createHmac('sha256', secret()).update(p).digest('base64url'))) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')); return o && o.e > Date.now() ? o : null; } catch { return null; }
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* malformed cookies are unauthenticated */ } } }
  return out;
}
const setCookie = (res, name, value, { maxAge, path = '/' }) => res.append('Set-Cookie', `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${maxAge}`);
function startSession(res, user, via) { setCookie(res, COOKIE, sign({ u: user, v: via, j: crypto.randomBytes(16).toString('hex'), i: Date.now(), e: Date.now() + config.sessionDays * 86400_000 }), { maxAge: config.sessionDays * 86400 }); }

// ---- Local network only ----
// With LOGIN_LOCAL_ONLY (the default) a session is honoured, and a login accepted, only for a request from this PC or
// the local network. A Cloudflare tunnel connects from loopback, so the socket address alone would make every visitor
// look local: any Cloudflare header, or a forwarding header naming a public address, marks the request as remote.
// Cloudflare always sets its headers and visitors cannot remove them; a local client faking them only locks itself out.
// The socket address is used rather than req.ip so TRUST_PROXY cannot widen this.
const REMOTE_HEADERS = ['cf-connecting-ip', 'cf-connecting-ipv6', 'cf-ray', 'cf-visitor', 'cf-ipcountry', 'cdn-loop', 'true-client-ip'];
export function isPrivateAddress(addr) {
  let a = String(addr || '').trim().toLowerCase();
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(a); if (bracket) a = bracket[1];
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(a)) a = a.replace(/:\d+$/, '');
  a = a.replace(/%.*$/, '');
  if (a.startsWith('::ffff:') && net.isIPv4(a.slice(7))) a = a.slice(7);
  if (net.isIPv4(a)) {
    const [x, y] = a.split('.').map(Number);
    return x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
  }
  if (net.isIPv6(a)) return a === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(a) || /^fe[89ab][0-9a-f]?:/.test(a);
  return false;
}
export function isLocalRequest(req) {
  const h = req.headers || {};
  if (REMOTE_HEADERS.some((k) => h[k] !== undefined)) return false;
  if (!isPrivateAddress(req.socket?.remoteAddress)) return false;
  const hops = [];
  for (const k of ['x-forwarded-for', 'x-real-ip']) if (h[k] !== undefined) hops.push(...String(h[k]).split(','));
  if (h.forwarded !== undefined) {
    const fwd = [...String(h.forwarded).matchAll(/for="?([^;,"]*)/gi)].map((m) => m[1]);
    if (!fwd.length) return false;
    hops.push(...fwd);
  }
  return hops.every((x) => isPrivateAddress(x));
}
const localAllowed = (req) => !config.loginLocalOnly || isLocalRequest(req);
const REMOTE_MSG = 'Sign-in is only available from the local network.';

// ---- Password ----
// Hash format: scrypt$<salt hex>$<hash hex> (N=16384, r=8, p=1, 32 bytes). See scripts/hash-password.mjs.
export function hashPassword(pw, salt = crypto.randomBytes(16)) { return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex')}`; }
async function checkPassword(pw) {
  if (typeof pw !== 'string' || !pw || Buffer.byteLength(pw) > 1024) return false;
  if (config.adminPasswordHash) {
    const [kind, saltHex, hashHex] = config.adminPasswordHash.split('$');
    if (kind !== 'scrypt' || !/^[a-f0-9]{32}$/i.test(saltHex || '') || !/^[a-f0-9]{64}$/i.test(hashHex || '')) return false;
    return safeEq((await scrypt(pw, Buffer.from(saltHex, 'hex'), 32, { N: 16384, r: 8, p: 1 })).toString('hex'), hashHex);
  }
  return safeEq(pw, config.adminPassword);
}

// Migrate without printing the password or creating a plaintext backup.
export async function migratePassword() {
  if (!config.adminPassword) return;
  const hash = config.adminPasswordHash || hashPassword(config.adminPassword);
  await persistEnv({ ADMIN_PASSWORD: null, ADMIN_PASSWORD_HASH: hash });
  config.adminPasswordHash = hash; config.adminPassword = '';
  delete process.env.ADMIN_PASSWORD;
}

export function session(req) { if (!authEnabled() || !localAllowed(req)) return null; const token = cookies(req)[COOKIE]; if (!token || isRevoked(token)) return null; const s = verify(token); return s && typeof s.u === 'string' && ['password', 'google', 'github'].includes(s.v) ? s : null; }
export function isAuthed(req) { return Boolean(session(req)); }
export function requireAuth(req, res, next) {
  if (!authEnabled()) return res.status(503).json({ error: 'no login configured: set ADMIN_PASSWORD_HASH or an OAuth client in .env' });
  if (!localAllowed(req)) return res.status(403).json({ error: REMOTE_MSG });
  if (isAuthed(req)) return next();
  return res.status(401).json({ error: 'login required' });
}
export async function login(req, res) {
  if (!localAllowed(req)) return res.status(403).json({ error: REMOTE_MSG });
  if (!passwordEnabled()) return res.status(503).json({ error: providers().length ? 'password login is off; use the sign-in buttons' : 'ADMIN_PASSWORD_HASH is not set in .env' });
  const ip = clientKey(req.ip || 'local');
  const a = attempts.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > WINDOW_MS) { a.n = 0; a.t = Date.now(); }
  if (a.n >= MAX_ATTEMPTS) return res.status(429).json({ error: 'too many attempts, try again in 10 minutes' });
  // Bound aggregate work as well as work per address. CAPTCHA is mandatory for password sign-in.
  if (!allowAttempt('password-global', 60, 60_000)) return res.status(429).json({ error: 'Sign-in busy. Try again later.' });
  a.n++; attempts.set(ip, a);
  // Full table: drop expired entries, then the oldest, rather than refusing everyone (password-global still caps the work).
  if (attempts.size > 5000) for (const [key, value] of attempts) if (Date.now() - value.t > WINDOW_MS) attempts.delete(key);
  for (const key of attempts.keys()) { if (attempts.size <= 5000) break; if (key !== ip) attempts.delete(key); }
  if (!verifyCaptcha(req)) return res.status(400).json({ error: 'The piece was not in the gap, or the puzzle expired. Try the new one.' });
  const expectedHash = config.adminPasswordHash;
  if (!await checkPassword(req.body?.password) || expectedHash !== config.adminPasswordHash) return res.status(401).json({ error: 'Sign-in failed' });
  attempts.delete(ip);
  startSession(res, 'admin', 'password');
  return res.json({ ok: true });
}
export async function changePassword(req, res) {
  if (passwordBusy || !allowAttempt(`password-change:${clientKey(req.ip)}`, 5, WINDOW_MS)) return res.status(429).json({ error: 'Try again later' });
  passwordBusy = true;
  try {
    const who = session(req);
    if (!who) return res.status(401).json({ error: 'Sign in again' });
    // Current password is required even for an OAuth session when a password exists.
    if (passwordEnabled() && !await checkPassword(req.body?.currentPassword)) return res.status(403).json({ error: 'Current password is incorrect' });
    const pw = req.body?.newPassword;
    if (typeof pw !== 'string' || pw.length < 14 || Buffer.byteLength(pw) > 1024) return res.status(400).json({ error: 'Use a password of at least 14 characters (maximum 1024 bytes).' });
    const salt = crypto.randomBytes(16);
    const hash = `scrypt$${salt.toString('hex')}$${(await scrypt(pw, salt, 32)).toString('hex')}`;
    await persistEnv({ ADMIN_PASSWORD: null, ADMIN_PASSWORD_HASH: hash });
    config.adminPasswordHash = hash; config.adminPassword = ''; delete process.env.ADMIN_PASSWORD;
    // The hash is part of the session signing key, invalidating every previous session.
    startSession(res, who.u, who.v);
    res.json({ ok: true });
  } finally { passwordBusy = false; }
}
export async function logout(req, res) {
  const current = session(req);
  if (current) await revokeSession(cookies(req)[COOKIE], current.e);
  setCookie(res, COOKIE, '', { maxAge: 0 }); res.json({ ok: true });
}
export function me(req, res) {
  const s = session(req);
  const local = localAllowed(req);
  res.json({ enabled: authEnabled(), local, authed: Boolean(s), user: s ? { name: s.u, via: s.v } : null, password: local && passwordEnabled(), providers: local ? providers() : [] });
}

// ---- OAuth2 (authorization code, PKCE for Google) ----
const PROVIDERS = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', scope: 'openid email', pkce: true,
    async identity(tok, cfg) {
      // The id_token came straight from Google's token endpoint over TLS in exchange for our client secret, so its
      // payload can be trusted without a second signature check; we still verify audience, issuer and e-mail status.
      const parts = String(tok.id_token || '').split('.'); if (parts.length !== 3) throw new Error('no id_token');
      const c = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (c.aud !== cfg.id || !['https://accounts.google.com', 'accounts.google.com'].includes(c.iss) || !c.email || c.email_verified !== true || !Number.isFinite(c.exp) || c.exp * 1000 <= Date.now()) throw new Error('id_token rejected');
      return { name: c.email.toLowerCase(), ids: [c.email.toLowerCase()] };
    },
  },
  github: {
    authorize: 'https://github.com/login/oauth/authorize', token: 'https://github.com/login/oauth/access_token', scope: 'read:user user:email', pkce: false,
    async identity(tok) {
      const h = { Authorization: `Bearer ${tok.access_token}`, 'User-Agent': config.userAgent, Accept: 'application/vnd.github+json' };
      const u = await (await fetch('https://api.github.com/user', { headers: h, signal: AbortSignal.timeout(15_000) })).json();
      if (!u?.login) throw new Error('GitHub user lookup failed');
      const ids = [String(u.login).toLowerCase()];
      try { const em = await (await fetch('https://api.github.com/user/emails', { headers: h, signal: AbortSignal.timeout(15_000) })).json(); for (const e of Array.isArray(em) ? em : []) if (e.verified && e.email) ids.push(String(e.email).toLowerCase()); } catch { /* login alone is fine */ }
      return { name: String(u.login), ids };
    },
  },
};
const redirectUri = (p) => `${config.publicUrl}/auth/${p}/callback`;
export const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)/.test(n) && !/[\\\x00-\x20<>"']/.test(n) ? n : '/');
const page = (res, status, title, body, next) => res.status(status).type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#1b1a18;color:#ece8e1;font:15px/1.5 system-ui,sans-serif}div{max-width:420px;padding:28px;border:1px solid #3a3834;border-radius:12px;background:#22211e}h1{font-size:17px;margin:0 0 8px}p{margin:0 0 14px;color:#b8b2a8}a{color:#d97757}code{background:#2a2926;padding:1px 5px;border-radius:4px}</style><div><h1>${title}</h1><p>${body}</p><a href="${next}">Back</a></div>`);

export function oauthStart(req, res) {
  const p = req.params.provider, cfg = config.oauth[p], def = PROVIDERS[p];
  if (!def || !cfg?.id || !cfg?.secret) return res.status(404).json({ error: `${p} login is not configured` });
  if (!localAllowed(req)) return page(res, 403, 'Not available', REMOTE_MSG, '/');
  const state = crypto.randomBytes(16).toString('hex'), verifier = b64u(crypto.randomBytes(32));
  setCookie(res, OAUTH_COOKIE, sign({ s: state, v: verifier, n: safeNext(req.query.next), p, e: Date.now() + 10 * 60_000 }), { maxAge: 600, path: '/auth' });
  const q = new URLSearchParams({ client_id: cfg.id, redirect_uri: redirectUri(p), response_type: 'code', scope: def.scope, state });
  if (def.pkce) { q.set('code_challenge', b64u(sha256(verifier))); q.set('code_challenge_method', 'S256'); q.set('prompt', 'select_account'); }
  res.redirect(`${def.authorize}?${q}`);
}
export async function oauthCallback(req, res) {
  const p = req.params.provider, cfg = config.oauth[p], def = PROVIDERS[p];
  if (!def || !cfg?.id || !cfg?.secret) return res.status(404).json({ error: `${p} login is not configured` });
  if (!localAllowed(req)) return page(res, 403, 'Not available', REMOTE_MSG, '/');
  const st = verify(cookies(req)[OAUTH_COOKIE]);
  setCookie(res, OAUTH_COOKIE, '', { maxAge: 0, path: '/auth' });
  const next = safeNext(st?.n);
  if (req.query.error) return page(res, 400, 'Sign-in cancelled', `${def ? p : ''} said: <code>${String(req.query.error).replace(/[<>&]/g, '')}</code>.`, next);
  if (!st || st.p !== p || !req.query.state || !safeEq(st.s, String(req.query.state)) || !req.query.code) return page(res, 400, 'Sign-in expired', 'The login attempt did not match this browser session. Start again.', next);
  try {
    const form = new URLSearchParams({ code: String(req.query.code), client_id: cfg.id, client_secret: cfg.secret, redirect_uri: redirectUri(p), grant_type: 'authorization_code' });
    if (def.pkce) form.set('code_verifier', st.v);
    const tr = await fetch(def.token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': config.userAgent }, body: form, signal: AbortSignal.timeout(15_000) });
    const tok = await tr.json();
    if (!tr.ok || tok.error) throw new Error(tok.error_description || tok.error || `token HTTP ${tr.status}`);
    const who = await def.identity(tok, cfg);
    if (!who.ids.some((id) => config.oauth.users.includes(id))) {
      console.log(`[auth] ${p} sign-in refused for ${who.name} (not in ADMIN_USERS)`);
      return page(res, 403, 'Account not allowed', `<b>${who.name.replace(/[<>&]/g, '')}</b> is not in <code>ADMIN_USERS</code>. Add it to <code>.env</code> and restart.`, next);
    }
    startSession(res, who.name, p);
    console.log(`[auth] ${p} sign-in: ${who.name}`);
    res.redirect(next);
  } catch (e) {
    console.log(`[auth] ${p} callback failed: ${e.message}`);
    page(res, 502, 'Sign-in failed', `${p} did not complete the login: <code>${String(e.message).replace(/[<>&]/g, '')}</code>.`, next);
  }
}
