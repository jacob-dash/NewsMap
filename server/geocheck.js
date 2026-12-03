// Geo check: a strong model reviews every pin the desk placed. The desk runs on the free gateway models, which name
// the right place in the summary and then pin the story to the wrong one: "Tver region" in the text, "Russia" at the
// country's middle on the map; Kotovsk (Tambov) put in Siberia; another batch item's town. Every few minutes the
// events that have settled (the cheap locate and geocoder passes have had their turn) go to GEO_CHECK_MODEL in batches,
// with their headline, summary and current pin. The model answers only for pins that are wrong or could be more
// specific, so a correct batch costs a few output tokens.
//
// Calls go straight to Anthropic with ANTHROPIC_API_KEY, also while the rest of NewsMap runs on the OmniRoute gateway.
// GEO_CHECK=false turns it off; GEO_CHECK_MAX_PER_DAY caps the events sent per day (default 1500).
import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { store } from './store.js';
import { DATA_DIR } from './config.js';
import { countryCode as codeOf, countryAnchor } from './gazetteer.js';
import { haversineKm } from './util.js';
import { placeInText } from './geocode.js';
import { record as recordUsage } from './usage.js';

const MODEL = (process.env.GEO_CHECK_MODEL || 'claude-opus-5-5').trim();
const KEY = (process.env.ANTHROPIC_API_KEY || '').trim();
const ENABLED = KEY && !/^(0|false|off|no)$/i.test(process.env.GEO_CHECK || '');
const MAX_PER_DAY = Number(process.env.GEO_CHECK_MAX_PER_DAY) || 1500;
const BATCH = 40, BATCHES_PER_TICK = 5, TICK_MS = 90_000;
const SETTLE_MS = 60_000;       // let the gazetteer and geocoder go first
const WINDOW_H = 24 * 14;       // events older than this are left alone
const PRECISIONS = ['city', 'region', 'country', 'global', 'none'];

const Fix = z.object({
  id: z.string(),
  place: z.string().describe('Most specific place name, e.g. "Kotovsk, Tambov Oblast", "Tver Oblast", "Gaza City"'),
  country: z.string().describe('ISO 3166-1 alpha-2 code of the country the place is in'),
  lat: z.number().nullable(), lon: z.number().nullable(),
  precision: z.enum(['city', 'region', 'country', 'global']),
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

Return a fix ONLY for events whose pin is wrong: off by more than ~30 km, in the wrong country, at a different place than the text names, less specific than the text allows (country pin while the text names a region or city; region pin while it names a city), or more specific than justified. Leave correct pins out. Coordinates from your own knowledge, decimal degrees. If no event needs a fix, return an empty list.`;

let client = null, running = false, day = '', sentToday = 0, stats = { checked: 0, fixed: 0, lastRun: null, error: null };
export const geoCheckOn = () => Boolean(ENABLED);
export function geoCheckStatus() { return { enabled: Boolean(ENABLED), model: MODEL, ...stats, sentToday }; }

export function startGeoCheck() {
  if (!ENABLED) { console.log('[geocheck] off (no ANTHROPIC_API_KEY or GEO_CHECK=false)'); return; }
  client = new Anthropic({ apiKey: KEY, maxRetries: 2, timeout: 180_000 });
  console.log(`[geocheck] on: ${MODEL} reviews new pins every ${TICK_MS / 1000} s (up to ${MAX_PER_DAY}/day)`);
  // data/geo-recheck.json: [event ids] to review again (after a prompt change), read once and renamed.
  const file = path.join(DATA_DIR, 'geo-recheck.json');
  try {
    const ids = JSON.parse(fs.readFileSync(file, 'utf8'));
    let n = 0;
    for (const id of ids) { const e = store.events.get(id); if (e?.geoChecked) { delete e.geoChecked; n++; } }
    fs.renameSync(file, path.join(DATA_DIR, 'geo-recheck.done.json'));
    console.log(`[geocheck] ${n} event(s) queued for another review`);
  } catch { /* none */ }
  setTimeout(tick, 60_000).unref();
  setInterval(tick, TICK_MS).unref();
}

const due = (e, now) => !e.geoChecked && !e.direct && e.precision !== 'global'
  && now - Date.parse(e.firstSeen) < WINDOW_H * 3600_000 && now - (e.createdAt || 0) > SETTLE_MS;

async function tick() {
  if (running) return;
  running = true;
  try {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    if (today !== day) { day = today; sentToday = 0; }
    const todo = [...store.events.values()].filter((e) => due(e, now)).sort((a, b) => Date.parse(b.firstSeen) - Date.parse(a.firstSeen));
    for (let i = 0; i < BATCHES_PER_TICK && todo.length && sentToday < MAX_PER_DAY; i++) {
      const batch = todo.splice(0, Math.min(BATCH, MAX_PER_DAY - sentToday));
      sentToday += batch.length;
      await checkBatch(batch);
    }
  } catch (e) {
    stats.error = String(e.message || e).slice(0, 200);
    console.warn(`[geocheck] ${stats.error}`);
  } finally { running = false; stats.lastRun = new Date().toISOString(); }
}

// Up to four distinct outlet titles: they often name the town the rewritten summary left out.
const titlesOf = (e) => [...new Set((e.sources || []).map((x) => String(x.title || '').slice(0, 140)))].filter((t) => t && t !== e.headline).slice(0, 4);
const r2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);
async function checkBatch(batch) {
  const input = batch.map((e) => ({
    id: e.id, headline: e.headline, summary: String(e.summary || '').slice(0, 300), titles: titlesOf(e),
    pin: { place: e.place || null, country: e.countryCode || null, precision: e.precision, lat: r2(e.lat), lon: r2(e.lon) },
  }));
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: 6000,
    system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: JSON.stringify(input) }],
    output_config: { effort: 'low', format: zodOutputFormat(Output) },
  });
  recordUsage(MODEL, 'geocheck', res.usage, batch.length);
  const text = (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  // Checked once either way: a batch the model could not answer is not sent again and again.
  const now = Date.now();
  for (const e of batch) { e.geoChecked = now; store.dirty = true; }
  let fixes = [];
  try { fixes = Output.parse(JSON.parse(text)).fixes; } catch (e) { throw new Error(`unparsable answer (stop_reason=${res.stop_reason}): ${String(e.message).slice(0, 120)}`); }
  stats.checked += batch.length;
  const ids = new Set(batch.map((e) => e.id));
  let moved = 0;
  for (const f of fixes) {
    const e = ids.has(f.id) && store.events.get(f.id);
    ids.delete(f.id); // one answer per event: the first
    if (!e || !apply(e, f)) continue;
    moved++;
  }
  stats.fixed += moved;
  console.log(`[geocheck] ${batch.length} pin(s) checked, ${moved} fixed`);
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

