// The public, unauthenticated feeds that are either exempt from the gateway's browser check (/api/health) or big
// enough to matter when a script hammers them (/api/events, /api/stream). Kept apart from index.js so they can be
// tested without starting the whole server.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isAuthed } from './auth.js';
import { clientIp, clientKey, isLocalRequest, rateLimit } from './security.js';
import { listWire } from './stream.js';
import { health, buildInfo } from './sphere-kit.js';

const gzip = promisify(zlib.gzip);
// The repository root: /healthz names the build running from it (sphere-kit buildInfo; git runs once, then cached).
const REPO = fileURLToPath(new URL('..', import.meta.url));

// Liveness for an uptime probe: 200 while sources are being polled and triage is keeping up, 503 otherwise. The gateway
// lets this path through unchallenged, so the public answer is only { ok }; the details (problems, queue, triage
// mode, tunnel, uptime) are for this PC (restart-task.ps1, the desktop shell) and signed-in users.
// `check()` returns { problems: string[], details: object }.
export function healthRoute(app, check) {
  app.get('/api/health', (req, res) => {
    const { problems, details } = check();
    const status = problems.length ? 503 : 200;
    if (!isLocalRequest(req) && !isAuthed(req)) return res.status(status).json({ ok: !problems.length });
    res.status(status).json({ ok: !problems.length, problems, ...details });
  });
  // The shared spherein.space health path (auth-spherein-space docs/conventions.md): { ok, problems }, 200 or 503,
  // from the same check. Open like /api/health; the public answer names only the problems with fixed wording (a
  // triage fallback reason can carry an upstream error message), this PC and signed-in users get them as they are.
  app.get('/healthz', (req, res) => {
    const { problems, details } = check();
    const full = isLocalRequest(req) || isAuthed(req);
    const shown = full ? problems : publicProblems(problems);
    // The writer lock's state (leader.js) is for this PC and signed-in users only: it names a database session.
    res.set('Cache-Control', 'no-store').status(problems.length ? 503 : 200).json(health(!problems.length, { problems: shown, ...(full && details?.writer ? { writer: details.writer } : {}), build: buildInfo(REPO) }));
  });
}
const PUBLIC_PROBLEMS = new Set(['no source polled in 15 min', 'triage has not run in 30 min', 'database unreachable', 'writer lock lost']);
export const publicProblems = (problems) => [...new Set(problems.map((p) => (PUBLIC_PROBLEMS.has(p) ? p : 'triage is in fallback mode')))];

// The live list is the biggest public answer (thousands of events). Each event travels trimmed to what the map and
// its popup show (listWire); the story timeline fetches one event in full. The serialised list is kept for a few
// seconds per window, so a burst of requests costs one serialisation, and it carries an ETag: a page that already has
// the current list gets a 304 with no body. At most `max` events, the most recently active first.
// The page asks for 24 hours or more and filters shorter windows itself, so there are only two lists: the last day
// and everything live. Any other value snaps to one of them, which keeps the cache at two entries.
// The list is kept as the bytes that go out (4 MB for a day, 9 MB for everything live), not as a string: a string of
// that size took twice the memory and was converted to bytes again for every request. A list nobody has asked for in
// IDLE_MS is dropped. Over the internet it travels gzipped (about a fifth of the size), compressed off the main thread
// once per list and only when such a request comes; a program on this PC gets it plain, which costs nothing to send.
export function eventListRoute(app, { list, categories, maxAgeHours, ttlMs = 10_000, max = 4000, perMinute = 30 }) {
  const IDLE_MS = 60_000;
  const cache = new Map(); // hours -> { at, usedAt, body (Buffer), etag, gz (Promise of a Buffer, once asked for) }
  const sweep = setInterval(() => { for (const [k, e] of cache) if (Date.now() - e.usedAt > IDLE_MS) cache.delete(k); }, IDLE_MS);
  sweep.unref();
  const build = (hours) => {
    const hit = cache.get(hours);
    if (hit && Date.now() - hit.at < ttlMs) { hit.usedAt = Date.now(); return hit; }
    // ISO times sort as plain strings; localeCompare over 4,000 events was the slow way to do the same.
    const lu = (e) => String(e.lastUpdate || '');
    const events = list(hours).sort((a, b) => (lu(a) < lu(b) ? 1 : lu(a) > lu(b) ? -1 : 0)).slice(0, max).map(listWire);
    const body = Buffer.from(JSON.stringify({ events, categories: categories(), now: new Date().toISOString() }));
    const entry = { at: Date.now(), usedAt: Date.now(), body, etag: `W/"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 22)}"`, gz: null };
    cache.set(hours, entry);
    return entry;
  };
  const acceptsGzip = (req) => String(req.headers['accept-encoding'] || '').toLowerCase().split(',').some((p) => { const [name, q] = p.trim().split(/\s*;\s*q=/); return name === 'gzip' && (q === undefined || Number(q) > 0); });
  const sendBytes = (res, bytes) => { if (res.destroyed) return; res.set('Content-Length', String(bytes.length)); res.end(bytes); };
  app.get('/api/events', rateLimit('events-list', perMinute), (req, res) => {
    const hours = (Number(req.query.hours) || 24) <= 24 ? 24 : maxAgeHours;
    const entry = build(hours);
    res.set({ 'Cache-Control': 'private, max-age=10', ETag: entry.etag, Vary: 'Accept-Encoding' });
    if (String(req.headers['if-none-match'] || '').split(/\s*,\s*/).includes(entry.etag)) return res.status(304).end();
    res.type('json');
    if (isLocalRequest(req) || !acceptsGzip(req)) return sendBytes(res, entry.body);
    entry.gz ||= gzip(entry.body, { level: 5 });
    entry.gz.then((gz) => { if (!res.destroyed) res.set('Content-Encoding', 'gzip'); sendBytes(res, gz); }, () => sendBytes(res, entry.body));
  });
}

// Open live streams per client, by its real address (clientIp; an IPv6 client by its /64). Every window on this PC
// shares one address, and a page that reopens its stream can overlap its old one for a moment, so this PC gets more
// room than one internet visitor. Returns a release function, or null when the client is at its limit.
export function streamSlots({ total = 200, local = 12, remote = 4, open = () => 0 } = {}) {
  const counts = new Map();
  return (req) => {
    const here = isLocalRequest(req), key = clientKey(clientIp(req)), cap = here ? local : remote;
    // The total is for the internet. This PC has its own small cap, so visitors holding every shared slot cannot
    // shut its owner out.
    if ((!here && open() >= total) || (counts.get(key) || 0) >= cap) return null;
    counts.set(key, (counts.get(key) || 0) + 1);
    let released = false;
    return () => { if (released) return; released = true; const n = (counts.get(key) || 1) - 1; if (n) counts.set(key, n); else counts.delete(key); };
  };
}
