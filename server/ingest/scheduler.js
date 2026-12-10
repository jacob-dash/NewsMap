// Polls every source on its tier interval, dedupes, and pushes new items onto the triage queue.
import { config } from '../config.js';
import { store } from '../store.js';
import { allSources } from '../sources.js';
import { FETCHERS, feedSkips } from './fetchers.js';
import { httpUrl, pLimit, hoursAgo, detachStrings } from '../util.js';
import { isAlertChatter } from '../heuristic.js';
import { withPollDeadline } from './network.js';
import { readDoc, writeDoc } from '../pg/ready.js';

const limit = pLimit(config.fetchConcurrency);
let sources = [];
const nextPoll = new Map();
// Sources switched off by hand on the admin page, kept in data/settings.json so a restart does not revive them.
// kv row 'doc:settings.json' in PostgreSQL (data/settings.json until 2026-12-09).
const readSettings = () => { try { return readDoc('settings.json') || {}; } catch { return {}; } };
const savedOff = readSettings().disabledSources;
const disabled = new Set(Array.isArray(savedOff) ? savedOff : []);
// Only the sources switched off by hand are saved. `disabled` also holds the ones given up on automatically, and
// saving those made them permanent: after a restart nothing marks them as automatic, so the daily re-check never ran.
// Saved one at a time and atomically (updateJsonFile): two quick toggles used to write at once and could leave a
// cut-off file, which reads back as {} and revived every source switched off by hand at the next restart. The list
// is taken when the save's turn comes, so the last save always holds the latest state.
const saveDisabled = () => writeDoc('settings.json', { ...readSettings(), disabledSources: [...disabled].filter((id) => !store.sourceHealth.get(id)?.autoDisabled) }).catch((e) => console.warn(`[scheduler] cannot save settings: ${e.code || e.message}`));
let firstRunCutoff = hoursAgo(config.bootstrapHours);
let started = false;
const QUIET_AFTER = 300, QUIET_FACTOR = 8;
let lastPollAt = null;
// Hard ceiling on one poll. The fetchers have their own timeouts, but a promise that never settles would stop
// all polling, because a tick only ends when every poll in it has (seen on 2026-11-06: the whole tick waited on one
// source from 11:35 UTC until a restart). Past the deadline the poll counts as a failure and the loop moves on.
const POLL_DEADLINE = 120_000;
const inflight = new Map();
function withDeadline(run, ms, id) {
  inflight.set(id, Date.now());
  return withPollDeadline(run, ms).finally(() => inflight.delete(id));
}

// Health state, from the counters: ok · hiccup (one failure after a run of successes; retried on the next poll) ·
// failing (two or more in a row, or never worked yet) · dead (auto-disabled; re-tried once a day) · pending.
export function stateOf(h) {
  if (!h || (!h.ok && !h.fail)) return 'pending';
  if (h.autoDisabled) return 'dead';
  if (h.quiet && !h.error) return 'quiet';
  if (!h.error) return 'ok';
  if (h.ok === 0) return (h.streak || 0) >= 3 ? 'dead' : 'failing';
  return (h.streak || 0) <= 1 ? 'hiccup' : 'failing';
}
export function getSources() {
  return sources.map((s) => { const h = store.sourceHealth.get(s.id) || null; return { ...s, enabled: !disabled.has(s.id), health: h, state: stateOf(h) }; });
}
export function sourceSummary() {
  const out = { total: sources.length, enabled: 0, ok: 0, hiccup: 0, failing: 0, dead: 0, pending: 0, quiet: 0 };
  for (const s of sources) { if (!disabled.has(s.id)) out.enabled++; out[stateOf(store.sourceHealth.get(s.id))]++; }
  out.lastPollAt = lastPollAt;
  out.inflight = inflight.size;
  return out;
}
export function setSourceEnabled(id, enabled) {
  const h = store.sourceHealth.get(id);
  if (enabled) { disabled.delete(id); if (h) { h.autoDisabled = false; h.streak = 0; } nextPoll.set(id, Date.now()); }
  else { disabled.add(id); if (h) h.autoDisabled = false; } // a manual off is not revived automatically
  saveDisabled();
}
// Poll one source right now (admin "retry"); an auto-disabled source gets another chance the same way.
export function retrySource(id) {
  const s = sources.find((x) => x.id === id); if (!s) return false;
  const h = store.sourceHealth.get(id);
  if (h?.autoDisabled) { h.autoDisabled = false; h.streak = 0; disabled.delete(id); }
  if (disabled.has(id)) return false;
  nextPoll.set(id, 0);
  return true;
}

async function pollSource(s) {
  const fetcher = FETCHERS[s.type];
  if (!fetcher) return;
  const t0 = Date.now();
  try {
    const items = await withDeadline((signal) => fetcher(s, { signal }), POLL_DEADLINE, s.id);
    lastPollAt = new Date().toISOString();
    let fresh = 0;
    const minTs = Math.max(firstRunCutoff, hoursAgo(config.maxAgeHours));
    // Whatever a fetcher returns, one poll brings in a bounded number of items with bounded titles.
    for (const it of items.slice(0, 500)) {
      if (store.hasSeen(it.id)) continue;
      it.title = String(it.title || '').slice(0, 400);
      store.markSeen(it.id);
      if (Date.parse(it.ts) < minTs) continue;
      // Clamp future-dated items (bad clocks) to now.
      if (Date.parse(it.ts) > Date.now() + 5 * 60_000) it.ts = new Date().toISOString();
      // Siren and drone-tracking chatter never enters the queue (see heuristic.js); only the item's own words count.
      if (isAlertChatter(`${it.title} ${(it.text || '').slice(0, 300)}`)) { store.stats.noise = (store.stats.noise || 0) + 1; continue; }
      it.url = httpUrl(it.url); // feeds are untrusted: never pass on a javascript: or data: link
      // Everything kept from here on is a copy: the item's strings must not hold the downloaded page in memory.
      detachStrings(it);
      it.tier = s.tier;
      if (s.kind) it.kind = s.kind;
      if (s.country) it.sourceCountry = s.country;
      store.enqueue(it);
      fresh++;
    }
    const h = store.sourceHealth.get(s.id) || { ok: 0, fail: 0 };
    if (h.autoDisabled) { disabled.delete(s.id); console.log(`[scheduler] revived ${s.id}`); }
    // Yield: a wide-net feed that has sent QUIET_AFTER items on without one ever reaching the map is "quiet": polled
    // every few hours instead of every half hour, and ranked lower in the queue. One shown item clears it.
    const items2 = (h.items || 0) + fresh, shown = h.shown || 0;
    const quiet = (s.tier || 1) >= 3 && items2 >= QUIET_AFTER && shown === 0;
    if (quiet && !h.quiet) store.stats.quietSources = (store.stats.quietSources || 0) + 1;
    // An unchanged feed (fetchers.js) comes back empty; it still holds what the last full poll counted.
    store.setSourceHealth(s.id, { ok: h.ok + 1, streak: 0, lastOk: new Date().toISOString(), lastCount: items.unchanged ? (h.lastCount ?? 0) : items.length, lastFresh: fresh, ms: Date.now() - t0, error: null, autoDisabled: false, items: items2, shown, quiet });
    nextPoll.set(s.id, Date.now() + config.pollIntervals[s.tier] * (quiet ? QUIET_FACTOR : 1));
    return;
  } catch (e) {
    const h = store.sourceHealth.get(s.id) || { ok: 0, fail: 0, streak: 0 };
    const fail = h.fail + 1, streak = (h.streak || 0) + 1;
    const patch = { fail, streak, lastFail: new Date().toISOString(), error: String(e.message || e).replace(/\s+/g, ' ').slice(0, 200) };
    if (/^poll deadline/.test(patch.error)) console.warn(`[scheduler] ${s.id} (${s.type}) hung past the poll deadline: ${s.url}`);
    // Give up on sources that never work (3 straight failures with no success ever) or that have been dead for a
    // long stretch (40 straight failures). They stay listed as "dead", get one more try a day, and can be retried or
    // re-enabled by hand from /admin.
    if (h.autoDisabled || (h.ok === 0 && streak >= 3) || streak >= 40) { patch.autoDisabled = true; disabled.add(s.id); nextPoll.set(s.id, Date.now() + 86400_000); }
    else nextPoll.set(s.id, Date.now() + Math.min(3600_000, config.pollIntervals[s.tier] * 2 ** Math.min(streak, 5))); // back off, doubling up to 1 h
    store.setSourceHealth(s.id, patch);
    return;
  }
}

async function tick() {
  const now = Date.now();
  // Enabled sources that are due, plus auto-disabled ones whose daily re-check has come round.
  const due = sources.filter((s) => (nextPoll.get(s.id) || 0) <= now && (!disabled.has(s.id) || store.sourceHealth.get(s.id)?.autoDisabled)).slice(0, 200);
  // Mark as scheduled before awaiting so a slow tick doesn't double-poll.
  for (const s of due) nextPoll.set(s.id, now + 3600_000);
  await Promise.all(due.map((s) => limit(() => pollSource(s))));
}

export const ingestEnabled = () => !/^(0|false|off|no)$/i.test(process.env.INGEST || '');
export function startScheduler() {
  if (started) return;
  started = true;
  // INGEST=false: no source is polled (a test start, or a standby copy that should serve without fetching).
  if (!ingestEnabled()) { console.log('[scheduler] off (INGEST=false): no source is polled'); return; }
  sources = allSources();
  // Spread initial polls: tier 1 immediately, others over the first minutes so we don't hammer everything at once.
  // Tier 4 (the discovered wide net) is spread evenly over its whole interval so the load is flat, not bursty.
  const t4 = sources.filter((s) => s.tier === 4);
  let i = 0, j = 0;
  for (const s of sources) {
    const delay = s.tier === 1 ? (i++ % 10) * 500 : s.tier === 2 ? 5_000 + (i++ % 40) * 1_000 : s.tier === 3 ? 30_000 + (i++ % 300) * 1_000 : 60_000 + Math.floor((j++ / Math.max(1, t4.length)) * config.pollIntervals[4]);
    nextPoll.set(s.id, Date.now() + delay);
  }
  const n = (t) => sources.filter((s) => s.tier === t).length;
  console.log(`[scheduler] ${sources.length} sources (tier1=${n(1)}, tier2=${n(2)}, tier3=${n(3)}, tier4=${n(4)}; telegram=${sources.filter((s) => s.type === 'telegram').length})`);
  const loop = async () => { try { await tick(); } catch (e) { console.error('[scheduler]', e); } setTimeout(loop, 3_000); };
  loop();
  // How many RSS polls ended early because the feed had not changed (fetchers.js), once an hour.
  let last = { ...feedSkips };
  setInterval(() => {
    const d = { notModified: feedSkips.notModified - last.notModified, sameBody: feedSkips.sameBody - last.sameBody, full: feedSkips.full - last.full };
    last = { ...feedSkips };
    console.log(`[scheduler] feeds last hour: ${d.full} parsed, ${d.notModified} not modified (304), ${d.sameBody} same body`);
  }, 3600_000).unref();
}
