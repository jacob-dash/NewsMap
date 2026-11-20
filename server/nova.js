// Nova, the AI companion, is a separate program (Python, in NOVA_DIR) with its own page on loopback. NewsMap only
// keeps it running: started with no window, output in data/logs/nova-<day>.log, and stopped again when NewsMap
// quits (here on a normal exit; scripts/stop-services.ps1 and the scheduled task's own stop cover a forced one).
// NOVA_AUTOSTART=false, or an empty NOVA_DIR, leaves it alone. No Claude tokens here.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync, execFile } from 'node:child_process';
import dotenv from 'dotenv';
import { config, DATA_DIR, ROOT } from './config.js';
import { logDir } from './log.js';

const PID_FILE = path.join(DATA_DIR, 'nova.pid');
const KEEP_DAYS = Math.max(1, Number(process.env.LOG_DAYS) || 7);
// child: the copy this process started. adopted: a copy an earlier NewsMap started (data/nova.pid) that is still up.
let child = null, adopted = 0, noted = false, lastError = '', startedAt = null, logFile = '', where = null;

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
const dropPid = () => { try { fs.unlinkSync(PID_FILE); } catch { /* already gone */ } };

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
  const ours = pid && await isPython(pid) ? pid : 0;
  if (ours || await listening()) {
    if (ours !== adopted || !noted) { adopted = ours; noted = true; console.log(ours ? `[nova] already running (PID ${ours}, started by an earlier NewsMap); keeping it` : '[nova] already running (not started by NewsMap); leaving it alone'); }
    if (!ours && pid) dropPid();
    return again(15_000);
  }
  adopted = 0; noted = false;
  const python = config.nova.python || path.join(process.env.LOCALAPPDATA || '', 'waifu', 'venv', 'Scripts', 'python.exe');
  const problem = !fs.existsSync(path.join(config.nova.dir, 'app', 'server.py')) ? 'NOVA_DIR has no app/server.py'
    : path.isAbsolute(python) && !fs.existsSync(python) ? `${python} is missing; run Nova's run.bat once to install her` : '';
  if (problem) { if (problem !== lastError) console.warn(`[nova] ${problem}`); lastError = problem; return again(60_000); }
  let fd;
  try { fd = openLog(); } catch (e) { lastError = `cannot open the log: ${e.message}`; console.warn(`[nova] ${lastError}`); return again(60_000); }
  // windowsHide gives her a console of her own that is never shown, so she needs no window and is not tied to
  // the one NewsMap may have been started from. Her output goes straight to the file, not through this process,
  // so she keeps running (and logging) if only the server process is replaced.
  const c = spawn(python, ['-m', 'app.server', ...(config.nova.show ? [] : ['--no-browser'])], { cwd: config.nova.dir, env: childEnv(), windowsHide: true, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  child = c; startedAt = new Date().toISOString(); lastError = '';
  c.once('error', (e) => { lastError = `cannot start ${python}: ${e.code || e.message}`; console.warn(`[nova] ${lastError}`); if (child === c) { child = null; dropPid(); again(60_000); } });
  c.once('exit', (code) => { if (child === c) { child = null; dropPid(); lastError = `Nova exited (${code})`; console.warn(`[nova] ${lastError}; see ${logFile}`); again(15_000); } });
  if (c.pid) {
    try { fs.writeFileSync(PID_FILE, String(c.pid)); } catch { /* she still runs; only the hand-over to a later NewsMap is lost */ }
    console.log(`[nova] started (PID ${c.pid}) on ${where.host}:${where.port}, log ${logFile}`);
  }
}

// Ends the copy NewsMap started, with everything it started in turn. A copy started by hand is not touched.
function stop() {
  const pid = child?.pid || adopted;
  child = null; adopted = 0;
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10_000 });
  else { try { process.kill(pid); } catch { /* already gone */ } }
  dropPid();
}

export function startNova() {
  if (!config.nova.enabled) return;
  process.once('exit', stop);
  // Closing the console NewsMap runs in arrives as SIGHUP; turn it into an ordinary exit so the line above runs.
  process.once('SIGHUP', () => process.exit(129));
  launch();
}
export const novaStatus = () => ({ enabled: config.nova.enabled, running: Boolean(child || adopted), managed: Boolean(child), pid: child?.pid || adopted || null, startedAt, log: logFile || null, lastError });
