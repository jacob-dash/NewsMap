// Review 13: bounded queues and bounded saves.
// (1) A full triage queue drops its stale, lowest-ranked and oldest items, never the newest one, and the backlog age
//     cutoff holds in every triage mode (heuristic and backoff too), not only on the Sphere worker.
// (2) A save is written in bounded transactions; a failure keeps what already committed, and the rest is retried after
//     a backoff instead of being folded into one ever-growing transaction.
// Runs under scripts/test.mjs (empty temp folder, NEWSMAP_STORE=memory): no database and no live data are touched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'newsmap-test-'));
process.chdir(tmp);
process.env.ANTHROPIC_API_KEY = '';
process.env.CLAUDE_MODE = 'off'; // heuristic mode: no model call can start (the triage test below runs a batch)
delete process.env.LLM_PROVIDER;
let store, mod, config, state, triage;
before(async () => {
  mod = await import('../server/store.js');
  ({ store } = mod);
  ({ config } = await import('../server/config.js'));
  state = await import('../server/pg/state.js');
  triage = await import('../server/triage.js');
});
after(() => { store.queue.length = 0; store.wideQueue.length = 0; store.candidates = []; });

const HOUR = 3600_000;
const item = (id, ageH, over = {}) => ({ id, title: `Headline ${id} about something`, ts: new Date(Date.now() - ageH * HOUR).toISOString(), sourceId: 'src', trust: 2, tier: 1, ...over });
const reset = () => { store.queue.length = 0; store.wideQueue.length = 0; store.candidates = []; };

test('a full queue evicts the oldest items, not the newest one', () => {
  const saved = config.backlogMaxAgeHours;
  try {
    config.backlogMaxAgeHours = 0; // age alone: nothing is past a cutoff
    reset();
    // Oldest first: item 0 is 5 h old, the last one a few seconds.
    for (let i = 0; i < mod.QUEUE_MAX; i++) store.enqueue(item(`m${i}`, 5 - (i / mod.QUEUE_MAX) * 5));
    assert.equal(store.queue.length, mod.QUEUE_MAX);
    const overflowBefore = store.stats.overflow || 0;
    store.enqueue(item('newest', 0));
    const ids = new Set(store.queue.map((it) => it.id));
    assert.ok(ids.has('newest'), 'the newest item is queued');
    assert.ok(!ids.has('m0'), 'the oldest item is gone');
    assert.ok(ids.has(`m${mod.QUEUE_MAX - 1}`), 'recent items stay');
    assert.equal(store.queue.length, mod.QUEUE_MAX - mod.QUEUE_EVICT + 1, 'a chunk is freed, so the next items need no sort');
    assert.equal((store.stats.overflow || 0) - overflowBefore, mod.QUEUE_EVICT);
    // Order of what stays is unchanged (FIFO for the screen).
    assert.equal(store.queue[0].id, `m${mod.QUEUE_EVICT}`);
  } finally { config.backlogMaxAgeHours = saved; reset(); }
});

test('a full wide-net queue evicts the lowest keyword scores first', () => {
  const saved = config.backlogMaxAgeHours, savedScore = store.itemScore;
  try {
    config.backlogMaxAgeHours = 0;
    reset();
    store.itemScore = (it) => it.s;
    const wide = (id, s, ageH) => item(id, ageH, { trust: 1, tier: 3, s });
    // Half low-score fresh items, half high-score older ones.
    for (let i = 0; i < mod.QUEUE_MAX; i++) store.enqueue(i % 2 ? wide(`hi${i}`, 80, 3) : wide(`lo${i}`, 10, 0.1));
    assert.equal(store.wideQueue.length, mod.QUEUE_MAX);
    store.enqueue(wide('fresh', 50, 0));
    const ids = store.wideQueue.map((it) => it.id);
    assert.ok(ids.includes('fresh'));
    assert.equal(ids.filter((id) => id.startsWith('hi')).length, mod.QUEUE_MAX / 2, 'no high-score item was dropped');
    assert.equal(ids.filter((id) => id.startsWith('lo')).length, mod.QUEUE_MAX / 2 - mod.QUEUE_EVICT);
  } finally { config.backlogMaxAgeHours = saved; store.itemScore = savedScore; reset(); }
});

test('with a cutoff, a full queue drops stale items first and refuses items already past it', () => {
  const saved = config.backlogMaxAgeHours;
  try {
    config.backlogMaxAgeHours = 6;
    reset();
    const staleBefore = store.stats.stale || 0;
    store.enqueue(item('ancient', 30));
    assert.equal(store.queue.length, 0, 'an item older than the cutoff is not queued');
    assert.equal((store.stats.stale || 0) - staleBefore, 1);
    // Fill, then age 3000 of them past the cutoff (as if the queue had sat through an outage).
    for (let i = 0; i < mod.QUEUE_MAX; i++) store.enqueue(item(`f${i}`, 1));
    for (let i = 0; i < 3000; i++) store.queue[i * 5].ts = new Date(Date.now() - 7 * HOUR).toISOString();
    store.enqueue(item('newest', 0));
    assert.equal(store.queue.length, mod.QUEUE_MAX - 3000 + 1, 'all stale items went; no fresh one had to');
    assert.equal((store.stats.stale || 0) - staleBefore, 1 + 3000);
    assert.ok(store.queue.every((it) => Date.parse(it.ts) >= Date.now() - 6 * HOUR));
  } finally { config.backlogMaxAgeHours = saved; reset(); }
});

test('the backlog cutoff is on by default and applies in heuristic mode', async () => {
  assert.ok(config.backlogMaxAgeHours > 0, 'BACKLOG_MAX_AGE_HOURS defaults to a cutoff in every mode');
  assert.equal(triage.triageStatus().mode, 'heuristic', 'the test runs without a model');
  const saved = config.backlogMaxAgeHours;
  try {
    config.backlogMaxAgeHours = 6;
    reset();
    store.queue.push({ ...item('old-h', 8), qAt: Date.now() }, { ...item('new-h', 1), qAt: Date.now() });
    const staleBefore = store.stats.stale || 0;
    await triage.resumeTriage();
    assert.equal((store.stats.stale || 0) - staleBefore, 1, 'the 8 h old item is dropped as stale, not keyword-triaged');
  } finally { config.backlogMaxAgeHours = saved; reset(); }
});

const ev = (id) => ({
  id, headline: `Storm ${id} hits the coast near the harbour`, summary: '', category: 'disaster', severity: 3, score: 70, lat: 10, lon: 10, place: 'Port', country: 'X', countryCode: '', precision: 'city',
  firstSeen: new Date().toISOString(), lastUpdate: new Date().toISOString(), lastSeen: new Date().toISOString(), status: 'new', maxTrust: 2, sourceCount: 1,
  sources: [{ sourceId: 's1', name: 'Outlet', title: `Storm ${id}`, url: `https://x/${id}`, ts: new Date().toISOString(), trust: 2 }], updates: [],
});

test('a large save goes out as several bounded transactions', async () => {
  store.events.clear(); await store.flush({ force: true });
  for (let i = 0; i < 1200; i++) store.events.set(`b${i}`, ev(`b${i}`));
  for (let i = 0; i < 120_000; i++) store.markSeen(`bulk-item-${i}`);
  store.dirty = true;
  const writes0 = state.dbState.writes;
  await store.flush();
  const n = state.dbState.writes - writes0;
  // 1200 rows at 500 a batch = 3 event batches; 120k seen keys at 50k = 3 seen batches (the queues ride with the first).
  assert.equal(n, 6, `expected 6 transactions, got ${n}`);
  for (let i = 0; i < 1200; i++) assert.ok(state.memoryTables.events.has(`b${i}`));
  assert.equal(store.changed.size, 0);
  assert.equal(store.seenNew.k.length, 0);
  assert.equal(store.dirty, false);
  assert.equal(store.lastFlush.rows, 1200);
  assert.equal(store.lastFlush.seen, 120_000);
  store.events.clear(); await store.flush({ force: true });
  assert.equal(state.memoryTables.events.size, 0);
});

test('a failed batch keeps the committed ones, backs off, and the rest drains later', async () => {
  store.events.clear(); await store.flush({ force: true });
  for (let i = 0; i < 1200; i++) store.events.set(`f${i}`, ev(`f${i}`));
  store.markSeen('one-item'); store.dirty = true;
  const tables = state.memoryTables, events = tables.events;
  // The database goes away after the first batch (500 rows) has committed.
  let calls = 0;
  Object.defineProperty(tables, 'events', { configurable: true, get() { if (++calls > 500) throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' }); return events; } });
  const t0 = Date.now();
  await assert.doesNotReject(store.flush());
  Object.defineProperty(tables, 'events', { configurable: true, writable: true, value: events });
  assert.equal(store.saved.size, 500, 'the committed batch stays saved');
  assert.equal(store.seenNew.k.length, 1, 'seen keys wait for the events');
  assert.equal(store.dirty, true, 'the queues wait too');
  assert.ok(store.saveRetry && store.saveRetry.nextAt >= t0 + 15_000, 'the next try waits at least 15 s');
  assert.equal(store.saveRetry.failures, 1);
  // A periodic flush during the backoff writes nothing.
  const w = state.dbState.writes;
  await store.flush();
  assert.equal(state.dbState.writes, w, 'no write during the backoff');
  // A second failure doubles the wait.
  Object.defineProperty(tables, 'events', { configurable: true, get() { throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' }); } });
  const t1 = Date.now();
  await store.flush({ force: true });
  Object.defineProperty(tables, 'events', { configurable: true, writable: true, value: events });
  assert.ok(store.saveRetry.nextAt >= t1 + 30_000, 'the wait doubles');
  assert.equal(store.saveRetry.failures, 2);
  // Back up: the rest drains in its own batches, and the backoff is cleared.
  await store.flush({ force: true });
  assert.equal(store.saveRetry, null);
  assert.equal(store.saved.size, 1200);
  for (let i = 0; i < 1200; i++) assert.ok(events.has(`f${i}`));
  assert.equal(store.changed.size, 0);
  assert.equal(store.seenNew.k.length, 0);
  assert.equal(store.dirty, false);
  store.events.clear(); await store.flush({ force: true });
});

test('an edit made while a batch is being written is saved by the next flush', async () => {
  store.events.clear(); await store.flush({ force: true });
  const e = ev('race1');
  store.events.set(e.id, e);
  const p = store.flush();
  // The flush has taken its snapshot synchronously; this edit lands while the write is in flight.
  e.severity = 5; store.touch(e);
  await p;
  await store.flush();
  assert.equal(state.memoryTables.events.get('race1').data.severity, 5);
  store.events.clear(); await store.flush({ force: true });
});
