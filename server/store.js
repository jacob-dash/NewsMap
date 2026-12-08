import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { SeenSet, readSeen, writeSeen, compactSeenFile, seenLine } from './seen.js';
import { DATA_DIR, config } from './config.js';
import { tokens, tokensOf, jaccard, hoursAgo, haversineKm } from './util.js';
import { translate } from './translate.js';
import { countryAnchor } from './gazetteer.js';

// A pin at country level sits at the country's capital (see gazetteer CAPITALS), whichever pass set it.
function anchorCountryPin(e) {
  if (e.precision !== 'country' || !e.countryCode || e.lat == null) return false;
  const a = countryAnchor(e.countryCode);
  if (!a || (e.lat === a.lat && e.lon === a.lon)) return false;
  e.lat = a.lat; e.lon = a.lon;
  return true;
}

const STATE_FILE = path.join(DATA_DIR, 'state.json');
const ARCHIVE_DIR = path.join(DATA_DIR, 'archive');

// ---- Seen ids ----
// Over a million ids (every feed item of the last six days). They used to be saved with the rest of the state every
// 30 s: a 90 MB file rebuilt in memory each time, which froze the server for a moment and now and then pushed the
// heap to the restart limit. They live in their own file now: new ids are appended, and the whole file is rewritten
// in small pieces at startup and once a day. One id per line: "<id> <time in base 36>". In memory they are a compact
// table of 64-bit keys (seen.js), not the ids themselves, so that rewrite filters the file rather than dumping memory.
const SEEN_FILE = path.join(DATA_DIR, 'seen.txt');

// Events that age out of the live store are appended to data/archive/YYYY-MM-DD.jsonl (the day they started), so the
// map can search past days and a pin's link keeps working. One line per event, trimmed to what the page shows.
function archive(events) {
  try {
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
    const byDay = new Map();
    for (const e of events) {
      const day = String(e.firstSeen || e.lastUpdate).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      const slim = { ...e, sources: e.sources.slice(-8), updates: (e.updates || []).slice(-6), archived: true };
      (byDay.get(day) || byDay.set(day, []).get(day)).push(JSON.stringify(slim));
    }
    for (const [day, lines] of byDay) fs.appendFileSync(path.join(ARCHIVE_DIR, `${day}.jsonl`), lines.join('\n') + '\n');
    // Keep ARCHIVE_DAYS of history.
    const keep = config.archiveDays;
    for (const f of fs.readdirSync(ARCHIVE_DIR)) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < new Date(Date.now() - keep * 86400_000).toISOString().slice(0, 10)) fs.unlinkSync(path.join(ARCHIVE_DIR, f));
  } catch (e) { console.error('[store] archive', e.message); }
}

// Search the archive: free text over headline, summary, place and country; optional day range (inclusive, UTC) and
// a single event id. Files are read newest first until `limit` hits are found; a month of days is a few MB.
// A search reads day files from disk. Anyone can ask for one (the map's "older" window, event links), so the reads are
// asynchronous and only two searches run at a time; a short queue waits behind them and anything beyond it is turned
// away, so a crowd of requests cannot hold the server up.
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
  try { return await scanArchive(query); } finally { scanDone(); }
}
async function scanArchive({ q = '', from = '', to = '', id = '', limit = 200 }) {
  const out = [];
  let files = [];
  try { files = (await fs.promises.readdir(ARCHIVE_DIR)).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse(); } catch { return out; }
  const terms = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  for (const f of files) {
    const day = f.slice(0, 10);
    if ((from && day < from) || (to && day > to)) continue;
    let text = '';
    try { text = await fs.promises.readFile(path.join(ARCHIVE_DIR, f), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      if (id && !line.includes(`"id":"${id}"`)) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (id && e.id !== id) continue;
      if (terms.length) { const hay = `${e.headline} ${e.summary || ''} ${e.place || ''} ${e.country || ''} ${e.category}`.toLowerCase(); if (!terms.every((t) => hay.includes(t))) continue; }
      out.push(e);
      if (out.length >= limit) return out;
    }
  }
  return out;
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
const FLUSH_MS = 60_000;
const SAVE_BUF = Buffer.allocUnsafe(1 << 20); // reused by every save (see flush)
const capList = (list, max) => { if (list.length > max) list.splice(1, list.length - max); };

class Store extends EventEmitter {
  constructor() {
    super();
    this.events = new Map();     // eventId -> event
    this.seen = new SeenSet();   // itemId -> ts (dedupe), 12 bytes an id
    this.seenNew = [];           // lines not yet appended to the seen file
    this.seenFile = false;       // false until the seen file is known good; until then new ids wait in seenNew
    this.seenCompactedAt = 0;
    this.queue = [];             // curated / trusted items waiting for triage (main model)
    this.wideQueue = [];         // wide-net items (tier 3/4, trust 1) waiting for stage 1 (pre-filtered, capped)
    this.candidates = [];        // items that passed stage 1, waiting for the desk (stage 2)
    this.sourceHealth = new Map();
    this.stats = { ingested: 0, triaged: 0, shown: 0, dropped: 0, apiCalls: 0, apiErrors: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, startedAt: new Date().toISOString(), lastTriageAt: null, lastError: null, mode: 'heuristic' };
    this.dirty = false;
    this.load();
    // Once a minute: the state is ~30 MB of JSON (about 0.1 s of CPU and 30 MB of disk writes per save), and SIGINT/
    // SIGTERM save it on the way out. Seen ids are appended in the same pass so the two files never disagree.
    setInterval(() => this.flush(), FLUSH_MS).unref();
    setInterval(() => this.prune(), 10 * 60_000).unref();
    setInterval(() => { try { this.mergeDuplicates(); } catch (e) { console.error('[store] merge', e); } }, 2 * 60_000).unref();
    setTimeout(() => this.mergeDuplicates(), 2_000).unref();
  }

  load() {
    try {
      const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      for (const e of s.events || []) {
        // One-time backfill for events saved before the two clocks existed: activity moves to lastSeen, and the
        // development time becomes the last headline change (or the start, when there was none).
        if (!e.lastSeen) {
          e.lastSeen = e.lastUpdate;
          const upd = (e.updates || []).map((u) => Date.parse(u.ts)).filter(Number.isFinite);
          e.lastUpdate = new Date(Math.max(Date.parse(e.firstSeen), ...upd)).toISOString();
          this.dirty = true;
        }
        if (anchorCountryPin(e)) this.dirty = true;
        this.events.set(e.id, e);
      }
      // Ids from the seen file; a state file from before that file existed still carries them.
      if (!readSeen(SEEN_FILE, this.seen) && s.seen?.length) {
        for (const [k, v] of s.seen) this.seen.set(k, v);
        try { fs.mkdirSync(DATA_DIR, { recursive: true }); writeSeen(SEEN_FILE, s.seen); } catch (e) { console.warn(`[store] seen ids not saved; will retry: ${e.code || 'filesystem error'}`); }
      }
      // Per-source yield counters (items sent on, items that became or joined an event) survive restarts; the poll
      // state does not, so a feed starts "pending" again but keeps its record.
      for (const [id, h] of s.sourceHealth || []) this.sourceHealth.set(id, { ok: 0, fail: 0, items: h.items || 0, shown: h.shown || 0 });
      // Re-split persisted queues so wide-net items never end up on the main model after a restart.
      const all = [...(Array.isArray(s.queue) ? s.queue : []), ...(Array.isArray(s.wideQueue) ? s.wideQueue : [])];
      this.queue = all.filter((it) => !isWideItem(it));
      this.wideQueue = all.filter(isWideItem);
      this.candidates = Array.isArray(s.candidates) ? s.candidates : [];
      console.log(`[store] loaded ${this.events.size} events, ${this.seen.size} seen ids, ${this.queue.length} + ${this.wideQueue.length} queued items`);
      for (const e of this.recentEvents(24, 400)) this.translateEvent(e);
    } catch { /* fresh start */ }
    this.prune();
    this.compactSeen();
  }

  // Rewrites the seen file without the expired ids, after adding the ones not yet written.
  compactSeen() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      if (this.seenNew.length) fs.appendFileSync(SEEN_FILE, this.seenNew.join(''));
      compactSeenFile(SEEN_FILE, hoursAgo(config.maxAgeHours * 2));
      // A state.json from before the seen file existed still holds the old copy: save it again without.
      if (!this.seenFile) this.dirty = true;
      this.seenFile = true; this.seenNew = []; this.seenCompactedAt = Date.now();
    } catch (e) { console.warn(`[store] seen ids not saved; will retry: ${e.code || 'filesystem error'}`); }
  }

  flush() {
    if (this.seenNew.length) {
      if (!this.seenFile) this.compactSeen();
      else {
        try { fs.appendFileSync(SEEN_FILE, this.seenNew.join('')); this.seenNew = []; }
        catch (e) { console.warn(`[store] seen ids not saved; will retry: ${e.code || 'filesystem error'}`); }
      }
    }
    if (!this.dirty) return;
    const tmp = `${STATE_FILE}.${process.pid}.tmp`;
    const health = [...this.sourceHealth.entries()].filter(([, h]) => h.items).map(([id, h]) => [id, { items: h.items, shown: h.shown || 0 }]);
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      // The state is ~30 MB of JSON. Building it as one string each save swung the heap by 60-90 MB; writing it 250
      // events at a time still made 140 MB of garbage a minute (each joined piece, and the bytes each piece became on
      // its way to the file: a fifth of everything this server allocated). Each event's JSON now goes straight into
      // one buffer that every save reuses (SAVE_BUF), written out when full; the file is byte for byte the same.
      const fd = fs.openSync(tmp, 'w');
      try {
        let used = 0;
        const drain = () => { if (used) { fs.writeSync(fd, SAVE_BUF, 0, used); used = 0; } };
        // A character is at most 3 bytes of UTF-8 per UTF-16 unit; a string too long for the buffer goes out by itself.
        const put = (str) => {
          if (str.length * 3 > SAVE_BUF.length - used) drain();
          if (str.length * 3 > SAVE_BUF.length) fs.writeSync(fd, str); else used += SAVE_BUF.write(str, used);
        };
        put('{"events":[');
        let first = true;
        for (const e of this.events.values()) { if (!first) put(','); first = false; put(JSON.stringify(e)); }
        put(`],${JSON.stringify({ queue: this.queue, wideQueue: this.wideQueue.slice(0, 5000), candidates: this.candidates, sourceHealth: health }).slice(1)}`);
        drain();
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, STATE_FILE);
      this.dirty = false;
    } catch (e) {
      // Keep dirty so the next flush retries; a transient filesystem failure must not kill the server.
      console.warn(`[store] save failed; will retry: ${e.code || 'filesystem error'}`);
    } finally { try { fs.unlinkSync(tmp); } catch { /* renamed or already removed */ } }
  }

  prune() {
    const cutoff = hoursAgo(config.maxAgeHours);
    const gone = [];
    for (const [id, e] of this.events) if (activity(e) < cutoff) { this.events.delete(id); gone.push(e); this.dirty = true; }
    if (gone.length) archive(gone);
    const seenCutoff = hoursAgo(config.maxAgeHours * 2);
    this.seen.prune(seenCutoff);
    if (this.seenCompactedAt && Date.now() - this.seenCompactedAt > 24 * 3600_000) this.compactSeen();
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
  markSeen(id) { const now = Date.now(); this.seen.set(id, now); this.seenNew.push(seenLine(id, now)); }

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
    this.events.delete(drop.id); this.dirty = true;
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
    this.dirty = true;
    this.emit(isNew ? 'event.new' : 'event.update', event);
    if (isNew) { this.stats.shown++; this.translateEvent(event); }
    return event;
  }

  // English for what the desk did not write: raw outlet titles (the popup shows the last eight) and a headline that is
  // still an outlet title (keyword mode). Answers arrive later, in batches, and are pushed to clients as an update.
  translateEvent(event, n = 8) {
    for (const src of event.sources.slice(-n)) if (!src.titleEn) translate(src.title, src.lang, (en) => { src.titleEn = en; this.dirty = true; this.emit('event.update', event); });
    const h = event.headline;
    translate(h, '', (en) => { if (event.headline === h && en !== h) { event.headlineOrig = h; event.headline = en; this.dirty = true; this.emit('event.update', event); } });
  }

  addSourceToEvent(event, item, { headline, summary } = {}) {
    // An item without a URL (a bad link) is a duplicate only by outlet and title, never because another source lacks one too.
    if (event.sources.some((s) => (item.url && s.url === item.url) || (s.sourceId === item.sourceId && s.title === item.title))) return event;
    const src = { sourceId: item.sourceId, name: item.source, title: item.title, url: item.url, ts: item.ts, trust: item.trust, kind: item.kind, country: item.sourceCountry, lang: item.lang || '' };
    event.sources.push(src);
    capList(event.sources, MAX_SOURCES);
    this.creditSource(item.sourceId);
    translate(src.title, src.lang, (en) => { src.titleEn = en; this.dirty = true; this.emit('event.update', event); });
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
process.on('SIGINT', () => { store.flush(); process.exit(0); });
process.on('SIGTERM', () => { store.flush(); process.exit(0); });
