// One way out (board card "Review 14"): every stop (SIGINT/SIGTERM, the memory guard, the restart script's drain
// request) runs the same save hooks and waits for them, so the store, the usage ledger and the translation cache are
// written before the process ends. Before, the memory guard exited 250 ms after a flush it did not wait for, and the
// ledger's 'exit' flush started a database write that could never finish there.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('shutdown waits for every save hook, the last ones after the rest, then exits once with the code', async () => {
  const { createShutdown } = await import('../server/shutdown.js');
  const order = [], exits = [];
  const s = createShutdown({ exit: (code) => exits.push(code), log: () => {} });
  s.onShutdown(async () => { await sleep(300); order.push('store'); });
  s.onShutdown(() => { order.push('ledger'); });
  s.onShutdown(async () => { await sleep(50); order.push('database'); }, { last: true });
  const a = s.shutdown(1, 'memory');
  const b = s.shutdown(0, 'SIGTERM');                                // a second stop joins the first
  await Promise.all([a, b]);
  assert.deepEqual(order.slice(-1), ['database']);
  assert.deepEqual(new Set(order), new Set(['store', 'ledger', 'database']));
  assert.deepEqual(exits, [1]);
});

test('a hook that hangs is given up after the grace period; a failing one does not stop the rest', async () => {
  const { createShutdown } = await import('../server/shutdown.js');
  const exits = [], done = [];
  const s = createShutdown({ exit: (code) => exits.push(code), log: () => {}, graceMs: 200 });
  s.onShutdown(() => new Promise(() => {}));
  s.onShutdown(() => { throw new Error('disk full'); });
  s.onShutdown(() => { done.push('ledger'); }, { last: true });
  const t0 = Date.now();
  await s.shutdown(0, 'test');
  assert.ok(Date.now() - t0 < 1500);
  assert.deepEqual(done, ['ledger']);
  assert.deepEqual(exits, [0]);
});

test('drain saves everything and keeps running, for the restart script to stop the process after', async () => {
  const { createShutdown } = await import('../server/shutdown.js');
  const exits = [];
  let saves = 0;
  const s = createShutdown({ exit: (code) => exits.push(code), log: () => {} });
  s.onShutdown(async () => { await sleep(20); saves++; });
  const r = await s.drain('restart');
  assert.equal(r.ok, true);
  assert.equal(saves, 1);
  assert.deepEqual(exits, []);
  assert.equal(s.draining(), true);
});

test('the memory guard leaves through shutdown with code 1', async () => {
  const { startMemoryGuard } = await import('../server/memory.js');
  const stops = [];
  const timer = startMemoryGuard({ limitMb: 1, everyMs: 10, stop: (code, why) => stops.push([code, why]) });
  await sleep(100);
  clearInterval(timer);
  assert.deepEqual(stops, [[1, 'memory']]);
});
