// The single writer's lock (server/pg/leader.js, state.js startWriterLock), against a stand-in PostgreSQL.
// The 2026-12-15 incident: a network blip closed NewsMap's side of the lock connection, but hostlink's HAProxy kept the
// backend alive, still holding the advisory lock. The re-take found it held, the process exited, and the restarted copy
// waited about 20 minutes on that ghost with its HTTP server down. (Reproduced for real against a throwaway
// PostgreSQL behind a proxy that never closes its upstream side; these tests keep the behaviour pinned.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { staleReason, tryLock, acquire, watchLock, lockAppName, parseLockAppName, lockState, backoff, STALE_IDLE_MS } from '../server/pg/leader.js';

// A tiny PostgreSQL: sessions, one advisory lock, pg_locks + pg_stat_activity, pg_terminate_backend.
function fakePg() {
  const pg = { holder: null, sessions: new Map(), nextPid: 100, reachable: true, hangPings: false, terminated: [] };
  pg.connect = async (app) => {
    if (!pg.reachable) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const s = { pid: pg.nextPid++, app, state: 'idle', idleMs: 0, open: true };
    pg.sessions.set(s.pid, s);
    const c = new EventEmitter();
    s.client = c;
    c.session = s;
    c.closed = false;
    const close = () => { if (!c.closed) { c.closed = true; c.emit('end'); } };
    c.connection = { stream: { destroy: close } };
    c.end = async () => { close(); pg.kill(s.pid); };
    c.query = async (sql, params = []) => {
      if (c.closed || !s.open) throw Object.assign(new Error('Connection terminated'), { code: '57P01' });
      if (/pg_try_advisory_lock/.test(sql)) { if (!pg.holder || pg.holder === s) { pg.holder = s; return { rows: [{ ok: true }] }; } return { rows: [{ ok: false }] }; }
      if (/pg_locks/.test(sql)) { const h = pg.holder; return { rows: h ? [{ pid: h.pid, app: h.app, state: h.state, backend_start: '2026-12-15T10:00:00Z', idle_ms: h.idleMs }] : [] }; }
      if (/pg_terminate_backend/.test(sql)) { pg.terminated.push(params[0]); pg.kill(params[0]); return { rows: [{ pg_terminate_backend: true }] }; }
      if (/SELECT 1/.test(sql)) return pg.hangPings ? new Promise(() => {}) : { rows: [{ '?column?': 1 }] };
      throw new Error(`fake pg: unexpected ${sql}`);
    };
    return c;
  };
  pg.kill = (pid) => { const s = pg.sessions.get(pid); if (!s) return; s.open = false; pg.sessions.delete(pid); if (pg.holder === s) pg.holder = null; if (!s.client.closed) { s.client.closed = true; s.client.emit('end'); } };
  // The incident: our side of the connection goes away, the backend (and its lock) stays.
  pg.blip = (c) => { c.closed = true; c.emit('end'); };
  return pg;
}
const me = { host: 'pc', pid: 4242, bootId: 'aaaa1111' };
const quiet = () => {};
const noPause = () => new Promise((r) => setImmediate(r));

test('lock connection names carry host, pid and boot, and parse back', () => {
  assert.equal(lockAppName(me), 'newsmap-lock:pc:4242:aaaa1111');
  assert.deepEqual(parseLockAppName('newsmap-lock:pc:4242:aaaa1111'), me);
  assert.equal(parseLockAppName('newsmap-session'), null);
  assert.ok(lockAppName().length <= 63, 'fits application_name');
});

test('staleReason: only provably dead holders of ours, or long-silent ones, are ended', () => {
  const alive = (pid) => pid === 7;
  const h = (app, extra = {}) => ({ pid: 1, app, state: 'idle', idleMs: 5_000, ...extra });
  assert.match(staleReason(h('newsmap-lock:pc:4242:aaaa1111'), { me, alive }), /this process/);
  assert.match(staleReason(h('newsmap-lock:pc:9:bbbb'), { me, alive }), /pid 9 is gone/);
  assert.equal(staleReason(h('newsmap-lock:pc:7:bbbb'), { me, alive }), null, 'a live other pipeline on this PC');
  assert.equal(staleReason(h('newsmap-lock:otherpc:9:bbbb'), { me, alive }), null, 'cannot see pids on another host');
  assert.equal(staleReason(h('newsmap-session'), { me, alive }), null, 'unnamed (older code), recently active');
  assert.match(staleReason(h('newsmap-session', { idleMs: STALE_IDLE_MS + 1 }), { me, alive }), /silent/);
  assert.equal(staleReason(h('newsmap-session', { idleMs: STALE_IDLE_MS + 1, state: 'active' }), { me, alive }), null, 'a running query is not silence');
  assert.equal(staleReason(null, { me, alive }), null);
});

test('the 12-15 incident: after a blip the lock is taken back from our own ghost, without exiting', async () => {
  const state = await import('../server/pg/state.js');
  const pg = fakePg();
  const exits = [];
  const logs = [];
  await state.startWriterLock({ connect: pg.connect, log: (m) => logs.push(m), exit: (c) => exits.push(c), pause: noPause, me, alive: () => false, settleMs: 0 });
  assert.equal(state.isWriter(), true);
  const first = pg.holder;
  pg.blip(first.client);
  assert.equal(state.isWriter(), false, 'writes stop the moment the lock connection is gone');
  await assert.rejects(state.write([{ t: 'kv', key: 'k', value: 1 }]), (e) => e.code === 'NOT_WRITER');
  assert.equal(state.dbState.lock.state, 'reacquiring');
  for (let i = 0; i < 50 && !state.isWriter(); i++) await noPause();
  assert.deepEqual(exits, [], 'no exit');
  assert.equal(state.isWriter(), true);
  assert.deepEqual(pg.terminated, [first.pid], 'the ghost was ended');
  assert.notEqual(pg.holder, first);
  assert.equal(state.dbState.lock.state, 'held');
  assert.equal(state.dbState.lock.ended, 1);
  assert.ok(logs.some((l) => /stale session.*this process/.test(l)), logs.join('\n'));
  await state.write([{ t: 'kv', key: 'k', value: 1 }]);
  assert.equal(state.memoryTables.kv.get('k'), 1, 'writes go through again');
});

test('a restarted copy takes the lock from the ghost its earlier run left', async () => {
  const pg = fakePg();
  const ghost = await pg.connect('newsmap-lock:pc:1111:cccc2222');
  await ghost.query('SELECT pg_try_advisory_lock($1)', []);
  pg.blip(ghost); // the old process is gone, its backend is not
  const r = await tryLock({ connect: pg.connect, log: quiet, me, alive: (pid) => pid !== 1111, settleMs: 0 });
  assert.ok(r.client);
  assert.deepEqual(pg.terminated, [ghost.session.pid]);
});

test('a live second pipeline is left alone: boot waits, and a lost lock it took means stepping down', async () => {
  const pg = fakePg();
  const other = await pg.connect('newsmap-lock:pc:7:dddd');
  await other.query('SELECT pg_try_advisory_lock($1)', []);
  const r = await tryLock({ connect: pg.connect, log: quiet, me, alive: (pid) => pid === 7, settleMs: 0 });
  assert.equal(r.client, undefined);
  assert.equal(r.live, true);
  assert.equal(r.holder.pid, other.session.pid);
  assert.deepEqual(pg.terminated, []);
  // In re-take mode a live holder ends the wait (state.js then exits); at boot it keeps waiting.
  const got = await acquire({ connect: pg.connect, log: quiet, state: 'reacquiring', pause: noPause, me, alive: (pid) => pid === 7, onLiveHolder: () => true });
  assert.equal(got, null);
  const logs = [];
  let rounds = 0;
  const waiting = acquire({ connect: pg.connect, log: (m) => logs.push(m), pause: async () => { if (++rounds === 3) await other.end(); await noPause(); }, me, alive: (pid) => pid === 7 });
  assert.ok(await waiting, 'held once the other one is gone');
  assert.ok(logs.some((l) => /held by pid \d+ \(newsmap-lock:pc:7:dddd/.test(l)), logs.join('\n'));
});

test('an unreachable database is logged as unreachable (not as another holder) and retried with backoff', async () => {
  const pg = fakePg();
  pg.reachable = false;
  const logs = [], waits = [];
  const c = await acquire({ connect: pg.connect, log: (m) => logs.push(m), me, pause: async (ms) => { waits.push(ms); if (waits.length === 4) pg.reachable = true; } });
  assert.ok(c);
  assert.equal(logs.filter((l) => /unreachable.*ECONNREFUSED/.test(l)).length, 1, 'logged once a minute at most');
  assert.ok(!logs.some((l) => /held by/.test(l)));
  assert.ok(waits[1] > waits[0] && waits[2] > waits[1], `grows: ${waits}`);
  assert.equal(lockState.state, 'held');
  assert.equal(lockState.lastError, null);
});

test('backoff doubles to a cap, with jitter', () => {
  assert.equal(backoff(0, { rand: () => 0.5 }), 2000);
  assert.equal(backoff(3, { rand: () => 0.5 }), 16000);
  assert.equal(backoff(10, { rand: () => 0.5 }), 30000);
  assert.equal(backoff(0, { rand: () => 0 }), 1600);
  assert.equal(backoff(0, { rand: () => 1 }), 2400);
});

test('a ping that does not answer closes the lock connection and reports it lost', async () => {
  const pg = fakePg();
  const c = await pg.connect(lockAppName(me));
  pg.hangPings = true;
  const keep = setInterval(() => {}, 1000); // the lock's timers are unref'd
  const lost = await new Promise((resolve) => watchLock(c, { onLost: resolve, pingMs: 10, timeoutMs: 20, log: quiet }));
  clearInterval(keep);
  assert.equal(lost, 'PING_TIMEOUT');
  assert.equal(c.closed, true);
});
