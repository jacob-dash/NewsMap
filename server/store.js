import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DATA_DIR, config } from './config.js';
import { tokens, jaccard, hoursAgo, haversineKm } from './util.js';
import { translate } from './translate.js';

const STATE_FILE = path.join(DATA_DIR, 'state.json');

// Wide-net items (cheap model, pre-filtered, capped): low-trust tier 3/4 sources and the Google News country editions.
const isWideItem = (it) => !it.direct && (it.trust || 1) <= 1 && ((it.tier || 1) >= 3 || /^gn:/.test(it.sourceId || ''));

// Two clocks per event. `lastUpdate` is the last development (the event was created, or the desk gave it a new
// headline): it orders the feed and drives "just now". `lastSeen` is the last attached source of any kind: it keeps the
// event in the clustering window and decides expiry. A tenth outlet repeating a six-hour-old story must not bump it.
const activity = (e) => Date.parse(e.lastSeen || e.lastUpdate);

// Token sets of an event's most recent source titles (capped: the fuzzy-match budget).
const srcTokens = (e) => e.sources.slice(-10).map((src) => tokens(src.title));

class Store extends EventEmitter {
  constructor() {
    super();
    this.events = new Map();     // eventId -> event
    this.seen = new Map();       // itemId -> ts (dedupe)
    this.queue = [];             // curated / trusted items waiting for triage (main model)
    this.wideQueue = [];         // wide-net items (tier 3/4, trust 1) waiting for stage 1 (pre-filtered, capped)
    this.candidates = [];        // items that passed stage 1, waiting for the desk (stage 2)
    this.sourceHealth = new Map();
    this.stats = { ingested: 0, triaged: 0, shown: 0, dropped: 0, apiCalls: 0, apiErrors: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, startedAt: new Date().toISOString(), lastTriageAt: null, lastError: null, mode: 'heuristic' };
    this.dirty = false;
    this.load();
    setInterval(() => this.flush(), 30_000).unref();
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
        this.events.set(e.id, e);
      }
      for (const [k, v] of s.seen || []) this.seen.set(k, v);
      // Re-split persisted queues so wide-net items never end up on the main model after a restart.
      const all = [...(Array.isArray(s.queue) ? s.queue : []), ...(Array.isArray(s.wideQueue) ? s.wideQueue : [])];
      this.queue = all.filter((it) => !isWideItem(it));
      this.wideQueue = all.filter(isWideItem);
      this.candidates = Array.isArray(s.candidates) ? s.candidates : [];
      console.log(`[store] loaded ${this.events.size} events, ${this.seen.size} seen ids, ${this.queue.length} + ${this.wideQueue.length} queued items`);
      for (const e of this.recentEvents(24, 400)) this.translateEvent(e);
    } catch { /* fresh start */ }
    this.prune();
  }

  flush() {
    if (!this.dirty) return;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ events: [...this.events.values()], seen: [...this.seen.entries()], queue: this.queue, wideQueue: this.wideQueue.slice(-5000), candidates: this.candidates }));
    fs.renameSync(tmp, STATE_FILE);
    this.dirty = false;
  }

  prune() {
    const cutoff = hoursAgo(config.maxAgeHours);
    for (const [id, e] of this.events) if (activity(e) < cutoff) { this.events.delete(id); this.dirty = true; }
    const seenCutoff = hoursAgo(config.maxAgeHours * 2);
    for (const [id, ts] of this.seen) if (ts < seenCutoff) this.seen.delete(id);
  }

  hasSeen(id) { return this.seen.has(id); }
  markSeen(id) { this.seen.set(id, Date.now()); this.dirty = true; }

  enqueue(item) {
    item.qAt = Date.now();
    (isWideItem(item) ? this.wideQueue : this.queue).push(item);
    this.stats.ingested++; this.dirty = true;
  }
  get queued() { return this.queue.length + this.wideQueue.length + this.candidates.length; }

  recentEvents(hours = 12, limit = 80) {
    const cutoff = hoursAgo(hours);
    return [...this.events.values()]
      .filter((e) => activity(e) >= cutoff)
      .sort((a, b) => activity(b) - activity(a))
      .slice(0, limit);
  }

  listEvents(hours = 24) {
    const cutoff = hoursAgo(hours);
    return [...this.events.values()].filter((e) => activity(e) >= cutoff);
  }

  // Cheap local duplicate check: does this headline closely match a recent event's headline or any of its source titles?
  findFuzzyMatch(title, hours = 24, threshold = 0.6) {
    const t = tokens(title);
    if (t.size < 3) return null;
    let best = null, bestScore = 0;
    for (const e of this.recentEvents(hours, 400)) {
      let s = jaccard(t, tokens(e.headline));
      for (const src of e.sources) s = Math.max(s, jaccard(t, tokens(src.title)));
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
    const tok = new Map(recent.map((e) => [e.id, [tokens(e.headline), srcTokens(e)]]));
    const out = [];
    for (let i = 0; i < recent.length; i++) for (let j = i + 1; j < recent.length; j++) {
      const a = recent[i], b = recent[j];
      if (a.countryCode && b.countryCode && a.countryCode !== b.countryCode) continue;
      if (Math.abs(Date.parse(a.firstSeen) - Date.parse(b.firstSeen)) > hours * 3600_000) continue;
      const [ta, sa] = tok.get(a.id), [tb, sb] = tok.get(b.id);
      const score = this.pairScore(a, b, ta, tb, sa, sb);
      // Same place name, or pinned within 60 km of each other and started within six hours: two outlets can describe
      // one attack with hardly a word in common ("truck bomb hits police station" / "explosion on Pan-American highway").
      const near = (a.place && a.place === b.place && a.category === b.category)
        || (a.lat != null && b.lat != null && Math.abs(Date.parse(a.firstSeen) - Date.parse(b.firstSeen)) <= 6 * 3600_000 && haversineKm(a.lat, a.lon, b.lat, b.lon) <= 60);
      if (score < max && (score >= min || (near && score >= min / 2))) out.push({ a, b, score });
    }
    return out.sort((x, y) => y.score - x.score);
  }

  // Fold `drop` into `keep`: sources, updates, status; the newer headline wins; a missing location is filled in.
  mergeEvents(keep, drop) {
    for (const src of drop.sources) if (!keep.sources.some((x) => x.url === src.url)) keep.sources.push(src);
    keep.updates.push(...drop.updates);
    if (drop.headline && drop.headline !== keep.headline && !keep.updates.some((u) => u.headline === drop.headline)) {
      const last = drop.sources[drop.sources.length - 1] || {};
      keep.updates.push({ ts: drop.lastUpdate, headline: drop.headline, summary: drop.summary || '', source: last.name || '', url: last.url || '' });
      keep.updates.sort((x, y) => Date.parse(x.ts) - Date.parse(y.ts));
    }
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

  upsertEvent(event) {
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
    if (event.sources.some((s) => s.url === item.url || s.sourceId === item.sourceId && s.title === item.title)) return event;
    const src = { sourceId: item.sourceId, name: item.source, title: item.title, url: item.url, ts: item.ts, trust: item.trust, kind: item.kind, country: item.sourceCountry, lang: item.lang || '' };
    event.sources.push(src);
    translate(src.title, src.lang, (en) => { src.titleEn = en; this.dirty = true; this.emit('event.update', event); });
    event.sourceCount = new Set(event.sources.map((s) => s.sourceId)).size;
    const now = new Date().toISOString();
    event.lastSeen = item.ts > (event.lastSeen || event.lastUpdate) ? item.ts : now;
    // Only a new headline from the desk is a development; a corroborating source leaves the event where it is.
    if (headline && headline !== event.headline) {
      event.updates.push({ ts: item.ts, headline, summary: summary || '', source: item.source, url: item.url });
      event.headline = headline;
      if (summary) event.summary = summary;
      event.lastUpdate = item.ts > event.lastUpdate ? item.ts : now;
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
