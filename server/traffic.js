// Live traffic overlays: civil aircraft (OpenSky), military aircraft (adsb.lol) and ships (aisstream.io AIS).
// Everything is held in memory and served per viewport; nothing here touches the news pipeline or Claude.
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { config, DATA_DIR } from './config.js';
import { haversineKm, writeFileAtomic } from './util.js';

const OSKY_URL = 'https://opensky-network.org/api/states/all?extended=1';
const OSKY_TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const MIL_URL = 'https://api.adsb.lol/v2/mil';
const AIS_URL = 'wss://stream.aisstream.io/v0/stream';
const STATIC_FILE = path.join(DATA_DIR, 'ship-static.json');

const t = config.traffic;
const feed = (extra) => ({ enabled: true, count: 0, lastOk: null, lastError: null, ...extra });
export const traffic = {
  air: new Map(), // icao24 -> { hex, lat, lon, trk, alt (m), spd (km/h), cs, cc, gnd, ts, hist, turn }
  mil: new Map(), // icao24 -> { hex, lat, lon, trk, alt, spd, cs, reg, type, sq, ts, hist, turn }
  sea: new Map(), // mmsi -> { id, lat, lon, cog, sog (kn), name, tc, dest, ts, hist }
  status: {
    air: feed({ source: 'OpenSky', auth: Boolean(t.openskyId && t.openskySecret), intervalSec: t.flightsSeconds }),
    mil: feed({ source: 'adsb.lol', intervalSec: t.milSeconds }),
    sea: feed({ source: 'aisstream.io', enabled: Boolean(t.aisKey), connected: false, msgs: 0 }),
  },
};
let airTurning = 0; // aircraft currently flagged as turning (pollOpenSky)
const shipStatic = new Map(); // mmsi -> { name, tc, dest }; persisted so ship classes survive restarts

const log = (...a) => console.log('[traffic]', ...a);
const ok = (k, n) => { const s = traffic.status[k]; s.lastOk = new Date().toISOString(); s.lastError = null; s.count = n; };
const fail = (k, e) => { traffic.status[k].lastError = String(e?.message || e).slice(0, 200); log(k, 'failed:', traffic.status[k].lastError); };
const expire = (map, maxAgeMs) => { const cut = Date.now() - maxAgeMs; for (const [k, v] of map) if (v.ts < cut) map.delete(k); };

// ---- Track history (for trails and course-change detection) ----
// One flat array per vehicle, four numbers a fix: [ts, lat, lon, trk, ts, lat, lon, trk, ...]. An array per fix cost
// about twice as much, and there are some 40,000 vehicles with up to 40 fixes each.
const HIST = { air: 24, mil: 40, sea: 10 };
function pushHist(rec, prev, kind, minMoveDeg, minGapMs) {
  const h = prev?.hist || [], n = h.length;
  if (!n || (rec.ts - h[n - 4] >= minGapMs && (Math.abs(rec.lat - h[n - 3]) > minMoveDeg || Math.abs(rec.lon - h[n - 2]) > minMoveDeg))) {
    h.push(rec.ts, rec.lat, rec.lon, Math.round(rec.trk || 0));
    if (h.length > HIST[kind] * 4) h.splice(0, 4);
  }
  rec.hist = h;
}
const histPoints = (h = []) => { const out = []; for (let i = 0; i < h.length; i += 4) out.push([h[i], h[i + 1], h[i + 2], h[i + 3]]); return out; };
// Heading change (degrees) versus the oldest fix inside the window, for aircraft en route (above 3,000 m). Below that
// every departure and approach turns, so it is noise.
function turnOf(rec, windowMs = 20 * 60_000) {
  if (rec.gnd || (rec.alt != null && rec.alt < 3000) || !(rec.spd > 150)) return 0;
  const h = rec.hist; if (!h || h.length < 8) return 0;
  let ref = 0; while (ref < h.length && h[ref] < rec.ts - windowMs) ref += 4;
  if (ref >= h.length - 4) return 0;
  let d = Math.abs((rec.trk || 0) - h[ref + 3]) % 360; if (d > 180) d = 360 - d;
  return d >= 60 ? Math.round(d) : 0;
}

// ---- OpenSky (civil, global snapshot) ----
let oskyToken = null, oskyTokenExp = 0, oskyRetryAt = 0;
async function openskyAuth() {
  if (!traffic.status.air.auth) return {};
  if (oskyToken && Date.now() < oskyTokenExp - 60_000) return { Authorization: `Bearer ${oskyToken}` };
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: t.openskyId, client_secret: t.openskySecret });
  const r = await fetch(OSKY_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`OpenSky auth HTTP ${r.status}`);
  const j = await r.json();
  oskyToken = j.access_token; oskyTokenExp = Date.now() + (Number(j.expires_in) || 1800) * 1000;
  return { Authorization: `Bearer ${oskyToken}` };
}
async function pollOpenSky() {
  if (Date.now() < oskyRetryAt) return;
  try {
    const r = await fetch(OSKY_URL, { headers: { 'User-Agent': config.userAgent, ...(await openskyAuth()) }, signal: AbortSignal.timeout(60_000) });
    if (r.status === 401 && traffic.status.air.auth) { oskyToken = null; throw new Error('OpenSky token rejected'); }
    if (r.status === 429) {
      const wait = Number(r.headers.get('x-rate-limit-retry-after-seconds')) || 900;
      oskyRetryAt = Date.now() + wait * 1000;
      throw new Error(`OpenSky quota exhausted; retry in ${Math.round(wait / 60)} min`);
    }
    if (!r.ok) throw new Error(`OpenSky HTTP ${r.status}`);
    const d = await r.json();
    const base = (d.time || Math.floor(Date.now() / 1000)) * 1000;
    let n = 0;
    for (const s of d.states || []) {
      if (s[5] == null || s[6] == null) continue;
      const prev = traffic.air.get(s[0]);
      const rec = { hex: s[0], cs: (s[1] || '').trim(), cc: s[2] || '', lat: s[6], lon: s[5], alt: s[13] ?? s[7] ?? null, spd: s[9] != null ? s[9] * 3.6 : null, trk: s[10] ?? 0, gnd: Boolean(s[8]), ts: (s[4] ? s[4] * 1000 : base) };
      pushHist(rec, prev, 'air', 0.01, 60_000); rec.turn = turnOf(rec);
      traffic.air.set(s[0], rec);
      n++;
    }
    expire(traffic.air, Math.max(2.5 * t.flightsSeconds * 1000, 20 * 60_000));
    let turning = 0; for (const a of traffic.air.values()) if (a.turn) turning++;
    airTurning = turning; // counted once a poll, not on every /api/traffic request
    traffic.status.air.snapshotAt = new Date(base).toISOString();
    traffic.status.air.credits = Number(r.headers.get('x-rate-limit-remaining')) || null;
    ok('air', n);
  } catch (e) { fail('air', e); }
}

// ---- adsb.lol (military-flagged aircraft, global) ----
async function pollMil() {
  try {
    const r = await fetch(MIL_URL, { headers: { 'User-Agent': config.userAgent, Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`adsb.lol HTTP ${r.status}`);
    const d = await r.json();
    const now = (d.now || Date.now());
    let n = 0;
    for (const a of d.ac || []) {
      if (a.lat == null || a.lon == null) continue;
      const alt = a.alt_baro === 'ground' ? 0 : typeof a.alt_geom === 'number' ? a.alt_geom * 0.3048 : typeof a.alt_baro === 'number' ? a.alt_baro * 0.3048 : null;
      const prev = traffic.mil.get(a.hex);
      const rec = { hex: a.hex, cs: (a.flight || '').trim(), reg: a.r || '', type: a.t || '', desc: a.desc || '', op: a.ownOp || '', lat: a.lat, lon: a.lon, alt, spd: a.gs != null ? a.gs * 1.852 : null, trk: a.track ?? a.true_heading ?? 0, sq: a.squawk || '', gnd: a.alt_baro === 'ground', ts: now - (a.seen_pos || 0) * 1000 };
      pushHist(rec, prev, 'mil', 0.005, 30_000); rec.turn = turnOf(rec);
      traffic.mil.set(a.hex, rec);
      n++;
    }
    expire(traffic.mil, 15 * 60_000);
    ok('mil', n);
  } catch (e) { fail('mil', e); }
}

// ---- aisstream.io (AIS position reports, global, websocket) ----
const shipClass = (ty) => {
  ty = Number(ty) || 0;
  if (ty >= 70 && ty < 80) return 'cargo';
  if (ty >= 80 && ty < 90) return 'tanker';
  if (ty >= 60 && ty < 70) return 'passenger';
  if (ty === 35) return 'military';
  if (ty === 30) return 'fishing';
  if (ty === 31 || ty === 32 || ty === 52) return 'tug';
  if (ty === 36 || ty === 37) return 'pleasure';
  if (ty >= 40 && ty < 50) return 'hsc';
  if (ty >= 50 && ty < 60) return 'special';
  return 'other';
};
function loadShipStatic() {
  try { for (const [k, v] of JSON.parse(fs.readFileSync(STATIC_FILE, 'utf8'))) shipStatic.set(Number(k), v); log(`ship classes loaded for ${shipStatic.size} vessels`); } catch { /* first run */ }
}
let staticDirty = false;
function saveShipStatic() {
  if (!staticDirty) return; staticDirty = false;
  writeFileAtomic(STATIC_FILE, JSON.stringify([...shipStatic])).catch((e) => log('ship static save failed:', e.message));
}
let aisWs = null, aisBackoff = 5_000, lastOkMs = 0;
function connectAis() {
  if (!t.aisKey) return;
  const s = traffic.status.sea;
  try {
    aisWs = new WebSocket(AIS_URL, { perMessageDeflate: true, handshakeTimeout: 20_000 });
  } catch (e) { fail('sea', e); return scheduleAis(); }
  aisWs.on('open', () => {
    aisWs.send(JSON.stringify({ APIKey: t.aisKey, BoundingBoxes: [[[-90, -180], [90, 180]]], FilterMessageTypes: ['PositionReport', 'ShipStaticData'] }));
    s.connected = true; s.lastError = null; aisBackoff = 5_000; log('AIS stream connected');
  });
  aisWs.on('message', (buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    if (m.error) { s.lastError = String(m.error).slice(0, 200); return; }
    const md = m.MetaData || {}; const id = md.MMSI; if (!id) return;
    s.msgs++;
    if (!s.lastOk || Date.now() - lastOkMs > 5000) { lastOkMs = Date.now(); s.lastOk = new Date(lastOkMs).toISOString(); }
    if (m.MessageType === 'PositionReport') {
      const p = m.Message?.PositionReport || {};
      if (md.latitude == null || md.longitude == null || Math.abs(md.latitude) > 90) return;
      const st = shipStatic.get(id);
      const prev = traffic.sea.get(id);
      const rec = { id, lat: md.latitude, lon: md.longitude, cog: p.Cog ?? prev?.cog ?? 0, sog: p.Sog ?? prev?.sog ?? 0, name: (md.ShipName || st?.name || prev?.name || '').trim(), tc: st?.tc || prev?.tc || 'other', dest: st?.dest || prev?.dest || '', ts: Date.now(), hist: prev?.hist };
      if (rec.sog >= 1) pushHist(rec, prev, 'sea', 0.002, 180_000);
      traffic.sea.set(id, rec);
    } else if (m.MessageType === 'ShipStaticData') {
      const d = m.Message?.ShipStaticData || {};
      const rec = { name: (d.Name || md.ShipName || '').trim(), tc: shipClass(d.Type), dest: (d.Destination || '').trim() };
      const old = shipStatic.get(id);
      if (!old || old.tc !== rec.tc || old.name !== rec.name || old.dest !== rec.dest) { shipStatic.set(id, rec); staticDirty = true; }
      const v = traffic.sea.get(id); if (v) { v.tc = rec.tc; if (rec.name) v.name = rec.name; v.dest = rec.dest; }
    }
  });
  const down = (why) => { if (!aisWs) return; aisWs = null; s.connected = false; if (why) fail('sea', why); scheduleAis(); };
  aisWs.on('error', (e) => down(e));
  aisWs.on('close', (code) => down(code === 1000 ? null : `AIS socket closed (${code})`));
}
function scheduleAis() { setTimeout(connectAis, aisBackoff).unref(); aisBackoff = Math.min(aisBackoff * 2, 5 * 60_000); }

// ---- Queries ----
const inBox = (lat, lon, b) => lat >= b[1] && lat <= b[3] && (lon >= b[0] && lon <= b[2] || lon + 360 >= b[0] && lon + 360 <= b[2] || lon - 360 >= b[0] && lon - 360 <= b[2]);
const keyOf = (it) => String(it.hex ?? it.id);
// Moving and turning traffic wins a cell; ties go to the smallest id so the same item is picked every poll.
const rank = (it) => (it.gnd ? 0 : it.sog != null ? (it.sog >= 0.5 ? 1 : 0) : 1) + (it.turn ? 2 : 0) + (it.tc === 'military' ? 4 : 0);
// Keep at most `limit` items spread over the box, one per grid cell. The grid is anchored at (-180, -90) and its cell
// size is a power of two. When the map zoom is known the cell size comes from the zoom alone (about seven screen pixels),
// so which aircraft are shown never depends on where the view is: panning cannot make one vanish. Without a zoom the
// cell comes from the box, as before. Either way the cell doubles until the result fits the limit.
const GRID_PX = 7;
export function thin(items, b, limit, zoom) {
  const byZoom = Number.isFinite(zoom);
  if (!byZoom && items.length <= limit) return items;
  if (byZoom && zoom >= 8 && items.length <= limit) return items; // close in, everything fits on screen
  const raw = byZoom ? (360 / (256 * 2 ** zoom)) * GRID_PX : Math.sqrt(((b[2] - b[0]) * (b[3] - b[1])) / limit);
  let cell = 2 ** Math.ceil(Math.log2(Math.max(raw, 1 / 64)));
  for (;;) {
    const cells = new Map();
    for (const it of items) {
      const k = `${Math.floor((it.lon + 180) / cell)}:${Math.floor((it.lat + 90) / cell)}`;
      const cur = cells.get(k);
      if (!cur || rank(it) > rank(cur) || (rank(it) === rank(cur) && keyOf(it) < keyOf(cur))) cells.set(k, it);
    }
    if (cells.size <= limit || cell >= 64) return [...cells.values()].slice(0, limit);
    // Doubling the cell merges at most four cells into one, so a result k times over the limit needs at least
    // log4(k) doublings: take them in one step instead of re-bucketing everything up to 13 times (a request with a
    // deep zoom and a small limit cost that on purpose).
    cell = Math.min(64, cell * 2 ** Math.max(1, Math.ceil(Math.log(cells.size / limit) / Math.log(4))));
  }
}
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const rd = (x) => (x == null ? null : Math.round(x));
export function queryTraffic({ bbox, kinds, limit, zoom = null }) {
  const b = bbox && bbox.length === 4 && bbox.every(Number.isFinite) ? bbox : [-180, -90, 180, 90];
  const now = Date.now();
  const out = { now, status: trafficStatus() };
  const want = new Set(kinds?.length ? kinds : ['air', 'mil', 'sea']);
  const lim = Math.max(100, Math.min(12_000, Number(limit) || 5000));
  const age = (it) => Math.max(0, Math.round((now - it.ts) / 1000));
  if (want.has('mil')) out.mil = thin([...traffic.mil.values()].filter((a) => inBox(a.lat, a.lon, b)), b, lim, zoom).map((a) => [a.hex, r4(a.lat), r4(a.lon), rd(a.trk), rd(a.alt), rd(a.spd), a.cs, a.type, a.reg, a.op || a.desc, age(a), a.turn || 0]);
  if (want.has('air')) out.air = thin([...traffic.air.values()].filter((a) => !traffic.mil.has(a.hex) && !a.gnd && inBox(a.lat, a.lon, b)), b, lim, zoom).map((a) => [a.hex, r4(a.lat), r4(a.lon), rd(a.trk), rd(a.alt), rd(a.spd), a.cs, a.cc, age(a), a.turn || 0]);
  if (want.has('sea')) out.sea = thin([...traffic.sea.values()].filter((v) => inBox(v.lat, v.lon, b)), b, lim, zoom).map((v) => [v.id, r4(v.lat), r4(v.lon), rd(v.cog), Math.round((v.sog || 0) * 10) / 10, v.name, v.tc, v.dest, age(v)]);
  return out;
}
export function trafficTrack(kind, id) {
  const rec = traffic[kind]?.get(/^(air|mil)$/.test(kind) ? String(id) : Number(id));
  return { points: histPoints(rec?.hist), turn: rec?.turn || 0 };
}
export function trafficNear(lat, lon, km = 150) {
  const c = (map, f = () => true) => { let n = 0; for (const v of map.values()) if (f(v) && Math.abs(v.lat - lat) <= km / 100 && haversineKm(lat, lon, v.lat, v.lon) <= km) n++; return n; };
  return { km, air: c(traffic.air, (a) => !a.gnd && !traffic.mil.has(a.hex)), mil: c(traffic.mil), sea: c(traffic.sea, (v) => (v.sog || 0) >= 0.5), seaAll: c(traffic.sea), turning: c(traffic.air, (a) => a.turn > 0) };
}
// Ships of any speed around a point: all the chokepoint list needs, without the four other counts above.
export function shipsNear(lat, lon, km) {
  let n = 0;
  for (const v of traffic.sea.values()) if (Math.abs(v.lat - lat) <= km / 100 && haversineKm(lat, lon, v.lat, v.lon) <= km) n++;
  return n;
}
export function trafficStatus() {
  const st = traffic.status;
  const turning = airTurning;
  return { enabled: t.enabled, air: { ...st.air, count: traffic.air.size, turning }, mil: { ...st.mil, count: traffic.mil.size }, sea: { ...st.sea, count: traffic.sea.size, classified: shipStatic.size } };
}
// What the public map's legend needs: on or off, how many, which feed, when it last worked. Upstream errors (an HTTP
// status, a rate-limit message), remaining credits and account details stay on the admin page.
export function publicTrafficStatus(s = trafficStatus()) {
  const one = (f, extra = {}) => ({ enabled: f.enabled, count: f.count, source: f.source, lastOk: f.lastOk, lastError: f.lastError ? 'The feed is unavailable right now' : null, ...extra });
  return { enabled: s.enabled, air: one(s.air, { turning: s.air.turning }), mil: one(s.mil), sea: one(s.sea) };
}

export function startTraffic() {
  if (!t.enabled) { log('disabled (TRAFFIC=false)'); return; }
  log(`flights every ${t.flightsSeconds}s (${traffic.status.air.auth ? 'OpenSky account' : 'OpenSky anonymous'}), military every ${t.milSeconds}s, AIS ${t.aisKey ? 'on' : 'off (no AISSTREAM_API_KEY)'}`);
  loadShipStatic();
  pollOpenSky(); setInterval(pollOpenSky, t.flightsSeconds * 1000).unref();
  pollMil(); setInterval(pollMil, t.milSeconds * 1000).unref();
  connectAis();
  setInterval(() => { expire(traffic.sea, 3 * 3600_000); if (shipStatic.size > 400_000) shipStatic.clear(); }, 10 * 60_000).unref();
  setInterval(saveShipStatic, 5 * 60_000).unref();
}
