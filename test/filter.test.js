// The news filter: hidden topic/country tags on every event (server/tags.js, carried by the wire form) and the page's
// comma-list matcher (public/filter.js). Before 2026-12-12 the search box matched the raw text as one string, so
// "russia,ukraine" matched nothing and an event tagged only by place (a Kursk drone strike) did not match "russia".
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'newsmap-test-'));
process.chdir(tmp);
process.env.ANTHROPIC_API_KEY = '';
let eventTags, wire, listWire;
before(async () => {
  ({ eventTags } = await import('../server/tags.js'));
  ({ wire, listWire } = await import('../server/stream.js'));
});

// The page's matcher is a classic script (window.NewsFilter); run it in a bare context.
const filterSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'filter.js'), 'utf8');
const NewsFilter = (() => { const ctx = { window: {} }; vm.runInNewContext(filterSrc, ctx); return ctx.window.NewsFilter; })();

const ev = (id, headline, over = {}) => ({
  id, headline, summary: '', category: 'conflict', severity: 3, place: '', country: '', countryCode: '', precision: 'country',
  lastUpdate: new Date().toISOString(), sources: [{ name: 'Outlet', title: headline }], updates: [], ...over,
});

const events = [
  ev('kursk', 'Drone strike hits fuel depot', { place: 'Kursk', country: 'Russia', countryCode: 'RU', summary: 'Officials in Kursk region report a fire after the attack.' }),
  ev('kremlin', 'Peace talks offer rejected', { place: 'Brussels', country: 'Belgium', countryCode: 'BE', summary: 'NATO allies dismissed the Kremlin proposal on Ukraine.' }),
  ev('kyiv', 'Air raid alert across the capital', { place: 'Kyiv', country: 'Ukraine', countryCode: 'UA' }),
  ev('quake', 'Earthquake shakes coastal towns', { place: 'Sendai', country: 'Japan', countryCode: 'JP', category: 'disaster' }),
  ev('prussia', 'Museum opens Prussia exhibition', { place: 'Berlin', country: 'Germany', countryCode: 'DE', category: 'other' }),
  // Reported by an outlet whose name says "Russian": still not a Russia story.
  ev('outlet', 'Drone downed near Bushehr', { place: 'Bushehr', country: 'Iran', countryCode: 'IR', sources: [{ name: 'ParsToday Russian', title: 'Drone downed near Bushehr' }] }),
];

test('tags name the event country and every country, city or group the text involves', () => {
  const k = eventTags(events[0]);
  assert.equal(k.country, 'Russia');
  assert.ok(k.countries.includes('Russia'));
  const t = eventTags(events[1]);
  assert.equal(t.country, 'Belgium');
  assert.ok(t.countries.includes('Russia'), 'the Kremlin is Russia');
  assert.ok(t.countries.includes('Ukraine'));
  assert.ok(t.topics.includes('NATO'));
  assert.ok(!t.countries.includes('Belgium') || t.country === 'Belgium', 'NATO is a topic, not a Belgian tag');
  assert.ok(eventTags(events[3]).topics.includes('earthquake'));
  assert.deepEqual(eventTags(events[4]).countries, ['Germany'], 'Prussia is not Russia');
  // City names that are also words: "all-male cabinet" is not the Maldives, "kursk" in lower case is not a city mention.
  assert.deepEqual(eventTags(ev('m', 'Governor names all-male Cabinet', { country: 'Germany', countryCode: 'DE' })).countries, ['Germany']);
  assert.deepEqual(eventTags(ev('k', 'the kursk class submarine', { country: 'Norway', countryCode: 'NO' })).countries, ['Norway']);
});

test('every wire form carries the tags without changing the stored event', () => {
  const e = events[0];
  for (const w of [wire(e), listWire(e)]) assert.equal(w.tags.country, 'Russia');
  assert.equal(e.tags, undefined, 'tags are computed, not stored');
  const big = ev('big', 'Shelling near Kharkiv', { country: 'Ukraine', countryCode: 'UA', sources: Array.from({ length: 60 }, (_, i) => ({ name: 'o', title: `t${i}` })) });
  assert.ok(wire(big).partial && wire(big).tags.countries.includes('Ukraine'));
  // The public tier trims wire events it read from the database: the tags they came with are kept.
  assert.deepEqual(listWire({ ...big, tags: { country: 'X', countries: ['X'], topics: [] } }).tags.country, 'X');
});

test('the filter: one term, a comma list, and an empty filter', () => {
  const tagged = events.map((e) => wire(e));
  const ids = (q) => tagged.filter((e) => NewsFilter.matches(e, NewsFilter.terms(q))).map((e) => e.id).sort();
  assert.deepEqual(ids('russia'), ['kremlin', 'kursk']);
  assert.deepEqual(ids('Russia'), ['kremlin', 'kursk']);
  assert.deepEqual(ids('russia,ukraine'), ['kremlin', 'kursk', 'kyiv']);
  assert.deepEqual(ids(' russia , ukraine ,'), ['kremlin', 'kursk', 'kyiv']);
  assert.deepEqual(ids('earthquake'), ['quake']);
  assert.deepEqual(ids(''), tagged.map((e) => e.id).sort());
  assert.deepEqual(ids(' , '), tagged.map((e) => e.id).sort());
  assert.deepEqual([...NewsFilter.terms('russia,ukraine')], ['russia', 'ukraine']);
});
