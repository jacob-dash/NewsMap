import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, DATA_DIR } from './config.js';
import { store } from './store.js';
import { startScheduler, getSources, setSourceEnabled, retrySource, sourceSummary } from './ingest/scheduler.js';
import { startTriage, triageStatus, CATEGORIES } from './triage.js';
import { streamAnswer } from './ask.js';
import { startTraffic, queryTraffic, trafficNear, trafficStatus, trafficTrack } from './traffic.js';
import { startElections, listElections, electionsStatus } from './elections.js';
import { startHappenings, queryHappenings, cityHappenings, happeningsStatus } from './happenings.js';
import { requireAuth, login, logout, me, oauthStart, oauthCallback } from './auth.js';
import { usageSummary, startUsageLog } from './usage.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
if (config.publicUrl.startsWith('https://')) app.set('trust proxy', 1); // behind a TLS proxy: real client IPs for the login limiter
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(here, '..', 'public'), { etag: false, maxAge: 0 }));
// Admin page (pipeline, models, traffic, elections, sources). The page is static; everything it shows comes from
// login-protected endpoints.
app.get('/admin', (_req, res) => res.sendFile(path.join(here, '..', 'public', 'admin.html')));
app.post('/api/login', login);
app.post('/api/logout', logout);
app.get('/api/me', me);
// Rendering benchmark results from public/perf.js (open /?perf=1 in the browser under test).
app.post(['/api/diag', '/api/perf'], (req, res) => { console.log('[perf]', JSON.stringify(req.body)); fs.promises.writeFile(path.join(DATA_DIR, 'perf-last.json'), JSON.stringify(req.body, null, 1)).catch(() => {}); res.json({ ok: true }); });
// OAuth2: /auth/google?next=/admin -> provider -> /auth/google/callback -> session cookie -> next
app.get('/auth/:provider', oauthStart);
app.get('/auth/:provider/callback', oauthCallback);

// ---- SSE ----
const clients = new Set();
function broadcast(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(payload);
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
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000).unref();

function statusPayload() {
  return {
    now: new Date().toISOString(), triage: triageStatus(), model: config.model, askModel: config.askModel, stage1Model: config.stage1Model, deskModelWide: config.deskModelWide, minScore: config.minScore, hasKey: Boolean(config.apiKey),
    stats: store.stats, usage: usageSummary(), queue: store.queued, mainQueue: store.queue.length, wideQueue: store.wideQueue.length, candidates: store.candidates.length, events: store.events.size, clients: clients.size,
    traffic: trafficStatus(), elections: electionsStatus(), happenings: happeningsStatus(),
    sources: sourceSummary(), auth: { publicUrl: config.publicUrl },
  };
}

app.get('/api/stream', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(`event: status\ndata: ${JSON.stringify(publicStatus())}\n\n`);
  clients.add(res);
  req.on('close', () => clients.delete(res));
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
app.get('/api/sources', requireAuth, (_req, res) => res.json(getSources()));
app.post('/api/sources/:id/enabled', requireAuth, (req, res) => { setSourceEnabled(req.params.id, Boolean(req.body?.enabled)); res.json({ ok: true }); });
app.post('/api/sources/:id/retry', requireAuth, (req, res) => res.json({ ok: retrySource(req.params.id) }));

// Ask the desk: streams a plain-text answer grounded in the current events. Login required (it spends tokens).
app.post('/api/ask', requireAuth, async (req, res) => {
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

startTraffic();
startElections();
startHappenings();
startUsageLog();
app.listen(config.port, () => {
  console.log(`NewsMap listening on http://localhost:${config.port}`);
  console.log(`Triage: ${JSON.stringify(triageStatus())}`);
  startScheduler();
  startTriage();
});
