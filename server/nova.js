// Nova, the AI companion, is a separate program (Python, in NOVA_DIR) with its own page on loopback. NewsMap only
// keeps it running: started with no window and detached, output in data/logs/nova-<day>.log. She outlives NewsMap:
// a restart of NewsMap (after a code or .env change) leaves her running and the new NewsMap adopts her through
// data/nova.pid, so the Market Wall and her other pages do not lose her each time. scripts/stop-nova.ps1 stops
// her (NewsMap starts her again within 15 seconds); uninstall-task.ps1 stops her for good.
// Health is her HTTP /healthz with a deadline, not a TCP connect: a copy NewsMap started, now or before a restart of
// NewsMap, that stops answering for about three minutes (eight checks, never in her first two minutes, and not counting
// checks this process itself made late) is ended and started again. Restarts after a crash back
// off (15 s, 30 s, 1, 2, 5 min; back to 15 s once she has stayed up 10 min), and more than five starts in 30 minutes
// pause them for 30 minutes with one alert to the owner's Discord DM, written to her bridge's outbox (she cannot send
// it herself while she is down).
// NOVA_AUTOSTART=false, or an empty NOVA_DIR, leaves it alone. No Claude tokens here.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import dotenv from 'dotenv';
import { config, DATA_DIR, ROOT } from './config.js';
import { logDir } from './log.js';
import { writeFileAtomicSync } from './util.js';
import { takeLock, dropLock, alive } from './pidlock.js';

const PID_FILE = path.join(DATA_DIR, 'nova.pid');
// The same process id once more, kept when nova.pid is deleted: it finds her again when that file was lost while she runs.
const LAST_FILE = path.join(DATA_DIR, 'nova.last');
const START_LOCK = `${PID_FILE}.starting`; // held by the NewsMap that is starting her, for those few moments
const KEEP_DAYS = Math.max(1, Number(process.env.LOG_DAYS) || 7);
// child: the copy this process started. adopted: a copy an earlier NewsMap started (data/nova.pid) that is still up.
// nextStart: not before this time (the back-off after an exit). lookDue: when the next look at her should run.
let child = null, adopted = 0, polls = 0, noted = false, busy = false, timer = null, nextStart = 0, lookDue = 0, lastError = '', startedAt = null, logFile = '', where = null;

// Where Nova listens, from her own config.json (read again each time, so an edit there is picked up).
function address() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(config.nova.dir, 'config.json'), 'utf8'));
    where = { host: String(j.host || '127.0.0.1'), port: Number(j.port) || 8777 };
  } catch { where = where || { host: '127.0.0.1', port: 8777 }; }
  return where;
}
// True when her /healthz answers ok within ms.
export async function checkHealth(at = address(), ms = 10_000) {
  const host = ['0.0.0.0', '::', ''].includes(at.host) ? '127.0.0.1' : at.host;
  try {
    const res = await fetch(`http://${host.includes(':') ? `[${host}]` : host}:${at.port}/healthz`, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
    if (!res.ok) return false;
    const body = await res.json().catch(() => null);
    return Boolean(body) && body.ok !== false;
  } catch { return false; }
}

// One message for the owner's Discord DM, in the outbox Nova's bridge posts from (data/discord/outbox in her folder,
// the same file shape as her app/discord_outbox.py). Plain text: no ports, paths or log lines.
let outboxSeq = 0;
export function queueOwnerAlert(text, novaDir = config.nova.dir) {
  try {
    const box = path.join(novaDir, 'data', 'discord', 'outbox');
    fs.mkdirSync(box, { recursive: true });
    const n = `${Date.now()}${String(outboxSeq++ % 1000).padStart(3, '0')}`;
    const tmp = path.join(box, `msg-${n}.tmp`), file = path.join(box, `msg-${n}.json`);
    fs.writeFileSync(tmp, JSON.stringify({ text: String(text).slice(0, 3800), kind: 'alert', at: Date.now() / 1000 }));
    fs.renameSync(tmp, file);
    return file;
  } catch (e) { console.warn(`[nova] could not queue the alert: ${e.code || e.message}`); return null; }
}

// The restart policy, apart from the processes so it can be tested.
const BACKOFF = [15_000, 30_000, 60_000, 120_000, 300_000];
export class Supervisor {
  constructor({ maxStarts = 5, windowMs = 30 * 60_000, pauseMs = 30 * 60_000, stableMs = 10 * 60_000, failsToRestart = 8, startupGraceMs = 120_000, alert = () => {} } = {}) {
    Object.assign(this, { maxStarts, windowMs, pauseMs, stableMs, failsToRestart, startupGraceMs, alert });
    this.starts = []; this.streak = 0; this.fails = 0; this.startedAt = null; this.pausedUntil = 0; this.alerted = false;
  }
  // False while restarts are paused after a crash loop (the first refusal sends the one alert).
  mayStart(now = Date.now()) {
    if (now < this.pausedUntil) return false;
    this.starts = this.starts.filter((t) => now - t < this.windowMs);
    if (this.starts.length >= this.maxStarts) {
      this.pausedUntil = now + this.pauseMs;
      if (!this.alerted) {
        this.alerted = true;
        this.alert(`**Nova keeps crashing.** She was started ${this.starts.length} times in ${Math.round(this.windowMs / 60_000)} minutes; NewsMap stops restarting her for ${Math.round(this.pauseMs / 60_000)} minutes. Her own alerts and pages are down meanwhile.`);
      }
      return false;
    }
    this.alerted = false;
    return true;
  }
  started(now = Date.now()) { this.starts.push(now); this.startedAt = now; this.fails = 0; }
  // She exited: how long to wait before starting her again.
  exited(now = Date.now()) {
    if (this.startedAt != null && now - this.startedAt >= this.stableMs) this.streak = 0;
    const wait = BACKOFF[Math.min(this.streak, BACKOFF.length - 1)];
    this.streak++; this.startedAt = null;
    return wait;
  }
  // One health check. True when she has failed enough checks in a row (outside her start-up) to be restarted.
  checked(ok, now = Date.now()) {
    if (ok) { this.fails = 0; return false; }
    if (this.startedAt != null && now - this.startedAt < this.startupGraceMs) return false;
    if (++this.fails < this.failsToRestart) return false;
    this.fails = 0;
    return true;
  }
}
const sup = new Supervisor({ alert: (text) => { console.warn('[nova] crash loop: restarts paused'); queueOwnerAlert(text); } });

const listening = () => new Promise((resolve) => {
  const s = net.connect(address());
  s.setTimeout(1500);
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('timeout', () => { s.destroy(); resolve(false); });
  s.once('error', () => resolve(false));
});
// True when that process id is a running Python (a stale pid file could otherwise point at an unrelated program), false
// when it is not, null when the process list could not be read (tasklist can miss its deadline on a busy PC).
export const isPython = (pid, { platform = process.platform, run = execFile } = {}) => new Promise((resolve) => {
  if (platform !== 'win32') { try { process.kill(pid, 0); resolve(true); } catch { resolve(false); } return; }
  run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 30_000 }, (e, out) => resolve(e ? null : tasklistSays(pid, out)));
});
// Only an answer about this process id counts: its row, or tasklist's own "no tasks". Anything else (nothing at all, an
// error line, another row) says nothing, and is not "some other program": read that way, it deleted her nova.pid twice on
// 2026-12-23 and 24, and nobody looked after her from then on.
function tasklistSays(pid, out) {
  const text = String(out || '').trim();
  const row = /^"([^"]+)","(\d+)"/m.exec(text);
  if (row) return Number(row[2]) === pid ? /^pythonw?\.exe$/i.test(row[1]) : null;
  return /^INFO: No tasks/i.test(text) ? false : null;
}
// What nova.pid says: 'none', 'hers', 'stale' (safe to delete), or 'unknown' (leave everything as it is and look again).
export async function pidVerdict(pid, { isAlive = alive, check = isPython } = {}) {
  if (!pid) return 'none';
  if (!isAlive(pid)) return 'stale';
  const python = await check(pid);
  return python === null ? 'unknown' : python ? 'hers' : 'stale';
}
const readNum = (file) => { try { const n = Number(fs.readFileSync(file, 'utf8').trim()); return Number.isInteger(n) && n > 0 ? n : 0; } catch { return 0; } };
const readPid = () => readNum(PID_FILE);
const writePid = (pid) => { for (const f of [PID_FILE, LAST_FILE]) { try { writeFileAtomicSync(f, String(pid)); } catch { /* she still runs; only the hand-over to a later NewsMap is lost */ } } };
// Only while the file still names that copy: a second NewsMap's copy of her that gave up at once (her port was taken)
// used to remove the file of the copy that is running, and stop-nova.ps1 then found nothing to stop.
const dropPid = (pid) => { if (pid && readPid() === pid) { try { fs.unlinkSync(PID_FILE); } catch { /* already gone */ } } };

function openLog() {
  fs.mkdirSync(logDir, { recursive: true });
  const today = new Date().toISOString().slice(0, 10), cut = new Date(Date.now() - KEEP_DAYS * 86400_000).toISOString().slice(0, 10);
  for (const f of fs.readdirSync(logDir)) if (/^nova-\d{4}-\d{2}-\d{2}\.log$/.test(f) && f.slice(5, 15) < cut) { try { fs.unlinkSync(path.join(logDir, f)); } catch { /* in use */ } }
  logFile = path.join(logDir, `nova-${today}.log`);
  const fd = fs.openSync(logFile, 'a');
  fs.writeSync(fd, `\n---- ${new Date().toISOString()} started by NewsMap ----\n`);
  return fd;
}

// Nova gets the ordinary user environment, minus everything NewsMap loaded from its own .env (keys, session secret).
function childEnv() {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' };
  try { for (const k of Object.keys(dotenv.parse(fs.readFileSync(path.join(ROOT, '.env'))))) delete env[k]; } catch { /* no .env */ }
  delete env.NM_QUIET_STDOUT;
  return env;
}

// One timer: whoever schedules last decides when the next look is.
const again = (ms) => { clearTimeout(timer); timer = setTimeout(launch, ms); timer.unref(); lookDue = deps.now() + ms; };
// What a look calls, in one place so a test can stand in for the processes and the clock.
const deps = { now: Date.now, pidVerdict: (pid) => pidVerdict(pid), listening: () => listening(), checkHealth: () => checkHealth(), end: (pid) => endTree(pid), spawn };
export const _test = { deps, look: () => launch(), files: { PID_FILE, LAST_FILE }, reset() { clearTimeout(timer); child = null; adopted = 0; polls = 0; noted = false; busy = false; nextStart = 0; lookDue = 0; Object.assign(sup, { starts: [], streak: 0, fails: 0, startedAt: null, pausedUntil: 0, alerted: false }); } };

// Her Python is a launcher with the real one under it: both have to go, or the port stays taken.
const endTree = (pid) => new Promise((resolve) => {
  if (process.platform !== 'win32') { try { process.kill(pid); } catch { /* already gone */ } return resolve(); }
  execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 20_000 }, () => { try { process.kill(pid); } catch { /* already gone */ } resolve(); });
});

async function launch() {
  if (busy) return;
  busy = true;
  try { await look(); } catch (e) { lastError = e.message; console.warn(`[nova] ${e.message}`); again(15_000); } finally { busy = false; }
}

// Asked right before a process is ended: Windows gives process ids out again, and the looks in between trust the id.
const surelyHer = async (pid) => child?.pid === pid || await deps.pidVerdict(pid) === 'hers';

// The health check of a copy NewsMap started (this one or an earlier one). A check that fails while this process itself
// runs late says more about the PC than about her: it is not counted.
async function checkHer(pid) {
  const late = lookDue && deps.now() - lookDue > 10_000;
  const ok = await deps.checkHealth();
  if (!ok && late) return again(15_000);
  if (!sup.checked(ok, deps.now())) return again(15_000);
  if (!await surelyHer(pid)) { sup.fails = sup.failsToRestart - 1; return again(15_000); } // the next failed check asks again
  lastError = 'Nova stopped answering her health check; restarting her';
  console.warn(`[nova] ${lastError}`);
  await deps.end(pid);
  if (child?.pid === pid) return again(15_000); // her exit handler runs first and sets the back-off
  adopted = 0;
  return again(5_000);
}

async function look() {
  if (child) { if (readPid() !== child.pid) writePid(child.pid); return checkHer(child.pid); }
  // Already up (started by hand with run.bat, or by an earlier NewsMap): never a second copy. She takes a few
  // seconds to open her port, so a copy NewsMap started that is still waking up counts as well.
  let pid = readPid();
  // nova.pid is gone but the copy it named still runs: put it back. A lost file used to end all checks on her.
  if (!pid) {
    const last = adopted || readNum(LAST_FILE);
    const verdict = last ? await deps.pidVerdict(last) : 'none';
    if (verdict === 'unknown') return again(15_000);
    if (verdict === 'stale') { adopted = 0; try { fs.unlinkSync(LAST_FILE); } catch { /* not there */ } }
    if (verdict === 'hers' && await deps.listening()) { writePid(last); pid = last; console.warn(`[nova] nova.pid was missing; PID ${last} is still her, so it is back`); }
  }
  // A copy already adopted: a cheap look most of the time (tasklist is a process start, every 15 s), with the full
  // check every tenth time in case its process id has since been given to something else.
  const quick = pid && pid === adopted && ++polls % 10 && alive(pid);
  const verdict = quick ? 'hers' : await deps.pidVerdict(pid);
  // The list could not be read: a copy already known is still checked, anything else waits for the next look.
  if (verdict === 'unknown') return pid === adopted ? checkHer(pid) : again(15_000);
  const ours = verdict === 'hers' ? pid : 0;
  if (ours || await deps.listening()) {
    if (ours !== adopted || !noted) { adopted = ours; noted = true; console.log(ours ? `[nova] already running (PID ${ours}, started by an earlier NewsMap); keeping it` : '[nova] already running (not started by NewsMap); leaving it alone'); }
    if (!ours && pid) dropPid(pid);
    if (ours && readNum(LAST_FILE) !== ours) writePid(ours);
    // Only a copy NewsMap started or adopted is ever ended; one started by hand is left alone.
    return ours ? checkHer(ours) : again(15_000);
  }
  if (deps.now() < nextStart) return again(Math.min(15_000, nextStart - deps.now()));
  adopted = 0; noted = false;
  // pythonw: no console at all. With python.exe, "detached" gives her a console of her own, and on Windows 11 that
  // console opens in Windows Terminal, which ignores windowsHide: a window that ends her when it is closed.
  const venv = path.join(process.env.LOCALAPPDATA || '', 'waifu', 'venv', 'Scripts');
  const python = config.nova.python || [path.join(venv, 'pythonw.exe'), path.join(venv, 'python.exe')].find((p) => fs.existsSync(p)) || path.join(venv, 'python.exe');
  const problem = !fs.existsSync(path.join(config.nova.dir, 'app', 'server.py')) ? 'NOVA_DIR has no app/server.py'
    : path.isAbsolute(python) && !fs.existsSync(python) ? `${python} is missing; run Nova's run.bat once to install her` : '';
  if (problem) { if (problem !== lastError) console.warn(`[nova] ${problem}`); lastError = problem; return again(60_000); }
  if (!sup.mayStart(deps.now())) { lastError = 'Nova keeps crashing; restarts are paused for a while'; return again(60_000); }
  // Two NewsMaps starting at the same moment (a restart whose old copy is still going, one run by hand beside the
  // task) both got this far: neither saw a nova.pid or her port, and both started her. Only one can take
  // nova.pid.starting, held from here until nova.pid is written; the other looks again shortly and adopts her.
  // A copy that wrote nova.pid between the look above and this lock is found by reading the file once more.
  try { if (!takeLock(START_LOCK, { staleMs: 120_000 })) return again(5_000); } catch { /* no lock to be had (data folder not writable): start her as before */ }
  try { return startHer(pid, python); } finally { dropLock(START_LOCK); }
}
function startHer(seen, python) {
  const now = readPid();
  if (now && now !== seen && alive(now)) return again(1_000);
  let fd;
  try { fd = openLog(); } catch (e) { lastError = `cannot open the log: ${e.message}`; console.warn(`[nova] ${lastError}`); return again(60_000); }
  // windowsHide gives her a console of her own that is never shown, so she needs no window and is not tied to
  // the one NewsMap may have been started from. detached puts her in a process group of her own, so ending
  // NewsMap's process tree does not end her. Her output goes straight to the file, not through this process,
  // so she keeps running (and logging) when NewsMap is replaced.
  const c = deps.spawn(python, ['-m', 'app.server', ...(config.nova.show ? [] : ['--no-browser'])], { cwd: config.nova.dir, env: childEnv(), windowsHide: true, detached: true, stdio: ['ignore', fd, fd] });
  c.unref();
  fs.closeSync(fd);
  child = c; startedAt = new Date().toISOString(); lastError = ''; sup.started(deps.now());
  c.once('error', (e) => { lastError = `cannot start ${python}: ${e.code || e.message}`; console.warn(`[nova] ${lastError}`); if (child === c) { child = null; dropPid(c.pid); again(60_000); } });
  c.once('exit', (code) => { if (child === c) { child = null; dropPid(c.pid); lastError = `Nova exited (${code})`; const wait = sup.exited(deps.now()); nextStart = deps.now() + wait; console.warn(`[nova] ${lastError}; see ${logFile}; starting her again in ${wait / 1000} s`); again(wait); } });
  if (c.pid) {
    writePid(c.pid);
    again(15_000); // she is looked at from now on (until 2026-12-24 only copies adopted from an earlier NewsMap were)
    console.log(`[nova] started (PID ${c.pid}) on ${address().host}:${address().port}, log ${logFile}`);
  }
}

// NewsMap does not stop her when it exits (see the top of this file): data/nova.pid is left for the next NewsMap.
export function startNova() {
  if (!config.nova.enabled) return;
  launch();
}
export const novaStatus = () => ({ enabled: config.nova.enabled, running: Boolean(child || adopted), managed: Boolean(child), pid: child?.pid || adopted || null, startedAt, log: logFile || null, lastError, restartsPausedUntil: sup.pausedUntil > Date.now() ? new Date(sup.pausedUntil).toISOString() : null });
