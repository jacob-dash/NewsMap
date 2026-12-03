import './log.js';
import './heapdiag.js';
import express from 'express';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, DATA_DIR } from './config.js';
import { store, searchArchive } from './store.js';
import { startScheduler, getSources, setSourceEnabled, retrySource, sourceSummary } from './ingest/scheduler.js';
import { startTriage, triageStatus, resumeTriage, CATEGORIES } from './triage.js';
import { startGeoCheck } from './geocheck.js';
import { resumeTranslate } from './translate.js';
import { startTraffic, trafficStatus } from './traffic.js';
import { startElections, electionsStatus } from './elections.js';
import { startHappenings, happeningsStatus } from './happenings.js';
import { requireAuth, login, logout, me, oauthStart, oauthCallback, migratePassword, changePassword } from './auth.js';
import { securityHeaders, sameOrigin, rateLimit, allowAttempt, captcha } from './security.js';
import { startMemoryGuard, startFetchPoolSweep } from './memory.js';
import { usageSummary, startUsageLog } from './usage.js';
import { startWatch } from './watch.js';
import { startAnime, animeStatus } from './anime.js';
import { animeRoutes } from './routes/anime.js';
import { layerRoutes } from './routes/layers.js';
import { extraRoutes } from './routes/extras.js';
import { scheduleRoutes } from './routes/schedule.js';
import { startDigest } from './digest.js';
import { startFigures, figuresStatus } from './figures.js';
import { startVault, vaultStatus } from './vault.js';
import { startNetguard, netguardStatus } from './netguard.js';
import { vaultRoutes } from './routes/vault.js';
import { startDesktop, desktopStatus } from './desktop.js';
import { desktopRoutes } from './routes/desktop.js';
import { startContext, contextStatus } from './context.js';
import { startWallFeed, wallFeedStatus } from './wallfeed.js';
import { startNova, novaStatus } from './nova.js';
import { startDiscord, discordStatus } from './discord.js';
import { startMuteKey } from './mutekey.js';
import { startActivity } from './activity.js';
import { startClipboard } from './clipboard.js';
import { startTunnel, tunnelStatus } from './tunnel.js';
import { clipboardRoutes } from './routes/clipboard.js';
import { clients, broadcast, openStream, pingAll, wire } from './stream.js';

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
// An id that is not live is looked up in the archive, which reads every day file: limited like /api/archive.
app.get('/e/:id', rateLimit('share', 30), async (req, res) => {
  const id = String(req.params.id).slice(0, 40);
  let ev = store.events.get(id);
  // Only an id that could be one is looked up on disk, and every address together shares one budget for it.
  if (!ev && /^[\w-]{1,40}$/.test(id) && allowAttempt('archive-global', 120, 60_000)) ev = (await searchArchive({ id, limit: 1 }).catch(() => []))[0];
  const title = ev ? ev.headline : 'News';
  const desc = ev ? `${ev.summary || ''} ${ev.place ? `(${ev.place}${ev.country && ev.country !== ev.place ? `, ${ev.country}` : ''})` : ''}`.trim() : 'Live world news map';
  const meta = `<meta property="og:title" content="${escHtml(title)}" /><meta property="og:description" content="${escHtml(desc)}" /><meta property="og:type" content="article" /><meta property="og:url" content="${escHtml(`${config.publicUrl}/e/${id}`)}" /><meta name="description" content="${escHtml(desc)}" />`;
  // Relative asset paths become absolute so they resolve from /e/<id>.
  // A function as the replacement, so "$'" or "$&" in a headline is inserted as text rather than as a replace pattern.
  const head = `<title>${escHtml(title)}</title>${meta}`;
  res.type('html').send(indexHtml.replace('<title>News</title>', () => head).replace(/(href|src)="([^"/:#][^":]*)"/g, '$1="/$2"'));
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
  // The tunnel is reported but never turns this into a 503: the server itself is fine, and restart-task.ps1 waits on a 200.
  const tunnel = tunnelStatus().state;
  res.status(problems.length ? 503 : 200).json({ ok: !problems.length, problems, tunnel, uptimeSec: Math.round(process.uptime()), events: store.events.size, queued: store.queued, triage: t.mode, lastTriageAt: store.stats.lastTriageAt, lastPollAt: lastPoll, now: new Date().toISOString() });
});
// Past events (older than the live window) from data/archive: ?q=words&from=YYYY-MM-DD&to=YYYY-MM-DD&id=ev_x&limit=200
app.get('/api/archive', async (req, res) => {
  if (!allowAttempt('archive-global', 120, 60_000)) return res.set('Retry-After', '60').status(429).json({ error: 'The archive is busy. Try again in a minute.' });
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  try {
    const events = await searchArchive({ q: String(req.query.q || '').slice(0, 200), from: day(req.query.from), to: day(req.query.to), id: String(req.query.id || '').slice(0, 40), limit });
    res.json({ events, now: new Date().toISOString() });
  } catch (e) { res.status(e.status === 503 ? 503 : 500).json({ error: e.status === 503 ? e.message : 'The archive could not be searched' }); }
});
app.get('/api/captcha', rateLimit('captcha', 15), captcha);
app.post('/api/login', rateLimit('login', 10, 10 * 60_000), login);
app.post('/api/logout', logout);
app.get('/api/me', me);
app.post('/api/admin/password', requireAuth, changePassword);
// "Retry now" on the admin page: clears an API pause (rate limit, spend limit, rejected key) and tries at once.
app.post('/api/admin/ai/resume', requireAuth, rateLimit('ai-resume', 6), async (req, res) => { resumeTranslate(); const triage = await resumeTriage(); console.log(`[triage] resume requested: ${triage.mode}`); res.json({ triage, lastError: triage.mode === 'claude' ? null : store.stats.lastError || null }); });
// Rendering benchmark results from public/perf.js (open /?perf=1 in the browser under test).
app.post(['/api/diag', '/api/perf'], requireAuth, rateLimit('diagnostics', 10), (req, res) => { fs.promises.writeFile(path.join(DATA_DIR, 'perf-last.json'), JSON.stringify(req.body, null, 1)).catch(() => {}); res.json({ ok: true }); });
animeRoutes(app); // before /auth/:provider, which would otherwise claim /auth/anilist
clipboardRoutes(app);
// OAuth2: /auth/google?next=/admin -> provider -> /auth/google/callback -> session cookie -> next
app.get('/auth/:provider', rateLimit('oauth', 20), oauthStart);
app.get('/auth/:provider/callback', rateLimit('oauth-callback', 20), oauthCallback);

// ---- SSE ----
// Who is listening and what happens when a listener cannot keep up: stream.js.
const streamCounts = new Map();
store.on('event.new', (e) => broadcast('event.new', e));
// One event is often updated several times in a row (a batch of translated source titles, a source attached and
// then a severity change). Each update carries the whole event, so only its final state is sent, once per turn of
// the event loop. A removal cancels an update still waiting, or the page would bring the event back.
const pendingUpdates = new Map();
function flushUpdates() {
  const batch = [...pendingUpdates.values()]; pendingUpdates.clear();
  for (const e of batch) broadcast('event.update', e);
}
store.on('event.update', (e) => { if (!pendingUpdates.size) setImmediate(flushUpdates); pendingUpdates.set(e.id, e); });
store.on('event.remove', (e) => { pendingUpdates.delete(e.id); broadcast('event.remove', e); });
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
setInterval(pingAll, 20000).unref();

function statusPayload() {
  return {
    now: new Date().toISOString(), triage: triageStatus(), model: config.model, stage1Model: config.stage1Model, deskModelWide: config.deskModelWide, minScore: config.minScore, hasKey: Boolean(config.apiKey),
    stats: store.stats, usage: usageSummary(), queue: store.queued, mainQueue: store.queue.length, wideQueue: store.wideQueue.length, candidates: store.candidates.length, events: store.events.size, clients: clients.size,
    traffic: trafficStatus(), elections: electionsStatus(), context: { ...contextStatus(), wall: wallFeedStatus() }, happenings: happeningsStatus(), anime: animeStatus(), figures: figuresStatus(), vault: vaultStatus(), netguard: netguardStatus(), desktop: desktopStatus(), nova: novaStatus(), discord: discordStatus(), tunnel: tunnelStatus(),
    sources: sourceSummary(), auth: { publicUrl: config.publicUrl, anubis: config.anubisEnabled },
  };
}

app.get('/api/stream', (req, res) => {
  // Every window on this PC arrives through the gateway from the same address, and a page that reopens its stream can
  // overlap its old one for a moment, so the per-address limit leaves room for that.
  const ip = req.ip;
  if (clients.size >= 200 || (streamCounts.get(ip) || 0) >= 12) return res.status(429).json({ error: 'Too many open streams' });
  streamCounts.set(ip, (streamCounts.get(ip) || 0) + 1);
  openStream(req, res, publicStatus(), () => { const n = (streamCounts.get(ip) || 1) - 1; if (n) streamCounts.set(ip, n); else streamCounts.delete(ip); });
});

app.get('/api/events', (req, res) => {
  const hours = Math.min(config.maxAgeHours, Math.max(1, Number(req.query.hours) || 24));
  res.json({ events: store.listEvents(hours).map(wire), categories: CATEGORIES, now: new Date().toISOString() });
});
// One event in full, every source and update, for the story timeline.
app.get('/api/events/:id', (req, res) => {
  const event = store.events.get(req.params.id);
  if (!event) return res.status(404).json({ error: 'Not found' });
  res.json({ event });
});

app.get('/api/status', requireAuth, (_req, res) => res.json(statusPayload()));
layerRoutes(app);
extraRoutes(app);
scheduleRoutes(app);
vaultRoutes(app);
desktopRoutes(app);
app.get('/api/sources', requireAuth, (_req, res) => res.json(getSources()));
app.post('/api/sources/:id/enabled', requireAuth, (req, res) => { setSourceEnabled(req.params.id, Boolean(req.body?.enabled)); res.json({ ok: true }); });
app.post('/api/sources/:id/retry', requireAuth, (req, res) => res.json({ ok: retrySource(req.params.id) }));

app.delete('/api/events/:id', requireAuth, (req, res) => {
  const ok = store.events.delete(req.params.id);
  if (ok) { store.dirty = true; pendingUpdates.delete(req.params.id); broadcast('event.remove', { id: req.params.id }); }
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
startTunnel();
startDesktop();
startContext();
startWallFeed();
startNova();
startDiscord();
startMuteKey();
startActivity();
startClipboard();
startUsageLog();
startMemoryGuard(() => store.flush());
startFetchPoolSweep();
const server = app.listen(config.port, config.bindHost, () => {
  console.log(`NewsMap listening on http://localhost:${config.port}`);
  console.log(`Triage: ${JSON.stringify(triageStatus())}`);
  startScheduler();
  startTriage();
  startGeoCheck();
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
