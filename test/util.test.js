import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokens, jaccard, canonicalUrl, stripHtml, haversineKm } from '../server/util.js';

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
