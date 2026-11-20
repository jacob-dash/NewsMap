// Extra sources for the Stream Wall. The wall finds its own streams by searching YouTube; this hands it two more
// kinds that only NewsMap knows about, and the wall treats them like any other candidate:
//   - a public camera a short walk from a severe event that is on the map right now;
//   - the webcast of a rocket launch that is about to lift off.
// The list is replaced on every round, so a camera leaves the wall once its event has gone quiet. No tokens.
import http from 'node:http';
import { config } from './config.js';
import { store } from './store.js';
import { camerasNear, liveLaunches } from './context.js';

const d = config.desktop, c = config.context;
const state = { enabled: false, offered: 0, cameras: 0, launches: 0, lastOk: null, lastError: null };

const post = (body) => new Promise((resolve, reject) => {
  const data = Buffer.from(JSON.stringify(body));
  const req = http.request({ host: '127.0.0.1', port: d.wallPort, method: 'POST', path: '/api/action', timeout: 4000, headers: { host: `localhost:${d.wallPort}`, 'content-type': 'application/json', 'content-length': data.length } }, (r) => {
    r.resume(); r.on('end', () => (r.statusCode === 200 ? resolve() : reject(new Error(`wall answered ${r.statusCode}`))));
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', reject);
  req.end(data);
});

export function wallOffers(now = Date.now()) {
  const items = [], used = new Set();
  for (const l of liveLaunches()) {
    const t = Date.parse(l.net);
    if (!l.video || !(l.live || (now >= t - 30 * 60_000 && now <= t + 45 * 60_000))) continue;
    items.push({ kind: 'youtube', id: l.video, url: `https://www.youtube.com/watch?v=${l.video}`, title: `Launch: ${l.name}`, channel: l.provider || 'Launch webcast', place: l.pad, why: 'Rocket launch webcast, lift-off is close' });
  }
  const events = store.listEvents(3).filter((e) => e.severity >= c.wallSeverity && e.precision === 'city' && e.lat != null)
    .sort((a, b) => (b.severity - a.severity) || (Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate)));
  for (const e of events) {
    if (items.length >= 10) break;
    const hit = camerasNear(e.lat, e.lon, 6, 4).find((x) => !used.has(x.cam.id)); if (!hit) continue;
    used.add(hit.cam.id);
    const km = hit.km < 1 ? 'under 1 km' : `${Math.round(hit.km)} km`;
    items.push({ kind: 'camera', id: hit.cam.id, url: hit.cam.image, image: hit.cam.image, video: hit.cam.video || '', every: hit.cam.every, title: `${hit.cam.name} · ${e.headline}`.slice(0, 190),
      channel: `${hit.cam.by} camera`, place: hit.cam.place, why: `Public camera ${km} from: ${e.headline}`.slice(0, 160) });
  }
  return items;
}

async function round() {
  try {
    const items = wallOffers();
    await post({ do: 'offer', items, cameras: c.wallCameras });
    Object.assign(state, { offered: items.length, cameras: items.filter((x) => x.kind === 'camera').length, launches: items.filter((x) => x.kind === 'youtube').length, lastOk: new Date().toISOString(), lastError: null });
  } catch (e) { state.lastError = String(e?.message || e).slice(0, 120); } // the wall is simply not running most of the time this fails
}

export const wallFeedStatus = () => ({ ...state });
export function startWallFeed() {
  state.enabled = Boolean(d.dir && c.enabled && c.wallSources);
  if (!state.enabled) return;
  setTimeout(round, 90_000).unref();
  setInterval(round, 2 * 60_000).unref();
}
