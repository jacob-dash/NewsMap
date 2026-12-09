import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// anime.js is the one AniList client on the PC: AnimeViewer's player, the watch detector and the calendar all mark
// episodes through markWatched, and every request passes one gate. These run against a fake AniList.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newsmap-anime-'));
process.chdir(dir);
fs.mkdirSync('data');
fs.writeFileSync('data/anilist.json', JSON.stringify({ accessToken: 't', user: { id: 7, name: 'x' } }));
const anime = await import('../server/anime.js');

const media = (id, episodes) => ({ id, title: { english: `Show ${id}` }, episodes, format: 'TV', coverImage: {}, status: 'RELEASING' });
function fakeAniList(state) {
  const calls = [];
  anime._setFetch(async (_url, opts) => {
    const { query, variables } = JSON.parse(opts.body);
    calls.push(query.trim().split(/[\s({]/)[0] + (query.includes('SaveMediaListEntry') ? ':save' : query.includes('MediaListCollection') ? ':list' : ''));
    const headers = new Headers(state.headers || {});
    if (state.limitOnce) { state.limitOnce = false; return new Response('{}', { status: 429, headers: { 'retry-after': '1' } }); }
    let data;
    if (query.includes('SaveMediaListEntry')) {
      const e = state.entries.find((x) => x.media.id === variables.mediaId);
      if (e) { e.progress = variables.progress; if (variables.status) e.status = variables.status; } else state.entries.push({ id: 99, status: variables.status, progress: variables.progress, media: media(variables.mediaId, 12) });
      data = { SaveMediaListEntry: { id: 1, progress: variables.progress, status: variables.status || e.status } };
    } else if (query.includes('MediaListCollection')) {
      data = { MediaListCollection: { lists: [{ name: 'Watching', status: 'CURRENT', entries: state.entries.map((e) => ({ ...e })) }] } };
    } else if (query.includes('Media(id')) data = { Media: media(variables.id, 12) };
    return new Response(JSON.stringify({ data }), { status: 200, headers });
  });
  return calls;
}

test('two apps marking the same episode write to AniList once', async () => {
  const state = { entries: [{ id: 1, status: 'CURRENT', progress: 3, media: media(10, 12) }] };
  const calls = fakeAniList(state);
  const [a, b] = await Promise.all([anime.markWatched(10, 4), anime.markWatched(10, 4)]);
  assert.equal(a.changed, true);
  assert.equal(b.changed, false, 'the second report sees the first one in the shared list');
  assert.equal(calls.filter((c) => c.endsWith(':save')).length, 1);
  assert.equal(calls.filter((c) => c.endsWith(':list')).length, 1, 'the list is patched in place, not fetched again');
  assert.equal((await anime.markWatched(10, 2)).changed, false, 'progress never goes down');
});

test('the last episode completes the show, and a new show becomes Watching', async () => {
  const state = { entries: [{ id: 1, status: 'CURRENT', progress: 11, media: media(20, 12) }] };
  fakeAniList(state);
  await anime.getLists({ force: true });
  assert.equal((await anime.markWatched(20, 12)).status, 'COMPLETED');
  const fresh = await anime.markWatched(30, 1);
  assert.equal(fresh.changed, true);
  assert.equal(fresh.status, 'CURRENT');
  assert.equal(fresh.listed, false);
});

test('a 429 pauses every caller and is retried once', async () => {
  const state = { entries: [], limitOnce: true };
  const calls = fakeAniList(state);
  const t = Date.now();
  const m = await anime.getMedia(555);
  assert.equal(m.id, 555);
  assert.ok(Date.now() - t >= 900, 'waited for Retry-After');
  assert.equal(calls.length, 2);
  assert.equal(anime._gate.limited >= 1, true);
});

test('bad input is refused before AniList is asked', async () => {
  await assert.rejects(anime.markWatched(0, 1), { status: 400 });
  await assert.rejects(anime.markWatched(5, 0), { status: 400 });
  await assert.rejects(anime.markWatched(5, 1.5), { status: 400 });
});
