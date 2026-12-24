// What the local model's desk wants to attach to an event is asked about a second time before it happens (triage.js,
// "Attach check"), and a shortlisted title in another language is translated before the desk sees it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../server/config.js';
import { store } from '../server/store.js';
import { holdAttaches, attachCheck, readyForDesk, sameCountry } from '../server/triage.js';

config.sphere.enabled = true;
store.translateEvent = () => {};
const now = Date.now(), iso = new Date(now).toISOString();
const event = (id, headline, more = {}) => ({ id, headline, summary: '', category: 'disaster', severity: 3, score: 70, place: 'Havana', countryCode: 'CU', lat: 23.1, lon: -82.4, precision: 'city', firstSeen: iso, lastSeen: iso, lastUpdate: iso, sources: [{ sourceId: 'x', name: 'X', title: headline, url: `https://x/${id}`, ts: iso }], sourceCount: 1, updates: [], ...more });
const item = (id, title) => ({ id, title, text: '', url: `https://y/${id}`, source: `S${id}`, sourceId: `s${id}`, trust: 2, tier: 2, ts: iso, qAt: now });
const verdict = (id, event_id, more = {}) => ({ id, newsworthy: true, score: 70, severity: 3, category: 'disaster', headline: `Headline of ${id} about something new`, summary: '', event_id, is_duplicate: false, location: { name: 'Havana', country: 'CU', lat: 23.1, lon: -82.4, precision: 'city' }, model: 'm', ...more });
const reset = () => { store.events.clear(); store.candidates = []; store.events.set('ev_a', event('ev_a', 'Hotel fire in Havana kills two')); };

test('attaches wait among the candidates, the rest of the answer goes on', () => {
  reset();
  const batch = [item('1', 'Hotel burns'), item('2', 'Quake somewhere'), item('3', 'Hotel burns, more')];
  const [rest] = holdAttaches(batch, [verdict('1', 'ev_a'), verdict('2', null), verdict('3', '1')]);
  assert.deepEqual(rest.map((i) => i.id), ['2']);
  assert.deepEqual(store.candidates.map((i) => [i.id, i.verdict.r.event_id]), [['1', 'ev_a'], ['3', 'ev_a']], 'one that joins another item joins its event');
  assert.equal(store.candidates.some((i) => readyForDesk(i)), false, 'the desk does not take them again');
});
test('a confirmed attach joins the event, a refused one becomes its own', async () => {
  reset();
  holdAttaches([item('1', 'Hotel burns in Havana'), item('2', 'Bakery burns in Matanzas')], [verdict('1', 'ev_a'), verdict('2', 'ev_a')]);
  let asked = 0;
  await attachCheck(Date.now(), async () => { asked++; return new Set(); });
  assert.equal(asked, 0, 'two wait for more, or three minutes');
  await attachCheck(Date.now() + 200_000, async (pairs, stage) => { assert.equal(stage, 'attach'); assert.equal(pairs[0].a.headline, 'Hotel burns in Havana'); return new Set([0]); });
  assert.equal(store.candidates.length, 0);
  assert.equal(store.events.get('ev_a').sources.length, 2);
  assert.equal(store.events.size, 2);
});
test('a refused duplicate has no headline yet: the desk writes one, once, without that event on offer', async () => {
  reset();
  const dup = () => verdict('1', 'ev_a', { headline: '', is_duplicate: true, location: undefined });
  const it = item('1', 'Bakery burns');
  holdAttaches([it], [dup()]);
  await attachCheck(Date.now() + 200_000, async () => new Set());
  assert.equal(store.candidates[0].not, 'ev_a');
  assert.equal(readyForDesk(store.candidates[0]), true);
  store.candidates = [];
  holdAttaches([it], [dup()]);
  await attachCheck(Date.now() + 200_000, async () => new Set());
  assert.equal(store.candidates.length, 0);
  assert.equal(store.events.size, 1);
});
test('no answer: they wait, and after three the desk\'s word stands', async () => {
  reset();
  holdAttaches([item('1', 'Hotel burns')], [verdict('1', 'ev_a')]);
  for (let i = 0; i < 2; i++) await attachCheck(Date.now() + 200_000, async () => null);
  assert.equal(store.candidates.length, 1);
  await attachCheck(Date.now() + 200_000, async () => null);
  assert.equal(store.events.get('ev_a').sources.length, 2);
});
test('the event has gone meanwhile: the item goes back to the desk', async () => {
  reset();
  holdAttaches([item('1', 'Hotel burns')], [verdict('1', 'ev_a')]);
  store.events.clear();
  await attachCheck(Date.now(), async () => { throw new Error('not asked'); });
  assert.equal(store.candidates[0].verdict, undefined);
});
test('the desk waits a few minutes for the English title of a foreign headline', () => {
  assert.equal(readyForDesk({ title: 'Hotel fire', lang: 'en', qAt: now }, now), true);
  assert.equal(readyForDesk({ title: 'Пожар в гостинице', lang: 'ru', qAt: now }, now), false);
  assert.equal(readyForDesk({ title: 'Пожар в гостинице', lang: 'ru', en: 'Hotel fire', qAt: now }, now), true);
  assert.equal(readyForDesk({ title: 'Пожар в гостинице', lang: 'ru', qAt: now - 200_000 }, now), true);
  assert.equal(sameCountry('x', event('e', 'y')), true);
});
test('a refused attach does not come back through the headline the desk took from that event', async () => {
  reset();
  holdAttaches([item('1', 'Bakery burns')], [verdict('1', 'ev_a', { headline: 'Hotel fire in Havana kills two' })]);
  await attachCheck(Date.now() + 200_000, async () => new Set());
  assert.equal(store.events.get('ev_a').sources.length, 1);
  assert.equal(store.events.size, 2);
});
test('an event merged away while the model was asked: the item goes back to the desk', async () => {
  reset();
  holdAttaches([item('1', 'Hotel burns')], [verdict('1', 'ev_a', { headline: '', is_duplicate: true, location: undefined })]);
  await attachCheck(Date.now() + 200_000, async () => { store.events.delete('ev_a'); return new Set([0]); });
  assert.equal(store.events.size, 0);
  assert.equal(store.candidates.length, 1);
  await attachCheck();
  assert.equal(readyForDesk(store.candidates[0]), true);
});
