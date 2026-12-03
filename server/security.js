import crypto from 'node:crypto';
import net from 'node:net';
import { config } from './config.js';
import { ipv6Groups } from './ingest/network.js';

// Per-client buckets live in a bounded table. When it is full the oldest bucket is dropped rather than refusing
// newcomers, so a flood from many addresses cannot lock everyone out. Keys without a client part (the "-global"
// budgets) have their own small table that is never evicted, so they stay a hard cap however many clients there are.
const MAX_BUCKETS = 10_000;
const buckets = new Map(), globals = new Map();
export function allowAttempt(key, limit, windowMs) {
  const now = Date.now(), table = key.includes(':') ? buckets : globals;
  let b = table.get(key);
  if (!b || b.until <= now) {
    table.delete(key); // re-inserted below, so insertion order stays oldest-first
    if (table === buckets && buckets.size >= MAX_BUCKETS) {
      for (const [k, v] of buckets) if (v.until <= now) buckets.delete(k);
      for (const k of buckets.keys()) { if (buckets.size < MAX_BUCKETS) break; buckets.delete(k); }
    }
    b = { n: 0, until: now + windowMs }; table.set(key, b);
  }
  return ++b.n <= limit;
}
// One key per client: an IPv4 address, or an IPv6 /64 (a single home or VPS line usually gets a whole /64, so
// counting each address separately would let one client rotate through millions of keys).
export function clientKey(ip) {
  const s = String(ip || '').replace(/^::ffff:(?=\d+\.)/i, '');
  if (!net.isIPv6(s)) return s || 'unknown';
  const g = ipv6Groups(s);
  return g ? `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64` : s;
}
export function rateLimit(scope, limit = 30, windowMs = 60_000) {
  return (req, res, next) => {
    if (!allowAttempt(`${scope}:${clientKey(req.ip)}`, limit, windowMs)) return res.set('Retry-After', String(Math.ceil(windowMs / 1000))).status(429).json({ error: 'Too many requests. Try again later.' });
    next();
  };
}
// The vault's short address: the anime page checks it can reach it before "Open vault" links there.
const vaultOrigin = (() => { try { return config.vault.dir && config.vault.url ? new URL(config.vault.url).origin : ''; } catch { return ''; } })();
// Scripts come from this server only (Leaflet is vendored under public/vendor), so an injected tag cannot pull in a
// library from a public CDN.
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob: https://server.arcgisonline.com https://*.anilist.co https://static.myfigurecollection.net; connect-src 'self' http://ipc.localhost" + (vaultOrigin && vaultOrigin !== 'null' ? ` ${vaultOrigin}` : '') + "; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";
export function securityHeaders(req, res, next) {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()' });
  // Only the hosts the page really uses: map tiles from ArcGIS, cover art from AniList,
  // figure pictures from MyFigureCollection.
  // http://ipc.localhost is the desktop shell's own bridge. A new image or API host must be added here.
  res.set('Content-Security-Policy', CSP);
  if (config.publicUrl.startsWith('https://')) res.set('Strict-Transport-Security', 'max-age=31536000');
  if (/^\/(api|auth|admin)/.test(req.path)) res.set('Cache-Control', 'no-store');
  next();
}
// True only for a browser on this PC. Behind the gateway every request arrives from loopback, and so would one relayed by
// a tunnel or proxy running here (cloudflared, ngrok, a reverse proxy), so the relayed client's own headers are checked
// too: any forwarded address must be loopback, and the headers tunnels add mark a request as remote.
const LOOPBACK = /^(?:127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
const TUNNEL_HEADERS = ['cf-connecting-ip', 'cf-ray', 'cdn-loop', 'true-client-ip', 'x-client-ip', 'fly-client-ip', 'x-azure-clientip', 'x-original-forwarded-for', 'ngrok-trace-id', 'x-ngrok-trace-id'];
export function isLocalRequest(req) {
  if (!LOOPBACK.test(req.socket?.remoteAddress || '') || !LOOPBACK.test(req.ip || '')) return false;
  // The Host header itself, not req.hostname: with TRUST_PROXY set, Express would take a client-supplied
  // X-Forwarded-Host instead, and the gateway passes that header through untouched.
  let hostname = req.hostname || '';
  if (req.headers.host) { try { hostname = new URL(`http://${req.headers.host}`).hostname; } catch { return false; } }
  if (!/^(?:localhost|127\.0\.0\.1|\[?::1\]?)$/i.test(hostname)) return false;
  if (TUNNEL_HEADERS.some((h) => req.headers[h] != null)) return false;
  const addrs = [...String(req.headers['x-forwarded-for'] || '').split(','), String(req.headers['x-real-ip'] || ''),
    ...[...String(req.headers.forwarded || '').matchAll(/for="?\[?([^\]";,]+)/gi)].map((m) => m[1])].map((s) => s.trim()).filter(Boolean);
  return addrs.every((a) => LOOPBACK.test(a.replace(/:\d+$/, '')) || a === '::1');
}
// The page's own addresses: PUBLIC_URL and the PUBLIC_HOSTS names (a Cloudflare Tunnel, always https). A write from
// one of those is not cross-site; whether it may sign in or use a signed-in feature is still decided by auth.js
// (local network only by default), which answers with a clear message instead of "cross-site".
const ownOrigins = (() => { const u = new URL(config.publicUrl); return new Set([u.origin, ...config.publicHosts.map((h) => `https://${h}`)]); })();
// The Host names this site answers to: PUBLIC_URL's, its 127.0.0.1 / localhost twin on the same port, and the
// PUBLIC_HOSTS names. The gateway passes the browser's Host through unchanged, so a DNS-rebinding page (whose Host is
// its own domain) is refused here even though its connection arrives from loopback.
let hostsFor = '', hostSet = new Set();
function ownHosts() {
  if (hostsFor === config.publicUrl) return hostSet;
  const u = new URL(config.publicUrl), set = new Set([u.host.toLowerCase()]);
  if (['localhost', '127.0.0.1'].includes(u.hostname)) for (const h of ['localhost', '127.0.0.1']) set.add(u.port ? `${h}:${u.port}` : h);
  for (const h of config.publicHosts) set.add(String(h).toLowerCase());
  hostsFor = config.publicUrl; hostSet = set;
  return set;
}
export function sameOrigin(req, res, next) {
  // Block cross-site writes and DNS-rebinding, including requests with no Origin header.
  if (!ownHosts().has(String(req.headers.host || '').toLowerCase())) return res.status(403).json({ error: 'Unrecognized host' });
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && !ownOrigins.has(req.headers.origin))) return res.status(403).json({ error: 'Cross-site request refused' });
    if (req.method !== 'DELETE' && !req.is('application/json')) return res.status(415).json({ error: 'JSON required' });
  }
  next();
}

// Sign-in puzzle: a generated picture with a piece cut out, and the piece itself. The visitor slides the piece back
// into its gap and the horizontal offset is the answer. Reading text out of an image is trivial for a vision model;
// landing a piece within a few pixels is not, and a second, differently shaped gap is there to mislead. The position
// never leaves the server. This slows scripted guessing; the password, the attempt limits and the gateway are what
// actually protect the account.
const challenges = new Map();
const CAP = { w: 300, h: 150, size: 48, tolerance: 4 };
const CAP_COLORS = ['#d97757', '#6b9ce3', '#58b5a4', '#d6b74e', '#9a8ad8', '#e0605f', '#74b26f', '#ece8e1', '#b48ad0', '#e8904a'];
// Rounded square with a knob on the top and right edges, inside a 48 px box.
const capShape = (x, y, attrs) => `<g transform="translate(${x} ${y})" ${attrs}><rect x="1" y="9" width="38" height="38" rx="7"/><circle cx="20" cy="9" r="7"/><circle cx="39" cy="28" r="7"/></g>`;
function capScene() {
  const r = (n) => crypto.randomInt(n), color = () => CAP_COLORS[r(CAP_COLORS.length)], op = () => (25 + r(50)) / 100;
  const parts = [`<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2f2c27"/><stop offset="1" stop-color="#1f2a2e"/></linearGradient></defs><rect width="${CAP.w}" height="${CAP.h}" fill="url(#g)"/>`];
  for (let i = 0; i < 30; i++) {
    const x = r(CAP.w), y = r(CAP.h), kind = r(4);
    if (kind === 0) parts.push(`<circle cx="${x}" cy="${y}" r="${6 + r(26)}" fill="${color()}" opacity="${op()}"/>`);
    else if (kind === 1) parts.push(`<rect x="${x - 20}" y="${y - 14}" width="${14 + r(46)}" height="${10 + r(36)}" rx="${r(8)}" fill="${color()}" opacity="${op()}" transform="rotate(${r(90)} ${x} ${y})"/>`);
    else if (kind === 2) parts.push(`<path d="M${x} ${y}L${x + 12 + r(40)} ${y + r(30) - 15}L${x + r(30) - 15} ${y + 12 + r(36)}Z" fill="${color()}" opacity="${op()}"/>`);
    else parts.push(`<path d="M${x} ${y}Q${r(CAP.w)} ${r(CAP.h)} ${r(CAP.w)} ${r(CAP.h)}" fill="none" stroke="${color()}" stroke-width="${1 + r(4)}" opacity="${op()}"/>`);
  }
  for (let i = 0; i < 140; i++) parts.push(`<circle cx="${r(CAP.w)}" cy="${r(CAP.h)}" r="${(5 + r(10)) / 10}" fill="${r(2) ? '#fff' : '#000'}" opacity="${(15 + r(30)) / 100}"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CAP.w}" height="${CAP.h}">${parts.join('')}</svg>`;
}
// The image library is only needed to draw a login puzzle, so it is loaded on the first one (it costs tens of MB of
// native memory otherwise held from startup), without its pixel cache and on one thread.
let sharpLib;
async function loadSharp() {
  if (!sharpLib) { sharpLib = (await import('sharp')).default; sharpLib.cache(false); sharpLib.concurrency(1); }
  return sharpLib;
}

export async function captcha(req, res) {
  if (!allowAttempt('captcha-global', 120, 60_000)) return res.status(429).json({ error: 'Verification busy. Try again later.' });
  const now = Date.now();
  for (const [id, c] of challenges) if (c.expires <= now) challenges.delete(id);
  if (challenges.size >= 1000) return res.status(429).json({ error: 'Try again later' });
  const x = crypto.randomInt(90, CAP.w - CAP.size - 8), y = crypto.randomInt(12, CAP.h - CAP.size - 12);
  // The decoy sits well away from the real gap and has a different outline, so a person is not misled by it.
  const decoyX = (x > 170 ? x - 70 - crypto.randomInt(40) : x + 70 + crypto.randomInt(40)) + 24, decoyY = 24 + crypto.randomInt(CAP.h - 48);
  const sharp = await loadSharp();
  const base = await sharp(Buffer.from(capScene())).png().toBuffer();
  const piece = await sharp(base).extract({ left: x, top: y, width: CAP.size, height: CAP.size }).ensureAlpha()
    .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${CAP.size}" height="${CAP.size}">${capShape(0, 0, 'fill="#fff"')}</svg>`), blend: 'dest-in' }]).png().toBuffer();
  const holes = `<svg xmlns="http://www.w3.org/2000/svg" width="${CAP.w}" height="${CAP.h}">${capShape(x, y, 'fill="#0d0c0b" fill-opacity=".72"')}<path d="M${decoyX} ${decoyY - 19}L${decoyX + 19} ${decoyY}L${decoyX} ${decoyY + 19}L${decoyX - 19} ${decoyY}Z" fill="#0d0c0b" fill-opacity=".6"/></svg>`;
  const image = await sharp(base).composite([{ input: Buffer.from(holes), top: 0, left: 0 }]).png().toBuffer();
  const id = crypto.randomBytes(24).toString('hex');
  challenges.set(id, { x, ip: req.ip, expires: now + 5 * 60_000 });
  const data = (buf) => `data:image/png;base64,${buf.toString('base64')}`;
  res.json({ id, image: data(image), piece: data(piece), y, w: CAP.w, h: CAP.h, size: CAP.size });
}
export function verifyCaptcha(req) {
  const id = req.body?.captchaId, c = challenges.get(id);
  challenges.delete(id); // single use, including failed answers
  const answer = req.body?.captchaAnswer;
  return Boolean(c && c.ip === req.ip && c.expires > Date.now() && typeof answer === 'number' && Number.isFinite(answer) && Math.abs(answer - c.x) <= CAP.tolerance);
}
