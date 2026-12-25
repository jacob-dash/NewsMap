// A plain child process kept running by the shared policy (supervisor.js) and checked over HTTP: Nova's monitor. It ends with
// the keeper (Node on Windows ends its children) and starts again with the next one. One that already answers, started by
// hand for example, is used as it is and only replaced once it no longer does.
import { spawn } from 'node:child_process';
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';
import { Supervisor, queueOwnerAlert } from './supervisor.js';

// The ordinary user environment without what NewsMap loaded from its .env (keys, session secret).
function childEnv() {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8' };
  try { for (const k of Object.keys(dotenv.parse(fs.readFileSync(path.join(ROOT, '.env'))))) delete env[k]; } catch { /* no .env */ }
  delete env.NM_QUIET_STDOUT;
  return env;
}

export class Service {
  // command: [program, ...args]; health: its URL. A check that this process itself made late does not count.
  constructor({ name, command, cwd, health, deadlineMs = 5000, everyMs = 20_000, fails = 3, graceMs = 60_000, log = console, deps = {} }) {
    Object.assign(this, { name, command, cwd, health, deadlineMs, everyMs, log });
    this.deps = { now: Date.now, spawn, fetch: (...a) => fetch(...a), later: (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return () => clearTimeout(t); }, ...deps };
    this.sup = new Supervisor({ name, failsToRestart: fails, startupGraceMs: graceMs, alert: (text) => { log.warn(`[keeper] ${name}: crash loop, restarts paused`); (deps.alert || queueOwnerAlert)(text); } });
    this.child = null; this.lastError = ''; this.startedAt = null; this.lastOk = null; this.due = 0; this.found = false; this.cancel = null; this.busy = false;
  }
  // One timer: whoever schedules last decides when the next look is. (Two chains once started two copies.)
  again(ms) { this.cancel?.(); this.due = this.deps.now() + ms; this.cancel = this.deps.later(() => this.look(), ms); }
  start() { return this.look(); }
  async begin() {
    if (await this.healthy()) { if (!this.found) this.log.log(`[keeper] ${this.name} is already running; keeping it`); this.found = true; this.lastError = ''; return this.again(this.everyMs); }
    this.found = false;
    const now = this.deps.now();
    if (!this.sup.mayStart(now)) { this.lastError = 'keeps crashing; restarts are paused for a while'; return this.again(60_000); }
    const c = this.deps.spawn(this.command[0], this.command.slice(1), { cwd: this.cwd, env: childEnv(), windowsHide: true, stdio: 'ignore' });
    this.child = c; this.startedAt = new Date(now).toISOString(); this.sup.started(now);
    const ended = (text, wanted = false) => {
      if (this.child !== c) return;
      this.child = null; this.lastError = text;
      // Code 0 after a good while: it asked for a new start (nova-monitor does, to change its role). Not a crash.
      const ran = this.deps.now() - now;
      const wait = wanted && ran >= 60_000 ? 1000 : this.sup.exited(this.deps.now());
      this.log.warn(`[keeper] ${this.name}: ${text}; starting it again in ${wait / 1000} s`);
      this.again(wait);
    };
    c.once('error', (e) => ended(`cannot start: ${e.code || e.message}`));
    c.once('exit', (code) => ended(`exited (${code})`, code === 0));
    this.log.log(`[keeper] ${this.name} started (PID ${c.pid})`);
    this.again(this.everyMs);
  }
  async healthy() { try { return (await this.deps.fetch(this.health, { signal: AbortSignal.timeout(this.deadlineMs) })).ok; } catch { return false; } }
  async look() {
    if (this.busy) return;
    this.busy = true;
    try { await this.see(); } finally { this.busy = false; }
  }
  async see() {
    if (!this.child) return this.begin();
    const c = this.child, late = this.deps.now() - this.due > 10_000;
    const ok = await this.healthy();
    if (this.child !== c) return; // it ended meanwhile; its exit handler has set the next look
    if (ok) { this.lastOk = new Date(this.deps.now()).toISOString(); this.lastError = ''; }
    if ((ok || !late) && this.sup.checked(ok, this.deps.now())) {
      this.lastError = 'stopped answering its health check';
      this.log.warn(`[keeper] ${this.name}: ${this.lastError}; ending it`);
      c.kill(); // the exit handler starts it again
      return;
    }
    this.again(this.everyMs);
  }
  status() { return { enabled: true, running: Boolean(this.child) || this.found, pid: this.child?.pid || null, startedAt: this.startedAt, lastOk: this.lastOk, lastError: this.lastError }; }
}
