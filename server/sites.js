// Site watch: the spherein.space sites that run as programs of their own on this PC, kept up by NewsMap the way
// tunnel.js keeps cloudflared up. Every 20 seconds each is asked over loopback, and one that is down is brought back:
//   - Flights (flights.<domain>, Desktop/Flights): GET /api/health on FLIGHTS_URL. Started through its scheduled
//     task (FLIGHTS_TASK, "Flights").
//   - The sphere-auth gateway (auth.<domain>): GET /healthz on GATEWAY_URL, asked for by that name. Every
//     *.spherein.space name reaches its app through the gateway, so Flights and the status page are down with it.
//     Started through its task (GATEWAY_TASK, "SphereAuth").
//   - The homepage (the bare <domain>, .t3/projects/spherein-space): GET / on HOME_URL. Started through its task
//     (HOME_TASK, "SphereinSite").
//   - The status page (status.<domain>): Nova's third loopback port (her statuspage.py; status_port and
//     status_hostname in her config.json). nova.js keeps Nova herself up. When she answers on her own port but the
//     status port has stopped answering for a minute, she is ended and nova.js starts her again within 15 seconds.
//     That interrupts her, so it happens at most once every 15 minutes.
// Nothing listening on a port: its task is started at once (a running task ignores the start, so a copy is never
// doubled). Listening but not answering for three checks in a row: the process holding the port is ended, only when
// it is the program expected there (flights.exe, or node.exe for its fallback; node.exe for the gateway and
// the homepage; Python for Nova), and then started again.
// The task restart-on-failure settings do not cover a server that exits on its own, which is why this is needed.
// SITE_WATCH=false turns all of it off. Windows only. No Claude tokens.
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { runScheduledTask } from './schtask.js';
import { config } from './config.js';

const CHECK_MS = 20_000, HUNG_CHECKS = 3, NOVA_GAP_MS = 15 * 60_000;
const s = config.sites;
const targets = [];
let timer = null;

// Nova's config.json (read each time, so an edit there is picked up): her own port, the status port and names.
function novaConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(config.nova.dir, 'config.json'), 'utf8')); } catch { return {}; }
}
function domain() {
  return String(process.env.CLOUDFLARE_DOMAIN || novaConfig().cloudflare_domain || 'spherein.space').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
}
// Only loopback http addresses are asked; anything else leaves that site unwatched.
function loopback(url) {
  try { const u = new URL(url); return u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port ? u : null; } catch { return null; }
}

// 'up': an HTTP answer below 500 within 5 s. 'hung': the port takes the connection but gives no usable answer.
// 'down': nothing listening.
export function probe(url, host) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = http.get({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, headers: { host: host || u.host, 'user-agent': 'NewsMap site watch' }, timeout: 5000 }, (res) => {
      res.resume();
      resolve(res.statusCode < 500 ? 'up' : 'hung');
    });
    req.once('timeout', () => { req.destroy(); resolve('hung'); });
    req.once('error', (e) => resolve(e.code === 'ECONNREFUSED' ? 'down' : 'hung'));
  });
}
const listening = (port) => new Promise((resolve) => {
  const c = net.connect({ host: '127.0.0.1', port });
  c.setTimeout(1500);
  c.once('connect', () => { c.destroy(); resolve(true); });
  c.once('timeout', () => { c.destroy(); resolve(false); });
  c.once('error', () => resolve(false));
});

// What to do after one check. `misses` counts the checks in a row that found the site hung; `sinceStart` is how long
// ago it was last started (Infinity: never by us), and nothing is done while a fresh start may still be waking up.
export function decide(state, misses, sinceStart, wakeMs) {
  if (state === 'up') return 'none';
  if (sinceStart < wakeMs) return 'wait';
  if (state === 'down') return 'start';
  return misses >= HUNG_CHECKS ? 'restart' : 'wait';
}

// Ends the process listening on that loopback port, only when its program name matches `image` (a regex source).
// Resolves the process id that was ended, or 0.
function endListener(port, image) {
  const ps = `$p = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess; `
    + `if ($p) { $w = Get-CimInstance Win32_Process -Filter "ProcessId=$p"; if ($w -and $w.Name -match '${image}') { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; Write-Output $p } }`;
  return new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, timeout: 30_000 },
    (_e, out) => resolve(Number(String(out || '').trim()) || 0)));
}
const endTask = (name) => new Promise((resolve) => execFile('schtasks.exe', ['/End', '/TN', name], { windowsHide: true, timeout: 15_000 }, () => resolve()));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A site run by a scheduled task (Flights, the gateway). `asks` is the Host it is asked for by (null: its loopback
// address, which Flights trusts); `shows` is its public name, for the status output; `image` the program names
// (a regex source) that may be ended when it hangs.
function taskTarget(name, url, path_, asks, shows, task, image) {
  const u = loopback(url);
  if (!u || !task) return null;
  return {
    name, wakeMs: 60_000,
    where: () => ({ url: new URL(path_, u).href, host: asks ? asks() : null, shows: shows(), port: Number(u.port) }),
    async start(t) {
      const r = await runScheduledTask(task);
      if (!r.ok) throw new Error(r.error);
      console.log(`[sites] ${t.name} was down; started the "${task}" task`);
    },
    async restart(t, port) {
      const pid = await endListener(port, image);
      console.warn(`[sites] ${t.name} stopped answering${pid ? `; ended PID ${pid}` : ''}`);
      await sleep(3000);       // the task's launcher exits with the server; /End covers one that is still winding down
      await endTask(task);
      await this.start(t);
    },
  };
}

// The status page: a port of Nova's, so it comes back by restarting her (nova.js starts her again).
function statusTarget() {
  if (!s.statusPage || !config.nova.enabled) return null;
  let lastNovaRestart = 0;
  return {
    name: 'Status page', wakeMs: 120_000,
    where: () => {
      const c = novaConfig();
      const host = String(c.status_hostname || '').trim().toLowerCase();
      return host ? { url: `http://127.0.0.1:${Number(c.status_port) || 8779}/`, host, shows: host, port: Number(c.status_port) || 8779, novaPort: Number(c.port) || 8777 } : null;
    },
    // Nothing on the status port: when Nova is down too, nova.js is already starting her; otherwise only her status
    // listener has gone, which is the same case as hung.
    async start(t, port, w) { if (await listening(w.novaPort)) await this.restart(t, port, w); else t.skipped = 'Nova is down; nova.js starts her'; },
    async restart(t, port) {
      if (Date.now() - lastNovaRestart < NOVA_GAP_MS) { t.skipped = 'Nova was restarted for this less than 15 minutes ago'; return; }
      lastNovaRestart = Date.now();
      const pid = await endListener(port, '^pythonw?\\.exe$');
      if (!pid) throw new Error('no Nova process found on the status port');
      console.warn(`[sites] the status page stopped answering while Nova ran; ended her (PID ${pid}) so nova.js starts her again`);
    },
  };
}

async function checkOne(t) {
  const w = t.where();
  if (!w) { t.state = 'off'; return; }
  t.shows = w.shows;
  const state = await probe(w.url, w.host);
  if (state !== t.state && t.state !== 'pending') {
    if (state === 'up') console.log(`[sites] ${t.name} is up`);
    else console.warn(`[sites] ${t.name} is ${state === 'down' ? 'not listening' : 'not answering'}`);
  }
  t.state = state;
  if (state === 'up') { t.lastOk = new Date().toISOString(); t.misses = 0; t.downSince = null; t.error = ''; t.skipped = ''; return; }
  t.downSince ||= new Date().toISOString();
  if (state === 'hung') t.misses++;
  const action = decide(state, t.misses, Date.now() - t.startedAt, t.wakeMs);
  if (action !== 'start' && action !== 'restart') return;
  try {
    t.skipped = '';
    await t[action](t, w.port, w);
    if (!t.skipped) { t.startedAt = Date.now(); t.lastStart = new Date().toISOString(); t.starts++; t.error = ''; }
    t.misses = 0;
  } catch (e) {
    if (e.message !== t.error) console.warn(`[sites] ${t.name}: ${e.message}`);
    t.error = e.message;
  }
}

async function tick() {
  try { for (const t of targets) await checkOne(t); } finally { timer = setTimeout(tick, CHECK_MS); timer.unref(); }
}

export function startSites() {
  if (!s.enabled || process.platform !== 'win32' || timer) return;
  const found = [
    taskTarget('Flights', s.flightsUrl, '/api/health', null, () => `flights.${domain()}`, s.flightsTask, '^(flights|node)\\.exe$'),
    taskTarget('Gateway', s.gatewayUrl, '/healthz', () => `auth.${domain()}`, () => `auth.${domain()}`, s.gatewayTask, '^node\\.exe$'),
    taskTarget('Homepage', s.homeUrl, '/', () => domain(), () => domain(), s.homeTask, '^(spherein-site|node)\\.exe$'),
    statusTarget(),
  ].filter(Boolean);
  for (const t of found) targets.push(Object.assign(t, { shows: '', state: 'pending', misses: 0, startedAt: -Infinity, lastOk: null, lastStart: null, starts: 0, downSince: null, error: '', skipped: '' }));
  if (!targets.length) return;
  console.log(`[sites] watching ${targets.map((t) => t.name).join(', ')}`);
  timer = setTimeout(tick, 5000);
  timer.unref();
}

export const sitesStatus = () => ({
  enabled: s.enabled && process.platform === 'win32',
  sites: targets.map((t) => ({ name: t.name, host: t.shows, state: t.state, lastOk: t.lastOk, lastStart: t.lastStart, starts: t.starts, downSince: t.downSince, note: t.error || t.skipped || null })),
});
