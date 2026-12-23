// The archive search against a real PostgreSQL. Skipped unless NEWSMAP_TEST_DATABASE_URL names a scratch database: it
// empties that database's archive table. The other tests run on the in-memory store, which has no word index.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const url = process.env.NEWSMAP_TEST_DATABASE_URL;
test('archive search: every word first, then the nearest events', { skip: !url }, async () => {
  assert.match(new URL(url).pathname, /test/, 'a database with "test" in its name');
  delete process.env.NEWSMAP_STORE;
  process.env.NEWSMAP_DATABASE_URL = url;
  const { archiveSearch, archiveHay } = await import('../server/pg/state.js');
  const { getPool } = await import('../server/pg/conn.js');
  const pool = getPool();
  try {
    await pool.query('DROP TABLE IF EXISTS archive');
    await pool.query('CREATE TABLE archive (id text PRIMARY KEY, day date NOT NULL, archived_ms bigint NOT NULL, hay text NOT NULL, data jsonb NOT NULL)');
    const add = async (id, day, headline) => pool.query('INSERT INTO archive VALUES ($1, $2, 0, $3, $4)', [id, day, archiveHay({ headline }), { id, headline }]);
    await add('typed', '2026-12-01', 'Refinery hit by drones in Samara');
    await add('forms', '2026-12-03', 'Drone hits oil refineries near Ufa');
    await add('half', '2026-12-02', 'Concert hit by rain');
    for (let i = 0; i < 30; i++) await add(`x${i}`, '2026-12-05', `Parliament vote number ${i}`);
    const ids = async (q) => (await archiveSearch(q)).map((e) => e.id);

    assert.deepEqual(await ids({ q: 'refinery drones' }), ['typed'], 'without the index: as before');
    await pool.query(fs.readFileSync(new URL('../server/pg/migrations/003_archive_words.sql', import.meta.url), 'utf8'));
    assert.deepEqual(await ids({ q: 'refinery drones' }), ['typed', 'forms'], 'the words as typed come first, though older');
    assert.deepEqual(await ids({ q: 'refinery drones', from: '2026-12-02' }), ['forms'], 'the day range holds for both');
    assert.deepEqual(await ids({ q: 'refinery drones', limit: 1 }), ['typed']);
    assert.deepEqual(await ids({ q: 'refinery, concert' }), ['half', 'typed'], 'alternatives stay exact');
    assert.deepEqual(await ids({ q: 'zebra' }), []);
    for (const q of ["o'brien \\ 'x' & | ! ( :*", '\\', "''", 'the', '\0', '%_']) assert.ok(Array.isArray(await archiveSearch({ q })), q);
    assert.equal((await archiveSearch({})).length, 33);
  } finally { await pool.end(); }
});
