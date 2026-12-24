// Site watch: the status page (status.<domain>), which is a loopback port of Nova's (her statuspage.py; status_port and
// status_hostname in her config.json). nova.js keeps Nova herself up; when she answers on her own port but the status port
// has not for a few minutes, she is ended and nova.js starts her again. That interrupts her, so:
//   - never within WAKE_MS of first seeing the copy that runs now. Her pages open one after the other, and on 2026-12-24
//     she was ended 20 seconds after a start because her main port was open and the status port not yet;
//   - never while her own /healthz fails: then nova.js decides, one rule for one process;
//   - at most once every 15 minutes.
// STATUS_WATCH=false or SITE_WATCH=false turns it off. Windows only. No Claude tokens.
// Until 2026-12-24 this file also watched Flights, the sign-in gateway and the homepage and started their Windows tasks.
// They run in k3s, which restarts them itself, and the old gateway must never run again (it would replace the signing key
// every site trusts), so nothing here starts a scheduled task any more.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config } from './config.js';
import { checkHealth, novaStatus } from './nova.js';

const CHECK_MS = 20_000, HUNG_CHECKS = 6, WAKE_MS = 120_000, NOVA_GAP_MS = 15 * 60_000;
const s = config.sites;
let timer = null, target = null;

// Nova's config.json (read each time, so an edit there is picked up): the status port and its name.
function novaConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(config.nova.dir, 'config.json'), 'utf8')); } catch { return {}; }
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

// What to do after one check of the status port. `misses`: checks in a row that found it down or hung; `novaSince`: when
// the copy of Nova that runs now was first seen here. 'nova': she does not answer either, which is nova.js's case.
export function statusVerdict({ state, misses, novaHealthy, novaSince, now, wakeMs = WAKE_MS }) {
  if (state === 'up') return 'none';
  if (!novaHealthy) return 'nova';
  if (novaSince == null || now - novaSince < wakeMs || misses < HUNG_CHECKS) return 'wait';
  return 'restart';
}

// Ends the Python process listening on Nova's own port (not the status port: that one may have no listener left).
// Resolves the process id that was ended, or 0.
function endNova(port) {
  const ps = `$p = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess; `
    + '$w = if ($p) { Get-CimInstance Win32_Process -Filter "ProcessId=$p" }; if ($w -and $w.Name -match \'^pythonw?\\.exe$\') { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; Write-Output $p }';
  return new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, timeout: 30_000 },
    (_e, out) => resolve(Number(String(out || '').trim()) || 0)));
}

const deps = { probe, checkHealth, novaPid: () => novaStatus().pid, endNova, now: Date.now };
export const _test = { deps, check: (t) => checkStatus(t), target: () => newTarget() };
const newTarget = () => ({ name: 'Status page', shows: '', state: 'pending', misses: 0, novaPid: null, novaSince: null, lastRestart: -Infinity, lastOk: null, lastStart: null, starts: 0, downSince: null, error: '', skipped: '' });

async function checkStatus(t) {
  const c = novaConfig(), host = String(c.status_hostname || '').trim().toLowerCase();
  if (!host) { t.state = 'off'; return; }
  t.shows = host;
  const now = deps.now(), pid = deps.novaPid();
  // Another copy of her, or the first look: her start-up time counts from here.
  if (t.novaSince == null || pid !== t.novaPid) { t.novaPid = pid; t.novaSince = now; t.misses = 0; }
  const state = await deps.probe(`http://127.0.0.1:${Number(c.status_port) || 8779}/`, host);
  if (state !== t.state && t.state !== 'pending') {
    if (state === 'up') console.log(`[sites] ${t.name} is up`);
    else console.warn(`[sites] ${t.name} is ${state === 'down' ? 'not listening' : 'not answering'}`);
  }
  t.state = state;
  if (state === 'up') { t.lastOk = new Date(now).toISOString(); t.misses = 0; t.downSince = null; t.error = ''; t.skipped = ''; return; }
  t.downSince ||= new Date(now).toISOString();
  t.misses++;
  const novaHealthy = await deps.checkHealth();
  const verdict = statusVerdict({ state, misses: t.misses, novaHealthy, novaSince: t.novaSince, now });
  t.skipped = verdict === 'nova' ? 'Nova does not answer either; nova.js looks after her' : '';
  if (verdict !== 'restart') return;
  if (now - t.lastRestart < NOVA_GAP_MS) { t.skipped = 'Nova was restarted for this less than 15 minutes ago'; return; }
  t.lastRestart = now; t.misses = 0;
  const ended = await deps.endNova(Number(c.port) || 8777);
  t.error = ended ? '' : 'no Nova process found on her port';
  if (!ended) { console.warn(`[sites] ${t.name}: ${t.error}`); return; }
  t.starts++; t.lastStart = new Date(now).toISOString(); t.novaSince = null;
  console.warn(`[sites] the status page stopped answering while Nova ran; ended her (PID ${ended}) so nova.js starts her again`);
}

async function tick() {
  try { await checkStatus(target); } catch (e) { target.error = e.message; } finally { timer = setTimeout(tick, CHECK_MS); timer.unref(); }
}

export function startSites() {
  if (!s.enabled || !s.statusPage || !config.nova.enabled || process.platform !== 'win32' || timer) return;
  target = newTarget();
  console.log(`[sites] watching ${target.name}`);
  timer = setTimeout(tick, 5000);
  timer.unref();
}

export const sitesStatus = () => ({
  enabled: Boolean(target),
  sites: target ? [{ name: target.name, host: target.shows, state: target.state, lastOk: target.lastOk, lastStart: target.lastStart, starts: target.starts, downSince: target.downSince, note: target.error || target.skipped || null }] : [],
});
