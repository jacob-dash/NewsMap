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
