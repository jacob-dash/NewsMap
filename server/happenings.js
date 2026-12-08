// Happenings layer: what is on today, by city. Concerts, nightlife, sports, theatre and film from Ticketmaster's
// Discovery API (free key, ~60 markets), festivals / fairs / conventions from Wikidata (keyless). Nothing here touches
// Claude. Positions are kept in memory and served per viewport: city bubbles when zoomed out, venues when zoomed in.
import fs from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from './config.js';
import { countryName, countryCentroid, CITIES } from './gazetteer.js';
import { lookup as geocodeLookup } from './geocode.js';
import { httpUrl, haversineKm, writeFileAtomic } from './util.js';
import { translate } from './translate.js';

const c = config.happenings;
const FILE = path.join(DATA_DIR, 'happenings.json');
const RA_AREAS_FILE = path.join(DATA_DIR, 'ra-areas.json');
const TM = 'https://app.ticketmaster.com/discovery/v2/events.json';
const SPARQL = 'https://query.wikidata.org/sparql';
const log = (...a) => console.log('[happenings]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Venue placement ----
// Both feeds sometimes carry placeholder venue coordinates: exactly 0,0 (Null Island), or whole degrees (Resident
// Advisor rounds venues it has not located, which put Seoul clubs 50 km north of Seoul and Bangkok bars in the next
// province). Such events are snapped to their city's centre (gazetteer, else a cached Nominatim lookup, else the
// country centroid) with a small deterministic spread so they do not stack, and flagged approximate.
const placeholder = (lat, lon) => !Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0) || (Number.isInteger(lat) && Number.isInteger(lon));
const gazCity = (name, cc) => name ? CITIES.find(([n, code]) => n.toLowerCase() === String(name).toLowerCase() && (!cc || code === cc)) : null;
const centers = new Map();
async function areaCenter(name, cc, isCountry = false) {
  const key = `${cc}|${String(name || '').toLowerCase()}`;
  if (centers.has(key)) return centers.get(key);
  let ctr = null;
  if (name && !isCountry) {
    const g = gazCity(name, cc);
    if (g) ctr = { lat: g[2], lon: g[3] };
    else { const h = await geocodeLookup(name, cc).catch(() => null); if (h) ctr = { lat: h.lat, lon: h.lon }; }
  }
  if (!ctr) { const c0 = countryCentroid(cc); if (c0) ctr = { lat: c0.lat, lon: c0.lon }; }
  centers.set(key, ctr);
  return ctr;
}
function spread(seed) {
  let h = 2166136261; for (const ch of String(seed)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const a = ((h >>> 0) / 4294967296) * Math.PI * 2, r = 0.004 + (((h >>> 8) % 1000) / 1000) * 0.006; // 0.4-1 km
  return { dlat: Math.sin(a) * r, dlon: Math.cos(a) * r };
}
async function placeVenue(lat, lon, { city, cc, isCountry = false, venue = '' }) {
  if (!placeholder(lat, lon)) {
    // Real-looking coordinates: accept unless the gazetteer knows the city and the venue is 120+ km from it.
    const g = gazCity(city, cc);
    if (!g || haversineKm(lat, lon, g[2], g[3]) <= 120) return { lat, lon, approx: false };
  }
  const ctr = await areaCenter(city, cc, isCountry); if (!ctr) return null;
  const s = spread(`${city}|${venue}`);
  return { lat: ctr.lat + s.dlat, lon: ctr.lon + s.dlon, approx: true };
}

export const happenings = {
  events: [], // { id, name, kind, genre, venue, city, cc, lat, lon, start, end?, local?, url, src, price? }
  status: {
    enabled: c.enabled,
    tm: { enabled: Boolean(c.ticketmasterKey), source: 'Ticketmaster Discovery', lastOk: null, lastError: null, count: 0, calls: 0, markets: c.countries.length },
    wd: { enabled: true, source: 'Wikidata', lastOk: null, lastError: null, count: 0 },
    ra: { enabled: c.raEnabled, source: 'Resident Advisor (unofficial)', lastOk: null, lastError: null, count: 0, calls: 0, cities: 0, unresolved: [] },
  },
};

// ---- Ticketmaster ----
const KIND_RE = /dance\/electronic|\bclub\b|club night|nightlife|\bparty\b|\bdj\b|\brave\b|techno|house music|afterparty/i;
// Ticketmaster's "Miscellaneous" segment is mostly timed-entry attractions (museums, tours, immersive shows).
const ATTRACTION_RE = /museum|exhibit|attraction|\btour\b|gondola|experience|immersive|zoo|aquarium|observation|sightseeing|admission|lecture|family|holiday|ice skating|haunted|circus/i;
// Anything at a bar, pub or club counts as "bars & clubs" whatever the genre (a comedy night at a pub included).
const BAR_RE = /\b(bar|bars|pub|pubs|tavern|taverna|taproom|tap room|brewery|brewing|brewhouse|beer hall|beerhall|biergarten|beer garden|saloon|cantina|lounge|club|nightclub|night club|disco|discoth[eè]que|cabaret|speakeasy|kneipe|bierhaus|cocktail|wine bar|cervecer[ií]a|birreria|bodega|izakaya|jazz caf[eé]|music hall)\b/i;
// Big rooms are never "bars & clubs", even for a dance act or a show with "party" in the title.
const NOT_BAR_RE = /\b(football|soccer|golf|yacht|country club|athletic|racquet|tennis|cricket|rugby|sports? club|boat club|rowing|polo|hockey|racing|racecourse|arena|stadium|dome|amphitheat\w*|pavilion|convention|exhibition|expo|o2|theatre|theater|opera|concert hall|auditorium|coliseum|colosseum|festival|fairground|park|centre|center|hall)\b/i;
export const isBarVenue = (venue) => BAR_RE.test(venue || '') && !NOT_BAR_RE.test(venue || '');
function kindOf(seg, genre, sub, name, venue) {
  if (isBarVenue(venue) && !/^sports/i.test(seg)) return 'nightlife';
  if (!NOT_BAR_RE.test(venue || '') && KIND_RE.test(`${genre} ${sub} ${name}`)) return 'nightlife';
  if (/^music/i.test(seg)) return 'music';
  if (/^sports/i.test(seg)) return 'sports';
  if (/arts|theatre/i.test(seg)) return ATTRACTION_RE.test(`${genre} ${sub} ${name}`) && !/theatre|comedy|dance|opera|musical/i.test(`${genre} ${sub}`) ? 'attraction' : 'arts';
  if (/^film/i.test(seg)) return 'film';
  return ATTRACTION_RE.test(`${genre} ${sub} ${name}`) || /^miscellaneous/i.test(seg) ? 'attraction' : 'other';
}
const money = (n, cur) => { try { return new Intl.NumberFormat('en', { style: 'currency', currency: cur, maximumFractionDigits: 0 }).format(n); } catch { return `${n} ${cur}`; } };
async function tmEvent(e, cc) {
  const v = e._embedded?.venues?.[0]; if (!v) return null;
  const pos = await placeVenue(Number(v.location?.latitude), Number(v.location?.longitude), { city: v.city?.name || '', cc: v.country?.countryCode || cc, venue: v.name });
  if (!pos) return null;
  const { lat, lon, approx } = pos;
  const d = e.dates?.start || {};
  const local = d.localDate ? `${d.localDate}T${d.localTime || '20:00:00'}`.slice(0, 16) : null;
  const start = d.dateTime || (local ? `${local}:00Z` : null);
  if (!start) return null;
  const cl = e.classifications?.find((x) => x.primary) || e.classifications?.[0] || {};
  const seg = cl.segment?.name || '', genre = cl.genre?.name || '', sub = cl.subGenre?.name || '';
  const ok = (s) => s && !/^(undefined|other|miscellaneous)$/i.test(s);
  const pr = e.priceRanges?.find((p) => p.type === 'standard') || e.priceRanges?.[0];
  return {
    id: `tm:${e.id}`, name: String(e.name || '').trim(), kind: kindOf(seg, genre, sub, e.name, v.name), genre: [genre, sub].filter(ok).filter((x, i, a) => a.indexOf(x) === i).join(' · ') || seg,
    venue: v.name || '', city: v.city?.name || '', country: v.country?.name || '', cc: v.country?.countryCode || cc, lat, lon, approx, start, local, url: httpUrl(e.url), src: 'tm',
    price: pr && Number.isFinite(pr.min) ? `${pr.min === pr.max ? '' : 'from '}${money(pr.min, pr.currency || 'USD')}` : '',
  };
}
async function fetchTicketmaster() {
  const st = happenings.status.tm;
  const fmt = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const start = fmt(new Date(Date.now() - 6 * 3600_000)), end = fmt(new Date(Date.now() + c.hoursAhead * 3600_000));
  const out = []; let calls = 0, lastError = null;
  for (const cc of c.countries) {
    try {
      for (let page = 0, retries = 0; page < 5; page++) {
        const q = new URLSearchParams({ apikey: c.ticketmasterKey, countryCode: cc, startDateTime: start, endDateTime: end, size: '200', page: String(page), sort: 'date,asc', includeTBA: 'no', includeTBD: 'no', includeTest: 'no' });
        const r = await fetch(`${TM}?${q}`, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(30_000) });
        calls++;
        if (r.status === 429 && retries++ < 3) { await sleep(1500 * retries); page--; continue; }
        if (r.status === 401) throw new Error('Ticketmaster rejected TICKETMASTER_API_KEY (401)');
        if (!r.ok) throw new Error(`Ticketmaster HTTP ${r.status} for ${cc}`);
        const j = await r.json();
        const evs = j._embedded?.events || [];
        for (const e of evs) { const ev = await tmEvent(e, cc); if (ev) out.push(ev); }
        const totalPages = j.page?.totalPages || 0;
        if (evs.length < 200 || page + 1 >= totalPages || (page + 2) * 200 > 1000) break; // deep paging stops at 1000
        await sleep(220); // 5 req/s cap
      }
    } catch (e) {
      lastError = String(e.message || e).slice(0, 160);
      if (/401/.test(lastError)) break; // no point continuing with a bad key
    }
    await sleep(220);
  }
  st.calls += calls;
  if (!out.length && lastError) throw new Error(lastError);
  st.lastError = lastError; // a partial failure is reported but does not discard the rest
  return out;
}

// ---- Wikidata: festivals, fairs, conventions, award ceremonies running now ----
const WD_KIND = [[/festival|carnival|pride|fête|fiesta/i, 'festival'], [/fair|expo|exhibition|salon|show\b/i, 'fair'], [/conference|convention|congress|summit|forum|wikicon|con\b/i, 'conference'], [/concert|tour|gig/i, 'music'], [/award|ceremon|gala|prize/i, 'arts']];
function wdQuery() {
  const now = Date.now();
  const d = (ms) => new Date(ms).toISOString();
  // Only start-dated (P580) items: a point-in-time (P585) branch was measured at 40 s for zero rows.
  return `SELECT ?item ?itemLabel ?typeLabel ?start ?end ?coord ?cityLabel ?countryLabel ?iso ?article WHERE {
  VALUES ?cls { wd:Q132241 wd:Q57305 wd:Q625994 wd:Q4504495 }
  ?type wdt:P279* ?cls . ?item wdt:P31 ?type .
  ?item wdt:P580 ?start . FILTER(?start >= "${d(now - 45 * 86400_000)}"^^xsd:dateTime && ?start <= "${d(now + 2 * 86400_000)}"^^xsd:dateTime)
  OPTIONAL { ?item wdt:P582 ?end }
  OPTIONAL { ?item wdt:P625 ?icoord }
  OPTIONAL { ?item wdt:P276 ?loc . OPTIONAL { ?loc wdt:P625 ?lcoord } OPTIONAL { ?loc wdt:P131 ?lcity } }
  OPTIONAL { ?item wdt:P131 ?city . OPTIONAL { ?city wdt:P625 ?ccoord } }
  OPTIONAL { ?item wdt:P17 ?country . OPTIONAL { ?country wdt:P297 ?iso } }
  BIND(COALESCE(?icoord, ?lcoord, ?ccoord) AS ?coord)
  OPTIONAL { ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en" }
} LIMIT 3000`;
}
async function fetchWikidata() {
  const r = await fetch(`${SPARQL}?query=${encodeURIComponent(wdQuery())}`, { headers: { Accept: 'application/sparql-results+json', 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(110_000) });
  if (!r.ok) throw new Error(`Wikidata HTTP ${r.status}`);
  const rows = (await r.json()).results?.bindings || [];
  const v = (row, k) => row[k]?.value;
  const byId = new Map(), now = Date.now();
  for (const row of rows) {
    const id = v(row, 'item')?.split('/').pop(); const label = v(row, 'itemLabel') || '';
    if (!id || !label || /^Q\d+$/.test(label)) continue;
    const m = /Point\(([-\d.]+) ([-\d.]+)\)/.exec(v(row, 'coord') || ''); if (!m) continue;
    const start = v(row, 'start'), end = v(row, 'end') || null;
    if (!start) continue;
    // Multi-day things must still be running (or end unknown and started within the last 10 days).
    if (end ? Date.parse(end) < now - 86400_000 : Date.parse(start) < now - 10 * 86400_000) continue;
    const e = byId.get(id) || { id: `wd:${id}`, name: label, types: new Set(), venue: '', city: v(row, 'cityLabel') || '', cc: v(row, 'iso') || '', lat: Number(m[2]), lon: Number(m[1]), start, end, url: httpUrl(v(row, 'article')) || `https://www.wikidata.org/wiki/${encodeURIComponent(id)}`, src: 'wd', price: '' };
    if (v(row, 'typeLabel')) e.types.add(v(row, 'typeLabel'));
    byId.set(id, e);
  }
  return [...byId.values()].map((e) => {
    const type = [...e.types][0] || 'festival';
    const kind = WD_KIND.find(([re]) => re.test(`${type} ${e.name}`))?.[1] || 'festival';
    return { ...e, types: undefined, kind, genre: type, local: null };
  });
}

// ---- Resident Advisor: club nights for cities Ticketmaster does not cover ----
// RA has no public API; this is the GraphQL endpoint its own site uses, so treat it as best-effort. Areas (cities or
// whole countries) are resolved by name once and cached; listings carry venue coordinates and the area's time zone.
const RA = 'https://ra.co/graphql';
const RA_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const RA_CC = { TK: 'TR', UK: 'GB' }; // RA's own quirks
let raAreas = {};
try { raAreas = JSON.parse(fs.readFileSync(RA_AREAS_FILE, 'utf8')); } catch { /* first run */ }
async function raQuery(query, variables) {
  happenings.status.ra.calls++;
  const r = await fetch(RA, { method: 'POST', headers: { 'Content-Type': 'application/json', Referer: 'https://ra.co/events', 'User-Agent': RA_UA }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`RA HTTP ${r.status}`);
  const j = await r.json();
  if (j.errors?.length) throw new Error(`RA: ${j.errors[0].message}`.slice(0, 120));
  return j.data;
}
async function raArea(name) {
  const k = name.toLowerCase();
  if (k in raAreas) return raAreas[k];
  const d = await raQuery('query($q:String){ areas(searchTerm:$q, limit:5){ id name isCountry ianaTimeZone country { name urlCode } } }', { q: name });
  const list = d?.areas || [];
  const a = list.find((x) => x.name.toLowerCase() === k) || list.find((x) => x.country?.name?.toLowerCase() === k && x.isCountry) || list[0] || null;
  raAreas[k] = a ? { id: Number(a.id), name: a.name, isCountry: Boolean(a.isCountry), tz: a.ianaTimeZone || 'UTC', country: a.country?.name || '', cc: RA_CC[a.country?.urlCode] || a.country?.urlCode || '' } : null;
  writeFileAtomic(RA_AREAS_FILE, JSON.stringify(raAreas, null, 1)).catch(() => {});
  await sleep(300);
  return raAreas[k];
}
// Wall-clock time in an IANA zone -> UTC ISO string.
function zonedToUtc(local, tz) {
  const t = Date.parse(`${String(local).slice(0, 19)}Z`); if (!Number.isFinite(t)) return null;
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    const asTz = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
    return new Date(t - (asTz - t)).toISOString();
  } catch { return new Date(t).toISOString(); }
}
const RA_LISTINGS = `query L($filters: FilterInputDtoInput, $page: Int, $pageSize: Int) { eventListings(filters: $filters, pageSize: $pageSize, page: $page) {
  data { listingDate event { id title startTime endTime contentUrl isTicketed isFestival attending genres { name } artists { name } venue { name location { latitude longitude } area { name isCountry ianaTimeZone country { name urlCode } } } } } totalResults } }`;
async function fetchRA() {
  const st = happenings.status.ra;
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const range = { gte: day(Date.now() - 86400_000), lte: day(Date.now() + (c.hoursAhead + 24) * 3600_000) };
  const byId = new Map(); let cities = 0, lastError = null; const unresolved = [];
  for (const name of c.raCities) {
    try {
      const area = await raArea(name);
      if (!area) { unresolved.push(name); continue; }
      cities++;
      for (let page = 1; page <= 4; page++) {
        const d = await raQuery(RA_LISTINGS, { filters: { areas: { eq: area.id }, listingDate: range }, pageSize: 50, page });
        const rows = d?.eventListings?.data || [];
        for (const row of rows) {
          const e = row.event, v = e?.venue; if (!e || !v || byId.has(e.id)) continue;
          if (!e.startTime) continue;
          const tz = v.area?.ianaTimeZone || area.tz, cc = RA_CC[v.area?.country?.urlCode] || v.area?.country?.urlCode || area.cc;
          const city = v.area && !v.area.isCountry ? v.area.name : (area.isCountry ? '' : area.name);
          const pos = await placeVenue(Number(v.location?.latitude), Number(v.location?.longitude), { city, cc, isCountry: !city, venue: v.name });
          if (!pos) continue;
          const { lat, lon, approx } = pos;
          const genres = (e.genres || []).map((g) => g.name).filter(Boolean).slice(0, 3);
          const artists = (e.artists || []).map((a) => a.name).filter(Boolean);
          byId.set(e.id, {
            id: `ra:${e.id}`, name: String(e.title || '').trim(), kind: e.isFestival ? 'festival' : 'nightlife', genre: genres.join(' · ') || (e.isFestival ? 'Festival' : 'Club night'),
            venue: v.name || '', city, country: v.area?.country?.name || area.country, cc,
            lat, lon, approx, start: zonedToUtc(e.startTime, tz), end: e.endTime ? zonedToUtc(e.endTime, tz) : null, local: String(e.startTime).slice(0, 16),
            url: `https://ra.co${/^\/[\w\-/.]*$/.test(String(e.contentUrl || '')) ? e.contentUrl : ''}`, src: 'ra', price: e.isTicketed ? 'tickets on RA' : '', going: Number(e.attending) || 0, artists: artists.slice(0, 4).join(', ') + (artists.length > 4 ? ` +${artists.length - 4}` : ''),
          });
        }
        if (rows.length < 50 || page * 50 >= (d?.eventListings?.totalResults || 0)) break;
        await sleep(300);
      }
      await sleep(300);
    } catch (e) { lastError = String(e.message || e).slice(0, 160); }
  }
  st.cities = cities; st.unresolved = unresolved;
  if (!byId.size && lastError) throw new Error(lastError);
  st.lastError = lastError;
  return [...byId.values()];
}

// ---- Refresh / persist ----
let refreshing = false;
export async function refreshHappenings() {
  if (!c.enabled || refreshing) return;
  refreshing = true;
  // Whatever goes wrong below, the flag comes down again: left up, no later refresh would ever run.
  try { await refreshAll(); } catch (e) { log('refresh failed:', String(e?.message || e).slice(0, 200)); } finally { refreshing = false; }
}
async function refreshAll() {
  const st = happenings.status;
  let tm = null, wd = null, ra = null;
  if (c.ticketmasterKey) {
    try { tm = await fetchTicketmaster(); st.tm.lastOk = new Date().toISOString(); st.tm.count = tm.length; log(`Ticketmaster: ${tm.length} events (${st.tm.calls} calls so far)`); }
    catch (e) { st.tm.lastError = String(e.message || e).slice(0, 200); log('Ticketmaster failed:', st.tm.lastError); }
  }
  if (c.raEnabled) {
    try { ra = await fetchRA(); st.ra.lastOk = new Date().toISOString(); st.ra.count = ra.length; log(`Resident Advisor: ${ra.length} club nights in ${st.ra.cities} areas${st.ra.unresolved.length ? ` (unknown to RA: ${st.ra.unresolved.join(', ')})` : ''}`); }
    catch (e) { st.ra.lastError = String(e.message || e).slice(0, 200); log('Resident Advisor failed:', st.ra.lastError); }
  }
  try { wd = await fetchWikidata(); st.wd.lastOk = new Date().toISOString(); st.wd.lastError = null; st.wd.count = wd.length; log(`Wikidata: ${wd.length} festivals/fairs/conventions`); }
  catch (e) { st.wd.lastError = String(e.message || e).slice(0, 200); log('Wikidata failed:', st.wd.lastError); }
  // Keep whatever a failed feed last gave us.
  const keep = (src, fresh) => fresh ?? happenings.events.filter((e) => e.src === src);
  happenings.events = [...keep('tm', tm), ...keep('ra', ra), ...keep('wd', wd)];
  // Event names in other scripts (Cyrillic, CJK, Arabic...) get an English version; cached, so only new names cost anything.
  for (const e of happenings.events) if (!e.nameEn) translate(e.name, '', (en) => { e.nameEn = en; });
  writeFileAtomic(FILE, JSON.stringify({ fetchedAt: new Date().toISOString(), events: happenings.events })).catch(() => {});
}

// ---- Queries ----
// An event counts as "on" from six hours before it starts (doors, pre-parties) until four hours after, or until a
// multi-day thing ends.
// (Wikidata end dates are whole days, so the final day counts; club nights end when RA says they end.)
const isOn = (e, now) => (e.end ? Date.parse(e.end) + (e.src === 'wd' ? 86400_000 : 0) >= now : Date.parse(e.start) + 4 * 3600_000 >= now) && Date.parse(e.start) <= now + c.hoursAhead * 3600_000;
const inBox = (e, b) => !b || (e.lat >= b[1] && e.lat <= b[3] && e.lon >= b[0] && e.lon <= b[2]);
const cityKey = (e) => (e.city ? `${e.cc}|${e.city.toLowerCase()}` : `${e.cc}|${(Math.round(e.lat * 2) / 2).toFixed(1)},${(Math.round(e.lon * 2) / 2).toFixed(1)}`);
const slim = (e) => ({ id: e.id, name: e.name, nameEn: e.nameEn || '', kind: e.kind, genre: e.genre, venue: e.venue, city: e.city, country: e.country || countryName(e.cc), cc: e.cc, lat: e.lat, lon: e.lon, approx: Boolean(e.approx), start: e.start, end: e.end || null, local: e.local, url: e.url, src: e.src, price: e.price || '', going: e.going || 0, artists: e.artists || '' });

export function queryHappenings({ bbox, zoom = 2, kinds } = {}) {
  const now = Date.now();
  const want = kinds?.length ? new Set(kinds) : null;
  const list = happenings.events.filter((e) => isOn(e, now) && inBox(e, bbox) && (!want || want.has(e.kind)));
  const base = { now: new Date(now).toISOString(), status: happeningsStatus() };
  if (zoom >= 9) return { ...base, mode: 'events', events: list.sort((a, b) => a.start.localeCompare(b.start)).slice(0, 800).map(slim), total: list.length };
  const cities = new Map();
  for (const e of list) {
    const k = cityKey(e);
    const ct = cities.get(k) || { key: k, city: e.city || '', country: e.country || countryName(e.cc), cc: e.cc, lat: 0, lon: 0, n: 0, kinds: {}, top: [] };
    ct.n++; ct.lat += e.lat; ct.lon += e.lon; ct.kinds[e.kind] = (ct.kinds[e.kind] || 0) + 1;
    if (ct.top.length < 5) ct.top.push({ name: e.name, nameEn: e.nameEn || '', kind: e.kind, venue: e.venue, local: e.local, start: e.start, end: e.end || null });
    cities.set(k, ct);
  }
  const out = [...cities.values()].map((ct) => ({ ...ct, lat: ct.lat / ct.n, lon: ct.lon / ct.n })).sort((a, b) => b.n - a.n).slice(0, 500);
  return { ...base, mode: 'cities', cities: out, total: list.length };
}
export function cityHappenings(key, kinds) {
  const now = Date.now(), want = kinds?.length ? new Set(kinds) : null;
  const list = happenings.events.filter((e) => isOn(e, now) && cityKey(e) === key && (!want || want.has(e.kind))).sort((a, b) => a.start.localeCompare(b.start));
  return { key, city: list[0]?.city || '', country: list[0]?.country || countryName(list[0]?.cc), cc: list[0]?.cc || '', total: list.length, events: list.slice(0, 80).map(slim) };
}
export function happeningsStatus() {
  const now = Date.now();
  return { ...happenings.status, count: happenings.events.filter((e) => isOn(e, now)).length, total: happenings.events.length, refreshHours: c.refreshHours };
}

export function startHappenings() {
  if (!c.enabled) { log('disabled (HAPPENINGS=false)'); return; }
  let age = Infinity;
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (Array.isArray(saved.events)) {
      // Entries saved before venue placement existed may sit on placeholder coordinates: drop them and refresh soon.
      happenings.events = saved.events.filter((e) => !placeholder(e.lat, e.lon));
      age = happenings.events.length === saved.events.length ? Date.now() - Date.parse(saved.fetchedAt || 0) : Infinity;
      log(`loaded ${happenings.events.length} from disk${age === Infinity ? ` (dropped ${saved.events.length - happenings.events.length} unplaced; refreshing)` : ''}`);
      for (const e of happenings.events) if (!e.nameEn) translate(e.name, '', (en) => { e.nameEn = en; });
    }
  } catch { /* first run */ }
  if (!c.ticketmasterKey) log('no TICKETMASTER_API_KEY: only Wikidata festivals/fairs; add a free key for concerts, sports and nightlife');
  // First refresh after the wires have had their first go; sooner if the cache is stale.
  // A restart does not refresh what is still fresh: the first run waits until the saved copy is due (each run spends
  // Ticketmaster's daily quota and reads every Resident Advisor area).
  const every = c.refreshHours * 3600_000;
  setTimeout(() => { refreshHappenings(); setInterval(refreshHappenings, every).unref(); }, Math.max(8_000, every - age)).unref();
}
