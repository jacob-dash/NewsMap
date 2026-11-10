import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanDescription, shapeMedia } from '../server/anime.js';

test('cleanDescription strips AniList markup and the source credit', () => {
  assert.equal(cleanDescription('Line one.<br><br>Line <i>two</i> &amp; three.\n(Source: Crunchyroll)'), 'Line one.\n\nLine two & three.');
  assert.equal(cleanDescription(null), '');
});

test('shapeMedia prefers the English title and flattens studios and airing info', () => {
  const m = shapeMedia({
    id: 1, title: { romaji: 'Sousou no Frieren', english: 'Frieren: Beyond Journey’s End' }, format: 'TV', episodes: 28, season: 'FALL', seasonYear: 2023,
    coverImage: { large: 'l.jpg', extraLarge: 'xl.jpg', color: '#abc' }, studios: { nodes: [{ name: 'Madhouse' }] }, nextAiringEpisode: { episode: 5, airingAt: 1700000000 },
    description: 'x'.repeat(800), genres: ['Adventure'],
  });
  assert.equal(m.title, 'Frieren: Beyond Journey’s End');
  assert.equal(m.studio, 'Madhouse');
  assert.equal(m.season, 'Fall 2023');
  assert.deepEqual(m.next, { episode: 5, at: 1700000000 });
  assert.equal(m.coverLarge, 'xl.jpg');
  assert.equal(m.description.length, 701); // trimmed for the schedule payload, with an ellipsis
  assert.equal(m.relations, undefined); // only the full card carries relations
  assert.deepEqual(shapeMedia({ id: 2, title: {} }, { full: true }).relations, []);
});
