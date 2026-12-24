// Two-stage triage (Claude first, the gateway past the daily budget; see llm.js).
//   Stage 1 "screen" (fast tier, thinking off): every headline, one short line each; the answer lists only the keepers.
//   Stage 2 "desk"   (desk tier, full schema): only the shortlist → final verdict, severity, headline, geocoding,
//                    clustering; the answer lists only what goes on the map.
// Items and events are named by short indices ("12", "e7") in prompts and answers: a 40-character hash id costs about
// 25 tokens each time it is read or written, and output costs five times input.
// Direct items (USGS/GDACS) and near-duplicate headlines never reach a model at all.
import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { config, DATA_DIR } from './config.js';
import { askModel, route, llmAvailable, llmName, NoModelError } from './llm.js';
import { store, isWideItem } from './store.js';
import { heuristicTriage, looksLikeJunk } from './heuristic.js';
import { sanitize, refine, placeInText, multiPlace } from './geocode.js';
import { countryCode, countryName, countryCentroid, countryAnchor, countriesIn, findPlaceInText } from './gazetteer.js';
import { sha1, tokens, tokensOf, jaccard, haversineKm, quakeMagnitude } from './util.js';
import { geoCheckWillReview } from './geocheck.js';
import { SphereError } from './sphere.js';
import { EventIndex, mostSimilar, similarPairs } from './similar.js';
import { translate, needsTranslation } from './translate.js';

export const CATEGORIES = ['conflict', 'terror', 'disaster', 'accident', 'unrest', 'politics', 'security', 'crime', 'health', 'economy', 'other'];

// ---------- Stage 1: screen ----------
const ScreenItem = z.object({
  i: z.number().int(),
  score: z.number().int().min(0).max(100),
  // Plain string, mapped onto CATEGORIES afterwards: a stray label must never invalidate a whole batch.
  category: z.string().describe(`One of: ${CATEGORIES.join(', ')}`),
});
const ScreenOutput = z.object({ keep: z.array(ScreenItem) });

const SCREEN_SYSTEM = `You screen headlines for a live world-news map (like Liveuamap, global). Decide for each item whether it is an actual event worth a pin on that map right now.

keep=true ONLY for real, current events: armed conflict (strikes, attacks, offensives, ceasefires, shootdowns), terrorism and mass-casualty violence, assassinations, significant disasters (M5.5+ quakes, storms at landfall, major floods/fires/eruptions), major accidents (air/rail crashes, big explosions, collapses), large protests/riots/coups/crackdowns, high politics with real-world effect (leaders resigning or dying, election results, a prime minister elected or ousted, a government formed, a cabinet named or reshuffled, a party entering or leaving government, a coalition broken, a senior minister resigning, sanctions, declarations of war or emergency, missile/nuclear tests, diplomatic ruptures), public-health emergencies, major infrastructure failures or cyberattacks, and economic shocks (crashes, defaults, currency collapses).
keep=false for everything else: opinion, analysis, explainers, interviews, profiles, features, culture, sport, entertainment, lifestyle, business-as-usual, routine politics and statements, minor or local crime, promotional content, anniversaries, polls, roundups, speculation, and anything that is not a concrete event.
Never keep: match results, line-ups, transfers, awards and player news of any sport; product launches, reviews and company news; films, music, television, celebrities; weather forecasts (a flood or storm that has hit is an event, a forecast is not); court cases and local crime without mass casualties, EXCEPT a crime that is a major national story where it happened (see below); "X says/warns/urges" without a concrete action.
Notable national crime is an event: a murder or attack that a national public broadcaster or major paper treats as a big story (a killing of a politician, journalist or other public figure, a murder that leads the national news, a double or multiple killing, a high-profile murder case reaching an arrest, charge or verdict, threats or attacks on politicians). Keep those (score 60-70), whatever the country: a famous murder case in Sweden or Norway matters to that country like a terror attack does elsewhere. A routine stabbing, robbery or assault is still local crime.
Titles come in any language and are often terse ("Kristerssons ministerbesked" = the Swedish PM names his new cabinet): judge what they mean, not how dramatic they sound. A national public broadcaster (trust 3) does not need the higher bar.
Be strict: when in doubt, drop. Tabloid or state-media items (trust 1) need a higher bar.
Items may carry kind=government|military|state-media (official channels: presidencies, ministries, armed forces, state agencies). Keep official items when they announce or claim a concrete action or event (strikes, mobilisation, sanctions, arrests, test launches, border closures, ultimatums, declarations), including claims that may be propaganda: the map wants to see what each state is saying happened. Drop routine protocol: meetings, congratulations, ceremonies, speeches without a concrete action. Drop live tracking and alert chatter: "missiles/drones heading toward X", air-raid sirens, "threat of ballistic missiles", "all clear". A strike that actually hit something is an event; the tracking of it is not.
score: 90-100 world-changing or mass casualty; 75-89 major; 60-74 clearly map-worthy; 40-59 marginal; <40 not for the map.

Input: one item per line, "index | trust | official tag (kind, country) or - | source | title".
Output: "keep" lists ONLY the items to keep, as {i: index, score, category}. Leave every other item out: an item you do not list is dropped. Most batches keep a small minority.`;
// The local 9B model gets its own screen: a score for every line instead of a list of the keepers. Asked for the keepers
// alone, with "when in doubt, drop", it silently left out 17 of 39 labelled must-keep items (2026-12-24, scripts/eval.mjs:
// a US-China trade truce, a landslide with 60 dead); a line it has to score is a line it has read.
// Nothing but the score: every optional field is filled in for every line (600 tokens an answer instead of 160), and with
// the details in a list of their own the 9B model wrote nonsense for scores.
const LocalScreenItem = z.object({ i: z.number().int(), score: z.number().int().min(0).max(100) });
const LocalScreenOutput = z.object({ items: z.array(LocalScreenItem) });
const LOCAL_SCREEN_SYSTEM = `You score headlines for a live world-news map. The map shows what is happening in the world right now: concrete events, each with a pin. Score EVERY line from 0 to 100 for how much it belongs there.

80-100: major: many dead, war escalation, a leader toppled, a big disaster, a treaty or truce between major powers.
60-79: a clear event: a strike, attack, shootdown, tanker hit, drone interception; a bombing or mass shooting; a deadly crash, fire, collapse, flood, landslide, storm that cancels flights or cuts power; a quake that did damage; a large protest, coup, crackdown; sanctions, a major law signed, a cabinet or government falling, an agreement between states, a court ruling against a state; an outbreak; a large cyberattack; a killing the whole country follows. A new report, toll or official claim about such an event scores the same as the event.
40-59: a real event of regional or minor interest: a local crime with one victim, a small fire, a routine court step, a minor quake.
0-39: not an event: opinion, analysis, explainers, interviews, features, live-blog pages without a named event, sport, entertainment, celebrities, lifestyle, products, company results, share prices, weather forecasts, holiday greetings, advice, anniversaries, statements and visits with no concrete action.

Titles come in any language and are often terse: judge what they mean. Official channels (government, military, state media) count when they announce or claim a concrete action, even if it may be propaganda; their greetings, meetings and praise do not. A sensational claim from a trust 1 source scores a little lower.

Input: one item per line, "index | trust | official tag (kind, country) or - | source | title".
Output: "items": one {i, score} for every input line, in order.`;
const screenLine = (it, i) => `${i} | ${it.trust || 1} | ${it.kind ? `${it.kind}${it.sourceCountry ? ` ${it.sourceCountry}` : ''}` : '-'} | ${String(it.source || '').slice(0, 40)} | ${String(it.title || '').replace(/\s+/g, ' ').slice(0, 220)}`;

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
  i: z.number().int(),
  score: z.number().int().min(0).max(100),
  category: z.string().describe(`One of: ${CATEGORIES.join(', ')}`),
  severity: z.number().int().min(1).max(5),
  event: z.string().nullable().describe('"e<n>": the active event this item is about; "i<n>": an earlier incoming item of this batch about the same incident; null: a new event'),
  dup: z.boolean().describe('true if the item adds nothing new to the event in "event"'),
  headline: z.string().optional().describe('Tight, factual English headline, max 110 chars. Leave out when dup=true.'),
  summary: z.string().optional().describe('One or two sentences, English, what happened, where, scale. Max 220 chars. Leave out when dup=true.'),
  location: Location.optional().describe('Leave out when dup=true.'),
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
You are given the list of currently active events. If an item is about the same incident as an active event (another outlet reporting it, a casualty update, a new development in the same unfolding situation), set event to that event's ref ("e12"). Set dup=true if it adds nothing new: a later article that retells the same facts in other words, a recap, a background piece or a reaction round-up is a duplicate, however recently it was published. This matters most for events that started more than a day ago (the hours-ago column is when the event started): there, dup=false is shown to the analyst as a separate follow-up entry, so reserve it for a real new fact (a new death toll, an arrest, a ruling, a retaliation). A new, distinct incident in the same war or place is a NEW event (event null): e.g. a strike on Kharkiv today is separate from yesterday's strike on Odesa. Ongoing situations get one event per distinct incident, not one per war.
Incoming items can also be about each other: when two or more INCOMING items report the same incident and no active event matches, give the first one event null and give each later one event = "i" + the first item's index ("i3"). Never create two events for one incident.

## Input
INCOMING ITEMS: one JSON object per line: i (index), src, trust, kind and src_country (official channels only), age_min (minutes since publication), title, ${config.sphere.enabled ? 'en (the title in English, a quick machine translation), ' : ''}snippet, s1 (the screen's score).
ACTIVE EVENTS: one per line, "ref | hours since it started | category | place | headline".

## Output
"items" lists ONLY the items that belong on the map (newsworthy, score ${config.minScore} or more). Leave every other item out: an item you do not list is dropped. For dup=true give only i, score, category, severity, event and dup (the event keeps its own headline and place). Otherwise also headline, summary and location. Headlines: English, factual, specific, present tense, no clickbait, no source name, include place and scale ("Russian missile strike kills 12 in Kharkiv apartment block"). Summaries: English, 1-2 sentences, the concrete facts. Translate non-English items.`;
// ---------- Structured calls ----------
// Every structured call is validated item by item. A whole-response parse rejects everything over one bad field (a
// desk batch of 30 was lost to a single invalid category). Here the good items are kept, the bad ones counted, and the
// caller decides what to retry.
async function structured(req, itemSchema, key = 'items') {
  const out = await askModel(req);
  noteCall(out, req.items || 1);
  if (out.refusal) return { out, items: [], bad: 0, refusal: true, issue: 'refusal' };
  const data = out.data;
  const list = Array.isArray(data?.[key]) ? data[key] : [];
  const items = [], issues = [];
  for (const raw of list) { const r = itemSchema.safeParse(raw); if (r.success) items.push(r.data); else issues.push(`${r.error.issues[0]?.path?.join('.') || '?'}: ${r.error.issues[0]?.message || 'invalid'}`); }
  if (!data || !Array.isArray(data[key])) issues.push(`unparsable output${out.truncated ? ' (cut off)' : ''}`);
  if (issues.length) console.warn(`[triage] ${issues.length} invalid item(s) in a ${out.model} answer: ${issues[0]}`);
  return { out, items, bad: issues.length, issue: issues[0] || null, refusal: false, ok: Boolean(data && Array.isArray(data[key])) };
}
const pick = (v, allowed, dflt) => (allowed.includes(v) ? v : dflt);

// ---------- Status ----------
let busy = false, backoffUntil = 0, backoffLabel = '', authFailed = false, lastKey = '';

export function triageStatus() {
  if (!llmAvailable()) return { mode: 'heuristic', reason: 'no Claude (CLI or API) and no gateway configured' };
  const r = route('desk');
  if (authFailed && lastKey === config.apiKey && r?.provider !== 'claude') return { mode: 'heuristic', reason: 'gateway key rejected (authentication error)' };
  if (Date.now() < backoffUntil) return { mode: 'backoff', label: backoffLabel, reason: `${store.stats.lastError || 'API error'}; retrying ${new Date(backoffUntil).toISOString().slice(11, 16)}Z` };
  if (!r) return { mode: 'backoff', label: 'no model', reason: 'nothing to call right now' };
  return { mode: 'claude', model: r.model, provider: r.provider };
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
  // Every five minutes: a pair waits a little longer, and one call judges what used to take five.
  setTimeout(() => mergeCheck(), 20_000).unref();
  setInterval(() => mergeCheck(), 5 * 60_000).unref();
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
export function isRepeatTitle(item) {
  const words = [...tokens(item.title)];
  if (words.length < 3) return false;
  // The word split leaves out short numbers: with only the words, "kills 30" was a repeat of "kills 12" and an aftershock
  // a repeat of the main quake.
  const k = sha1([...words.sort(), ...(String(item.title).match(/\d+(?:[.,]\d+)?/g) || []).sort()].join(' ')).slice(0, 16);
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
// The same rank decides which items a full queue gives up first (store.evict): the weakest, then the oldest.
store.itemScore = heur;
// Drops queued items published (or, without a date, queued) more than backlogMaxAgeHours ago. Returns how many.
export function pruneStale(now = Date.now()) {
  const hours = config.backlogMaxAgeHours;
  if (!(hours > 0)) return 0;
  const cutoff = now - hours * 3600_000;
  const fresh = (it) => { const t = Date.parse(it.ts); return (Number.isFinite(t) ? t : it.qAt || now) >= cutoff; };
  let dropped = 0;
  for (const key of ['queue', 'wideQueue', 'candidates']) {
    const q = store[key], kept = q.filter(fresh);
    if (kept.length === q.length) continue;
    dropped += q.length - kept.length;
    if (key === 'candidates') store.candidates = kept; else { q.length = 0; q.push(...kept); }
  }
  if (dropped) { store.stats.stale = (store.stats.stale || 0) + dropped; store.stats.triaged += dropped; store.dirty = true; }
  return dropped;
}
const newestFirst = (a, b) => (Date.parse(b.ts) || b.qAt || 0) - (Date.parse(a.ts) || a.qAt || 0);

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
    // The backlog age cutoff holds in every mode: while the model is paused (backoff) the queues would otherwise only
    // grow, and the free heuristic drain has no use for yesterday's items either.
    const stale = pruneStale();
    if (stale) console.log(`[triage] dropped ${stale} queued item(s) older than ${config.backlogMaxAgeHours} h`);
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
      const p1 = config.sphere.enabled ? 1 : backlog > 600 ? 4 : backlog > 200 ? 3 : backlog > 60 ? 2 : 1;
      for (let i = 0; i < p1; i++) {
        let b = await takeBatch(store.queue, config.stage1BatchSize);
        if (b.length < config.stage1BatchSize) b = b.concat(await takeBatch(store.wideQueue, config.stage1BatchSize - b.length, true));
        if (b.length) jobs.push(screenBatch(b));
      }
    }
    // Stage 2: desk. Never send 1-2 items (the active-events context makes each call expensive). On Claude one lane
    // takes everything; on the gateway, trusted sources go to TRIAGE_MODEL and wide-net items to DESK_MODEL_WIDE.
    const isTrusted = (it) => (it.trust || 1) >= 2;
    const lanes = config.sphere.enabled || route('desk')?.provider === 'claude' ? [[() => true, 'trusted']] : [[isTrusted, 'trusted'], [(it) => !isTrusted(it), 'wide']];
    for (const [inLane, lane] of lanes) {
      const pool = store.candidates.filter((it) => inLane(it) && readyForDesk(it, now));
      if (config.deskNewestFirst) pool.sort(newestFirst);
      const due2 = pool.length >= config.deskMinBatch || (pool.length > 0 && now - oldest(pool) >= config.deskMaxWaitMs);
      if (!due2) continue;
      const p2 = config.sphere.enabled ? 1 : pool.length > 60 ? 2 : 1;
      for (let i = 0; i < p2; i++) {
        const b = pool.splice(0, config.triageBatchSize);
        if (!b.length) break;
        const ids = new Set(b.map((it) => it.id));
        store.candidates = store.candidates.filter((it) => !ids.has(it.id));
        jobs.push(deskBatch(b, lane));
      }
    }
    await Promise.all(jobs);
    if (config.sphere.enabled) await attachCheck();
    else for (const it of store.candidates) delete it.verdict; // held on Sphere before a restart: any other desk takes them as they are
    if (jobs.length) store.stats.lastTriageAt = new Date().toISOString();
  } finally { busy = false; }
}

// ---------- Merge check ----------
// Two outlets rarely word one incident alike, so the local safety net (headline similarity >= 0.6) misses most real
// duplicates, and a lower bar would fold distinct incidents together ("Ossoff wins Georgia" / "Warner wins Virginia").
// Loosely similar pairs go to the cheap model instead: same incident or not. Every minute, each pair judged once;
// a busy day is a few dozen pairs, a fraction of a cent. 24-hour window: a long-running event whose headline moved on
// (an election night rolling into its results) can still be matched against a fresh event for the same result.
const MergeOutput = z.object({ same: z.array(z.number().int()) });
const MERGE_SYSTEM = `You maintain the event list of a live world-news map. Each pair below is two event records that might describe the same incident. Reply with "same": the numbers of the pairs where both records are about one and the same incident; leave every other pair out. Same incident means: another outlet's report of it, a casualty or detail update, or a later development of that specific incident. Distinct incidents are not the same even when they share a place, war, election or day: a different city struck, a different race or seat won, a different crash. Nor is a pair where one record is broader than the other: a roundup, overview, tally or briefing covering several incidents ("midterms reshape Congress", "23 nationals killed in the conflict", "MoD claims strikes on several targets") versus one of the incidents it covers; a reaction, statement, investigation or retaliation versus the incident it responds to. The test: would one pin with one headline represent both records faithfully? Use the times, places, numbers and names; when in doubt, leave the pair out.`;
// The local model gets every pair whole and has to say what each record is about before it answers. Given two event
// lists and pairs of numbers it mixed records up (it joined a fire in Ottawa with one in Montreal, and "frozen assets"
// with "prisoners taken"); scripts/eval.mjs has the scores.
// A plain yes or no said "same" for 17 of 44 labelled pairs that are not (two air strikes in Gaza, a ban and the return it
// was made for); naming how the two relate makes it say what kind of "not" it is.
const RELATIONS = ['one incident', 'two incidents', 'incident and reaction', 'overview and part', 'shared subject only'];
const LocalMergeItem = z.object({
  n: z.number().int(),
  a: z.string().describe('What A is about, max 12 words: who did what, exactly where, when, with which numbers'),
  b: z.string().describe('What B is about, the same way'),
  relation: z.string().describe(`One of: ${RELATIONS.join('; ')}`),
});
const LocalMergeOutput = z.object({ pairs: z.array(LocalMergeItem) });
const LOCAL_MERGE_SYSTEM = `Two records on a live news map may be about one story. For every pair, say in a few words what A is about and what B is about, then name their relation:

- one incident: both report one and the same incident, decision or announcement: another outlet's wording, a new toll or detail, a later step of exactly that incident. Tolls and exact places often differ between reports of one incident ("Apapa, Lagos" / "Lagos"; 11 dead / 13 dead), and the pin of a record can be wrong: trust the words.
- two incidents: two things of one kind that happened separately, even in one city, war or strait: two shootings, two strikes, a drone shot down and a tanker hit, a quake and its aftershock, a traffic crash here and another there.
- incident and reaction: one is a statement, reaction, protest, lawsuit, security measure or consequence of what the other reports.
- overview and part: one sums up a day, a campaign or many incidents, the other is one of them.
- shared subject only: they share a country, person, place or topic, nothing more.
When torn between "one incident" and another relation, choose the other.

Output: "pairs": one entry for every pair, in order: {n, a, b, relation}.`;
const judged = new Map(); // "idA|idB" (sorted, so the pair keeps its key when the activity order flips) -> when it was judged (pairs are asked once)
const pairKey = (p) => (p.a.id < p.b.id ? `${p.a.id}|${p.b.id}` : `${p.b.id}|${p.a.id}`);
// Every call is a `claude -p` process, and a 5-minute check carried about 7 pairs (2026-12-08). New pairs now wait
// until there are MERGE_MIN of them or the first has waited MERGE_MAX_WAIT_MS; a call still takes at most 60 pairs
// (the answer is only the numbers of the matching pairs, far below its 1,000-token cap).
const MERGE_MIN = 16, MERGE_MAX_WAIT_MS = 15 * 60_000;
// Pairs one call may hold.
export const MERGE_CAP = config.sphere.enabled ? 5 : 60;
let mergePendingSince = 0;
// Whether to ask now: there is a full call, the usual minimum, or the first pair has waited long enough. (Until 2026-12-24
// the pairs were cut to 5 on Sphere first and then counted against the 16, so every check waited the full 15 minutes.)
export const mergeDue = ({ waiting, cap, since, now }) => waiting > 0 && (waiting >= Math.min(MERGE_MIN, cap) || now - since >= MERGE_MAX_WAIT_MS);
// An agency revises a magnitude by a few tenths; a 3.1 and a 5.5 are two quakes whatever the model says.
const farQuakes = ({ a, b }) => { const [x, y] = [quakeMagnitude(a.headline), quakeMagnitude(b.headline)]; return x != null && y != null && Math.abs(x - y) > 1; };
// Asks the model about pairs [{ a, b }]: the numbers of those that are one incident, or null for an unreadable answer.
export async function mergeCall(pairs, stage = 'merge') {
  const hhmm = (t) => String(t || '').slice(5, 16).replace('T', ' ');
  if (config.sphere.enabled) {
    const side = (e) => [e.headline, (e.summary || '').slice(0, 200), [e.place, countryName(e.countryCode)].filter(Boolean).join(', ') || '-', `since ${hhmm(e.firstSeen)}`, e.sources.slice(-2).map((x) => String(x.titleEn || x.title || '').slice(0, 120)).join(' / ')].join(' | ');
    store.stats.apiCalls++;
    const out = await structured({ stage, tier: 'extra', items: pairs.length, system: LOCAL_MERGE_SYSTEM, maxTokens: 1000, schema: LocalMergeOutput,
      prompt: `Each record: headline | summary | place | first report (UTC) | latest titles\n\n${pairs.map((p, i) => `Pair ${i}\nA: ${side(p.a)}\nB: ${side(p.b)}`).join('\n\n')}` }, LocalMergeItem, 'pairs');
    return out.ok ? new Set(out.items.filter((r) => /^one incident/i.test(r.relation) && pairs[r.n] && !farQuakes(pairs[r.n])).map((r) => r.n)) : null;
  }
  // Each event once (an event often sits in several pairs), then the pairs as two references: about half the input.
  const ref = new Map();
  for (const p of pairs) for (const e of [p.a, p.b]) if (!ref.has(e.id)) ref.set(e.id, { n: ref.size, e });
  const line = ({ n, e }) => [`e${n}`, e.headline, (e.summary || '').slice(0, 160), e.category, [e.place, countryName(e.countryCode)].filter(Boolean).join(', ') || '-', `${hhmm(e.firstSeen)} to ${hhmm(e.lastUpdate)}`, `${e.sourceCount} src`, e.sources.slice(-2).map((x) => String(x.title || '').slice(0, 140)).join(' / ')].join(' | ');
  const input = [
    'Events (id | headline | summary | category | place | first to last seen | sources | latest titles):',
    ...[...ref.values()].map(line),
    '',
    'Pairs (number: event event):',
    ...pairs.map((p, i) => `${i}: e${ref.get(p.a.id).n} e${ref.get(p.b.id).n}`),
  ].join('\n');
  store.stats.apiCalls++;
  const out = await askModel({ stage: 'merge', tier: 'extra', items: pairs.length, system: MERGE_SYSTEM, maxTokens: 1000,
    prompt: `Current time (UTC): ${hhmm(new Date().toISOString())}\n\n${input}`, schema: MergeOutput });
  noteCall(out, pairs.length);
  const same = MergeOutput.safeParse(out.data);
  if (!same.success) { console.warn(`[triage] merge check: unreadable answer from ${out.model}`); return null; }
  return new Set(same.data.same.filter((n) => pairs[n]));
}
// Pairs worth asking about, best first. By shared headline words alone (duplicateCandidates, the newest 600 events) a day
// gave 75 pairs and missed most duplicates; the index looks at every event of the day and finds some 700, nearly all of
// those above 0.35 one story. Only for the local model, whose calls cost nothing.
const PAIR_MIN = 0.2;
export function mergeCandidates() {
  const near = store.duplicateCandidates(0.3, 0.6, 24);
  if (!config.sphere.enabled) return near;
  const have = new Set(near.map(pairKey));
  return [...similarPairs(new EventIndex(store.recentEvents(24, Infinity)), { min: PAIR_MIN, skip: (a, b) => !store.mayBeOne(a, b) }).filter((p) => !have.has(pairKey(p))), ...near].sort((x, y) => y.score - x.score);
}
async function mergeCheck() {
  if (!llmAvailable() || Date.now() < backoffUntil) return;
  const waiting = mergeCandidates().filter((p) => !judged.has(pairKey(p)));
  if (!waiting.length) { mergePendingSince = 0; return; }
  if (!mergePendingSince) mergePendingSince = Date.now();
  if (!mergeDue({ waiting: waiting.length, cap: MERGE_CAP, since: mergePendingSince, now: Date.now() })) return;
  const pairs = waiting.slice(0, MERGE_CAP);
  mergePendingSince = 0;
  try {
    const same = await mergeCall(pairs);
    if (!same) return;
    const now = Date.now();
    for (const p of pairs) judged.set(pairKey(p), now);
    let merged = 0;
    for (const n of same) {
      const p = pairs[n];
      if (!p || !store.events.has(p.a.id) || !store.events.has(p.b.id)) continue;
      const [keep, drop] = Date.parse(p.a.firstSeen) <= Date.parse(p.b.firstSeen) ? [p.a, p.b] : [p.b, p.a];
      console.log(`[triage] merged "${drop.headline.slice(0, 80)}" into "${keep.headline.slice(0, 80)}"`);
      store.mergeEvents(keep, drop, { by: 'model' }); merged++;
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
  i: z.number().int(),
  place: z.string().nullable().describe('City, town, region or country name, else null'),
  country: z.string().nullable().describe('ISO 3166-1 alpha-2 code, else null'),
  lat: z.number().nullable(), lon: z.number().nullable(),
  precision: z.string().describe(`One of: ${PRECISIONS.join(', ')}`),
});
const LocateOutput = z.object({ items: z.array(LocateItem) });
const LOCATE_SYSTEM = `You place news events on a world map. For each event (headline, summary, outlet and the outlet's country) give the most specific place the text and your knowledge justify: the city or town where it happened, else the region, else the country, with lat/lon from your own knowledge. Place the EVENT, not the outlet and not a politician commenting on it. precision "global" for things with no single place (markets, a worldwide company, a UN vote); "none" only when the text gives no clue at all. Do not assume the outlet's country unless the text supports it. Answer with the event's number i; leave out events with no clue at all.`;
export async function locatePass() {
  if (!llmAvailable() || Date.now() < backoffUntil) return;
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
  const batch = rest.slice(0, config.sphere.enabled ? 5 : 40);
  for (const e of batch) if (e.relocate || e.locateModelOnly) { delete e.relocate; delete e.locateModelOnly; store.upsertEvent(e); }
  if (batch.length) {
    const input = batch.map((e, i) => { const s = e.sources[0] || {}; return JSON.stringify({ i, headline: e.headline, summary: (e.summary || '').slice(0, 240), category: e.category, outlet: s.name, outlet_country: s.country || '' }); }).join('\n');
    try {
      store.stats.apiCalls++;
      const out = await structured({ stage: 'locate', tier: 'extra', items: batch.length, system: LOCATE_SYSTEM, prompt: input, schema: LocateOutput, maxTokens: 4000 }, LocateItem);
      const asked = new Set(batch.map((e, i) => i)); // one answer per event, and only about the events asked
      for (const r of out.items) {
        const e = asked.delete(r.i) ? store.events.get(batch[r.i].id) : null;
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
// Pipeline counters for the admin page (the priced ledger itself is written by askModel).
function noteCall(out, n) {
  if (sphereDown) { console.log(`[triage] Sphere answers again after ${sphereDown} failed call(s)`); sphereDown = 0; }
  const u = out.usage || {}, model = out.model;
  store.stats.inputTokens += u.input_tokens || 0; store.stats.outputTokens += u.output_tokens || 0; store.stats.cacheRead += u.cache_read_input_tokens || 0; store.stats.cacheWrite = (store.stats.cacheWrite || 0) + (u.cache_creation_input_tokens || 0);
  const pm = (store.stats.perModel ||= {}); const m = (pm[model] ||= { calls: 0, items: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0 });
  m.calls++; m.items += n; m.inputTokens += u.input_tokens || 0; m.outputTokens += u.output_tokens || 0; m.cacheRead += u.cache_read_input_tokens || 0;
  if (out.provider === 'gateway') lastKey = config.apiKey;
}
let lastErrorLogged = '';
// Sphere worker or link failures (HTTP 5xx/530, unreachable, timed out, no free slot): back off longer each time, up to 5
// minutes, and log the first one of a run and the recovery instead of an error line with a stack for every call.
let sphereDown = 0;
function sphereFailed(e) {
  sphereDown++;
  const wait = Math.min(5 * 60_000, 30_000 * 2 ** Math.min(sphereDown - 1, 4));
  backoffUntil = Date.now() + wait; backoffLabel = e.busy ? 'Sphere busy' : `Sphere ${e.status ? `HTTP ${e.status}` : 'down'}`;
  store.stats.lastError = `${e.message}; retrying in ${Math.round(wait / 1000)} s`;
  if (sphereDown === 1 || e.message !== lastErrorLogged) console.warn(`[triage] ${e.message}; backing off ${Math.round(wait / 1000)} s`);
  lastErrorLogged = e.message;
}
function recordError(e) {
  store.stats.apiErrors++;
  if (e instanceof SphereError && e.transient) { sphereFailed(e); return; }
  if (e instanceof NoModelError) { backoffUntil = Date.now() + 60_000; backoffLabel = 'no model'; store.stats.lastError = e.message; return; }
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

// The desk finds the event a Hebrew or Chinese headline is about by its words (similar.js), so on the local model a
// shortlisted title is translated first. Shown stories get their titles translated anyway, and each title only once.
function askEnglish(item) {
  if (config.sphere.enabled) translate(item.title, item.lang, (en) => { item.en = en.replace(/\s+/g, ' ').trim().slice(0, 200); }, { soon: true });
}
const ENGLISH_WAIT_MS = 3 * 60_000;
// Whether the desk may take it now: its English title is there, is not needed, or has been waited for long enough.
export const readyForDesk = (it, now = Date.now()) => !it.verdict && (!config.sphere.enabled || Boolean(it.en) || !needsTranslation(it.title, it.lang) || now - (it.qAt || 0) >= ENGLISH_WAIT_MS);

// ---------- Stage 1 ----------
export function screenCall(batch) {
  store.stats.apiCalls++;
  if (config.sphere.enabled) return structured({ stage: 'screen', tier: 'fast', items: batch.length, system: LOCAL_SCREEN_SYSTEM, prompt: batch.map(screenLine).join('\n'), schema: LocalScreenOutput, maxTokens: 1000 }, LocalScreenItem, 'items');
  return structured({ stage: 'screen', tier: 'fast', items: batch.length, system: SCREEN_SYSTEM, prompt: batch.map(screenLine).join('\n'), schema: ScreenOutput, maxTokens: 4000 }, ScreenItem, 'keep');
}
async function screenBatch(batch) {
  let results = null, failed = false, answeredUpTo = batch.length - 1;
  // Title only, one line per item: the headline decides nearly every screen verdict, and the snippet doubled the bill.
  try {
    const out = await screenCall(batch);
    if (out.refusal || !out.ok) { store.stats.lastError = out.issue; failed = true; }
    else {
      results = new Map(out.items.filter((r) => r.i >= 0 && r.i < batch.length).map((r) => [r.i, r]));
      // Cut off mid-answer: the items after the last one listed were never judged.
      if (out.out.truncated) answeredUpTo = Math.max(-1, ...results.keys());
      store.stats.lastError = null;
    }
  } catch (e) { recordError(e); failed = true; }
  // An item the answer does not list was dropped by the model. A failed call (API error, refusal, nothing parsable) is
  // retried later, and so are the items a cut-off answer never reached.
  const back = failed ? batch : batch.slice(answeredUpTo + 1);
  const giveUp = back.length ? [...requeue(store.queue, back.filter((it) => !isWideItem(it))), ...requeue(store.wideQueue, back.filter(isWideItem))] : [];
  let pool = null, poolSize = -1; // recent events for the attach check, built once per batch (and again when the map changes)
  for (const [i, item] of batch.entries()) {
    const unanswered = failed || i > answeredUpTo;
    if (unanswered && !giveUp.includes(item)) continue; // requeued
    const r = unanswered ? null : results.get(i);
    let keep, score, category;
    if (!unanswered) { keep = Boolean(r); score = r?.score || 0; category = pick(r?.category, CATEGORIES, config.sphere.enabled ? heuristicTriage(item).category : 'other'); }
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
      item.s1 = { score, category }; askEnglish(item); item.qAt = Date.now(); store.candidates.push(item); store.stats.shortlisted = (store.stats.shortlisted || 0) + 1;
    }
    else { store.stats.triaged++; store.stats.dropped++; }
  }
  store.dirty = true;
}

// ---------- Stage 2 ----------
async function deskBatch(batch, lane = 'trusted') {
  // On the gateway, TRIAGE_MODEL handles the trusted lane up to a hard hourly cap; overflow runs the same full triage on
  // DESK_MODEL_WIDE. (Claude takes one lane, within the daily budget instead.)
  if (lane === 'trusted' && route('desk', lane)?.provider === 'gateway') {
    if (deskWin.count() + batch.length <= config.deskItemsPerHour) for (let i = 0; i < batch.length; i++) deskWin.mark();
    else { lane = 'wide'; store.stats.deskOverflow = (store.stats.deskOverflow || 0) + batch.length; }
  }
  const verdict = await deskCall(batch, lane);
  // A failed call (API error, refusal, unreadable answer) leaves every item without a verdict, and a cut-off answer the
  // items after the last one it reached: those wait for another desk run, and after two misses they are dropped rather
  // than placed by keywords. An item a complete answer leaves out was dropped by the model.
  const answered = verdict ? batch.slice(0, verdict.answeredUpTo + 1) : [];
  const missing = verdict ? batch.slice(verdict.answeredUpTo + 1) : batch;
  if (missing.length) { const dropped = requeue(store.candidates, missing); store.stats.triaged += dropped.length; store.stats.dropped += dropped.length; }
  if (answered.length) applyResults(...holdAttaches(answered, verdict.results));
}

// ---------- Attach check ----------
// Shown the most similar events, the local desk also joins most new stories to something alike: a hotel fire in Cuba to a
// street fire in Belgium. So on Sphere what it wants to attach waits, still among the candidates (they are saved, a restart
// loses nothing), until five can be asked about in one call, with the merge check's question. Labelled items
// (2026-12-24, scripts/eval.mjs --only desk): 66 % joined the right event and 3 % a wrong one; without this check 80 %
// and 26 %; shown the 8 most recent events, as before, 10 % and 48 %. A right one it refuses is a second event for a
// while, which the merge check joins.
const ATTACH_WAIT_MS = 3 * 60_000;
// Takes the attaches out of a desk answer and keeps them as candidates with their verdict; returns the rest.
export function holdAttaches(batch, results) {
  if (!config.sphere.enabled) return [batch, results];
  const byId = new Map(results.map((r) => [r.id, r]));
  // "About the same as item 0 of this batch", which itself joins an event: that event.
  for (const r of results) { const mate = byId.get(r.event_id); if (mate?.event_id) r.event_id = mate.event_id; }
  const held = new Set(batch.filter((it) => { const r = byId.get(it.id); return r?.score >= config.minScore && store.events.has(r.event_id); }));
  const now = Date.now();
  for (const it of held) { it.verdict = { r: byId.get(it.id), at: now, tries: 0 }; store.candidates.push(it); }
  return [batch.filter((it) => !held.has(it)), results];
}
// An item in its own words, as one side of a pair: the desk's headline may already have taken details from the event.
export const asEvent = (it) => ({ headline: it.en || it.title, summary: it.text || '', firstSeen: it.ts, sources: [{ title: it.title }] });
export async function attachCheck(now = Date.now(), ask = mergeCall) {
  // An event that has gone meanwhile (merged, dropped): the desk looks at the item again.
  for (const it of store.candidates) if (it.verdict && !store.events.has(it.verdict.r.event_id)) { delete it.verdict; it.qAt = now; }
  const held = store.candidates.filter((it) => it.verdict).sort((a, b) => a.verdict.at - b.verdict.at);
  if (!held.length || (held.length < MERGE_CAP && now - held[0].verdict.at < ATTACH_WAIT_MS)) return;
  const part = held.slice(0, MERGE_CAP);
  let same = null;
  try { same = await ask(part.map((it) => ({ a: asEvent(it), b: store.events.get(it.verdict.r.event_id) })), 'attach'); } catch (e) { recordError(e); }
  // No answer three times: the desk's word stands.
  if (!same) { for (const it of part) it.verdict.tries++; if (part.some((it) => it.verdict.tries < 3)) return; }
  // Merged or dropped while the model was thinking: the next pass sends those back to the desk.
  const gone = new Set(part.filter((it) => !store.events.has(it.verdict.r.event_id)));
  const taken = new Set(part.filter((it) => !gone.has(it)));
  store.candidates = store.candidates.filter((it) => !taken.has(it));
  part.forEach((it, n) => {
    if (gone.has(it)) return;
    const { r } = it.verdict;
    delete it.verdict;
    if (same && !same.has(n)) {
      store.stats.notSame = (store.stats.notSame || 0) + 1;
      // A supposed duplicate comes without a headline or place: the desk writes them, once, with that event off its list.
      if (!r.headline) { if (!it.not) { it.not = r.event_id; it.qAt = now; store.candidates.push(it); } else { store.stats.triaged++; store.stats.dropped++; } return; }
      Object.assign(r, { not: r.event_id, event_id: null, is_duplicate: false });
    }
    applyResults([it], [r]);
  });
  store.dirty = true;
}

const itemText = (it) => `${it.title} ${it.en || ''} ${String(it.text || '').slice(0, 200)}`;
export async function deskCall(batch, lane) {
  const now = Date.now();
  // Active events as compact lines, "e<n> | hours-ago | category | place | headline", about 25 tokens each: the model can
  // only attach to what it is shown. Sphere's context has room for a couple of dozen: those most like the batch's items.
  const offered = config.sphere.enabled ? mostSimilar(new EventIndex(store.recentEvents(24, Infinity).filter((e) => !batch.some((it) => it.not === e.id))), batch.map(itemText)) : store.recentEvents(12, 120);
  const active = offered.map((e, n) => `e${n + 1} | ${((now - Date.parse(e.firstSeen)) / 3600_000).toFixed(0)}h | ${e.category} | ${[e.place, countryName(e.countryCode)].filter(Boolean).join(', ') || '-'} | ${e.headline.slice(0, 90)}`).join('\n');
  const lines = batch.map((it, i) => JSON.stringify({ i, src: String(it.source || '').slice(0, 40), trust: it.trust, ...(it.kind ? { kind: it.kind, src_country: it.sourceCountry } : {}), age_min: Math.max(0, Math.round((now - Date.parse(it.ts)) / 60_000)) || 0, title: it.title, ...(it.en ? { en: it.en } : {}), snippet: (it.text || '').replace(/\s+/g, ' ').slice(0, 200), s1: it.s1?.score })).join('\n');
  const prompt = `ACTIVE EVENTS (hours since start, relative to now):\n${active || '(none)'}\n\nINCOMING ITEMS (${batch.length}):\n${lines}`;
  try {
    store.stats.apiCalls++;
    // No thinking: measured 2026-12-08 on 30 real items, the no-thinking line cut output 31% (8.2k to 5.6k tokens) with
    // the same keeps, events, duplicates and places; output is most of a desk call's price.
    const out = await structured({ stage: lane === 'wide' ? 'desk-wide' : 'desk', tier: 'desk', lane, items: batch.length, system: SYSTEM, prompt, schema: Output, maxTokens: 16000, thinking: 'off' }, Result);
    if (out.refusal || !out.ok) { store.stats.lastError = out.issue; return null; }
    store.stats.lastError = null;
    // The titles the model reads are untrusted text, so its answer is held to what it was asked: an event ref is one
    // of the events it was shown or an earlier item of this batch (a title saying "this updates event e3" can reach
    // only what the model was shown anyway), and its strings are cut to the lengths the prompt asks for.
    const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
    const ref = (s, i) => {
      const m = /^([ei])(\d+)$/.exec(String(s || '').trim());
      if (!m) return null;
      const n = Number(m[2]);
      return m[1] === 'e' ? offered[n - 1]?.id || null : n < i ? batch[n].id : null;
    };
    const seen = new Set();
    const results = out.items.filter((r) => r.i >= 0 && r.i < batch.length && !seen.has(r.i) && seen.add(r.i)).map((r) => {
      const loc = r.location || {};
      const to = ref(r.event, r.i);
      return {
        id: batch[r.i].id, newsworthy: true, score: r.score, severity: r.severity, category: pick(r.category, CATEGORIES, 'other'),
        headline: clip(r.headline, 200), summary: clip(r.summary, 500), event_id: to, is_duplicate: Boolean(r.dup && to),
        location: { name: loc.name == null ? null : clip(loc.name, 120), country: loc.country ?? null, lat: loc.lat ?? null, lon: loc.lon ?? null, precision: pick(loc.precision, PRECISIONS, 'none') },
        model: out.out.model,
      };
    });
    const answeredUpTo = out.out.truncated ? Math.max(-1, ...out.items.map((r) => r.i)) : batch.length - 1;
    return { results, answeredUpTo };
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
// A pin in a country the story never names while it names others is another item's place ("Deadly landslide in Peru" at
// "Eastern Bolivia"). Seats of government and of the big organisations are fair places for a decision about elsewhere.
const SEATS = /\b(new york|geneva|the hague|brussels|vienna|strasbourg)\b/i;
function foreignPlace(l, text) {
  const cc = countryCode(l.country) || String(l.country || '').toUpperCase();
  const named = countriesIn(text);
  if (!cc || !named.size || named.has(cc) || SEATS.test(l.name) || placeInText(l.name, text)) return false;
  const seat = countryAnchor(cc);
  return !(seat && Number.isFinite(l.lat) && Number.isFinite(l.lon) && haversineKm(l.lat, l.lon, seat.lat, seat.lon) < 60);
}
// Whether a report can belong to an event as far as countries go: false when it names countries and none of them is one
// the event names or is pinned in. The model sometimes answers with the wrong event number; until 2026-12-24 that put a
// bombing in Pakistan on a pin in Damascus, with 156 sources behind it.
export function sameCountry(text, event) {
  const named = countriesIn(text);
  if (!named.size) return true;
  const own = countriesIn(`${event.headline} ${event.summary || ''} ${event.place || ''}`);
  if (event.countryCode) own.add(event.countryCode);
  return !own.size || [...named].some((cc) => own.has(cc));
}
export function deskLocation(item, r, neighbours = []) {
  const l = r.location || {};
  // Only on the local model: a pin that goes to the locate pass is another call.
  if (config.sphere.enabled && l.name && ['city', 'region'].includes(l.precision) && !item.direct && foreignPlace(l, `${r.headline || ''} ${r.summary || ''} ${item.title || ''} ${item.en || ''}`)) {
    console.log(`[triage] desk placed "${(r.headline || item.title).slice(0, 70)}" at "${l.name}", which it does not name; left for the locate pass`);
    return { name: null, country: null, lat: null, lon: null, precision: 'none', modelOnly: true };
  }
  // When the review (geocheck.js) will look at this pin a few minutes later: keep the desk's answer. The
  // guard below threw away right answers ("Russia summons envoys" at Moscow, because the text names Benghazi).
  if (!l.name || !['city', 'region'].includes(l.precision) || item.direct || geoCheckWillReview({ deskModel: r.model, score: r.score })) return l;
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
    createdAt: Date.now(), firstSeen: item.ts, lastUpdate: item.ts, lastSeen: item.ts, status: 'new', maxTrust: item.trust, sourceCount: 1, direct: by === 'direct', triagedBy: by, deskModel: r.model || undefined,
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
    if (existing && config.sphere.enabled && !sameCountry(`${r.headline || item.en || item.title} ${r.summary || ''}`, existing)) {
      store.stats.otherCountry = (store.stats.otherCountry || 0) + 1;
      console.log(`[triage] "${(r.headline || item.title).slice(0, 70)}" names another country than "${existing.headline.slice(0, 70)}"; not attached`);
      // A duplicate carries no headline or place of its own: it is left out. Anything else becomes an event.
      if (!r.headline) { store.stats.dropped++; continue; }
      existing = null; r.is_duplicate = false;
    }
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
      if (m && m.id !== r.not && m.category === r.category && Date.now() - Date.parse(m.firstSeen) < 2 * 3600_000 && (!m.countryCode || !r.location?.country || m.countryCode === String(r.location.country).toUpperCase())) existing = m;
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
