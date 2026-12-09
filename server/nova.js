// Nova, the AI companion, is a separate program (Python, in NOVA_DIR) with its own page on loopback. NewsMap only
// keeps it running: started with no window and detached, output in data/logs/nova-<day>.log. She outlives NewsMap:
// a restart of NewsMap (after a code or .env change) leaves her running and the new NewsMap adopts her through
// data/nova.pid, so the Market Wall and her other pages do not lose her each time. scripts/stop-nova.ps1 stops
// her (NewsMap starts her again within 15 seconds); uninstall-task.ps1 stops her for good.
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
const START_LOCK = `${PID_FILE}.starting`; // held by the NewsMap that is starting her, for those few moments
const KEEP_DAYS = Math.max(1, Number(process.env.LOG_DAYS) || 7);
// child: the copy this process started. adopted: a copy an earlier NewsMap started (data/nova.pid) that is still up.
let child = null, adopted = 0, polls = 0, noted = false, lastError = '', startedAt = null, logFile = '', where = null;

// Where Nova listens, from her own config.json (read again each time, so an edit there is picked up).
function address() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(config.nova.dir, 'config.json'), 'utf8'));
    where = { host: String(j.host || '127.0.0.1'), port: Number(j.port) || 8777 };
  } catch { where = where || { host: '127.0.0.1', port: 8777 }; }
  return where;
}
const listening = () => new Promise((resolve) => {
  const s = net.connect(address());
  s.setTimeout(1500);
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('timeout', () => { s.destroy(); resolve(false); });
  s.once('error', () => resolve(false));
});
// True when that process id is a running Python (a stale pid file could otherwise point at an unrelated program).
const isPython = (pid) => new Promise((resolve) => {
  if (process.platform !== 'win32') { try { process.kill(pid, 0); resolve(true); } catch { resolve(false); } return; }
  execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 10_000 }, (e, out) => resolve(!e && /^"pythonw?\.exe"/i.test(String(out).trim())));
});
const readPid = () => { try { const n = Number(fs.readFileSync(PID_FILE, 'utf8').trim()); return Number.isInteger(n) && n > 0 ? n : 0; } catch { return 0; } };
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

async function launch() {
  const again = (ms) => setTimeout(launch, ms).unref();
  if (child) return;
  // Already up (started by hand with run.bat, or by an earlier NewsMap): never a second copy. She takes a few
  // seconds to open her port, so a copy NewsMap started that is still waking up counts as well.
  const pid = readPid();
  // A copy already adopted: a cheap look most of the time (tasklist is a process start, every 15 s), with the full
  // check every tenth time in case its process id has since been given to something else.
  const quick = pid && pid === adopted && ++polls % 10 && alive(pid);
  const ours = quick || (pid && await isPython(pid)) ? pid : 0;
  if (ours || await listening()) {
    if (ours !== adopted || !noted) { adopted = ours; noted = true; console.log(ours ? `[nova] already running (PID ${ours}, started by an earlier NewsMap); keeping it` : '[nova] already running (not started by NewsMap); leaving it alone'); }
    if (!ours && pid) dropPid(pid);
    return again(15_000);
  }
  adopted = 0; noted = false;
  // pythonw: no console at all. With python.exe, "detached" gives her a console of her own, and on Windows 11 that
  // console opens in Windows Terminal, which ignores windowsHide: a window that ends her when it is closed.
  const venv = path.join(process.env.LOCALAPPDATA || '', 'waifu', 'venv', 'Scripts');
  const python = config.nova.python || [path.join(venv, 'pythonw.exe'), path.join(venv, 'python.exe')].find((p) => fs.existsSync(p)) || path.join(venv, 'python.exe');
  const problem = !fs.existsSync(path.join(config.nova.dir, 'app', 'server.py')) ? 'NOVA_DIR has no app/server.py'
    : path.isAbsolute(python) && !fs.existsSync(python) ? `${python} is missing; run Nova's run.bat once to install her` : '';
  if (problem) { if (problem !== lastError) console.warn(`[nova] ${problem}`); lastError = problem; return again(60_000); }
  // Two NewsMaps starting at the same moment (a restart whose old copy is still going, one run by hand beside the
  // task) both got this far: neither saw a nova.pid or her port, and both started her. Only one can take
  // nova.pid.starting, held from here until nova.pid is written; the other looks again shortly and adopts her.
  // A copy that wrote nova.pid between the look above and this lock is found by reading the file once more.
  try { if (!takeLock(START_LOCK, { staleMs: 120_000 })) return again(5_000); } catch { /* no lock to be had (data folder not writable): start her as before */ }
  try { return startHer(pid, python, again); } finally { dropLock(START_LOCK); }
}
function startHer(seen, python, again) {
  const now = readPid();
  if (now && now !== seen && alive(now)) return again(1_000);
  let fd;
  try { fd = openLog(); } catch (e) { lastError = `cannot open the log: ${e.message}`; console.warn(`[nova] ${lastError}`); return again(60_000); }
  // windowsHide gives her a console of her own that is never shown, so she needs no window and is not tied to
  // the one NewsMap may have been started from. detached puts her in a process group of her own, so ending
  // NewsMap's process tree does not end her. Her output goes straight to the file, not through this process,
  // so she keeps running (and logging) when NewsMap is replaced.
  const c = spawn(python, ['-m', 'app.server', ...(config.nova.show ? [] : ['--no-browser'])], { cwd: config.nova.dir, env: childEnv(), windowsHide: true, detached: true, stdio: ['ignore', fd, fd] });
  c.unref();
  fs.closeSync(fd);
  child = c; startedAt = new Date().toISOString(); lastError = '';
  c.once('error', (e) => { lastError = `cannot start ${python}: ${e.code || e.message}`; console.warn(`[nova] ${lastError}`); if (child === c) { child = null; dropPid(c.pid); again(60_000); } });
  c.once('exit', (code) => { if (child === c) { child = null; dropPid(c.pid); lastError = `Nova exited (${code})`; console.warn(`[nova] ${lastError}; see ${logFile}`); again(15_000); } });
  if (c.pid) {
    try { writeFileAtomicSync(PID_FILE, String(c.pid)); } catch { /* she still runs; only the hand-over to a later NewsMap is lost */ }
    console.log(`[nova] started (PID ${c.pid}) on ${where.host}:${where.port}, log ${logFile}`);
  }
}

// NewsMap does not stop her when it exits (see the top of this file): data/nova.pid is left for the next NewsMap.
export function startNova() {
  if (!config.nova.enabled) return;
  launch();
}
export const novaStatus = () => ({ enabled: config.nova.enabled, running: Boolean(child || adopted), managed: Boolean(child), pid: child?.pid || adopted || null, startedAt, log: logFile || null, lastError });
