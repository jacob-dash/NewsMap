import { EventEmitter } from 'node:events';
import { SeenSet, seenKeyText } from './seen.js';
import { config } from './config.js';
import { QueueRows } from './queue-rows.js';
import { fingerprint, tokens, tokensOf, jaccard, hoursAgo, haversineKm, quakeMagnitude, otherQuake } from './util.js';
import { translate } from './translate.js';
import { countryAnchor } from './gazetteer.js';
import { eventTags } from './tags.js';
import { take, kvGet, write, archiveSearch, archiveHay, mergeGet } from './pg/ready.js';
import { onShutdown, installSignals } from './shutdown.js';

// A pin at country level sits at the country's capital (see gazetteer CAPITALS), whichever pass set it.
function anchorCountryPin(e) {
  if (e.precision !== 'country' || !e.countryCode || e.lat == null) return false;
  const a = countryAnchor(e.countryCode);
  if (!a || (e.lat === a.lat && e.lon === a.lon)) return false;
  e.lat = a.lat; e.lon = a.lon;
  return true;
}

// The live events, queues and source yields live in PostgreSQL (server/pg): table events (one row per event, its
// JSON), table queue_items (one row per waiting item, queue-rows.js) and kv row 'sourceHealth'. Until 2026-12-09 they
// were data/newsmap.db (SQLite), and before that one state.json of ~27 MB rewritten every minute; server/pg/legacy.js
// imports the old files once.

// ---- Seen ids ----
// Over a million ids (every feed item of the last six days). In memory they are a compact table of 64-bit keys
// (seen.js), not the ids themselves; in the database they are table seen (key, time in seconds). New keys are written
// with each flush; expired ones are deleted once a day. (Until 2026-12-09 they were data/seen.txt.)

// Events that age out of the live store go to table archive (one row per event, the day it started), so the map can
// search past days and a pin's link keeps working. Each row is trimmed to what the page shows. Days older than
// ARCHIVE_DAYS are deleted. (Until 2026-12-09 these were data/archive/YYYY-MM-DD.jsonl files.)
// The archive row and the delete of the live row go out in one transaction, as part of a save (flushNow): until then the
// event waits in store.expired and its live row stays. Until 2026-12-24 the archive was written on its own, a failure was
// only logged, and the next save deleted the live row: every story that expired while the database was away was lost.
function archiveOp(e, archivedMs) {
  const day = String(e.firstSeen || e.lastUpdate).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const slim = { ...e, tags: eventTags(e), sources: e.sources.slice(-8), updates: (e.updates || []).slice(-6), archived: true };
  return { t: 'archive', id: String(e.id), day, archivedMs, hay: archiveHay(slim), data: slim };
}
const archivePruneOp = () => ({ t: 'archivePrune', before: new Date(Date.now() - config.archiveDays * 86400_000).toISOString().slice(0, 10) });

// Kept for callers of the file era; finished days are no longer files, so there is nothing to gzip.
export const gzipArchive = () => 0;

// Search the archive: free text over headline, summary, place, country and category; optional day range (inclusive,
// UTC) and a single event id. Anyone can ask for one (the map's "older" window, event links), so only two searches run
// at a time; a short queue waits behind them and anything beyond it is turned away, so a crowd of requests cannot hold
// the server (or the database) up.
const ARCHIVE_SCANS = 2, ARCHIVE_QUEUE = 20;
let scans = 0;
const waiting = [];
async function scanSlot() {
  if (scans < ARCHIVE_SCANS) { scans++; return; }
  if (waiting.length >= ARCHIVE_QUEUE) throw Object.assign(new Error('The archive is busy. Try again in a moment.'), { status: 503 });
  await new Promise((resolve) => waiting.push(resolve)); // the finishing search hands its slot straight over
}
function scanDone() { const next = waiting.shift(); if (next) next(); else scans--; }

export async function searchArchive(query = {}) {
  await scanSlot();
  try { return await archiveSearch(query); } finally { scanDone(); }
}

// Wide-net items (cheap model, pre-filtered, capped): low-trust tier 3/4 sources and the Google News country editions.
export const isWideItem = (it) => !it.direct && (it.trust || 1) <= 1 && ((it.tier || 1) >= 3 || /^gn:/.test(it.sourceId || ''));

// Two clocks per event. `lastUpdate` is the last development (the event was created, or the desk gave it a new
// headline): it orders the feed and drives "just now". `lastSeen` is the last attached source of any kind: it keeps the
// event in the clustering window and decides expiry. A tenth outlet repeating a six-hour-old story must not bump it.
const activity = (e) => Date.parse(e.lastSeen || e.lastUpdate);

// The magnitude an event is about: its headline's, or its first report's.
const eventMagnitude = (e) => quakeMagnitude(e.headline) ?? quakeMagnitude(e.sources[0]?.title);
// Two entries of one earthquake catalogue (USGS) are two quakes by definition: a revised one keeps its link and attaches.
const twoFromOneCatalogue = (a, b) => Boolean(a.direct && b.direct && a.sources[0]?.sourceId === b.sources[0]?.sourceId && a.sources[0]?.url !== b.sources[0]?.url);
// Headline similarity from which two events count as one without asking a model (mergeDuplicates).
export const SAME = 0.6;

// Token sets of an event's most recent source titles (capped: the fuzzy-match budget).
const srcTokens = (e) => e.sources.slice(-10).map((src) => tokens(src.title));
const FUZZY_SOURCES = 100;

// The first entry and the newest ones stay. Without a cap one feed sending thousands of look-alike titles grew an
// event, and the state file written every minute, without end; some events had collected over 400 headline updates.
const sourceKey = (s) => s.url || `${s.sourceId}|${s.title}`;
const updateKey = (u) => `${u.ts}|${u.headline}`;
// What a merge may change on the event that stays, apart from its sources and updates.
const MERGED_FIELDS = ['headline', 'summary', 'lastUpdate', 'lastSeen', 'severity', 'score', 'maxTrust', 'sourceCount', 'status', 'lat', 'lon', 'place', 'country', 'countryCode', 'precision'];
const fieldsOf = (e) => Object.fromEntries(MERGED_FIELDS.map((k) => [k, e[k]]));
// Two events somebody took apart again (undoMerge) stay apart.
export const keptApart = (a, b) => Boolean(a.notSame?.includes(b.id) || b.notSame?.includes(a.id));
const MERGE_LOG_DAYS = 14;
const MAX_SOURCES = 4000, MAX_UPDATES = 200;
// Rows are written one per changed event, so a save every 15 s costs little and a restart loses at most that much.
const FLUSH_MS = 15_000;
const SWEEP_MS = 3600_000; // how often flush also looks for edits nobody marked
const capList = (list, max) => { if (list.length > max) list.splice(1, list.length - max); };
// A save is written as several bounded transactions, never one that grows with the backlog: event rows go FLUSH_ROWS
// (or FLUSH_BYTES of JSON) at a time, deletes and seen keys in chunks. Until 2026-12-21 a failed save folded everything
// into the next one, so after an outage the retry was one transaction too big to finish inside statement_timeout (60 s)
// and failed again, for ever. Committed batches stay saved; after a failure the rest waits RETRY_MIN_MS, doubling to
// RETRY_MAX_MS, before the next try (the shutdown save and an explicit force skip the wait).
const FLUSH_ROWS = 500, FLUSH_BYTES = 4 << 20, FLUSH_DELETES = 5_000, FLUSH_SEEN = 50_000;
const RETRY_MIN_MS = 15_000, RETRY_MAX_MS = 5 * 60_000;
// After the copy for older code (copyQueues), saves keep it up to date for this long: the restart script stops the server
// seconds after its last save.
const COPY_MS = 60_000;
// The triage queues are capped at QUEUE_MAX items. When a queue is full, items past the backlog age cutoff go first, then
// the lowest-ranked (keyword score when triage has registered one, then the oldest) until QUEUE_EVICT places are free,
// so a flood costs one sort per thousand items. Until 2026-12-21 a full queue refused the newest item instead, which
// left a stalled desk holding the oldest news and turning away the latest.
export const QUEUE_MAX = 20_000, QUEUE_EVICT = 1_000;
// An item's age for the backlog cutoff: publication time, or when it was queued when it has none.
export const itemTime = (it) => { const t = Date.parse(it.ts); return Number.isFinite(t) ? t : it.qAt || 0; };
// The backlog age cutoff (ms since epoch) or 0 when BACKLOG_MAX_AGE_HOURS=0 turns it off.
export const backlogCutoff = (now = Date.now()) => (config.backlogMaxAgeHours > 0 ? now - config.backlogMaxAgeHours * 3600_000 : 0);

class Store extends EventEmitter {
  constructor() {
    super();
    this.events = new Map();     // eventId -> event
    this.seen = new SeenSet();   // itemId -> ts (dedupe), 12 bytes an id
    this.seenNew = { k: [], ts: [] }; // keys not yet written to table seen
    this.seenPrunedAt = Date.now();
    this.queue = [];             // curated / trusted items waiting for triage (main model)
    this.wideQueue = [];         // wide-net items (tier 3/4, trust 1) waiting for stage 1 (pre-filtered, capped)
    this.undoing = new Set();    // merges being taken back right now
    this.candidates = [];        // items that passed stage 1, waiting for the desk (stage 2)
    this.queueRows = new QueueRows(); // what table queue_items holds of the three
    this.copyUntil = 0;          // see copyQueues
    this.sourceHealth = new Map();
    this.stats = { ingested: 0, triaged: 0, shown: 0, dropped: 0, apiCalls: 0, apiErrors: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, startedAt: new Date().toISOString(), lastTriageAt: null, lastError: null, mode: 'heuristic' };
    // What the next flush writes: `dirty` = the queues and source yields (anyone may set it); `changed` = ids of events
    // edited since (touch). Events added or removed without either are found by comparing with `saved`.
    this.dirty = false;
    this.changed = new Set();
    this.saved = new Map();      // eventId -> fingerprint of the row in the database
    this.expired = new Map();    // eventId -> event that aged out and is not in the archive yet (see archiveOp)
    this.mergeLog = new Map();   // merged event id -> its merge log operation, until the next save
    this.sweptAt = Date.now();
    this.lastFlush = null;       // { at, ms, rows, deleted, bytes } of the last save that wrote anything
    this.flushing = null;        // the save in flight (one at a time)
    this.saveRetry = null;       // after a failed save: { failures, error, at, nextAt } until a save completes
    this.itemScore = null;       // ranks queued items for eviction (higher = keep); set by triage
    this.load();
    // Every FLUSH_MS (skipped while a failed save backs off), and on the way out (shutdown.js).
    setInterval(() => this.flush(), FLUSH_MS).unref();
    setInterval(() => this.prune(), 10 * 60_000).unref();
    setInterval(() => { try { this.mergeDuplicates(); } catch (e) { console.error('[store] merge', e); } }, 2 * 60_000).unref();
    setTimeout(() => this.mergeDuplicates(), 2_000).unref();
  }

  // Marks an event as edited, so the next flush saves its row.
  touch(e) { if (e?.id) this.changed.add(e.id); }

  load() {
    try {
      for (const e of take('events')) {
        if (!e?.id) continue;
        this.saved.set(e.id, fingerprint(JSON.stringify(e))); // the row as saved, for the hourly check
        // One-time backfill for events saved before the two clocks existed: activity moves to lastSeen, and the
        // development time becomes the last headline change (or the start, when there was none).
        if (!e.lastSeen) {
          e.lastSeen = e.lastUpdate;
          const upd = (e.updates || []).map((u) => Date.parse(u.ts)).filter(Number.isFinite);
          e.lastUpdate = new Date(Math.max(Date.parse(e.firstSeen), ...upd)).toISOString();
          this.touch(e);
        }
        if (anchorCountryPin(e)) this.touch(e);
        this.events.set(e.id, e);
      }
      const seen = take('seen')[0];
      if (seen) for (let i = 0; i < seen.n; i++) this.seen.setKey(seen.hi[i], seen.lo[i], seen.ts[i]);
      // Per-source yield counters (items sent on, items that became or joined an event) survive restarts; the poll
      // state does not, so a feed starts "pending" again but keeps its record.
      for (const [id, h] of kvGet('sourceHealth', []) || []) this.sourceHealth.set(id, { ok: 0, fail: 0, items: h.items || 0, shown: h.shown || 0 });
      // Re-split persisted queues so wide-net items never end up on the main model after a restart.
      const q = this.queueRows.load(take('queues')[0]);
      const all = [...q.queue, ...q.wideQueue];
      this.queue = all.filter((it) => !isWideItem(it));
      this.wideQueue = all.filter(isWideItem);
      this.candidates = q.candidates;
      if (this.queueRows.whole) this.dirty = true; // read from the old kv row: the first save makes them rows
      console.log(`[store] loaded ${this.events.size} events, ${this.seen.size} seen ids, ${this.queue.length} + ${this.wideQueue.length} queued items`);
      for (const e of this.recentEvents(24, 400)) this.translateEvent(e);
    } catch (e) { console.error('[store] load', e.message); }
    this.prune();
  }

  // Saves what changed since the last flush: the rows of edited, new and removed events, new seen keys, and the queues
  // when `dirty`. Hourly (and on the way out, `sweep`) every event's JSON is also compared with what was saved, which
  // catches an edit made in place without touch(); that costs one stringify of the store an hour.
  // Of the queues only the rows that changed are written (queue-rows.js).
  // The work goes out as bounded transactions (see FLUSH_ROWS), in this order: event rows, deletes, the queues with the
  // first chunk of seen keys, the other seen keys. Seen keys go last because a key saved without the queue row or event
  // holding its item would lose the item after a crash, while the other way round only repeats it. The queues and the
  // count of seen keys are taken when the save starts, so the saved queues hold every item whose key goes out.
  // Each batch is marked saved when it commits. A failure ends the save, leaves the rest pending and sets `saveRetry`;
  // the periodic save then waits out a backoff (RETRY_MIN_MS doubling to RETRY_MAX_MS) unless `force` (shutdown).
  // Returns a promise that resolves either way. A flush called while one is running waits for it and then runs.
  flush(opts = {}) {
    const run = () => this.flushNow(opts).finally(() => { if (this.flushing === p) this.flushing = null; });
    const p = this.flushing ? this.flushing.then(run) : run();
    this.flushing = p;
    return p;
  }

  async flushNow({ sweep = Date.now() - this.sweptAt >= SWEEP_MS, force = false } = {}) {
    if (!force && this.saveRetry && Date.now() < this.saveRetry.nextAt) return;
    const t0 = performance.now();
    const ids = new Set(this.changed), gone = [], json = new Map();
    for (const id of this.saved.keys()) if (!this.events.has(id)) gone.push(id);
    for (const [id, e] of this.events) {
      if (!this.saved.has(id)) ids.add(id);
      else if (sweep && !ids.has(id)) { const j = JSON.stringify(e); if (fingerprint(j) !== this.saved.get(id)) { ids.add(id); json.set(id, j); } }
    }
    if (sweep) this.sweptAt = Date.now();
    if (!this.dirty && !ids.size && !gone.length && !this.expired.size && !this.mergeLog.size && !this.seenNew.k.length) return;
    // The queues as they are now (copies: triage keeps working while the batches go out), and how many seen keys this
    // save covers (keys marked meanwhile wait for the next one).
    let queues = null;
    if (this.dirty) {
      this.dirty = false;
      const health = [...this.sourceHealth.entries()].filter(([, h]) => h.items).map(([id, h]) => [id, { items: h.items, shown: h.shown || 0 }]);
      queues = { health, lists: { queue: this.queue.slice(), wideQueue: this.wideQueue.slice(0, 5000), candidates: this.candidates.slice() } };
    }
    let seenLeft = this.seenNew.k.length;
    const pending = [...ids];
    const done = { rows: 0, deleted: 0, seen: 0, queued: 0, bytes: 0, batches: 0 };
    let i = 0;
    try {
      // 1. Event rows. A batch is turned into JSON just before it goes (a backlog is never held as text all at once),
      // and its ids leave `changed` then, so an edit made while it is in flight marks the event again.
      while (i < pending.length) {
        const ops = [], prints = new Map();
        let bytes = 0;
        const start = i;
        for (; i < pending.length && ops.length < FLUSH_ROWS && bytes < FLUSH_BYTES; i++) {
          const id = pending[i], e = this.events.get(id);
          this.changed.delete(id);
          if (!e) continue;
          // The row is the event as it is now; the fingerprint is of the same text, so a later edit shows up as a change.
          const j = json.get(id) || JSON.stringify(e);
          ops.push({ t: 'event', id, lastSeenMs: activity(e) || Date.now(), json: j });
          prints.set(id, fingerprint(j)); bytes += j.length;
        }
        if (!ops.length) continue;
        try { await write(ops); } catch (err) { i = start; throw err; }
        for (const [id, p] of prints) this.saved.set(id, p);
        done.rows += ops.length; done.bytes += bytes; done.batches++;
      }
      // 2. Expired events: into the archive and out of the live table in one transaction, or neither.
      const expired = [...this.expired.values()];
      for (let d = 0; d < expired.length; d += FLUSH_ROWS) {
        const part = expired.slice(d, d + FLUSH_ROWS).filter((e) => !this.events.has(e.id));
        const at = Date.now();
        await write([...part.map((e, n) => archiveOp(e, at + n)).filter(Boolean), ...part.map((e) => ({ t: 'eventDel', id: e.id })), ...(d ? [] : [archivePruneOp()])]);
        for (const e of expired.slice(d, d + FLUSH_ROWS)) this.expired.delete(e.id);
        for (const e of part) this.saved.delete(e.id);
        done.deleted += part.length; done.batches++;
      }
      // Merges and taken-back merges: the record goes with the delete of the row it describes, or neither does.
      for (const [id, op] of [...this.mergeLog]) {
        const del = op.t === 'merge' && !this.events.has(id) && this.saved.has(id);
        // The kept event with what it took over goes along: a merge made while this save was running is not in it yet.
        const keep = op.t === 'merge' && this.changed.has(op.keepId) ? this.events.get(op.keepId) : null;
        const j = keep && JSON.stringify(keep);
        if (keep) this.changed.delete(keep.id);
        try { await write([op, ...(keep ? [{ t: 'event', id: keep.id, lastSeenMs: activity(keep) || Date.now(), json: j }] : []), ...(del ? [{ t: 'eventDel', id }] : []), { t: 'mergePrune', before: Date.now() - MERGE_LOG_DAYS * 86400_000 }]); } catch (e) { if (keep) this.changed.add(keep.id); throw e; }
        if (keep) this.saved.set(keep.id, fingerprint(j));
        if (this.mergeLog.get(id) === op) this.mergeLog.delete(id);
        if (del) { this.saved.delete(id); done.deleted++; }
        done.batches++;
      }
      // Events removed by hand or by a merge. An id that came back meanwhile is left alone (it is saved as new next time).
      for (let d = 0; d < gone.length; d += FLUSH_DELETES) {
        const part = gone.slice(d, d + FLUSH_DELETES).filter((id) => !this.events.has(id) && !this.expired.has(id) && this.saved.has(id));
        if (!part.length) continue;
        await write(part.map((id) => ({ t: 'eventDel', id })));
        for (const id of part) this.saved.delete(id);
        done.deleted += part.length; done.batches++;
      }
      // 3. The queues with the first chunk of seen keys, then the other chunks.
      while (queues || seenLeft > 0) {
        const n = Math.min(seenLeft, FLUSH_SEEN);
        const k = this.seenNew.k.slice(0, n), ts = this.seenNew.ts.slice(0, n);
        const items = queues && this.queueRows.changes(queues.lists);
        const ops = queues ? [...items.ops, { t: 'kv', key: 'sourceHealth', value: queues.health }] : [];
        if (items?.ops.length && Date.now() < this.copyUntil) ops.push({ t: 'queueCopy' });
        if (n) ops.push({ t: 'seen', k, ts });
        await write(ops);
        if (items) { items.saved(); done.queued = items.rows + items.deleted; }
        // Only now taken off the pending list (markSeen only appends, so the first n are still these keys).
        if (n) { this.seenNew.k.splice(0, n); this.seenNew.ts.splice(0, n); }
        queues = null; seenLeft -= n; done.seen += n; done.batches++;
      }
      this.saveRetry = null;
      this.lastFlush = { at: new Date().toISOString(), ms: Math.round(performance.now() - t0), ...done, sweep };
    } catch (e) {
      // What committed stays saved; the rest is pending again for the next try, after the backoff. A transient failure
      // (the database restarting) must not kill the server or lose the changes.
      for (let r = i; r < pending.length; r++) if (this.events.has(pending[r])) this.changed.add(pending[r]);
      if (queues) this.dirty = true;
      const failures = (this.saveRetry?.failures || 0) + 1, wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (failures - 1));
      const error = e.code || e.message || 'database error';
      this.saveRetry = { failures, error, at: new Date().toISOString(), nextAt: Date.now() + wait };
      if (done.batches) this.lastFlush = { at: new Date().toISOString(), ms: Math.round(performance.now() - t0), ...done, sweep, partial: true };
      console.warn(`[store] save failed after ${done.batches} batch(es); will retry in ${Math.round(wait / 1000)} s: ${error}`);
    }
  }

  // The queues as the one kv row that code from before 2026-12-27 reads, so going back to it loses nothing: written on
  // the way out only (it is 4 MB). Load ignores it while it carries the mark `rows`; older code writes it without.
  copyQueues() {
    if (this.queueRows.whole) return Promise.resolve(); // the kv row still is the truth
    this.copyUntil = Date.now() + COPY_MS;
    return write([{ t: 'queueCopy' }]).catch((e) => console.warn(`[store] the queues were not copied for older code: ${e.code || e.message}`));
  }

  prune() {
    const cutoff = hoursAgo(config.maxAgeHours);
    for (const [id, e] of this.events) if (activity(e) < cutoff) { this.events.delete(id); this.expired.set(id, e); }
    if (this.expired.size) this.flush(); // not forced: while the database is away this waits for the next try with the rest
    const seenCutoff = hoursAgo(config.maxAgeHours * 2);
    this.seen.prune(seenCutoff);
    if (Date.now() - this.seenPrunedAt > 24 * 3600_000) {
      this.seenPrunedAt = Date.now();
      write([{ t: 'seenPrune', before: Math.floor(seenCutoff / 1000) }]).catch((e) => console.warn(`[store] seen prune failed: ${e.code || e.message}`));
    }
  }

  // Yield bookkeeping per source: `items` = items that entered the queues, `shown` = items that became an event or
  // joined one. A wide-net feed with hundreds of items and nothing shown is polled less often and ranked lower.
  creditSource(sourceId) {
    if (!sourceId) return;
    const h = this.sourceHealth.get(sourceId) || { ok: 0, fail: 0 };
    h.shown = (h.shown || 0) + 1; h.quiet = false;
    this.sourceHealth.set(sourceId, h);
  }

  hasSeen(id) { return this.seen.has(id); }
  markSeen(id) { const now = Date.now(); this.seen.set(id, now); this.seenNew.k.push(seenKeyText(this.seen.kh, this.seen.kl)); this.seenNew.ts.push(Math.floor(now / 1000)); }

  enqueue(item) {
    item.qAt = Date.now();
    const cutoff = backlogCutoff(item.qAt);
    // Already past the backlog cutoff (a feed's old items, a slow poll): it would only be dropped later.
    if (cutoff && itemTime(item) < cutoff) { this.stats.stale = (this.stats.stale || 0) + 1; return; }
    const q = isWideItem(item) ? this.wideQueue : this.queue;
    // A queue this long is a flood or a stalled desk, not news: room is made at the stale, weak and old end.
    if (q.length >= QUEUE_MAX) this.evict(q, cutoff);
    q.push(item);
    this.stats.ingested++; this.dirty = true;
  }

  // Frees at least QUEUE_EVICT places in a full queue: every item past the cutoff, then the lowest-ranked of the rest
  // (`itemScore` ascending when triage has set one, oldest first among equals). The order of what stays is kept.
  // Dropped items were counted as ingested, so they count as triaged too (stale or overflow), as pruneStale does.
  evict(q, cutoff = backlogCutoff()) {
    const need = q.length - QUEUE_MAX + QUEUE_EVICT;
    const drop = new Set();
    if (cutoff) for (const it of q) if (itemTime(it) < cutoff) drop.add(it);
    const stale = drop.size;
    if (drop.size < need) {
      const score = this.itemScore;
      const ranked = [];
      for (const it of q) if (!drop.has(it)) ranked.push([score ? Number(score(it)) || 0 : 0, itemTime(it), it]);
      ranked.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      for (let i = 0; drop.size < need && i < ranked.length; i++) drop.add(ranked[i][2]);
    }
    let w = 0;
    for (let r = 0; r < q.length; r++) if (!drop.has(q[r])) q[w++] = q[r];
    q.length = w;
    this.stats.stale = (this.stats.stale || 0) + stale;
    this.stats.overflow = (this.stats.overflow || 0) + (drop.size - stale);
    this.stats.triaged += drop.size;
    this.dirty = true;
  }
  get queued() { return this.queue.length + this.wideQueue.length + this.candidates.length; }

  // Newest activity first. Each event's time is parsed once: sorting on activity() parsed two dates per comparison
  // (about 100,000 parses and 16 ms a call on a full map, and the triage loop calls this often).
  recentEvents(hours = 12, limit = 80) {
    const cutoff = hoursAgo(hours), hits = [];
    for (const e of this.events.values()) { const t = activity(e); if (t >= cutoff) hits.push([t, e]); }
    hits.sort((a, b) => b[0] - a[0]);
    const out = new Array(Math.min(limit, hits.length));
    for (let i = 0; i < out.length; i++) out[i] = hits[i][1];
    return out;
  }

  listEvents(hours = 24) {
    const cutoff = hoursAgo(hours);
    return [...this.events.values()].filter((e) => activity(e) >= cutoff);
  }

  // Cheap local duplicate check: does this headline closely match a recent event's headline or one of its newest
  // FUZZY_SOURCES source titles? A story the world reports on carries thousands of titles; comparing every one cost
  // three times the work (and the token cache) for matches the newest hundred and the headline already catch.
  // `pool` lets a caller checking many titles in a row build the list of recent events once (see fuzzyPool).
  fuzzyPool(hours = 24) { return this.recentEvents(hours, 400); }
  findFuzzyMatch(title, hours = 24, threshold = 0.6, pool = this.fuzzyPool(hours)) {
    const t = tokens(title);
    if (t.size < 3) return null;
    // jaccard(t, b), with the title's words in an array: one title is compared with some 4,000 others, and walking a
    // Set made a new iterator for each of them (the largest single source of garbage in this server).
    const words = [...t], n = words.length, magnitude = quakeMagnitude(title);
    const score = (b) => { if (!b.size) return 0; let inter = 0; for (let i = 0; i < n; i++) if (b.has(words[i])) inter++; return inter / (n + b.size - inter); };
    let best = null, bestScore = 0;
    for (const e of pool) {
      if (magnitude != null && otherQuake(magnitude, eventMagnitude(e))) continue; // an aftershock is not the main quake
      let s = score(tokensOf(e.headline));
      for (let i = Math.max(0, e.sources.length - FUZZY_SOURCES); i < e.sources.length; i++) { const x = score(tokensOf(e.sources[i].title)); if (x > s) s = x; }
      if (s > bestScore) { bestScore = s; best = e; }
    }
    return bestScore >= threshold ? best : null;
  }

  // Headline similarity of two events: best Jaccard between either headline and the other's headline or recent
  // source titles (outlets word the same incident differently; one of them usually comes close).
  pairScore(a, b, ta = tokens(a.headline), tb = tokens(b.headline), sa = srcTokens(a), sb = srcTokens(b)) {
    let s = jaccard(ta, tb);
    for (const t of sb) s = Math.max(s, jaccard(ta, t));
    for (const t of sa) s = Math.max(s, jaccard(tb, t));
    return s;
  }

  // What rules two events out as one before any words are compared.
  mayBeOne(a, b, hours = 24) {
    if (a.countryCode && b.countryCode && a.countryCode !== b.countryCode) return false;
    return !twoFromOneCatalogue(a, b) && !keptApart(a, b) && (hours === Infinity || Math.abs(Date.parse(a.firstSeen) - Date.parse(b.firstSeen)) <= hours * 3600_000);
  }

  // Pairs of recent events that may be one incident: compatible country, first seen within `hours` of each other,
  // similarity in [min, max). A pair with the same place name and category qualifies at half the floor (two outlets
  // can describe one crash with hardly a word in common). Newest event first in each pair, best pairs first.
  duplicateCandidates(min, max = Infinity, hours = 12) {
    const recent = this.recentEvents(24, 600);
    // Tokens and start times once per event, not once per pair: 600 events are 180,000 pairs.
    const pre = recent.map((e) => ({ t: tokens(e.headline), s: srcTokens(e), first: Date.parse(e.firstSeen), mag: eventMagnitude(e) }));
    const out = [];
    for (let i = 0; i < recent.length; i++) for (let j = i + 1; j < recent.length; j++) {
      const a = recent[i], b = recent[j];
      const apart = Math.abs(pre[i].first - pre[j].first);
      if (apart > hours * 3600_000 || !this.mayBeOne(a, b, Infinity)) continue;
      let score = this.pairScore(a, b, pre[i].t, pre[j].t, pre[i].s, pre[j].s);
      // Two magnitudes too far apart for one quake: never merged on the words alone, the model may still say they are one.
      if (score >= SAME && otherQuake(pre[i].mag, pre[j].mag)) score = SAME - 0.01;
      // Same place name, or pinned within 60 km of each other and started within six hours: two outlets can describe
      // one attack with hardly a word in common ("truck bomb hits police station" / "explosion on Pan-American highway").
      const near = (a.place && a.place === b.place && a.category === b.category)
        || (a.lat != null && b.lat != null && apart <= 6 * 3600_000 && haversineKm(a.lat, a.lon, b.lat, b.lon) <= 60);
      if (score < max && (score >= min || (near && score >= min / 2))) out.push({ a, b, score });
    }
    return out.sort((x, y) => y.score - x.score);
  }

  // Fold `drop` into `keep`: sources, updates, status; the newer headline wins; a missing location is filled in.
  // What went and what changed is kept in the merge log (table merges, 14 days), so undoMerge can take it back.
  // `by`: 'local' (near-identical headlines) or 'model'.
  mergeEvents(keep, drop, { by = 'local' } = {}) {
    const had = new Set(keep.sources.map(sourceKey)), hadUpdates = new Set(keep.updates.map(updateKey));
    const record = { by, drop: structuredClone(drop), before: fieldsOf(keep) };
    // A source without a URL is never "the same" as another one on that ground alone.
    const urls = new Set(keep.sources.map((x) => x.url).filter(Boolean));
    for (const src of drop.sources) if (!src.url || !urls.has(src.url)) { keep.sources.push(src); if (src.url) urls.add(src.url); }
    capList(keep.sources, MAX_SOURCES);
    keep.updates.push(...drop.updates);
    if (drop.headline && drop.headline !== keep.headline && !keep.updates.some((u) => u.headline === drop.headline)) {
      const last = drop.sources[drop.sources.length - 1] || {};
      keep.updates.push({ ts: drop.lastUpdate, headline: drop.headline, summary: drop.summary || '', source: last.name || '', url: last.url || '' });
    }
    keep.updates.sort((x, y) => Date.parse(x.ts) - Date.parse(y.ts)); // two timelines interleave
    capList(keep.updates, MAX_UPDATES);
    keep.sourceCount = new Set(keep.sources.map((x) => x.sourceId)).size;
    keep.maxTrust = Math.max(keep.maxTrust || 0, drop.maxTrust || 0);
    keep.severity = Math.max(keep.severity, drop.severity); keep.score = Math.max(keep.score, drop.score);
    if (Date.parse(drop.lastUpdate) > Date.parse(keep.lastUpdate)) { keep.lastUpdate = drop.lastUpdate; keep.headline = drop.headline; keep.summary = drop.summary || keep.summary; }
    if (activity(drop) > activity(keep)) keep.lastSeen = drop.lastSeen || drop.lastUpdate;
    if (keep.lat == null && drop.lat != null) { keep.lat = drop.lat; keep.lon = drop.lon; keep.place = drop.place; keep.country = drop.country; keep.countryCode = drop.countryCode; keep.precision = drop.precision; }
    if (keep.sourceCount >= 3 || (keep.sourceCount >= 2 && keep.maxTrust >= 3)) keep.status = 'confirmed'; else if (keep.sourceCount >= 2) keep.status = 'developing';
    record.after = fieldsOf(keep);
    record.sources = keep.sources.map(sourceKey).filter((k) => !had.has(k));
    record.updates = keep.updates.map(updateKey).filter((k) => !hadUpdates.has(k));
    this.mergeLog.set(drop.id, { t: 'merge', id: drop.id, keepId: keep.id, at: Date.now(), json: JSON.stringify(record), by, headline: drop.headline, into: record.before.headline });
    this.events.delete(drop.id); this.touch(keep);
    this.emit('event.remove', { id: drop.id });
    this.emit('event.update', keep);
    return keep;
  }

  // Takes a merge back: the event that went is on the map again as it was, and the one it went into loses what it had
  // taken over (sources, updates, and headline, place and the like where nothing newer replaced them). The two are never
  // joined again. Works when the kept event was itself merged away since (the sources are then in that one).
  // Returns the restored event, or null for an unknown id.
  async undoMerge(id) {
    if (this.undoing.has(id)) return null;
    this.undoing.add(id);
    try { return await this.takeBack(id); } finally { this.undoing.delete(id); }
  }
  async takeBack(id) {
    await this.flush({ force: true }); // the record may still wait in mergeLog
    const row = await mergeGet(id);
    if (!row || this.events.has(id)) return null;
    const { drop, before, after, sources, updates } = row.data;
    let keep = this.events.get(row.keep_id);
    const direct = Boolean(keep);
    for (let next = row.keep_id, hops = 0; !keep && hops < 10; hops++) {
      next = (await mergeGet(next))?.keep_id;
      if (!next) break;
      keep = this.events.get(next);
    }
    if (keep) {
      const gone = new Set(sources), goneUpdates = new Set(updates);
      const left = keep.sources.filter((s) => !gone.has(sourceKey(s)));
      if (left.length) keep.sources = left;
      keep.updates = keep.updates.filter((u) => !goneUpdates.has(updateKey(u)));
      for (const k of direct ? MERGED_FIELDS : ['headline', 'summary', 'severity', 'score']) if (JSON.stringify(keep[k]) === JSON.stringify(after[k])) { if (before[k] === undefined) delete keep[k]; else keep[k] = before[k]; }
      keep.sourceCount = new Set(keep.sources.map((x) => x.sourceId)).size;
      drop.notSame = [...new Set([...(drop.notSame || []), row.keep_id, keep.id])];
      this.upsertEvent(keep);
    }
    this.events.set(id, drop); this.touch(drop);
    this.emit('event.new', drop);
    this.mergeLog.set(id, { t: 'mergeDel', id });
    await this.flush({ force: true });
    console.log(`[store] merge undone: "${drop.headline.slice(0, 80)}"${keep ? ` out of "${keep.headline.slice(0, 80)}"` : ''}`);
    return drop;
  }

  // Safety net: merge events that are clearly the same incident (near-identical headlines, same country, started within
  // six hours of each other) without asking a model. Catches duplicates from parallel triage batches or the heuristic
  // fallback. Looser matches are judged by the desk's merge check (triage.js).
  mergeDuplicates() {
    const gone = new Set();
    let merged = 0;
    for (const { a, b, score } of this.duplicateCandidates(SAME, Infinity, 6)) {
      // The candidates include pairs at one place from half that likeness on: those are for the model to judge, not to be
      // merged here (until 2026-12-24 they were, so two incidents in one city within six hours became one).
      if (score < SAME) continue;
      if (gone.has(a.id) || gone.has(b.id)) continue;
      const [keep, drop] = Date.parse(a.firstSeen) <= Date.parse(b.firstSeen) ? [a, b] : [b, a];
      this.mergeEvents(keep, drop); gone.add(drop.id); merged++;
    }
    if (merged) console.log(`[store] merged ${merged} duplicate event(s)`);
    return merged;
  }

  // A story that started more than FOLLOWUP_HOURS ago is settled: further outlets still attach to it (so it is not
  // reported twice), but it takes no new headline and does not move in the feed. A real development becomes an event
  // of its own, marked as a follow-up to this one (triage.js).
  isSettled(e) { return Date.now() - Date.parse(e.firstSeen) > config.followupHours * 3600_000; }

  // The live follow-up event for a settled story, if one started in the last `hours`: later developments join it
  // instead of each becoming another event.
  followUpOf(rootId, hours = 6) {
    const cutoff = hoursAgo(hours);
    let best = null;
    for (const e of this.events.values()) if (e.followsUp?.id === rootId && Date.parse(e.firstSeen) >= cutoff && (!best || e.firstSeen > best.firstSeen)) best = e;
    return best;
  }

  upsertEvent(event) {
    anchorCountryPin(event);
    const isNew = !this.events.has(event.id);
    this.events.set(event.id, event);
    this.touch(event);
    this.emit(isNew ? 'event.new' : 'event.update', event);
    if (isNew) { this.stats.shown++; this.translateEvent(event); }
    return event;
  }

  // English for what the desk did not write: raw outlet titles (the popup shows the last eight) and a headline that is
  // still an outlet title (keyword mode). Answers arrive later, in batches, and are pushed to clients as an update.
  translateEvent(event, n = 8) {
    for (const src of event.sources.slice(-n)) if (!src.titleEn) translate(src.title, src.lang, (en) => { src.titleEn = en; this.touch(event); this.emit('event.update', event); });
    const h = event.headline;
    translate(h, '', (en) => { if (event.headline === h && en !== h) { event.headlineOrig = h; event.headline = en; this.touch(event); this.emit('event.update', event); } });
  }

  addSourceToEvent(event, item, { headline, summary } = {}) {
    // An item without a URL (a bad link) is a duplicate only by outlet and title, never because another source lacks one too.
    if (event.sources.some((s) => (item.url && s.url === item.url) || (s.sourceId === item.sourceId && s.title === item.title))) return event;
    const src = { sourceId: item.sourceId, name: item.source, title: item.title, url: item.url, ts: item.ts, trust: item.trust, kind: item.kind, country: item.sourceCountry, lang: item.lang || '' };
    event.sources.push(src);
    capList(event.sources, MAX_SOURCES);
    this.creditSource(item.sourceId);
    translate(src.title, src.lang, (en) => { src.titleEn = en; this.touch(event); this.emit('event.update', event); });
    event.sourceCount = new Set(event.sources.map((s) => s.sourceId)).size;
    const now = new Date().toISOString();
    event.lastSeen = item.ts > (event.lastSeen || event.lastUpdate) ? item.ts : now;
    // Only a new headline from the desk is a development; a corroborating source leaves the event where it is.
    // The development is dated by when the article was published, never by when it reached us: an article that is
    // older than what the event already shows goes into the timeline and changes nothing else. (It used to take over
    // the headline and stamp the event "just now".)
    if (headline && headline !== event.headline) {
      const at = Math.min(Date.parse(item.ts) || 0, Date.now());
      event.updates.push({ ts: item.ts, headline, summary: summary || '', source: item.source, url: item.url });
      if (at > Date.parse(event.lastUpdate)) {
        event.headline = headline;
        if (summary) event.summary = summary;
        event.lastUpdate = new Date(at).toISOString();
      } else event.updates.sort((x, y) => Date.parse(x.ts) - Date.parse(y.ts));
      capList(event.updates, MAX_UPDATES);
    }
    event.maxTrust = Math.max(event.maxTrust || 0, item.trust);
    if (event.sourceCount >= 3 || (event.sourceCount >= 2 && event.maxTrust >= 3)) event.status = 'confirmed';
    else if (event.sourceCount >= 2) event.status = 'developing';
    return this.upsertEvent(event);
  }

  setSourceHealth(id, patch) {
    const h = this.sourceHealth.get(id) || { ok: 0, fail: 0 };
    Object.assign(h, patch);
    this.sourceHealth.set(id, h);
  }
}

export const store = new Store();
// The last save on the way out (shutdown.js: SIGINT/SIGTERM, the memory guard, the restart script's drain).
onShutdown(() => store.flush({ sweep: true, force: true }).then(() => store.copyQueues()));
installSignals();
