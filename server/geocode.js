// Nominatim (OpenStreetMap) refinement with a disk cache and a strict 1 request/second queue (their usage policy).
// Claude provides approximate coordinates; this snaps city/region-level places to exact ones when possible.
import { config } from './config.js';
import { countryCentroid, countryCode, countryName, findPlaceInText } from './gazetteer.js';
import { haversineKm } from './util.js';
import { take, write } from './pg/ready.js';

// Hits are kept in PostgreSQL (table geocache, one row per place; data/newsmap.db and geocache.json until 2026-12-09).
const cache = {};
// Misses are asked again once per run (only hits are saved): older builds also stored rate-limited (429) and failed
// requests as misses.
for (const { key, data } of take('geocache')) if (data) cache[key] = data;
const added = new Set(); // keys of hits not yet saved
// A failed write (a locked database, a full disk) is tried again next minute; thrown from a timer it would end the server.
setInterval(() => {
  if (!added.size) return;
  const keys = [...added].filter((k) => cache[k]);
  added.clear();
  write(keys.map((key) => ({ t: 'geo', key, data: cache[key] }))).catch((e) => { for (const k of keys) added.add(k); console.warn(`[geocode] cache not saved; will retry: ${e.code || e.message}`); });
}, 60_000).unref();

const queue = [];
const pending = new Map(); // key -> promise, so twenty events naming Moscow make one request
let running = false, slow = 0;
async function drain() {
  if (running) return; running = true;
  while (queue.length) {
    const { key, q, cc, resolve } = queue.shift();
    try {
      const url = new URL('https://nominatim.openstreetmap.org/search');
      url.searchParams.set('q', q); url.searchParams.set('format', 'jsonv2'); url.searchParams.set('limit', '1');
      if (cc) url.searchParams.set('countrycodes', cc.toLowerCase());
      const res = await fetch(url, { headers: { 'User-Agent': config.userAgent, 'Accept-Language': 'en' }, signal: AbortSignal.timeout(15_000) });
      // Only a real answer is cached; a 429 or 5xx is a miss for now, asked again next time, after a pause.
      if (!res.ok) { slow = res.status === 429 ? 30_000 : 5000; console.warn(`[geocode] Nominatim HTTP ${res.status}`); }
      const j = res.ok ? await res.json() : [];
      const hit = j[0] ? { lat: Number(j[0].lat), lon: Number(j[0].lon), display: j[0].display_name, type: j[0].type } : null;
      if (res.ok) { cache[key] = hit; if (hit) added.add(key); }
      resolve(hit);
    } catch { resolve(null); }
    finally { pending.delete(key); }
    await new Promise((r) => setTimeout(r, slow || 1100));
    slow = 0;
  }
  running = false;
}

export function lookup(place, country) {
  const cc = countryCode(country) || (country && country.length === 2 ? country.toUpperCase() : '');
  const key = `${String(place).trim().toLowerCase()}|${cc}`;
  if (key in cache) return Promise.resolve(cache[key]);
  if (pending.has(key)) return pending.get(key);
  const p = new Promise((resolve) => { queue.push({ key, q: place, cc, resolve }); drain(); });
  pending.set(key, p);
  return p;
}

// Sanity-check the model's coordinates against the country centroid. A pin far from the centroid is not necessarily
// wrong (Moscow is 3,800 km from Russia's centroid, Alaska and Réunion further still from theirs), so it is never just
// moved to the centroid as if that were the answer. A named city/region is parked at the centroid and flagged
// `approx`, keeping the model's precision; refine() then looks the name up and moves the pin to the real spot, or
// settles it at country precision if the lookup finds nothing. Same for a named place that came without coordinates.
const FAR_KM = 1200, FAR_KM_BIG = 2500;
const BIG = new Set(['US', 'RU', 'CN', 'CA', 'BR', 'AU', 'IN', 'AR', 'KZ', 'DZ', 'CD', 'SA', 'MX', 'ID', 'SD', 'LY', 'IR', 'MN', 'PE', 'TD', 'NE', 'AO', 'ML', 'ZA', 'CO', 'ET', 'BO', 'MR', 'EG', 'TZ', 'NG', 'VE', 'PK', 'NA', 'MZ', 'TR', 'CL', 'ZM', 'MM', 'AF', 'SO', 'CF', 'UA', 'MG', 'BW', 'KE', 'FR', 'YE', 'TH', 'ES', 'TM', 'CM', 'PG', 'SE', 'UZ', 'MA', 'IQ', 'PY', 'ZW', 'JP', 'DE', 'FI', 'NO', 'MY', 'VN', 'GL', 'GB', 'NZ', 'PH', 'NL', 'DK', 'PT']);
// `exact`: the coordinates come from a measuring feed (USGS, GDACS) and are kept wherever they are.
export function sanitize(loc, { exact = false } = {}) {
  if (!loc) return loc;
  const cc = countryCode(loc.country) || (loc.country?.length === 2 ? loc.country.toUpperCase() : '');
  const c = cc ? countryCentroid(cc) : null;
  const hasCoords = Number.isFinite(loc.lat) && Number.isFinite(loc.lon) && Math.abs(loc.lat) <= 90 && Math.abs(loc.lon) <= 180;
  const specific = ['city', 'region'].includes(loc.precision) && !!loc.name;
  const far = !exact && hasCoords && c && haversineKm(loc.lat, loc.lon, c.lat, c.lon) > (BIG.has(cc) ? FAR_KM_BIG : FAR_KM);
  if (c && (!hasCoords || far)) return { ...loc, lat: c.lat, lon: c.lon, precision: specific ? loc.precision : 'country', approx: specific, countryCode: cc };
  return { ...loc, countryCode: cc };
}

const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const GENERIC = /\b(oblast|region|province|krai|kray|governorate|district|county|state|prefecture|republic|federal|city|municipality|raion|rayon|okrug|autonomous|the|central|north|south|east|west|northern|southern|eastern|western|northeast|northwest|southeast|southwest|northeastern|northwestern|southeastern|southwestern|upper|lower|greater)\b/g;
// The distinctive words of a place name: "Tambov Oblast" -> ["tambov"].
const coreWords = (name) => norm(name).replace(GENERIC, ' ').split(/[^a-z0-9'-]+/).filter((w) => w.length >= 4);
const mentions = (text, name) => coreWords(name).some((w) => text.includes(w));
// Does the event's own text name the place? Catches a location the model attached to the wrong story in a batch.
// Any part counts: "Nasurovo, Ryazan region" is fine for a story that only says "Ryazan region".
export function placeInText(place, text) {
  if (!place || !coreWords(place).length) return true;
  const t = ` ${norm(text)} `;
  return String(place).split(',').some((part) => mentions(t, part));
}

// "Western Russia", "Central Russia": no more specific than the country itself.
export function vaguePlace(place, cc) {
  const country = new Set(coreWords(countryName(cc)));
  return coreWords(place).every((w) => country.has(w) || /^(russian|coast|multiple|several|various|regions|areas|parts|across|provinces|states)$/.test(w));
}
// A second query for names Nominatim does not know as written: "Off Alaska coast" -> "Alaska",
// "Khotilovo airfield, Tver Oblast" -> "Khotilovo, Tver Oblast".
const FILLER = /\b(off|near|outside|outskirts|of|coast|coastal|offshore|area|areas|airfield|airbase|air base|base|port|plant|refinery|depot|town|village|settlement)\b/gi;
const plainName = (place) => String(place).replace(FILLER, ' ').replace(/\s+,/g, ',').replace(/\s{2,}/g, ' ').replace(/^[\s,]+|[\s,]+$/g, '');

// Snap a pin to Nominatim's coordinates for its place name. The lookup is limited to the event's country, so the only
// homonyms left are in-country ones (Russia has dozens of Ivanovkas). Only settlements, administrative areas and the
// like are believed (not a mall, a subway entrance or a dormitory that shares a word), and a name that says it is an
// admin area ("Bolívar Department", "Tambov Oblast") must come back as one. Such a hit is accepted when
//   - it lies within 600 km of the model's guess, or
//   - sanitize() flagged the model's coordinates as unusable, or
//   - the event's own headline/summary/place string names the hit's region ("Tambov" for Kotovsk, Tambov Oblast):
//     the model's words are more reliable than its numbers.
// Names that describe part of an area or several places ("Northeastern Türkiye", "Southern Bolívar", "Papua and
// Southeast Sulawesi") keep the model's coordinates: the geocoder can only answer for the whole area, which is worse.
// Names are tried as written, then without filler ("Off Alaska coast" -> "Alaska"); a flagged pin then also tries the
// bare words ("Belgorod region" -> "Belgorod"), the built-in gazetteer and, for seas, a lookup outside the country,
// and finally settles at country precision.
// Source titles are not used as evidence: a mis-clustered event carries other stories' titles.
// Returns the fields to apply to the event, or null to leave it alone.
const PLACE_TYPES = new Set(['city', 'town', 'village', 'hamlet', 'suburb', 'quarter', 'neighbourhood', 'borough', 'municipality', 'administrative', 'county', 'state', 'province', 'region', 'district', 'island', 'islet', 'archipelago', 'locality', 'isolated_dwelling', 'aerodrome', 'volcano', 'industrial']);
const ADMIN_TYPES = new Set(['administrative', 'state', 'province', 'region', 'county', 'district', 'municipality']);
const WATER_TYPES = new Set(['sea', 'ocean', 'bay', 'strait', 'gulf', 'water', 'lagoon', 'sound']);
const ADMIN_WORD = /\b(oblast|region|province|krai|kray|governorate|department|county|state|prefecture|district|raion|rayon|okrug|regency)\b/i;
const PARTIAL = /\b(north|south|east|west|northern|southern|eastern|western|northeast|northwest|southeast|southwest|northeastern|northwestern|southeastern|southwestern|central|interior|upper|lower|border|borders|frontier|zone|outskirts)\b/i;
// "Papua and Southeast Sulawesi", "Kyiv & Odesa", "Black Sea / Poltava Oblast", "Sumy, Cherkasy, Odesa, Chuhuiv".
export const multiPlace = (place) => /\s(and|&|\/)\s|;/.test(String(place || '')) || (String(place || '').match(/,/g) || []).length >= 2;
export async function refine(event) {
  if (!event.place) return null;
  const settle = event.approx ? { approx: undefined, precision: 'country' } : null;
  const isCountry = norm(event.place) === norm(countryName(event.countryCode));
  if (!['city', 'region'].includes(event.precision) || isCountry || vaguePlace(event.place, event.countryCode) || multiPlace(event.place)) return settle;
  if (!event.approx && PARTIAL.test(event.place)) return null;
  const cc = event.countryCode || event.country;
  const text = ` ${norm([event.place, event.headline, event.summary].join(' '))} `;
  const country = norm(countryName(event.countryCode));
  const accept = (hit, q) => {
    if (!hit || !PLACE_TYPES.has(hit.type)) return false;
    if (ADMIN_WORD.test(q) && !ADMIN_TYPES.has(hit.type)) return false;
    if (norm(hit.display) === country || hit.display.split(',').length < 2) return false; // the whole country
    if (event.approx) return true;
    if (Number.isFinite(event.lat) && haversineKm(event.lat, event.lon, hit.lat, hit.lon) <= 600) return true;
    // The hit's admin parts without the place itself and the country: "Tambov Oblast", "Central Federal District".
    const parts = String(hit.display || '').split(',').slice(1, -1).map((p) => p.trim()).filter((p) => !/federal district|^\d/i.test(p));
    return parts.some((p) => mentions(text, p));
  };
  const queries = [event.place, plainName(event.place)];
  if (event.approx) queries.push(coreWords(event.place).join(' '));
  const tried = new Set();
  for (const q of queries) {
    if (!q || tried.has(norm(q))) continue;
    tried.add(norm(q));
    const hit = await lookup(q, cc);
    if (accept(hit, q)) return { lat: hit.lat, lon: hit.lon, approx: undefined, refined: true };
  }
  if (event.approx) {
    // Nominatim down or no usable answer: the built-in gazetteer still knows the big cities.
    const g = findPlaceInText(event.place);
    if (g?.precision === 'city' && g.country === event.countryCode) return { lat: g.lat, lon: g.lon, approx: undefined };
    // A sea tagged with the country acting there ("Caribbean Sea", US) is not inside that country: one lookup
    // without the country filter, believed only for a body of water.
    const sea = await lookup(event.place, '');
    if (sea && WATER_TYPES.has(sea.type)) return { lat: sea.lat, lon: sea.lon, approx: undefined, refined: true };
  }
  return settle;
}
