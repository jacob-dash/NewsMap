import crypto from 'node:crypto';
import net from 'node:net';
import { config } from './config.js';
import { ipv6Groups } from './ingest/network.js';
import { isAuthed, viaCluster } from './auth.js';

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
// The address a request really comes from. Every request reaches Express from loopback: the Anubis gateway (and the
// edge in front of it, server/edge.js) or cloudflared run on this PC. A request carried by the Cloudflare Tunnel holds
// CF-Connecting-IP, which Cloudflare sets itself and visitors cannot forge (it replaces any copy they send); that
// header is believed only when the connection comes from loopback. X-Forwarded-For and X-Real-IP are never read here:
// a visitor can put anything in them. Without a tunnel header the socket address is the client (this PC, or a LAN
// browser when BIND_HOST opens the port). A local program that fakes CF-Connecting-IP only makes itself look remote.
const LOOPBACK_SOCKET = /^(?:127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
export function clientIp(req) {
  const socket = String(req.socket?.remoteAddress || '');
  if (LOOPBACK_SOCKET.test(socket)) {
    const cf = String(req.headers?.['cf-connecting-ip'] || '').trim();
    if (net.isIP(cf)) return cf;
  }
  return socket.replace(/^::ffff:(?=\d+\.)/i, '') || 'unknown';
}
export function rateLimit(scope, limit = 30, windowMs = 60_000) {
  return (req, res, next) => {
    if (!allowAttempt(`${scope}:${clientKey(clientIp(req))}`, limit, windowMs)) return res.set('Retry-After', String(Math.ceil(windowMs / 1000))).status(429).json({ error: 'Too many requests. Try again later.' });
    next();
  };
}
// The vault's short address: the anime page checks it can reach it before "Open vault" links there.
const vaultOrigin = (() => { try { return config.vault.enabled && config.vault.url ? new URL(config.vault.url).origin : ''; } catch { return ''; } })();
// Scripts come from this server only (Leaflet is vendored under public/vendor), so an injected tag cannot pull in a
// library from a public CDN. Only the hosts the page really uses: map tiles from ArcGIS, cover art from AniList, figure
// pictures from MyFigureCollection. http://ipc.localhost is the desktop shell's own bridge. A new image or API host must
// be added here.
// Styles: NewsMap's pages take style sheets from this server only (style-src-elem), so injected markup cannot add a
// <style> block; style="" attributes stay allowed (style-src-attr) because the map's templates colour pins and cards
// with them. A server-rendered page with its own <style> block allows exactly that block by hash (allowInlineStyle).
// The vault's own name (VAULT_HOST) serves the vault program's pages, which use inline styles, so it keeps
// 'unsafe-inline' for styles.
// The vault's address appears only in the policy of a signed-in page (and on the vault's own name): the header goes to
// every visitor, and the public map has no reason to tell them a private library exists or where.
const cspBase = (withVault) => "default-src 'self'; script-src 'self'; font-src 'self' data:; img-src 'self' data: blob: https://server.arcgisonline.com https://*.anilist.co https://static.myfigurecollection.net; connect-src 'self' http://ipc.localhost" + (withVault && vaultOrigin && vaultOrigin !== 'null' ? ` ${vaultOrigin}` : '') + "; frame-src 'self' http://127.0.0.1:8777; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";
const PAGE_STYLES = "; style-src 'self'; style-src-elem 'self'; style-src-attr 'unsafe-inline'";
const CSP = `${cspBase(false)}${PAGE_STYLES}`, CSP_SIGNED_IN = `${cspBase(true)}${PAGE_STYLES}`;
const VAULT_CSP = `${cspBase(true)}; style-src 'self' 'unsafe-inline'`;
const signedIn = (req) => { try { return isAuthed(req); } catch { return false; } };
const onVaultHost = (req) => Boolean(config.vault.enabled && config.vault.host && String(req.headers?.host || '').toLowerCase() === config.vault.host);
// Names only ever reached over HTTPS: an https PUBLIC_URL, and the PUBLIC_HOSTS names (VAULT_HOST is one of them),
// which arrive through the Cloudflare Tunnel. Not sent for http://localhost, where a browser would ignore it anyway.
const httpsOnly = (req) => config.publicUrl.startsWith('https://') || config.publicHosts.includes(String(req.headers?.host || '').toLowerCase());
export function securityHeaders(req, res, next) {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()' });
  res.set('Content-Security-Policy', onVaultHost(req) ? VAULT_CSP : vaultOrigin && signedIn(req) ? CSP_SIGNED_IN : CSP);
  if (httpsOnly(req)) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (/^\/(api|auth|admin)/.test(req.path)) res.set('Cache-Control', 'no-store');
  next();
}
// A server-rendered page with one fixed <style> block: lets exactly that block through this response's policy.
export function allowInlineStyle(res, css) {
  const hash = `'sha256-${crypto.createHash('sha256').update(css).digest('base64')}'`;
  const csp = String(res.get('Content-Security-Policy') || '');
  if (csp.includes("style-src-elem 'self';")) res.set('Content-Security-Policy', csp.replace("style-src 'self';", `style-src 'self' ${hash};`).replace("style-src-elem 'self';", `style-src-elem 'self' ${hash};`));
}
// A status object as an internet visitor may see it: whether a feed is working, not why it is not. Upstream error
// text (an API's message, a gateway's, a hostname), call counts, the model and what a call cost are for signed-in
// users. Meant for the small status objects, not for whole payloads.
const PRIVATE_KEYS = new Set(['calls', 'unresolved', 'model', 'cost', 'markets']);
export function publicView(v, depth = 0) {
  if (Array.isArray(v)) return depth > 6 ? [] : v.map((x) => publicView(x, depth + 1));
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (PRIVATE_KEYS.has(k)) continue;
    out[k] = (k === 'error' || k === 'lastError') ? (x ? 'unavailable' : null) : depth > 6 ? null : publicView(x, depth + 1);
  }
  return out;
}
// The answer for any path nothing else claimed: plain JSON, not Express's "Cannot GET /x" page.
export function notFound(_req, res) {
  if (!res.headersSent) res.status(404).json({ error: 'Not found' });
}
// True only for a browser on this PC. Behind the gateway every request arrives from loopback, and so would one relayed by
// a tunnel or proxy running here (cloudflared, ngrok, a reverse proxy), so the relayed client's own headers are checked
// too: any forwarded address must be loopback, and the headers tunnels add mark a request as remote.
const LOOPBACK = /^(?:127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
const TUNNEL_HEADERS = ['cf-connecting-ip', 'cf-ray', 'cdn-loop', 'true-client-ip', 'x-client-ip', 'fly-client-ip', 'x-azure-clientip', 'x-original-forwarded-for', 'ngrok-trace-id', 'x-ngrok-trace-id'];
export function isLocalRequest(req) {
  if (!config.localOwner) return false; // pipeline role: see config.js localOwner
  if (viaCluster(req)) return false; // hostlink's connections are loopback too (auth.js)
  if (!LOOPBACK.test(req.socket?.remoteAddress || '') || !LOOPBACK.test(clientIp(req)) || !LOOPBACK.test(req.ip || req.socket?.remoteAddress || '')) return false;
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
// one of those is not cross-site; whether it may use a signed-in feature is still decided by auth.js.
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
// The public https address a link to this site names (og:url on share pages): the PUBLIC_HOSTS name the request came
// in on, else the first of them, else PUBLIC_URL. Never an arbitrary Host, and never the vault's name.
export function siteOrigin(req) {
  const names = config.publicHosts.filter((h) => h !== config.vault.host), h = String(req?.headers?.host || '').toLowerCase();
  const pick = names.includes(h) ? h : names[0];
  return pick ? `https://${pick}` : config.publicUrl;
}
export function sameOrigin(req, res, next) {
  // Block cross-site writes and DNS-rebinding, including requests with no Origin header.
  if (!ownHosts().has(String(req.headers.host || '').toLowerCase())) return res.status(403).json({ error: 'Unrecognized host' });
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && !ownOrigins.has(req.headers.origin))) return res.status(403).json({ error: 'Cross-site request refused' });
    // The vault's Images upload is the one raw body (a picture); the vault proxy streams it (see vault.js UPLOAD).
    const upload = req.method === 'POST' && /^(?:\/vault)?\/api\/images\/upload\/?$/.test(req.path) && req.is('image/*', 'application/octet-stream');
    if (req.method !== 'DELETE' && !upload && !req.is('application/json')) return res.status(415).json({ error: 'JSON required' });
  }
  next();
}
