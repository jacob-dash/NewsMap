import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

// scripts/anime-add.mjs puts a show on the list as Watching through the server's own routes, and the list answer
// carries the write count (version) the anime page compares with /api/anime/now, so a page that loaded the list
// before the add fetches it again. Run against the real routes and a fake AniList.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newsmap-anime-add-'));
process.chdir(dir);
fs.mkdirSync('data');
fs.writeFileSync('data/anilist.json', JSON.stringify({ accessToken: 't', user: { id: 7, name: 'x' } }));
const anime = await import('../server/anime.js');
const { animeRoutes } = await import('../server/routes/anime.js');
const { addWatching, caller, pick } = await import('../scripts/anime-add.mjs');

const CATALOGUE = [
  { id: 101, title: { english: 'Kingdom', romaji: 'Kingdom' }, episodes: 38, format: 'TV', coverImage: {}, status: 'FINISHED' },
  { id: 102, title: { english: 'Kingdom Season 2', romaji: 'Kingdom 2' }, episodes: 39, format: 'TV', coverImage: {}, status: 'FINISHED' },
  { id: 103, title: { english: 'How a Realist Hero Rebuilt the Kingdom', romaji: 'Genjitsu Shugi Yuusha' }, episodes: 13, format: 'TV', coverImage: {}, status: 'FINISHED' },
  { id: 201, title: { english: 'Test Show: The Sequel', romaji: 'Tesuto 2' }, episodes: 12, format: 'TV', coverImage: {}, status: 'RELEASING' },
];
const entries = [{ id: 1, status: 'PLANNING', progress: 0, media: CATALOGUE[2] }]; // the account's list on the fake AniList
const saves = [];
anime._setFetch(async (_url, opts) => {
  const { query, variables } = JSON.parse(opts.body);
  let data;
  if (query.includes('SaveMediaListEntry')) {
    saves.push(variables);
    let e = entries.find((x) => x.media.id === variables.mediaId);
    if (!e) { e = { id: 50 + entries.length, status: 'PLANNING', progress: 0, media: CATALOGUE.find((m) => m.id === variables.mediaId) }; entries.push(e); }
    if (variables.status) e.status = variables.status;
    data = { SaveMediaListEntry: { id: e.id, status: e.status, progress: e.progress } };
  } else if (query.includes('MediaListCollection')) {
    const by = new Map(); for (const e of entries) by.set(e.status, [...(by.get(e.status) || []), { ...e }]);
    data = { MediaListCollection: { lists: [...by].map(([status, es]) => ({ name: status, status, entries: es })) } };
  } else if (query.includes('media(search')) {
    const q = variables.q.toLowerCase();
    data = { Page: { media: CATALOGUE.filter((m) => `${m.title.english} ${m.title.romaji}`.toLowerCase().includes(q)) } };
  } else if (query.includes('Media(id')) {
    const m = CATALOGUE.find((x) => x.id === variables.id);
    if (!m) return new Response(JSON.stringify({ errors: [{ message: 'Not Found.' }] }), { status: 404 });
    data = { Media: m };
  }
  return new Response(JSON.stringify({ data }), { status: 200 });
});

const app = express();
app.use(express.json());
animeRoutes(app);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const call = caller(`http://127.0.0.1:${server.address().port}`);
test.after(() => server.close());
const watching = async () => ((await call('GET', '/api/anime/list')).json.lists.find((l) => l.status === 'CURRENT')?.entries || []).map((e) => e.id);

test('a title that is not in doubt is added as Watching and the list shows it', async () => {
  const before = (await call('GET', '/api/anime/list')).json;
  assert.equal(typeof before.version, 'number', 'the list answer says which write count it is from');
  assert.deepEqual(await watching(), []);
  const r = await addWatching({ call, title: 'test show: the sequel' });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.saved, true);
  assert.deepEqual(saves.at(-1), { mediaId: 201, status: 'CURRENT' });
  assert.deepEqual(await watching(), [201], 'the list the page reads has it under Watching');
  // What the page does: /api/anime/now names a newer version than the list it holds, so it fetches the list again.
  const now = (await call('GET', '/api/anime/now')).json, after = (await call('GET', '/api/anime/list')).json;
  assert.notEqual(now.listVersion, before.version, 'a page holding the old list is told it is stale');
  assert.equal(after.version, now.listVersion, 'and the list it then fetches is current');
});

test('a title in doubt saves nothing and lists the choices with their ids', async () => {
  const n = saves.length;
  const r = await addWatching({ call, title: 'king' });
  assert.equal(r.code, 2);
  assert.match(r.text, /AniList id 101/); assert.match(r.text, /AniList id 102/);
  assert.equal(saves.length, n);
  assert.equal(pick([{ id: 1, title: 'Kingdom' }, { id: 2, title: 'Kingdom Season 2' }], ' kingdom ')?.id, 1, 'the exact title wins');
  assert.equal(pick([{ id: 1, title: 'A' }, { id: 2, title: 'B' }], 'c'), null);
});

test('a show already on the list is only moved when asked for by id; Watching stays as it is', async () => {
  const n = saves.length;
  const held = await addWatching({ call, title: 'How a Realist Hero Rebuilt the Kingdom' });
  assert.equal(held.code, 2); assert.match(held.text, /--id 103/);
  assert.equal((await addWatching({ call, mediaId: 103, dryRun: true })).saved, false);
  assert.equal(saves.length, n, 'neither a title match nor a dry run moves it');
  const moved = await addWatching({ call, mediaId: 103 });
  assert.equal(moved.code, 0); assert.match(moved.text, /from Planning to Watching/);
  assert.equal((await addWatching({ call, mediaId: 103 })).saved, false, 'already Watching: nothing to do');
  assert.equal(saves.length, n + 1);
  assert.deepEqual((await watching()).sort(), [103, 201]);
});

test('bad input and unknown ids save nothing', async () => {
  const n = saves.length;
  assert.equal((await addWatching({ call, title: '' })).code, 1);
  assert.equal((await addWatching({ call, mediaId: NaN })).code, 1);
  assert.equal((await addWatching({ call, mediaId: 999 })).code, 1);
  assert.equal((await addWatching({ call, title: 'no such show at all' })).code, 1);
  await assert.rejects(addWatching({ call: caller('http://127.0.0.1:1'), title: 'Kingdom' }), /not running/);
  assert.equal(saves.length, n);
});
