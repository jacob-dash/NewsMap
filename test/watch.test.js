import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTitle, parseFileName, parseUrl, similarity } from '../server/watch.js';

test('parseTitle reads episode pages from common streaming sites', () => {
  assert.deepEqual(parseTitle('Watch Frieren: Beyond Journey’s End Episode 5 English Sub/Dub online Free on HiAnime.to — LibreWolf'), { title: 'Frieren: Beyond Journey’s End', episode: 5, season: null });
  assert.deepEqual(parseTitle('Sousou no Frieren Episode 12 English Subbed at Gogoanime - Mozilla Firefox'), { title: 'Sousou no Frieren', episode: 12, season: null });
  assert.deepEqual(parseTitle('Frieren: Beyond Journey’s End Episode 3 - Watch Anime Online Free on AnimeKai — LibreWolf'), { title: 'Frieren: Beyond Journey’s End', episode: 3, season: null });
  assert.deepEqual(parseTitle('Watch Blue Box Season 2 Episode 4 - Crunchyroll - Google Chrome'), { title: 'Blue Box', episode: 4, season: 2 });
  assert.deepEqual(parseTitle('Dandadan | Ep 7 | AniWave — LibreWolf'), { title: 'Dandadan', episode: 7, season: null });
  assert.deepEqual(parseTitle('Frieren - Episode 2 - 0neko and 1 more page - Personal - Microsoft Edge'), { title: 'Frieren', episode: 2, season: null });
});

test('parseTitle ignores ordinary tabs', () => {
  assert.equal(parseTitle('Weird things guys do #lo3tus - YouTube — LibreWolf'), null);
  assert.equal(parseTitle('New Tab — LibreWolf'), null);
  assert.equal(parseTitle('News — LibreWolf'), null);
  assert.equal(parseTitle('iPhone 17 review: 2 weeks later — LibreWolf'), null);
});

test('parseFileName handles fansub names in players', () => {
  assert.deepEqual(parseTitle('[SubsPlease] Sousou no Frieren - 05 (1080p) [A1B2C3D4].mkv - mpv', 'mpv'), { title: 'Sousou no Frieren', episode: 5, season: null });
  assert.deepEqual(parseFileName('Blue.Box.S02E04.1080p.WEB.x264.mkv'.replace(/\./g, ' ') + '.mkv'), { title: 'Blue Box', episode: 4, season: 2 });
  assert.deepEqual(parseTitle('[Erai-raws] Dandadan 2nd Season - 03 [1080p][Multiple Subtitle].mkv - VLC media player', 'vlc'), { title: 'Dandadan 2nd Season', episode: 3, season: null });
});

test('parseUrl reads 0neko (AniList id) and generic slug URLs', () => {
  assert.deepEqual(parseUrl('https://0neko.cc/#/watch/180136/19'), { site: '0neko', anilistId: 180136, episode: 19 });
  assert.deepEqual(parseUrl('https://hianime.to/watch/frieren-beyond-journeys-end-18542?ep=5'), { title: 'frieren beyond journeys end', episode: 5, season: null });
  assert.deepEqual(parseUrl('https://gogoanime.example/sousou-no-frieren-episode-12'), { title: 'sousou no frieren', episode: 12, season: null });
  assert.equal(parseUrl('https://www.youtube.com/watch?v=abc123'), null);
  assert.equal(parseUrl('https://0neko.cc/#/home'), null);
});

test('player window titles (the "[Window Video]" prefix) still parse', () => {
  assert.deepEqual(parseTitle('[Window Video] Sousou no Frieren: Episode 5 — LibreWolf'), { title: 'Sousou no Frieren', episode: 5, season: null });
});

test('parseUrl reads AnimeViewer show and watch addresses', () => {
  assert.deepEqual(parseUrl('https://anime.spherein.space/show/209219?ep=9'), { site: 'animeviewer', anilistId: 209219, episode: 9 });
  assert.deepEqual(parseUrl('http://127.0.0.1:8796/show/209219?dub=1&ep=12'), { site: 'animeviewer', anilistId: 209219, episode: 12 });
  assert.deepEqual(parseUrl('https://anime.spherein.space/watch?url=https%3A%2F%2Fx%2Fy&name=Frieren&ep=3'), { site: 'animeviewer', title: 'Frieren', episode: 3, season: null });
  assert.equal(parseUrl('https://anime.spherein.space/show/195539'), null);
  assert.equal(parseUrl('https://anime.spherein.space/calendar'), null);
});

test('similarity understands seasons, articles and punctuation', () => {
  assert.equal(similarity('Frieren: Beyond Journey’s End', 'Frieren: Beyond Journey\'s End'), 1);
  assert.ok(similarity('Sousou no Frieren', 'Sousou no Frieren') === 1);
  assert.ok(similarity('Dandadan 2nd Season', 'Dandadan Season 2') === 1);
  assert.ok(similarity('Dandadan season 2', 'DAN DA DAN 2nd Season') >= 0.8);
  assert.ok(similarity('Frieren', 'Frieren: Beyond Journey’s End') < 0.8, 'a bare word must not match a long title outright');
  assert.ok(similarity('Blue Box', 'Blue Lock') < 0.8);
});
