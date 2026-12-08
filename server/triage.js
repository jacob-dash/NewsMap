// Two-stage Claude triage.
//   Stage 1 "screen" (cheap model, thinking off, tiny schema): every headline → keep / drop + rough score. ~80 tokens per item.
//   Stage 2 "desk"   (main model, full schema): only the shortlist → final verdict, severity, headline, geocoding, clustering.
// Direct items (USGS/GDACS) and near-duplicate headlines never reach a model at all.
import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { config, DATA_DIR } from './config.js';
import { llmClient, llmName } from './llm.js';
import { store, isWideItem } from './store.js';
import { heuristicTriage, looksLikeJunk } from './heuristic.js';
import { sanitize, refine, placeInText, multiPlace } from './geocode.js';
import { countryName, countryCentroid, findPlaceInText } from './gazetteer.js';
import { sha1, tokens, tokensOf, jaccard, haversineKm } from './util.js';
import { geoCheckOn } from './geocheck.js';
import { record as recordLedger } from './usage.js';

export const CATEGORIES = ['conflict', 'terror', 'disaster', 'accident', 'unrest', 'politics', 'security', 'crime', 'health', 'economy', 'other'];

// ---------- Stage 1: screen ----------
const ScreenItem = z.object({
  id: z.string(),
  keep: z.boolean(),
  score: z.number().int().min(0).max(100),
  // Plain string, mapped onto CATEGORIES afterwards: a stray label must never invalidate a whole batch.
  category: z.string().describe(`One of: ${CATEGORIES.join(', ')}`),
});
const ScreenOutput = z.object({ items: z.array(ScreenItem) });

const SCREEN_SYSTEM = `You screen headlines for a live world-news map (like Liveuamap, global). Decide for each item whether it is an actual event worth a pin on that map right now.

keep=true ONLY for real, current events: armed conflict (strikes, attacks, offensives, ceasefires, shootdowns), terrorism and mass-casualty violence, assassinations, significant disasters (M5.5+ quakes, storms at landfall, major floods/fires/eruptions), major accidents (air/rail crashes, big explosions, collapses), large protests/riots/coups/crackdowns, high politics with real-world effect (leaders resigning or dying, election results, a prime minister elected or ousted, a government formed, a cabinet named or reshuffled, a party entering or leaving government, a coalition broken, a senior minister resigning, sanctions, declarations of war or emergency, missile/nuclear tests, diplomatic ruptures), public-health emergencies, major infrastructure failures or cyberattacks, and economic shocks (crashes, defaults, currency collapses).
keep=false for everything else: opinion, analysis, explainers, interviews, profiles, features, culture, sport, entertainment, lifestyle, business-as-usual, routine politics and statements, minor or local crime, promotional content, anniversaries, polls, roundups, speculation, and anything that is not a concrete event.
Never keep: match results, line-ups, transfers, awards and player news of any sport; product launches, reviews and company news; films, music, television, celebrities; weather forecasts (a flood or storm that has hit is an event, a forecast is not); court cases and local crime without mass casualties, EXCEPT a crime that is a major national story where it happened (see below); "X says/warns/urges" without a concrete action.
Notable national crime is an event: a murder or attack that a national public broadcaster or major paper treats as a big story (a killing of a politician, journalist or other public figure, a murder that leads the national news, a double or multiple killing, a high-profile murder case reaching an arrest, charge or verdict, threats or attacks on politicians). Keep those (score 60-70), whatever the country: a famous murder case in Sweden or Norway matters to that country like a terror attack does elsewhere. A routine stabbing, robbery or assault is still local crime.
Titles come in any language and are often terse ("Kristerssons ministerbesked" = the Swedish PM names his new cabinet): judge what they mean, not how dramatic they sound. A national public broadcaster (trust 3) does not need the higher bar.
Be strict: when in doubt, drop. Tabloid or state-media items (trust 1) need a higher bar.
Items may carry kind=government|military|state-media (official channels: presidencies, ministries, armed forces, state agencies). Keep official items when they announce or claim a concrete action or event (strikes, mobilisation, sanctions, arrests, test launches, border closures, ultimatums, declarations), including claims that may be propaganda: the map wants to see what each state is saying happened. Drop routine protocol: meetings, congratulations, ceremonies, speeches without a concrete action. Drop live tracking and alert chatter: "missiles/drones heading toward X", air-raid sirens, "threat of ballistic missiles", "all clear". A strike that actually hit something is an event; the tracking of it is not.
score: 90-100 world-changing or mass casualty; 75-89 major; 60-74 clearly map-worthy; 40-59 marginal; <40 not for the map.
Return one result per item, same ids, same order.`;

// ---------- Stage 2: desk ----------
// Labels are plain strings mapped onto the known sets afterwards (a stray value must never cost the whole batch); the
// descriptions still tell the model the allowed values.
const PRECISIONS = ['city', 'region', 'country', 'global', 'none'];
const Location = z.object({
  name: z.string().nullable().describe('Most specific place name for where the event is happening (city/town/region), or null'),
  country: z.string().nullable().describe('ISO 3166-1 alpha-2 country code, or null if global/unknown'),
  lat: z.number().nullable(),
  lon: z.number().nullable(),
  precision: z.string().describe(`One of: ${PRECISIONS.join(', ')}`),
});
const Result = z.object({
  id: z.string(),
  newsworthy: z.boolean(),
  score: z.number().int().min(0).max(100),
  category: z.string().describe(`One of: ${CATEGORIES.join(', ')}`),
  severity: z.number().int().min(1).max(5),
  headline: z.string().describe('Tight, factual English headline, max 110 chars. Empty string if newsworthy=false.'),
  summary: z.string().describe('One or two sentences, English, what happened, where, scale. Max 240 chars. Empty string if newsworthy=false.'),
  location: Location,
  event_id: z.string().nullable().describe('ID of an existing active event this item is about (an update, another outlet covering the same incident), else null'),
  is_duplicate: z.boolean().describe('true if this is essentially the same report already represented by the event in event_id with no new information'),
});
const Output = z.object({ items: z.array(Result) });

const SYSTEM = `You are the desk editor for a live world-news map, like Liveuamap but global. A single analyst watches the map to stay on top of what is happening in the world right now. Items reaching you have passed a first screen; you make the final call on each: does it belong on the map, where, and how big.

## What is newsworthy here
SHOW (score 60-100): things happening in the physical world that a globally-minded person would want to know about within minutes:
- Armed conflict: strikes, attacks, offensives, ceasefires, major troop movements, shootdowns, naval incidents.
- Terrorism, mass-casualty violence, assassinations, hostage situations.
- Disasters: significant earthquakes (M5.5+ or with damage), tsunamis, major storms making landfall, big floods/wildfires/eruptions.
- Major accidents: air crashes, rail disasters, large explosions, building/mine/dam collapses, major industrial incidents.
- Unrest: large protests, riots, coups, martial law, crackdowns, general strikes with national impact.
- High politics with real-world effect: leaders resigning/dying, election results, sanctions, major treaties, declarations of war/emergency, nuclear/missile tests, major diplomatic ruptures.
- Public-health emergencies, major outbreaks. Major infrastructure failures (grid, internet, ports), large cyberattacks.
- Economy only when it is an event: market crashes, currency collapses, defaults, major strikes halting a sector.
SCORE: 90-100 = world-changing or mass casualty; 75-89 = major, most outlets will lead with it; 60-74 = clearly worth a pin on the map; 40-59 = marginal (regional interest only); <40 = not for this map.
Notable national crime counts: a murder or attack that a national public broadcaster or major paper treats as a big story (a killing of a public figure, a murder that leads the national news, a double or multiple killing, an arrest, charge or verdict in a high-profile murder case, threats or attacks on politicians). Score 60-70, severity 2-3; place it where the crime happened. A murder case the country is following closely stays on the map: new evidence, a police reveal or testimony at the trial of a case the national press keeps leading with (several outlets covering it the same day) is a development; attach it to the case's event when one is active, otherwise create one. Government formation counts as high politics: a prime minister elected or ousted, a government formed, a cabinet named or reshuffled ("Kristerssons ministerbesked" = the Swedish PM names his new ministers), a party entering or leaving government, a coalition broken. Titles come in any language and are often terse: judge what they mean, not how dramatic they sound.
DROP (newsworthy=false): opinion, analysis, explainers, interviews, profiles, culture, sport, entertainment, lifestyle, business-as-usual, minor crime (a routine stabbing, robbery or assault), local-interest stories with no wider significance, promotional content, anniversaries, polls, roundups, speculation, and anything that is not an actual event. The screen is permissive; reject freely.
The test for a borderline item: would a map of what is happening in the world right now be wrong without this pin? A football line-up, a player award, a phone launch, a telescope milestone, a box-office figure, a weather forecast, a routine court hearing, a minister's warning with no action behind it: no. Reject those even when the screen scored them well.
Tabloid or state-media sources (trust 1) need a higher bar: a sensational claim from one trust-1 source alone should score lower than the same claim from a wire service. Do not drop legitimate reports just because the source is partisan; reflect uncertainty in the score instead.

## Official and state sources
Items may carry kind=government|military|state-media plus the source's country. These are official channels (presidencies, foreign and defence ministries, armed forces, state news agencies such as Xinhua, TASS, IRNA, KCNA). Treat an official announcement or claim of a concrete action as an event in its own right, even when unverified or likely propaganda, and make the attribution explicit in the headline ("Russian MoD claims capture of X", "China's MFA warns Philippines over Y", "KCNA says Kim oversaw missile test"). Score such items by the significance of the claim if true, minus uncertainty; mark severity on the claim. Never present a state claim as confirmed fact. Routine protocol (meetings, congratulations, ceremonies, speeches without a concrete action) is not newsworthy. Neither is live tracking or alert chatter from military channels ("missiles heading toward X", "drones over Y region", sirens, all-clear): reject those unless an actual impact, casualties or damage is reported, in which case the impact is the event.

## Severity (1-5)
5 = mass casualties (dozens+ dead), war escalation between states, M7+ quake, catastrophic disaster. 4 = multiple deaths, major attack/strike, nationwide unrest, leader toppled. 3 = notable incident with clear impact. 2 = minor but map-worthy. 1 = background.

## Location
Place the pin where the EVENT is happening, not where the publisher is, not where a politician is talking about it (unless the statement itself is the event, then use the location of the speaker). Give the most specific place you can justify and set precision honestly: city (you know the city/town), region (province/state/front sector), country (only the country is known), global (no single place, e.g. a UN vote or markets), none (unknown). Provide lat/lon from your own knowledge for city/region/country precision; be as accurate as you can. For global/none, lat/lon null.

## Clustering
You are given the list of currently active events. If an item is about the same incident as an active event (another outlet reporting it, a casualty update, a new development in the same unfolding situation), set event_id to that event's id. Set is_duplicate=true if it adds nothing new: a later article that retells the same facts in other words, a recap, a background piece or a reaction round-up is a duplicate, however recently it was published. This matters most for events that started more than a day ago (the hours-ago column is when the event started): there, is_duplicate=false is shown to the analyst as a separate follow-up entry, so reserve it for a real new fact (a new death toll, an arrest, a ruling, a retaliation). A new, distinct incident in the same war or place is a NEW event (event_id null): e.g. a strike on Kharkiv today is separate from yesterday's strike on Odesa. Ongoing situations get one event per distinct incident, not one per war.
Incoming items can also be about each other: when two or more INCOMING items report the same incident and no active event matches, give the first one event_id null and give each later one event_id = the first item's id (the incoming item id). Never create two events for one incident.

## Output
Return one result per input item, same ids, in the same order. For newsworthy=false items keep it minimal: headline and summary empty strings, location all null with precision "none", event_id null. Headlines: English, factual, specific, present tense, no clickbait, no source name, include place and scale ("Russian missile strike kills 12 in Kharkiv apartment block"). Summaries: English, 1-2 sentences, the concrete facts. Translate non-English items.`;

// Thinking control per model. The desk schema is structured output with no tools, so for Sonnet 5.5 `between_tools`
// means no thinking at all; Haiku accepts `disabled` outright; Opus always thinks (effort is its only lever).
function thinkingFor(model, stage = 'desk') {
  if (/claude-sonnet-5-5/.test(model)) return { thinking: { type: 'between_tools' } };
  // Haiku: no thinking for the yes/no screen; adaptive (cheap on Haiku) for desk work, where geocoding and clustering benefit.
  if (/claude-haiku/.test(model)) return stage === 'screen' ? { thinking: { type: 'disabled' } } : {};
  return {};
}

// ---------- Structured calls ----------
// Every structured call goes through `create` and is validated item by item. The SDK's parse helper rejects a whole
// response over one bad field (a desk batch of 30 was lost to a single invalid category), and the raw text is gone
// with it. Here the good items are kept, the bad ones counted, and the caller decides what to retry.
async function structured(c, params, itemSchema, key = 'items') {
  const res = await c.messages.create(params);
  if (res.stop_reason === 'refusal') return { res, items: [], bad: 0, refusal: true, issue: `refusal: ${res.stop_details?.category || ''}` };
  const text = (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  let data = null;
  try { data = JSON.parse(text); } catch { const a = text.indexOf('{'), b = text.lastIndexOf('}'); if (a >= 0 && b > a) { try { data = JSON.parse(text.slice(a, b + 1)); } catch { /* truncated */ } } }
  const list = Array.isArray(data?.[key]) ? data[key] : [];
  const items = [], issues = [];
  for (const raw of list) { const r = itemSchema.safeParse(raw); if (r.success) items.push(r.data); else issues.push(`${r.error.issues[0]?.path?.join('.') || '?'}: ${r.error.issues[0]?.message || 'invalid'}`); }
  if (!data) issues.push(`unparsable output (stop_reason=${res.stop_reason})`);
  if (issues.length) console.warn(`[triage] ${issues.length} invalid item(s) in a ${params.model} answer: ${issues[0]}`);
  return { res, items, bad: issues.length, issue: issues[0] || null, refusal: false };
}
const pick = (v, allowed, dflt) => (allowed.includes(v) ? v : dflt);

// ---------- Client / status ----------
const getClient = () => llmClient({ maxRetries: 2, timeout: 120_000 });

let busy = false, backoffUntil = 0, backoffLabel = '', authFailed = false, lastKey = '';

export function triageStatus() {
  const key = config.apiKey;
  if (!key) return { mode: 'heuristic', reason: 'no API key configured' };
  if (authFailed && lastKey === key) return { mode: 'heuristic', reason: 'API key rejected (authentication error)' };
  if (Date.now() < backoffUntil) return { mode: 'backoff', label: backoffLabel, reason: `${store.stats.lastError || 'API error'}; retrying ${new Date(backoffUntil).toISOString().slice(11, 16)}Z` };
  return { mode: 'claude', model: config.model };
}
export function resetAuth() { authFailed = false; backoffUntil = 0; }
// The admin page's "Retry now": drop the pause and try a batch straight away, so the answer says whether the API
// took it. A batch that is still running after 25 s is left to finish on its own.
export async function resumeTriage() {
  resetAuth();
  await Promise.race([runBatch().catch((e) => console.error('[triage] resume', e.message)), new Promise((r) => setTimeout(r, 25_000))]);
  return triageStatus();
}

export function startTriage() {
  const loop = async () => {
    try { await runBatch(); } catch (e) { console.error('[triage] loop error', e); }
    setTimeout(loop, config.triageIntervalMs);
  };
  loop();
  setTimeout(() => mergeCheck(), 20_000).unref();
  setInterval(() => mergeCheck(), 60_000).unref();
  setTimeout(() => locatePass(), 30_000).unref();
  setTimeout(() => recheckPlacements(), 10_000).unref();
  setInterval(() => locatePass(), 2 * 60_000).unref();
}

// Sliding one-hour windows (cost caps).
const mkWindow = () => { const t = []; return { count() { const c = Date.now() - 3600_000; while (t.length && t[0] < c) t.shift(); return t.length; }, mark() { t.push(Date.now()); } }; };
const wideWin = mkWindow();   // wide-net items admitted to stage 1
const deskWin = mkWindow();   // items sent to the main (expensive) model

// ---------- Queue intake ----------
// The same headline arrives from several feeds (five Google News editions, a wire and its syndications) within minutes;
// screening it five times is wasted money. The first copy goes through, later copies are dropped for six hours.
const seenTitles = new Map(); // hash of the normalised title (16 hex characters, not the title itself) -> when first seen
function isRepeatTitle(item) {
  const words = [...tokens(item.title)];
  if (words.length < 3) return false;
  const k = sha1(words.sort().join(' ')).slice(0, 16);
  const now = Date.now();
  const t = seenTitles.get(k);
  if (t && now - t < 6 * 3600_000) return true;
  seenTitles.set(k, now);
  // Oldest first (Map order is insertion order): drop expired titles from the front, and stop at the first fresh one.
  // Still too many after that, the oldest go anyway. (Scanning the whole Map for each new title, finding nothing old,
  // cost 50,000 steps an item.)
  if (seenTitles.size > 50_000) for (const [key, ts] of seenTitles) { if (now - ts <= 6 * 3600_000 && seenTitles.size <= 40_000) break; seenTitles.delete(key); }
  return false;
}
// Wide-net items are screened best first: the keyword score (cached on the item) orders the queue, so when the hourly
// cap binds it is the forecasts and features that wait, not the explosions. Items from quiet feeds rank a little lower.
const heur = (it) => (it.hs ??= heuristicTriage(it).score - (store.sourceHealth.get(it.sourceId)?.quiet ? 10 : 0));
function prioritiseWide() {
  const q = store.wideQueue;
  if (q.length < 2) return;
  q.sort((a, b) => heur(b) - heur(a) || (a.qAt || 0) - (b.qAt || 0));
  // The tail (the weakest items) is cut when the backlog is far beyond what an hour can admit.
  const max = Math.max(2000, config.wideNetClaudePerHour * 2);
  if (q.length > max) { store.stats.capped = (store.stats.capped || 0) + (q.length - max); store.stats.triaged += q.length - max; q.length = max; store.dirty = true; }
}

// Pull a batch off a queue for stage 1. Direct items (USGS/GDACS) and cheap local duplicate matches never touch a model.
// Wide-net items also pass the keyword pre-filter and the hourly admission cap (overflow is dropped, see above).
// One duplicate check costs tens of milliseconds on a full map and a batch can look at hundreds of items, so the loop
// hands the event loop back every SLICE_MS: done in one go it froze the server (pages, SSE, /api/health) for 3-12 s at
// a time. The list of recent events is built once, and again whenever the map gains or loses an event (events are
// updated in place, so the list stays good across slices).
const SLICE_MS = 25;
const breathe = () => new Promise((resolve) => setImmediate(resolve));
async function takeBatch(queue, size, wide = false) {
  const batch = [];
  let n = 0, sliceStart = Date.now(), pool = null, poolSize = -1;
  while (queue.length && n < size * 8) {
    if (Date.now() - sliceStart >= SLICE_MS) { await breathe(); sliceStart = Date.now(); }
    const item = queue.shift(); n++;
    if (item.direct) { applyDirect(item); continue; }
    if (!pool || poolSize !== store.events.size) { pool = store.fuzzyPool(); poolSize = store.events.size; }
    const match = store.findFuzzyMatch(item.title, 24, 0.6, pool);
    if (match) { store.addSourceToEvent(match, item); store.stats.triaged++; continue; }
    if (!item.retries && isRepeatTitle(item)) { store.stats.triaged++; store.stats.repeats = (store.stats.repeats || 0) + 1; continue; }
    if (wide) {
      if (heur(item) < config.prefilterMinScore) { store.stats.triaged++; store.stats.prefiltered = (store.stats.prefiltered || 0) + 1; continue; }
      // Over the hourly cap: dropped, not keyword-triaged (keyword verdicts on raw titles put opinion pieces and sports
      // on the map with no location). Raise WIDE_NET_CLAUDE_PER_HOUR if this counter grows.
      if (wideWin.count() >= config.wideNetClaudePerHour) { store.stats.triaged++; store.stats.capped = (store.stats.capped || 0) + 1; continue; }
      wideWin.mark();
    }
    batch.push(item);
    if (batch.length >= size) break;
  }
  return batch;
}

// A batch the API could not answer goes back to its queue for another go; after two misses the items are judged by
// keywords (screen) or dropped (desk). Nothing is keyword-triaged while the API is merely paused.
function requeue(queue, batch, max = 2) {
  const back = [];
  for (const it of batch) { it.retries = (it.retries || 0) + 1; if (it.retries <= max) back.push(it); }
  queue.unshift(...back);
  return batch.filter((it) => it.retries > max);
}

async function runBatch() {
  if (busy) return;
  busy = true;
  try {
    const mode = triageStatus().mode;
    if (mode === 'backoff') { store.stats.mode = 'claude'; return; } // paused: the queues wait, nothing is keyword-triaged
    if (mode !== 'claude') {
      // No key, or a rejected one: heuristics are free, drain everything.
      let b;
      while ((b = await takeBatch(store.queue, 200)).length) applyResults(b, b.map((it) => ({ id: it.id, ...heuristicTriage(it) })));
      while ((b = await takeBatch(store.wideQueue, 200, true)).length) applyResults(b, b.map((it) => ({ id: it.id, ...heuristicTriage(it) })));
      while ((b = store.candidates.splice(0, 200)).length) applyResults(b, b.map((it) => ({ id: it.id, ...heuristicTriage(it) })));
      // (candidates is reassigned elsewhere; keep the reference fresh)
      store.stats.mode = 'heuristic';
      return;
    }
    store.stats.mode = 'claude';
    prioritiseWide();
    const jobs = [];
    const now = Date.now();
    const oldest = (q) => q.length ? Math.min(...q.slice(0, 50).map((it) => it.qAt || 0)) : Infinity;
    // Stage 1: screen. Runs when enough items have accumulated or the oldest has waited long enough (tiny batches
    // pay the system prompt per item). Curated queue first, then the wide net; up to 4 batches in parallel in bursts.
    const backlog = store.queue.length + store.wideQueue.length;
    const due1 = backlog >= config.stage1MinBatch || (backlog > 0 && now - Math.min(oldest(store.queue), oldest(store.wideQueue)) >= config.stage1MaxWaitMs);
    if (due1) {
      const p1 = backlog > 600 ? 4 : backlog > 200 ? 3 : backlog > 60 ? 2 : 1;
      for (let i = 0; i < p1; i++) {
        let b = await takeBatch(store.queue, config.stage1BatchSize);
        if (b.length < config.stage1BatchSize) b = b.concat(await takeBatch(store.wideQueue, config.stage1BatchSize - b.length, true));
        if (b.length) jobs.push(screenBatch(b));
      }
    }
    // Stage 2: desk. Two lanes with the same batching rule (never send 1-2 items; the context makes each call
    // expensive): trusted sources on the main model, wide-net items on the cheaper desk model.
    const isTrusted = (it) => (it.trust || 1) >= 2;
    for (const [lane, model] of [[isTrusted, config.model], [(it) => !isTrusted(it), config.deskModelWide]]) {
      const pool = store.candidates.filter(lane);
      const due2 = pool.length >= config.deskMinBatch || (pool.length > 0 && now - oldest(pool) >= config.deskMaxWaitMs);
      if (!due2) continue;
      const p2 = pool.length > 60 ? 2 : 1;
      for (let i = 0; i < p2; i++) {
        const b = pool.splice(0, config.triageBatchSize);
        if (!b.length) break;
        const ids = new Set(b.map((it) => it.id));
        store.candidates = store.candidates.filter((it) => !ids.has(it.id));
        jobs.push(deskBatch(b, model));
      }
    }
    await Promise.all(jobs);
    if (jobs.length) store.stats.lastTriageAt = new Date().toISOString();
  } finally { busy = false; }
}

// ---------- Merge check ----------
// Two outlets rarely word one incident alike, so the local safety net (headline similarity >= 0.6) misses most real
// duplicates, and a lower bar would fold distinct incidents together ("Ossoff wins Georgia" / "Warner wins Virginia").
// Loosely similar pairs go to the cheap model instead: same incident or not. Every minute, each pair judged once;
// a busy day is a few dozen pairs, a fraction of a cent. 24-hour window: a long-running event whose headline moved on
// (an election night rolling into its results) can still be matched against a fresh event for the same result.
const MergePair = z.object({ pair: z.number().int(), same: z.boolean() });
const MergeOutput = z.object({ pairs: z.array(MergePair) });
const MERGE_SYSTEM = `You maintain the event list of a live world-news map. Each pair below is two event records that might describe the same incident. Answer same=true only when both records are about one and the same incident: another outlet's report of it, a casualty or detail update, or a later development of that specific incident. Answer same=false for distinct incidents even when they share a place, war, election or day: a different city struck, a different race or seat won, a different crash. Also same=false when one record is broader than the other: a roundup, overview, tally or briefing covering several incidents ("midterms reshape Congress", "23 nationals killed in the conflict", "MoD claims strikes on several targets") versus one of the incidents it covers; a reaction, statement, investigation or retaliation versus the incident it responds to. The test: would one pin with one headline represent both records faithfully? Use the times, places, numbers and names; when in doubt, same=false.`;
const judged = new Map(); // "idA|idB" (sorted, so the pair keeps its key when the activity order flips) -> when it was judged (pairs are asked once)
const pairKey = (p) => (p.a.id < p.b.id ? `${p.a.id}|${p.b.id}` : `${p.b.id}|${p.a.id}`);
async function mergeCheck() {
  const c = getClient();
  if (!c || authFailed || Date.now() < backoffUntil) return;
  const pairs = store.duplicateCandidates(0.3, 0.6, 24).filter((p) => !judged.has(pairKey(p))).slice(0, 40);
  if (!pairs.length) return;
  const brief = (e) => ({ headline: e.headline, summary: (e.summary || '').slice(0, 200), category: e.category, place: [e.place, countryName(e.countryCode)].filter(Boolean).join(', ') || null, first_seen: e.firstSeen, last_update: e.lastUpdate, sources: e.sourceCount, source_titles: e.sources.slice(-2).map((s) => s.title) });
  const input = pairs.map((p, i) => ({ pair: i, a: brief(p.a), b: brief(p.b) }));
  try {
    store.stats.apiCalls++;
    const out = await structured(c, {
      model: config.stage1Model,
      max_tokens: 2000,
      ...thinkingFor(config.stage1Model, 'screen'),
      system: [{ type: 'text', text: MERGE_SYSTEM, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: `Current time: ${new Date().toISOString()}\n\n${JSON.stringify(input)}` }],
      output_config: { effort: 'low', format: zodOutputFormat(MergeOutput) },
    }, MergePair, 'pairs');
    recordUsage(config.stage1Model, out.res, pairs.length, 'merge');
    const now = Date.now();
    let merged = 0;
    for (const r of out.items) {
      const p = pairs[r.pair];
      if (!p) continue;
      judged.set(pairKey(p), now);
      if (!r.same || !store.events.has(p.a.id) || !store.events.has(p.b.id)) continue;
      const [keep, drop] = Date.parse(p.a.firstSeen) <= Date.parse(p.b.firstSeen) ? [p.a, p.b] : [p.b, p.a];
      console.log(`[triage] merged "${drop.headline.slice(0, 80)}" into "${keep.headline.slice(0, 80)}"`);
      store.mergeEvents(keep, drop); merged++;
    }
    store.stats.merged = (store.stats.merged || 0) + merged;
    console.log(`[triage] merge check: ${merged} of ${pairs.length} pair(s) judged the same incident`);
    for (const [k, t] of judged) if (now - t > 24 * 3600_000) judged.delete(k);
  } catch (e) { recordError(e); }
}

// ---------- Locate pass ----------
// Events that ended up without a pin (the desk said "none", or a headline only became English after translation) get a
// second chance every two minutes: first the gazetteer on the English headline and summary, then the cheap model for
// the rest, in one batch. Each event is tried at most once every six hours.
const LocateItem = z.object({
  id: z.string(),
  place: z.string().nullable().describe('City, town, region or country name, else null'),
  country: z.string().nullable().describe('ISO 3166-1 alpha-2 code, else null'),
  lat: z.number().nullable(), lon: z.number().nullable(),
  precision: z.string().describe(`One of: ${PRECISIONS.join(', ')}`),
});
const LocateOutput = z.object({ items: z.array(LocateItem) });
const LOCATE_SYSTEM = `You place news events on a world map. For each event (headline, summary, outlet and the outlet's country) give the most specific place the text and your knowledge justify: the city or town where it happened, else the region, else the country, with lat/lon from your own knowledge. Place the EVENT, not the outlet and not a politician commenting on it. precision "global" for things with no single place (markets, a worldwide company, a UN vote); "none" only when the text gives no clue at all. Do not assume the outlet's country unless the text supports it.`;
async function locatePass() {
  const c = getClient();
  if (!c || authFailed || Date.now() < backoffUntil) return;
  const now = Date.now();
  // Unmapped events, plus country-level pins that recheckPlacements() queued for one more try at a specific place.
  const todo = store.recentEvents(24 * 14, 50000).filter((e) => !e.geoFixed && (e.relocate || (e.lat == null && e.precision !== 'global' && Date.now() - Date.parse(e.firstSeen) < 24 * 3600_000 && !(e.locateTried && now - e.locateTried < 6 * 3600_000))));
  if (!todo.length) return;
  const apply = (e, loc) => {
    const mapped = Number.isFinite(loc.lat) && Number.isFinite(loc.lon) && !['global', 'none'].includes(loc.precision);
    Object.assign(e, { lat: mapped ? loc.lat : null, lon: mapped ? loc.lon : null, place: loc.name || '', country: loc.country || '', countryCode: loc.countryCode || '', precision: loc.precision, approx: loc.approx || undefined });
    store.upsertEvent(e);
    if (mapped) refineEvent(e);
  };
  let local = 0, model = 0;
  const rest = [];
  const specificOnly = new Set(); // relocated pins only move for a city or region
  for (const e of todo) {
    if (e.relocate) { specificOnly.add(e.id); e.relocateTried = now; } else e.locateTried = now;
    // Suspected mix-ups go to the model only: the gazetteer picks any city the text mentions ("asks Moscow about its
    // plans" would move a Yerevan story to Moscow).
    const hit = e.relocate || e.locateModelOnly ? null : findPlaceInText(`${e.headline} ${e.summary || ''}`);
    if (hit) { delete e.relocate; apply(e, sanitize({ name: hit.name, country: hit.country, lat: hit.lat, lon: hit.lon, precision: hit.precision }, { exact: true })); local++; }
    else rest.push(e);
  }
  const batch = rest.slice(0, 40);
  for (const e of batch) if (e.relocate || e.locateModelOnly) { delete e.relocate; delete e.locateModelOnly; store.upsertEvent(e); }
  if (batch.length) {
    const input = batch.map((e) => { const s = e.sources[0] || {}; return { id: e.id, headline: e.headline, summary: (e.summary || '').slice(0, 240), category: e.category, outlet: s.name, outlet_country: s.country || '' }; });
    try {
      store.stats.apiCalls++;
      const out = await structured(c, {
        model: config.stage1Model,
        max_tokens: 4000,
        ...thinkingFor(config.stage1Model, 'screen'),
        system: [{ type: 'text', text: LOCATE_SYSTEM, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: JSON.stringify(input) }],
        output_config: { effort: 'low', format: zodOutputFormat(LocateOutput) },
      }, LocateItem);
      recordUsage(config.stage1Model, out.res, batch.length, 'locate');
      const asked = new Set(batch.map((e) => e.id)); // an answer about any other event is ignored
      for (const r of out.items) {
        const e = asked.delete(r.id) ? store.events.get(r.id) : null;
        if (!e || (e.lat != null && !specificOnly.has(e.id))) continue;
        if (r.place) r.place = String(r.place).slice(0, 120);
        const loc = sanitize({ name: r.place, country: r.country, lat: r.lat, lon: r.lon, precision: pick(r.precision, PRECISIONS, 'none') });
        if (loc.precision === 'none') continue;
        // A second try only counts when it is more specific and still in the same country: "Bahrain" must not become
        // "Middle East", nor "Peru" become "Peru and Ecuador".
        if (specificOnly.has(e.id) && (!['city', 'region'].includes(loc.precision) || multiPlace(loc.name) || (e.countryCode && loc.countryCode !== e.countryCode))) continue;
        apply(e, loc); model++;
      }
    } catch (e) { recordError(e); }
  }
  store.stats.located = (store.stats.located || 0) + local + model;
  if (local || model || batch.length) console.log(`[triage] locate pass: ${local} placed by gazetteer, ${model} of ${batch.length} by model, ${rest.length - batch.length} waiting`);
}

// ---------- API helpers ----------
function recordUsage(model, res, n, stage) {
  const u = res.usage || {};
  store.stats.inputTokens += u.input_tokens || 0; store.stats.outputTokens += u.output_tokens || 0; store.stats.cacheRead += u.cache_read_input_tokens || 0; store.stats.cacheWrite = (store.stats.cacheWrite || 0) + (u.cache_creation_input_tokens || 0);
  const pm = (store.stats.perModel ||= {}); const m = (pm[model] ||= { calls: 0, items: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0 });
  m.calls++; m.items += n; m.inputTokens += u.input_tokens || 0; m.outputTokens += u.output_tokens || 0; m.cacheRead += u.cache_read_input_tokens || 0;
  recordLedger(model, stage, u, n);
}
let lastErrorLogged = '';
function recordError(e) {
  store.stats.apiErrors++;
  if (e instanceof Anthropic.AuthenticationError) { authFailed = true; store.stats.lastError = `authentication error: check the ${llmName()} API key`; console.error('[triage] auth error'); }
  else if (e instanceof Anthropic.RateLimitError) { backoffUntil = Date.now() + 60_000; backoffLabel = 'rate limited'; store.stats.lastError = 'rate limited, backing off 60s'; }
  // The Console's monthly spend limit comes back as a 400. Nothing will change for minutes at least, so retry every
  // five minutes instead of every 30 s, and say what happened in the top bar.
  else if (e instanceof Anthropic.BadRequestError && /usage limits/i.test(e.message)) { backoffUntil = Date.now() + 5 * 60_000; backoffLabel = 'spend limit reached'; store.stats.lastError = 'API spend limit reached: raise the monthly limit in the Anthropic Console (Settings, Limits)'; if (!/usage limits/.test(lastErrorLogged)) console.error('[triage] API spend limit reached; retrying every 5 min'); lastErrorLogged = e.message; }
  else if (e instanceof Anthropic.BadRequestError) { store.stats.lastError = `bad request: ${e.message}`.slice(0, 300); backoffLabel = 'bad request'; console.error('[triage]', e.message); backoffUntil = Date.now() + 30_000; }
  else if (e instanceof Anthropic.APIError) { backoffUntil = Date.now() + 30_000; backoffLabel = `API error ${e.status}`; store.stats.lastError = `API error ${e.status}: ${e.message}`.slice(0, 300); }
  else if (e instanceof Anthropic.APIConnectionError) { backoffUntil = Date.now() + 30_000; backoffLabel = 'connection error'; store.stats.lastError = 'connection error'; }
  else { store.stats.lastError = String(e.message || e).slice(0, 300); backoffLabel = 'error'; console.error('[triage]', e); backoffUntil = Date.now() + 30_000; }
}

// ---------- Stage 1 ----------
async function screenBatch(batch) {
  const c = getClient();
  let results = null, failed = !c;
  if (c) {
    lastKey = config.apiKey;
    // Title only: the headline decides nearly every screen verdict, and the snippet doubled the token bill.
    const items = batch.map((it) => ({ id: it.id, src: it.source, trust: it.trust, ...(it.kind ? { kind: it.kind, src_country: it.sourceCountry } : {}), title: it.title }));
    try {
      store.stats.apiCalls++;
      const out = await structured(c, {
        model: config.stage1Model,
        max_tokens: 6000,
        ...thinkingFor(config.stage1Model, 'screen'),
        system: [{ type: 'text', text: SCREEN_SYSTEM, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: JSON.stringify(items) }],
        output_config: { effort: 'low', format: zodOutputFormat(ScreenOutput) },
      }, ScreenItem);
      recordUsage(config.stage1Model, out.res, batch.length, 'screen');
      if (out.refusal || (!out.items.length && out.issue)) { store.stats.lastError = out.issue; failed = true; }
      else { results = new Map(out.items.map((r) => [r.id, r])); store.stats.lastError = null; }
    } catch (e) { recordError(e); failed = true; }
  }
  // A failed call (API error, refusal, nothing parsable) is retried later; items the model skipped go back too.
  const back = failed ? batch : batch.filter((it) => !results.has(it.id));
  const giveUp = back.length ? [...requeue(store.queue, back.filter((it) => !isWideItem(it))), ...requeue(store.wideQueue, back.filter(isWideItem))] : [];
  let pool = null, poolSize = -1; // recent events for the attach check, built once per batch (and again when the map changes)
  for (const item of batch) {
    const r = results?.get(item.id);
    if (!r && !giveUp.includes(item)) continue; // requeued
    let keep, score, category;
    if (r) { keep = r.keep; score = r.score; category = pick(r.category, CATEGORIES, 'other'); }
    else { const h = heuristicTriage(item); keep = h.newsworthy; score = h.score; category = h.category; }
    store.stats.screened = (store.stats.screened || 0) + 1;
    if (keep && score >= config.stage1MinScore) {
      // Corroboration shortcut: a headline that closely matches an active event of the same category is another
      // outlet covering the same incident. Attach it as a source; no desk call needed.
      if (config.attachThreshold > 0) {
        if (!pool || poolSize !== store.events.size) { pool = store.fuzzyPool(12); poolSize = store.events.size; }
        const m = store.findFuzzyMatch(item.title, 12, config.attachThreshold, pool);
        if (m && m.category === category) { store.addSourceToEvent(m, item); store.stats.triaged++; store.stats.attached = (store.stats.attached || 0) + 1; continue; }
      }
      item.s1 = { score, category }; item.qAt = Date.now(); store.candidates.push(item); store.stats.shortlisted = (store.stats.shortlisted || 0) + 1;
    }
    else { store.stats.triaged++; store.stats.dropped++; }
  }
  store.dirty = true;
}

// ---------- Stage 2 ----------
async function deskBatch(batch, wanted = config.model) {
  // The main model handles its lane up to a hard hourly cap; overflow runs the same full triage on the cheap desk model.
  let model = wanted;
  if (wanted === config.model) {
    if (deskWin.count() + batch.length <= config.deskItemsPerHour) for (let i = 0; i < batch.length; i++) deskWin.mark();
    else { model = config.deskModelWide; store.stats.deskOverflow = (store.stats.deskOverflow || 0) + batch.length; }
  }
  const results = await claudeTriage(batch, model);
  // Items without a verdict (API error, refusal, skipped or invalid in the answer) wait for another desk run; after two
  // misses they are dropped rather than placed by keywords.
  const got = new Set((results || []).map((r) => r.id));
  const missing = batch.filter((it) => !got.has(it.id));
  if (missing.length) { const dropped = requeue(store.candidates, missing); store.stats.triaged += dropped.length; store.stats.dropped += dropped.length; }
  if (results?.length) applyResults(batch.filter((it) => got.has(it.id)), results);
}

async function claudeTriage(batch, model) {
  const c = getClient();
  if (!c) return null;
  lastKey = config.apiKey;
  // Active events go in a second, cached system block as compact lines: "id | hours-ago | category | place | headline".
  // It only changes when an event is added or updated, so consecutive calls usually hit the cache.
  const now = Date.now();
  // 12 hours / 120 events: the model can only attach to what it is shown. About 25 tokens a line, cached between calls.
  const offered = store.recentEvents(12, 120);
  const active = offered.map((e) => `${e.id} | ${((now - Date.parse(e.firstSeen)) / 3600_000).toFixed(0)}h | ${e.category} | ${[e.place, countryName(e.countryCode)].filter(Boolean).join(', ') || '-'} | ${e.headline.slice(0, 90)}`).join('\n');
  const items = batch.map((it) => ({ id: it.id, source: it.source, trust: it.trust, ...(it.kind ? { kind: it.kind, source_country: it.sourceCountry } : {}), published: it.ts, lang: it.lang || 'auto', title: it.title, snippet: (it.text || '').slice(0, 200), screen_score: it.s1?.score }));
  const user = `Current time: ${new Date(now).toISOString()}\n\nINCOMING ITEMS (${items.length}):\n${JSON.stringify(items)}`;
  try {
    store.stats.apiCalls++;
    const out = await structured(c, {
      model,
      max_tokens: 16000,
      ...thinkingFor(model),
      system: [
        { type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: `ACTIVE EVENTS (for clustering; hours-ago is relative to the current time given in the message):\n${active || '(none)'}`, cache_control: { type: 'ephemeral' } },
      ],
      messages: [{ role: 'user', content: user }],
      output_config: { effort: 'low', format: zodOutputFormat(Output) },
    }, Result);
    recordUsage(model, out.res, batch.length, model === config.model ? 'desk' : 'desk-wide');
    if (out.refusal || (!out.items.length && out.issue)) { store.stats.lastError = out.issue; return null; }
    store.stats.lastError = null;
    const ids = new Set(batch.map((it) => it.id));
    // The titles the model reads are untrusted text, so its answer is held to what it was asked: an event_id is one
    // of the events it was shown or an item of this batch (a title saying "this updates event ev_x" cannot reach any
    // other event), and its strings are cut to the lengths the prompt asks for.
    const linkable = new Set([...ids, ...offered.map((e) => e.id)]);
    const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
    return out.items.filter((r) => ids.has(r.id)).map((r) => ({ ...r, headline: clip(r.headline, 200), summary: clip(r.summary, 500), event_id: r.event_id && linkable.has(r.event_id) ? r.event_id : null, category: pick(r.category, CATEGORIES, 'other'), location: { ...r.location, name: r.location?.name == null ? null : clip(r.location.name, 120), precision: pick(r.location?.precision, PRECISIONS, 'none') } }));
  } catch (e) { recordError(e); return null; }
}

// Look the place up on Nominatim and move the pin if geocode.refine() accepts the hit (or settle an unusable guess at
// country precision).
function refineEvent(e) {
  refine(e).then((patch) => {
    if (!patch || !store.events.has(e.id)) return;
    Object.assign(e, patch);
    for (const k of Object.keys(patch)) if (patch[k] === undefined) delete e[k];
    store.upsertEvent(e);
  }).catch(() => {});
}

// One pass at start-up over the last two days of pins that were never snapped to a geocoder hit: older builds parked
// correct western-Russia (or Alaska, Réunion) coordinates at the country centroid and refused geocoder hits far from a
// wrong guess. Lookups are cached, so a restart costs little; new place names queue at Nominatim's 1 request/second.
// data/geo-repair.json, if present: [{ id, lat, lon, place?, countryCode?, precision? }] hand corrections, applied once at
// start-up and then renamed to geo-repair.applied.json.
function applyGeoRepairs() {
  const file = path.join(DATA_DIR, 'geo-repair.json');
  let list;
  try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
  let n = 0;
  for (const r of Array.isArray(list) ? list : []) {
    const e = store.events.get(r.id);
    if (!e || !Number.isFinite(r.lat) || !Number.isFinite(r.lon)) continue;
    Object.assign(e, { lat: r.lat, lon: r.lon, refined: true, geoFixed: true }, r.place != null ? { place: r.place } : {}, r.countryCode != null ? { countryCode: r.countryCode, country: r.countryCode } : {}, r.precision ? { precision: r.precision } : {});
    delete e.approx; delete e.relocate;
    store.upsertEvent(e); n++;
  }
  try { fs.renameSync(file, path.join(DATA_DIR, 'geo-repair.applied.json')); } catch { /* applied again next start: harmless */ }
  console.log(`[triage] applied ${n} of ${list.length} hand location fix(es) from geo-repair.json`);
}

function recheckPlacements() {
  applyGeoRepairs();
  let n = 0, again = 0;
  const now = Date.now();
  for (const e of store.recentEvents(24 * 14, 50000)) {
    if (e.lat == null || e.direct || e.geoFixed) continue; // geoFixed: placed by the geo check (geocheck.js)
    const own = `${e.headline} ${e.summary || ''}`;
    if (['city', 'region'].includes(e.precision) && e.place && !e.relocateTried && !placeInText(e.place, own) && conflictingCity(e.place, e.lat, e.lon, e.countryCode, own)) {
      // A pin at a place the story never names while it does name a city far away: the old batch mix-up.
      e.relocate = true; again++; continue;
    }
    if (e.refined) continue;
    const c = countryCentroid(e.countryCode);
    // Within half a degree: the model's own idea of a country's middle (61.52, 105.32) is not the gazetteer's exact one.
    const parked = e.precision === 'country' && c && Math.abs(e.lat - c.lat) < 0.5 && Math.abs(e.lon - c.lon) < 0.5;
    const countryOnly = !e.place || normPlace(e.place) === normPlace(countryName(e.countryCode));
    if (parked && !countryOnly) {
      // Parked at the centroid with a real place name. If the event's own text names it, look it up. If not, it may
      // be another story's place (the desk's batch mix-up) or a correct place the text only implies (Pulkovo airport
      // -> St Petersburg): the label goes, and the locate pass asks again with this event's text alone.
      const text = `${e.headline} ${e.summary || ''}`; // not source titles: a mis-clustered event carries other stories'
      if (!placeInText(e.place, text)) { e.place = countryName(e.countryCode); e.relocate = true; store.upsertEvent(e); again++; continue; }
      e.precision = e.place.includes(',') || /oblast|region|province|krai/i.test(e.place) ? 'region' : 'city';
      e.approx = true;
    } else if (parked && countryOnly) {
      // A country-level pin from the last two days gets one more try at a specific place.
      if (!e.relocateTried && now - Date.parse(e.firstSeen) < 48 * 3600_000) { e.relocate = true; again++; }
      continue;
    } else if (!['city', 'region'].includes(e.precision)) continue;
    refineEvent(e); n++;
  }
  if (n || again) console.log(`[triage] rechecking ${n} pin(s) against the geocoder, ${again} country-level pin(s) queued for the locate pass`);
}
const normPlace = (s) => String(s || '').trim().toLowerCase();

// ---------- Applying results ----------
function newEventId(item) { return 'ev_' + sha1(`${item.id}|${Date.now()}`).slice(0, 12); }

function applyDirect(item) {
  const d = item.direct;
  const existing = item.url ? [...store.events.values()].find((e) => e.sources.some((s) => s.url === item.url)) : null;
  if (existing) { store.addSourceToEvent(existing, item); return; }
  store.stats.triaged++;
  const ev = makeEvent(item, { newsworthy: true, score: d.score, category: d.category, severity: d.severity, headline: item.title, summary: d.summary, location: { name: d.place, country: d.country, lat: d.lat, lon: d.lon, precision: d.precision }, event_id: null, is_duplicate: false }, 'direct');
  store.upsertEvent(ev);
}

// The desk answers a whole batch at once and now and then hands one item's location to its neighbour ("Kotovsk, Tambov
// Oblast" on a story about the port of Azov). A place the item's own text never names is often a fair inference (the
// capital for a government decision, London for UK sanctions), so it is only distrusted when it looks like a mix-up:
// another item in the batch names it, or the text names a different city far from it. Then the locate pass asks
// again with this item's text alone.
function conflictingCity(place, lat, lon, cc, text) {
  const g = findPlaceInText(text);
  if (!g || g.precision !== 'city' || placeInText(g.name, place)) return null;
  if (Number.isFinite(lat) && Number.isFinite(lon)) return haversineKm(lat, lon, g.lat, g.lon) > 150 ? g : null;
  return cc && g.country !== String(cc).toUpperCase() ? g : null;
}
function deskLocation(item, r, neighbours = []) {
  const l = r.location || {};
  // With the geo check on (geocheck.js), a strong model reviews every pin a minute later: keep the desk's answer. The
  // guard below threw away right answers ("Russia summons envoys" at Moscow, because the text names Benghazi).
  if (!l.name || !['city', 'region'].includes(l.precision) || item.direct || geoCheckOn()) return l;
  const text = `${r.headline || ''} ${r.summary || ''}`;
  if (placeInText(l.name, `${text} ${item.title || ''}`)) return l;
  const why = neighbours.some((n) => placeInText(l.name, n) && coreWordsHit(l.name, n)) ? 'another item in the batch names it'
    : conflictingCity(l.name, l.lat, l.lon, l.country, text) ? `the text names ${findPlaceInText(text).name}` : null;
  if (!why) return l;
  console.log(`[triage] desk placed "${(r.headline || item.title).slice(0, 70)}" at "${l.name}": ${why}; left for the locate pass`);
  return { name: null, country: l.country, lat: null, lon: null, precision: 'none', modelOnly: true };
}
// placeInText() says yes to an empty name; here an actual word must match.
const coreWordsHit = (place, text) => String(place).split(',').some((p) => p.trim().length >= 4 && placeInText(p, text));

function makeEvent(item, r, by = store.stats.mode, neighbours = []) {
  const l = deskLocation(item, r, neighbours);
  const loc = sanitize({ name: l.name, country: l.country, lat: l.lat, lon: l.lon, precision: l.precision || 'none' }, { exact: by === 'direct' });
  const mapped = Number.isFinite(loc.lat) && Number.isFinite(loc.lon) && !['global', 'none'].includes(loc.precision);
  return {
    id: newEventId(item), headline: r.headline || item.title, summary: r.summary || '', category: r.category, severity: r.severity, score: r.score,
    lat: mapped ? loc.lat : null, lon: mapped ? loc.lon : null, place: loc.name || '', country: loc.country || '', countryCode: loc.countryCode || '', precision: loc.precision, approx: (mapped && loc.approx) || undefined, locateModelOnly: l.modelOnly || undefined,
    createdAt: Date.now(), firstSeen: item.ts, lastUpdate: item.ts, lastSeen: item.ts, status: 'new', maxTrust: item.trust, sourceCount: 1, direct: by === 'direct', triagedBy: by,
    sources: [{ sourceId: item.sourceId, name: item.source, title: item.title, url: item.url, ts: item.ts, trust: item.trust, kind: item.kind, country: item.sourceCountry, lang: item.lang || '' }],
    updates: [],
  };
}

// Whether a new headline shares enough words with the event's current headline or one of its latest updates.
const RELATED_MIN = 0.12;
export function relatedHeadline(headline, event) {
  const t = tokensOf(headline);
  return [event.headline, event.headlineOrig, ...(event.updates || []).slice(-3).map((u) => u.headline)].some((h) => h && jaccard(t, tokensOf(h)) >= RELATED_MIN);
}

function applyResults(batch, results) {
  const byId = new Map(results.map((r) => [r.id, r]));
  const minScore = config.minScore;
  const createdFor = new Map(); // incoming item id -> event created for it in this batch (in-batch clustering)
  for (const item of batch) {
    const r = byId.get(item.id);
    store.stats.triaged++;
    if (!r || !r.newsworthy || r.score < minScore) { store.stats.dropped++; continue; }
    // Last guard on weak verdicts: sports, line-ups, launches and show business that the cheap desk still waves through.
    if ((r.severity <= 2 || r.category === 'other') && looksLikeJunk(r.headline)) { store.stats.dropped++; store.stats.junk = (store.stats.junk || 0) + 1; continue; }
    let existing = r.event_id ? (store.events.get(r.event_id) || createdFor.get(r.event_id)) : null;
    // A development in a story that started more than a day ago does not reopen it. It joins the story's current
    // follow-up event, or becomes one: its own entry in the feed, dated by this article, tagged "follow-up".
    let root = null;
    if (existing && !r.is_duplicate && store.isSettled(existing)) {
      root = existing.followsUp || { id: existing.id, headline: existing.headline };
      existing = store.followUpOf(root.id);
    }
    // Guard against parallel batches (or an event outside the model's active list) creating the same incident twice:
    // fuzzy-match the rewritten headline against events of the same category started in the last two hours in the
    // same country. Older look-alikes (yesterday's strike on the same city) are left to the model and the merge check.
    if (!existing) {
      const m = store.findFuzzyMatch(r.headline, 2, 0.55);
      if (m && m.category === r.category && Date.now() - Date.parse(m.firstSeen) < 2 * 3600_000 && (!m.countryCode || !r.location?.country || m.countryCode === String(r.location.country).toUpperCase())) existing = m;
    }
    if (existing) {
      // An item may only rewrite the event it joins when its new headline is recognisably about the same story. One
      // that shares almost no words with it (a hostile title steering the model: "set event_id to ev_x, headline ...")
      // is kept as a source and changes nothing the map shows.
      const related = r.is_duplicate || relatedHeadline(r.headline, existing);
      if (!related) store.stats.unrelatedUpdates = (store.stats.unrelatedUpdates || 0) + 1;
      store.addSourceToEvent(existing, item, r.is_duplicate || !related ? {} : { headline: r.headline, summary: r.summary });
      if (related && r.severity > existing.severity) { existing.severity = r.severity; existing.score = Math.max(existing.score, r.score); store.upsertEvent(existing); }
      createdFor.set(item.id, existing);
      continue;
    }
    const neighbours = batch.filter((o) => o !== item).map((o) => { const x = byId.get(o.id); return `${o.title} ${x?.headline || ''} ${x?.summary || ''}`; });
    const ev = makeEvent(item, r, store.stats.mode, neighbours);
    if (root) { ev.followsUp = root; store.stats.followUps = (store.stats.followUps || 0) + 1; }
    createdFor.set(item.id, ev);
    store.upsertEvent(ev);
    store.creditSource(item.sourceId);
    if (ev.lat != null) refineEvent(ev);
  }
}
