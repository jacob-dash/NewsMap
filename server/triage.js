// Two-stage Claude triage.
//   Stage 1 "screen" (cheap model, thinking off, tiny schema): every headline → keep / drop + rough score. ~80 tokens per item.
//   Stage 2 "desk"   (main model, full schema): only the shortlist → final verdict, severity, headline, geocoding, clustering.
// Direct items (USGS/GDACS) and near-duplicate headlines never reach a model at all.
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { config } from './config.js';
import { store } from './store.js';
import { heuristicTriage } from './heuristic.js';
import { sanitize, refine } from './geocode.js';
import { countryName, findPlaceInText } from './gazetteer.js';
import { sha1 } from './util.js';
import { record as recordLedger } from './usage.js';

export const CATEGORIES = ['conflict', 'terror', 'disaster', 'accident', 'unrest', 'politics', 'security', 'crime', 'health', 'economy', 'other'];

// ---------- Stage 1: screen ----------
const ScreenOutput = z.object({ items: z.array(z.object({
  id: z.string(),
  keep: z.boolean(),
  score: z.number().int().min(0).max(100),
  // Plain string, mapped onto CATEGORIES afterwards: a stray label must never invalidate a whole batch.
  category: z.string().describe(`One of: ${CATEGORIES.join(', ')}`),
})) });

const SCREEN_SYSTEM = `You screen headlines for a live world-news map (like Liveuamap, global). Decide for each item whether it is an actual event worth a pin on that map right now.

keep=true ONLY for real, current events: armed conflict (strikes, attacks, offensives, ceasefires, shootdowns), terrorism and mass-casualty violence, assassinations, significant disasters (M5.5+ quakes, storms at landfall, major floods/fires/eruptions), major accidents (air/rail crashes, big explosions, collapses), large protests/riots/coups/crackdowns, high politics with real-world effect (leaders resigning or dying, election results, sanctions, declarations of war or emergency, missile/nuclear tests, diplomatic ruptures), public-health emergencies, major infrastructure failures or cyberattacks, and economic shocks (crashes, defaults, currency collapses).
keep=false for everything else: opinion, analysis, explainers, interviews, profiles, features, culture, sport, entertainment, lifestyle, business-as-usual, routine politics and statements, minor or local crime, promotional content, anniversaries, polls, roundups, speculation, and anything that is not a concrete event.
Be strict: when in doubt, drop. Tabloid or state-media items (trust 1) need a higher bar.
Items may carry kind=government|military|state-media (official channels: presidencies, ministries, armed forces, state agencies). Keep official items when they announce or claim a concrete action or event (strikes, mobilisation, sanctions, arrests, test launches, border closures, ultimatums, declarations), including claims that may be propaganda: the map wants to see what each state is saying happened. Drop routine protocol: meetings, congratulations, ceremonies, speeches without a concrete action. Drop live tracking and alert chatter: "missiles/drones heading toward X", air-raid sirens, "threat of ballistic missiles", "all clear". A strike that actually hit something is an event; the tracking of it is not.
score: 90-100 world-changing or mass casualty; 75-89 major; 60-74 clearly map-worthy; 40-59 marginal; <40 not for the map.
Return one result per item, same ids, same order.`;

// ---------- Stage 2: desk ----------
const Location = z.object({
  name: z.string().nullable().describe('Most specific place name for where the event is happening (city/town/region), or null'),
  country: z.string().nullable().describe('ISO 3166-1 alpha-2 country code, or null if global/unknown'),
  lat: z.number().nullable(),
  lon: z.number().nullable(),
  precision: z.enum(['city', 'region', 'country', 'global', 'none']),
});
const Result = z.object({
  id: z.string(),
  newsworthy: z.boolean(),
  score: z.number().int().min(0).max(100),
  category: z.enum(CATEGORIES),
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
DROP (newsworthy=false): opinion, analysis, explainers, interviews, profiles, culture, sport, entertainment, lifestyle, business-as-usual, minor crime, local-interest stories with no wider significance, promotional content, anniversaries, polls, roundups, speculation, and anything that is not an actual event. The screen is permissive; reject freely.
Tabloid or state-media sources (trust 1) need a higher bar: a sensational claim from one trust-1 source alone should score lower than the same claim from a wire service. Do not drop legitimate reports just because the source is partisan; reflect uncertainty in the score instead.

## Official and state sources
Items may carry kind=government|military|state-media plus the source's country. These are official channels (presidencies, foreign and defence ministries, armed forces, state news agencies such as Xinhua, TASS, IRNA, KCNA). Treat an official announcement or claim of a concrete action as an event in its own right, even when unverified or likely propaganda, and make the attribution explicit in the headline ("Russian MoD claims capture of X", "China's MFA warns Philippines over Y", "KCNA says Kim oversaw missile test"). Score such items by the significance of the claim if true, minus uncertainty; mark severity on the claim. Never present a state claim as confirmed fact. Routine protocol (meetings, congratulations, ceremonies, speeches without a concrete action) is not newsworthy. Neither is live tracking or alert chatter from military channels ("missiles heading toward X", "drones over Y region", sirens, all-clear): reject those unless an actual impact, casualties or damage is reported, in which case the impact is the event.

## Severity (1-5)
5 = mass casualties (dozens+ dead), war escalation between states, M7+ quake, catastrophic disaster. 4 = multiple deaths, major attack/strike, nationwide unrest, leader toppled. 3 = notable incident with clear impact. 2 = minor but map-worthy. 1 = background.

## Location
Place the pin where the EVENT is happening, not where the publisher is, not where a politician is talking about it (unless the statement itself is the event, then use the location of the speaker). Give the most specific place you can justify and set precision honestly: city (you know the city/town), region (province/state/front sector), country (only the country is known), global (no single place, e.g. a UN vote or markets), none (unknown). Provide lat/lon from your own knowledge for city/region/country precision; be as accurate as you can. For global/none, lat/lon null.

## Clustering
You are given the list of currently active events. If an item is about the same incident as an active event (another outlet reporting it, a casualty update, a new development in the same unfolding situation), set event_id to that event's id. Set is_duplicate=true only if it adds nothing new. A new, distinct incident in the same war or place is a NEW event (event_id null): e.g. a strike on Kharkiv today is separate from yesterday's strike on Odesa. Ongoing situations get one event per distinct incident, not one per war.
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

// ---------- Client / status ----------
let client = null, clientKey = '';
function getClient() {
  const key = config.apiKey;
  if (!key) return null;
  if (!client || clientKey !== key) { client = new Anthropic({ apiKey: key, maxRetries: 2, timeout: 120_000 }); clientKey = key; }
  return client;
}

let busy = false, backoffUntil = 0, backoffLabel = '', authFailed = false, lastKey = '';

export function triageStatus() {
  const key = config.apiKey;
  if (!key) return { mode: 'heuristic', reason: 'no API key configured' };
  if (authFailed && lastKey === key) return { mode: 'heuristic', reason: 'API key rejected (authentication error)' };
  if (Date.now() < backoffUntil) return { mode: 'backoff', label: backoffLabel, reason: `${store.stats.lastError || 'API error'}; retrying ${new Date(backoffUntil).toISOString().slice(11, 16)}Z` };
  return { mode: 'claude', model: config.model };
}
export function resetAuth() { authFailed = false; backoffUntil = 0; }

export function startTriage() {
  const loop = async () => {
    try { await runBatch(); } catch (e) { console.error('[triage] loop error', e); }
    setTimeout(loop, config.triageIntervalMs);
  };
  loop();
  setTimeout(() => mergeCheck(), 20_000).unref();
  setInterval(() => mergeCheck(), 60_000).unref();
  setTimeout(() => locatePass(), 30_000).unref();
  setInterval(() => locatePass(), 2 * 60_000).unref();
}

// Sliding one-hour windows (cost caps).
const mkWindow = () => { const t = []; return { count() { const c = Date.now() - 3600_000; while (t.length && t[0] < c) t.shift(); return t.length; }, mark() { t.push(Date.now()); } }; };
const wideWin = mkWindow();   // wide-net items admitted to stage 1
const deskWin = mkWindow();   // items sent to the main (expensive) model

// ---------- Queue intake ----------
// Pull a batch off a queue for stage 1. Direct items (USGS/GDACS) and cheap local duplicate matches never touch a model.
// Wide-net items also pass the keyword pre-filter and the hourly admission cap (overflow is triaged by keywords only).
function takeBatch(queue, size, wide = false) {
  const batch = [];
  let n = 0;
  while (queue.length && n < size * 8) {
    const item = queue.shift(); n++;
    if (item.direct) { applyDirect(item); continue; }
    const match = store.findFuzzyMatch(item.title);
    if (match) { store.addSourceToEvent(match, item); store.stats.triaged++; continue; }
    if (wide) {
      const h = heuristicTriage(item);
      if (h.score < config.prefilterMinScore) { store.stats.triaged++; store.stats.prefiltered = (store.stats.prefiltered || 0) + 1; continue; }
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

async function runBatch() {
  if (busy) return;
  busy = true;
  try {
    if (triageStatus().mode !== 'claude') {
      // Heuristics are free: drain everything.
      let b;
      while ((b = takeBatch(store.queue, 200)).length) applyResults(b, b.map((it) => ({ id: it.id, ...heuristicTriage(it) })));
      while ((b = takeBatch(store.wideQueue, 200, true)).length) applyResults(b, b.map((it) => ({ id: it.id, ...heuristicTriage(it) })));
      while ((b = store.candidates.splice(0, 200)).length) applyResults(b, b.map((it) => ({ id: it.id, ...heuristicTriage(it) })));
      // (candidates is reassigned elsewhere; keep the reference fresh)
      store.stats.mode = 'heuristic';
      return;
    }
    store.stats.mode = 'claude';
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
        let b = takeBatch(store.queue, config.stage1BatchSize);
        if (b.length < config.stage1BatchSize) b = b.concat(takeBatch(store.wideQueue, config.stage1BatchSize - b.length, true));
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
const MergeOutput = z.object({ pairs: z.array(z.object({ pair: z.number().int(), same: z.boolean() })) });
const MERGE_SYSTEM = `You maintain the event list of a live world-news map. Each pair below is two event records that might describe the same incident. Answer same=true only when both records are about one and the same incident: another outlet's report of it, a casualty or detail update, or a later development of that specific incident. Answer same=false for distinct incidents even when they share a place, war, election or day: a different city struck, a different race or seat won, a different crash. Also same=false when one record is broader than the other: a roundup, overview, tally or briefing covering several incidents ("midterms reshape Congress", "23 nationals killed in the conflict", "MoD claims strikes on several targets") versus one of the incidents it covers; a reaction, statement, investigation or retaliation versus the incident it responds to. The test: would one pin with one headline represent both records faithfully? Use the times, places, numbers and names; when in doubt, same=false.`;
const judged = new Map(); // "newerId|olderId" -> when it was judged (pairs are asked once)
async function mergeCheck() {
  const c = getClient();
  if (!c || authFailed || Date.now() < backoffUntil) return;
  const pairs = store.duplicateCandidates(0.3, 0.6, 24).filter((p) => !judged.has(`${p.a.id}|${p.b.id}`)).slice(0, 40);
  if (!pairs.length) return;
  const brief = (e) => ({ headline: e.headline, summary: (e.summary || '').slice(0, 200), category: e.category, place: [e.place, countryName(e.countryCode)].filter(Boolean).join(', ') || null, first_seen: e.firstSeen, last_update: e.lastUpdate, sources: e.sourceCount, source_titles: e.sources.slice(-2).map((s) => s.title) });
  const input = pairs.map((p, i) => ({ pair: i, a: brief(p.a), b: brief(p.b) }));
  try {
    store.stats.apiCalls++;
    const res = await c.messages.parse({
      model: config.stage1Model,
      max_tokens: 2000,
      ...thinkingFor(config.stage1Model, 'screen'),
      system: [{ type: 'text', text: MERGE_SYSTEM, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: `Current time: ${new Date().toISOString()}\n\n${JSON.stringify(input)}` }],
      output_config: { effort: 'low', format: zodOutputFormat(MergeOutput) },
    });
    recordUsage(config.stage1Model, res, pairs.length, 'merge');
    if (!res.parsed_output) return;
    const now = Date.now();
    let merged = 0;
    for (const r of res.parsed_output.pairs) {
      const p = pairs[r.pair];
      if (!p) continue;
      judged.set(`${p.a.id}|${p.b.id}`, now);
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
const LocateOutput = z.object({ items: z.array(z.object({
  id: z.string(),
  place: z.string().nullable().describe('City, town, region or country name, else null'),
  country: z.string().nullable().describe('ISO 3166-1 alpha-2 code, else null'),
  lat: z.number().nullable(), lon: z.number().nullable(),
  precision: z.enum(['city', 'region', 'country', 'global', 'none']),
})) });
const LOCATE_SYSTEM = `You place news events on a world map. For each event (headline, summary, outlet and the outlet's country) give the most specific place the text and your knowledge justify: the city or town where it happened, else the region, else the country, with lat/lon from your own knowledge. Place the EVENT, not the outlet and not a politician commenting on it. precision "global" for things with no single place (markets, a worldwide company, a UN vote); "none" only when the text gives no clue at all. Do not assume the outlet's country unless the text supports it.`;
async function locatePass() {
  const c = getClient();
  if (!c || authFailed || Date.now() < backoffUntil) return;
  const now = Date.now();
  const todo = store.recentEvents(24, 600).filter((e) => e.lat == null && e.precision !== 'global' && !(e.locateTried && now - e.locateTried < 6 * 3600_000));
  if (!todo.length) return;
  const apply = (e, loc) => {
    const mapped = Number.isFinite(loc.lat) && Number.isFinite(loc.lon) && !['global', 'none'].includes(loc.precision);
    Object.assign(e, { lat: mapped ? loc.lat : null, lon: mapped ? loc.lon : null, place: loc.name || '', country: loc.country || '', countryCode: loc.countryCode || '', precision: loc.precision });
    store.upsertEvent(e);
    if (mapped) refine(e).then((hit) => { if (hit) { e.lat = hit.lat; e.lon = hit.lon; e.refined = true; store.upsertEvent(e); } }).catch(() => {});
  };
  let local = 0, model = 0;
  const rest = [];
  for (const e of todo) {
    e.locateTried = now;
    const hit = findPlaceInText(`${e.headline} ${e.summary || ''}`);
    if (hit) { apply(e, sanitize({ name: hit.name, country: hit.country, lat: hit.lat, lon: hit.lon, precision: hit.precision })); local++; }
    else rest.push(e);
  }
  const batch = rest.slice(0, 40);
  if (batch.length) {
    const input = batch.map((e) => { const s = e.sources[0] || {}; return { id: e.id, headline: e.headline, summary: (e.summary || '').slice(0, 240), category: e.category, outlet: s.name, outlet_country: s.country || '' }; });
    try {
      store.stats.apiCalls++;
      const res = await c.messages.parse({
        model: config.stage1Model,
        max_tokens: 4000,
        ...thinkingFor(config.stage1Model, 'screen'),
        system: [{ type: 'text', text: LOCATE_SYSTEM, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: JSON.stringify(input) }],
        output_config: { effort: 'low', format: zodOutputFormat(LocateOutput) },
      });
      recordUsage(config.stage1Model, res, batch.length, 'locate');
      for (const r of res.parsed_output?.items || []) {
        const e = store.events.get(r.id);
        if (!e || e.lat != null) continue;
        const loc = sanitize({ name: r.place, country: r.country, lat: r.lat, lon: r.lon, precision: r.precision });
        if (loc.precision === 'none') continue;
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
  if (e instanceof Anthropic.AuthenticationError) { authFailed = true; store.stats.lastError = 'authentication error: check API key'; console.error('[triage] auth error'); }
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
  let results = null;
  if (c) {
    lastKey = config.apiKey;
    // Title only: the headline decides nearly every screen verdict, and the snippet doubled the token bill.
    const items = batch.map((it) => ({ id: it.id, src: it.source, trust: it.trust, ...(it.kind ? { kind: it.kind, src_country: it.sourceCountry } : {}), title: it.title }));
    try {
      store.stats.apiCalls++;
      const res = await c.messages.parse({
        model: config.stage1Model,
        max_tokens: 6000,
        ...thinkingFor(config.stage1Model, 'screen'),
        system: [{ type: 'text', text: SCREEN_SYSTEM, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: JSON.stringify(items) }],
        output_config: { effort: 'low', format: zodOutputFormat(ScreenOutput) },
      });
      recordUsage(config.stage1Model, res, batch.length, 'screen');
      if (res.stop_reason === 'refusal') store.stats.lastError = `refusal: ${res.stop_details?.category || ''}`;
      else if (!res.parsed_output) store.stats.lastError = `unparsable screen output (stop_reason=${res.stop_reason})`;
      else { results = new Map(res.parsed_output.items.map((r) => [r.id, r])); store.stats.lastError = null; }
    } catch (e) { recordError(e); }
  }
  for (const item of batch) {
    const r = results?.get(item.id);
    let keep, score, category;
    if (r) { keep = r.keep; score = r.score; category = CATEGORIES.includes(r.category) ? r.category : 'other'; }
    else { const h = heuristicTriage(item); keep = h.newsworthy; score = h.score; category = h.category; }
    store.stats.screened = (store.stats.screened || 0) + 1;
    if (keep && score >= config.stage1MinScore) {
      // Corroboration shortcut: a headline that closely matches an active event of the same category is another
      // outlet covering the same incident. Attach it as a source; no desk call needed.
      if (config.attachThreshold > 0) {
        const m = store.findFuzzyMatch(item.title, 12, config.attachThreshold);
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
  let results = await claudeTriage(batch, model);
  if (!results) results = batch.map((it) => ({ id: it.id, ...heuristicTriage(it) }));
  applyResults(batch, results);
}

async function claudeTriage(batch, model) {
  const c = getClient();
  if (!c) return null;
  lastKey = config.apiKey;
  // Active events go in a second, cached system block as compact lines: "id | hours-ago | category | place | headline".
  // It only changes when an event is added or updated, so consecutive calls usually hit the cache.
  const now = Date.now();
  // 12 hours / 120 events: the model can only attach to what it is shown. About 25 tokens a line, cached between calls.
  const active = store.recentEvents(12, 120).map((e) => `${e.id} | ${((now - Date.parse(e.lastUpdate)) / 3600_000).toFixed(1)}h | ${e.category} | ${[e.place, countryName(e.countryCode)].filter(Boolean).join(', ') || '-'} | ${e.headline.slice(0, 90)}`).join('\n');
  const items = batch.map((it) => ({ id: it.id, source: it.source, trust: it.trust, ...(it.kind ? { kind: it.kind, source_country: it.sourceCountry } : {}), published: it.ts, lang: it.lang || 'auto', title: it.title, snippet: (it.text || '').slice(0, 200), screen_score: it.s1?.score }));
  const user = `Current time: ${new Date(now).toISOString()}\n\nINCOMING ITEMS (${items.length}):\n${JSON.stringify(items)}`;
  try {
    store.stats.apiCalls++;
    const res = await c.messages.parse({
      model,
      max_tokens: 16000,
      ...thinkingFor(model),
      system: [
        { type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: `ACTIVE EVENTS (for clustering; hours-ago is relative to the current time given in the message):\n${active || '(none)'}`, cache_control: { type: 'ephemeral' } },
      ],
      messages: [{ role: 'user', content: user }],
      output_config: { effort: 'low', format: zodOutputFormat(Output) },
    });
    recordUsage(model, res, batch.length, model === config.model ? 'desk' : 'desk-wide');
    if (res.stop_reason === 'refusal') { store.stats.lastError = `refusal: ${res.stop_details?.category || ''}`; return null; }
    if (!res.parsed_output) { store.stats.lastError = `unparsable output (stop_reason=${res.stop_reason})`; return null; }
    const byId = new Map(res.parsed_output.items.map((r) => [r.id, r]));
    store.stats.lastError = null;
    return batch.map((it) => byId.get(it.id) || { id: it.id, ...heuristicTriage(it) });
  } catch (e) { recordError(e); return null; }
}

// ---------- Applying results ----------
function newEventId(item) { return 'ev_' + sha1(`${item.id}|${Date.now()}`).slice(0, 12); }

function applyDirect(item) {
  const d = item.direct;
  const existing = [...store.events.values()].find((e) => e.sources.some((s) => s.url === item.url));
  if (existing) { store.addSourceToEvent(existing, item); return; }
  store.stats.triaged++;
  const ev = makeEvent(item, { newsworthy: true, score: d.score, category: d.category, severity: d.severity, headline: item.title, summary: d.summary, location: { name: d.place, country: d.country, lat: d.lat, lon: d.lon, precision: d.precision }, event_id: null, is_duplicate: false }, 'direct');
  store.upsertEvent(ev);
}

function makeEvent(item, r, by = store.stats.mode) {
  const loc = sanitize({ name: r.location?.name, country: r.location?.country, lat: r.location?.lat, lon: r.location?.lon, precision: r.location?.precision || 'none' });
  const mapped = Number.isFinite(loc.lat) && Number.isFinite(loc.lon) && !['global', 'none'].includes(loc.precision);
  return {
    id: newEventId(item), headline: r.headline || item.title, summary: r.summary || '', category: r.category, severity: r.severity, score: r.score,
    lat: mapped ? loc.lat : null, lon: mapped ? loc.lon : null, place: loc.name || '', country: loc.country || '', countryCode: loc.countryCode || '', precision: loc.precision,
    firstSeen: item.ts, lastUpdate: item.ts, lastSeen: item.ts, status: 'new', maxTrust: item.trust, sourceCount: 1, direct: by === 'direct', triagedBy: by,
    sources: [{ sourceId: item.sourceId, name: item.source, title: item.title, url: item.url, ts: item.ts, trust: item.trust, kind: item.kind, country: item.sourceCountry, lang: item.lang || '' }],
    updates: [],
  };
}

function applyResults(batch, results) {
  const byId = new Map(results.map((r) => [r.id, r]));
  const minScore = config.minScore;
  const createdFor = new Map(); // incoming item id -> event created for it in this batch (in-batch clustering)
  for (const item of batch) {
    const r = byId.get(item.id);
    store.stats.triaged++;
    if (!r || !r.newsworthy || r.score < minScore) { store.stats.dropped++; continue; }
    let existing = r.event_id ? (store.events.get(r.event_id) || createdFor.get(r.event_id)) : null;
    // Guard against parallel batches (or an event outside the model's active list) creating the same incident twice:
    // fuzzy-match the rewritten headline against events of the same category started in the last two hours in the
    // same country. Older look-alikes (yesterday's strike on the same city) are left to the model and the merge check.
    if (!existing) {
      const m = store.findFuzzyMatch(r.headline, 2, 0.55);
      if (m && m.category === r.category && Date.now() - Date.parse(m.firstSeen) < 2 * 3600_000 && (!m.countryCode || !r.location?.country || m.countryCode === String(r.location.country).toUpperCase())) existing = m;
    }
    if (existing) {
      store.addSourceToEvent(existing, item, r.is_duplicate ? {} : { headline: r.headline, summary: r.summary });
      if (r.severity > existing.severity) { existing.severity = r.severity; existing.score = Math.max(existing.score, r.score); store.upsertEvent(existing); }
      createdFor.set(item.id, existing);
      continue;
    }
    const ev = makeEvent(item, r);
    createdFor.set(item.id, ev);
    store.upsertEvent(ev);
    if (ev.lat != null) refine(ev).then((hit) => { if (hit) { ev.lat = hit.lat; ev.lon = hit.lon; ev.refined = true; store.upsertEvent(ev); } }).catch(() => {});
  }
}
