// The triage queues in a real PostgreSQL, through whole starts of the store: the old kv row carried over once, a crash,
// and back to the code from before. Skipped unless NEWSMAP_TEST_DATABASE_URL names a scratch database, which it empties.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const url = process.env.NEWSMAP_TEST_DATABASE_URL;
const storeUrl = new URL('../server/store.js', import.meta.url).href, stateUrl = new URL('../server/pg/state.js', import.meta.url).href;
// One life of the server: start on the database, run `body`, die without a last save. Returns what `out(value)` got.
function life(body) {
  const code = `const { store } = await import(${JSON.stringify(storeUrl)}); const { kvGet } = await import(${JSON.stringify(stateUrl)});
    const ids = () => Object.fromEntries(['queue', 'wideQueue', 'candidates'].map((q) => [q, store[q].map((it) => it.id)]));
    const item = (id, over) => ({ id, title: 'T \\0 ' + id, ts: new Date().toISOString(), sourceId: 's', trust: 2, tier: 1, ...over });
    const save = async () => { store.dirty = true; await store.flush({ force: true }); if (store.saveRetry) throw new Error(store.saveRetry.error); };
    const out = (v) => console.log('OUT' + JSON.stringify(v));
    ${body}
    process.exit(0);`;
  const env = { ...process.env, NEWSMAP_DATABASE_URL: url, ANTHROPIC_API_KEY: '', CLAUDE_MODE: 'off' };
  delete env.NEWSMAP_STORE;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env, timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const line = r.stdout.split('\n').find((l) => l.startsWith('OUT'));
  return line && JSON.parse(line.slice(3));
}

test('old kv row -> rows -> a crash -> older code -> rows again, nothing lost', { skip: !url }, async () => {
  assert.match(new URL(url).pathname, /test/, 'a database with "test" in its name');
  const { default: pg } = await import('pg');
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const kvRow = async () => (await c.query("SELECT value FROM kv WHERE key = 'queues'")).rows[0]?.value;
  const rows = async () => (await c.query('SELECT n::int, q, pos, data, xmin::text FROM queue_items ORDER BY q, pos')).rows;
  // What the code before 2026-12-27 did: the whole row, no mark.
  const olderCodeSaves = (v) => c.query("INSERT INTO kv VALUES ('queues', $1, 1) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify(v)]);
  const it = (id, over) => ({ id, title: id, ts: new Date().toISOString(), trust: 2, tier: 1, ...over });
  try {
    await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    assert.deepEqual(life('out(ids())'), { queue: [], wideQueue: [], candidates: [] }, 'an empty database');
    const w = { trust: 1, tier: 3 };
    await olderCodeSaves({ queue: [it('a'), it('b'), it('w0', w)], wideQueue: [it('w1', w), it('m')], candidates: [it('c'), it('d')] });

    // Carried over, split again into main and wide as ever; until the first save the old row stays as it is.
    const all = { queue: ['a', 'b', 'm'], wideQueue: ['w0', 'w1'], candidates: ['c', 'd'] };
    assert.deepEqual(life('out(ids())'), all);
    assert.equal((await kvRow()).rows, undefined);
    assert.deepEqual(life('await save(); out(ids())'), all);
    assert.equal((await kvRow()).rows, true);
    assert.equal((await rows()).length, 7);

    // A life of its own on the rows; it ends without the last save, after one more item that was never saved.
    const next = life(`store.candidates.push(store.queue.shift()); store.queue.unshift(item('front')); store.enqueue(item('new')); store.candidates[0].en = 'x\\ud83d';
      store.markSeen('new'); await save(); out({ ids: ids(), kv: kvGet('queues') }); store.enqueue(item('unsaved'));`);
    assert.deepEqual(next, { ids: { queue: ['front', 'b', 'm', 'new'], wideQueue: ['w0', 'w1'], candidates: ['c', 'd', 'a'] }, kv: null });
    const before = await rows();
    assert.deepEqual(life('out(ids())'), next.ids);
    assert.deepEqual(life('await save(); out(ids())'), next.ids);
    assert.deepEqual(await rows(), before, 'loading and saving again writes no row (xmin)');

    // The last save on the way out leaves what older code reads: the three lists in the one row.
    life("await save(); await store.copyQueues(); store.enqueue(item('late')); await save();");
    const old = await kvRow();
    assert.deepEqual(['queue', 'wideQueue', 'candidates'].map((q) => old[q].map((x) => x.id)), [['front', 'b', 'm', 'new', 'late'], ['w0', 'w1'], ['c', 'd', 'a']]);

    // After a crash there was no last save: the script writes the copy; once older code has saved, it refuses.
    life("store.enqueue(item('crashed')); await save();");
    const script = () => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/pg-import-legacy.mjs', import.meta.url)), 'queues-copy'], { encoding: 'utf8', env: { ...process.env, NEWSMAP_DATABASE_URL: url } }).status;
    assert.equal((await kvRow()).queue.length, 5);
    assert.equal(script(), 0);
    assert.equal((await kvRow()).queue.at(-1).id, 'crashed');

    // Older code ran and saved: its row counts, not the rows left from before.
    await olderCodeSaves({ queue: [it('z')], wideQueue: [], candidates: old.candidates });
    assert.equal(script(), 1);
    assert.deepEqual(life('await save(); out(ids())'), { queue: ['z'], wideQueue: [], candidates: ['c', 'd', 'a'] });
    assert.equal((await rows()).length, 4);
    assert.equal((await kvRow()).rows, true);
  } finally { await c.end(); }
});
