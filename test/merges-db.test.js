// The merge log against a real PostgreSQL (migration 004 and the ops in server/pg/state.js). Skipped unless
// NEWSMAP_TEST_DATABASE_URL names a scratch database: it empties that database's events and merges tables.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const url = process.env.NEWSMAP_TEST_DATABASE_URL;
test('a merge record and the delete it describes go together; the log lists and gives back', { skip: !url }, async () => {
  assert.match(new URL(url).pathname, /test/, 'a database with "test" in its name');
  delete process.env.NEWSMAP_STORE;
  process.env.NEWSMAP_DATABASE_URL = url;
  const { getPool } = await import('../server/pg/conn.js');
  const { applyOps, mergeList, mergeGet } = await import('../server/pg/state.js');
  const pool = getPool();
  const run = async (ops) => { const c = await pool.connect(); try { await c.query('BEGIN'); await applyOps(c, ops); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } };
  const ids = async () => (await pool.query('SELECT id FROM events ORDER BY id')).rows.map((r) => r.id);
  try {
    await pool.query('DROP TABLE IF EXISTS merges; DROP TABLE IF EXISTS events; CREATE TABLE events (id text PRIMARY KEY, last_seen_ms bigint NOT NULL, data jsonb NOT NULL)');
    const sql = fs.readFileSync(new URL('../server/pg/migrations/004_merges.sql', import.meta.url), 'utf8');
    await pool.query(sql); await pool.query(sql);
    const ev = (id) => ({ t: 'event', id, lastSeenMs: 1, json: JSON.stringify({ id }) });
    await run([ev('a'), ev('b')]);
    const merge = { t: 'merge', id: 'b', keepId: 'a', at: 5, by: 'model', headline: 'B \0', into: 'A', json: JSON.stringify({ drop: { id: 'b', headline: 'B' } }) };
    await assert.rejects(run([{ ...merge, at: 'x' }, { t: 'eventDel', id: 'b' }]));
    assert.deepEqual(await ids(), ['a', 'b'], 'neither');
    await run([merge, { t: 'eventDel', id: 'b' }]);
    assert.deepEqual(await ids(), ['a']);
    const [row] = await mergeList(5);
    assert.deepEqual([row.id, row.keepId, row.by, row.into, row.at], ['b', 'a', 'model', 'A', new Date(5).toISOString()]);
    assert.equal((await mergeGet('b')).data.drop.headline, 'B');
    await run([ev('b'), { t: 'mergeDel', id: 'b' }]);
    assert.deepEqual([await ids(), await mergeList(5)], [['a', 'b'], []]);
    await run([merge, { t: 'mergePrune', before: 6 }]);
    assert.equal((await mergeList(5)).length, 0);
  } finally { await pool.end(); }
});
