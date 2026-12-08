// Access control for the /admin page and the signed-in add-ons. One way in: "Continue with GitHub", for the GitHub
// accounts listed by numeric id in ADMIN_GITHUB_IDS. There is no password and no other provider.
//
//   OAUTH_GITHUB_CLIENT_ID + OAUTH_GITHUB_CLIENT_SECRET (or _SECRET_FILE)   the GitHub app
//   ADMIN_GITHUB_IDS                                                         who may sign in (ids, not logins: a login
//                                                                            can be renamed and then taken by someone else)
//   LOGIN_REMOTE=github     sign-in also on the PUBLIC_HOSTS names; otherwise only from this PC or the local network
//
// A sign-in sets an HttpOnly cookie carrying a signed, expiring session (HMAC-SHA256 with a key derived from
// SESSION_SECRET, generated on first start). Every request checks the session's account id against ADMIN_GITHUB_IDS
// again, so taking an id off the list locks that account out at once, whatever cookie it holds.
//
// The spherein.space gateway (signed in at auth.spherein.space with GitHub + a security key) adds X-Sphere-Auth to
// each request it passes on. A header that verifies for the request's own Host, for an id in ADMIN_GITHUB_IDS, counts
// as a session for that request only: no cookie is set, and signing out of NewsMap does not end it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { config } from './config.js';
import { persistEnv } from './settings.js';
import { isRevoked, revokeSession } from './session-revocations.js';
import { allowInlineStyle } from './security.js';
import { identity } from './sphere-auth.js';

const COOKIE = 'nm_auth', OAUTH_COOKIE = 'nm_oauth';
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const secure = config.publicUrl.startsWith('https://');
// The vault's public name (VAULT_HOST) signs in through its own GitHub app when VAULT_GITHUB_CLIENT_ID is set; every
// other name, and anything asked without a request, uses NewsMap's.
const vaultApp = (req) => Boolean(req && config.vault.host && config.vault.github.id && String(req.headers?.host || '').toLowerCase() === config.vault.host);
const gh = (req) => (vaultApp(req) ? config.vault.github : config.oauth.github);

const hasSecret = () => Boolean(gh().secret || gh().secretFile);
// The file is read at each sign-in, so a rotated secret needs no restart.
function clientSecret(req) {
  const c = gh(req);
  if (c.secret || !c.secretFile) return c.secret;
  const s = fs.readFileSync(c.secretFile, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!s) throw new Error('the client secret file is empty');
  return s;
}
const allowed = (id) => typeof id === 'string' && /^\d{1,20}$/.test(id) && config.oauth.githubIds.includes(id);
export const providers = () => (gh().id && hasSecret() ? ['github'] : []);
export const authEnabled = () => providers().length > 0 && config.oauth.githubIds.length > 0 && Boolean(config.sessionSecret);
// Keyed by SESSION_SECRET alone: nothing else in .env (the old password hash included) can produce a valid session.
const secret = () => sha256(`${config.sessionSecret}|nm-session|github-only`).toString('hex');

// At startup: a SESSION_SECRET if there is none, and no password left behind in .env.
export async function prepareAuth() {
  const updates = {};
  if (!config.sessionSecret) { config.sessionSecret = crypto.randomBytes(32).toString('hex'); updates.SESSION_SECRET = config.sessionSecret; }
  for (const k of ['ADMIN_PASSWORD', 'ADMIN_PASSWORD_HASH']) if (process.env[k] !== undefined) { updates[k] = null; delete process.env[k]; }
  if (Object.keys(updates).length) await persistEnv(updates);
  if (!authEnabled()) console.warn('[auth] sign-in is off: set OAUTH_GITHUB_CLIENT_ID, its secret and ADMIN_GITHUB_IDS in .env');
}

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
// The PUBLIC_HOSTS name a request was addressed to (a Cloudflare Tunnel name, always https), or ''.
const publicHost = (req) => { const h = String(req.headers?.host || '').toLowerCase(); return config.publicHosts.includes(h) ? h : ''; };
const originOf = (req) => (publicHost(req) ? `https://${publicHost(req)}` : config.publicUrl);
const setCookie = (req, res, name, value, { maxAge, path = '/' }) => res.append('Set-Cookie', `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax${secure || publicHost(req) ? '; Secure' : ''}; Max-Age=${maxAge}`);
// u: the GitHub login (for display), g: the numeric account id (what every check uses).
function startSession(req, res, login, gid) { setCookie(req, res, COOKIE, sign({ u: login, v: 'github', g: gid, j: crypto.randomBytes(16).toString('hex'), i: Date.now(), e: Date.now() + config.sessionDays * 86400_000 }), { maxAge: config.sessionDays * 86400 }); }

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
// This PC or the local network (private addresses), with no proxy or tunnel in between. Not the same as security.js
// isLocalRequest, which is this PC only.
export function isLanRequest(req) {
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
const localAllowed = (req) => !config.loginLocalOnly || isLanRequest(req);
// LOGIN_REMOTE=github: a request addressed to a PUBLIC_HOSTS name may sign in too.
const reachable = (req) => localAllowed(req) || (config.loginRemoteGithub && Boolean(publicHost(req)));
const REMOTE_MSG = 'Sign-in is only available from the local network.';

// The gateway's word for this request (see the top of this file). i: 0, so it never counts as a fresh sign-in.
// The assertion must name the PUBLIC_HOSTS name this request came in on (news or the vault, never the other one),
// and on any other name (localhost, the LAN) it means nothing.
// Guest links: a guest's assertion carries the owner's id with amr ["guest"]. On NewsMap's names a guest is just an
// anonymous visitor (null). Only the vault's name takes them, marked guest: true, and routes/vault.js keeps them to
// reading an already unlocked library. An assertion without amr counts as a guest there.
export function sphereSession(req) {
  const host = publicHost(req);
  if (!host) return null;
  const vault = Boolean(config.vault.host) && host === config.vault.host;
  const p = identity(req.headers?.['x-sphere-auth'], null, { expectHost: host, guests: vault });
  if (!p || !allowed(String(p.sub))) return null;
  const guest = !Array.isArray(p.amr) || p.amr.includes('guest');
  return { u: guest ? 'guest' : String(p.login || p.sub).slice(0, 40), v: 'github', g: String(p.sub), i: 0, e: p.exp * 1000, sphere: true, ...(guest ? { guest: true } : {}) };
}
export function session(req) {
  if (!authEnabled() || !reachable(req)) return null;
  const token = cookies(req)[COOKIE];
  const s = token && !isRevoked(token) ? verify(token) : null;
  return s && s.v === 'github' && typeof s.u === 'string' && allowed(s.g) ? s : sphereSession(req);
}
// A guest (vault name only, see sphereSession) is never signed in as far as NewsMap is concerned.
export function isAuthed(req) { const s = session(req); return Boolean(s && !s.guest); }
export function requireAuth(req, res, next) {
  if (!authEnabled()) return res.status(503).json({ error: 'GitHub sign-in is not configured: set OAUTH_GITHUB_CLIENT_ID, its secret and ADMIN_GITHUB_IDS in .env' });
  if (!reachable(req)) return res.status(403).json({ error: REMOTE_MSG });
  if (isAuthed(req)) return next();
  return res.status(401).json({ error: 'login required' });
}
export async function logout(req, res) {
  const current = session(req);
  if (current && !current.sphere) await revokeSession(cookies(req)[COOKIE], current.e);
  setCookie(req, res, COOKIE, '', { maxAge: 0 }); res.json({ ok: true });
}
export function me(req, res) {
  const found = session(req), s = found?.guest ? null : found, here = reachable(req);
  // "signIn": whether sign-in is offered here at all (also on a PUBLIC_HOSTS name with LOGIN_REMOTE=github).
  // "local": whether this request really comes from this PC or the local network; a tunnel visitor never is.
  // "sphere": a spherein.space name, where the gateway in front also offers its own sign-in at /.sphere/login.
  res.json({ enabled: authEnabled(), local: isLanRequest(req), signIn: here, authed: Boolean(s), user: s ? { name: s.u, via: s.sphere ? 'spherein.space' : s.v } : null, password: false, providers: here && authEnabled() ? ['github'] : [], sphere: here && authEnabled() && /\.spherein\.space$/.test(publicHost(req)) });
}

// ---- GitHub OAuth2 (authorization code) ----
const AUTHORIZE = 'https://github.com/login/oauth/authorize', TOKEN = 'https://github.com/login/oauth/access_token';
const redirectUri = (req) => `${originOf(req)}/auth/github/callback`;
export const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)/.test(n) && !/[\\\x00-\x20<>"']/.test(n) ? n : '/');
const PAGE_CSS = 'body{margin:0;min-height:100vh;display:grid;place-items:center;background:#1b1a18;color:#ece8e1;font:15px/1.5 system-ui,sans-serif}div{max-width:420px;padding:28px;border:1px solid #3a3834;border-radius:12px;background:#22211e}h1{font-size:17px;margin:0 0 8px}p{margin:0 0 14px;color:#b8b2a8}a{color:#d97757}code{background:#2a2926;padding:1px 5px;border-radius:4px}';
// Every title and body passed here is a fixed string of this file: nothing from the request is ever shown.
const page = (res, status, title, body, next) => { allowInlineStyle(res, PAGE_CSS); return res.status(status).type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${PAGE_CSS}</style><div><h1>${title}</h1><p>${body}</p><a href="${next}">Back</a></div>`); };
// The error codes GitHub sends back to the callback, each with our own wording. Anything else in ?error= (a link
// someone crafted) gets the generic line; its text is never echoed.
const GITHUB_ERRORS = {
  access_denied: 'The sign-in was cancelled on GitHub.',
  redirect_uri_mismatch: 'GitHub refused the return address. The GitHub app needs this site\'s callback URL.',
  application_suspended: 'The GitHub app used for sign-in is suspended.',
};
// Only /auth/github exists; any other provider name is not found.
const known = (req, res) => { if (req.params.provider === 'github' && authEnabled()) return true; res.status(404).json({ error: 'not found' }); return false; };

export function oauthStart(req, res) {
  if (!known(req, res)) return;
  if (!reachable(req)) return page(res, 403, 'Not available', REMOTE_MSG, '/');
  const state = crypto.randomBytes(16).toString('hex');
  setCookie(req, res, OAUTH_COOKIE, sign({ s: state, n: safeNext(req.query.next), p: 'github-state', e: Date.now() + 10 * 60_000 }), { maxAge: 600, path: '/auth' });
  const q = new URLSearchParams({ client_id: gh(req).id, redirect_uri: redirectUri(req), response_type: 'code', scope: 'read:user', state, allow_signup: 'false' });
  res.redirect(`${AUTHORIZE}?${q}`);
}
export async function oauthCallback(req, res) {
  if (!known(req, res)) return;
  if (!reachable(req)) return page(res, 403, 'Not available', REMOTE_MSG, '/');
  const st = verify(cookies(req)[OAUTH_COOKIE]);
  setCookie(req, res, OAUTH_COOKIE, '', { maxAge: 0, path: '/auth' });
  const next = safeNext(st?.n);
  if (req.query.error) return page(res, 400, 'Sign-in cancelled', Object.hasOwn(GITHUB_ERRORS, String(req.query.error)) ? GITHUB_ERRORS[String(req.query.error)] : 'GitHub did not complete the sign-in. Start again.', next);
  if (!st || st.p !== 'github-state' || !req.query.state || !safeEq(st.s, String(req.query.state)) || !req.query.code) return page(res, 400, 'Sign-in expired', 'The login attempt did not match this browser session. Start again.', next);
  try {
    const form = new URLSearchParams({ code: String(req.query.code), client_id: gh(req).id, client_secret: clientSecret(req), redirect_uri: redirectUri(req), grant_type: 'authorization_code' });
    const tr = await fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': config.userAgent }, body: form, signal: AbortSignal.timeout(15_000) });
    const tok = await tr.json();
    if (!tr.ok || tok.error || !tok.access_token) throw new Error(tok.error_description || tok.error || `token HTTP ${tr.status}`);
    const ur = await fetch('https://api.github.com/user', { headers: { Authorization: `Bearer ${tok.access_token}`, 'User-Agent': config.userAgent, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15_000) });
    const u = await ur.json();
    if (!ur.ok || !Number.isSafeInteger(u?.id) || !u.login) throw new Error('GitHub user lookup failed');
    const id = String(u.id), login = String(u.login).slice(0, 40);
    if (!allowed(id)) {
      console.log(`[auth] GitHub sign-in refused for ${login} (${id})`);
      return page(res, 403, 'Account not allowed', 'That GitHub account is not allowed here.', next);
    }
    startSession(req, res, login, id);
    console.log(`[auth] GitHub sign-in: ${login} (${id})`);
    res.redirect(next);
  } catch (e) {
    console.log(`[auth] GitHub callback failed: ${e.message}`);
    page(res, 502, 'Sign-in failed', 'GitHub did not complete the login. Start again in a moment.', next);
  }
}
