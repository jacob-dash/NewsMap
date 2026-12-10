// Numbered schema migrations (server/pg/migrations/NNN_name.sql), applied at start under one advisory lock, each in
// its own transaction, recorded in schema_migrations. Every process that touches the database (the pipeline on
// Windows, each public-tier pod) runs this; whoever gets the lock first applies, the others find nothing left to do.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
// pg_advisory_lock key for migrations: "NEWSMAP1" read as a number, so other apps on the cluster never collide.
export const MIGRATE_LOCK = 0x4e45575301;

export function migrationFiles(dir = DIR) {
  return fs.readdirSync(dir).filter((f) => /^\d{3}_[\w-]+\.sql$/.test(f)).sort()
    .map((f) => ({ version: Number(f.slice(0, 3)), name: f, sql: fs.readFileSync(path.join(dir, f), 'utf8') }));
}

export async function migrate(pool, { log = console.log } = {}) {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock($1)', [MIGRATE_LOCK]);
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
    let applied = 0;
    for (const m of migrationFiles()) {
      if (done.has(m.version)) continue;
      await c.query('BEGIN');
      try {
        await c.query(m.sql);
        await c.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [m.version, m.name]);
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw new Error(`migration ${m.name} failed: ${e.message}`); }
      log(`[pg] applied ${m.name}`);
      applied++;
    }
    return applied;
  } finally {
    await c.query('SELECT pg_advisory_unlock($1)', [MIGRATE_LOCK]).catch(() => {});
    c.release();
  }
}
