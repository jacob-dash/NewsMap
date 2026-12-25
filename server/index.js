import './log.js';
import './heapdiag.js';
// Nova, the Discord bridge, the vault engine, the anime site and the T3 pin watcher start here, before anything below
// waits for PostgreSQL (server/pg/ready.js), so a database outage never takes them down.
import { startVaultOnce, kept } from './keepalive.js';
import express from 'express';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { store, searchArchive } from './store.js';
import { writeDocSoon, dbState, kvFlushNow, mergeGet, mergeList } from './pg/ready.js';
import { onShutdown, drain } from './shutdown.js';
import { errors, reportRequest } from './pg/errors.js';
import { startPublisher, publisherStatus } from './pg/publish.js';
import { startScheduler, getSources, setSourceEnabled, retrySource, sourceSummary } from './ingest/scheduler.js';
import { startTriage, triageStatus, resumeTriage, CATEGORIES } from './triage.js';
import { startGeoCheck, geoCheckStatus } from './geocheck.js';
import { resumeTranslate, translateStatus } from './translate.js';
import { startTraffic, trafficStatus } from './traffic.js';
import { startElections, electionsStatus } from './elections.js';
import { startHappenings, happeningsStatus } from './happenings.js';
import { requireAuth, isAuthed, me, prepareAuth, ownProgram, thisPc } from './auth.js';
import { ensureClusterKey } from './cluster-key.js';
import { ensureNotesKey } from './notes-key.js';
import { securityHeaders, sameOrigin, rateLimit, allowAttempt, notFound, isLocalRequest, siteOrigin } from './security.js';
import { healthRoute, eventListRoute, streamSlots, publicProblems } from './public-feeds.js';
import { startMemoryGuard, startFetchPoolSweep } from './memory.js';
import { usageSummary, startUsageLog } from './usage.js';
import { llmAvailable, llmStatus } from './llm.js';
import { startWatch } from './watch.js';
import { startAnime, animeStatus } from './anime.js';
import { animeRoutes } from './routes/anime.js';
import { layerRoutes } from './routes/layers.js';
import { extraRoutes } from './routes/extras.js';
import { scheduleRoutes } from './routes/schedule.js';
import { startDigest } from './digest.js';
import { startHuge, hugeStatus, hugeSet, hugeTest } from './huge.js';
import { startFigures, figuresStatus } from './figures.js';
import { vaultStatus } from './vault.js';
import { startNetguard, netguardStatus } from './netguard.js';
import { vaultRoutes, vaultHostGate } from './routes/vault.js';
import { startDesktop, desktopStatus } from './desktop.js';
import { desktopRoutes } from './routes/desktop.js';
import { startContext, contextStatus } from './context.js';
import { startWallFeed, wallFeedStatus } from './wallfeed.js';
import { novaStatus } from './nova.js';
import { animeSiteStatus } from './animesite.js';
import { t3PinsStatus } from './t3pins.js';
import { discordStatus } from './discord.js';
import { startMuteKey } from './mutekey.js';
import { startActivity } from './activity.js';
import { startClipboard } from './clipboard.js';
import { startTunnel, tunnelStatus } from './tunnel.js';
import { startSites, sitesStatus } from './sites.js';
import { startGatewayManager } from './omniroute.js';
import { clipboardRoutes } from './routes/clipboard.js';
import { gatewaySettings, startAnubis, anubisStatus } from './anubis.js';
import { localKey, localKeyCookie, localSession, localKeyOk } from './local-key.js';
import { clients, broadcast, openStream, pingAll } from './stream.js';
import { eventTags } from './tags.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
await prepareAuth();
ensureNotesKey();
ensureClusterKey();
localKey(); // this boot's key for the private add-ons (local-key.js), made now so scripts find the file
app.disable('x-powered-by');
// Trust forwarding headers only from an explicitly configured proxy network.
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY.split(',').map((s) => s.trim()));
app.use(securityHeaders, sameOrigin, localKeyCookie);
// Programs on this PC and the cluster's callers each speak for many users and share one address (loopback), so the
// per-address budget is for visitors.
const apiLimit = rateLimit('api', 300);
app.use('/api', (req, res, next) => (ownProgram(req) ? next() : apiLimit(req, res, next)));
app.use('/api/archive', rateLimit('archive', 20));
app.use(express.json({ limit: '256kb' }));
// The vault's own public name (VAULT_HOST) answers before anything of NewsMap can.
vaultHostGate(app);
app.use(express.static(path.join(here, '..', 'public'), { etag: false, maxAge: 0 }));
// Admin page (pipeline, models, traffic, elections, sources). The page is static; everything it shows comes from
// login-protected endpoints.
app.get('/admin', (_req, res) => res.sendFile(path.join(here, '..', 'public', 'admin.html')));
// Shareable event link: /e/<id> serves the map with the event focused, with title tags for link previews.
const indexHtml = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
// Archive scans share one budget across the internet. This PC and a signed-in user have their per-client limit only,
// so a handful of visitors spending the shared budget cannot take the archive away from its owner.
const archiveBudget = (req) => isLocalRequest(req) || isAuthed(req) || allowAttempt('archive-global', 120, 60_000);
const escHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// An id that is not live is looked up in the archive, which reads every day file: limited like /api/archive.
app.get('/e/:id', rateLimit('share', 30), async (req, res) => {
  const id = String(req.params.id).slice(0, 40);
  let ev = store.events.get(id) || store.expired.get(id); // expired: aged out, not in the archive yet
  // Only an id that could be one is looked up on disk, and every address together shares one budget for it.
  if (!ev && /^[\w-]{1,40}$/.test(id) && archiveBudget(req)) ev = (await searchArchive({ id, limit: 1 }).catch(() => []))[0];
  // Folded into another event since the link was shared: that one shows it.
  if (!ev && /^ev_\w{1,40}$/.test(id)) { const m = await mergeGet(id).catch(() => null); if (m && store.events.has(m.keep_id)) return res.redirect(302, `/e/${encodeURIComponent(m.keep_id)}`); }
  const title = ev ? ev.headline : 'News';
  const desc = ev ? `${ev.summary || ''} ${ev.place ? `(${ev.place}${ev.country && ev.country !== ev.place ? `, ${ev.country}` : ''})` : ''}`.trim() : 'Live world news map';
  const meta = `<meta property="og:title" content="${escHtml(title)}" /><meta property="og:description" content="${escHtml(desc)}" /><meta property="og:type" content="article" /><meta property="og:url" content="${escHtml(`${siteOrigin(req)}/e/${encodeURIComponent(id)}`)}" /><meta name="description" content="${escHtml(desc)}" />`;
  // Relative asset paths become absolute so they resolve from /e/<id>.
  // A function as the replacement, so "$'" or "$&" in a headline is inserted as text rather than as a replace pattern.
  const head = `<title>${escHtml(title)}</title>${meta}`;
  res.type('html').send(indexHtml.replace('<title>News</title>', () => head).replace(/(href|src)="([^"/:#][^":]*)"/g, '$1="/$2"'));
});
// Liveness for an uptime probe (public answer only { ok }: public-feeds.js).
const healthCheck = () => {
  const t = triageStatus();
  const lastPoll = sourceSummary().lastPollAt;
  const stale = (iso, mins) => !iso || Date.now() - Date.parse(iso) > mins * 60_000;
  const problems = [];
  if (stale(lastPoll, 15)) problems.push('no source polled in 15 min');
  if (t.mode === 'claude' && store.queued > 50 && stale(store.stats.lastTriageAt || store.stats.startedAt, 30)) problems.push('triage has not run in 30 min');
  if (t.mode === 'heuristic' && llmAvailable()) problems.push(t.reason);
  if (!dbState.ok) problems.push('database unreachable');
  if (dbState.lock?.state === 'reacquiring') problems.push('writer lock lost');
  // The tunnel is reported but never turns this into a 503: the server itself is fine, and restart-task.ps1 waits on a 200.
  const tunnel = tunnelStatus().state;
  const { state, since, lastError, holder, ended } = dbState.lock || {};
  return { problems, details: { writer: { state, since, lastError, holder, ended }, tunnel, uptimeSec: Math.round(process.uptime()), events: store.events.size, queued: store.queued, triage: t.mode, lastTriageAt: store.stats.lastTriageAt, lastPollAt: lastPoll, now: new Date().toISOString() } };
};
healthRoute(app, healthCheck);
// What the public tier (server/public) shows about the pipeline: kv row public:status, written by the publisher.
const publicFeedStatus = () => {
  const t = triageStatus(), { problems, details } = healthCheck();
  return { triage: { mode: t.mode, ...(t.label ? { label: String(t.label).slice(0, 40) } : {}) }, events: store.events.size, problems: publicProblems(problems), categories: CATEGORIES, maxAgeHours: config.maxAgeHours, lastPollAt: details.lastPollAt, lastTriageAt: details.lastTriageAt };
};
// Past events (older than the live window) from data/archive: ?q=words&from=YYYY-MM-DD&to=YYYY-MM-DD&id=ev_x&limit=200
app.get('/api/archive', async (req, res) => {
  if (!archiveBudget(req)) return res.set('Retry-After', '60').status(429).json({ error: 'The archive is busy. Try again in a minute.' });
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  try {
    const events = await searchArchive({ q: String(req.query.q || '').slice(0, 200), from: day(req.query.from), to: day(req.query.to), id: String(req.query.id || '').slice(0, 40), limit });
    res.json({ events, now: new Date().toISOString() });
  } catch (e) {
    if (e.status !== 503) reportRequest(e, req);
    res.status(e.status === 503 ? 503 : 500).json({ error: e.status === 503 ? e.message : 'The archive could not be searched' });
  }
});
app.get('/api/me', me);
// The restart script's first step (scripts/restart-task.ps1): save everything and answer when it is written, so the
// task's hard stop that follows loses nothing. This PC with its local key only; the server keeps running.
app.post('/api/admin/drain', async (req, res) => {
  if (!thisPc(req) || !localKeyOk(req)) return res.status(403).json({ error: 'This PC with its local key only' });
  res.json(await drain('restart requested'));
});
// "Retry now" on the admin page: clears an API pause (rate limit, spend limit, rejected key) and tries at once.
app.post('/api/admin/ai/resume', requireAuth, rateLimit('ai-resume', 6), async (req, res) => { resumeTranslate(); const triage = await resumeTriage(); console.log(`[triage] resume requested: ${triage.mode}`); res.json({ triage, lastError: triage.mode === 'claude' ? null : store.stats.lastError || null }); });
// The merge log: the last events folded into another one, and taking one back (store.js undoMerge).
app.get('/api/admin/merges', requireAuth, rateLimit('merges', 30), async (req, res) => { res.json({ merges: await mergeList(60) }); });
app.post('/api/admin/merges/:id/undo', requireAuth, rateLimit('merge-undo', 30), async (req, res) => {
  const ev = await store.undoMerge(String(req.params.id).slice(0, 60));
  if (!ev) return res.status(404).json({ error: 'This merge is no longer in the log' });
  res.json({ ok: true, id: ev.id });
});
// Huge news (huge.js): what was sent, the two switches (messages, calls) and a test of each. A test call rings the owner on Discord.
app.get('/api/admin/huge', requireAuth, (_req, res) => res.json(hugeStatus()));
app.post('/api/admin/huge', requireAuth, rateLimit('huge-set', 30), async (req, res) => { await hugeSet({ messages: req.body?.messages, calls: req.body?.calls }); res.json(hugeStatus()); });
app.post('/api/admin/huge/test', requireAuth, rateLimit('huge-test', 5), async (req, res) => { const r = await hugeTest(req.body?.what === 'call' ? 'call' : 'message'); res.status(r.ok ? 200 : 409).json(r.ok ? r : { error: r.why }); });
// Rendering benchmark results from public/diag.js (open /?perf=1 in the browser under test). /api/perf is the old name.
app.post(['/api/diag', '/api/perf'], requireAuth, rateLimit('diagnostics', 10), (req, res) => { writeDocSoon('perf-last.json', req.body); res.json({ ok: true }); });
animeRoutes(app);
app.get('/api/local-session', localSession);
clipboardRoutes(app);

// ---- SSE ----
// Who is listening and what happens when a listener cannot keep up: stream.js.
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

// What the public map needs to know: whether triage is healthy (the mode and its short label, not the reason, which
// can carry an upstream error), and the page fingerprint so an open page reloads itself after a deploy (it is a hash
// of the public files anyone can download). Whether a key is configured, and everything else, is admin-only.
function publicStatus() {
  const t = triageStatus();
  return { now: new Date().toISOString(), triage: { mode: t.mode, ...(t.label ? { label: String(t.label).slice(0, 40) } : {}) }, events: store.events.size, build: buildId() };
}
setInterval(pingAll, 20000).unref();

function statusPayload() {
  return {
    now: new Date().toISOString(), triage: triageStatus(), model: config.model, stage1Model: config.stage1Model, deskModelWide: config.deskModelWide, minScore: config.minScore, hasKey: llmAvailable(), llm: llmStatus(),
    stats: store.stats, usage: usageSummary(), queue: store.queued, mainQueue: store.queue.length, wideQueue: store.wideQueue.length, candidates: store.candidates.length, events: store.events.size, lastSave: store.lastFlush, saveRetry: store.saveRetry, clients: clients.size,
    traffic: trafficStatus(), elections: electionsStatus(), context: { ...contextStatus(), wall: wallFeedStatus() }, happenings: happeningsStatus(), anime: animeStatus(), figures: figuresStatus(), vault: kept('vault', vaultStatus), netguard: netguardStatus(), desktop: desktopStatus(), nova: kept('nova', novaStatus), animeSite: animeSiteStatus(), t3Pins: kept('t3Pins', t3PinsStatus), discord: kept('discord', discordStatus), keeper: kept('keeper', () => null), tunnel: tunnelStatus(), sites: sitesStatus(), geocheck: geoCheckStatus(), translate: translateStatus(),
    db: dbState, publish: publisherStatus(),
    sources: sourceSummary(), auth: { publicUrl: config.publicUrl, anubis: config.anubisEnabled, gateway: anubisStatus() },
  };
}

// Open streams: a few per internet visitor, more for this PC (public-feeds.js).
const streamSlot = streamSlots({ open: () => clients.size });
app.get('/api/stream', rateLimit('stream-open', 30), (req, res) => {
  const release = streamSlot(req);
  if (!release) return res.set('Retry-After', '30').status(429).json({ error: 'Too many open streams' });
  openStream(req, res, publicStatus(), release);
});

eventListRoute(app, { list: (hours) => store.listEvents(hours), categories: () => CATEGORIES, maxAgeHours: config.maxAgeHours });
// One event in full, every source and update, for the story timeline.
app.get('/api/events/:id', rateLimit('events-one', 60), (req, res) => {
  const event = store.events.get(req.params.id);
  if (!event) return res.status(404).json({ error: 'Not found' });
  res.json({ event: { ...event, tags: eventTags(event) } });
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

app.use(notFound);
app.use((err, req, res, _next) => {
  console.error('[http]', err.type || err.code || 'Request failed');
  if (!(err.status >= 400 && err.status < 500)) reportRequest(err, req);
  if (!res.headersSent) res.status(err.status >= 400 && err.status < 500 ? err.status : 500).json({ error: err.status === 400 ? 'Invalid request' : 'Request failed' });
});

startTraffic();
startGatewayManager();
startElections();
startHappenings();
startAnime();
startWatch();
startDigest();
startFigures();
startVaultOnce();
startNetguard();
startTunnel();
startDesktop();
startContext();
startWallFeed();
startSites();
startMuteKey();
startActivity();
startClipboard();
startUsageLog();
startMemoryGuard();
errors.install().start(); // unhandled errors, one row per distinct problem (pg/errors.js)
onShutdown(() => errors.close());
onShutdown(kvFlushNow, { last: true }); // the kv/doc rows the other saves queued, and the database write queue
// (A save on 'exit' is gone: the database write is asynchronous and would never finish there. The store saves every
// 15 s and on SIGINT/SIGTERM.)
startFetchPoolSweep();
// The scheduled task runs this server through sphere-run with NM_GATEWAY=self: the server then runs the whole front
// itself, the edge on the public port (below) and Anubis behind it (server/anubis.js). The old supervisor
// (scripts/run-server.ps1, kept as a fallback) sets EDGE_BIND and starts Anubis on its own instead.
const selfGateway = process.env.NM_GATEWAY === 'self';
if (selfGateway) {
  if (config.anubisEnabled) {
    const g = gatewaySettings();
    process.env.EDGE_BIND = `127.0.0.1:${g.publicPort}`;
    process.env.EDGE_TARGET = `http://127.0.0.1:${g.anubisPort}`;
  } else { delete process.env.EDGE_BIND; delete process.env.EDGE_TARGET; }
}
const server = app.listen(config.port, config.bindHost, () => {
  console.log(`NewsMap listening on http://localhost:${config.port}`);
  console.log(`Triage: ${JSON.stringify(triageStatus())}`);
  try { startHuge(); } catch (e) { console.error(`[huge] not started: ${e.message}`); } // before the first poll
  startScheduler();
  startTriage();
  startGeoCheck();
  // The public tier's feed (table event_wire + the public status), from this process: the only writer.
  startPublisher({ status: publicFeedStatus });
  // With Anubis on, the supervisor (scripts/run-server.ps1) sets EDGE_BIND: the public port's small proxy in front of
  // Anubis runs here instead of in its own node process. Without its public port the site is unreachable, so a failure
  // ends this process and the supervisor starts everything again.
  if (process.env.EDGE_BIND) {
    import('./edge.js').then((m) => m.startEdge()).catch((e) => { console.error(`[edge] could not listen on ${process.env.EDGE_BIND}: ${e.code || e.message}`); process.exit(1); });
  }
  if (selfGateway && config.anubisEnabled) startAnubis();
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
// The cluster's node port (hostlink ends here; auth.js viaCluster): the same app, where nothing is this PC.
if (config.cluster.port && config.cluster.port !== config.port) {
  const cluster = app.listen(config.cluster.port, '127.0.0.1');
  hardenServer(cluster);
  cluster.on('error', (e) => console.error(`[http] the cluster port ${config.cluster.port} is not available: ${e.code || e.message}`));
}
