import './log.js';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, DATA_DIR } from './config.js';
import { store, searchArchive } from './store.js';
import { startScheduler, getSources, setSourceEnabled, retrySource, sourceSummary } from './ingest/scheduler.js';
import { startTriage, triageStatus, CATEGORIES } from './triage.js';
import { streamAnswer } from './ask.js';
import { startTraffic, queryTraffic, trafficNear, trafficStatus, trafficTrack } from './traffic.js';
import { startElections, listElections, electionsStatus } from './elections.js';
import { startHappenings, queryHappenings, cityHappenings, happeningsStatus } from './happenings.js';
import { requireAuth, isAuthed, login, logout, me, oauthStart, oauthCallback, migratePassword, changePassword } from './auth.js';
import { securityHeaders, sameOrigin, rateLimit, captcha } from './security.js';
import { persistEnv } from './settings.js';
import { startMemoryGuard } from './memory.js';
import { usageSummary, startUsageLog } from './usage.js';
import { startWatch, nowPayload, skipCurrent, addCurrent, testTitle } from './watch.js';
import { startAnime, animeEnabled, getSchedule, getMedia, searchAnime, accountInfo, getLists, saveEntry, removeEntry, disconnect as animeDisconnect, connectStart, connectCallback, animeStatus, setAdultContent } from './anime.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
await migratePassword();
app.disable('x-powered-by');
// Trust forwarding headers only from an explicitly configured proxy network.
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY.split(',').map((s) => s.trim()));
app.use(securityHeaders, sameOrigin);
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(here, '..', 'public'), { etag: false, maxAge: 0 }));
// Admin page (pipeline, models, traffic, elections, sources). The page is static; everything it shows comes from
// login-protected endpoints.
app.get('/admin', (_req, res) => res.sendFile(path.join(here, '..', 'public', 'admin.html')));
// Shareable event link: /e/<id> serves the map with the event focused, with title tags for link previews.
const indexHtml = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
const escHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
app.get('/e/:id', (req, res) => {
  const id = String(req.params.id).slice(0, 40);
  const ev = store.events.get(id) || searchArchive({ id, limit: 1 })[0];
  const title = ev ? ev.headline : 'News';
  const desc = ev ? `${ev.summary || ''} ${ev.place ? `(${ev.place}${ev.country && ev.country !== ev.place ? `, ${ev.country}` : ''})` : ''}`.trim() : 'Live world news map';
  const meta = `<meta property="og:title" content="${escHtml(title)}" /><meta property="og:description" content="${escHtml(desc)}" /><meta property="og:type" content="article" /><meta property="og:url" content="${escHtml(`${config.publicUrl}/e/${id}`)}" /><meta name="description" content="${escHtml(desc)}" />`;
  // Relative asset paths become absolute so they resolve from /e/<id>.
  res.type('html').send(indexHtml.replace('<title>News</title>', `<title>${escHtml(title)}</title>${meta}`).replace(/(href|src)="([^"/:#][^":]*)"/g, '$1="/$2"'));
});
// Liveness for an uptime probe: 200 while sources are being polled and triage is keeping up, 503 otherwise.
app.get('/api/health', (_req, res) => {
  const t = triageStatus();
  const lastPoll = sourceSummary().lastPollAt;
  const stale = (iso, mins) => !iso || Date.now() - Date.parse(iso) > mins * 60_000;
  const problems = [];
  if (stale(lastPoll, 15)) problems.push('no source polled in 15 min');
  if (t.mode === 'claude' && store.queued > 50 && stale(store.stats.lastTriageAt, 30)) problems.push('triage has not run in 30 min');
  if (t.mode === 'heuristic' && config.apiKey) problems.push(t.reason);
  res.status(problems.length ? 503 : 200).json({ ok: !problems.length, problems, uptimeSec: Math.round(process.uptime()), events: store.events.size, queued: store.queued, triage: t.mode, lastTriageAt: store.stats.lastTriageAt, lastPollAt: lastPoll, now: new Date().toISOString() });
});
// Past events (older than the live window) from data/archive: ?q=words&from=YYYY-MM-DD&to=YYYY-MM-DD&id=ev_x&limit=200
app.get('/api/archive', (req, res) => {
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  res.json({ events: searchArchive({ q: String(req.query.q || '').slice(0, 200), from: day(req.query.from), to: day(req.query.to), id: String(req.query.id || '').slice(0, 40), limit }), now: new Date().toISOString() });
});
app.get('/api/captcha', rateLimit('captcha', 15), captcha);
app.post('/api/login', rateLimit('login', 10, 10 * 60_000), login);
app.post('/api/logout', logout);
app.get('/api/me', me);
app.post('/api/admin/password', requireAuth, changePassword);
// Rendering benchmark results from public/perf.js (open /?perf=1 in the browser under test).
app.post(['/api/diag', '/api/perf'], requireAuth, rateLimit('diagnostics', 10), (req, res) => { fs.promises.writeFile(path.join(DATA_DIR, 'perf-last.json'), JSON.stringify(req.body, null, 1)).catch(() => {}); res.json({ ok: true }); });
// AniList (anime calendar): /auth/anilist -> anilist.co -> /auth/callback (the redirect URL registered with the client).
app.get('/auth/anilist', requireAuth, connectStart);
app.get('/auth/callback', requireAuth, connectCallback);
// OAuth2: /auth/google?next=/admin -> provider -> /auth/google/callback -> session cookie -> next
app.get('/auth/:provider', rateLimit('oauth', 20), oauthStart);
app.get('/auth/:provider/callback', rateLimit('oauth-callback', 20), oauthCallback);

// ---- SSE ----
const clients = new Set();
const streamCounts = new Map();
function writeClient(res, payload) {
  // A suspended/slow browser must not accumulate an unlimited event buffer.
  if (res.destroyed || res.writableLength > 256 * 1024) { res.destroy(); return; }
  res.write(payload);
}
function broadcast(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) writeClient(res, payload);
}
store.on('event.new', (e) => broadcast('event.new', e));
store.on('event.update', (e) => broadcast('event.update', e));
store.on('event.remove', (e) => broadcast('event.remove', e));
setInterval(() => { if (clients.size) broadcast('status', publicStatus()); }, 5000).unref();

// What the public map needs to know: whether triage is healthy. Everything else is admin-only.
function publicStatus() {
  const t = triageStatus();
  return { now: new Date().toISOString(), triage: { mode: t.mode, reason: t.reason }, hasKey: Boolean(config.apiKey), events: store.events.size };
}
setInterval(() => { for (const res of clients) writeClient(res, ': ping\n\n'); }, 20000).unref();

function statusPayload() {
  return {
    now: new Date().toISOString(), triage: triageStatus(), model: config.model, askModel: config.askModel, stage1Model: config.stage1Model, deskModelWide: config.deskModelWide, minScore: config.minScore, hasKey: Boolean(config.apiKey),
    stats: store.stats, usage: usageSummary(), queue: store.queued, mainQueue: store.queue.length, wideQueue: store.wideQueue.length, candidates: store.candidates.length, events: store.events.size, clients: clients.size,
    traffic: trafficStatus(), elections: electionsStatus(), happenings: happeningsStatus(), anime: animeStatus(),
    sources: sourceSummary(), auth: { publicUrl: config.publicUrl },
  };
}

app.get('/api/stream', (req, res) => {
  if (clients.size >= 200 || (streamCounts.get(req.ip) || 0) >= 6) return res.status(429).json({ error: 'Too many open streams' });
  streamCounts.set(req.ip, (streamCounts.get(req.ip) || 0) + 1);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(`event: status\ndata: ${JSON.stringify(publicStatus())}\n\n`);
  clients.add(res);
  req.on('close', () => { clients.delete(res); const n = (streamCounts.get(req.ip) || 1) - 1; if (n) streamCounts.set(req.ip, n); else streamCounts.delete(req.ip); });
});

app.get('/api/events', (req, res) => {
  const hours = Math.min(config.maxAgeHours, Math.max(1, Number(req.query.hours) || 24));
  res.json({ events: store.listEvents(hours), categories: CATEGORIES, now: new Date().toISOString() });
});

app.get('/api/status', requireAuth, (_req, res) => res.json(statusPayload()));
// Live traffic for the current viewport: ?bbox=west,south,east,north&kinds=air,mil,sea&limit=5000
app.get('/api/traffic', (req, res) => {
  const bbox = String(req.query.bbox || '').split(',').map(Number);
  const kinds = String(req.query.kinds || '').split(',').filter((k) => ['air', 'mil', 'sea'].includes(k));
  res.json(queryTraffic({ bbox: bbox.length === 4 ? bbox : null, kinds, limit: req.query.limit }));
});
app.get('/api/elections', (_req, res) => res.json({ elections: listElections(), status: electionsStatus(), now: new Date().toISOString() }));
app.get('/api/traffic/track', (req, res) => {
  const kind = String(req.query.kind || '');
  if (!['air', 'mil', 'sea'].includes(kind)) return res.status(400).json({ error: 'kind must be air, mil or sea' });
  res.json(trafficTrack(kind, req.query.id));
});
app.get('/api/traffic/near', (req, res) => {
  const lat = Number(req.query.lat), lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return res.status(400).json({ error: 'lat and lon required' });
  res.json(trafficNear(lat, lon, Math.min(1000, Math.max(10, Number(req.query.km) || 150))));
});
// Happenings (concerts, nightlife, sports, festivals...) for the viewport: city bubbles below zoom 9, venues above.
app.get('/api/happenings', (req, res) => {
  const bbox = String(req.query.bbox || '').split(',').map(Number);
  const kinds = String(req.query.kinds || '').split(',').filter(Boolean);
  res.json(queryHappenings({ bbox: bbox.length === 4 && bbox.every(Number.isFinite) ? bbox : null, zoom: Number(req.query.zoom) || 2, kinds }));
});
app.get('/api/happenings/city', (req, res) => res.json(cityHappenings(String(req.query.key || ''), String(req.query.kinds || '').split(',').filter(Boolean))));
// Anime calendar (AniList). The week's schedule and the connected account's list; no Claude tokens involved.
const animeErr = (res, e) => res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 502).json({ error: e.message });
app.get('/api/anime/schedule', (req, res) => res.json({ ...getSchedule(), adult: config.anime.adult, account: isAuthed(req) ? accountInfo() : { connected: false, configured: true, loginRequired: true }, now: new Date().toISOString() }));
app.post('/api/anime/settings', requireAuth, async (req, res) => {
  if (typeof req.body?.adult !== 'boolean') return res.status(400).json({ error: 'adult must be a boolean' });
  await persistEnv({ ANIME_ADULT: String(req.body.adult) });
  await setAdultContent(req.body.adult);
  res.json({ adult: config.anime.adult });
});
// A connected AniList account and screen/window titles are private, including all mutations.
app.use(['/api/anime/me', '/api/anime/list', '/api/anime/entry', '/api/anime/disconnect', '/api/anime/now'], requireAuth);
app.use('/api/anime', rateLimit('anime', 90));
app.get('/api/anime/media/:id', (req, res) => { const id = Number(req.params.id); if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' }); getMedia(id).then((m) => res.json(m)).catch((e) => animeErr(res, e)); });
app.get('/api/anime/search', (req, res) => { const q = String(req.query.q || '').trim().slice(0, 100); if (q.length < 2) return res.json({ results: [] }); searchAnime(q).then((results) => res.json({ results })).catch((e) => animeErr(res, e)); });
app.get('/api/anime/me', (_req, res) => res.json(accountInfo()));
app.get('/api/anime/list', (req, res) => getLists({ force: req.query.refresh === '1' }).then((l) => res.json(l)).catch((e) => animeErr(res, e)));
app.post('/api/anime/entry', (req, res) => {
  const b = req.body || {}, mediaId = Number(b.mediaId);
  if (!Number.isInteger(mediaId) || mediaId <= 0) return res.status(400).json({ error: 'mediaId required' });
  if (b.progress != null && (!Number.isSafeInteger(b.progress) || b.progress < 0 || b.progress > 100000)) return res.status(400).json({ error: 'Invalid episode progress' });
  saveEntry({ mediaId, status: b.status ? String(b.status) : undefined, progress: b.progress == null ? undefined : b.progress }).then((r) => res.json(r)).catch((e) => animeErr(res, e));
});
app.delete('/api/anime/entry/:id', (req, res) => { const id = Number(req.params.id); if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' }); removeEntry(id).then((r) => res.json(r)).catch((e) => animeErr(res, e)); });
app.post('/api/anime/disconnect', (_req, res) => { animeDisconnect(); res.json({ ok: true }); });
// Watch detection: what is on screen right now, and the two buttons on the calendar's bar.
app.get('/api/anime/now', (_req, res) => res.json(nowPayload()));
app.post('/api/anime/now/skip', (_req, res) => res.json(skipCurrent()));
app.post('/api/anime/now/add', (_req, res) => addCurrent().then((p) => res.json(p)).catch((e) => animeErr(res, e)));
app.post('/api/anime/now/test', (req, res) => testTitle(String(req.body?.title || '').slice(0, 300), String(req.body?.app || 'librewolf'), { simulate: Boolean(req.body?.simulate), url: String(req.body?.url || '').slice(0, 500) }).then((r) => res.json(r)).catch((e) => animeErr(res, e)));
app.get('/api/sources', requireAuth, (_req, res) => res.json(getSources()));
app.post('/api/sources/:id/enabled', requireAuth, (req, res) => { setSourceEnabled(req.params.id, Boolean(req.body?.enabled)); res.json({ ok: true }); });
app.post('/api/sources/:id/retry', requireAuth, (req, res) => res.json({ ok: retrySource(req.params.id) }));

// Ask the desk: streams a plain-text answer grounded in the current events. Login required (it spends tokens).
app.post('/api/ask', requireAuth, rateLimit('ask', 6), async (req, res) => {
  const b = req.body || {};
  const history = Array.isArray(b.messages) ? b.messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim()).map((m) => ({ role: m.role, content: m.content.slice(0, 4000) })) : [];
  if (!history.length || history[history.length - 1].role !== 'user') return res.status(400).json({ error: 'messages must end with a user message' });
  const hours = Math.min(config.maxAgeHours, Math.max(1, Number(b.hours) || 24));
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  await streamAnswer({ history, hours }, res);
  res.end();
});

app.delete('/api/events/:id', requireAuth, (req, res) => {
  const ok = store.events.delete(req.params.id);
  if (ok) { store.dirty = true; broadcast('event.remove', { id: req.params.id }); }
  res.json({ ok });
});

app.use((err, _req, res, _next) => {
  console.error('[http]', err.type || err.code || 'Request failed');
  if (!res.headersSent) res.status(err.status >= 400 && err.status < 500 ? err.status : 500).json({ error: err.status === 400 ? 'Invalid request' : 'Request failed' });
});

startTraffic();
startElections();
startHappenings();
startAnime();
startWatch();
startUsageLog();
startMemoryGuard(() => store.flush());
app.listen(config.port, () => {
  console.log(`NewsMap listening on http://localhost:${config.port}`);
  console.log(`Triage: ${JSON.stringify(triageStatus())}`);
  startScheduler();
  startTriage();
});
