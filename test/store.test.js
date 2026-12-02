// The store reads data/ under the working directory, so the tests run from an empty temp folder.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'newsmap-test-'));
process.chdir(tmp);
process.env.ANTHROPIC_API_KEY = '';
process.env.MAX_AGE_HOURS = '72';
let store, searchArchive;
before(async () => { ({ store, searchArchive } = await import('../server/store.js')); });

const ev = (id, headline, over = {}) => ({
  id, headline, summary: '', category: 'conflict', severity: 3, score: 70, lat: 49.99, lon: 36.23, place: 'Kharkiv', country: 'Ukraine', countryCode: 'UA', precision: 'city',
  firstSeen: new Date().toISOString(), lastUpdate: new Date().toISOString(), lastSeen: new Date().toISOString(), status: 'new', maxTrust: 2, sourceCount: 1,
  sources: [{ sourceId: 's1', name: 'Outlet', title: headline, url: `https://x/${id}`, ts: new Date().toISOString(), trust: 2 }], updates: [], ...over,
});

test('failed state-file replacement keeps changes pending and retries without crashing', (t) => {
  store.dirty = true;
  const rename = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('temporary filesystem failure'), { code: 'ENOENT' }); });
  assert.doesNotThrow(() => store.flush());
  assert.equal(store.dirty, true);
  rename.mock.restore();
  store.flush();
  assert.equal(store.dirty, false);
  assert.ok(fs.existsSync(path.join(tmp, 'data', 'state.json')));
});

test('two outlets wording one strike differently are duplicate candidates; a different city is not', () => {
  store.events.clear();
  store.upsertEvent(ev('a', 'Russian missile strike kills 12 in Kharkiv apartment block'));
  store.upsertEvent(ev('b', 'Kharkiv: 12 dead after Russian missile hits apartment block', { sources: [{ sourceId: 's2', name: 'Other', title: 'Missile strike on Kharkiv apartment block leaves 12 dead', url: 'https://y/b', ts: new Date().toISOString(), trust: 2 }] }));
  store.upsertEvent(ev('c', 'Drone attack on Odesa port injures 3', { place: 'Odesa', lat: 46.48, lon: 30.72 }));
  const pairs = store.duplicateCandidates(0.3, Infinity, 12);
  const ids = pairs.map((p) => [p.a.id, p.b.id].sort().join('-'));
  assert.ok(ids.includes('a-b'), `a-b expected in ${ids}`);
  assert.ok(!ids.includes('a-c') && !ids.includes('b-c'), `odesa must not pair: ${ids}`);
});

test('mergeEvents folds sources and keeps the timeline, and the local safety net merges near-identical headlines', () => {
  store.events.clear();
  const a = store.upsertEvent(ev('a', 'Russian missile strike kills 12 in Kharkiv apartment block'));
  const b = store.upsertEvent(ev('b', 'Russian missile strike kills 12 in Kharkiv apartment block, mayor says', { maxTrust: 3, sources: [{ sourceId: 's2', name: 'Other', title: 'Russian missile strike kills 12 in Kharkiv apartment block, mayor says', url: 'https://y/b', ts: new Date().toISOString(), trust: 3 }] }));
  assert.equal(store.mergeDuplicates(), 1);
  assert.equal(store.events.size, 1);
  const keep = store.events.get('a');
  assert.equal(keep.sourceCount, 2);
  assert.equal(keep.maxTrust, 3);
  assert.equal(keep.status, 'confirmed');
  assert.ok(keep.updates.some((u) => u.headline === b.headline) || keep.headline === b.headline);
  void a;
});

test('attaching a source bumps lastSeen but not lastUpdate; a new headline bumps both', () => {
  store.events.clear();
  const old = new Date(Date.now() - 6 * 3600_000).toISOString();
  const e = store.upsertEvent(ev('a', 'Bridge collapses in Genoa', { firstSeen: old, lastUpdate: old, lastSeen: old }));
  store.addSourceToEvent(e, { sourceId: 's9', source: 'Wire', title: 'Genoa bridge collapse', url: 'https://w/1', ts: new Date().toISOString(), trust: 3 });
  assert.equal(e.lastUpdate, old);
  assert.ok(Date.parse(e.lastSeen) > Date.parse(old));
  store.addSourceToEvent(e, { sourceId: 's10', source: 'Wire2', title: 'Death toll rises to 30 in Genoa bridge collapse', url: 'https://w/2', ts: new Date().toISOString(), trust: 3 }, { headline: 'Death toll rises to 30 in Genoa bridge collapse', summary: '' });
  assert.ok(Date.parse(e.lastUpdate) > Date.parse(old));
  assert.equal(e.headline, 'Death toll rises to 30 in Genoa bridge collapse');
  assert.equal(e.updates.length, 1);
});

test('an article older than the event\'s last development joins the timeline without taking the headline or the clock', () => {
  store.events.clear();
  const t = (h) => new Date(Date.now() - h * 3600_000).toISOString();
  const e = store.upsertEvent(ev('a', 'Death toll rises to 30 in Genoa bridge collapse', { firstSeen: t(8), lastUpdate: t(2), lastSeen: t(2) }));
  store.addSourceToEvent(e, { sourceId: 's9', source: 'Slow', title: 'Bridge falls in Genoa, several dead', url: 'https://w/3', ts: t(7), trust: 2 }, { headline: 'Bridge falls in Genoa, several dead', summary: '' });
  assert.equal(e.headline, 'Death toll rises to 30 in Genoa bridge collapse');
  assert.ok(Date.now() - Date.parse(e.lastUpdate) > 3600_000);
  assert.equal(e.updates.length, 1);
});

test('a story is settled a day after it started, and its live follow-up is found by the root id', () => {
  store.events.clear();
  const t = (h) => new Date(Date.now() - h * 3600_000).toISOString();
  const oldEv = store.upsertEvent(ev('root', 'Cartel boss captured in Sinaloa raid', { firstSeen: t(80), lastUpdate: t(70), lastSeen: t(1) }));
  const fresh = store.upsertEvent(ev('young', 'Protest in Lima turns violent', { firstSeen: t(3) }));
  assert.equal(store.isSettled(oldEv), true);
  assert.equal(store.isSettled(fresh), false);
  assert.equal(store.followUpOf('root'), null);
  store.upsertEvent(ev('f1', 'Seventeen civilians dead in violence after cartel boss capture', { firstSeen: t(9), followsUp: { id: 'root', headline: oldEv.headline } }));
  assert.equal(store.followUpOf('root'), null); // started more than six hours ago
  store.upsertEvent(ev('f2', 'Mexico will try cartel boss at home', { firstSeen: t(1), followsUp: { id: 'root', headline: oldEv.headline } }));
  assert.equal(store.followUpOf('root').id, 'f2');
});

test('pruned events land in the archive and can be searched by text and id', async () => {
  store.events.clear();
  const old = new Date(Date.now() - 100 * 3600_000).toISOString();
  store.upsertEvent(ev('old1', 'Cyclone makes landfall near Beira', { category: 'disaster', firstSeen: old, lastUpdate: old, lastSeen: old, place: 'Beira', country: 'Mozambique', countryCode: 'MZ' }));
  store.upsertEvent(ev('live1', 'Protest in Lima turns violent'));
  store.prune();
  assert.equal(store.events.size, 1);
  assert.ok(store.events.has('live1'));
  const hits = await searchArchive({ q: 'cyclone beira' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'old1');
  assert.equal(hits[0].archived, true);
  assert.equal((await searchArchive({ id: 'old1' })).length, 1);
  assert.equal((await searchArchive({ q: 'lima' })).length, 0);
  // Many at once: two run, a short queue waits, the rest are turned away rather than piling up.
  const burst = await Promise.allSettled(Array.from({ length: 40 }, () => searchArchive({ q: 'cyclone' })));
  assert.ok(burst.filter((r) => r.status === 'fulfilled').length >= 22);
  assert.ok(burst.some((r) => r.status === 'rejected' && r.reason.status === 503));
  assert.equal((await searchArchive({ id: 'old1' })).length, 1); // slots were all given back
});

test('source credit counts items that reached the map', () => {
  store.sourceHealth.clear();
  store.creditSource('feed-x'); store.creditSource('feed-x');
  assert.equal(store.sourceHealth.get('feed-x').shown, 2);
});
