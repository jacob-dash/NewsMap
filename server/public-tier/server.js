// NewsMap's public tier: the read-only map for everyone who is not signed in, served from PostgreSQL by as many pods
// as the traffic needs (k3s Deployment newsmap, sphere-server/k8s/apps/newsmap). It keeps no state of its own.
//
//   gateway -> edge (EDGE_BIND, :8080) -> Anubis (sidecar, :8923) -> this server (BIND:PORT, 127.0.0.1:3001)
//                    \-> requests carrying the gateway's sign-in header skip Anubis here
//
// What it answers itself, for a visitor who is not signed in (GET/HEAD only):
//   the page and its files (public/, baked into the image), /e/<id>, /api/events, /api/events/<id>, /api/archive,
//   /api/digest, /api/stream (live), /api/me, /api/health, /healthz
// Everything else goes on, unchanged, to the Windows NewsMap through hostlink (WINDOWS_UPSTREAM, its edge on 3000):
//   every signed-in request (the owner keeps the full app: admin, notes, clipboard, desktop, anime, schedule, ...),
//   every write, and the map layers whose data still lives in the Windows pipeline's memory (traffic, context,
//   happenings, elections), the last with a short shared cache so a crowd costs Windows one fetch per answer.
//
// Probes: PROBE_PORT (:8081) answers /livez (process up) and /readyz (the feed is in memory; the database is reported,
// never required: see probes.js).
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { boot, dbState, pingDb, archiveSearch } from '../pg/state.js';
import { getPool } from '../pg/conn.js';
import { errors, reportRequest } from '../pg/errors.js';
import { WireFeed } from './feed.js';
import { startCache, getBuf, setBuf, countMinute, cacheStatus } from './cache.js';
import { clients, broadcast, openStream, pingAll, listWire } from '../stream.js';
import { createEdge, scopeKey } from '../edge.js';
import { LAYERS, MAX_CACHED, layerPath } from './layers.js';
import { createReadiness } from './probes.js';
import { buildInfo } from '../sphere-kit.js';

const gzip = promisify(zlib.gzip);

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(here, '..', '..'); // /healthz names the build (SPHERE_BUILD in the image, else git here)
const PUBLIC_DIR = process.env.PUBLIC_DIR || path.join(here, '..', '..', 'public');
const env = process.env;
const PORT = Number(env.PORT) || 3001, BIND = env.BIND || '127.0.0.1';
const PROBE_PORT = Number(env.PROBE_PORT) || 8081;
const WINDOWS = new URL(env.WINDOWS_UPSTREAM || 'http://10.77.0.1:3000');
const PUBLIC_HOSTS = (env.PUBLIC_HOSTS || 'news.spherein.space').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const MAX_LIST = 4000;
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---- the page's files, from memory ----
// Each file once as bytes, gzip and brotli, with a strong ETag. Pages and scripts are revalidated on every load
// (a 304 costs nothing), so a deploy shows at once; vendored libraries, the map image and icons keep a day.
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2' };
const files = new Map(); // '/path' -> { body, gz, br, etag, type, cache }
function loadFiles(dir, base = '') {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = `${base}/${ent.name}`, full = path.join(dir, ent.name);
    if (ent.isDirectory()) { loadFiles(full, rel); continue; }
    const type = TYPES[path.extname(ent.name).toLowerCase()];
    if (!type) continue;
    const body = fs.readFileSync(full);
    const text = /^(text|application\/(json|manifest))|svg/.test(type);
    files.set(rel, {
      body, type, etag: `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`,
      gz: text ? zlib.gzipSync(body, { level: 9 }) : null,
      br: text ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }) : null,
      cache: /^\/(vendor|map|icons)\//.test(rel) ? 'public, max-age=86400' : 'public, max-age=0, must-revalidate',
    });
  }
}
loadFiles(PUBLIC_DIR);
const indexHtml = files.get('/index.html').body.toString('utf8');
// The page fingerprint an open page compares to reload itself after a deploy (index.js buildId on Windows).
const BUILD = (() => { const h = crypto.createHash('sha1'); for (const k of [...files.keys()].sort()) if (/\.(js|css|html)$/.test(k)) h.update(k).update(files.get(k).body); return h.digest('hex').slice(0, 12); })();

// ---- headers ----
// The same policy the Windows server sends a visitor who is not signed in (security.js securityHeaders, CSP).
const CSP = "default-src 'self'; script-src 'self'; font-src 'self' data:; img-src 'self' data: blob: https://server.arcgisonline.com https://*.anilist.co https://static.myfigurecollection.net; connect-src 'self' http://ipc.localhost; frame-src 'self' http://127.0.0.1:8777; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'; style-src 'self'; style-src-elem 'self'; style-src-attr 'unsafe-inline'";
const BASE_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Content-Security-Policy': CSP, 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' };
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function pickEncoding(req, f) {
  const ae = String(req.headers['accept-encoding'] || '');
  if (f.br && /\bbr\b/.test(ae)) return ['br', f.br];
  if (f.gz && /\bgzip\b/.test(ae)) return ['gzip', f.gz];
  return [null, f.body];
}
// Sends a prepared answer: { body, gz?, br?, etag, type, cache }. 304 when the client already has it.
function sendPrepared(req, res, f, status = 200, extra = {}) {
  const headers = { ...BASE_HEADERS, 'Content-Type': f.type, ETag: f.etag, 'Cache-Control': f.cache, Vary: 'Accept-Encoding', ...extra };
  if (String(req.headers['if-none-match'] || '').split(/\s*,\s*/).includes(f.etag)) { res.writeHead(304, headers); return res.end(); }
  const [enc, bytes] = pickEncoding(req, f);
  if (enc) headers['Content-Encoding'] = enc;
  headers['Content-Length'] = bytes.length;
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : bytes);
}
function sendJson(res, status, obj, cache = 'no-store', extra = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cache, 'Content-Length': body.length, ...extra });
  res.end(body);
}
// JSON bytes already at hand (from the shared cache): sent as they are, not parsed and written out again.
function sendJsonBytes(req, res, body, cache) {
  res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cache, 'Content-Length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
}
// A JSON answer prepared once (compressed for the internet) for many requests.
// Compressed off the main thread: the event list is a few MB, and every open request would wait for a gzipSync.
async function prepareJson(obj, cache) {
  const body = Buffer.from(JSON.stringify(obj));
  return { body, gz: await gzip(body, { level: 6 }), br: null, etag: `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 22)}"`, type: 'application/json; charset=utf-8', cache };
}

// ---- the visitor ----
// Only the gateway reaches this pod (NetworkPolicy), through the edge and Anubis on loopback: CF-Connecting-IP is
// Cloudflare's, passed on by the gateway. An IPv6 visitor counts by its /64.
function clientKey(req) {
  const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.socket.remoteAddress || '').trim();
  return net.isIP(ip) ? scopeKey(ip) : 'unknown'; // the edge's rule: IPv4 whole, IPv6 by its /64, however it is written
}
// Per-pod limits per visitor, in the spirit of the Windows ones (security.js rateLimit). With several pods a visitor can
// get up to that many times as much; the gateway's own per-address limit and Cloudflare's rule sit in front.
const hits = new Map();
function allow(scope, req, limit, windowMs = 60_000) {
  const k = `${scope}|${clientKey(req)}`, now = Date.now();
  let h = hits.get(k);
  if (!h || now - h.start > windowMs) {
    // Bounded: a flood of new addresses drops the finished windows first and then, at the cap, refuses new visitors
    // (those already counted carry on) instead of growing without end.
    if (!h && hits.size >= MAX_HITS) { sweepHits(now, windowMs); if (hits.size >= MAX_HITS) return false; }
    h = { start: now, n: 0, windowMs }; hits.set(k, h);
  }
  return ++h.n <= limit;
}
const MAX_HITS = 200_000;
function sweepHits(now = Date.now()) { for (const [k, h] of hits) if (now - h.start > (h.windowMs || 60_000)) hits.delete(k); }
setInterval(sweepHits, 60_000).unref();
const tooMany = (res, sec = 60) => sendJson(res, 429, { error: 'Too many requests. Try again later.' }, 'no-store', { 'Retry-After': String(sec) });

// ---- the pipeline's status and the brief, from the database ----
const kvCache = new Map(); // key -> { at, value }
async function kv(key, maxAgeMs) {
  const hit = kvCache.get(key);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.value;
  try {
    const r = await getPool().query('SELECT value FROM kv WHERE key = $1', [key]);
    const value = r.rows[0]?.value ?? null;
    kvCache.set(key, { at: Date.now(), value });
    return value;
  } catch { return hit?.value ?? null; }
}
const pipelineStatus = () => kv('public:status', 4_000);
// A status written more than 2 minutes ago means the pipeline has stopped writing (the publisher refreshes it every 30 s).
async function problems() {
  const out = [];
  if (!dbState.ok) out.push('database unreachable');
  const s = await pipelineStatus();
  if (!s) out.push('pipeline has not reported');
  else {
    if (Date.now() - Date.parse(s.at || 0) > 120_000) out.push('pipeline has not reported in 2 min');
    for (const p of s.problems || []) out.push(p);
  }
  if (!feed.loaded) out.push('feed not loaded');
  return [...new Set(out)];
}
// security.js publicView: whether something works, never why not.
const PRIVATE_KEYS = new Set(['calls', 'unresolved', 'model', 'cost', 'markets']);
function publicView(v, depth = 0) {
  if (Array.isArray(v)) return depth > 6 ? [] : v.map((x) => publicView(x, depth + 1));
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) { if (PRIVATE_KEYS.has(k)) continue; out[k] = (k === 'error' || k === 'lastError') ? (x ? 'unavailable' : null) : depth > 6 ? null : publicView(x, depth + 1); }
  return out;
}
async function publicStatus() {
  const s = await pipelineStatus();
  return { now: new Date().toISOString(), triage: s?.triage || { mode: 'heuristic' }, events: feed.events.size, build: BUILD };
}

// ---- the live map ----
const feed = new WireFeed({ log });
const readiness = createReadiness({ feed, dbState, ping: pingDb });
// /api/events: two lists (the last day, everything live), rebuilt at most every LIST_MS and only when the feed changed.
const LIST_MS = 2_000;
const lists = new Map(); // hours -> { version, at, prepared }
async function eventList(hours) {
  const hit = lists.get(hours);
  if (hit && (hit.version === feed.version || Date.now() - hit.at < LIST_MS)) return hit.prepared;
  if (hit?.building) return hit.building; // one build at a time; everyone waiting gets it
  const version = feed.version;
  const building = (async () => {
    const s = await pipelineStatus();
    const events = feed.list(hours).slice(0, MAX_LIST).map(listWire);
    const prepared = await prepareJson({ events, categories: s?.categories || [], now: new Date().toISOString() }, 'public, max-age=5, s-maxage=10, stale-while-revalidate=30');
    lists.set(hours, { version, at: Date.now(), prepared });
    return prepared;
  })();
  lists.set(hours, { ...(hit || { version: -1, at: 0, prepared: null }), building });
  try { return await building; } catch (e) { if (lists.get(hours)?.building === building) lists.delete(hours); throw e; }
}

// One event in full (the story timeline): the pipeline's own row, at most one flush (15 s) old; an event too new for
// that is answered from the feed (its newest 40 sources).
async function fullEvent(id) {
  const key = `ev:${id}`;
  const cached = await getBuf(key);
  if (cached) return cached.length ? JSON.parse(cached) : null;
  let event = null;
  try { event = (await getPool().query('SELECT data FROM events WHERE id = $1', [id])).rows[0]?.data || null; } catch { /* below */ }
  if (!event) event = feed.get(id);
  else if (!feed.get(id)) event = null; // the pipeline already let it go; its row goes at the next flush
  const json = event ? JSON.stringify(event) : '';
  if (json.length < 1_000_000) setBuf(key, Buffer.from(json), 15);
  return event;
}

// ---- the archive ----
// Same budget as on Windows: every visitor together gets ARCHIVE_PER_MIN searches a minute that miss the shared cache,
// and each pod runs two at a time with a short queue.
const ARCHIVE_PER_MIN = 120, SCANS = 2, QUEUE = 20;
let scans = 0, localBudget = { minute: 0, n: 0 };
const waiting = [];
async function slot() {
  if (scans < SCANS) { scans++; return; }
  if (waiting.length >= QUEUE) throw Object.assign(new Error('busy'), { status: 503 });
  await new Promise((r) => waiting.push(r));
}
const done = () => { const n = waiting.shift(); if (n) n(); else scans--; };
async function archive(query) {
  const key = `arch:${crypto.createHash('sha1').update(JSON.stringify(query)).digest('base64url')}`;
  const cached = await getBuf(key);
  if (cached) return JSON.parse(cached);
  // The budget is one counter for all pods; with the cache away each pod keeps its own, so there is always one.
  let n = await countMinute('arch-budget');
  if (n === null) { const m = Math.floor(Date.now() / 60_000); if (localBudget.minute !== m) localBudget = { minute: m, n: 0 }; n = ++localBudget.n; }
  if (n > ARCHIVE_PER_MIN) throw Object.assign(new Error('budget'), { status: 429 });
  await slot();
  try {
    const events = await archiveSearch(query);
    setBuf(key, Buffer.from(JSON.stringify(events)), 60);
    return events;
  } finally { done(); }
}
const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');

// ---- the live stream ----
const STREAM_TOTAL = Number(env.STREAM_MAX) || 3000, STREAM_PER_CLIENT = 4;
const streams = new Map(); // client -> open count
const pendingUpdates = new Map();
function flushUpdates() { const batch = [...pendingUpdates.values()]; pendingUpdates.clear(); for (const e of batch) broadcast('event.update', e); }
feed.on('new', (e) => broadcast('event.new', e));
feed.on('update', (e) => { if (!pendingUpdates.size) setImmediate(flushUpdates); pendingUpdates.set(e.id, e); });
feed.on('remove', (e) => { pendingUpdates.delete(e.id); broadcast('event.remove', e); });
setInterval(async () => { if (clients.size) broadcast('status', await publicStatus()); }, 5_000).unref();
setInterval(pingAll, 20_000).unref();

// ---- on to Windows ----
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
const MAX_INFLIGHT = Number(env.WINDOWS_MAX_INFLIGHT) || 64;
let inflight = 0;
const stats = { proxied: 0, proxyErrors: 0, cached: 0, refused: 0 };
// path: what to ask Windows for (default: the request's own URL).
function proxy(req, res, { cacheKey = null, ttl = 0, path: upPath = req.url } = {}) {
  if (inflight >= MAX_INFLIGHT) { stats.refused++; return sendJson(res, 503, { error: 'Busy. Try again in a moment.' }, 'no-store', { 'Retry-After': '5' }); }
  inflight++; stats.proxied++;
  // One release per request, whichever of end, error, timeout or a closed client comes first (or several of them).
  let released = false;
  const release = () => { if (!released) { released = true; inflight--; } };
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
  const up = http.request({ host: WINDOWS.hostname, port: WINDOWS.port || 80, method: req.method, path: upPath, headers, agent, timeout: 60_000 }, (reply) => {
    const out = {};
    for (const [k, v] of Object.entries(reply.headers)) if (!HOP.has(k)) out[k] = v;
    const json = /^application\/json/.test(String(reply.headers['content-type'] || ''));
    const size = Number(reply.headers['content-length']);
    // Kept for everyone only when it is a plain JSON answer of a known, modest size.
    if (cacheKey && reply.statusCode === 200 && json && !reply.headers['set-cookie'] && !reply.headers['content-encoding'] && size >= 0 && size <= MAX_CACHED) {
      const chunks = [];
      let got = 0;
      reply.on('data', (c) => { got += c.length; if (got > MAX_CACHED) { release(); reply.destroy(); res.destroy(); return; } chunks.push(c); });
      reply.on('end', () => {
        release();
        if (res.destroyed) return;
        const body = Buffer.concat(chunks);
        setBuf(cacheKey, body, ttl);
        res.writeHead(200, { ...out, 'cache-control': `public, max-age=${ttl}`, 'content-length': body.length });
        res.end(req.method === 'HEAD' ? undefined : body);
      });
      reply.on('error', () => { release(); res.destroy(); });
      return;
    }
    res.writeHead(reply.statusCode || 502, out);
    res.socket?.setNoDelay?.(true);
    reply.pipe(res);
    reply.on('end', release); reply.on('error', () => { release(); res.destroy(); });
  });
  up.on('timeout', () => up.destroy(new Error('timeout')));
  up.on('error', () => {
    if (!released) stats.proxyErrors++;
    release();
    if (!res.headersSent) sendJson(res, 502, { error: 'This part of NewsMap is not answering right now. Try again in a moment.' });
    else res.destroy();
  });
  res.on('close', () => { release(); if (!res.writableFinished) up.destroy(); });
  req.pipe(up);
}
// Map layers whose data is still in the Windows pipeline's memory: how long one fetched answer serves everyone, and
// the query parameters each one reads (server/routes/layers.js). The cache key and the request sent on are built from
// those alone, in one order, so a made-up parameter neither misses the cache nor fills it; a visitor also gets a
// budget of misses, and an answer over MAX_CACHED is passed on but not kept (Valkey is shared with the gateway).
const LAYER_MISSES_PER_MIN = 120;
async function proxyCached(req, res, url, ttl, allowed) {
  const upPath = layerPath(url.pathname, url.searchParams, allowed);
  const key = `layer:${crypto.createHash('sha1').update(upPath).digest('base64url')}`;
  const body = await getBuf(key);
  if (body) { stats.cached++; return sendJsonBytes(req, res, body, `public, max-age=${ttl}`); }
  if (!allow('layer-miss', req, LAYER_MISSES_PER_MIN)) return tooMany(res, 30);
  proxy(req, res, { cacheKey: key, ttl, path: upPath });
}

// ---- requests ----
// A path segment as text; null when it is not valid percent-encoding (a 400, not a thrown URIError).
const segment = (v) => { try { return decodeURIComponent(v); } catch { return null; } };
const escHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const siteOrigin = (req) => { const h = String(req.headers.host || '').toLowerCase(); return `https://${PUBLIC_HOSTS.includes(h) ? h : PUBLIC_HOSTS[0]}`; };

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  // Signed in (the gateway adds its header only then), or anything that writes: Windows, exactly as before.
  if (req.headers['x-sphere-auth'] || !['GET', 'HEAD'].includes(req.method)) return proxy(req, res);
  if (!allow('api', req, 600)) return tooMany(res);

  if (p === '/healthz' || p === '/api/health') {
    const list = await problems();
    return sendJson(res, list.length ? 503 : 200, p === '/healthz' ? { ok: !list.length, problems: list, build: buildInfo(REPO) } : { ok: !list.length }, 'no-store');
  }
  if (p === '/api/me') return sendJson(res, 200, { authed: false, local: false, user: null, sphere: /\.spherein\.space$/.test(String(req.headers.host || '').toLowerCase()) }, 'no-store');
  if (p === '/api/events') {
    if (!allow('events-list', req, 30)) return tooMany(res);
    const s = await pipelineStatus();
    const hours = (Number(url.searchParams.get('hours')) || 24) <= 24 ? 24 : Number(s?.maxAgeHours) || 72;
    return sendPrepared(req, res, await eventList(hours));
  }
  let m;
  if ((m = /^\/api\/events\/([^/]{1,80})$/.exec(p))) {
    if (!allow('events-one', req, 60)) return tooMany(res);
    const id = segment(m[1]);
    if (id === null) return sendJson(res, 400, { error: 'Bad request' });
    const event = await fullEvent(id);
    return event ? sendJson(res, 200, { event }, 'public, max-age=10') : sendJson(res, 404, { error: 'Not found' }, 'public, max-age=10');
  }
  if (p === '/api/archive') {
    if (!allow('archive', req, 20)) return tooMany(res);
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
    const q = { q: String(url.searchParams.get('q') || '').slice(0, 200), from: day(url.searchParams.get('from')), to: day(url.searchParams.get('to')), id: String(url.searchParams.get('id') || '').slice(0, 40), limit };
    try { return sendJson(res, 200, { events: await archive(q), now: new Date().toISOString() }, 'public, max-age=60'); }
    catch (e) {
      if (e.status === 429 || e.status === 503) return sendJson(res, e.status, { error: 'The archive is busy. Try again in a minute.' }, 'no-store', { 'Retry-After': '60' });
      reportRequest(e, req, p);
      return sendJson(res, 500, { error: 'The archive could not be searched' });
    }
  }
  if (p === '/api/digest') {
    const d = await kv('doc:digest.json', 30_000);
    return sendJson(res, 200, publicView(d), 'public, max-age=60');
  }
  if (p === '/api/stream') {
    if (!allow('stream-open', req, 30)) return tooMany(res, 30);
    const k = clientKey(req), n = streams.get(k) || 0;
    if (clients.size >= STREAM_TOTAL || n >= STREAM_PER_CLIENT) return sendJson(res, 429, { error: 'Too many open streams' }, 'no-store', { 'Retry-After': '30' });
    // The status first: a slot taken before an await is never given back when the visitor leaves during it, or when
    // it throws (openStream is what hooks the release to the connection).
    const status = await publicStatus();
    if (req.destroyed || res.destroyed) return;
    const open = streams.get(k) || 0;
    if (clients.size >= STREAM_TOTAL || open >= STREAM_PER_CLIENT) return sendJson(res, 429, { error: 'Too many open streams' }, 'no-store', { 'Retry-After': '30' });
    streams.set(k, open + 1);
    let released = false;
    const release = () => { if (released) return; released = true; const left = (streams.get(k) || 1) - 1; if (left > 0) streams.set(k, left); else streams.delete(k); };
    // openStream takes an Express-like res; Node's res has everything it uses.
    try { return openStream(req, res, status, release); } catch (e) { release(); throw e; }
  }
  if ((m = /^\/e\/([^/]{1,200})$/.exec(p))) {
    if (!allow('share', req, 30)) return tooMany(res);
    const raw = segment(m[1]);
    if (raw === null) return sendJson(res, 400, { error: 'Bad request' });
    const id = raw.slice(0, 40);
    let ev = feed.get(id);
    if (!ev && /^[\w-]{1,40}$/.test(id)) ev = (await archive({ q: '', from: '', to: '', id, limit: 1 }).catch(() => []))[0];
    const title = ev ? ev.headline : 'News';
    const desc = ev ? `${ev.summary || ''} ${ev.place ? `(${ev.place}${ev.country && ev.country !== ev.place ? `, ${ev.country}` : ''})` : ''}`.trim() : 'Live world news map';
    const meta = `<meta property="og:title" content="${escHtml(title)}" /><meta property="og:description" content="${escHtml(desc)}" /><meta property="og:type" content="article" /><meta property="og:url" content="${escHtml(`${siteOrigin(req)}/e/${encodeURIComponent(id)}`)}" /><meta name="description" content="${escHtml(desc)}" />`;
    const html = indexHtml.replace('<title>News</title>', () => `<title>${escHtml(title)}</title>${meta}`).replace(/(href|src)="([^"/:#][^":]*)"/g, '$1="/$2"');
    const body = Buffer.from(html);
    return sendPrepared(req, res, { body, gz: await gzip(body), etag: `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`, type: 'text/html; charset=utf-8', cache: 'public, max-age=60' });
  }
  for (const [re, ttl, allowed] of LAYERS) if (re.test(p)) return ttl ? proxyCached(req, res, url, ttl, allowed) : proxy(req, res);
  const f = files.get(p === '/' ? '/index.html' : p === '/admin' ? '/admin.html' : p);
  if (f) return sendPrepared(req, res, f);
  return proxy(req, res);
}

// The route a failure is filed under: never an id or anything else a visitor asked for.
const routeName = (url) => {
  const p = String(url || '').split('?')[0];
  if (p.startsWith('/e/')) return '/e/:id';
  if (p.startsWith('/api/events/')) return '/api/events/:id';
  return p === '/' || files.has(p) || /^\/(healthz|api\/(me|events|archive|digest|stream|health))$/.test(p) ? p : '/other';
};

const server = http.createServer((req, res) => {
  res.setHeader('X-NewsMap-Tier', 'cluster'); // which tier answered (the Windows NewsMap sends none)
  handle(req, res).catch((e) => {
    console.error('[public] request failed:', e.code || e.message);
    reportRequest(e, req, routeName(req.url));
    if (!res.headersSent) sendJson(res, 500, { error: 'Request failed' }); else res.destroy();
  });
});
server.headersTimeout = 15_000; server.requestTimeout = 30_000; server.keepAliveTimeout = 65_000;

// Probes, on their own port: never through Anubis, never rate limited.
const probes = http.createServer(async (req, res) => {
  if (req.url === '/livez') return sendJson(res, 200, { ok: true });
  if (req.url === '/readyz') { const r = readiness(); return sendJson(res, r.status, r.body); }
  // The Anubis sidecar's liveness (it listens on loopback only): can its port be opened?
  if (req.url === '/anubisz') {
    const t = new URL(env.EDGE_TARGET || 'http://127.0.0.1:8923');
    const ok = await new Promise((resolve) => { const s = net.connect(Number(t.port), t.hostname, () => { s.destroy(); resolve(true); }); s.setTimeout(2000, () => { s.destroy(); resolve(false); }); s.on('error', () => resolve(false)); });
    return sendJson(res, ok ? 200 : 503, { ok });
  }
  if (req.url === '/statusz') return sendJson(res, 200, { db: dbState, feed: feed.status(), cache: cacheStatus(), streams: clients.size, inflight, ...stats, rssMb: Math.round(process.memoryUsage().rss / 1048576), build: BUILD });
  sendJson(res, 404, { error: 'Not found' });
});

async function main() {
  process.env.NEWSMAP_ROLE ||= 'newsmap-public';
  probes.listen(PROBE_PORT, '0.0.0.0');
  startCache();
  errors.install().start();
  await boot({ preload: false, legacy: false, kv: false, log });
  await feed.start();
  log(`[public] feed loaded: ${feed.events.size} events, seq ${feed.seq}`);
  await new Promise((r) => server.listen(PORT, BIND, r));
  log(`[public] http://${BIND}:${PORT} (Windows: ${WINDOWS.origin}, build ${BUILD})`);
  if (env.EDGE_BIND) {
    const [host, port] = [env.EDGE_BIND.slice(0, env.EDGE_BIND.lastIndexOf(':')), Number(env.EDGE_BIND.slice(env.EDGE_BIND.lastIndexOf(':') + 1))];
    // Signed-in requests skip Anubis: they go on to Windows, whose own edge checks the sign-in and its Anubis the rest.
    const edge = createEdge({ target: env.EDGE_TARGET || 'http://127.0.0.1:8923', backend: `http://127.0.0.1:${PORT}`, trusted: (req) => Boolean(req.headers['x-sphere-auth']), trustForwarded: true });
    edge.keepAliveTimeout = 65_000;
    await new Promise((r) => edge.listen(port, host, r));
    log(`[public] edge http://${env.EDGE_BIND} -> ${env.EDGE_TARGET || 'http://127.0.0.1:8923'}`);
  }
}
// Kubernetes stops a pod with SIGTERM: stop taking requests, let open answers finish, then go.
process.on('SIGTERM', () => { server.close(); errors.close(); for (const res of clients.keys()) res.end(); setTimeout(() => process.exit(0), 2_000).unref(); });
main().catch((e) => { console.error('[public] start failed:', e); process.exit(1); });
