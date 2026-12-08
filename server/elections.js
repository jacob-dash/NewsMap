// Elections layer: a calendar of elections happening now or soon, from Wikidata (CC0, keyless SPARQL endpoint).
// Status is derived from the dates; live numbers are not available from a free global source, so the client shows
// related headlines from the news pipeline next to each election instead.
import { httpUrl, writeFileAtomic } from './util.js';
import fs from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from './config.js';
import { countryCentroid, findPlaceInText } from './gazetteer.js';

// Centroids for US states and territories: Wikidata often lacks a jurisdiction link on state-level races, and
// dropping them all on Washington would be misleading.
const US_STATES = { Alabama: [32.8, -86.8], Alaska: [64.2, -152.5], Arizona: [34.3, -111.7], Arkansas: [34.9, -92.4], California: [37.2, -119.5], Colorado: [39.0, -105.5], Connecticut: [41.6, -72.7], Delaware: [39.0, -75.5], 'District of Columbia': [38.9, -77.0], Florida: [28.6, -82.4], Georgia: [32.7, -83.4], Hawaii: [20.8, -156.3], Idaho: [44.4, -114.6], Illinois: [40.0, -89.2], Indiana: [39.9, -86.3], Iowa: [42.1, -93.5], Kansas: [38.5, -98.4], Kentucky: [37.5, -85.3], Louisiana: [31.1, -91.9], Maine: [45.4, -69.2], Maryland: [39.0, -76.8], Massachusetts: [42.3, -71.8], Michigan: [44.3, -85.4], Minnesota: [46.3, -94.3], Mississippi: [32.7, -89.7], Missouri: [38.4, -92.5], Montana: [47.0, -109.6], Nebraska: [41.5, -99.8], Nevada: [39.3, -116.6], 'New Hampshire': [43.7, -71.6], 'New Jersey': [40.2, -74.7], 'New Mexico': [34.4, -106.1], 'New York': [42.9, -75.5], 'North Carolina': [35.6, -79.4], 'North Dakota': [47.5, -100.5], Ohio: [40.3, -82.8], Oklahoma: [35.6, -97.5], Oregon: [43.9, -120.6], Pennsylvania: [40.9, -77.8], 'Rhode Island': [41.7, -71.5], 'South Carolina': [33.9, -80.9], 'South Dakota': [44.4, -100.2], Tennessee: [35.9, -86.4], Texas: [31.5, -99.3], Utah: [39.3, -111.7], Vermont: [44.1, -72.7], Virginia: [37.5, -78.9], Washington: [47.4, -120.5], 'West Virginia': [38.6, -80.6], Wisconsin: [44.6, -89.9], Wyoming: [43.0, -107.6], 'Puerto Rico': [18.2, -66.5], Guam: [13.4, 144.8], 'Virgin Islands': [18.3, -64.9], 'American Samoa': [-14.3, -170.7], 'Northern Mariana': [15.2, 145.7] };
const US_STATE_RE = new RegExp(`\\b(${Object.keys(US_STATES).sort((a, b) => b.length - a.length).join('|')})\\b`);
const SUB_RE = / in |municipal|mayoral|\bcity\b|county|council|\bboard\b|commission|comptroller|attorney general|secretary of state|treasurer|auditor|supreme court|state election|gubernatorial|regional|local election|provincial|district|by-election|special election|school|judicial|assembly election|house of representatives election\b/i;

const FILE = path.join(DATA_DIR, 'elections.json');
const SPARQL = 'https://query.wikidata.org/sparql';
const c = config.elections;
const GENERIC_TYPES = new Set(['future election', 'election', 'elections', 'general election', 'legislative election', 'by-election']);
const NATIONAL_RE = /general election|presidential election|legislative election|parliamentary election|federal election|midterm|national election|referendum|senate elections|house of representatives elections/i;

export const elections = { list: [], status: { enabled: c.enabled, count: 0, lastOk: null, lastError: null, source: 'Wikidata' } };
const log = (...a) => console.log('[elections]', ...a);
const day = (d) => String(d).slice(0, 10);

function buildQuery() {
  const from = new Date(Date.now() - c.pastDays * 86400_000).toISOString();
  const to = new Date(Date.now() + c.futureDays * 86400_000).toISOString();
  return `SELECT ?item ?itemLabel ?date ?typeLabel ?countryLabel ?iso ?jurisLabel ?coord ?ccoord ?article WHERE {
  ?item wdt:P585 ?date .
  FILTER(?date >= "${from}"^^xsd:dateTime && ?date <= "${to}"^^xsd:dateTime)
  ?item wdt:P31 ?type . ?type wdt:P279* wd:Q40231 .
  OPTIONAL { ?item wdt:P17 ?country . OPTIONAL { ?country wdt:P297 ?iso } OPTIONAL { ?country wdt:P36 ?cap . ?cap wdt:P625 ?ccoord } }
  OPTIONAL { ?item wdt:P1001 ?juris . OPTIONAL { ?juris wdt:P625 ?jcoord } }
  OPTIONAL { ?item wdt:P131 ?adm . ?adm wdt:P625 ?acoord }
  OPTIONAL { ?item wdt:P276 ?loc . ?loc wdt:P625 ?lcoord }
  BIND(COALESCE(?jcoord, ?acoord, ?lcoord) AS ?coord)
  OPTIONAL { ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en" }
} LIMIT 1500`;
}

const v = (row, k) => row[k]?.value;
function parseRows(rows) {
  const byId = new Map();
  for (const r of rows) {
    const id = v(r, 'item')?.split('/').pop(); if (!id || !/^Q\d{1,12}$/.test(id)) continue;
    const label = v(r, 'itemLabel') || id; if (/^Q\d+$/.test(label)) continue; // unlabeled items are noise
    const e = byId.get(id) || { id, label, dates: new Set(), types: new Set(), country: '', iso: '', juris: '', lat: null, lon: null, cap: null, article: '' };
    if (v(r, 'date')) e.dates.add(day(v(r, 'date')));
    if (v(r, 'typeLabel')) e.types.add(v(r, 'typeLabel'));
    e.country ||= v(r, 'countryLabel') || ''; e.iso ||= v(r, 'iso') || ''; e.juris ||= v(r, 'jurisLabel') || ''; e.article ||= httpUrl(v(r, 'article'));
    const m = /Point\(([-\d.]+) ([-\d.]+)\)/.exec(v(r, 'coord') || '');
    if (m && e.lat == null) { e.lon = Number(m[1]); e.lat = Number(m[2]); }
    const cm = /Point\(([-\d.]+) ([-\d.]+)\)/.exec(v(r, 'ccoord') || '');
    if (cm && !e.cap) e.cap = { lat: Number(cm[2]), lon: Number(cm[1]) };
    byId.set(id, e);
  }
  const out = [];
  for (const e of byId.values()) {
    const types = [...e.types];
    const type = types.find((t) => !GENERIC_TYPES.has(t)) || types[0] || 'election';
    const text = `${e.label} ${type}`;
    const usState = e.iso === 'US' ? US_STATE_RE.exec(e.label)?.[1] : null;
    // National only if nothing points at a smaller jurisdiction; in the US anything not literally "United States ..."
    // is a state or local race.
    const subnational = (e.juris && e.country && e.juris !== e.country) || Boolean(usState) || (e.iso === 'US' && !/^\d{4} United States (elections|Senate elections|House of Representatives elections)$/.test(e.label))
      || (SUB_RE.test(text) && !NATIONAL_RE.test(e.label));
    if (e.lat == null) {
      // Sub-national race without its own coordinates: state centroid, then a place named in the label, then capital.
      const st = usState && US_STATES[usState];
      const pl = !st && subnational ? findPlaceInText(e.label) : null;
      const cc = st ? { lat: st[0], lon: st[1] } : pl && (!e.iso || pl.country === e.iso) && pl.precision === 'city' ? pl : e.cap || countryCentroid(e.iso);
      if (!cc) continue;
      e.lat = cc.lat; e.lon = cc.lon;
    }
    out.push({ id: e.id, label: e.label, type, country: e.country, iso: e.iso, juris: e.juris, level: subnational ? 'sub' : 'national', dates: [...e.dates].sort(), lat: e.lat, lon: e.lon, article: e.article, wikidata: `https://www.wikidata.org/wiki/${e.id}` });
  }
  return out.sort((a, b) => a.dates[0].localeCompare(b.dates[0]) || a.label.localeCompare(b.label));
}

export async function refreshElections() {
  if (!c.enabled) return;
  try {
    const r = await fetch(`${SPARQL}?query=${encodeURIComponent(buildQuery())}`, { headers: { Accept: 'application/sparql-results+json', 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(90_000) });
    if (!r.ok) throw new Error(`Wikidata HTTP ${r.status}`);
    const d = await r.json();
    const list = parseRows(d.results?.bindings || []);
    if (!list.length) throw new Error('Wikidata returned no elections');
    elections.list = list;
    elections.status.lastOk = new Date().toISOString(); elections.status.lastError = null; elections.status.count = list.length;
    writeFileAtomic(FILE, JSON.stringify({ fetchedAt: elections.status.lastOk, list }, null, 1)).catch(() => {});
    log(`${list.length} elections (${list.filter((e) => e.level === 'national').length} national) in window`);
  } catch (e) {
    elections.status.lastError = String(e?.message || e).slice(0, 200);
    log('refresh failed:', elections.status.lastError);
  }
}

// Status from the dates: voting (a round is today), counting (last round within 3 days), results (within pastDays),
// else upcoming with days to go. Days are compared in UTC.
export function statusOf(e, now = Date.now()) {
  const today = day(new Date(now).toISOString());
  if (e.dates.includes(today)) return { status: 'voting', days: 0, date: today };
  const past = e.dates.filter((d) => d < today), future = e.dates.filter((d) => d > today);
  if (past.length) {
    const last = past[past.length - 1], ago = Math.round((now - Date.parse(`${last}T12:00:00Z`)) / 86400_000);
    if (ago <= 3) return { status: 'counting', days: -ago, date: last };
    if (!future.length) return { status: 'results', days: -ago, date: last };
  }
  const next = future[0] || e.dates[e.dates.length - 1];
  return { status: 'upcoming', days: Math.round((Date.parse(`${next}T12:00:00Z`) - now) / 86400_000), date: next };
}
export function listElections() {
  const now = Date.now();
  return elections.list.map((e) => ({ ...e, ...statusOf(e, now) }));
}
export function electionsStatus() { return { ...elections.status, count: elections.list.length }; }

export function startElections() {
  if (!c.enabled) { log('disabled (ELECTIONS=false)'); return; }
  let age = Infinity;
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (Array.isArray(saved.list)) { elections.list = saved.list.filter((e) => e && /^Q\d{1,12}$/.test(String(e.id))); elections.status.count = saved.list.length; elections.status.lastOk = saved.fetchedAt || null; age = Date.now() - Date.parse(saved.fetchedAt || 0) || Infinity; }
  } catch { /* first run */ }
  // A restart does not re-run the two Wikidata queries (minutes of SPARQL) while the saved list is still fresh.
  const every = c.refreshHours * 3600_000;
  setTimeout(() => { refreshElections(); setInterval(refreshElections, every).unref(); }, Math.max(5_000, every - age)).unref();
}
