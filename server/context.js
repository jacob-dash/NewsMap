// Context layers: things that explain or frame the news without being news items themselves. Natural hazards with a
// shape (fires, storm tracks, volcanoes), rocket launches, shipping chokepoints, areas where aircraft report degraded
// GPS, submarine cables, military sites and public cameras. Every feed is keyless, is refreshed on its own slow
// timer, is kept on disk between restarts, and never touches the news pipeline or Claude.
import { config } from './config.js';
import { haversineKm, httpUrl } from './util.js';
import { shipsNear, setTrafficWatch } from './traffic.js';
import { fetchPublic, readBytes } from './ingest/network.js';
import { readDoc, writeDocSoon } from './pg/ready.js';

const c = config.context;
const log = (...a) => console.log('[context]', ...a);
const MIN = 60_000, HOUR = 3600_000, DAY = 86400_000;

const data = { hazards: [], fires: [], chokepoints: [], gnss: [], launches: [], cables: [], bases: [], cameras: [] };
// While the traffic layer is idle, AIS watches only these points (their ships-now count needs nothing else).
setTrafficWatch(() => data.chokepoints);
const status = {};
const camById = new Map();

async function get(url, { type = 'json', timeout = 60_000, headers = {} } = {}) {
  const r = await fetch(url, { headers: { 'User-Agent': config.userAgent, Accept: '*/*', ...headers }, signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return type === 'json' ? r.json() : r.text();
}
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const okPoint = (lat, lon) => lat != null && lon != null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0);
const r3 = (n) => Math.round(n * 1000) / 1000;

// One feed: load what the last run saved, refresh when that is older than `every`, then keep refreshing.
function feed(name, every, fetcher, { delay = 0, after } = {}) {
  const st = status[name] = { enabled: true, count: 0, lastOk: null, lastError: null };
  const doc = `context/${name}.json`; // kv row in PostgreSQL (data/context/<name>.json until 2026-12-09)
  const set = (value) => { data[name] = value; st.count = value.length; after?.(value); };
  try { const saved = readDoc(doc); if (Array.isArray(saved?.data)) { set(saved.data); st.lastOk = saved.at; } } catch { /* first run */ }
  const run = async () => {
    try {
      const value = await fetcher();
      if (st.lastError) log(`${name} works again`);
      set(value); st.lastOk = new Date().toISOString(); st.lastError = null;
      writeDocSoon(doc, { at: st.lastOk, data: value });
    } catch (e) {
      // "fetch failed" alone says nothing: add the cause (a connect timeout, a refused or reset connection).
      const msg = `${e?.message || e}${e?.cause?.code ? ` (${e.cause.code})` : ''}`.slice(0, 160);
      // Logged when the error starts or changes, not on every retry of an upstream that stays down.
      if (msg !== st.lastError) log(`${name} failed: ${msg}`);
      st.lastError = msg;
    }
  };
  // A due check once a minute rather than one long timer: Node cannot hold a timer longer than about 24 days (it
  // fires at once instead), and a failed read is tried again after ten minutes, not after the whole period.
  let lastTry = st.lastOk ? Date.parse(st.lastOk) : 0, busy = false;
  const tick = async () => {
    if (busy || Date.now() - lastTry < every) return;
    busy = true; lastTry = Date.now();
    await run();
    if (st.lastError) lastTry = Date.now() - every + Math.min(every, 10 * MIN);
    busy = false;
  };
  setTimeout(() => { tick(); setInterval(tick, Math.min(every, MIN)).unref(); }, delay).unref();
}

// ---- natural hazards: NASA EONET (wildfires, volcanoes, storms with their track) ----
const EONET_KIND = { wildfires: 'fire', volcanoes: 'volcano', severeStorms: 'storm' };
async function fetchHazards() {
  const d = await get('https://eonet.gsfc.nasa.gov/api/v3/events?status=open&days=20');
  const out = [];
  for (const e of d.events || []) {
    const kind = EONET_KIND[e.categories?.[0]?.id]; if (!kind) continue;
    const pts = (e.geometry || []).filter((g) => g.type === 'Point' && okPoint(g.coordinates?.[1], g.coordinates?.[0])).sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    const last = pts[pts.length - 1]; if (!last) continue;
    out.push({ id: e.id, kind, title: String(e.title || '').slice(0, 140), at: last.date, lat: r3(last.coordinates[1]), lon: r3(last.coordinates[0]),
      mag: num(last.magnitudeValue), unit: last.magnitudeUnit || '', link: httpUrl(e.sources?.[0]?.url) || '',
      track: kind === 'storm' && pts.length > 1 ? pts.slice(-60).map((g) => [r3(g.coordinates[1]), r3(g.coordinates[0])]) : undefined });
  }
  return out;
}

// ---- fire detections: NASA FIRMS, last 24 h of VIIRS hotspots, grouped into cells so a burning area is one mark ----
async function fetchFires() {
  const csv = await get('https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-20-viirs-c2/csv/J1_VIIRS_C2_Global_24h.csv', { type: 'text', timeout: 120_000 });
  const lines = csv.split('\n'); const head = lines[0].split(',');
  const col = (k) => head.indexOf(k); const iLat = col('latitude'), iLon = col('longitude'), iFrp = col('frp'), iConf = col('confidence');
  if (iLat < 0 || iFrp < 0) throw new Error('unexpected FIRMS columns');
  const CELL = 0.2, cells = new Map();
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i].split(','); if (f.length < head.length || f[iConf] === 'low') continue;
    const lat = Number(f[iLat]), lon = Number(f[iLon]), frp = Number(f[iFrp]) || 0; if (!okPoint(lat, lon)) continue;
    const key = `${Math.floor(lat / CELL)},${Math.floor(lon / CELL)}`;
    const cell = cells.get(key) || { n: 0, frp: 0, lat: 0, lon: 0 };
    cell.n++; cell.frp += frp; cell.lat += lat; cell.lon += lon; cells.set(key, cell);
  }
  // A lone hotspot is usually a field burn, a flare stack or a factory; keep the cells that look like a fire front.
  return [...cells.values()].filter((x) => x.n >= 4 || x.frp >= 120).sort((a, b) => b.frp - a.frp).slice(0, 2500)
    .map((x) => [r3(x.lat / x.n), r3(x.lon / x.n), x.n, Math.round(x.frp)]);
}

// ---- shipping chokepoints: IMF PortWatch (yearly transit counts); ships there right now come from our own AIS ----
async function fetchChokepoints() {
  const d = await get('https://services9.arcgis.com/weJ1QsnbMYJlCHdG/arcgis/rest/services/PortWatch_chokepoints_database/FeatureServer/0/query?where=1%3D1&outFields=*&returnGeometry=false&f=json');
  const out = (d.features || []).map(({ attributes: a }) => ({ id: String(a.portid), name: String(a.portname || '').slice(0, 60), lat: num(a.lat), lon: num(a.lon),
    perYear: num(a.vessel_count_total), tankers: num(a.vessel_count_tanker), containers: num(a.vessel_count_container), bulk: num(a.vessel_count_dry_bulk),
    cargo: [a.industry_top1, a.industry_top2, a.industry_top3].filter(Boolean).map((s) => String(s).slice(0, 50)) })).filter((x) => okPoint(x.lat, x.lon));
  if (!out.length) throw new Error('no chokepoints returned');
  return out;
}

// ---- GPS interference: the share of aircraft in a watched region that report degraded position accuracy ----
// The rule and the bands follow gpsjam.org: an aircraft counts when it reports lost GPS or accuracy below the
// ADS-B minimum; a region is flagged at 2% (medium) and 10% (high). It shows where aircraft struggle, not who is
// responsible, and regions without receivers nearby cannot be seen at all.
const GNSS_REGIONS = [['baltic', 'Baltic Sea', 55.5, 19.5], ['finland', 'Gulf of Finland', 60, 26.5], ['arctic', 'Northern Norway and Kola', 69.5, 29],
  ['blacksea', 'Black Sea', 44, 34], ['levant', 'Eastern Mediterranean', 34, 34], ['iraq', 'Northern Iraq and Syria', 36.5, 42], ['gulf', 'Persian Gulf and Hormuz', 26.5, 53.5],
  ['redsea', 'Red Sea', 20, 39], ['caucasus', 'Caucasus', 41, 46], ['kashmir', 'India and Pakistan border', 32, 74.5], ['korea', 'Korean peninsula', 38, 127], ['taiwan', 'Taiwan Strait', 24.5, 120]];
const gnssByRegion = new Map();
let gnssNext = 0;
async function fetchGnss() {
  if (!gnssByRegion.size) for (const g of data.gnss) gnssByRegion.set(g.id, g); // carried over from before a restart
  const [id, name, lat, lon] = GNSS_REGIONS[gnssNext++ % GNSS_REGIONS.length];
  // adsb.lol answers from several addresses and one of them sometimes does not accept connections (a 10 s connect
  // timeout, "fetch failed"): one more try a few seconds later usually lands on a working one.
  const url = `https://api.adsb.lol/v2/lat/${lat}/lon/${lon}/dist/250`;
  const d = await get(url, { timeout: 20_000 }).catch(async (e) => {
    if (e?.name === 'TimeoutError' || /^HTTP /.test(e?.message || '')) throw e;
    await new Promise((r) => setTimeout(r, 3000));
    return get(url, { timeout: 20_000 });
  });
  let total = 0, bad = 0, bLat = 0, bLon = 0;
  for (const a of d.ac || []) {
    if (!['adsb_icao', 'mlat'].includes(a.type) || ![1, 2].includes(a.version) || typeof a.alt_baro !== 'number' || !(a.seen_pos <= 60)) continue;
    const derived = (f) => a.tisb?.includes(f) || a.mlat?.includes(f);
    const nic = typeof a.nic === 'number' && !derived('nic') ? a.nic : null, nacp = typeof a.nac_p === 'number' && !derived('nac_p') ? a.nac_p : null;
    const lost = a.gpsOkBefore > 0; if (nic == null && nacp == null && !lost) continue;
    const at = lost && okPoint(a.gpsOkLat, a.gpsOkLon) ? [a.gpsOkLat, a.gpsOkLon] : [a.lat, a.lon]; if (!okPoint(at[0], at[1])) continue;
    total++;
    if (lost || (nacp != null && nacp < 8) || (nic != null && nic < 7 && !(nic === 0 && nacp >= 10))) { bad++; bLat += at[0]; bLon += at[1]; }
  }
  const pct = total ? Math.round((1000 * Math.max(0, bad - 1)) / total) / 10 : 0;
  gnssByRegion.set(id, { id, name, lat: bad > 1 ? r3(bLat / bad) : lat, lon: bad > 1 ? r3(bLon / bad) : lon, total, bad, pct, level: total < 8 ? 'unknown' : pct >= 10 ? 'high' : pct >= 2 ? 'medium' : 'clear', at: new Date().toISOString() });
  for (const [k, v] of gnssByRegion) if (Date.now() - Date.parse(v.at) > 2 * HOUR) gnssByRegion.delete(k);
  return [...gnssByRegion.values()];
}

// ---- rocket launches: Launch Library 2, two days back and ten ahead ----
const youtubeId = (u) => /(?:youtube\.com\/(?:watch\?v=|live\/|embed\/)|youtu\.be\/)([\w-]{11})/.exec(String(u || ''))?.[1] || null;
async function fetchLaunches() {
  const from = new Date(Date.now() - 2 * DAY).toISOString(), to = new Date(Date.now() + 10 * DAY).toISOString();
  const d = await get(`https://ll.thespacedevs.com/2.3.0/launches/?net__gte=${from}&net__lte=${to}&ordering=net&limit=40&mode=detailed`);
  return (d.results || []).map((x) => ({ id: String(x.id), name: String(x.name || '').slice(0, 120), net: x.net, status: String(x.status?.name || '').slice(0, 40), ok: x.status?.abbrev || '',
    provider: String(x.launch_service_provider?.name || '').slice(0, 80), rocket: String(x.rocket?.configuration?.name || '').slice(0, 60),
    mission: String(x.mission?.description || '').slice(0, 400), orbit: String(x.mission?.orbit?.name || '').slice(0, 40), kind: String(x.mission?.type || '').slice(0, 40),
    pad: String(x.pad?.location?.name || x.pad?.name || '').slice(0, 100), cc: String(x.pad?.country?.alpha_2_code || '').slice(0, 2), lat: num(x.pad?.latitude), lon: num(x.pad?.longitude),
    live: Boolean(x.webcast_live), video: (x.vid_urls || x.vidURLs || []).map((v) => youtubeId(v.url)).filter(Boolean)[0] || null,
    page: httpUrl(`https://www.spacelaunchnow.me/launch/${x.slug || ''}`) })).filter((x) => okPoint(x.lat, x.lon) && x.net);
}

// ---- submarine cables: TeleGeography's public map data (CC BY-NC-SA: personal use only) ----
async function fetchCables() {
  const d = await get('https://www.submarinecablemap.com/api/v3/cable/cable-geo.json', { timeout: 120_000 });
  const byId = new Map();
  for (const f of d.features || []) {
    const id = String(f.properties?.id || ''); if (!id || f.geometry?.type !== 'MultiLineString') continue;
    const cable = byId.get(id) || { id, name: String(f.properties.name || id).slice(0, 80), lines: [] };
    for (const line of f.geometry.coordinates) {
      // Every third point is plenty at the zooms a world map is read at; the ends are always kept.
      const pts = line.filter((_, i) => i % 3 === 0 || i === line.length - 1).map(([lon, lat]) => [Math.round(lat * 100) / 100, Math.round(lon * 100) / 100]);
      if (pts.length > 1) cable.lines.push(pts);
    }
    byId.set(id, cable);
  }
  const out = [...byId.values()].filter((x) => x.lines.length);
  if (!out.length) throw new Error('no cables returned');
  return out;
}

// ---- military sites: named military areas from OpenStreetMap via Overture (ODbL), as packed by gods-eye-view ----
async function fetchBases() {
  const d = await get('https://raw.githubusercontent.com/bilawalsidhu/gods-eye-view/main/src/data/local_data/osm_military_names/names.json', { timeout: 120_000 });
  const classes = d.classes || [];
  const out = (d.records || []).map((r) => ({ name: String(r[1] || '').slice(0, 80), lon: r[2], lat: r[3], kind: String(classes[r[8]] || 'military').replace(/_/g, ' '), km2: Math.round((r[9] || 0) / 1e4) / 100 }))
    .filter((x) => x.name && okPoint(x.lat, x.lon) && (x.km2 >= 0.5 || /airfield|naval/.test(x.kind))).sort((a, b) => b.km2 - a.km2);
  if (!out.length) throw new Error('no sites returned');
  return out;
}

// ---- public cameras: city and road agencies that publish their camera list and pictures openly ----
const CAM_SOURCES = {
  async nyc() {
    return (await get('https://webcams.nyctmc.org/api/cameras')).filter((x) => x.isOnline === 'true' || x.isOnline === true)
      .map((x) => ({ id: `nyc:${x.id}`, by: 'NYC DOT', name: x.name, lat: num(x.latitude), lon: num(x.longitude), image: `https://webcams.nyctmc.org/api/cameras/${x.id}/image`, place: 'New York, United States', every: 3 }));
  },
  async london() {
    const prop = (x, k) => x.additionalProperties?.find((p) => p.key === k)?.value;
    return (await get('https://api.tfl.gov.uk/Place/Type/JamCam')).filter((x) => prop(x, 'available') === 'true')
      .map((x) => ({ id: `london:${x.id}`, by: 'Transport for London', name: x.commonName, lat: num(x.lat), lon: num(x.lon), image: prop(x, 'imageUrl'), video: prop(x, 'videoUrl'), place: 'London, United Kingdom', every: 120 }));
  },
  async hongkong() {
    const xml = await get('https://static.data.gov.hk/td/traffic-snapshot-images/code/Traffic_Camera_Locations_En.xml', { type: 'text' });
    const tag = (s, k) => new RegExp(`<${k}>([^<]*)</${k}>`).exec(s)?.[1] || '';
    return xml.split('<image>').slice(1).map((s) => ({ id: `hongkong:${tag(s, 'key')}`, by: 'Hong Kong Transport Department', name: tag(s, 'description').replace(/\s*\[[^\]]*\]$/, ''), lat: num(tag(s, 'latitude')), lon: num(tag(s, 'longitude')), image: tag(s, 'url'), place: 'Hong Kong', every: 120 }));
  },
  async california() {
    const out = [];
    for (const n of ['03', '04', '07', '08', '11', '12']) {
      try {
        const d = await get(`https://cwwp2.dot.ca.gov/data/d${Number(n)}/cctv/cctvStatusD${n}.json`);
        for (const { cctv: x } of d.data || []) {
          if (x.inService !== 'true' || !x.imageData?.static?.currentImageURL) continue;
          out.push({ id: `california:${n}-${x.index}`, by: 'Caltrans', name: x.location.locationName, lat: num(x.location.latitude), lon: num(x.location.longitude), image: x.imageData.static.currentImageURL, place: `${x.location.nearbyPlace || x.location.county || 'California'}, United States`, every: 60 });
        }
      } catch (e) { log(`cameras: Caltrans district ${n} failed: ${e.message}`); }
    }
    return out;
  },
};
async function fetchCameras() {
  const out = [];
  for (const [name, load] of Object.entries(CAM_SOURCES)) {
    try { for (const cam of await load()) { const image = httpUrl(cam.image); if (image && okPoint(cam.lat, cam.lon) && cam.name) out.push({ ...cam, name: String(cam.name).slice(0, 90), image, video: httpUrl(cam.video) || undefined }); } }
    catch (e) { log(`cameras: ${name} failed: ${e.message}`); }
  }
  if (!out.length) throw new Error('no camera list could be read');
  return out;
}

// ---- queries ----
const inBox = (bbox) => { const [w, s, e, n] = bbox; return (p) => p.lat >= s && p.lat <= n && (w <= e ? p.lon >= w && p.lon <= e : p.lon >= w || p.lon <= e); };
export function contextOverview() {
  return { hazards: data.hazards, chokepoints: data.chokepoints.map((p) => ({ ...p, shipsNow: shipsNear(p.lat, p.lon, 60) })), gnss: data.gnss.filter((g) => g.level === 'medium' || g.level === 'high'),
    launches: data.launches, status: contextStatus(), now: new Date().toISOString() };
}
export const contextFires = () => ({ fires: data.fires, at: status.fires?.lastOk || null });
export const contextCables = () => ({ cables: data.cables, at: status.cables?.lastOk || null });
// Bigger sites first: a world view shows the large ranges and bases, a city view shows everything mapped there.
export function contextBases(bbox, zoom) {
  const minKm2 = zoom >= 9 ? 0 : zoom >= 7 ? 3 : zoom >= 5 ? 25 : 150;
  const hit = inBox(bbox), out = [];
  for (const b of data.bases) { if (b.km2 < minKm2 && !(zoom >= 7 && /airfield|naval/.test(b.kind))) continue; if (hit(b)) { out.push(b); if (out.length >= 300) break; } }
  return { bases: out, more: out.length >= 300 };
}
const camPublic = (x) => ({ id: x.id, by: x.by, name: x.name, lat: x.lat, lon: x.lon, video: Boolean(x.video), every: x.every });
export function contextCameras(bbox) {
  const hit = inBox(bbox), out = [];
  for (const x of data.cameras) if (hit(x)) { out.push(camPublic(x)); if (out.length >= 400) break; }
  return { cameras: out, more: out.length >= 400 };
}
// The camera picker on the Stream Wall's control page: by city, by words in the name, a page at a time.
const AREAS = { nyc: 'New York', london: 'London', hongkong: 'Hong Kong', california: 'California' };
export function searchCameras(q = '', place = '', offset = 0, limit = 24) {
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6), cities = new Map(), hits = [];
  for (const x of data.cameras) {
    const area = AREAS[x.id.split(':')[0]] || x.place;
    cities.set(area, (cities.get(area) || 0) + 1);
    if (place && area !== place) continue;
    const text = `${x.name} ${x.place} ${x.by}`.toLowerCase();
    if (words.every((w) => text.includes(w))) hits.push(x);
  }
  return { cameras: hits.slice(offset, offset + limit).map((x) => ({ id: x.id, by: x.by, name: x.name, place: x.place })), total: hits.length,
    cities: [...cities].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n) };
}
export function camerasNear(lat, lon, km = 8, limit = 3) {
  const out = [];
  for (const x of data.cameras) { if (Math.abs(x.lat - lat) > km / 100) continue; const d = haversineKm(lat, lon, x.lat, x.lon); if (d <= km) out.push({ cam: x, km: d }); }
  return out.sort((a, b) => a.km - b.km).slice(0, limit);
}
// What is around a point: the line under a news event's popup.
export function contextNear(lat, lon) {
  const within = (list, km) => list.map((x) => ({ x, km: haversineKm(lat, lon, x.lat, x.lon) })).filter((y) => y.km <= km).sort((a, b) => a.km - b.km);
  const choke = within(data.chokepoints, 200)[0];
  const bases = []; for (const b of data.bases) { if (Math.abs(b.lat - lat) > 0.5) continue; const km = haversineKm(lat, lon, b.lat, b.lon); if (km <= 40) bases.push({ name: b.name, kind: b.kind, km: Math.round(km) }); if (bases.length >= 40) break; }
  const gnss = data.gnss.find((g) => (g.level === 'medium' || g.level === 'high') && haversineKm(lat, lon, g.lat, g.lon) <= 350);
  let fires = 0, frp = 0; for (const f of data.fires) if (Math.abs(f[0] - lat) <= 0.6 && haversineKm(lat, lon, f[0], f[1]) <= 50) { fires += f[2]; frp += f[3]; }
  return { chokepoint: choke ? { name: choke.x.name, km: Math.round(choke.km) } : null, bases: bases.sort((a, b) => a.km - b.km).slice(0, 3), gnss: gnss ? { name: gnss.name, pct: gnss.pct, level: gnss.level } : null,
    hazards: within(data.hazards, 150).slice(0, 3).map((h) => ({ title: h.x.title, kind: h.x.kind, km: Math.round(h.km) })), fires: fires ? { detections: fires, frp } : null,
    cameras: camerasNear(lat, lon, 8, 3).map((y) => ({ ...camPublic(y.cam), km: Math.round(y.km * 10) / 10 })) };
}

// A camera's current picture, fetched by us: the page's content policy allows pictures from this server only, and
// the address is always one from the catalogue, never one the browser supplies.
// The endpoint is public, so what one visitor can make this server download is bounded: a size cap per picture, one
// fetch at a time per address (others wait for it), a global budget of upstream fetches per minute, and a cache
// capped by total bytes.
const shots = new Map(), inflight = new Map();
const SHOT_CACHE_BYTES = 48 * 1024 * 1024, FETCHES_PER_MIN = 300;
let shotBytes = 0, budget = { n: 0, until: 0 };
function keepShot(url, shot) {
  const old = shots.get(url); if (old) { shotBytes -= old.body.length; shots.delete(url); }
  shots.set(url, shot); shotBytes += shot.body.length;
  for (const [k, v] of shots) { if (shotBytes <= SHOT_CACHE_BYTES && shots.size <= 60) break; shots.delete(k); shotBytes -= v.body.length; }
}
export async function cameraImage(id, kind = 'image') {
  const cam = camById.get(String(id)); const url = cam && (kind === 'video' ? cam.video : cam.image);
  if (!url) return null;
  const hit = shots.get(url); if (hit && Date.now() - hit.at < (kind === 'video' ? 60_000 : 2500)) return hit;
  if (inflight.has(url)) return inflight.get(url);
  const now = Date.now(); if (budget.until <= now) budget = { n: 0, until: now + 60_000 };
  if (++budget.n > FETCHES_PER_MIN) { if (hit) return hit; throw new Error('camera budget spent'); }
  const job = (async () => {
    // The catalogue's addresses come from public lists and their servers pick the redirects: every hop must be a public
    // address, and the body is cut off while it streams rather than after it has all been held in memory.
    const r = await fetchPublic(url, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(15_000) });
    const type = r.headers.get('content-type') || '';
    // Raster pictures and mp4 only: an SVG is a document that can carry script, and this answer is served from our origin.
    if (!r.ok || !/^(image\/(jpeg|png|gif|webp)|video\/mp4)\s*(;|$)/i.test(type)) { await r.body?.cancel().catch(() => {}); throw new Error(`camera answered ${r.status} ${type}`); }
    const body = await readBytes(r, (kind === 'video' ? 12 : 4) * 1024 * 1024);
    const shot = { at: Date.now(), type: type.split(';')[0], body };
    keepShot(url, shot);
    return shot;
  })();
  inflight.set(url, job);
  try { return await job; } finally { inflight.delete(url); }
}
export const cameraById = (id) => camById.get(String(id)) || null;
export const liveLaunches = () => data.launches;
export function contextStatus() { return { enabled: c.enabled, feeds: status }; }

export function startContext() {
  if (!c.enabled) { log('disabled (CONTEXT=false)'); return; }
  feed('hazards', 30 * MIN, fetchHazards, { delay: 8000 });
  feed('launches', HOUR, fetchLaunches, { delay: 12_000 });
  feed('chokepoints', 7 * DAY, fetchChokepoints, { delay: 16_000 });
  if (c.fires) feed('fires', 3 * HOUR, fetchFires, { delay: 25_000 });
  if (c.gnss) feed('gnss', 2 * MIN, fetchGnss, { delay: 40_000 });
  if (c.cables) feed('cables', 30 * DAY, fetchCables, { delay: 50_000 });
  if (c.bases) feed('bases', 30 * DAY, fetchBases, { delay: 60_000 });
  if (c.cameras) feed('cameras', DAY, fetchCameras, { delay: 70_000, after: (list) => { camById.clear(); for (const x of list) camById.set(x.id, x); } });
  log(`on: hazards, launches, chokepoints${c.fires ? ', fires' : ''}${c.gnss ? ', GPS interference' : ''}${c.cables ? ', cables' : ''}${c.bases ? ', military sites' : ''}${c.cameras ? ', cameras' : ''}`);
}
