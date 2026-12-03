// The public, unauthenticated feeds that are either exempt from the gateway's browser check (/api/health) or big
// enough to matter when a script hammers them (/api/events, /api/stream). Kept apart from index.js so they can be
// tested without starting the whole server.
import crypto from 'node:crypto';
import { isAuthed } from './auth.js';
import { clientIp, clientKey, isLocalRequest, rateLimit } from './security.js';
import { listWire } from './stream.js';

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
}

// The live list is the biggest public answer (thousands of events). Each event travels trimmed to what the map and
// its popup show (listWire); the story timeline fetches one event in full. The serialised list is kept for a few
// seconds per window, so a burst of requests costs one serialisation, and it carries an ETag: a page that already has
// the current list gets a 304 with no body. At most `max` events, the most recently active first.
// The page asks for 24 hours or more and filters shorter windows itself, so there are only two lists: the last day
// and everything live. Any other value snaps to one of them, which keeps the cache at two entries.
export function eventListRoute(app, { list, categories, maxAgeHours, ttlMs = 10_000, max = 4000, perMinute = 30 }) {
  const cache = new Map(); // hours -> { at, body, etag }
  const build = (hours) => {
    const hit = cache.get(hours);
    if (hit && Date.now() - hit.at < ttlMs) return hit;
    const events = list(hours).sort((a, b) => String(b.lastUpdate || '').localeCompare(String(a.lastUpdate || ''))).slice(0, max).map(listWire);
    const body = JSON.stringify({ events, categories: categories(), now: new Date().toISOString() });
    const entry = { at: Date.now(), body, etag: `W/"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 22)}"` };
    cache.set(hours, entry);
    return entry;
  };
  app.get('/api/events', rateLimit('events-list', perMinute), (req, res) => {
    const hours = (Number(req.query.hours) || 24) <= 24 ? 24 : maxAgeHours;
    const entry = build(hours);
    res.set({ 'Cache-Control': 'private, max-age=10', ETag: entry.etag });
    if (String(req.headers['if-none-match'] || '').split(/\s*,\s*/).includes(entry.etag)) return res.status(304).end();
    res.type('json').send(entry.body);
  });
}

// Open live streams per client, by its real address (clientIp; an IPv6 client by its /64). Every window on this PC
// shares one address, and a page that reopens its stream can overlap its old one for a moment, so this PC gets more
// room than one internet visitor. Returns a release function, or null when the client is at its limit.
export function streamSlots({ total = 200, local = 12, remote = 4, open = () => 0 } = {}) {
  const counts = new Map();
  return (req) => {
    const key = clientKey(clientIp(req)), cap = isLocalRequest(req) ? local : remote;
    if (open() >= total || (counts.get(key) || 0) >= cap) return null;
    counts.set(key, (counts.get(key) || 0) + 1);
    let released = false;
    return () => { if (released) return; released = true; const n = (counts.get(key) || 1) - 1; if (n) counts.set(key, n); else counts.delete(key); };
  };
}
