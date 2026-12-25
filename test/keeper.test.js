// The keeper (server/keeper.js) and the one health policy it shares with NewsMap: what it answers, whom it starts, and
// how it behaves on a starved PC. Made-up clocks and stand-in programs; the last test runs the real keeper process in the
// temp folder with stand-ins for the vault engine and Nova's monitor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const quiet = { log() {}, warn() {} };
const get = (port, url, headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: url, headers }, (res) => { let s = ''; res.on('data', (d) => { s += d; }).on('end', () => resolve({ status: res.statusCode, body: s ? JSON.parse(s) : null })); }).on('error', reject);
});
const until = async (fn, ms = 60_000) => { const end = Date.now() + ms; for (;;) { const r = await Promise.resolve(fn()).catch(() => null); if (r) return r; if (Date.now() > end) throw new Error('timed out'); await new Promise((x) => setTimeout(x, 100)); } };
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

test('the keeper answers only this PC, and says so when its own loop stands still', async () => {
  const { keeperServer } = await import('../server/keeper.js');
  const w = { now: 1e12, beat: 1e12 };
  const s = keeperServer({ services: { nova: () => ({ running: true }) }, now: () => w.now, beat: () => w.beat });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  try {
    assert.deepEqual(await get(port, '/healthz'), { status: 200, body: { ok: true } });
    assert.deepEqual((await get(port, '/status')).body.nova, { running: true });
    assert.equal((await get(port, '/status', { Origin: 'https://example.com' })).status, 403);
    assert.equal((await get(port, '/status', { Host: 'example.com' })).status, 403);
    w.now += 91_000;
    assert.equal((await get(port, '/healthz')).status, 503);
  } finally { s.close(); s.closeAllConnections(); }
});

test('the monitor\'s command line is a JSON array of strings or nothing', async () => {
  const { monitorCommand } = await import('../server/keeper.js');
  assert.deepEqual(monitorCommand('["python","-m","app.monitor"]'), ['python', '-m', 'app.monitor']);
  for (const bad of ['', 'python -m x', '[]', '[1]', '{"a":1}']) assert.equal(monitorCommand(bad), null);
});

async function fakeService() {
  const { Service } = await import('../server/service.js');
  const w = { now: 1e12, ok: false, spawned: 0, killed: 0, alerts: [], next: null, timers: new Set(), child: null };
  const s = new Service({
    name: 'Nova\'s monitor', command: ['x'], cwd: '.', health: 'http://x/', log: quiet,
    deps: {
      now: () => w.now, alert: (t) => w.alerts.push(t), later: (fn, ms) => { const t = { fn, ms }; w.next = t; w.timers.add(t); return () => w.timers.delete(t); },
      fetch: async () => { if (!w.ok) throw new Error('refused'); return { ok: true }; },
      spawn: () => { w.spawned++; const c = Object.assign(new EventEmitter(), { pid: 1, kill() { w.killed++; c.emit('exit', 1); } }); w.child = c; return c; },
    },
  });
  // Runs the next timer, `late` ms after it was due.
  const step = async (n = 1, late = 0) => { for (let i = 0; i < n; i++) { assert.equal(w.timers.size, 1, 'one timer, whatever happened'); const { fn, ms } = w.next; w.timers.clear(); w.now += ms + late; await fn(); } };
  return { s, w, step };
}
test('a service that ends itself cleanly after running a while is back at once; one that keeps doing it is not', async () => {
  const { s, w, step } = await fakeService();
  await s.start();
  w.ok = true; await step(5);
  w.ok = false; w.child.emit('exit', 0);
  assert.ok(w.next.ms <= 1000, String(w.next.ms));
  await step(1);
  assert.equal(w.spawned, 2);
  w.child.emit('exit', 0);
  assert.ok(w.next.ms >= 15_000, 'at once after its start: the usual back-off');
  await step(1); w.child.emit('exit', 1);
  assert.ok(w.next.ms >= 30_000);
});
test('a service that stops answering is ended after three checks and started again; never while it starts up', async () => {
  const { s, w, step } = await fakeService();
  await s.start();
  await step(2);
  assert.equal(w.killed, 0, 'still starting');
  w.ok = true; await step(5);
  w.ok = false; await step(2);
  assert.equal(w.killed, 0);
  await step(1);
  assert.equal(w.killed, 1);
  await step(1);
  assert.equal(w.spawned, 2);
});
test('late timers: checks the keeper itself makes late are not held against a service', async () => {
  const { s, w, step } = await fakeService();
  await s.start(); w.ok = true; await step(5);
  w.ok = false; await step(30, 45_000);
  assert.equal(w.killed, 0);
  await step(3);
  assert.equal(w.killed, 1);
});
test('a monitor left over from an earlier keeper is kept, and replaced once it is gone', async () => {
  const { s, w, step } = await fakeService();
  w.ok = true; await s.start(); await step(5);
  assert.equal(w.spawned, 0);
  assert.equal(s.status().running, true);
  w.ok = false; await step(1);
  assert.equal(w.spawned, 1);
});
test('a crash loop backs off, then pauses with one alert', async () => {
  const { s, w, step } = await fakeService();
  await s.start();
  const waits = [];
  for (let i = 0; i < 5; i++) { w.now += 1000; w.child.emit('exit', 1); waits.push(w.next.ms); await step(1); }
  assert.deepEqual(waits, [15_000, 30_000, 60_000, 120_000, 300_000]);
  assert.equal(w.spawned, 5);
  await step(10);
  assert.equal(w.spawned, 5);
  assert.equal(w.alerts.length, 1);
  assert.match(w.alerts[0], /Stopped restarting after 5 tries/);
});

// ---- Nova through her own task ----
test('the process list says who is signed in and which session is hers', async () => {
  const { readSessions } = await import('../server/nova.js');
  const list = '"System","4","Services","0","144 K"\r\n"pythonw.exe","50","Services","0","90,000 K"\r\n"explorer.exe","70","Console","1","9 K"\r\n';
  assert.deepEqual(readSessions(list, 50), { signedIn: true, hers: 0 });
  assert.equal(readSessions(list.replace(/^"explorer.*$/m, ''), 50).signedIn, false);
  assert.equal(readSessions('', 50).signedIn, false);
});
async function taskNova() {
  const { config } = await import('../server/config.js');
  const { _test } = await import('../server/nova.js');
  fs.mkdirSync('data', { recursive: true }); fs.mkdirSync('nova/app', { recursive: true }); fs.writeFileSync('nova/app/server.py', '');
  Object.assign(config.nova, { dir: path.resolve('nova'), python: 'python', enabled: true, task: 'Nova' });
  for (const f of Object.values(_test.files)) fs.rmSync(f, { force: true });
  _test.reset();
  const w = { now: 1e12, signedIn: true, session: 1, up: false, tasks: 0, spawned: 0, ended: 0, busy: false, taskWorks: true, answer: 'hers', child: null };
  const up = () => { w.up = true; fs.writeFileSync(_test.files.PID_FILE, String(process.pid)); };
  Object.assign(_test.deps, {
    now: () => w.now, checkHealth: async () => w.up, listening: async () => w.up, pidVerdict: async (pid) => (!pid ? 'none' : w.up ? w.answer : 'stale'),
    sessions: async () => ({ signedIn: w.signedIn, hers: w.session }), busyNow: async () => w.busy,
    runTask: async () => { w.tasks++; if (w.taskWorks) { up(); w.session = 1; } return true; },
    end: async () => { w.ended++; w.up = false; w.child?.emit('exit', 1); },
    spawn: () => { w.spawned++; up(); w.session = 0; w.child = Object.assign(new EventEmitter(), { pid: process.pid, unref() {} }); return w.child; },
  });
  const alerts = () => { try { return fs.readdirSync('nova/data/discord/outbox').length; } catch { return 0; } };
  fs.rmSync('nova/data', { recursive: true, force: true });
  const look = async (n = 1, step = 15_000) => { for (let i = 0; i < n; i++) { w.now += step; await _test.look(); } };
  return { w, look, alerts, done() { _test.reset(); config.nova.task = ''; } };
}
test('Nova is started in the owner\'s session when somebody is signed in, else as a child and moved once later', async () => {
  const { w, look, done } = await taskNova();
  try {
    await look(3);
    assert.deepEqual([w.tasks, w.spawned], [1, 0]);
    w.up = false; w.signedIn = false; await look(25); // (the stand-in's process id stays alive, so it takes the failed checks to see it)
    assert.deepEqual([w.tasks, w.spawned], [1, 1], 'nobody there: a plain child');
    w.ended = 0; w.signedIn = true; w.busy = true; await look(20);
    assert.equal(w.ended, 0, 'not in the middle of a reply');
    w.busy = false; await look(6);
    assert.equal(w.ended, 1);
    await look(4);
    assert.deepEqual([w.tasks, w.spawned], [2, 1]);
    await look(30);
    assert.equal(w.ended, 1, 'once');
  } finally { done(); }
});
test('a fifth start that is still coming up is not a crash loop', async () => {
  const { w, look, alerts, done } = await taskNova();
  try {
    for (let i = 0; i < 4; i++) { await look(2); w.up = false; for (let k = 0; k < 40 && w.tasks < i + 2; k++) await look(1); }
    assert.equal(w.tasks, 5);
    w.up = false; w.taskWorks = false;
    await look(3, 5_000);
    assert.equal(alerts(), 0);
  } finally { done(); }
});
test('a Nova from her task that dies at once is started again more and more slowly', async () => {
  const { w, look, done } = await taskNova();
  try {
    const gaps = [];
    let at = w.now;
    for (let i = 1; i <= 4; i++) { while (w.tasks < i) await look(1, 1_000); gaps.push(w.now - at); at = w.now; await look(1, 1_000); w.up = false; }
    assert.ok(gaps[2] >= 30_000 && gaps[3] >= 60_000, String(gaps));
  } finally { done(); }
});
test('a task that does not bring her up: she runs as a plain child, and is not ended again and again for it', async () => {
  for (const starts of [true, false]) { // the task starts but she never answers; the task cannot be started
    const { w, look, done } = await taskNova();
    try {
      w.taskWorks = false;
      if (!starts) { const { _test } = await import('../server/nova.js'); _test.deps.runTask = async () => { w.tasks++; return false; }; }
      await look(20);
      assert.deepEqual([w.tasks, w.spawned, w.up], [1, 1, true]);
      await look(200);
      assert.deepEqual([w.tasks, w.spawned, w.ended], [1, 1, 0]);
    } finally { done(); }
  }
});
test('a slow tasklist: an unreadable answer neither starts a second Nova nor forgets her', async () => {
  const { w, look, done } = await taskNova();
  try {
    await look(3);
    w.answer = 'unknown'; await look(40);
    assert.deepEqual([w.tasks, w.spawned, w.ended], [1, 0, 0]);
  } finally { done(); }
});

// ---- The real process ----
// NewsMap losing its writer lock ends NewsMap (test/writer-lock.test.js); with the keeper that must not touch what the
// keeper runs, and the keeper must not need the database: it runs here with no database at all.
test('the keeper runs without a database, restarts what dies, and refuses to run twice', { timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), 'keeper-')), [port, vaultPort, monitorPort] = [await freePort(), await freePort(), await freePort()];
  fs.mkdirSync(path.join(dir, 'vault', 'server'), { recursive: true });
  const serve = (p) => `require('http').createServer((q,r)=>r.end(JSON.stringify({ok:true,pid:process.pid}))).listen(${p},'127.0.0.1')`;
  fs.writeFileSync(path.join(dir, 'vault', 'server', 'vault.py'), serve(vaultPort));
  fs.writeFileSync(path.join(dir, 'monitor.cjs'), serve(monitorPort));
  const env = { ...process.env, NEWSMAP_STORE: '', NODE_TEST_CONTEXT: '', KEEPER_PORT: port, VAULT_DIR: path.join(dir, 'vault'), VAULT_PORT: vaultPort, VAULT_PYTHON: process.execPath, SESSION_SECRET: 'x'.repeat(40),
    NOVA_AUTOSTART: 'false', NOVA_DIR: dir, DISCORD_BRIDGE_AUTOSTART: 'false', T3_PIN_WATCHER: 'false', DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none',
    KEEPER_MONITOR: JSON.stringify([process.execPath, path.join(dir, 'monitor.cjs')]), KEEPER_MONITOR_HEALTH: `http://127.0.0.1:${monitorPort}/healthz` };
  const run = () => spawn(process.execPath, [fileURLToPath(new URL('../server/keeper.js', import.meta.url))], { cwd: dir, env, stdio: 'ignore', windowsHide: true });
  const keeper = run();
  let vaultPid = 0, monitorPid = 0;
  try {
    vaultPid = (await until(() => get(vaultPort, '/'))).body.pid;
    monitorPid = (await until(() => get(monitorPort, '/'))).body.pid;
    const st = (await get(port, '/status')).body;
    assert.equal(st.vault.managed, true); assert.equal(st.monitor.pid, monitorPid);
    const second = run();
    assert.equal(await new Promise((r) => second.once('exit', r)), 1);
    process.kill(monitorPid);
    const next = await until(async () => { const { body } = await get(monitorPort, '/'); return body.pid !== monitorPid && body.pid; });
    monitorPid = next;
    assert.equal((await get(vaultPort, '/')).body.pid, vaultPid, 'the others are left alone');
  } finally {
    keeper.kill();
    for (const p of [monitorPid, vaultPid]) if (p) { try { process.kill(p); } catch { /* gone */ } }
    await new Promise((r) => setTimeout(r, 300));
  }
});
