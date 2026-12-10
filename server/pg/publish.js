// The public tier's feed, written by the pipeline (this process, the only writer):
//
//   table event_wire   every live event as the live stream carries it (stream.js wire(): the newest 40 sources and
//                      20 updates), one row per event, with a sequence number that grows with every change. A removed
//                      event keeps a row with deleted = true for an hour.
//   kv public:status   triage mode, event count and the public health problems, refreshed every few seconds.
//   NOTIFY newsmap_wire  after each batch, so the public pods (server/public/feed.js) read it at once instead of on
//                      their next poll.
//
// Changes are collected from the store's own events (event.new / event.update / event.remove) and written every
// PUBLISH_MS in one transaction; an event whose wire form did not change is not written again. Events that leave the
// store without an event.remove (pruned, or deleted by the admin route) are found by comparing ids each round.
import crypto from 'node:crypto';
import { store } from '../store.js';
import { wire } from '../stream.js';
import { getPool, pgJsonText } from './conn.js';
import { kvSet } from './state.js';

const PUBLISH_MS = 2_000, STATUS_MS = 5_000, PURGE_MS = 10 * 60_000, TOMBSTONE_MS = 3600_000;
const MEMORY = process.env.NEWSMAP_STORE === 'memory';

const pending = new Set();     // ids changed since the last round
const published = new Map();   // id -> fingerprint of its row's wire JSON (rows that are not deleted)
const stats = { started: false, rounds: 0, rows: 0, deleted: 0, lastAt: null, lastMs: 0, lastError: null, failures: 0 };
let busy = false, purgedAt = 0, statusJson = '', statusAt = 0;
const fp = (s) => crypto.createHash('sha1').update(s).digest('base64').slice(0, 16);

async function round() {
  if (busy) return;
  busy = true;
  const t0 = performance.now();
  const ids = [...pending]; pending.clear();
  try {
    const up = [], gone = [];
    for (const id of ids) {
      const e = store.events.get(id);
      if (!e) { if (published.has(id)) gone.push(id); continue; }
      const json = JSON.stringify(wire(e)), f = fp(json);
      if (published.get(id) !== f) up.push({ id, json, f, lastSeen: Date.parse(e.lastSeen || e.lastUpdate) || Date.now() });
    }
    const goneSet = new Set(gone);
    for (const id of published.keys()) if (!store.events.has(id) && !goneSet.has(id)) gone.push(id);
    const purge = Date.now() - purgedAt > PURGE_MS;
    if (!up.length && !gone.length && !purge) return;
    const now = Date.now();
    const c = await getPool().connect();
    try {
      await c.query('BEGIN');
      if (up.length) {
        await c.query(`INSERT INTO event_wire (id, seq, last_seen_ms, changed_ms, deleted, wire)
          SELECT id, nextval('event_wire_seq'), ls, $4, false, w FROM unnest($1::text[], $2::bigint[], $3::jsonb[]) AS u(id, ls, w)
          ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, last_seen_ms = excluded.last_seen_ms, changed_ms = excluded.changed_ms, deleted = false, wire = excluded.wire`,
        [up.map((r) => r.id), up.map((r) => r.lastSeen), up.map((r) => pgJsonText(r.json)), now]);
      }
      if (gone.length) {
        await c.query(`UPDATE event_wire SET deleted = true, wire = NULL, seq = nextval('event_wire_seq'), changed_ms = $2
          WHERE id = ANY($1::text[]) AND NOT deleted`, [gone, now]);
      }
      if (purge) await c.query('DELETE FROM event_wire WHERE deleted AND changed_ms < $1', [now - TOMBSTONE_MS]);
      if (up.length || gone.length) await c.query("SELECT pg_notify('newsmap_wire', '')");
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    for (const r of up) published.set(r.id, r.f);
    for (const id of gone) published.delete(id);
    if (purge) purgedAt = now;
    stats.rounds++; stats.rows += up.length; stats.deleted += gone.length;
    stats.lastAt = new Date().toISOString(); stats.lastMs = Math.round(performance.now() - t0); stats.lastError = null;
  } catch (e) {
    for (const id of ids) pending.add(id); // tried again next round
    stats.failures++; stats.lastError = e.code || e.message;
    if (stats.failures % 30 === 1) console.warn(`[publish] public feed not written; will retry: ${stats.lastError}`);
  } finally { busy = false; }
}

// statusFn() -> { triage: { mode, label? }, problems: [public wording], ... } (index.js).
function writeStatus(statusFn) {
  let s;
  try { s = statusFn(); } catch { return; }
  const json = JSON.stringify(s);
  // Written when it changes, and at least every 30 s (the public tier treats an old status as a stalled pipeline).
  if (json === statusJson && Date.now() - statusAt < 30_000) return;
  statusJson = json; statusAt = Date.now();
  kvSet('public:status', { ...s, at: new Date().toISOString() });
}

export async function startPublisher({ status } = {}) {
  if (MEMORY || stats.started) return;
  stats.started = true;
  store.on('event.new', (e) => pending.add(e.id));
  store.on('event.update', (e) => pending.add(e.id));
  store.on('event.remove', (e) => pending.add(e.id));
  // What the table holds from the last run: every live row is checked against the store in the first round (their
  // fingerprints are unknown, so each live event is written once; rows of events no longer live are marked deleted).
  try {
    for (const r of (await getPool().query('SELECT id FROM event_wire WHERE NOT deleted')).rows) published.set(r.id, '');
  } catch (e) { console.warn(`[publish] could not read the public feed: ${e.code || e.message}`); }
  for (const id of store.events.keys()) pending.add(id);
  setInterval(round, PUBLISH_MS).unref();
  if (status) { writeStatus(status); setInterval(() => writeStatus(status), STATUS_MS).unref(); }
  round();
}

export const publisherStatus = () => ({ ...stats, pending: pending.size, published: published.size });
