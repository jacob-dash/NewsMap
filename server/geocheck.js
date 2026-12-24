// Review: a strong model (CLAUDE_SMART_MODEL, Sonnet) checks map pins, and the wording of the top stories. The gateway
// desk models name the right place in the summary and then pin the story to the wrong one ("Tver region" in the text,
// "Russia" at the country's middle; Kotovsk in Tambov put in Siberia; another batch item's town), so every pin a
// gateway model placed is reviewed. Claude's own desk is far better at it: of its pins only the top stories
// (GEO_CHECK_MIN_SCORE, default 75) are reviewed, together with their headline and summary.
//
// Events wait until the cheap locate and geocoder passes have had their turn, then go in batches. The model answers only
// for what is wrong, so a correct batch costs a few output tokens. The review runs only while today's Claude spend is
// under CLAUDE_SMART_DAILY_USD (llm.js); it has no gateway fallback. GEO_CHECK=false turns it off;
// GEO_CHECK_MAX_PER_DAY caps the events sent per day (default 600).
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { store } from './store.js';
import { config, DATA_DIR } from './config.js';
import { countryCode as codeOf, countryAnchor } from './gazetteer.js';
import { haversineKm } from './util.js';
import { placeInText } from './geocode.js';
import { askModel, route, onClaude, NoModelError } from './llm.js';
import { relatedHeadline } from './triage.js'; // circular, used only at run time

// Off on the local model unless GEO_CHECK=true: it is the same model that placed the pin. In four days it moved 14 of
// 4,815 pins (several of them to a worse place) and reworded none, for 350 calls a day; on 131 labelled pins of which 18
// were wrong it changed nothing (2026-12-24, scripts/eval.mjs). The geocoder and the desk's own guard do more (triage.js).
const ENABLED = config.sphere.enabled ? /^(1|true|on|yes)$/i.test(process.env.GEO_CHECK || '') : !/^(0|false|off|no)$/i.test(process.env.GEO_CHECK || '');
const MAX_PER_DAY = Number(process.env.GEO_CHECK_MAX_PER_DAY) || 600;
const MIN_SCORE = Number(process.env.GEO_CHECK_MIN_SCORE) || 75;
const BATCH = config.sphere.enabled ? 3 : 40, BATCHES_PER_TICK = config.sphere.enabled ? 1 : 3, TICK_MS = 90_000;
const MIN_BATCH = config.sphere.enabled ? 3 : 12, MAX_WAIT_MS = 30 * 60_000;
const SETTLE_MS = 60_000;       // let the gazetteer and geocoder go first
const WINDOW_H = 48;            // events older than this are left alone (a day over budget is not made up later)

const Fix = z.object({
  id: z.string(),
  place: z.string().optional().describe('Most specific place name, e.g. "Kotovsk, Tambov Oblast", "Tver Oblast", "Gaza City"'),
  country: z.string().optional().describe('ISO 3166-1 alpha-2 code of the country the place is in'),
  lat: z.number().nullable().optional(), lon: z.number().nullable().optional(),
  precision: z.enum(['city', 'region', 'country', 'global']).optional(),
  headline: z.string().optional().describe('Corrected headline, only when the current one is wrong'),
  summary: z.string().optional().describe('Corrected summary, only when the current one is wrong'),
});
const Output = z.object({ fixes: z.array(Fix) });

const SYSTEM = `You check the map pins of a live news map. Each event has a headline, a summary and its current pin (place name, country code, precision, lat/lon). Pins were set by a weak model that often names the right place in the text but pins the story somewhere else: at the country's geographic middle, at a wrong town with a similar name, at another story's location, or at the wrong country.

"titles" are the original outlet headlines (any language). They often name the town the summary leaves out, but now and then one belongs to a different story merged in by mistake: trust the headline and summary first and use a title's place only when it fits them.

For each event decide where it HAPPENED (not where the outlet is, not where a politician commented), at the most specific level the text supports:
- a city, town, village, base, airport, port or plant named or clearly implied -> precision "city", coordinates of that place (for a base or plant, the nearest town is fine);
- only a region/province/oblast/state -> precision "region", coordinates of the region's middle or its capital;
- only a country, or the event spans a whole country -> precision "country", coordinates null (the map uses its own country centre);
- nothing with a single place (markets, worldwide, a UN vote in general) -> precision "global", coordinates null.
A government's own act (a decision, summons, protest note, sanctions, a statement that is itself the news) sits at its capital (Moscow, Washington, Beijing); a country pin is not right for it. But a claim or report ABOUT something that happened elsewhere (strikes, attacks, arson, a battle) sits where that thing happened, never at the claimant's capital: "Russian MoD claims strikes on Ukrainian energy sites" is in Ukraine. A sea or strait event sits on that water. A country-level pin is drawn at the capital, so use "country" only when the event truly has no narrower place (a nationwide shortage, a national total of drones downed across many regions); it then shows at the capital anyway.

Return a fix ONLY for events whose pin is wrong: off by more than ~30 km, in the wrong country, at a different place than the text names, less specific than the text allows (country pin while the text names a region or city; region pin while it names a city), or more specific than justified. Leave correct pins out. Coordinates from your own knowledge, decimal degrees.

Events marked "words": true also get their headline and summary checked against the titles. Give a corrected headline (English, factual, present tense, place and scale, max 110 characters) or summary (1-2 sentences, max 220 characters) only when the current one is wrong about what happened, where, or how many; is not in English; or states a claim as fact that the titles attribute to one side. Leave wording that is merely plain alone.

A fix carries the event's id plus only what changes: place, country, precision and lat/lon together for a pin, and/or headline, summary. If no event needs a fix, return an empty list.`;

let running = false, day = '', sentToday = 0, stats = { checked: 0, fixed: 0, lastRun: null, error: null };
export const geoCheckOn = () => ENABLED;
// Whether the review will look at an event: every pin a gateway model placed, and Claude's own pins only for the top
// stories (score >= GEO_CHECK_MIN_SCORE), whose headline it also reads.
const wordsToo = (e) => onClaude(e.deskModel) && (e.score || 0) >= MIN_SCORE;
export const geoCheckWillReview = (e) => ENABLED && (!onClaude(e.deskModel) || (e.score || 0) >= MIN_SCORE);

export function geoCheckStatus() { return { enabled: ENABLED, model: route('smart')?.model || config.claude.smartModel, route: route('smart')?.model || null, minScore: MIN_SCORE, ...stats, sentToday }; }

export function startGeoCheck() {
  if (!ENABLED) { console.log(`[geocheck] off (${config.sphere.enabled && !process.env.GEO_CHECK ? 'local model' : 'GEO_CHECK=false'})`); return; }
  console.log(`[geocheck] on: ${route('smart')?.model || config.claude.smartModel} reviews pins (up to ${MAX_PER_DAY}/day)`);
  // data/geo-recheck.json: [event ids] to review again (after a prompt change), read once and renamed.
  const file = path.join(DATA_DIR, 'geo-recheck.json');
  try {
    const ids = JSON.parse(fs.readFileSync(file, 'utf8'));
    let n = 0;
    for (const id of ids) { const e = store.events.get(id); if (e?.geoChecked) { delete e.geoChecked; store.touch(e); n++; } }
    fs.renameSync(file, path.join(DATA_DIR, 'geo-recheck.done.json'));
    console.log(`[geocheck] ${n} event(s) queued for another review`);
  } catch { /* none */ }
  setTimeout(tick, 60_000).unref();
  setInterval(tick, TICK_MS).unref();
}

const due = (e, now) => !e.geoChecked && !e.direct && e.precision !== 'global' && geoCheckWillReview(e)
  && now - Date.parse(e.firstSeen) < WINDOW_H * 3600_000 && now - (e.createdAt || 0) > SETTLE_MS;

async function tick() {
  if (running) return;
  running = true;
  try {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    if (today !== day) { day = today; sentToday = 0; }
    if (!route('smart')) return;
    const todo = [...store.events.values()].filter((e) => due(e, now)).sort((a, b) => Date.parse(b.firstSeen) - Date.parse(a.firstSeen));
    // Batches, not a call per new pin: wait for MIN_BATCH events or until the oldest has waited MAX_WAIT_MS.
    const oldest = Math.min(...todo.map((e) => e.createdAt || 0));
    if (todo.length < MIN_BATCH && !(todo.length && now - oldest - SETTLE_MS >= MAX_WAIT_MS)) return;
    for (let i = 0; i < BATCHES_PER_TICK && todo.length && sentToday < MAX_PER_DAY && route('smart'); i++) {
      const batch = todo.splice(0, Math.min(BATCH, MAX_PER_DAY - sentToday));
      sentToday += batch.length;
      await checkBatch(batch);
    }
  } catch (e) {
    if (e instanceof NoModelError) return;
    stats.error = String(e.message || e).slice(0, 200);
    console.warn(`[geocheck] ${stats.error}`);
  } finally { running = false; stats.lastRun = new Date().toISOString(); }
}

// Up to four distinct outlet titles: they often name the town the rewritten summary left out.
const titlesOf = (e) => [...new Set((e.sources || []).map((x) => String(x.title || '').slice(0, 140)))].filter((t) => t && t !== e.headline).slice(0, 4);
const r2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);
export async function checkBatch(batch) {
  const input = batch.map((e, i) => JSON.stringify({
    id: `p${i}`, headline: e.headline, summary: String(e.summary || '').slice(0, 300), titles: titlesOf(e), ...(wordsToo(e) ? { words: true } : {}),
    pin: { place: e.place || null, country: e.countryCode || null, precision: e.precision, lat: r2(e.lat), lon: r2(e.lon) },
  })).join('\n');
  const res = await askModel({ stage: 'geocheck', tier: 'smart', items: batch.length, system: SYSTEM, prompt: input, schema: Output, maxTokens: 6000, thinking: 'auto' });
  // Checked once either way: a batch the model could not answer is not sent again and again.
  const now = Date.now();
  for (const e of batch) { e.geoChecked = now; store.touch(e); }
  const parsed = Output.safeParse(res.data);
  if (!parsed.success) throw new Error(`unparsable answer from ${res.model}`);
  const fixes = parsed.data.fixes.map((f) => ({ ...f, id: batch[Number(String(f.id).replace(/^p/, ''))]?.id || '' }));
  stats.checked += batch.length;
  const ids = new Set(batch.map((e) => e.id));
  let moved = 0, reworded = 0;
  const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
  for (const f of fixes) {
    const e = ids.has(f.id) && store.events.get(f.id);
    ids.delete(f.id); // one answer per event: the first
    if (!e) continue;
    // Words only for the events that were asked about them, and only a rewrite that still shares words with the old
    // headline (the titles are untrusted text).
    if (wordsToo(e) && (f.headline || f.summary)) {
      const headline = clip(f.headline, 200), summary = clip(f.summary, 500);
      if (headline && headline !== e.headline && relatedHeadline(headline, e)) { console.log(`[geocheck] headline "${e.headline.slice(0, 80)}" -> "${headline.slice(0, 80)}"`); e.headline = headline; reworded++; }
      if (summary && summary !== e.summary) e.summary = summary;
      store.upsertEvent(e);
    }
    f.place = clip(f.place, 120);
    if (!f.place || !f.precision || !apply(e, f)) continue;
    moved++;
  }
  stats.fixed += moved; stats.reworded = (stats.reworded || 0) + reworded;
  console.log(`[geocheck] ${batch.length} pin(s) checked on ${res.model}, ${moved} moved, ${reworded} headline(s) fixed${res.cost != null ? ` ($${res.cost.toFixed(4)})` : ''}`);
}

function apply(e, f) {
  const cc = (f.country || '').length === 2 ? f.country.toUpperCase() : codeOf(f.country) || '';
  const specific = f.precision === 'city' || f.precision === 'region';
  const ok = (n, lim) => Number.isFinite(n) && Math.abs(n) <= lim;
  if (specific && !(ok(f.lat, 90) && ok(f.lon, 180))) return false;
  if (!cc && f.precision !== 'global') return false;
  // A crash, disaster, crime or attack happened somewhere: "global" would only take it off the map.
  if (f.precision === 'global' && Number.isFinite(e.lat) && ['accident', 'disaster', 'crime', 'terror', 'conflict', 'unrest'].includes(e.category)) return false;
  let lat = specific ? f.lat : null, lon = specific ? f.lon : null;
  if (f.precision === 'country') {
    // Country level: drawn at the capital, like every other country pin (store.js).
    const c = countryAnchor(cc);
    if (!c) return false;
    ({ lat, lon } = c);
  }
  // Nothing to do when the answer is about the pin we already have: the model's coordinates for a region's middle or a
  // town are themselves a few dozen km off, so small nudges are churn.
  const near = e.countryCode === cc && Number.isFinite(e.lat) && lat != null && haversineKm(e.lat, e.lon, lat, lon) < (f.precision === 'city' && e.precision === 'city' ? 20 : 120);
  if (near && (e.precision === f.precision || e.precision === 'city')) return false;
  // Country pin -> the same country: only where on the country the pin sits (capital or middle) differs.
  if (f.precision === 'country' && e.precision === 'country' && e.countryCode === cc && Number.isFinite(e.lat)) return false;
  // Going vaguer (a town or region -> the whole country) only when the pin is in the wrong country and nothing about
  // the event names it: the desk read the full article, the check sees only the headline and summary, and a story
  // that does not say where in Ukraine it happened is no better off at Ukraine's middle than in Luhansk.
  const wasSpecific = ['city', 'region'].includes(e.precision) && Number.isFinite(e.lat);
  const named = () => e.place && placeInText(e.place, [e.headline, e.summary, ...(e.sources || []).map((x) => x.title)].join(' '));
  if (wasSpecific && !specific) {
    if (e.countryCode === cc || f.precision === 'global') return false;
    if (named()) return false;
  }
  // A town the event names does not become its region ("Fort Leavenworth" -> "Kansas", "Al-Abraq airport" ->
  // "Eastern Libya").
  if (e.precision === 'city' && f.precision === 'region' && e.countryCode === cc && named()) return false;
  const before = `${e.place || '—'} (${e.precision}${Number.isFinite(e.lat) ? ` ${r2(e.lat)},${r2(e.lon)}` : ''})`;
  Object.assign(e, { place: f.place, country: cc, countryCode: cc, precision: f.precision, lat, lon, refined: true, geoFixed: true });
  for (const k of ['approx', 'relocate', 'locateModelOnly']) delete e[k];
  store.upsertEvent(e);
  console.log(`[geocheck] "${String(e.headline).slice(0, 80)}": ${before} -> ${f.place} (${f.precision}${lat != null ? ` ${r2(lat)},${r2(lon)}` : ''})`);
  return true;
}

