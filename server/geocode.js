// Nominatim (OpenStreetMap) refinement with a disk cache and a strict 1 request/second queue (their usage policy).
// Claude provides approximate coordinates; this snaps city/region-level places to exact ones when possible.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, config } from './config.js';
import { countryCentroid, countryCode } from './gazetteer.js';
import { haversineKm } from './util.js';

const CACHE_FILE = path.join(DATA_DIR, 'geocache.json');
let cache = {};
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { /* empty */ }
let dirty = false;
// A failed write (the file held open by a sync client, a full disk) is tried again next minute; thrown from a timer
// it would end the server.
setInterval(() => {
  if (!dirty) return;
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); dirty = false; }
  catch (e) { console.warn(`[geocode] cache not saved; will retry: ${e.code || e.message}`); }
}, 60_000).unref();

const queue = [];
let running = false;
async function drain() {
  if (running) return; running = true;
  while (queue.length) {
    const { key, q, cc, resolve } = queue.shift();
    try {
      const url = new URL('https://nominatim.openstreetmap.org/search');
      url.searchParams.set('q', q); url.searchParams.set('format', 'jsonv2'); url.searchParams.set('limit', '1');
      if (cc) url.searchParams.set('countrycodes', cc.toLowerCase());
      const res = await fetch(url, { headers: { 'User-Agent': config.userAgent, 'Accept-Language': 'en' }, signal: AbortSignal.timeout(15_000) });
      const j = res.ok ? await res.json() : [];
      const hit = j[0] ? { lat: Number(j[0].lat), lon: Number(j[0].lon), display: j[0].display_name, type: j[0].type } : null;
      cache[key] = hit; dirty = true; resolve(hit);
    } catch { resolve(null); }
    await new Promise((r) => setTimeout(r, 1100));
  }
  running = false;
}

export function lookup(place, country) {
  const cc = countryCode(country) || (country && country.length === 2 ? country.toUpperCase() : '');
  const key = `${String(place).trim().toLowerCase()}|${cc}`;
  if (key in cache) return Promise.resolve(cache[key]);
  return new Promise((resolve) => { queue.push({ key, q: place, cc, resolve }); drain(); });
}

// Sanity-check Claude's coordinates against the country centroid; if wildly off, fall back to the centroid.
export function sanitize(loc) {
  if (!loc) return loc;
  const cc = countryCode(loc.country) || (loc.country?.length === 2 ? loc.country.toUpperCase() : '');
  const c = cc ? countryCentroid(cc) : null;
  const hasCoords = Number.isFinite(loc.lat) && Number.isFinite(loc.lon) && Math.abs(loc.lat) <= 90 && Math.abs(loc.lon) <= 180;
  if (!hasCoords && c) return { ...loc, lat: c.lat, lon: c.lon, precision: 'country', countryCode: cc };
  if (hasCoords && c) {
    const d = haversineKm(loc.lat, loc.lon, c.lat, c.lon);
    const bigCountry = ['US', 'RU', 'CN', 'CA', 'BR', 'AU', 'IN', 'AR', 'KZ', 'DZ', 'CD', 'SA', 'MX', 'ID', 'SD', 'LY', 'IR', 'MN', 'PE', 'TD', 'NE', 'AO', 'ML', 'ZA', 'CO', 'ET', 'BO', 'MR', 'EG', 'TZ', 'NG', 'VE', 'PK', 'NA', 'MZ', 'TR', 'CL', 'ZM', 'MM', 'AF', 'SO', 'CF', 'UA', 'MG', 'BW', 'KE', 'FR', 'YE', 'TH', 'ES', 'TM', 'CM', 'PG', 'SE', 'UZ', 'MA', 'IQ', 'PY', 'ZW', 'JP', 'DE', 'FI', 'NO', 'MY', 'VN', 'GL'].includes(cc);
    if (d > (bigCountry ? 3500 : 1200)) return { ...loc, lat: c.lat, lon: c.lon, precision: 'country', countryCode: cc };
  }
  return { ...loc, countryCode: cc };
}

export async function refine(event) {
  if (!event.place || !['city', 'region'].includes(event.precision)) return null;
  const hit = await lookup(event.place, event.countryCode || event.country);
  if (!hit) return null;
  // Only accept if the refined point is in the same neighbourhood as Claude's guess (guards against homonyms).
  if (Number.isFinite(event.lat) && haversineKm(event.lat, event.lon, hit.lat, hit.lon) > 600) return null;
  return { lat: hit.lat, lon: hit.lon };
}
