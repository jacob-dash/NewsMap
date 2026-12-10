// Access control for the /admin page and the signed-in add-ons. NewsMap has no sign-in of its own (no password, no
// OAuth app, no session cookie). The owner is recognised in one of two ways, checked on every request:
//
//   1. The spherein.space gateway (signed in at auth.spherein.space with GitHub + a security key) adds X-Sphere-Auth
//      to each request it passes on. A v2 assertion that verifies for the PUBLIC_HOSTS name the request came in on, for
//      an id in ADMIN_GITHUB_IDS, counts for that request only. Signing out happens at the gateway.
//   2. A request made on this PC itself (see thisPc below): the desktop app and http://localhost:3000.
//
// ADMIN_GITHUB_IDS lists numeric GitHub account ids, not logins: a login can be renamed and then taken by someone else.
// Taking an id off the list locks that account out at the next request.
import crypto from 'node:crypto';
import net from 'node:net';
import { config } from './config.js';
import { persistEnv } from './settings.js';
import { identity } from './sphere-auth.js';
import { clusterKeyOk } from './cluster-key.js';

const allowed = (id) => typeof id === 'string' && /^\d{1,20}$/.test(id) && config.adminGithubIds.includes(id);

// At startup: a SESSION_SECRET if there is none (the vault's unlock gate is derived from it, see config.js), and no
// password left behind in .env.
export async function prepareAuth() {
  const updates = {};
  if (!config.sessionSecret) { config.sessionSecret = crypto.randomBytes(32).toString('hex'); updates.SESSION_SECRET = config.sessionSecret; }
  for (const k of ['ADMIN_PASSWORD', 'ADMIN_PASSWORD_HASH']) if (process.env[k] !== undefined) { updates[k] = null; delete process.env[k]; }
  if (Object.keys(updates).length) await persistEnv(updates);
  if (!config.adminGithubIds.length) console.warn(`[auth] ADMIN_GITHUB_IDS is empty: ${config.localOwner ? 'only this PC gets admin' : 'nobody gets admin (NM_LOCAL_OWNER is off)'}, nobody through spherein.space`);
}

// ---- This PC ----
// Every request reaches NewsMap from loopback: the browser on this PC, but also the spherein.space gateway, cloudflared
// and the edge/Anubis pair in front of this server all run here. So the socket address alone means nothing. A request
// counts as this PC only when all of these hold:
//   - the socket peer is loopback (the socket itself, not req.ip, so TRUST_PROXY cannot widen this);
//   - the Host header names a loopback host (localhost, 127.x.x.x, [::1]). The gateway keeps the visitor's Host
//     (news/vault.spherein.space), and a DNS-rebinding page carries its own name;
//   - none of the headers a relayed request carries: Cloudflare's (cf-*, cdn-loop, true-client-ip; cloudflared always
//     adds them and visitors cannot remove them), the gateway's (X-Forwarded-Host and X-Forwarded-Proto always,
//     X-Forwarded-For with the visitor's address, X-Sphere-*), and Forwarded. The edge drops any X-Forwarded-For a client
//     sends and sets its own, and Anubis drops it again when it names a private address, so a browser on this PC
//     arrives without one; through the tunnel it always names the visitor;
//   - X-Real-IP, which the edge always sets, is absent or loopback;
//   - the browser did not send it on behalf of another site (Sec-Fetch-Site absent, "none" or "same-origin"; from
//     another site only a top-level GET navigation, like a SameSite=Lax cookie), so a page elsewhere cannot make this
//     PC's browser act as the owner with a fetch, a form post or an <img>.
// A local program that fakes any of these only locks itself out. Any LAN address is not this PC.
const LOOPBACK_IP = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;
const LOOPBACK_NAME = /^(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/i;
const RELAYED = new Set(['cdn-loop', 'true-client-ip', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded']);
// A request that came in from the k3s cluster: on the cluster node port (hostlink ends there, config.cluster), or
// through the cluster edge, which marks what it passes on with X-NewsMap-Via (the edge drops any copy a client sends).
// Its connection is loopback too (the ssh tunnel), so it must be told apart from a program on this PC. A local program
// that fakes the mark only makes itself a visitor.
export const viaCluster = (req) => Boolean(config.cluster.port && req.socket?.localPort === config.cluster.port) || req.headers?.['x-newsmap-via'] !== undefined;
// The cluster's own callers (cluster-key.js): the key, sent straight to the cluster node port with a loopback Host,
// counts for the AniList routes and for reading what the gateway's API serves (status, events, archive, brief),
// nothing else.
const CLUSTER_READS = /^\/api\/(status|events|events\/[^/]+|archive|digest)$/;
const CLUSTER_MAY = (req) => { const p = String(req.originalUrl || req.url || '').split('?')[0]; if (/\.\.|%|\\/.test(p)) return false; return p.startsWith('/api/anime/') || ((req.method === 'GET' || req.method === 'HEAD') && CLUSTER_READS.test(p)); };
// Who may present the key besides loopback (NM_CLUSTER_PEERS, config.js): pods that reach a Linux host over the node's
// bridge arrive from the pod network, not from loopback.
export function peerList(list) {
  const b = new net.BlockList();
  for (const p of list) {
    const [ip, bits] = p.split('/');
    const v = net.isIP(ip);
    if (!v) { console.warn(`[cluster] NM_CLUSTER_PEERS: "${p}" is not an address; ignored`); continue; }
    const type = v === 6 ? 'ipv6' : 'ipv4';
    if (bits === undefined) b.addAddress(ip, type); else b.addSubnet(ip, Number(bits), type);
  }
  return b;
}
const clusterPeers = peerList(config.cluster.peers || []);
export function clusterPeer(addr) {
  const a = String(addr || '').replace(/^::ffff:(?=\d+\.)/i, '');
  if (LOOPBACK_IP.test(a)) return true;
  const v = net.isIP(a);
  return Boolean(v) && clusterPeers.check(a, v === 6 ? 'ipv6' : 'ipv4');
}
export function clusterOwner(req) {
  if (!config.cluster.port || req.socket?.localPort !== config.cluster.port || req.headers?.['x-newsmap-via'] !== undefined) return false;
  if (!clusterPeer(req.socket?.remoteAddress)) return false;
  let host;
  try { host = new URL(`http://${req.headers?.host}`).hostname; } catch { return false; }
  return LOOPBACK_NAME.test(host) && CLUSTER_MAY(req) && clusterKeyOk(req);
}
// A program that may call without a visitor's limits: one on this PC, or the cluster's with its key.
export const ownProgram = (req) => thisPc(req) || clusterOwner(req);
export function thisPc(req) {
  if (!config.localOwner) return false; // pipeline role: nobody on this machine is the owner (config.js)
  if (!LOOPBACK_IP.test(String(req.socket?.remoteAddress || ''))) return false;
  if (viaCluster(req)) return false;
  const h = req.headers || {};
  let host;
  try { host = new URL(`http://${h.host}`).hostname; } catch { return false; }
  if (!h.host || !LOOPBACK_NAME.test(host)) return false;
  for (const k of Object.keys(h)) if (RELAYED.has(k) || k.startsWith('cf-') || k.startsWith('x-sphere-')) return false;
  if (h['x-real-ip'] !== undefined && !LOOPBACK_IP.test(String(h['x-real-ip']).trim())) return false;
  if ([undefined, 'none', 'same-origin'].includes(h['sec-fetch-site'])) return true;
  // A link from elsewhere still opens the page as the owner (as a SameSite=Lax cookie would), but nothing else does:
  // only the top-level page load itself, not a frame another site puts this address in.
  return (req.method === 'GET' || req.method === 'HEAD') && h['sec-fetch-mode'] === 'navigate' && h['sec-fetch-dest'] === 'document';
}

// The PUBLIC_HOSTS name a request was addressed to (a Cloudflare Tunnel name, always https), or ''.
const publicHost = (req) => { const h = String(req.headers?.host || '').toLowerCase(); return config.publicHosts.includes(h) ? h : ''; };

// The gateway's word for this request (see the top of this file). i: 0, so it never counts as a fresh sign-in.
// The assertion must name the PUBLIC_HOSTS name this request came in on (news or the vault, never the other one),
// and on any other name (localhost, the LAN) it means nothing.
// Guest links: a guest's assertion carries the owner's id with amr ["guest"]. On NewsMap's names a guest is just an
// anonymous visitor (null). Only the vault's name takes them, marked guest: true, and routes/vault.js keeps them to
// reading an already unlocked library. An assertion without amr counts as a guest there.
// v: 'github' and g (the account id) are what vault.js isVaultOwner checks.
export function sphereSession(req) {
  const host = publicHost(req);
  if (!host) return null;
  const vault = Boolean(config.vault.host) && host === config.vault.host;
  const p = identity(req.headers?.['x-sphere-auth'], null, { expectHost: host, guests: vault });
  if (!p || !allowed(String(p.sub))) return null;
  const guest = !Array.isArray(p.amr) || p.amr.includes('guest');
  return { u: guest ? 'guest' : String(p.login || p.sub).slice(0, 40), v: 'github', g: String(p.sub), i: 0, e: p.exp * 1000, sphere: true, ...(guest ? { guest: true } : {}) };
}
// This PC's owner has no GitHub id: it is never the vault's owner (no unlock without the passphrase from here).
const LOCAL = Object.freeze({ u: 'this PC', v: 'local', i: 0, local: true });
const CLUSTER = Object.freeze({ u: 'cluster', v: 'cluster', i: 0, cluster: true });
export function session(req) {
  if (thisPc(req)) return LOCAL;
  if (clusterOwner(req)) return CLUSTER;
  return sphereSession(req);
}
// A guest (vault name only, see sphereSession) is never signed in as far as NewsMap is concerned.
export function isAuthed(req) { const s = session(req); return Boolean(s && !s.guest); }
export function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  return res.status(401).json({ error: 'login required' });
}
export function me(req, res) {
  const found = session(req), s = found?.guest ? null : found;
  // "local": this request really comes from this PC; a tunnel visitor never is.
  // "sphere": a spherein.space name, where the gateway in front offers its sign-in at /.sphere/login and the account
  // page (with sign-out) at /.sphere/portal.
  res.json({ authed: Boolean(s), local: thisPc(req), user: s ? { name: s.u, via: s.sphere ? 'spherein.space' : 'this PC' } : null, sphere: /\.spherein\.space$/.test(publicHost(req)) });
}
