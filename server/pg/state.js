// NewsMap's persistent state, on PostgreSQL (was data/newsmap.db, data/seen.txt, data/archive/*.jsonl and a dozen
// JSON files in data/). The modules keep their working sets in memory, as before: at start they take what boot()
// preloaded, and they hand back what changed as a list of operations (write), which goes out as one transaction.
// Writes are serialised (one chain), so they land in the order they were made.
//
// Backends: 'postgres' (always, in production) and 'memory' (NEWSMAP_STORE=memory, set by scripts/test.mjs so the test
// suite never touches a database). There is no silent fallback: without a reachable database boot() waits and retries,
// and the server answers nothing until it is back.
import { getPool, newClient, pgJson, pgJsonText, pgText, safeUrl, databaseUrl } from './conn.js';
import { migrate } from './migrate.js';
import { acquire, watchLock, lockState, describeHolder } from './leader.js';

const MEMORY = process.env.NEWSMAP_STORE === 'memory';
export const dbState = { backend: MEMORY ? 'memory' : 'postgres', ok: false, error: null, since: Date.now(), writes: 0, failures: 0, lastWriteMs: 0, lastWriteAt: null, preload: null };

// ---- memory backend (tests) ----
const mem = { events: new Map(), kv: new Map(), translations: new Map(), ship_static: new Map(), geocache: new Map(), seen: new Map(), archive: new Map(), merges: new Map(), queue_items: new Map() };
export const memoryTables = mem; // tests look inside

// ---- operations ----
// { t: 'event', id, lastSeenMs, data | json } { t: 'eventDel', id }   (json: the event already as JSON text)
// { t: 'kv', key, value }                       { t: 'tr', text, en }      { t: 'trDel', text }
// { t: 'ship', mmsi, data }                     { t: 'shipClear' }         { t: 'geo', key, data }
// { t: 'seen', k: [bigint as string], ts: [s] } { t: 'seenPrune', before: s }
// { t: 'archive', id, day, archivedMs, hay, data }                         { t: 'archivePrune', before: 'YYYY-MM-DD' }
// { t: 'merge', id, keepId, at, by, headline, into, json }          { t: 'mergeDel', id }      { t: 'mergePrune', before: ms }
// { t: 'queueItem', n, q, pos, json }           { t: 'queueDel', n: [n] }  { t: 'queueClear' }
// { t: 'queueCopy' }: the items as the kv row 'queues', the form older code reads. Its mark `rows` says the table counts.
const QUEUES = ['queue', 'wideQueue', 'candidates'];
const byPos = (q) => [...mem.queue_items.values()].filter((r) => r.q === q).sort((a, b) => a.pos - b.pos).map((r) => r.data);
function applyMemory(ops) {
  for (const o of ops) {
    switch (o.t) {
      case 'event': mem.events.set(o.id, { last_seen_ms: o.lastSeenMs, data: JSON.parse(o.json !== undefined ? pgJsonText(o.json) : pgJson(o.data)) }); break;
      case 'eventDel': mem.events.delete(o.id); break;
      case 'kv': mem.kv.set(o.key, JSON.parse(pgJson(o.value))); break;
      case 'queueClear': mem.queue_items.clear(); break;
      case 'queueDel': for (const n of o.n) mem.queue_items.delete(n); break;
      case 'queueItem': mem.queue_items.set(o.n, { n: o.n, q: o.q, pos: o.pos, data: JSON.parse(pgJsonText(o.json)) }); break;
      case 'queueCopy': mem.kv.set('queues', structuredClone({ rows: true, ...Object.fromEntries(QUEUES.map((q) => [q, byPos(q)])) })); break;
      case 'tr': mem.translations.delete(o.text); mem.translations.set(o.text, o.en); break;
      case 'trDel': mem.translations.delete(o.text); break;
      case 'ship': mem.ship_static.set(o.mmsi, o.data); break;
      case 'shipClear': mem.ship_static.clear(); break;
      case 'geo': mem.geocache.set(o.key, o.data); break;
      case 'seen': o.k.forEach((k, i) => mem.seen.set(String(k), o.ts[i])); break;
      case 'seenPrune': for (const [k, ts] of mem.seen) if (ts < o.before) mem.seen.delete(k); break;
      case 'archive': mem.archive.set(o.id, { day: o.day, archived_ms: o.archivedMs, hay: o.hay, data: JSON.parse(pgJson(o.data)) }); break;
      case 'archivePrune': for (const [id, r] of mem.archive) if (r.day < o.before) mem.archive.delete(id); break;
      case 'merge': mem.merges.set(o.id, { id: o.id, keep_id: o.keepId, at_ms: o.at, made_by: o.by, headline: o.headline, into_headline: o.into, data: JSON.parse(pgJsonText(o.json)) }); break;
      case 'mergeDel': mem.merges.delete(o.id); break;
      case 'mergePrune': for (const [id, r] of mem.merges) if (r.at_ms < o.before) mem.merges.delete(id); break;
      default: throw new Error(`unknown operation ${o.t}`);
    }
  }
}

// One transaction; operations of a kind are sent together (unnest), in a fixed order: deletes of a kind never share a
// batch with upserts of the same key (the callers keep them apart).
async function applyPostgres(ops) {
  const c = await getPool().connect();
  try {
    await c.query('BEGIN');
    await applyOps(c, ops);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

// The statements for `ops` on client `c`, inside the caller's transaction (legacy.js uses it directly).
export async function applyOps(c, ops) {
  const by = new Map();
  for (const o of ops) (by.get(o.t) || by.set(o.t, []).get(o.t)).push(o);
  {
    const ev = by.get('event');
    if (ev) {
      // The same id twice in one statement is an error in ON CONFLICT; the last one wins.
      const last = new Map(ev.map((o) => [o.id, o]));
      await c.query(`INSERT INTO events (id, last_seen_ms, data) SELECT * FROM unnest($1::text[], $2::bigint[], $3::jsonb[])
        ON CONFLICT (id) DO UPDATE SET last_seen_ms = excluded.last_seen_ms, data = excluded.data`,
      [[...last.keys()], [...last.values()].map((o) => o.lastSeenMs), [...last.values()].map((o) => (o.json !== undefined ? pgJsonText(o.json) : pgJson(o.data)))]);
    }
    if (by.has('eventDel')) await c.query('DELETE FROM events WHERE id = ANY($1::text[])', [by.get('eventDel').map((o) => o.id)]);
    for (const o of by.get('merge') || []) {
      await c.query(`INSERT INTO merges (id, keep_id, at_ms, data, made_by, headline, into_headline) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
        ON CONFLICT (id) DO UPDATE SET keep_id = excluded.keep_id, at_ms = excluded.at_ms, data = excluded.data, made_by = excluded.made_by, headline = excluded.headline, into_headline = excluded.into_headline`,
      [o.id, o.keepId, o.at, pgJsonText(o.json), o.by ?? null, pgText(o.headline || ''), pgText(o.into || '')]);
    }
    if (by.has('mergeDel')) await c.query('DELETE FROM merges WHERE id = ANY($1::text[])', [by.get('mergeDel').map((o) => o.id)]);
    for (const o of by.get('mergePrune') || []) await c.query('DELETE FROM merges WHERE at_ms < $1', [o.before]);
    if (by.has('kv')) {
      const last = new Map(by.get('kv').map((o) => [o.key, o]));
      await c.query(`INSERT INTO kv (key, value, updated_ms) SELECT k, v, $3 FROM unnest($1::text[], $2::jsonb[]) AS u(k, v)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_ms = excluded.updated_ms`,
      [[...last.keys()], [...last.values()].map((o) => pgJson(o.value)), Date.now()]);
    }
    if (by.has('queueClear')) await c.query('DELETE FROM queue_items');
    if (by.has('queueDel')) await c.query('DELETE FROM queue_items WHERE n = ANY($1::bigint[])', [by.get('queueDel').flatMap((o) => o.n)]);
    if (by.has('queueItem')) {
      const rows = by.get('queueItem');
      await c.query(`INSERT INTO queue_items (n, q, pos, data) SELECT * FROM unnest($1::bigint[], $2::text[], $3::float8[], $4::jsonb[])
        ON CONFLICT (n) DO UPDATE SET q = excluded.q, pos = excluded.pos, data = excluded.data`,
      [rows.map((o) => o.n), rows.map((o) => o.q), rows.map((o) => o.pos), rows.map((o) => pgJsonText(o.json))]);
    }
    if (by.has('queueCopy')) {
      const list = (q) => `'${q}', coalesce(jsonb_agg(data ORDER BY pos) FILTER (WHERE q = '${q}'), '[]')`;
      await c.query(`INSERT INTO kv (key, value, updated_ms) SELECT 'queues', jsonb_build_object('rows', true, ${QUEUES.map(list).join(', ')}), $1::bigint FROM queue_items
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_ms = excluded.updated_ms`, [Date.now()]);
    }
    if (by.has('trDel')) await c.query('DELETE FROM translations WHERE text = ANY($1::text[])', [by.get('trDel').map((o) => pgText(o.text))]);
    if (by.has('tr')) {
      const last = new Map(by.get('tr').map((o) => [pgText(o.text), pgText(o.en)]));
      await c.query(`INSERT INTO translations (text, en) SELECT * FROM unnest($1::text[], $2::text[])
        ON CONFLICT (text) DO UPDATE SET en = excluded.en`, [[...last.keys()], [...last.values()]]);
    }
    if (by.has('shipClear')) await c.query('DELETE FROM ship_static');
    if (by.has('ship')) {
      const last = new Map(by.get('ship').map((o) => [o.mmsi, o.data]));
      await c.query(`INSERT INTO ship_static (mmsi, data) SELECT * FROM unnest($1::bigint[], $2::jsonb[])
        ON CONFLICT (mmsi) DO UPDATE SET data = excluded.data`, [[...last.keys()], [...last.values()].map(pgJson)]);
    }
    if (by.has('geo')) {
      const last = new Map(by.get('geo').map((o) => [o.key, o.data]));
      await c.query(`INSERT INTO geocache (key, data) SELECT * FROM unnest($1::text[], $2::jsonb[])
        ON CONFLICT (key) DO UPDATE SET data = excluded.data`, [[...last.keys()].map(pgText), [...last.values()].map(pgJson)]);
    }
    for (const o of by.get('seen') || []) {
      for (let i = 0; i < o.k.length; i += 50_000) {
        // Duplicates inside one batch would trip ON CONFLICT; DISTINCT ON keeps one.
        await c.query(`INSERT INTO seen (k, ts) SELECT DISTINCT ON (k) k, ts FROM unnest($1::bigint[], $2::int[]) AS u(k, ts) ORDER BY k, ts DESC
          ON CONFLICT (k) DO UPDATE SET ts = GREATEST(seen.ts, excluded.ts)`, [o.k.slice(i, i + 50_000), o.ts.slice(i, i + 50_000)]);
      }
    }
    for (const o of by.get('seenPrune') || []) await c.query('DELETE FROM seen WHERE ts < $1', [o.before]);
    if (by.has('archive')) {
      const last = new Map(by.get('archive').map((o) => [o.id, o]));
      const rows = [...last.values()];
      await c.query(`INSERT INTO archive (id, day, archived_ms, hay, data) SELECT * FROM unnest($1::text[], $2::date[], $3::bigint[], $4::text[], $5::jsonb[])
        ON CONFLICT (id) DO UPDATE SET day = excluded.day, archived_ms = excluded.archived_ms, hay = excluded.hay, data = excluded.data`,
      [rows.map((o) => o.id), rows.map((o) => o.day), rows.map((o) => o.archivedMs), rows.map((o) => pgText(o.hay)), rows.map((o) => pgJson(o.data))]);
    }
    for (const o of by.get('archivePrune') || []) await c.query('DELETE FROM archive WHERE day < $1::date', [o.before]);
  }
}

let chain = Promise.resolve();
// Applies `ops` as one transaction after every earlier write; resolves when committed, rejects when not (nothing of
// it is then saved, and the caller keeps its changes for the next try).
export function write(ops) {
  if (!ops.length) return Promise.resolve();
  const p = chain.then(async () => {
    const t0 = performance.now();
    try {
      if (!isWriter()) throw Object.assign(new Error('this pipeline does not hold the writer lock right now'), { code: 'NOT_WRITER' });
      if (MEMORY) applyMemory(ops); else await applyPostgres(ops);
      dbState.writes++; dbState.ok = true; dbState.error = null;
      dbState.lastWriteMs = Math.round(performance.now() - t0); dbState.lastWriteAt = new Date().toISOString();
    } catch (e) {
      dbState.failures++; dbState.error = e.code || e.message;
      // A refused statement is not an outage; a lost connection is.
      if (!e.code || /^(08|57P|53)/.test(e.code) || ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(e.code)) dbState.ok = false;
      throw e;
    }
  });
  chain = p.catch(() => {});
  return p;
}
// Resolves when every write made so far has finished (or failed).
export const settled = () => chain;

// ---- kv and the JSON documents ----
const kv = new Map(); // key -> value, every row but 'queues' (see loadQueues), loaded by boot()
const kvDirty = new Map(); // key -> value not yet written
let kvTimer = null;
function kvFlushSoon(ms = 250) {
  if (kvTimer) return;
  kvTimer = setTimeout(() => {
    kvTimer = null;
    const batch = [...kvDirty]; kvDirty.clear();
    write(batch.map(([key, value]) => ({ t: 'kv', key, value }))).catch((e) => {
      // Kept for the next try, unless something newer was set meanwhile.
      for (const [k, v] of batch) if (!kvDirty.has(k)) kvDirty.set(k, v);
      console.warn(`[pg] kv not saved; will retry: ${e.code || e.message}`);
      kvFlushSoon(5_000);
    });
  }, ms);
  kvTimer.unref?.();
}
// Writes every kv row still waiting and resolves when the database has them (the last step of a shutdown).
export async function kvFlushNow() {
  if (kvTimer) { clearTimeout(kvTimer); kvTimer = null; }
  const batch = [...kvDirty]; kvDirty.clear();
  if (batch.length) await write(batch.map(([key, value]) => ({ t: 'kv', key, value })));
  await settled();
}
export const kvGet = (key, fallback = null) => (kv.has(key) ? kv.get(key) : fallback);
export function kvSet(key, value) { kv.set(key, value); kvDirty.set(key, value); kvFlushSoon(); }
// Writes now and resolves when saved (for a caller that reports the result).
export async function kvSave(key, value) { kv.set(key, value); kvDirty.delete(key); await write([{ t: 'kv', key, value }]); }

// The JSON files the server kept in data/ (digest.json, elections.json, ...) are kv rows 'doc:<name>'. readDoc throws
// an ENOENT error for a missing one, like the fs.readFileSync it replaces, so callers keep their try/catch.
export function readDoc(name) {
  const key = `doc:${name}`;
  if (!kv.has(key)) throw Object.assign(new Error(`${name} not found`), { code: 'ENOENT' });
  return structuredClone(kv.get(key));
}
export const writeDoc = (name, value) => kvSave(`doc:${name}`, value);
export const writeDocSoon = (name, value) => kvSet(`doc:${name}`, value);

// ---- boot and preload ----
const preloaded = new Map(); // table -> rows, until a module takes them
export function take(table) { const rows = preloaded.get(table) || []; preloaded.delete(table); return rows; }

async function waitForDatabase(log) {
  if (MEMORY) { dbState.ok = true; return; }
  const url = databaseUrl();
  let delay = 2_000, lastLog = 0;
  for (;;) {
    try {
      const pool = getPool();
      await pool.query('SELECT 1');
      await migrate(pool, { log });
      dbState.ok = true; dbState.error = null;
      log(`[pg] connected to ${safeUrl(url)}`);
      return;
    } catch (e) {
      dbState.ok = false; dbState.error = e.code || e.message;
      if (Date.now() - lastLog > 30_000) { log(`[pg] PostgreSQL not reachable (${dbState.error}); retrying`); lastLog = Date.now(); }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(30_000, delay * 2);
    }
  }
}

async function selectAll(sql, params = []) { return (await getPool().query(sql, params)).rows; }

// Seen keys are over a million rows: read in pages into three flat arrays (what SeenSet keeps anyway).
async function loadSeen() {
  let hi = new Uint32Array(1 << 20), lo = new Uint32Array(1 << 20), ts = new Uint32Array(1 << 20), n = 0;
  const grow = () => { const c = hi.length * 2; const g = (a) => { const b = new Uint32Array(c); b.set(a); return b; }; hi = g(hi); lo = g(lo); ts = g(ts); };
  let after = null;
  for (;;) {
    // (Ordered by the bigint column itself: an alias k of the text cast would sort as text.)
    const rows = await selectAll(after === null ? 'SELECT k::text AS kt, ts FROM seen ORDER BY seen.k LIMIT 200000' : 'SELECT k::text AS kt, ts FROM seen WHERE seen.k > $1::bigint ORDER BY seen.k LIMIT 200000', after === null ? [] : [after]);
    for (const r of rows) {
      if (n === hi.length) grow();
      const u = BigInt.asUintN(64, BigInt(r.kt));
      hi[n] = Number(u >> 32n); lo[n] = Number(u & 0xffffffffn); ts[n] = r.ts; n++;
    }
    if (rows.length < 200000) break;
    after = rows[rows.length - 1].kt;
  }
  return { hi, lo, ts, n };
}

// ---- the single writer ----
// Only one pipeline may write (ingest, triage, saves, the public feed): it holds a session advisory lock on its own
// connection for as long as it runs (leader.js). A second one waits at boot. If the lock's connection drops, writes stop
// (write() refuses with NOT_WRITER, and every caller keeps its changes for the next try) and the lock is taken again,
// for as long as that takes; a stale session of our own that still holds it is ended. Only when a live pipeline that is
// not this one has it does this process end (its in-memory state is no longer the truth; sphere-run starts it again,
// and it waits).
export { PIPELINE_LOCK } from './leader.js';
let leader = null, lockUsed = false;
dbState.lock = lockState;
export const isWriter = () => !lockUsed || Boolean(leader);

const connectLock = async (name) => { const c = newClient(name); await c.connect(); return c; };
function holdLock(c, { connect, log, exit, ...opts }) {
  leader = c;
  dbState.leader = true;
  watchLock(c, {
    log, ...opts,
    onLost: (why) => {
      if (leader !== c) return;
      leader = null; dbState.leader = false;
      log(`[pg] the writer lock connection was lost (${why}); writes wait until it is held again`);
      acquire({
        connect, log, state: 'reacquiring', ...opts,
        onLiveHolder: (h) => { log(`[pg] another pipeline holds the writer lock now, ${describeHolder(h)}: this one steps down and exits`); exit(1); return true; },
      }).then((again) => { if (again) holdLock(again, { connect, log, exit, ...opts }); });
    },
  });
}
// Exported for the tests (connect/exit stand-ins); boot() calls it with the real ones.
export async function startWriterLock({ connect = connectLock, log = console.log, exit = (code) => process.exit(code), ...opts } = {}) {
  lockUsed = true;
  const c = await acquire({ connect, log, state: 'waiting', ...opts });
  holdLock(c, { connect, log, exit, ...opts });
}

// The triage queues, for store.js: the rows of queue_items, or the old kv row when it has no mark (older code wrote it
// last, or nothing has been saved as rows yet).
async function loadQueues() {
  const old = (await selectAll("SELECT value FROM kv WHERE key = 'queues' AND NOT value ? 'rows'"))[0];
  if (old) return { from: 'kv', lists: old.value };
  return { from: 'rows', rows: await selectAll('SELECT n, q, pos, data FROM queue_items ORDER BY pos') };
}

let booted = null;
// Waits for the database, applies migrations, and (pipeline) imports the old files once and preloads every table the
// modules keep in memory. The public tier boots with preload: false and reads what it needs itself.
export function boot({ preload = true, legacy = true, kv: loadKv = true, log = console.log } = {}) {
  booted ||= (async () => {
    await waitForDatabase(log);
    if (MEMORY) {
      for (const [k, v] of mem.kv) if (k !== 'queues') kv.set(k, v);
      if (preload) {
        const old = mem.kv.get('queues');
        preloaded.set('queues', [old && !old.rows ? { from: 'kv', lists: old } : { from: 'rows', rows: [...mem.queue_items.values()].sort((a, b) => a.pos - b.pos) }]);
        preloaded.set('events', [...mem.events.values()].map((r) => r.data));
        preloaded.set('translations', [...mem.translations].map(([text, en]) => ({ text, en })));
        preloaded.set('ship_static', [...mem.ship_static].map(([mmsi, data]) => ({ mmsi, data })));
        preloaded.set('geocache', [...mem.geocache].map(([key, data]) => ({ key, data })));
      }
      return;
    }
    if (preload) await startWriterLock({ log });
    if (legacy) {
      const { importLegacy } = await import('./legacy.js');
      await importLegacy({ log });
    }
    if (loadKv) for (const r of await selectAll("SELECT key, value FROM kv WHERE key <> 'queues'")) kv.set(r.key, r.value);
    if (!preload) return;
    const t0 = performance.now();
    preloaded.set('events', (await selectAll('SELECT data FROM events')).map((r) => r.data));
    preloaded.set('queues', [await loadQueues()]);
    preloaded.set('translations', await selectAll('SELECT text, en FROM translations ORDER BY n'));
    preloaded.set('ship_static', await selectAll('SELECT mmsi, data FROM ship_static'));
    preloaded.set('geocache', await selectAll('SELECT key, data FROM geocache'));
    preloaded.set('seen', [await loadSeen()]);
    dbState.preload = { ms: Math.round(performance.now() - t0), events: preloaded.get('events').length, seen: preloaded.get('seen')[0].n };
    log(`[pg] preloaded ${dbState.preload.events} events, ${dbState.preload.seen} seen ids in ${dbState.preload.ms} ms`);
    // Whatever no module took within ten minutes is dropped (a module that is never started).
    setTimeout(() => preloaded.clear(), 10 * 60_000).unref();
  })();
  return booted;
}

// The archive search (store.js searchArchive): newest day first, within a day the order events were archived (as the
// old day files were read). Every word must
// appear in the headline, summary, place, country, category or filter tags; commas separate alternatives
// ("russia, ukraine": either one).
export async function archiveSearch({ q = '', from = '', to = '', id = '', limit = 200 } = {}) {
  q = pgText(String(q));
  const groups = q.toLowerCase().split(',').map((g) => g.split(/\s+/).filter(Boolean).slice(0, 8)).filter((g) => g.length).slice(0, 8);
  if (MEMORY) {
    return [...mem.archive.entries()].map(([rid, r]) => ({ rid, ...r }))
      .filter((r) => (!id || r.rid === id) && (!from || r.day >= from) && (!to || r.day <= to) && (!groups.length || groups.some((g) => g.every((t) => r.hay.includes(t)))))
      .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.archived_ms - b.archived_ms)).slice(0, limit).map((r) => r.data);
  }
  const where = [], params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  if (id) where.push(`id = ${p(id)}`);
  if (from) where.push(`day >= ${p(from)}::date`);
  if (to) where.push(`day <= ${p(to)}::date`);
  const like = (t) => `hay LIKE ${p(`%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)}`;
  if (groups.length) where.push(`(${groups.map((g) => `(${g.map(like).join(' AND ')})`).join(' OR ')})`);
  const max = Math.max(1, Math.min(500, Number(limit) || 200));
  const sql = `SELECT id, data FROM archive ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY day DESC, archived_ms ASC LIMIT ${p(max)}`;
  const { rows } = await getPool().query(sql, params);
  // Few events with every word as typed: the best of those with most of the words, in any form, follow them.
  if (groups.length === 1 && !id && rows.length < Math.min(max, NEAR)) {
    const have = new Set(rows.map((r) => r.id));
    rows.push(...(await archiveNear({ q, from, to })).filter((r) => !have.has(r.id)).slice(0, Math.min(max, NEAR) - rows.length));
  }
  return rows.map((r) => r.data);
}

// Events by the words they share with q (stemmed, so "floods" finds "flooding"), rarer words counting more. An event
// must reach 0.6 of the score all the words would give; a whole headline (the map's "similar" button) 0.35. Measured on
// 30 queries, 2026-12-23: 0.90 of the first ten fit, against 0.58 for the every-word search alone and 0.93 with
// embeddings added, which was not worth a model here. Each word is read from its index (archive_words, about 10 ms).
const NEAR = 50;
let wordIndex = false; // the public tier can run before the pipeline has made the index; without it this would scan
async function archiveNear({ q, from, to }) {
  const pool = getPool();
  if (!wordIndex) wordIndex = Boolean((await pool.query("SELECT to_regclass('archive_words') AS i")).rows[0].i);
  if (!wordIndex) return [];
  return (await pool.query(`
    WITH w AS MATERIALIZED (SELECT lexeme, quote_literal(lexeme)::tsquery AS word FROM unnest(to_tsvector('english', $1)) LIMIT 40),
    hit AS MATERIALIZED (SELECT a.id, w.lexeme FROM w CROSS JOIN LATERAL (SELECT id FROM archive WHERE to_tsvector('english'::regconfig, hay) @@ w.word) a),
    weight AS (SELECT lexeme, ln(1 + (SELECT count(*) FROM archive)::float8 / count(*)) AS n FROM hit GROUP BY lexeme),
    best AS (SELECT id, sum(n) AS score FROM hit JOIN weight USING (lexeme) GROUP BY id
      HAVING sum(n) >= (SELECT sum(n) * CASE WHEN count(*) > 5 THEN 0.35 ELSE 0.6 END FROM weight))
    SELECT a.id, a.data FROM best JOIN archive a USING (id)
    WHERE ($2 = '' OR a.day >= nullif($2, '')::date) AND ($3 = '' OR a.day <= nullif($3, '')::date)
    ORDER BY best.score DESC, a.day DESC, a.archived_ms LIMIT ${NEAR * 2}`, [q.replaceAll('\\', ' '), from, to])).rows;
}

// The merge log (store.js): one merge by the id of the event that went, and the newest ones for the admin page.
export async function mergeGet(id) {
  if (MEMORY) return mem.merges.get(id) || null;
  return (await getPool().query('SELECT id, keep_id, at_ms::float8 AS at_ms, data FROM merges WHERE id = $1', [pgText(String(id))])).rows[0] || null;
}
export async function mergeList(limit = 50) {
  const row = (r) => ({ id: r.id, keepId: r.keep_id, at: new Date(Number(r.at_ms)).toISOString(), by: r.made_by, headline: r.headline, into: r.into_headline });
  if (MEMORY) return [...mem.merges.values()].sort((a, b) => b.at_ms - a.at_ms).slice(0, limit).map(row);
  return (await getPool().query(`SELECT id, keep_id, at_ms::float8 AS at_ms, made_by, headline, into_headline
    FROM merges ORDER BY at_ms DESC LIMIT $1`, [Math.max(1, Math.min(200, Number(limit) || 50))])).rows.map(row);
}

// Lower-cased text the archive search looks in.
export const archiveHay = (e) => `${e.headline || ''} ${e.summary || ''} ${e.place || ''} ${e.country || ''} ${e.category || ''} ${[...(e.tags?.countries || []), ...(e.tags?.topics || [])].join(' ')}`.toLowerCase();

// Ping for /healthz: true when a trivial query answers within 2 s.
export async function pingDb() {
  if (MEMORY) return true;
  try {
    await Promise.race([getPool().query('SELECT 1'), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000).unref())]);
    dbState.ok = true; return true;
  } catch (e) { dbState.ok = false; dbState.error = e.code || e.message; return false; }
}
