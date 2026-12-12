import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { SeenSet, seenKeyText } from './seen.js';
import { config } from './config.js';
import { tokens, tokensOf, jaccard, hoursAgo, haversineKm } from './util.js';
import { translate } from './translate.js';
import { countryAnchor } from './gazetteer.js';
import { eventTags } from './tags.js';
import { take, kvGet, write, archiveSearch, archiveHay } from './pg/ready.js';

// A pin at country level sits at the country's capital (see gazetteer CAPITALS), whichever pass set it.
function anchorCountryPin(e) {
  if (e.precision !== 'country' || !e.countryCode || e.lat == null) return false;
  const a = countryAnchor(e.countryCode);
  if (!a || (e.lat === a.lat && e.lon === a.lon)) return false;
  e.lat = a.lat; e.lon = a.lon;
  return true;
}

// The live events, queues and source yields live in PostgreSQL (server/pg): table events (one row per event, its
// JSON) and kv rows 'queues' and 'sourceHealth'. Until 2026-12-09 they were data/newsmap.db (SQLite), and before that
// one state.json of ~27 MB rewritten every minute; server/pg/legacy.js imports the old files once.
// A short fingerprint of an event's saved JSON, for the hourly check that catches edits nobody marked (see flush).
const fingerprint = (json) => crypto.createHash('sha1').update(json).digest('base64').slice(0, 12);

// ---- Seen ids ----
// Over a million ids (every feed item of the last six days). In memory they are a compact table of 64-bit keys
// (seen.js), not the ids themselves; in the database they are table seen (key, time in seconds). New keys are written
// with each flush; expired ones are deleted once a day. (Until 2026-12-09 they were data/seen.txt.)

// Events that age out of the live store go to table archive (one row per event, the day it started), so the map can
// search past days and a pin's link keeps working. Each row is trimmed to what the page shows. Days older than
// ARCHIVE_DAYS are deleted. (Until 2026-12-09 these were data/archive/YYYY-MM-DD.jsonl files.)
function archive(events) {
  const ops = [], now = Date.now();
  let n = 0;
  for (const e of events) {
    const day = String(e.firstSeen || e.lastUpdate).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const slim = { ...e, tags: eventTags(e), sources: e.sources.slice(-8), updates: (e.updates || []).slice(-6), archived: true };
    ops.push({ t: 'archive', id: String(e.id), day, archivedMs: now + n++, hay: archiveHay(slim), data: slim });
  }
  ops.push({ t: 'archivePrune', before: new Date(Date.now() - config.archiveDays * 86400_000).toISOString().slice(0, 10) });
  return write(ops).catch((e) => console.error('[store] archive', e.code || e.message));
}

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

// Token sets of an event's most recent source titles (capped: the fuzzy-match budget).
const srcTokens = (e) => e.sources.slice(-10).map((src) => tokens(src.title));
const FUZZY_SOURCES = 100;

// The first entry and the newest ones stay. Without a cap one feed sending thousands of look-alike titles grew an
// event, and the state file written every minute, without end; some events had collected over 400 headline updates.
const MAX_SOURCES = 4000, MAX_UPDATES = 200;
// Rows are written one per changed event, so a save every 15 s costs little and a restart loses at most that much.
const FLUSH_MS = 15_000;
const SWEEP_MS = 3600_000; // how often flush also looks for edits nobody marked
const capList = (list, max) => { if (list.length > max) list.splice(1, list.length - max); };

class Store extends EventEmitter {
  constructor() {
    super();
    this.events = new Map();     // eventId -> event
    this.seen = new SeenSet();   // itemId -> ts (dedupe), 12 bytes an id
    this.seenNew = { k: [], ts: [] }; // keys not yet written to table seen
    this.seenPrunedAt = Date.now();
    this.queue = [];             // curated / trusted items waiting for triage (main model)
    this.wideQueue = [];         // wide-net items (tier 3/4, trust 1) waiting for stage 1 (pre-filtered, capped)
    this.candidates = [];        // items that passed stage 1, waiting for the desk (stage 2)
    this.sourceHealth = new Map();
    this.stats = { ingested: 0, triaged: 0, shown: 0, dropped: 0, apiCalls: 0, apiErrors: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, startedAt: new Date().toISOString(), lastTriageAt: null, lastError: null, mode: 'heuristic' };
    // What the next flush writes: `dirty` = the queues and source yields (anyone may set it); `changed` = ids of events
    // edited since (touch). Events added or removed without either are found by comparing with `saved`.
    this.dirty = false;
    this.changed = new Set();
    this.saved = new Map();      // eventId -> fingerprint of the row in the database
    this.sweptAt = Date.now();
    this.lastFlush = null;       // { at, ms, rows, deleted, bytes } of the last save that wrote anything
    this.flushing = null;        // the save in flight (one at a time)
    this.load();
    // Every FLUSH_MS, and on SIGINT/SIGTERM. Seen keys are written in the same transaction so the two never disagree.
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
      const q = kvGet('queues', {}) || {};
      const all = [...(Array.isArray(q.queue) ? q.queue : []), ...(Array.isArray(q.wideQueue) ? q.wideQueue : [])];
      this.queue = all.filter((it) => !isWideItem(it));
      this.wideQueue = all.filter(isWideItem);
      this.candidates = Array.isArray(q.candidates) ? q.candidates : [];
      console.log(`[store] loaded ${this.events.size} events, ${this.seen.size} seen ids, ${this.queue.length} + ${this.wideQueue.length} queued items`);
      for (const e of this.recentEvents(24, 400)) this.translateEvent(e);
    } catch (e) { console.error('[store] load', e.message); }
    this.prune();
  }

  // Saves what changed since the last flush, in one transaction: the rows of edited, new and removed events, new seen
  // keys, and the queues when `dirty`. Hourly (and on the way out, `sweep`) every event's JSON is also compared with
  // what was saved, which catches an edit made in place without touch(); that costs one stringify of the store an hour.
  // Returns a promise for the save (resolves either way; a failure is logged and everything stays pending for the next
  // flush). A flush called while one is running waits for it and then runs.
  flush(opts = {}) {
    const run = () => this.flushNow(opts).finally(() => { if (this.flushing === p) this.flushing = null; });
    const p = this.flushing ? this.flushing.then(run) : run();
    this.flushing = p;
    return p;
  }

  async flushNow({ sweep = Date.now() - this.sweptAt >= SWEEP_MS } = {}) {
    const t0 = performance.now();
    const ids = new Set(this.changed), gone = [], json = new Map();
    for (const id of this.saved.keys()) if (!this.events.has(id)) gone.push(id);
    for (const [id, e] of this.events) {
      if (!this.saved.has(id)) ids.add(id);
      else if (sweep && !ids.has(id)) { const j = JSON.stringify(e); if (fingerprint(j) !== this.saved.get(id)) { ids.add(id); json.set(id, j); } }
    }
    if (sweep) this.sweptAt = Date.now();
    const seenNew = this.seenNew;
    if (!this.dirty && !ids.size && !gone.length && !seenNew.k.length) return;
    this.seenNew = { k: [], ts: [] };
    const wasDirty = this.dirty;
    this.dirty = false;
    let bytes = 0, rows = 0;
    const ops = [], prints = new Map();
    for (const id of ids) {
      const e = this.events.get(id);
      if (!e) continue;
      const j = json.get(id) || JSON.stringify(e);
      // The row is the event as it is now; the fingerprint is of the same text, so a later edit shows up as a change.
      ops.push({ t: 'event', id, lastSeenMs: activity(e) || Date.now(), json: j });
      prints.set(id, fingerprint(j)); bytes += j.length; rows++;
    }
    for (const id of gone) ops.push({ t: 'eventDel', id });
    if (seenNew.k.length) ops.push({ t: 'seen', k: seenNew.k, ts: seenNew.ts });
    if (wasDirty) {
      const health = [...this.sourceHealth.entries()].filter(([, h]) => h.items).map(([id, h]) => [id, { items: h.items, shown: h.shown || 0 }]);
      ops.push({ t: 'kv', key: 'queues', value: { queue: this.queue, wideQueue: this.wideQueue.slice(0, 5000), candidates: this.candidates } });
      ops.push({ t: 'kv', key: 'sourceHealth', value: health });
    }
    try {
      await write(ops);
      for (const [id, p] of prints) this.saved.set(id, p);
      for (const id of gone) this.saved.delete(id);
      for (const id of ids) this.changed.delete(id);
      this.lastFlush = { at: new Date().toISOString(), ms: Math.round(performance.now() - t0), rows, deleted: gone.length, seen: seenNew.k.length, bytes, sweep };
    } catch (e) {
      // Nothing is marked saved, so the next flush retries; a transient failure (the database restarting) must not
      // kill the server or lose the changes.
      if (wasDirty) this.dirty = true;
      this.seenNew = { k: seenNew.k.concat(this.seenNew.k), ts: seenNew.ts.concat(this.seenNew.ts) };
      console.warn(`[store] save failed; will retry: ${e.code || e.message || 'database error'}`);
    }
  }

  prune() {
    const cutoff = hoursAgo(config.maxAgeHours);
    const gone = [];
    for (const [id, e] of this.events) if (activity(e) < cutoff) { this.events.delete(id); gone.push(e); }
    if (gone.length) archive(gone);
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
    const q = isWideItem(item) ? this.wideQueue : this.queue;
    // A queue this long is a flood or a stalled desk, not news: the newest items are dropped and counted.
    if (q.length >= 20_000) { this.stats.overflow = (this.stats.overflow || 0) + 1; return; }
    q.push(item);
    this.stats.ingested++; this.dirty = true;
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
    const words = [...t], n = words.length;
    const score = (b) => { if (!b.size) return 0; let inter = 0; for (let i = 0; i < n; i++) if (b.has(words[i])) inter++; return inter / (n + b.size - inter); };
    let best = null, bestScore = 0;
    for (const e of pool) {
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

  // Pairs of recent events that may be one incident: compatible country, first seen within `hours` of each other,
  // similarity in [min, max). A pair with the same place name and category qualifies at half the floor (two outlets
  // can describe one crash with hardly a word in common). Newest event first in each pair, best pairs first.
  duplicateCandidates(min, max = Infinity, hours = 12) {
    const recent = this.recentEvents(24, 600);
    // Tokens and start times once per event, not once per pair: 600 events are 180,000 pairs.
    const pre = recent.map((e) => ({ t: tokens(e.headline), s: srcTokens(e), first: Date.parse(e.firstSeen) }));
    const out = [];
    for (let i = 0; i < recent.length; i++) for (let j = i + 1; j < recent.length; j++) {
      const a = recent[i], b = recent[j];
      if (a.countryCode && b.countryCode && a.countryCode !== b.countryCode) continue;
      const apart = Math.abs(pre[i].first - pre[j].first);
      if (apart > hours * 3600_000) continue;
      const score = this.pairScore(a, b, pre[i].t, pre[j].t, pre[i].s, pre[j].s);
      // Same place name, or pinned within 60 km of each other and started within six hours: two outlets can describe
      // one attack with hardly a word in common ("truck bomb hits police station" / "explosion on Pan-American highway").
      const near = (a.place && a.place === b.place && a.category === b.category)
        || (a.lat != null && b.lat != null && apart <= 6 * 3600_000 && haversineKm(a.lat, a.lon, b.lat, b.lon) <= 60);
      if (score < max && (score >= min || (near && score >= min / 2))) out.push({ a, b, score });
    }
    return out.sort((x, y) => y.score - x.score);
  }

  // Fold `drop` into `keep`: sources, updates, status; the newer headline wins; a missing location is filled in.
  mergeEvents(keep, drop) {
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
    this.events.delete(drop.id); this.touch(keep);
    this.emit('event.remove', { id: drop.id });
    this.emit('event.update', keep);
    return keep;
  }

  // Safety net: merge events that are clearly the same incident (near-identical headlines, same country, started within
  // six hours of each other) without asking a model. Catches duplicates from parallel triage batches or the heuristic
  // fallback. Looser matches are judged by the desk's merge check (triage.js).
  mergeDuplicates() {
    const gone = new Set();
    let merged = 0;
    for (const { a, b } of this.duplicateCandidates(0.6, Infinity, 6)) {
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
// The last save on the way out, given up to 5 s.
const finalSave = () => Promise.race([store.flush({ sweep: true }), new Promise((r) => setTimeout(r, 5000).unref())]).finally(() => process.exit(0));
process.on('SIGINT', finalSave);
process.on('SIGTERM', finalSave);
