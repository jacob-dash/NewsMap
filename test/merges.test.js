import test from 'node:test';
import assert from 'node:assert/strict';
const { store } = await import('../server/store.js');
const { memoryTables, mergeList } = await import('../server/pg/state.js');
store.translateEvent = () => {};

const at = (min) => new Date(Date.now() - min * 60_000).toISOString();
const event = (id, headline, min, over = {}) => ({
  id, headline, summary: `${headline}.`, category: 'accident', severity: 3, score: 60, lat: 1, lon: 1, place: 'Lagos', country: 'NG', countryCode: 'NG', precision: 'city',
  firstSeen: at(min), lastUpdate: at(min), lastSeen: at(min), status: 'new', maxTrust: 2, sourceCount: 1, updates: [],
  sources: [{ sourceId: `s-${id}`, name: id, title: headline, url: `https://example.org/${id}`, ts: at(min), trust: 2 }], ...over,
});
const plain = (e) => JSON.parse(JSON.stringify(e, (k, v) => (['notSame', 'tags'].includes(k) ? undefined : v)));

test('a merge can be undone: both events are back as they were, and stay apart', async () => {
  const a = event('ev_a', 'Ferry sinks off Lagos', 60), b = event('ev_b', 'Ferry capsizes near Lagos port', 30, { severity: 5, lat: 2, place: 'Apapa' });
  store.upsertEvent(a); store.upsertEvent(b);
  await store.flush({ force: true });
  const beforeA = plain(a), beforeB = plain(b);
  store.mergeEvents(a, b, { by: 'model' });
  await store.flush({ force: true });
  assert.equal(memoryTables.events.has('ev_b'), false);
  assert.equal(a.severity, 5);
  assert.deepEqual((await mergeList(5)).map((m) => [m.id, m.keepId, m.by, m.headline, m.into]), [['ev_b', 'ev_a', 'model', 'Ferry capsizes near Lagos port', 'Ferry sinks off Lagos']]);

  const back = await store.undoMerge('ev_b');
  assert.equal(back.id, 'ev_b');
  assert.deepEqual(plain(store.events.get('ev_a')), beforeA);
  assert.deepEqual(plain(store.events.get('ev_b')), beforeB);
  assert.equal(memoryTables.events.has('ev_b'), true);
  assert.equal((await mergeList(5)).length, 0);
  // Near-identical headlines would join them again within two minutes.
  store.events.get('ev_b').headline = a.headline;
  assert.equal(store.mergeDuplicates(), 0);
});

test('undo keeps what arrived after the merge', async () => {
  const a = event('ev_c', 'Mine collapses in Bolivia', 60), b = event('ev_d', 'Quarry collapses in Peru', 30);
  store.upsertEvent(a); store.upsertEvent(b);
  store.mergeEvents(a, b);
  store.addSourceToEvent(a, { sourceId: 'late', source: 'late', title: 'Bolivia mine: 26 rescued', url: 'https://example.org/late', ts: at(1), trust: 3 }, { headline: '26 rescued from Bolivian mine', summary: 'x' });
  await store.undoMerge('ev_d');
  assert.equal(a.headline, '26 rescued from Bolivian mine');
  assert.deepEqual(a.sources.map((s) => s.sourceId), ['s-ev_c', 'late']);
  assert.equal(a.sourceCount, 2);
});

test('undo reaches through a second merge', async () => {
  const a = event('ev_e', 'Flood in Accra', 90), b = event('ev_f', 'Accra under water', 60), c = event('ev_g', 'Kumasi market burns', 30);
  for (const e of [a, b, c]) store.upsertEvent(e);
  store.mergeEvents(b, c); store.mergeEvents(a, b);
  await store.undoMerge('ev_g');
  assert.deepEqual(a.sources.map((s) => s.sourceId), ['s-ev_e', 's-ev_f']);
  assert.equal(a.headline, 'Accra under water');
  assert.ok(store.events.has('ev_g'));
  assert.equal(await store.undoMerge('ev_nothing'), null);
});

test('a failed save keeps the merged event\'s row and the record for the next try', async () => {
  const a = event('ev_h', 'Train derails in Pune', 60), b = event('ev_i', 'Pune train off the rails', 30);
  store.upsertEvent(a); store.upsertEvent(b);
  await store.flush({ force: true });
  const set = memoryTables.merges.set;
  memoryTables.merges.set = () => { throw new Error('disk full'); };
  store.mergeEvents(a, b);
  await store.flush({ force: true });
  assert.equal(memoryTables.merges.has('ev_i'), false);
  assert.equal(memoryTables.events.has('ev_i'), true); // not deleted without its record
  memoryTables.merges.set = set;
  await store.flush({ force: true });
  assert.equal(memoryTables.merges.has('ev_i'), true);
  assert.equal(memoryTables.events.has('ev_i'), false);
});

test('a merge made while a save is running takes the kept event along with the delete', async () => {
  const a = event('ev_j', 'Dam bursts in Kano', 60), b = event('ev_k', 'Kano dam breaks', 30);
  store.upsertEvent(a); store.upsertEvent(b);
  await store.flush({ force: true });
  const { events } = memoryTables, set = events.set;
  const other = event('ev_l', 'Bridge falls in Jos', 10);
  store.upsertEvent(other);
  events.set = function (id, row) { events.set = set; store.mergeEvents(a, b); return set.call(this, id, row); };
  const deleted = events.delete; let keptThen = 0;
  events.delete = function (id) { if (id === 'ev_k') { const row = events.get('ev_j'); keptThen = (row.data || JSON.parse(row.json)).sources.length; } return deleted.call(this, id); };
  await store.flush({ force: true });
  delete events.set; delete events.delete;
  assert.equal(events.has('ev_k'), false);
  assert.equal(keptThen, 2, 'the kept row had both sources when the other one went');
});
