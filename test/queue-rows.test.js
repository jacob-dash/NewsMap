// The triage queues as rows of table queue_items: a save writes only what changed, and the table always gives the lists
// back in their order. Memory backend; test/queue-rows-db.test.js runs the same against PostgreSQL.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { QueueRows, place, LISTS } from '../server/queue-rows.js';

process.env.ANTHROPIC_API_KEY = '';
let store, state, tables;
before(async () => { ({ store } = await import('../server/store.js')); state = await import('../server/pg/state.js'); tables = state.memoryTables; });

const main = (id, over = {}) => ({ id, title: `Headline ${id}`, ts: new Date().toISOString(), sourceId: 's', trust: 2, tier: 1, ...over });
const wide = (id, over = {}) => main(id, { trust: 1, tier: 3, ...over });
const ids = (list) => list.map((it) => it.id);
const listsOf = (s) => Object.fromEntries(LISTS.map((q) => [q, ids(s[q])]));
// What a start after a crash would find.
const inTable = () => Object.fromEntries(LISTS.map((q) => [q, ids([...tables.queue_items.values()].filter((r) => r.q === q).sort((a, b) => a.pos - b.pos).map((r) => r.data))]));
const save = async (opts) => { store.dirty = true; await store.flush(opts); };
// The operations of the saves made by fn.
const opsOf = async (fn) => {
  const seen = [], real = tables.queue_items;
  tables.queue_items = new Proxy(real, { get: (t, k) => { const v = Reflect.get(t, k, t); return typeof v !== 'function' ? v : (...a) => { if (['set', 'delete', 'clear'].includes(k)) seen.push(k); return v.apply(t, a); }; } });
  try { await fn(); } finally { tables.queue_items = real; }
  return { set: seen.filter((k) => k === 'set').length, delete: seen.filter((k) => k === 'delete').length, clear: seen.filter((k) => k === 'clear').length };
};
// The database fails: before the save (nothing of it stays) or after it (the answer to COMMIT is lost).
const failing = async (when, fn) => {
  const real = tables.queue_items, kv = tables.kv;
  const down = () => { throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' }); };
  if (when === 'before') Object.defineProperty(tables, 'queue_items', { configurable: true, get: down });
  else Object.defineProperty(tables, 'kv', { configurable: true, get: down }); // sourceHealth comes after the rows
  try { await fn(); } finally { for (const [k, v] of [['queue_items', real], ['kv', kv]]) Object.defineProperty(tables, k, { configurable: true, writable: true, enumerable: true, value: v }); }
};

beforeEach(async () => { store.queue.length = 0; store.wideQueue.length = 0; store.candidates = []; store.seenNew.k.length = 0; store.seenNew.ts.length = 0; store.copyUntil = 0; await save({ force: true }); assert.equal(tables.queue_items.size, 0); });

test('adding, taking and editing write only those rows', async () => {
  for (let i = 0; i < 300; i++) { store.enqueue(main(`m${i}`)); store.enqueue(wide(`w${i}`)); store.candidates.push(main(`c${i}`)); }
  assert.deepEqual(await opsOf(() => save()), { set: 900, delete: 0, clear: 0 });
  assert.deepEqual(inTable(), listsOf(store));
  assert.deepEqual(await opsOf(() => save()), { set: 0, delete: 0, clear: 0 }, 'nothing changed, nothing written');
  store.queue.splice(0, 3); store.enqueue(main('late')); store.candidates[7].en = 'In English';
  assert.deepEqual(await opsOf(() => save()), { set: 2, delete: 3, clear: 0 });
  assert.deepEqual(inTable(), listsOf(store));
  assert.equal([...tables.queue_items.values()].find((r) => r.data.id === 'c7').data.en, 'In English');
});

test('an item moves from list to list, back to the front, and out', async () => {
  for (let i = 0; i < 20; i++) store.enqueue(main(`m${i}`));
  await save();
  const [a, b] = store.queue.splice(0, 2);
  store.candidates.push(a);
  assert.deepEqual(await opsOf(() => save()), { set: 1, delete: 1, clear: 0 });
  assert.deepEqual(inTable(), listsOf(store));
  store.queue.unshift(b); // an unanswered batch goes back to the front (triage.js requeue)
  assert.deepEqual(await opsOf(() => save()), { set: 1, delete: 0, clear: 0 });
  assert.deepEqual(inTable(), listsOf(store));
  store.candidates = [];
  await save();
  assert.deepEqual(inTable(), { queue: ['m1', ...ids(store.queue).slice(1)], wideQueue: [], candidates: [] });
});

test('sorting the newcomers in rewrites the newcomers only; any other order is kept as well', async () => {
  for (let i = 0; i < 500; i++) store.enqueue(wide(`w${i}`, { hs: 1000 - i }));
  await save();
  for (let i = 0; i < 20; i++) store.wideQueue.push(wide(`n${i}`, { hs: 510 + i * 20 + 0.5 }));
  store.wideQueue.sort((x, y) => y.hs - x.hs);
  assert.deepEqual(await opsOf(() => save()), { set: 20, delete: 0, clear: 0 });
  assert.deepEqual(inTable(), listsOf(store));
  store.wideQueue.reverse(); await save();
  assert.deepEqual(inTable(), listsOf(store));
  store.wideQueue.sort((x, y) => (x.id < y.id ? -1 : 1)); await save();
  assert.deepEqual(inTable(), listsOf(store));
});

test('place: always rising, few moves, and a fresh numbering when there is no room left', () => {
  const rising = (rows) => rows.every((r, i) => !i || r.pos > rows[i - 1].pos);
  const rows = [{ pos: 1 }, { pos: 2 }, { pos: 3 }];
  assert.deepEqual(place([rows[2], rows[0], rows[1]]), [rows[2]], 'one row moved to the front is one change');
  // A thousand inserts at one spot: the gap halves each time until there is none.
  let list = [{ pos: 1 }, { pos: 2 }], all = 0;
  for (let i = 0; i < 1000; i++) { list.splice(1, 0, { pos: null }); if (place(list).length > 1) all++; assert.ok(rising(list)); }
  assert.ok(all > 0 && all < 40, `${all} fresh numberings`);
  // Random shuffles, inserts and removals.
  let seed = 7; const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  list = [];
  for (let i = 0; i < 400; i++) {
    for (let k = rnd(5); k > 0; k--) list.splice(rnd(list.length + 1), 0, { pos: null });
    if (list.length && rnd(3) === 0) list.splice(rnd(list.length), 1);
    if (list.length && rnd(4) === 0) list.push(list.splice(rnd(list.length), 1)[0]);
    place(list); assert.ok(rising(list) && list.every((r) => Number.isFinite(r.pos)));
  }
});

test('at most 5000 wide-net items are saved; the next ones follow when there is room', async () => {
  for (let i = 0; i < 5200; i++) store.wideQueue.push(wide(`w${i}`));
  await save();
  assert.deepEqual(inTable().wideQueue, ids(store.wideQueue.slice(0, 5000)));
  store.wideQueue.splice(0, 100);
  assert.deepEqual(await opsOf(() => save()), { set: 100, delete: 100, clear: 0 });
  assert.deepEqual(inTable().wideQueue, ids(store.wideQueue.slice(0, 5000)));
});

test('a seen key never goes out before the row of its item, whichever batch the save dies in', async () => {
  for (let i = 0; i < 60_000; i++) store.markSeen(`old-${i}`); // two chunks of keys
  store.enqueue(main('fresh')); store.markSeen('fresh');
  const seen = tables.seen, sizes = [];
  let calls = 0;
  Object.defineProperty(tables, 'seen', { configurable: true, get() { if (calls++ === 0) sizes.push(tables.queue_items.size); if (calls > 50_000) throw Object.assign(new Error('gone'), { code: 'ECONNRESET' }); return seen; } });
  await save();
  Object.defineProperty(tables, 'seen', { configurable: true, writable: true, enumerable: true, value: seen });
  assert.deepEqual(sizes, [1], 'the row was there before the first key');
  assert.deepEqual(inTable().queue, ['fresh']);
  assert.equal(store.seenNew.k.length, 10_001, 'the second chunk waits');
  assert.equal(store.dirty, false, 'the queues are in');
  await store.flush({ force: true });
  assert.equal(store.seenNew.k.length, 0);
});

test('an item taken while the save is under way is still saved with its key', async () => {
  store.enqueue(main('taken')); store.markSeen('taken');
  store.dirty = true;
  const p = store.flush();
  store.queue.length = 0; // triage took it; the event it becomes is not in this save
  await p;
  assert.deepEqual(inTable().queue, ['taken']);
  await save();
  assert.deepEqual(inTable().queue, []);
});

for (const when of ['before', 'after']) test(`a save that fails ${when} the rows reached the table is made good by the next`, async () => {
  for (let i = 0; i < 10; i++) store.enqueue(main(`m${i}`));
  await save();
  store.queue.shift(); const back = store.queue.pop(); store.enqueue(main('new')); store.enqueue(main('brief')); store.queue[3].en = 'x';
  store.markSeen('new');
  await failing(when, () => save());
  assert.equal(store.dirty, true); assert.equal(store.seenNew.k.length, 1);
  // Meanwhile: one the table may have is gone again, one it may have lost is back, an edit is undone.
  store.queue.pop(); store.queue.push(back); delete store.queue[3].en;
  await store.flush({ force: true });
  assert.equal(store.saveRetry, null);
  assert.deepEqual(inTable(), listsOf(store));
  assert.equal([...tables.queue_items.values()].find((r) => r.data.id === store.queue[3].id).data.en, undefined);
  assert.deepEqual(await opsOf(() => save()), { set: 0, delete: 0, clear: 0 });
});

test('the old kv row becomes rows with the first save, and only then stops being the truth', () => {
  const lists = { queue: [main('a'), main('b')], wideQueue: [wide('w')], candidates: [main('c')] };
  const q = new QueueRows();
  assert.deepEqual(q.load({ from: 'kv', lists }), lists);
  const first = q.changes(lists);
  assert.deepEqual(first.ops.map((o) => o.t), ['queueClear', 'queueItem', 'queueItem', 'queueItem', 'queueItem', 'queueCopy']);
  assert.deepEqual(q.changes(lists).ops.map((o) => [o.t, o.n]), first.ops.map((o) => [o.t, o.n]), 'all of it again after a failure');
  q.changes(lists).saved();
  assert.deepEqual(q.changes(lists).ops, []);
  for (const bad of [undefined, { from: 'kv', lists: null }, { from: 'kv', lists: { queue: 'x' } }]) assert.deepEqual(new QueueRows().load(bad), { queue: [], wideQueue: [], candidates: [] });
});

test('rows loaded back are not written again, and new ones get new numbers', () => {
  const rows = [{ n: 4, q: 'queue', pos: -1.5, data: main('a') }, { n: 9, q: 'queue', pos: 2, data: main('b') }, { n: 7, q: 'candidates', pos: 1, data: main('c') }];
  const q = new QueueRows(), lists = q.load({ from: 'rows', rows });
  assert.deepEqual(ids(lists.queue), ['a', 'b']);
  assert.deepEqual(q.changes(lists).ops, []);
  lists.queue.push(main('d'));
  assert.deepEqual(q.changes(lists).ops.map((o) => [o.t, o.n, o.q, o.pos]), [['queueItem', 10, 'queue', 3]]);
});

test('on the way out the queues are copied to the kv row older code reads, and kept fresh for a minute', async () => {
  const copied = () => { const v = tables.kv.get('queues'); return { rows: v.rows, ...Object.fromEntries(LISTS.map((q) => [q, ids(v[q])])) }; };
  store.enqueue(main('a')); store.enqueue(wide('w')); store.candidates.push(main('c'));
  await save();
  assert.ok(!tables.kv.get('queues')?.queue?.length, 'an ordinary save writes no copy');
  await store.copyQueues();
  assert.deepEqual(copied(), { rows: true, queue: ['a'], wideQueue: ['w'], candidates: ['c'] });
  store.copyUntil = 0; store.enqueue(main('b')); store.dirty = true;
  const { drain } = await import('../server/shutdown.js');
  assert.equal((await drain('test')).ok, true);
  assert.deepEqual(copied().queue, ['a', 'b'], 'the restart script asks for it with its drain');
  store.enqueue(main('late')); await save();
  assert.deepEqual(copied().queue, ['a', 'b', 'late'], 'a save between the drain and the stop');
  store.copyUntil = 0; store.enqueue(main('d')); await save();
  assert.deepEqual(copied().queue, ['a', 'b', 'late'], 'and no longer after the minute');
  await failing('after', () => store.copyQueues());
  assert.deepEqual(inTable().queue, ['a', 'b', 'late', 'd'], 'a copy that fails costs the rows nothing');
});
