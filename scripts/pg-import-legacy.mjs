// NewsMap's state in PostgreSQL, by hand (server/pg). Run from the NewsMap folder.
//   node scripts/pg-import-legacy.mjs counts                  rows per table
//   node scripts/pg-import-legacy.mjs import [dir] [--force]  import the old files from dir (default data/); --force
//                                                             imports parts already marked done again
//   node scripts/pg-import-legacy.mjs reset --yes             empty every NewsMap table (before a fresh import)
//   node scripts/pg-import-legacy.mjs queues-copy             writes the waiting items to the kv row that code from
//                                                             before 2026-12-27 reads: run it before going back to that
//                                                             code (the last save of a restart writes it once more)
// The address comes from NEWSMAP_DATABASE_URL / NEWSMAP_PG_ENV_FILE / the Infrastructure copy (server/pg/conn.js).
// The import renames each imported file to *.before-postgres.* once its rows are verified: point it at a copy to try it.
import path from 'node:path';
import { getPool, closePool, safeUrl, databaseUrl } from '../server/pg/conn.js';
import { migrate } from '../server/pg/migrate.js';

const [cmd = 'counts', ...rest] = process.argv.slice(2);
const TABLES = ['events', 'event_wire', 'archive', 'kv', 'translations', 'ship_static', 'geocache', 'seen', 'queue_items'];

async function counts(pool) {
  const out = {};
  for (const t of TABLES) out[t] = Number((await pool.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n);
  out.legacyMarks = (await pool.query("SELECT key FROM kv WHERE key LIKE 'legacy:%' ORDER BY key")).rows.length;
  return out;
}

const pool = getPool();
try {
  console.log(`database: ${safeUrl(databaseUrl())}`);
  await migrate(pool);
  if (cmd === 'counts') console.log(await counts(pool));
  else if (cmd === 'reset') {
    if (!rest.includes('--yes')) throw new Error('reset empties every NewsMap table: add --yes');
    await pool.query(`TRUNCATE ${TABLES.join(', ')}`);
    console.log('emptied', TABLES.join(', '));
  } else if (cmd === 'import') {
    const dir = rest.find((a) => !a.startsWith('--'));
    const { importLegacy } = await import('../server/pg/legacy.js');
    const t0 = Date.now();
    const r = await importLegacy({ dir: dir ? path.resolve(dir) : undefined, force: rest.includes('--force') });
    console.log(JSON.stringify(r), `${((Date.now() - t0) / 1000).toFixed(1)} s`);
    console.log(await counts(pool));
  } else if (cmd === 'queues-copy') {
    // Without its mark the kv row is the newer of the two (older code wrote it): left alone.
    if ((await pool.query("SELECT 1 FROM kv WHERE key = 'queues' AND NOT value ? 'rows'")).rowCount) throw new Error('older code saved the queues last: nothing to copy');
    const { applyOps } = await import('../server/pg/state.js');
    await applyOps(pool, [{ t: 'queueCopy' }]);
    console.log((await pool.query("SELECT jsonb_array_length(value->'queue') AS queue, jsonb_array_length(value->'wideQueue') AS wide, jsonb_array_length(value->'candidates') AS candidates FROM kv WHERE key = 'queues'")).rows[0]);
  } else throw new Error(`unknown command ${cmd}`);
} catch (e) {
  console.error(e.message, e.detail || '', e.where || '');
  process.exitCode = 1;
} finally { await closePool(); }
