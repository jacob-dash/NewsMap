// The PostgreSQL connection (database and role `newsmap` on the sphere cluster's CloudNativePG).
//
// Where the address comes from, first match wins:
//   NEWSMAP_DATABASE_URL, DATABASE_URL           (pods: secret pg-newsmap; DATABASE_URL is the direct address)
//   NEWSMAP_PG_ENV_FILE, else ../data/sphere-k8s/secrets/newsmap.env next to the project folder (Windows: the
//   Infrastructure folder's copy, host localhost through hostlink, sslmode=verify-full with the cluster CA)
// The direct address (not PgBouncer) on purpose: the pipeline holds a session advisory lock (leader.js) and the public
// tier LISTENs for new rows, neither of which survives a transaction-mode pooler.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { ROOT } from '../config.js';

// bigint (int8) as a JS string is pg's default; counts and ms times here fit a double, so parse them.
pg.types.setTypeParser(20, (v) => (v.length < 16 ? Number(v) : v));

function fromEnvFile(file) {
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*DATABASE_URL\s*=\s*(.+?)\s*$/.exec(line);
      if (m) return m[1].replace(/^["']|["']$/g, '');
    }
  } catch { /* no file */ }
  return '';
}

export function databaseUrl(env = process.env) {
  const direct = (env.NEWSMAP_DATABASE_URL || env.DATABASE_URL || '').trim();
  if (direct) return direct;
  const file = env.NEWSMAP_PG_ENV_FILE || path.join(ROOT, '..', 'data', 'sphere-k8s', 'secrets', 'newsmap.env');
  return fromEnvFile(file);
}

// The address without its password, for logs.
export const safeUrl = (url) => String(url).replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@').replace(/[?&]sslrootcert=[^&]*/, '');

let pool = null;
export function getPool() {
  if (pool) return pool;
  const connectionString = databaseUrl();
  if (!connectionString) throw new Error('no PostgreSQL address: set NEWSMAP_DATABASE_URL or NEWSMAP_PG_ENV_FILE');
  pool = new pg.Pool({
    connectionString,
    max: Number(process.env.NEWSMAP_PG_POOL) || 6,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    // A statement that hangs (a lock nobody releases) fails instead of stalling every save behind it.
    statement_timeout: 60_000,
    application_name: process.env.NEWSMAP_ROLE || 'newsmap',
    keepAlive: true,
    keepAliveInitialDelayMillis: 30_000,
  });
  // An idle client whose connection drops (database restart) emits here; without a handler that would crash node.
  pool.on('error', (e) => console.warn(`[pg] idle connection lost: ${e.code || e.message}`));
  // pg-pool takes its own listener off a client while it is out on loan (a transaction, a query), so a connection that
  // drops just then would end node (2026-12-22). Whoever holds the client gets the failure from its query.
  pool.on('connect', (c) => c.on('error', (e) => console.warn(`[pg] pooled connection lost: ${e.code || e.message}`)));
  return pool;
}

export async function closePool() { if (pool) { const p = pool; pool = null; await p.end().catch(() => {}); } }

// A dedicated client outside the pool (LISTEN, the writer lock: leader.js names its connection itself).
// TCP keepalives start after 30 s idle (the default with no initial delay is the OS's two hours), so a dead peer is
// noticed in minutes; through hostlink's HAProxy they only reach the proxy, which is why leader.js also pings.
export function newClient(applicationName = `${process.env.NEWSMAP_ROLE || 'newsmap'}-session`) {
  const c = new pg.Client({ connectionString: databaseUrl(), application_name: applicationName, keepAlive: true, keepAliveInitialDelayMillis: 30_000, connectionTimeoutMillis: 10_000 });
  c.on('error', (e) => console.warn(`[pg] session connection lost: ${e.code || e.message}`));
  return c;
}

// jsonb and text columns refuse U+0000; a feed title with one used to be harmless in a file. Dropped before saving.
export const pgText = (s) => (typeof s === 'string' && s.includes('\u0000') ? s.replace(/\u0000/g, '') : s);
// In JSON text only an escape preceded by an even run of backslashes is a real \u0000 (an odd run is a literal
// backslash followed by "u0000").
// jsonb also refuses a lone UTF-16 surrogate (a headline cut in the middle of an emoji). JSON.stringify writes those, and
// only those, as \udXXX escapes (a whole pair goes out as the character itself), so every such escape becomes U+FFFD.
const BAD_ESCAPE = /(?<!\\)((?:\\\\)*)\\u(0000|d[89a-f][0-9a-f]{2})/gi;
export const pgJsonText = (j) => (j.includes('\\u') ? j.replace(BAD_ESCAPE, (_, pre, code) => (code === '0000' ? pre : `${pre}\\ufffd`)) : j);
export const pgJson = (v) => pgJsonText(JSON.stringify(v));
