// AnimeViewer (anime.<domain>, Desktop/AnimeViewer/server.py) is a separate program that Nova's anime_site tool
// starts and stops. NewsMap keeps it up too, so the site comes back when it falls over even while Nova is down:
// every 20 seconds it asks the site's /healthz, and when the site is down it starts it again, with no window and
// detached (AnimDL's pythonw), so it outlives NewsMap like Nova does. A copy that is running but stops answering
// for 45 seconds is ended and started again. Only while the site is meant to be on: Nova's "stop" removes
// waifu/data/anime-site.on and then NewsMap leaves it alone. Settings come from Nova's config.json (anime_dir,
// animdl_dir, anime_port, anime_subdomain, cloudflare_domain), the same ones her tool uses.
// ANIME_SITE_AUTOSTART=false turns this off. The site logs to %LOCALAPPDATA%\AnimeViewer\server.log itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import dotenv from 'dotenv';
import { config } from './config.js';

// Every 20 s while it answers; every 4 s once it misses, so an outage is noticed and fixed in seconds.
// A copy that still holds the port but has not answered for HUNG_MS is ended and started again.
const CHECK_MS = 20_000, RECHECK_MS = 4_000, WAKE_MS = 60_000, HUNG_MS = 45_000;
let state = { enabled: false, running: false, lastStart: null, starts: 0, lastError: '', lastDown: null };
let launchedAt = 0, missingSince = 0, timer = null;

function settings() {
  const home = os.homedir();
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(config.nova.dir, 'config.json'), 'utf8')); } catch { /* defaults */ }
  const expand = (p) => String(p).replace(/%([^%]+)%/g, (_, k) => process.env[k] || '');
  const port = Number(cfg.anime_port) || 8796;
  const label = String(cfg.anime_subdomain || 'anime').trim().toLowerCase();
  const domain = String(process.env.CLOUDFLARE_DOMAIN || cfg.cloudflare_domain || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  return {
    dir: expand(cfg.anime_dir || path.join(home, 'Desktop', 'Infrastructure', 'AnimeViewer')),
    animdl: expand(cfg.animdl_dir || path.join(home, 'animdl')),
    port, hostname: domain ? `${label}.${domain}` : 'localhost',
    flag: path.join(config.nova.dir, 'data', 'anime-site.on'),
  };
}

// The shared {"ok":true} JSON body (docs/conventions.md), or the plain `ok` older copies answer with.
export function healthBody(text) {
  const t = String(text).trim();
  if (t === 'ok') return true;
  try { return JSON.parse(t)?.ok === true; } catch { return false; }
}

async function healthy(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(5000) });
    return r.ok && healthBody(await r.text());
  } catch { return false; }
}

// Ends a copy of the site on this port that is running but no longer answers (matched on its command line).
function endHung(port) {
  const ps = `Get-CimInstance Win32_Process -Filter "Name='pythonw.exe' OR Name='python.exe'" | Where-Object { $_.CommandLine -match 'AnimeViewer' -and $_.CommandLine -match 'server\\.py' -and $_.CommandLine -match '--port ${port}\\b' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  return new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, timeout: 30_000 }, () => resolve()));
}

// The site's environment: this server's own, without what NewsMap's .env put in it (model keys, the database URL,
// admin ids: none of the site's business), except the settings meant for the site.
export function siteEnv(s, env = process.env, own = ownEnvKeys()) {
  const out = {};
  for (const [k, v] of Object.entries(env)) { const K = k.toUpperCase(); if (!own.has(K) || /^(ANIME|ANIMDL)/.test(K)) out[k] = v; }
  out.ANIMDL_DIR = s.animdl;
  return out;
}
function ownEnvKeys() {
  try { return new Set(Object.keys(dotenv.parse(fs.readFileSync(path.join(process.cwd(), '.env')))).map((k) => k.toUpperCase())); } catch { return new Set(); }
}

function launch(s) {
  const python = path.join(s.animdl, '.venv', 'Scripts', 'pythonw.exe'), script = path.join(s.dir, 'server.py');
  for (const [p, what] of [[python, "AnimDL's pythonw"], [script, 'AnimeViewer server.py']]) {
    if (!fs.existsSync(p)) { state.lastError = `${what} missing at ${p}`; return; }
  }
  const c = spawn(python, [script, '--port', String(s.port), '--hostname', s.hostname], {
    cwd: s.dir, env: siteEnv(s), windowsHide: true, detached: true, stdio: 'ignore',
  });
  c.once('error', (e) => { state.lastError = `cannot start: ${e.code || e.message}`; console.warn(`[anime-site] ${state.lastError}`); });
  c.unref();
  launchedAt = Date.now(); state.lastStart = new Date().toISOString(); state.starts++; state.lastError = '';
  console.log(`[anime-site] was down; started it again (PID ${c.pid}) on 127.0.0.1:${s.port}`);
}

// Whether anything holds the port (a TCP connect, not a page: a busy copy may be slow to answer one).
function listening(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(2000, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

// What one check calls, in one place so a test can stand in for the site and the process list.
const deps = { healthy, listening, endHung, launch };
export const _test = { deps, check: () => check() };

async function check() {
  let next = CHECK_MS;
  try {
    const s = settings();
    if (!fs.existsSync(s.flag)) { state.running = false; missingSince = 0; return; }   // stopped on purpose
    if (await deps.healthy(s.port)) {
      if (missingSince) console.log(`[anime-site] answering again after ${Math.round((Date.now() - missingSince) / 1000)} s`);
      state.running = true; missingSince = 0; return;
    }
    next = RECHECK_MS;
    state.running = false;
    if (!missingSince) { missingSince = Date.now(); state.lastDown = new Date().toISOString(); }
    if (Date.now() - launchedAt < WAKE_MS) return;   // a copy we just started is still waking up
    if (await deps.listening(s.port)) {
      // Something holds the port but does not answer: give it time, then end it. (A second copy could not
      // start anyway: the site takes its port exclusively.)
      if (Date.now() - missingSince < HUNG_MS) return;
      console.warn(`[anime-site] holds its port but has not answered for ${Math.round((Date.now() - missingSince) / 1000)} s; ending it`);
      if (!fs.existsSync(s.flag)) { missingSince = 0; return; }   // stopped meanwhile: Nova ends it herself
      await deps.endHung(s.port);
    }
    // The checks above take seconds (up to 5 s on /healthz, 30 s ending a hung copy). Nova's "stop" removes the note
    // and then ends the site; when that happened meanwhile, starting it here would leave a copy nobody stops.
    // Looked at again right before the start: her stop removes the note first and lists processes after, so a copy
    // started while the note was still there is one her stop ends.
    if (!fs.existsSync(s.flag)) { missingSince = 0; return; }
    deps.launch(s);
  } catch (e) {
    state.lastError = e.message;
  } finally {
    timer = setTimeout(check, next);
    timer.unref();
  }
}

export function startAnimeSite() {
  state.enabled = (process.env.ANIME_SITE_AUTOSTART ?? 'true') !== 'false' && Boolean(config.nova.dir) && process.platform === 'win32';
  if (state.enabled && !timer) check();
}
export const animeSiteStatus = () => ({ ...state });
