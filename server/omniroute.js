// The local OmniRoute gateway on demand. It is only the fallback behind Claude (llm.js), and a separate Node process of
// about 400 MB, so it is not kept running: llm.js asks for it when a fallback is near (today's Claude spend within 10%
// of a cap) or needed (a cap reached, a Claude failure), this starts it with scripts/start-omniroute.ps1 (which keeps
// its 512 MB heap cap) and waits until it listens, and stops it after OMNIROUTE_IDLE_MINUTES (30) without a call.
// One that is already listening (started by hand, or left from before a restart) is adopted, not started twice.
// A gateway elsewhere than on this PC's loopback (OMNIROUTE_BASE_URL) is not ours to manage: it is taken as always up.
import fs from 'node:fs';
import net from 'node:net';
import dotenv from 'dotenv';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config, DATA_DIR } from './config.js';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'start-omniroute.ps1');
const IDLE_MS = Math.max(60_000, (Number(process.env.OMNIROUTE_IDLE_MINUTES) || 30) * 60_000);
const log = (...a) => console.log('[omniroute]', ...a);

function target() {
  // Started and stopped through a PowerShell script: Windows only. Elsewhere it is a service of its own (or another
  // gateway at OMNIROUTE_BASE_URL), taken as always up like any gateway that is not on this PC's loopback.
  if (process.platform !== 'win32') return null;
  try {
    const u = new URL(config.llm.baseURL);
    // The script starts OmniRoute on its own port, 20128; anything else (a test's stand-in, another gateway) is left alone.
    if (!/^(127\.0\.0\.1|localhost)$/.test(u.hostname) || (Number(u.port) || 80) !== 20128) return null;
    return { host: '127.0.0.1', port: 20128 };
  } catch { return null; }
}

const st = { state: 'unknown', lastUsed: 0, startedAt: null, stoppedAt: null, lastError: null, starts: 0, adopted: false };
let starting = null, stopping = null, inFlight = 0;

function listening({ host, port }, ms = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(ms, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

// NewsMap's own .env is loaded into its environment: PORT and BIND_HOST there made OmniRoute miss its port, and its
// API keys are none of OmniRoute's business. The child gets the environment without those names (as run-server.ps1
// gave it before NewsMap started it).
function childEnv() {
  let own = new Set();
  try { own = new Set(Object.keys(dotenv.parse(fs.readFileSync(path.join(path.dirname(SCRIPT), '..', '.env')))).map((k) => k.toUpperCase())); } catch { /* no .env */ }
  const keep = new Set(['OMNIROUTE_MEMORY_MB', 'OMNIROUTE_NODE']);
  const out = {};
  for (const [k, v] of Object.entries(process.env)) if (!own.has(k.toUpperCase()) || keep.has(k.toUpperCase())) out[k] = v;
  return out;
}

// The script's output goes to a file, not a pipe: the daemon it starts inherits the handles, and on a pipe NewsMap
// would wait for it to close (it never does while OmniRoute runs) or the daemon could block once nobody reads it.
const SCRIPT_LOG = path.join(DATA_DIR, 'omniroute-script.log');
function runScript(args = [], timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    let fd;
    try {
      try { if (fs.statSync(SCRIPT_LOG).size > 256 * 1024) fs.truncateSync(SCRIPT_LOG, 0); } catch { /* new file, or held open by a running daemon */ }
      fd = fs.openSync(SCRIPT_LOG, 'a');
      fs.writeSync(fd, `${new Date().toISOString()} start-omniroute.ps1 ${args.join(' ')}\n`);
    } catch (e) { return reject(e); }
    const tail = () => { try { return fs.readFileSync(SCRIPT_LOG, 'utf8').trim().split('\n').filter((l) => /\S/.test(l)).slice(-1)[0]?.trim().slice(0, 200); } catch { return null; } };
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...args],
        { windowsHide: true, env: childEnv(), stdio: ['ignore', fd, fd] });
    } finally { fs.closeSync(fd); }
    const timer = setTimeout(() => { child.kill(); reject(new Error(`start-omniroute.ps1 ${args.join(' ')} timed out`)); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => { clearTimeout(timer); code === 0 ? resolve(tail()) : reject(new Error(tail() || `exit ${code}`)); });
  });
}

// Make sure the gateway listens. Resolves true when it does, false when it could not be started (the caller's gateway
// call then fails on its own and is reported as usual). Never throws.
export async function ensureGateway() {
  const t = target();
  st.lastUsed = Date.now();
  if (!t) return true;
  if (stopping) await stopping;
  if (starting) return starting;
  if (await listening(t)) { if (st.state !== 'running') { st.state = 'running'; st.adopted = true; } return true; }
  starting = (async () => {
    st.state = 'starting';
    log('starting (a fallback from Claude is near or needed)');
    try {
      await runScript([], 90_000);
      for (let i = 0; i < 30 && !(await listening(t)); i++) await new Promise((r) => setTimeout(r, 1000));
      if (!(await listening(t))) throw new Error(`not listening on ${t.port}`);
      st.state = 'running'; st.startedAt = new Date().toISOString(); st.starts++; st.adopted = false; st.lastError = null;
      st.lastUsed = Date.now();
      log(`listening on ${t.host}:${t.port}`);
      return true;
    } catch (e) {
      st.state = 'stopped'; st.lastError = String(e?.message || e).slice(0, 200);
      log('start failed:', st.lastError);
      return false;
    } finally { starting = null; }
  })();
  return starting;
}

// Starts it in the background without waiting (the spend is near a cap: the gateway is warm before it is needed).
// It probes the port at most once a minute, so one stopped from outside (by hand, a crash) is noticed and started again.
let lastWarm = 0;
export function warmGateway() {
  st.lastUsed = Date.now();
  if (!target() || starting || stopping || Date.now() - lastWarm < 60_000) return;
  lastWarm = Date.now();
  ensureGateway();
}

// Wraps one gateway call, so the idle stop never lands in the middle of one.
export async function withGateway(fn) {
  await ensureGateway();
  inFlight++;
  try { return await fn(); } finally { inFlight--; st.lastUsed = Date.now(); }
}

async function idleCheck() {
  const t = target();
  if (!t || starting || stopping || inFlight || Date.now() - st.lastUsed < IDLE_MS) return;
  if (!(await listening(t))) { if (st.state === 'running') st.state = 'stopped'; return; }
  stopping = (async () => {
    log(`stopping (no call for ${Math.round((Date.now() - st.lastUsed) / 60_000)} min)`);
    try { await runScript(['-Stop'], 60_000); st.state = 'stopped'; st.stoppedAt = new Date().toISOString(); st.lastError = null; log('stopped'); }
    catch (e) { st.lastError = String(e?.message || e).slice(0, 200); log('stop failed:', st.lastError); }
    finally { stopping = null; }
  })();
}

// At start: adopt one that is already running (it stops after the idle time unless a fallback needs it).
export function startGatewayManager() {
  const t = target();
  if (!config.llm.gateway || !t) return;
  st.lastUsed = Date.now();
  listening(t).then((up) => { st.state = up ? 'running' : 'stopped'; st.adopted = up; log(up ? `adopted the gateway already on ${t.port}; it stops after ${IDLE_MS / 60_000} idle min` : `on demand on ${t.port} (stops after ${IDLE_MS / 60_000} idle min)`); });
  setInterval(() => { idleCheck().catch(() => {}); }, 60_000).unref();
}

export const gatewayProcessStatus = () => ({ managed: Boolean(target()), ...st, lastUsed: st.lastUsed ? new Date(st.lastUsed).toISOString() : null, idleStopMin: IDLE_MS / 60_000 });
