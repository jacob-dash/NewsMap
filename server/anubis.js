// Anubis, the browser check between the edge (server/edge.js, on the public port) and this server:
//
//   browser / cloudflared  ->  edge (3000, in this process)  ->  Anubis (ANUBIS_PORT, 3002)  ->  NewsMap (PORT, 3001)
//
// With NM_GATEWAY=self (the scheduled task runs this server through sphere-run, which sets it) the server starts
// Anubis itself once its own port listens, starts it again when it exits, and stops it when the server exits. Anubis
// is spawned attached, so node's own job object (libuv, kill-on-close) ends it even when the server crashes. On Linux the
// systemd unit's cgroup does the same (KillMode=control-group), and Anubis's output goes to the journal with the
// server's own (JOURNAL_STREAM set) instead of per-run files.
// Without NM_GATEWAY=self, scripts/run-server.ps1 (the old supervisor, kept as a fallback) starts Anubis with the
// same settings; scripts/runtime-config.mjs prints gatewaySettings() for it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config, DATA_DIR } from './config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// ANUBIS_BIN names the program. Defaults: the Windows build that scripts/install-anubis.ps1 unpacks, or on Linux the one
// deploy/linux/install-anubis.sh puts in tools/anubis/ (both v1.28.2, checked against a pinned SHA-256).
export const ANUBIS_VERSION = '1.28.2';
export function anubisBin(env = process.env, platform = process.platform, root = ROOT) {
  if ((env.ANUBIS_BIN || '').trim()) return env.ANUBIS_BIN.trim();
  return platform === 'win32'
    ? path.join(root, 'data', 'tools', 'anubis', `v${ANUBIS_VERSION}`, `anubis-${ANUBIS_VERSION}-windows-amd64`, 'bin', 'anubis.exe')
    : path.join(root, 'tools', 'anubis', 'anubis');
}
export const ANUBIS_EXE = anubisBin();

// The values the supervisor used to read from scripts/runtime-config.mjs.
export function gatewaySettings(cfg = config, env = process.env) {
  const url = new URL(cfg.publicUrl);
  const publicPort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  // Where the gateway's browser check may send a visitor back to: the public address, the same port on 127.0.0.1
  // (as local as localhost), and any PUBLIC_HOSTS. Anubis 1.28 cannot parse "127.0.0.1:3000" and stops at startup, so
  // the address is written with a one-character wildcard in place of the colon. "*" would also match
  // "127.0.0.1.evil.example:3000" and make the gateway an open redirect; "?" matches the colon and nothing longer.
  const local = ['localhost', '127.0.0.1'].includes(url.hostname) ? [`127.0.0.1?${publicPort}`] : [];
  const redirectDomains = [...new Set([url.host, ...local, ...cfg.publicHosts])].join(',');
  // The gateway's cookie is Secure when the site is served over HTTPS anywhere: PUBLIC_URL itself, or PUBLIC_HOSTS (a
  // tunnel, always https) in front of a loopback PUBLIC_URL. Browsers accept Secure cookies on http://localhost and
  // http://127.0.0.1, so local use keeps working.
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const secure = url.protocol === 'https:' || (loopback && cfg.publicHosts.length > 0);
  // With the gateway on, the public port belongs to the edge (server/edge.js), which hands requests to Anubis on its
  // own loopback port (ANUBIS_PORT, default 3002).
  const anubisPort = Number(env.ANUBIS_PORT) || 3002;
  if ([publicPort, cfg.port].includes(anubisPort)) throw new Error('ANUBIS_PORT must differ from PORT and the PUBLIC_URL port');
  return { port: cfg.port, host: cfg.bindHost, publicPort, anubisPort, publicHost: url.host, redirectDomains, secure, anubis: cfg.anubisEnabled };
}

// Anubis's environment: only what a Windows or Linux program needs plus its own settings. It never sees NewsMap's .env
// (session secret, API keys), which dotenv loaded into this process.
export function anubisEnv(s, root = ROOT, env = process.env, dataDir = path.join(root, 'data')) {
  const out = {};
  for (const k of ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'windir', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'USERNAME', 'USER', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'ProgramData', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) if (env[k]) out[k] = env[k];
  return Object.assign(out, {
    BIND: `127.0.0.1:${s.anubisPort}`,
    TARGET: `http://127.0.0.1:${s.port}`,
    // No TARGET_HOST: the browser's own Host reaches the backend, which accepts only this site's names. Rewriting it
    // to one fixed name would let a DNS-rebinding page through the backend's host check. No USE_REMOTE_ADDRESS or
    // CUSTOM_REAL_IP_HEADER: the client address comes from the edge's X-Real-IP (the socket address is the edge's).
    // A pass is valid only for the name and the client it was earned on (the edge sets this header to "host|client").
    JWT_RESTRICTION_HEADER: 'X-NewsMap-Pass-Scope',
    COOKIE_SECURE: String(s.secure),
    COOKIE_HTTP_ONLY: 'true',
    // Partitioned cookies require Secure, which is incompatible with local HTTP.
    COOKIE_PARTITIONED: 'false',
    // COOKIE_SAME_SITE is the name Anubis reads (COOKIE_SAME_SITE_MODE was ignored, leaving SameSite=None).
    COOKIE_SAME_SITE: 'Lax',
    COOKIE_PREFIX: 'newsmap-anubis',
    REDIRECT_DOMAINS: s.redirectDomains,
    POLICY_FNAME: path.join(root, 'security', 'anubis-policy.json'),
    SERVE_ROBOTS_TXT: 'true',
    // Signed with a key that survives restarts: a new key every start made every open page fail until refreshed.
    ED25519_PRIVATE_KEY_HEX_FILE: path.join(dataDir, 'anubis-key.hex'),
    METRICS_BIND: '127.0.0.1:9090',
    // Go lets an idle heap sit at twice what is live. Anubis keeps about 5 MB live; a soft 32 MiB limit and a tighter
    // GC target keep it near that, and the limit is soft, so a burst of challenges still gets memory.
    GOMEMLIMIT: '32MiB',
    GOGC: '50',
  });
}

function ensureKey(file) {
  if (!fs.existsSync(file)) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 }); }
}

// The supervisor wrote new log files per run and kept 14 days / the newest 40; the same rule for what is left.
function trimLogs() {
  try {
    const re = /^(server|anubis|edge)-\d{8}-\d{6}-[0-9a-f]{8}(-error)?\.log$/;
    const files = fs.readdirSync(DATA_DIR).filter((f) => re.test(f)).map((f) => ({ f, t: fs.statSync(path.join(DATA_DIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    const cut = Date.now() - 14 * 86400_000;
    files.forEach(({ f, t }, i) => { if (i >= 40 || t < cut) fs.rmSync(path.join(DATA_DIR, f), { force: true }); });
  } catch { /* best effort */ }
}

const runStamp = () => {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${crypto.randomBytes(4).toString('hex')}`;
};

const state = { child: null, pid: null, starts: 0, lastExit: null, stopping: false };
export const anubisStatus = () => ({ managed: state.starts > 0, pid: state.pid, starts: state.starts, lastExit: state.lastExit });

// Starts Anubis and keeps it running: 2 s after an exit, doubling to 60 s, back to 2 s after 5 minutes up.
export function startAnubis({ exe = ANUBIS_EXE } = {}) {
  if (state.starts > 0) return;
  if (!fs.existsSync(exe)) { console.error(`[anubis] missing (${exe}); run ${process.platform === 'win32' ? 'scripts/install-anubis.ps1' : 'deploy/linux/install-anubis.sh'} or set ANUBIS_BIN`); process.exit(1); }
  const s = gatewaySettings();
  const env = anubisEnv(s, ROOT, process.env, DATA_DIR);
  // Under systemd (JOURNAL_STREAM) its output joins the server's in the journal; elsewhere a file per run, as before.
  const journal = Boolean(process.env.JOURNAL_STREAM);
  ensureKey(env.ED25519_PRIVATE_KEY_HEX_FILE);
  if (!journal) trimLogs();
  let wait = 2000;
  const run = () => {
    if (state.stopping) return;
    let fd = journal ? 'inherit' : 'ignore';
    if (!journal) { try { fd = fs.openSync(path.join(DATA_DIR, `anubis-${runStamp()}.log`), 'a'); } catch { /* no log */ } }
    const started = Date.now();
    // Anubis reads a .env file from its working directory; started in the project folder it loaded NewsMap's own,
    // so it starts in its own folder.
    const c = spawn(exe, [], { cwd: path.dirname(exe), env, windowsHide: true, stdio: ['ignore', fd, fd] });
    if (typeof fd === 'number') fs.closeSync(fd);
    state.child = c; state.pid = c.pid; state.starts++;
    console.log(`[anubis] started pid ${c.pid} on 127.0.0.1:${s.anubisPort}`);
    c.on('error', (e) => console.error(`[anubis] ${e.code || e.message}`));
    c.on('exit', (code, signal) => {
      state.child = null; state.pid = null; state.lastExit = { code, signal, at: Date.now() };
      if (state.stopping) return;
      if (Date.now() - started > 300_000) wait = 2000;
      console.error(`[anubis] exited (${code ?? signal}); starting again in ${wait / 1000} s`);
      setTimeout(run, wait).unref();
      wait = Math.min(wait * 2, 60_000);
    });
  };
  run();
  process.on('exit', () => { state.stopping = true; try { state.child?.kill(); } catch { /* gone */ } });
}
