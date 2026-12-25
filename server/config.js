// Configuration comes from .env; password and adult-anime preferences can be updated from the UI.
import 'dotenv/config';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const ROOT = path.resolve(process.cwd());
export const DATA_DIR = path.join(ROOT, 'data');

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v != null ? n : d; };

const usd = (v, d) => Math.max(0, num(v, d));
const sphereEnabled = process.env.LLM_PROVIDER === 'sphere';
// CLAUDE_MODE: cli (the Claude Code CLI on the Claude plan; the default), api (ANTHROPIC_API_KEY, billed), off.
// The older NEWSMAP_ANTHROPIC_API=true means api.
function claudeMode() {
  const m = (process.env.CLAUDE_MODE || '').trim().toLowerCase();
  if (['cli', 'api', 'off'].includes(m)) return m;
  return /^(1|true|yes|on)$/i.test(process.env.NEWSMAP_ANTHROPIC_API || '') ? 'api' : 'cli';
}

export const config = {
  port: num(process.env.PORT, 3000),
  sphere: {
    enabled: sphereEnabled,
    baseURL: (process.env.SPHERE_BASE_URL || 'https://mcp.spherein.space/v1').replace(/\/+$/, ''),
    keyFile: process.env.SPHERE_KEY_FILE || '',
    model: process.env.SPHERE_MODEL || 'newsmap-worker/newsmap-qwen35-9b',
    context: num(process.env.SPHERE_CONTEXT, 8192),
  },
  bindHost: (process.env.BIND_HOST || '127.0.0.1').trim(),
  anubisEnabled: process.env.ANUBIS_ENABLED === 'true',
  // Claude is the first choice for every model call, within a daily budget priced at API list prices; past it, or
  // when Claude fails, calls go to the OmniRoute gateway (free NVIDIA models). See llm.js.
  claude: {
    mode: claudeMode(),
    apiKey: (process.env.ANTHROPIC_API_KEY || '').trim(), // used only with CLAUDE_MODE=api
    fastModel: (process.env.CLAUDE_FAST_MODEL || 'claude-haiku-5-5').trim(),
    deskModel: (process.env.CLAUDE_DESK_MODEL || 'claude-haiku-5-5').trim(),
    smartModel: (process.env.CLAUDE_SMART_MODEL || process.env.GEO_CHECK_MODEL || 'claude-sonnet-5-5').trim(),
    briefModel: (process.env.CLAUDE_BRIEF_MODEL || 'claude-opus-5-5').trim(),
    dailyUsd: usd(process.env.CLAUDE_DAILY_USD, 2.5),
    briefUsd: usd(process.env.CLAUDE_BRIEF_DAILY_USD, 3),
    smartUsd: usd(process.env.CLAUDE_SMART_DAILY_USD, 2),
    extraUsd: usd(process.env.CLAUDE_EXTRA_DAILY_USD, 2),
  },
  // The OmniRoute gateway (llm.js): the fallback. Its key is OMNIROUTE_API_KEY.
  apiKey: (process.env.OMNIROUTE_API_KEY || '').trim(),
  llm: {
    gateway: Boolean((process.env.OMNIROUTE_API_KEY || '').trim()),
    key: (process.env.OMNIROUTE_API_KEY || '').trim(),
    // The SDK appends /v1/messages, so a trailing /v1 is dropped.
    baseURL: (process.env.OMNIROUTE_BASE_URL || 'http://127.0.0.1:20128').trim().replace(/\/+$/, '').replace(/\/v1$/, ''),
  },
  // The vault's unlock gate is derived from it (vault.gateSecret below); generated on first start (auth.js).
  sessionSecret: (process.env.SESSION_SECRET || '').trim(),
  // Nova's notes key (see notes-key.js): lets her list and add notes from this PC without a sign-in. NOVA_NOTES=false
  // turns it off; deleting data/notes-api.key revokes it at once (a new one is made at the next start).
  notesKey: { enabled: process.env.NOVA_NOTES !== 'false', file: path.join(DATA_DIR, 'notes-api.key') },
  // Where the app is reachable from a browser on this PC.
  publicUrl: (process.env.PUBLIC_URL || `http://localhost:${num(process.env.PORT, 3000)}`).trim().replace(/\/+$/, ''),
  // Other hostnames the Anubis gateway is also reached under, such as a Cloudflare Tunnel name (comma-separated,
  // host[:port] only). The gateway lets its browser check return to them.
  // VAULT_HOST (below) is added to these too.
  publicHosts: [...(process.env.PUBLIC_HOSTS || '').split(','), process.env.VAULT_DIR ? process.env.VAULT_HOST || '' : ''].map((s) => s.trim().toLowerCase()).filter((s, i, all) => /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(s) && all.indexOf(s) === i),
  // The owner's numeric GitHub account ids (comma-separated): who gets admin through the spherein.space gateway (see
  // auth.js). Empty = nobody from outside this PC. Unlike a login, an id survives a rename and cannot be taken over by
  // whoever registers the old name.
  adminGithubIds: (process.env.ADMIN_GITHUB_IDS || '').split(',').map((s) => s.trim()).filter((s) => /^\d{1,20}$/.test(s)),
  // Gateway models (used when Claude is over budget or failing): TRIAGE_MODEL for the trusted desk lane, STAGE1_MODEL for
  // the screen and small jobs, DESK_MODEL_WIDE for the wide-net desk lane.
  model: (process.env.TRIAGE_MODEL || 'newsmap-desk').trim(),
  // Two-stage triage. Stage 1 screens every headline on a cheap model (thinking off, tiny schema); only the shortlist
  // reaches the desk for the full verdict. On the gateway the trusted lane is capped at DESK_ITEMS_PER_HOUR (overflow is
  // fully triaged on DESK_MODEL_WIDE instead).
  stage1Model: (process.env.STAGE1_MODEL || process.env.WIDE_NET_MODEL || 'newsmap-screen').trim(),
  stage1BatchSize: num(process.env.STAGE1_BATCH_SIZE, sphereEnabled ? 16 : 120),
  // 57 on the local model: there it lets through as much noise as before (10 %) and finds 72 % of the labelled must-keep
  // items instead of 56 % (scripts/eval.mjs, 2026-12-24). 55 would find 82 %, with half as much again for the desk to read.
  stage1MinScore: num(process.env.STAGE1_MIN_SCORE, sphereEnabled ? 57 : 60),
  deskItemsPerHour: num(process.env.DESK_ITEMS_PER_HOUR, 250),
  // Hybrid desk: shortlist items from trusted sources (wires, majors, official channels: trust >= 2) go to TRIAGE_MODEL;
  // items from the wide net (trust 1) get the same full triage on this cheaper model.
  deskModelWide: (process.env.DESK_MODEL_WIDE || 'newsmap-screen').trim(),
  // Shortlisted items whose headline closely matches an active event of the same category are attached as a source
  // without a desk call (Jaccard on title tokens; 0 disables).
  attachThreshold: Number(process.env.ATTACH_THRESHOLD ?? 0.5),
  // Batching: a stage runs when it has at least this many items, or when its oldest item has waited this long.
  // Per-call overhead (system prompt, active-events context) is what makes tiny batches expensive.
  // Measured 2026-12-08 on Claude Haiku: at 20 items / 60 s a screen call averaged 33 headlines, and fixed costs (system
  // prompt, CLI overhead, the answer's framing) were a large share of its price. At 90 s a screen call still carried only 40
  // headlines, about 4k fixed tokens each: 240 s fills it to about 100 and halves the screen bill. The desk takes 40
  // items or 4 minutes (its fixed part, rules plus active events, is about 10k tokens a call).
  stage1MinBatch: num(process.env.STAGE1_MIN_BATCH, sphereEnabled ? 16 : 100),
  stage1MaxWaitMs: num(process.env.STAGE1_MAX_WAIT_SECONDS, 240) * 1000,
  deskMinBatch: num(process.env.DESK_MIN_BATCH, sphereEnabled ? 3 : 40),
  deskMaxWaitMs: num(process.env.DESK_MAX_WAIT_SECONDS, 240) * 1000,
  minScore: Math.max(0, Math.min(100, num(process.env.MIN_SCORE, 55))),
  bootstrapHours: num(process.env.BOOTSTRAP_HOURS, 6),
  maxAgeHours: num(process.env.MAX_AGE_HOURS, 72),
  // An event that started longer ago than this takes no new headline; a later development becomes its own event,
  // tagged "follow-up".
  followupHours: num(process.env.FOLLOWUP_HOURS, 24),
  // Events older than MAX_AGE_HOURS move to data/archive/<day>.jsonl, searchable from the map ("older" window) and by
  // event link, for this many days.
  archiveDays: num(process.env.ARCHIVE_DAYS, 60),
  includeRssDirectory: (process.env.INCLUDE_RSS_DIRECTORY ?? 'true') !== 'false',
  // Poll intervals per tier (ms). Tier 1 = breaking/wire, 2 = major outlets, 3 = wide net.
  pollIntervals: { 1: 60_000, 2: 180_000, 3: 600_000, 4: num(process.env.TIER4_MINUTES, 30) * 60_000 },
  fetchConcurrency: num(process.env.FETCH_CONCURRENCY, 16),
  // Items from tier 3/4 low-trust sources only go to Claude if the keyword pre-filter thinks they might be an event.
  prefilterMinScore: num(process.env.PREFILTER_MIN_SCORE, 30),
  // Hard cost cap: at most this many tier 3/4 items per hour go to Claude; overflow is dropped (counted as `capped`).
  wideNetClaudePerHour: num(process.env.WIDE_NET_CLAUDE_PER_HOUR, sphereEnabled ? 1000 : 3000),
  // Items still waiting for triage this long after publication are dropped (counted as `stale`): a live map does not
  // want yesterday's backlog, and on the one-slot Sphere worker the backlog used to grow faster than it drained, so news
  // reached the map hours late. It holds in every triage mode (also while the model is paused, when the queues only
  // grow) and at the queue cap (store.js QUEUE_MAX). Default 6 h on Sphere, 24 h otherwise; 0 = off.
  backlogMaxAgeHours: num(process.env.BACKLOG_MAX_AGE_HOURS, sphereEnabled ? 6 : 24),
  // The desk takes the newest shortlisted items first instead of the oldest (default on with Sphere, see above).
  deskNewestFirst: (process.env.DESK_NEWEST_FIRST ?? (sphereEnabled ? 'true' : 'false')) === 'true',
  triageIntervalMs: 12_000,
  triageBatchSize: num(process.env.DESK_BATCH_SIZE, sphereEnabled ? 3 : 40),
  // Live traffic overlays (flights via OpenSky, military via adsb.lol, ships via aisstream.io). See README.
  traffic: {
    enabled: (process.env.TRAFFIC ?? 'true') !== 'false',
    openskyId: (process.env.OPENSKY_CLIENT_ID || '').trim(),
    openskySecret: (process.env.OPENSKY_CLIENT_SECRET || '').trim(),
    // Anonymous OpenSky allows ~100 global snapshots a day (one every 15 min); a free account allows one every ~90 s.
    flightsSeconds: num(process.env.FLIGHTS_SECONDS, process.env.OPENSKY_CLIENT_ID && process.env.OPENSKY_CLIENT_SECRET ? 90 : 900),
    milSeconds: num(process.env.MIL_SECONDS, 60),
    aisKey: (process.env.AISSTREAM_API_KEY || '').trim(),
    // Minutes without a traffic request before the feeds go idle (flights paused, ships only near chokepoints).
    idleMinutes: num(process.env.TRAFFIC_IDLE_MINUTES, 10),
  },
  // Context layers (see context.js): hazards, launches and chokepoints are always part of it; the heavier feeds can be
  // switched off one by one. WALL_SOURCES hands the Stream Wall cameras near severe events and launch webcasts.
  context: {
    enabled: (process.env.CONTEXT ?? 'true') !== 'false',
    fires: (process.env.CONTEXT_FIRES ?? 'true') !== 'false',
    gnss: (process.env.CONTEXT_GPS ?? 'true') !== 'false',
    cables: (process.env.CONTEXT_CABLES ?? 'true') !== 'false',
    bases: (process.env.CONTEXT_BASES ?? 'true') !== 'false',
    cameras: (process.env.CONTEXT_CAMERAS ?? 'true') !== 'false',
    wallSources: (process.env.WALL_SOURCES ?? 'true') !== 'false',
    wallCameras: Math.max(0, Math.min(8, Math.floor(num(process.env.WALL_CAMERAS, 2)))),
    wallSeverity: Math.max(1, Math.min(5, Math.floor(num(process.env.WALL_CAMERA_SEVERITY, 4)))),
  },
  // Elections layer: calendar from Wikidata, refreshed every few hours; window of past/future days to keep.
  elections: {
    enabled: (process.env.ELECTIONS ?? 'true') !== 'false',
    refreshHours: num(process.env.ELECTIONS_REFRESH_HOURS, 6),
    pastDays: 14,
    futureDays: 60,
  },
  // Happenings layer: concerts, nightlife, sports, theatre and festivals happening today, by city. Ticketmaster's free
  // Discovery API needs a key; festivals/fairs/conferences also come from Wikidata (keyless).
  happenings: {
    enabled: (process.env.HAPPENINGS ?? 'true') !== 'false',
    ticketmasterKey: (process.env.TICKETMASTER_API_KEY || '').trim(),
    refreshHours: num(process.env.HAPPENINGS_REFRESH_HOURS, 3),
    // Ticketmaster markets to pull (two-letter codes). The default covers everywhere it has real inventory.
    countries: (process.env.HAPPENINGS_COUNTRIES || 'US,CA,MX,BR,AR,CL,CO,PE,GB,IE,FR,DE,AT,CH,NL,BE,LU,ES,PT,IT,PL,CZ,SK,HU,RO,BG,HR,RS,SI,GR,TR,SE,NO,DK,FI,EE,LV,LT,IS,UA,GE,IL,AE,SA,ZA,MA,TN,AU,NZ,JP,KR,TW,HK,SG,MY,TH,IN').split(',').map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s)),
    hoursAhead: num(process.env.HAPPENINGS_HOURS_AHEAD, 36),
    // Club nights from Resident Advisor's (unofficial) GraphQL endpoint for these cities or countries, the places
    // Ticketmaster does not reach. RA=false turns it off.
    raEnabled: (process.env.RA ?? 'true') !== 'false',
    raCities: (process.env.RA_CITIES || 'Tbilisi,Armenia,Moscow,Saint Petersburg,Egypt,Istanbul,Belgrade,Beijing,Shanghai,Azerbaijan,Kazakhstan,Kyiv,Dubai,Tel Aviv,Lagos,Nairobi,Bangkok,Mexico City,Bogotá,Buenos Aires,Sao Paulo,Cape Town,Mumbai,Seoul,Tokyo,Taipei,Jakarta,Manila,Singapore,Hanoi,Kuala Lumpur,Athens,Bucharest,Lisbon,Warsaw,Berlin,Amsterdam,London').split(',').map((s) => s.trim()).filter(Boolean),
  },
  // Anime calendar (AniList): what airs this week, plus the viewer's own list once an AniList account is connected.
  // Create a client at anilist.co/settings/developer with redirect URL <PUBLIC_URL>/auth/callback.
  // Figure releases: the MyFigureCollection profile to read (set on the admin page) and how often.
  mfc: { user: (process.env.MFC_USER || '').trim(), refreshHours: Math.max(1, num(process.env.MFC_REFRESH_HOURS, 12)), currency: (process.env.MFC_CURRENCY || 'USD').trim().toUpperCase().slice(0, 3) },
  // Morning brief: one Claude call a day (see digest.js), on CLAUDE_BRIEF_MODEL within CLAUDE_BRIEF_DAILY_USD.
  digest: {
    enabled: (process.env.DIGEST ?? 'true') !== 'false',
    hour: Math.min(23, Math.max(0, num(process.env.DIGEST_HOUR, 7))),
    // While the signed-in owner has the brief panel open, a brief older than this many hours is written again
    // (DIGEST_AUTO_HOURS, 0 = only by hand and once a day). Each one is a brief-tier call, so not below one hour.
    autoHours: (() => { const h = num(process.env.DIGEST_AUTO_HOURS, 3); return h > 0 ? Math.max(1, h) : 0; })(),
    model: (process.env.DIGEST_MODEL || process.env.STAGE1_MODEL || 'newsmap-screen').trim(), // gateway fallback; Claude: CLAUDE_BRIEF_MODEL
  },
  anime: {
    enabled: (process.env.ANIME ?? 'true') !== 'false',
    clientId: (process.env.ANILIST_CLIENT_ID || '').trim(),
    clientSecret: (process.env.ANILIST_CLIENT_SECRET || '').trim(),
    redirectUri: (process.env.ANILIST_REDIRECT_URI || `${(process.env.PUBLIC_URL || `http://localhost:${num(process.env.PORT, 3000)}`).trim().replace(/\/+$/, '')}/auth/callback`).trim(),
    refreshHours: num(process.env.ANIME_REFRESH_HOURS, 2),
    adult: true, // adult titles are always included; there is no switch
    // Watch detection (Taiga-style): read browser and player window titles on this machine and save progress to
    // AniList once an episode has been on screen for the delay. Windows only.
    watch: (process.env.ANIME_WATCH ?? 'true') !== 'false',
    watchDelaySeconds: num(process.env.ANIME_WATCH_DELAY_SECONDS, 90),
    watchApps: (process.env.ANIME_WATCH_APPS || 'librewolf,firefox,chrome,msedge,brave,vivaldi,opera,mpv,vlc,mpc-hc64,mpc-hc,mpc-be64,mpc-be,PotPlayerMini64').split(',').map((s) => s.trim()).filter(Boolean),
    // Shows not on the list: add them as Watching automatically (true) or wait for the Add button on the calendar (false).
    trackNew: (process.env.ANIME_TRACK_NEW ?? 'false') === 'true',
  },
  // Doujin/Media Vault: a separate local archive program shown under /vault to signed-in users (see vault.js).
  // VAULT_DIR is its folder (the one holding server/vault.py); empty turns the feature off.
  vault: {
    dir: (process.env.VAULT_DIR || '').trim(),
    port: num(process.env.VAULT_PORT, 8765),
    python: (process.env.VAULT_PYTHON || 'python').trim(),
    // The vault's own short address on this PC ("Open vault" goes there when this browser can reach it, else /vault/).
    url: (process.env.VAULT_URL || (process.env.VAULT_HOST ? `https://${process.env.VAULT_HOST.trim().toLowerCase()}/` : 'https://vault/')).trim(),
    // The vault's own public name (a Cloudflare Tunnel hostname, e.g. vault.example.com). There the vault is the
    // whole site, open only to the owner's spherein.space gateway sign-in (VAULT_GITHUB_IDS), which unlocks it.
    // Empty: the vault stays at /vault only.
    host: (process.env.VAULT_HOST || '').trim().toLowerCase().replace(/[^a-z0-9.-]/g, ''),
    // The only GitHub accounts (numeric ids) the vault opens for, whatever else ADMIN_GITHUB_IDS lets into
    // NewsMap. Defaults to ADMIN_GITHUB_IDS; empty means nobody.
    githubIds: (process.env.VAULT_GITHUB_IDS ?? process.env.ADMIN_GITHUB_IDS ?? '').split(',').map((s) => s.trim()).filter((s) => /^\d{1,20}$/.test(s)),
    // Shared with the vault process so only NewsMap can ask it to unlock (derived from SESSION_SECRET, nothing extra
    // to configure).
    gateSecret: process.env.SESSION_SECRET ? crypto.createHmac('sha256', process.env.SESSION_SECRET.trim()).update('doujinvault-gate').digest('hex') : '',
  },
  // Desktop panel: DESKTOP_DIR is a separate folder of desktop helpers listed in its desktop-tools.json (see
  // desktop.js); empty turns the panel off. DESKTOP_PYTHON runs its scripts (pythonw shows no console window).
  // The Stream Wall in that folder listens on STREAMWALL_PORT; STREAMWALL_AI=false stops the small model from
  // choosing its replacement streams (the wall then falls back to viewer counts).
  desktop: {
    dir: (process.env.DESKTOP_DIR || '').trim(),
    python: (process.env.DESKTOP_PYTHON || 'pythonw').trim(),
    wallPort: num(process.env.STREAMWALL_PORT, 8791),
    marketPort: num(process.env.MARKETWALL_PORT, 8792),
    pickStreams: (process.env.STREAMWALL_AI ?? 'true') !== 'false',
    pickModel: (process.env.STREAMWALL_MODEL || process.env.STAGE1_MODEL || 'newsmap-screen').trim(), // gateway fallback; Claude: CLAUDE_FAST_MODEL
  },
  // Firewall panel: netguard is a separate program that watches this PC's outbound traffic (see netguard.js).
  // NETGUARD_DIR is its folder; empty turns the panel off. NETGUARD_PAGE is netguard's own dashboard, where the
  // controls live; NETGUARD_URL is its loopback API, which NewsMap only reads.
  netguard: {
    enabled: (process.env.NETGUARD ?? 'true') !== 'false' && Boolean((process.env.NETGUARD_DIR || '').trim()),
    dir: (process.env.NETGUARD_DIR || '').trim(),
    url: (process.env.NETGUARD_URL || 'http://127.0.0.1:7878').trim(),
    page: /^https?:\/\/[^\s"'<>]+$/.test((process.env.NETGUARD_PAGE || '').trim()) ? process.env.NETGUARD_PAGE.trim() : 'https://firewall/',
    task: (process.env.NETGUARD_TASK || 'NewsMap NetGuard').trim().replace(/[^\w .-]/g, ''),
    autostart: (process.env.NETGUARD_AUTOSTART ?? 'true') !== 'false',
  },
  // Cloudflare Tunnel watch (see tunnel.js). TUNNEL_TASK is the scheduled task that runs cloudflared; empty turns the
  // watch off. TUNNEL_METRICS_URL is cloudflared's loopback metrics server, which NewsMap only reads.
  tunnel: {
    enabled: (process.env.TUNNEL ?? 'true') !== 'false' && Boolean((process.env.TUNNEL_TASK || '').trim()),
    task: (process.env.TUNNEL_TASK || '').trim().replace(/[^\w .-]/g, ''),
    metricsUrl: (process.env.TUNNEL_METRICS_URL || 'http://127.0.0.1:20241').trim(),
    host: (process.env.TUNNEL_HOST || '').trim().replace(/[^\w.-]/g, '').slice(0, 253),
    autostart: (process.env.TUNNEL_AUTOSTART ?? 'true') !== 'false',
  },
  // Site watch (see sites.js): Nova's status page. STATUS_WATCH=false or SITE_WATCH=false leaves it alone.
  sites: {
    enabled: (process.env.SITE_WATCH ?? 'true') !== 'false',
    statusPage: (process.env.STATUS_WATCH ?? 'true') !== 'false',
  },
  // The keeper (keeper.js): a small process with a task of its own that looks after Nova, her monitor, her Discord bridge,
  // the vault engine and the T3 pin watcher, so that a NewsMap restart does not touch them. KEEPER_PORT is its loopback
  // port and the switch: set, NewsMap leaves them to it and only reads its status; empty or 0, NewsMap does it itself.
  // KEEPER_MONITOR: the command line of Nova's monitor as a JSON array, run in NOVA_DIR; empty, there is none.
  keeper: { port: num(process.env.KEEPER_PORT, 0), monitor: (process.env.KEEPER_MONITOR || '').trim(), monitorHealth: (process.env.KEEPER_MONITOR_HEALTH || 'http://127.0.0.1:8784/healthz').trim() },
  // Nova, the AI companion (a separate program, see nova.js). NOVA_DIR is her folder (the one holding app/server.py
  // and run.bat); empty, or NOVA_AUTOSTART=false, and NewsMap leaves her alone. NOVA_PYTHON defaults to the
  // environment her run.bat installs. She keeps running through a NewsMap restart (nova.js). NOVA_SHOW=false starts her without opening her
  // page (in the Market Wall window, or else a browser tab).
  nova: {
    task: (process.env.NOVA_TASK || '').trim().replace(/[^\w .-]/g, ''),
    enabled: (process.env.NOVA_AUTOSTART ?? 'true') !== 'false' && Boolean((process.env.NOVA_DIR || '').trim()),
    dir: (process.env.NOVA_DIR || '').trim(),
    python: (process.env.NOVA_PYTHON || '').trim(),
    show: (process.env.NOVA_SHOW ?? 'true') !== 'false',
  },
  // Tells the owner at once when something huge happens (huge.js). HUGE_NEWS=false: not at all. ringFile: the
  // reminders of Nova's Discord bridge, which rings the owner for one that is due (discordcall.js).
  huge: { enabled: process.env.HUGE_NEWS !== 'false', ringFile: (process.env.NOVA_DIR || '').trim() ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'waifu', 'discord-bridge', 'reminders.json') : '' },
  // Where hostlink (the k3s cluster's way to this PC) ends: a node port and an edge port of their own, on which no
  // request is ever "this PC" (auth.js). NM_CLUSTER_PORT=0 turns both off. See cluster-key.js for the key.
  cluster: (() => {
    const port = num(process.env.NM_CLUSTER_PORT, num(process.env.PORT, 3000) + 10);
    return { port: port > 0 ? port : 0, edgePort: port > 0 ? num(process.env.NM_CLUSTER_EDGE_PORT, port - 1) : 0, keyFile: path.join(DATA_DIR, 'cluster.key') };
  })(),
  userAgent: 'NewsMap/0.1 (personal live news map; contact: local)',
};
