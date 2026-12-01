import { test } from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';
import { tokens, jaccard, canonicalUrl, stripHtml, haversineKm, detach, detachStrings } from '../server/util.js';

test('tokens drops stop words, punctuation and short words', () => {
  const t = tokens('The BREAKING news: Russia strikes Kharkiv, 12 dead!');
  assert.deepEqual([...t].sort(), ['dead', 'kharkiv', 'russia', 'strikes']);
});

test('jaccard is 1 for identical sets and 0 for disjoint ones', () => {
  assert.equal(jaccard(tokens('a b c strike kharkiv'), tokens('strike kharkiv')), 1);
  assert.equal(jaccard(tokens('flood in Lagos'), tokens('election in Paris')), 0);
});

test('canonicalUrl strips tracking parameters, www and trailing slash', () => {
  assert.equal(canonicalUrl('https://www.example.com/a/?utm_source=x&id=2#frag'), 'https://example.com/a/?id=2');
  assert.equal(canonicalUrl('https://example.com/a/'), 'https://example.com/a');
});

test('stripHtml flattens tags and entities', () => {
  assert.equal(stripHtml('<p>Tom &amp; Jerry<br>say &quot;hi&quot;</p>'), 'Tom & Jerry say "hi"');
});

test('haversine: Paris to London is about 340 km', () => {
  const d = haversineKm(48.8566, 2.3522, 51.5074, -0.1278);
  assert.ok(d > 330 && d < 350, String(d));
});

test('detach copies a string out of the larger one it was cut from', () => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  const used = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
  const page = (n) => `<rss>${'filler text '.repeat(80_000)}<link>https://example.com/news/${n}/a-long-enough-article-path</link></rss>`; // about 1 MB
  const link = (n) => page(n).match(/<link>([^<]+)/)[1];
  const base = used();
  const kept = [];
  for (let n = 0; n < 40; n++) kept.push(link(n));
  const pinned = used() - base;
  for (let n = 0; n < 40; n++) kept[n] = detach(link(n));
  const copied = used() - base;
  assert.equal(kept[7], 'https://example.com/news/7/a-long-enough-article-path');
  assert.ok(pinned > 20e6, `a cut-out link should hold its page (${pinned} bytes); if not, detach() is no longer needed`);
  assert.ok(copied < 4e6, `copies should not hold their pages (${copied} bytes)`);
});

test('detach keeps the text exactly, and detachStrings covers nested objects', () => {
  for (const s of ['short', 'Появились кадры последствий взрыва', '速報:東京で大規模な停電が発生しました', 'broken � pair, long enough']) assert.equal(detach(s), s);
  assert.equal(detach(null), null);
  const item = { title: 'A headline that is long enough', n: 3, list: ['x'], direct: { place: 'Somewhere far away from here', lat: 1.5 } };
  assert.deepEqual(detachStrings(structuredClone(item)), item);
});
