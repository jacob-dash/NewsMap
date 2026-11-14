import './log.js';
import express from 'express';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, DATA_DIR } from './config.js';
import { store, searchArchive } from './store.js';
import { startScheduler, getSources, setSourceEnabled, retrySource, sourceSummary } from './ingest/scheduler.js';
import { startTriage, triageStatus, CATEGORIES } from './triage.js';
import { streamAnswer } from './ask.js';
import { startTraffic, trafficStatus } from './traffic.js';
import { startElections, electionsStatus } from './elections.js';
import { startHappenings, happeningsStatus } from './happenings.js';
import { requireAuth, login, logout, me, oauthStart, oauthCallback, migratePassword, changePassword } from './auth.js';
import { securityHeaders, sameOrigin, rateLimit, captcha } from './security.js';
import { startMemoryGuard } from './memory.js';
import { usageSummary, startUsageLog } from './usage.js';
import { startWatch } from './watch.js';
import { startAnime, animeStatus } from './anime.js';
import { animeRoutes } from './routes/anime.js';
import { layerRoutes } from './routes/layers.js';
import { extraRoutes } from './routes/extras.js';
import { startDigest } from './digest.js';
import { startFigures, figuresStatus } from './figures.js';
import { startVault, vaultStatus } from './vault.js';
import { startNetguard, netguardStatus } from './netguard.js';
import { vaultRoutes } from './routes/vault.js';
import { startDesktop, desktopStatus } from './desktop.js';
import { desktopRoutes } from './routes/desktop.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
await migratePassword();
app.disable('x-powered-by');
// Trust forwarding headers only from an explicitly configured proxy network.
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY.split(',').map((s) => s.trim()));
app.use(securityHeaders, sameOrigin);
app.use('/api', rateLimit('api', 300));
app.use('/api/archive', rateLimit('archive', 20));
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
animeRoutes(app); // before /auth/:provider, which would otherwise claim /auth/anilist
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

// A fingerprint of the page's own files. An open page reloads itself when it changes, so a new version shows up
// without a manual refresh. Recomputed only when a file's size or time changes.
const publicDir = path.join(here, '..', 'public');
let buildSig = '', buildHash = '', buildAt = 0;
function buildId() {
  if (Date.now() - buildAt < 15_000) return buildHash;
  buildAt = Date.now();
  try {
    const files = fs.readdirSync(publicDir).filter((f) => /\.(js|css|html)$/.test(f)).sort();
    const sig = files.map((f) => { const s = fs.statSync(path.join(publicDir, f)); return `${f}:${s.size}:${s.mtimeMs}`; }).join('|');
    if (sig !== buildSig) {
      const h = crypto.createHash('sha1');
      for (const f of files) h.update(f).update(fs.readFileSync(path.join(publicDir, f)));
      buildSig = sig; buildHash = h.digest('hex').slice(0, 12);
    }
  } catch { /* keep the last fingerprint */ }
  return buildHash;
}

// What the public map needs to know: whether triage is healthy. Everything else is admin-only.
function publicStatus() {
  const t = triageStatus();
  return { now: new Date().toISOString(), triage: { mode: t.mode, reason: t.reason }, hasKey: Boolean(config.apiKey), events: store.events.size, build: buildId() };
}
setInterval(() => { for (const res of clients) writeClient(res, ': ping\n\n'); }, 20000).unref();

function statusPayload() {
  return {
    now: new Date().toISOString(), triage: triageStatus(), model: config.model, askModel: config.askModel, stage1Model: config.stage1Model, deskModelWide: config.deskModelWide, minScore: config.minScore, hasKey: Boolean(config.apiKey),
    stats: store.stats, usage: usageSummary(), queue: store.queued, mainQueue: store.queue.length, wideQueue: store.wideQueue.length, candidates: store.candidates.length, events: store.events.size, clients: clients.size,
    traffic: trafficStatus(), elections: electionsStatus(), happenings: happeningsStatus(), anime: animeStatus(), figures: figuresStatus(), vault: vaultStatus(), netguard: netguardStatus(), desktop: desktopStatus(),
    sources: sourceSummary(), auth: { publicUrl: config.publicUrl, anubis: config.anubisEnabled },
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
layerRoutes(app);
extraRoutes(app);
vaultRoutes(app);
desktopRoutes(app);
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
startDigest();
startFigures();
startVault();
startNetguard();
startDesktop();
startUsageLog();
startMemoryGuard(() => store.flush());
const server = app.listen(config.port, config.bindHost, () => {
  console.log(`NewsMap listening on http://localhost:${config.port}`);
  console.log(`Triage: ${JSON.stringify(triageStatus())}`);
  startScheduler();
  startTriage();
});
function hardenServer(listener) {
  listener.headersTimeout = 15_000;
  listener.requestTimeout = 30_000;
  listener.keepAliveTimeout = 5_000;
  listener.maxRequestsPerSocket = 1000;
}
hardenServer(server);
// localhost can resolve to IPv6 first. Support both loopbacks without binding
// either listener to the LAN/public interfaces.
if (config.bindHost === '127.0.0.1') {
  const ipv6 = app.listen(config.port, '::1');
  hardenServer(ipv6);
  ipv6.on('error', (e) => console.warn('[http] IPv6 loopback listener unavailable:', e.code));
}
