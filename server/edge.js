// The edge: a small reverse proxy on the public port (PUBLIC_URL's, 3000), in front of the Anubis gateway.
//
//   browser / cloudflared  ->  edge (3000)  ->  Anubis (ANUBIS_PORT, 3002)  ->  NewsMap (PORT, 3001)
//
// It exists because Anubis can take the client's address from one place only. With USE_REMOTE_ADDRESS every visitor
// of the Cloudflare Tunnel was 127.0.0.1 (cloudflared's own connection), so the browser check and its pass were
// shared by the whole internet. With CUSTOM_REAL_IP_HEADER=CF-Connecting-IP a browser on this PC, which sends no such
// header, got Anubis's "misconfigured" error. The edge does what neither setting can:
//
//   1. X-Real-IP / X-Forwarded-For: CF-Connecting-IP when the connection comes from loopback (cloudflared; Cloudflare
//      sets that header itself and replaces any copy a visitor sends), otherwise the socket address. Whatever the
//      client sent in X-Real-IP, X-Forwarded-For or Forwarded is dropped first.
//   2. X-NewsMap-Pass-Scope: "<host>|<client>" (an IPv6 client by its /64). Anubis is started with
//      JWT_RESTRICTION_HEADER pointing at it, so a pass earned on one name (news) is refused on another (vault) and a
//      cookie copied to another network is refused too.
//   3. A path with a "." or ".." segment, plain or percent-encoded (/api/health/../events, /api/health%2f..%2f), is
//      answered 404 here. Anubis 1.28 drops X-Real-IP on such a path and shows its "administrator has misconfigured
//      Anubis" page (with this PC's gateway address) instead of a challenge. Browsers never send these paths.
//
//   4. A request carrying a valid X-Sphere-Auth (the spherein.space gateway's sign-in, verified for its Host, for an id
//      in ADMIN_GITHUB_IDS) goes straight to NewsMap: a signed-in admin needs no browser check. NewsMap checks the
//      header again itself; anything else, a bad or foreign header included, still goes through Anubis.
//
// It has no other policy and keeps no state. Started by scripts/run-server.ps1 when ANUBIS_ENABLED=true:
//   EDGE_BIND=127.0.0.1:3000 EDGE_TARGET=http://127.0.0.1:3002 node server/edge.js
import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

export const SCOPE_HEADER = 'x-newsmap-pass-scope';
// What the cluster edge marks its requests with (auth.js viaCluster), and the cluster's key (cluster-key.js), which is
// only ever sent straight to the node: neither is taken from a client.
export const VIA_HEADER = 'x-newsmap-via';
const LOOPBACK = /^(?:127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
// Request headers that describe one connection only, or that only the edge may set.
const DROP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade', 'x-real-ip', 'x-forwarded-for', 'forwarded', SCOPE_HEADER, VIA_HEADER, 'x-newsmap-cluster']);
const DROP_REPLY = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'trailer', 'upgrade']);

// The client's address: see 1. above.
// trustForwarded: believe CF-Connecting-IP from any peer, for an edge that only the gateway can reach (the public
// tier in the cluster, where a NetworkPolicy admits nothing else; there the gateway pods are the peer, not loopback).
export function edgeClientIp(socketAddress, headers = {}, trustForwarded = false) {
  const socket = String(socketAddress || '');
  if (trustForwarded || LOOPBACK.test(socket)) {
    const cf = String(headers['cf-connecting-ip'] || '').trim();
    if (net.isIP(cf)) return cf;
  }
  return socket.replace(/^::ffff:(?=\d+\.)/i, '');
}

// One key per client for the pass: an IPv4 address, or an IPv6 /64 (privacy addresses change within one line).
export function scopeKey(ip) {
  if (!net.isIPv6(ip)) return ip;
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const a = head ? head.split(':') : [], b = ip.includes('::') && tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

// True for a request target Anubis cannot handle (see 3. above), or one that is not a plain path.
export function badPath(url) {
  const raw = String(url || '');
  if (!raw.startsWith('/')) return true;
  const q = raw.indexOf('?'), p = q < 0 ? raw : raw.slice(0, q);
  let path;
  try { path = decodeURIComponent(p); } catch { return true; }
  return path.split(/[\\/]/).some((seg) => seg === '.' || seg === '..');
}

// The headers sent on to the gateway.
export function forwardHeaders(req, trustForwarded = false, via = '') {
  const out = {};
  for (const [k, v] of Object.entries(req.headers)) if (!DROP.has(k)) out[k] = v;
  const ip = edgeClientIp(req.socket?.remoteAddress, req.headers, trustForwarded);
  out['x-real-ip'] = ip;
  out['x-forwarded-for'] = ip;
  out[SCOPE_HEADER] = `${String(req.headers.host || '').toLowerCase()}|${scopeKey(ip)}`;
  if (via) out[VIA_HEADER] = via;
  return out;
}

const plain = (res, status, text) => {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
};

// backend + trusted: see 4. above (trusted(req) says whether a request may skip the gateway).
// via: a mark for everything this edge passes on (the cluster edge: 'cluster').
export function createEdge({ target, backend, trusted, trustForwarded = false, via = '' }) {
  const to = new URL(target), direct = backend ? new URL(backend) : null;
  if (to.protocol !== 'http:' || (direct && direct.protocol !== 'http:')) throw new Error('EDGE_TARGET must be an http:// address');
  const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });
  const server = http.createServer((req, res) => {
    if (badPath(req.url)) return plain(res, 404, 'Not found');
    const dest = direct && trusted?.(req) ? direct : to;
    const up = http.request({ host: dest.hostname, port: dest.port || 80, method: req.method, path: req.url, headers: forwardHeaders(req, trustForwarded, via), agent }, (reply) => {
      const headers = {};
      for (const [k, v] of Object.entries(reply.headers)) if (!DROP_REPLY.has(k)) headers[k] = v;
      res.writeHead(reply.statusCode || 502, headers);
      res.socket?.setNoDelay?.(true); // the live stream (SSE) goes out as it comes
      reply.pipe(res);
      reply.on('error', () => res.destroy());
    });
    up.on('error', () => plain(res, 502, 'NewsMap is not answering yet. Try again in a moment.'));
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    req.pipe(up);
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

// Listens on EDGE_BIND and hands requests to EDGE_TARGET. The server (server/index.js) calls this itself when the
// supervisor sets EDGE_BIND: a separate node process for these few lines cost about 60 MB. Resolves with the listener;
// rejects when the port cannot be taken.
export async function startEdge({ bind = process.env.EDGE_BIND || '127.0.0.1:3000', target = process.env.EDGE_TARGET || 'http://127.0.0.1:3002' } = {}) {
  const i = bind.lastIndexOf(':'), host = bind.slice(0, i), port = Number(bind.slice(i + 1));
  // NewsMap's own port and admin ids from .env, for 4. above.
  const { config } = await import('./config.js'), { identity } = await import('./sphere-auth.js');
  const backend = `http://127.0.0.1:${config.port}`;
  // Pinned to the PUBLIC_HOSTS name the request came in on; a guest assertion is refused (it goes through the check).
  const trusted = (req) => {
    const h = String(req.headers.host || '').toLowerCase();
    if (!config.publicHosts.includes(h)) return false;
    const p = identity(req.headers['x-sphere-auth'], null, { expectHost: h });
    return Boolean(p && config.adminGithubIds.includes(String(p.sub)));
  };
  const edge = createEdge({ target, backend, trusted });
  await new Promise((resolve, reject) => { edge.once('error', reject); edge.listen(port, host, () => { edge.off('error', reject); resolve(); }); });
  console.log(`[edge] http://${bind} -> ${target} (signed-in admins -> ${backend})`);
  // The cluster's way in (hostlink): the same edge on a port of its own. What it passes on is marked, and a signed-in
  // request goes to the node's cluster port, so nothing that arrives here is ever taken for this PC.
  if (config.cluster.edgePort && config.cluster.edgePort !== port) {
    // The node's cluster port listens on NM_CLUSTER_BIND (loopback unless set; a wildcard is reached on loopback).
    const b = ['0.0.0.0', '::', ''].includes(config.cluster.bind) ? '127.0.0.1' : config.cluster.bind;
    const clusterBackend = `http://${b.includes(':') ? `[${b}]` : b}:${config.cluster.port}`;
    const clusterEdge = createEdge({ target, backend: clusterBackend, trusted, via: 'cluster' });
    clusterEdge.on('error', (e) => console.error(`[edge] the cluster port ${config.cluster.edgePort} is not available: ${e.code || e.message}`));
    clusterEdge.listen(config.cluster.edgePort, config.cluster.bind, () => console.log(`[edge] cluster: http://${config.cluster.bind}:${config.cluster.edgePort} -> ${target} (signed-in admins -> ${clusterBackend})`));
  }
  return edge;
}

// Still runnable on its own: EDGE_BIND=... EDGE_TARGET=... node server/edge.js
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await startEdge();
