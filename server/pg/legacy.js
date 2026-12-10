// One-time import of what NewsMap kept in files before PostgreSQL (2026-12-09):
//   data/newsmap.db       events, queues + source yields (kv), translations, ship classes, geocache
//   data/seen.txt         feed item ids already handled
//   data/archive/*.jsonl  aged-out events, one file per day (finished days gzipped)
//   data/<name>.json      the JSON state files listed in DOCS (and data/context/*.json)
// Each part runs in one transaction together with its mark (kv 'legacy:<part>'), so a crash halfway leaves nothing
// half-imported, and a part already marked is skipped. Only after the counts in the database match what was read is
// a file renamed to *.before-postgres.* (the archive folder as a whole, once every day file is in).
// Run at the pipeline's start (boot), or by hand: node scripts/pg-import-legacy.mjs [data folder] [--force]
// --force (or NEWSMAP_IMPORT_LEGACY=force) imports again over existing rows, e.g. after a rollback to the files.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DATA_DIR } from '../config.js';
import { getPool, pgJson } from './conn.js';
import { applyOps, archiveHay } from './state.js';
import { seenKey } from '../seen.js';

// JSON files the running server writes, now kv rows 'doc:<name>'.
export const DOCS = ['digest.json', 'elections.json', 'figures.json', 'happenings.json', 'ra-areas.json', 'usage.json', 'settings.json', 'anime-schedule.json', 'notes.json', 'perf-last.json'];

const BATCH = 500;
const renamed = (file, ext) => file.replace(new RegExp(`${ext.replace('.', '\\.')}$`), `.before-postgres${ext}`);

async function marked(c, part) { return (await c.query('SELECT 1 FROM kv WHERE key = $1', [`legacy:${part}`])).rowCount > 0; }
async function mark(c, part, info) { await applyOps(c, [{ t: 'kv', key: `legacy:${part}`, value: { at: new Date().toISOString(), ...info } }]); }

async function inTx(fn) {
  const c = await getPool().connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

async function sendInBatches(c, ops) { for (let i = 0; i < ops.length; i += BATCH) await applyOps(c, ops.slice(i, i + BATCH)); }

function tryRename(from, to, log) {
  try { fs.renameSync(from, to); return true; } catch (e) { log(`[legacy] ${path.basename(from)} imported but not renamed: ${e.code || e.message}`); return false; }
}

async function importSqlite(dir, force, log) {
  const file = path.join(dir, 'newsmap.db');
  if (!fs.existsSync(file)) return null;
  const pool = getPool();
  if (!force && await marked(pool, 'sqlite')) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  let counts;
  try {
    const rows = (sql) => db.prepare(sql).all();
    const parse = (s) => { try { return JSON.parse(s); } catch { return undefined; } };
    const events = rows('SELECT id, last_seen_ms, data FROM events').map((r) => ({ t: 'event', id: r.id, lastSeenMs: Number(r.last_seen_ms), data: parse(r.data) })).filter((o) => o.data);
    const kv = rows('SELECT key, value FROM kv').filter((r) => !r.key.startsWith('imported:')).map((r) => ({ t: 'kv', key: r.key, value: parse(r.value) })).filter((o) => o.value !== undefined);
    const tr = rows('SELECT text, en FROM translations ORDER BY rowid').map((r) => ({ t: 'tr', text: r.text, en: r.en }));
    const ship = rows('SELECT mmsi, data FROM ship_static').map((r) => ({ t: 'ship', mmsi: Number(r.mmsi), data: parse(r.data) })).filter((o) => o.data);
    const geo = rows('SELECT key, data FROM geocache').map((r) => ({ t: 'geo', key: r.key, data: parse(r.data) })).filter((o) => o.data);
    counts = { events: events.length, kv: kv.length, translations: tr.length, ship_static: ship.length, geocache: geo.length };
    await inTx(async (c) => {
      await sendInBatches(c, events); await sendInBatches(c, kv); await sendInBatches(c, tr); await sendInBatches(c, ship); await sendInBatches(c, geo);
      const got = (await c.query(`SELECT (SELECT count(*) FROM events) e, (SELECT count(*) FROM translations) t, (SELECT count(*) FROM ship_static) s, (SELECT count(*) FROM geocache) g`)).rows[0];
      if (Number(got.e) < counts.events || Number(got.t) < counts.translations || Number(got.s) < counts.ship_static || Number(got.g) < counts.geocache) throw new Error(`newsmap.db import check failed: ${JSON.stringify(got)} < ${JSON.stringify(counts)}`);
      await mark(c, 'sqlite', counts);
    });
  } finally { db.close(); }
  log(`[legacy] newsmap.db imported: ${JSON.stringify(counts)}`);
  for (const ext of ['', '-wal', '-shm']) if (fs.existsSync(file + ext)) tryRename(file + ext, path.join(dir, `newsmap.before-postgres.db${ext}`), log);
  return counts;
}

async function importSeen(dir, force, log) {
  const file = path.join(dir, 'seen.txt');
  if (!fs.existsSync(file)) return null;
  const pool = getPool();
  if (!force && await marked(pool, 'seen')) return null;
  const k = [], ts = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const i = line.lastIndexOf(' ');
    if (i <= 0) continue;
    const sec = Math.floor(parseInt(line.slice(i + 1), 36) / 1000);
    if (!Number.isFinite(sec) || sec < 1e8) continue;
    const [hi, lo] = seenKey(line.slice(0, i));
    k.push(BigInt.asIntN(64, (BigInt(hi) << 32n) | BigInt(lo)).toString()); ts.push(sec);
  }
  await inTx(async (c) => {
    await applyOps(c, [{ t: 'seen', k, ts }]);
    await mark(c, 'seen', { lines: k.length });
  });
  log(`[legacy] seen.txt imported: ${k.length} ids`);
  tryRename(file, renamed(file, '.txt'), log);
  return k.length;
}

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl(\.gz)?$/;
async function importArchive(dir, force, log) {
  const folder = path.join(dir, 'archive');
  if (!fs.existsSync(folder)) return null;
  const pool = getPool();
  const files = fs.readdirSync(folder).filter((f) => DAY_FILE.test(f)).sort();
  let total = 0, all = true;
  for (const f of files) {
    const part = `archive:${f}`;
    if (!force && await marked(pool, part)) continue;
    try {
      const buf = fs.readFileSync(path.join(folder, f));
      const text = f.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
      const ops = [];
      let n = 0;
      for (const line of text.split('\n')) {
        if (!line) continue;
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (!e?.id) continue;
        // A later line for the same id (a story archived twice) replaces the earlier one, as the old search's
        // newest-first reading did. archived_ms keeps the file's order within the day.
        ops.push({ t: 'archive', id: String(e.id), day: f.slice(0, 10), archivedMs: Date.parse(`${f.slice(0, 10)}T00:00:00Z`) + n++, hay: archiveHay(e), data: e });
      }
      await inTx(async (c) => { await sendInBatches(c, ops); await mark(c, part, { lines: ops.length }); });
      total += ops.length;
    } catch (e) { all = false; log(`[legacy] archive ${f} not imported: ${e.message}`); }
  }
  if (total) log(`[legacy] archive imported: ${total} events from ${files.length} day files`);
  if (all && files.length) tryRename(folder, path.join(dir, 'archive.before-postgres'), log);
  return total;
}

async function importDocs(dir, force, log) {
  const pool = getPool();
  const names = [...DOCS];
  const ctx = path.join(dir, 'context');
  if (fs.existsSync(ctx)) for (const f of fs.readdirSync(ctx)) if (f.endsWith('.json')) names.push(`context/${f}`);
  let n = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    if (!force && await marked(pool, `doc:${name}`)) continue;
    let value;
    try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { log(`[legacy] ${name} not imported (unreadable): ${e.message}`); continue; }
    await inTx(async (c) => {
      // An existing row is newer than the file unless forced (the server already wrote it after a first import).
      const has = (await c.query('SELECT 1 FROM kv WHERE key = $1', [`doc:${name}`])).rowCount > 0;
      if (!has || force) await c.query('INSERT INTO kv (key, value, updated_ms) VALUES ($1, $2::jsonb, $3) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_ms = excluded.updated_ms', [`doc:${name}`, pgJson(value), Date.now()]);
      await mark(c, `doc:${name}`, {});
    });
    tryRename(file, renamed(file, '.json'), log);
    n++;
  }
  if (n) log(`[legacy] ${n} JSON state file(s) imported`);
  return n;
}

export async function importLegacy({ dir = DATA_DIR, force = process.env.NEWSMAP_IMPORT_LEGACY === 'force', log = console.log } = {}) {
  const out = {};
  out.sqlite = await importSqlite(dir, force, log);
  out.seen = await importSeen(dir, force, log);
  out.archive = await importArchive(dir, force, log);
  out.docs = await importDocs(dir, force, log);
  return out;
}
