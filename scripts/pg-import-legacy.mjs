// NewsMap's state in PostgreSQL, by hand (server/pg). Run from the NewsMap folder.
//   node scripts/pg-import-legacy.mjs counts                  rows per table
//   node scripts/pg-import-legacy.mjs import [dir] [--force]  import the old files from dir (default data/); --force
//                                                             imports parts already marked done again
//   node scripts/pg-import-legacy.mjs reset --yes             empty every NewsMap table (before a fresh import)
// The address comes from NEWSMAP_DATABASE_URL / NEWSMAP_PG_ENV_FILE / the Infrastructure copy (server/pg/conn.js).
// The import renames each imported file to *.before-postgres.* once its rows are verified: point it at a copy to try it.
import path from 'node:path';
import { getPool, closePool, safeUrl, databaseUrl } from '../server/pg/conn.js';
import { migrate } from '../server/pg/migrate.js';

const [cmd = 'counts', ...rest] = process.argv.slice(2);
const TABLES = ['events', 'event_wire', 'archive', 'kv', 'translations', 'ship_static', 'geocache', 'seen'];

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
  } else throw new Error(`unknown command ${cmd}`);
} catch (e) {
  console.error(e.message, e.detail || '', e.where || '');
  process.exitCode = 1;
} finally { await closePool(); }
