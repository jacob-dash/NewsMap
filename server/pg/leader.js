// The single writer's lock (state.js uses it): only one pipeline may write, and it holds a session advisory lock on a
// connection of its own for as long as it runs.
//
// The incident this is shaped by (2026-12-15): on Windows the lock connection runs through hostlink's HAProxy. A
// network blip closed our side, but HAProxy kept its side to PostgreSQL open (timeout tunnel 1h), so the old backend
// session stayed alive and kept the lock. The copy that took the lock again (or the restarted one) then found it held,
// by its own ghost, and waited about 20 minutes with the whole HTTP server down. So:
//   - every lock connection carries a name that says whose it is (newsmap-lock:<host>:<pid>:<boot>), and a holder that
//     is provably ours and dead (an earlier connection of this process, or a process on this host that is gone) or
//     that has been silent far longer than any live holder ever is, is ended with pg_terminate_backend;
//   - the connection is pinged every minute with a timeout, and a ping that does not answer closes it at once;
//   - a database that cannot be reached and a lock that someone else holds are told apart in the log and in /healthz;
//   - losing the lock is not an exit: writes stop (state.js write()) until it is held again. Only a holder that is
//     alive and not ours (a second pipeline really running) ends this one.
import crypto from 'node:crypto';
import os from 'node:os';

export const PIPELINE_LOCK = 0x4e45575302;
// pg_try_advisory_lock(bigint) shows in pg_locks as classid = high 32 bits, objid = low 32 bits, objsubid = 1.
const LOCK_HI = Math.floor(PIPELINE_LOCK / 2 ** 32), LOCK_LO = PIPELINE_LOCK % 2 ** 32;

export const PING_MS = 60_000; // under hostlink's 1 h idle timeout with a wide margin, and fast to notice a dead link
export const PING_TIMEOUT_MS = 10_000;
// A live holder of this code pings every minute (the code before 2026-12-21: every 5 minutes), so a holder whose
// session has been idle longer than this is nobody's.
export const STALE_IDLE_MS = 11 * 60_000;

const BOOT_ID = crypto.randomBytes(4).toString('hex');
// application_name is cut at 63 bytes; keep the host short enough that pid and boot always fit.
const HOST = os.hostname().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 30) || 'host';
export const self = { host: HOST, pid: process.pid, bootId: BOOT_ID };
export const lockAppName = (me = self) => `newsmap-lock:${me.host}:${me.pid}:${me.bootId}`;
export function parseLockAppName(name) {
  const m = /^newsmap-lock:([^:]*):(\d+):([0-9a-f]+)$/.exec(String(name || ''));
  return m ? { host: m[1], pid: Number(m[2]), bootId: m[3] } : null;
}

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Why the current holder can be ended, or null when it must be left alone (then this copy waits, or steps down).
// holder: { pid, app, state, idleMs } from lockHolder().
export function staleReason(holder, { me = self, alive = pidAlive, staleIdleMs = STALE_IDLE_MS } = {}) {
  if (!holder) return null;
  const who = parseLockAppName(holder.app);
  if (who && who.host === me.host) {
    if (who.pid === me.pid && who.bootId === me.bootId) return 'an earlier lock connection of this process';
    if (who.pid !== me.pid && !alive(who.pid)) return `left by an earlier run (pid ${who.pid} is gone)`;
  }
  // A ghost behind a proxy sits idle: nothing on its client side sends anything any more.
  if (holder.state === 'idle' && Number(holder.idleMs) > staleIdleMs) return `silent for ${Math.round(holder.idleMs / 60_000)} min`;
  return null;
}

const HOLDER_SQL = `SELECT a.pid, a.application_name AS app, a.state, a.backend_start,
    (extract(epoch FROM now() - coalesce(a.state_change, a.backend_start)) * 1000)::bigint AS idle_ms
  FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
  WHERE l.locktype = 'advisory' AND l.granted AND l.classid = $1 AND l.objid = $2 AND l.objsubid = 1
  LIMIT 1`;
export async function lockHolder(c) {
  const r = (await c.query(HOLDER_SQL, [LOCK_HI, LOCK_LO])).rows[0];
  return r ? { pid: r.pid, app: r.app, state: r.state, since: r.backend_start ? new Date(r.backend_start).toISOString() : null, idleMs: Number(r.idle_ms) } : null;
}
export const describeHolder = (h) => (h ? `pid ${h.pid} (${h.app || 'no name'}, ${h.state || '?'}, connected since ${h.since || '?'})` : 'nobody (released meanwhile)');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref?.());
// Exponential backoff with +-20% jitter, capped.
export const backoff = (attempt, { base = 2_000, cap = 30_000, rand = Math.random } = {}) => Math.round(Math.min(cap, base * 2 ** attempt) * (0.8 + 0.4 * rand()));

const tryLockSql = 'SELECT pg_try_advisory_lock($1) AS ok';

// One attempt: a new connection named as ours, the lock if free, else a look at who holds it and, if that holder is a
// ghost, pg_terminate_backend and a few quick retries while its session ends.
// Resolves { client } when held, { holder, live } when not. Throws when the database cannot
// be reached (the error's code says why).
export async function tryLock({ connect, log = console.log, me = self, alive = pidAlive, staleIdleMs = STALE_IDLE_MS, settleMs = 300, settleTries = 20 } = {}) {
  const c = await connect(lockAppName(me));
  try {
    if ((await c.query(tryLockSql, [PIPELINE_LOCK])).rows[0].ok) return { client: c };
    const holder = await lockHolder(c);
    const reason = staleReason(holder, { me, alive, staleIdleMs });
    if (holder && reason) {
      log(`[pg] the writer lock is held by a stale session, ${describeHolder(holder)}: ${reason}; ending it`);
      await c.query('SELECT pg_terminate_backend($1)', [holder.pid]);
      for (let i = 0; i < settleTries; i++) {
        if ((await c.query(tryLockSql, [PIPELINE_LOCK])).rows[0].ok) return { client: c, took: holder };
        await sleep(settleMs);
      }
    } else if (!holder && (await c.query(tryLockSql, [PIPELINE_LOCK])).rows[0].ok) {
      return { client: c }; // released between the two looks
    }
    await c.end().catch(() => {});
    // live: someone this copy must leave alone (a stale holder that has not ended yet is not; the next try sees again).
    return { holder, live: Boolean(holder) && !reason };
  } catch (e) {
    destroy(c);
    throw e;
  }
}

// Closes a connection without waiting on a peer that may never answer.
export function destroy(c) {
  try { c.connection?.stream?.destroy(); } catch { /* already gone */ }
  c.end?.().catch?.(() => {});
}

// Keeps a held lock's connection honest: SELECT 1 every PING_MS; one that fails or does not answer within
// PING_TIMEOUT_MS closes the connection, which is what onLost() watches for.
export function watchLock(c, { onLost, pingMs = PING_MS, timeoutMs = PING_TIMEOUT_MS, log = console.warn } = {}) {
  let done = false;
  const lost = (why) => { if (done) return; done = true; clearInterval(timer); onLost(why); };
  const timer = setInterval(() => {
    let t;
    Promise.race([c.query('SELECT 1'), new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('ping timed out'), { code: 'PING_TIMEOUT' })), timeoutMs); t.unref?.(); })])
      .then(() => clearTimeout(t), (e) => {
        clearTimeout(t);
        if (done) return;
        log(`[pg] the writer lock connection did not answer a ping (${e.code || e.message}); closing it`);
        lost(e.code || e.message);
        destroy(c);
      });
  }, pingMs);
  timer.unref?.();
  c.on('end', () => lost('connection closed'));
  c.on('error', (e) => lost(e.code || e.message));
  return () => { done = true; clearInterval(timer); };
}

// The lock's state, for /healthz and /api/status (state.js dbState.lock is this object).
export const lockState = { state: 'none', since: null, lastError: null, holder: null, ended: 0 };
export function setLockState(state, extra = {}) {
  if (lockState.state !== state) { lockState.state = state; lockState.since = new Date().toISOString(); }
  Object.assign(lockState, extra);
}

// Takes the lock, waiting as long as it takes. Unreachable database: backoff 2 s doubling to 30 s with jitter, logged
// at most once a minute as unreachable. Held by a live holder: every 10 s (+-20%), logged as held by that holder.
export async function acquire({ connect, log = console.log, state = 'waiting', pause = sleep, ...opts } = {}) {
  setLockState(state);
  let lastLog = 0, attempt = 0;
  const t0 = Date.now();
  for (;;) {
    let wait;
    try {
      const r = await tryLock({ connect, log, ...opts });
      if (r.client) {
        if (r.took) lockState.ended++;
        setLockState('held', { lastError: null, holder: null });
        if (Date.now() - t0 > 1_000 || state !== 'waiting') log(`[pg] writer lock held after ${Math.round((Date.now() - t0) / 1000)} s`);
        return r.client;
      }
      setLockState(state, { holder: r.holder, lastError: null });
      if (r.live && opts.onLiveHolder?.(r.holder)) return null;
      if (Date.now() - lastLog > 60_000) { log(`[pg] the writer lock is held by ${describeHolder(r.holder)}; waiting`); lastLog = Date.now(); }
      attempt = 0;
      wait = r.live ? backoff(0, { base: 10_000, cap: 10_000 }) : backoff(0, { base: 1_000, cap: 1_000 });
    } catch (e) {
      const code = e.code || e.message;
      setLockState(state, { lastError: code, holder: null });
      if (Date.now() - lastLog > 60_000) { log(`[pg] PostgreSQL unreachable for the writer lock (${code}); retrying`); lastLog = Date.now(); }
      wait = backoff(attempt++);
    }
    await pause(wait);
  }
}
