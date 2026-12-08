// Map layer routes: live traffic, elections and happenings. Public, read-only, and off the Claude token path.
import { queryTraffic, trafficNear, trafficTrack, publicTrafficStatus } from '../traffic.js';
import { listElections, electionsStatus } from '../elections.js';
import { queryHappenings, cityHappenings } from '../happenings.js';
import { contextOverview, contextFires, contextCables, contextBases, contextCameras, contextNear, cameraImage } from '../context.js';
import { rateLimit, publicView } from '../security.js';
import { isAuthed } from '../auth.js';

export function layerRoutes(app) {
  // Live traffic for the current viewport: ?bbox=west,south,east,north&kinds=air,mil,sea&limit=5000
  // A big answer (hundreds of kB for the whole world), so it has its own per-client budget; feed errors and credits
  // only for signed-in users.
  app.get('/api/traffic', rateLimit('traffic', 90), (req, res) => {
    const bbox = String(req.query.bbox || '').split(',').map(Number);
    const kinds = String(req.query.kinds || '').split(',').filter((k) => ['air', 'mil', 'sea'].includes(k));
    const out = queryTraffic({ bbox: bbox.length === 4 ? bbox : null, kinds, limit: req.query.limit, zoom: req.query.z === undefined || !Number.isFinite(Number(req.query.z)) ? null : Math.max(0, Math.min(18, Number(req.query.z))) });
    res.json(isAuthed(req) ? out : { ...out, status: publicTrafficStatus(out.status) });
  });
  // Feed errors, call counts and the like are for signed-in users (publicView).
  const seen = (req, status) => (isAuthed(req) ? status : publicView(status));
  app.get('/api/elections', (req, res) => res.json({ elections: listElections(), status: seen(req, electionsStatus()), now: new Date().toISOString() }));
  app.get('/api/traffic/track', (req, res) => {
    const kind = String(req.query.kind || '');
    if (!['air', 'mil', 'sea'].includes(kind)) return res.status(400).json({ error: 'kind must be air, mil or sea' });
    res.json(trafficTrack(kind, req.query.id));
  });
  app.get('/api/traffic/near', (req, res) => {
    const lat = Number(req.query.lat), lon = Number(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return res.status(400).json({ error: 'lat and lon required' });
    res.json(trafficNear(lat, lon, Math.min(1000, Math.max(10, Number(req.query.km) || 150))));
  });
  // Happenings (concerts, nightlife, sports, festivals...) for the viewport: city bubbles below zoom 9, venues above.
  app.get('/api/happenings', (req, res) => {
    const bbox = String(req.query.bbox || '').split(',').map(Number);
    const kinds = String(req.query.kinds || '').split(',').filter(Boolean);
    const out = queryHappenings({ bbox: bbox.length === 4 && bbox.every(Number.isFinite) ? bbox : null, zoom: Number(req.query.zoom) || 2, kinds });
    res.json(out?.status ? { ...out, status: seen(req, out.status) } : out);
  });
  // Context layers (hazards, launches, chokepoints, GPS interference; fires, cables, military sites and cameras apart
  // because they are bigger or depend on the view).
  const box = (req) => { const b = String(req.query.bbox || '').split(',').map(Number); return b.length === 4 && b.every(Number.isFinite) ? b : null; };
  app.get('/api/context', (req, res) => { const o = contextOverview(); res.json({ ...o, status: seen(req, o.status) }); });
  app.get('/api/context/fires', (_req, res) => res.json(contextFires()));
  app.get('/api/context/cables', (_req, res) => res.set('Cache-Control', 'private, max-age=3600').json(contextCables()));
  app.get('/api/context/bases', (req, res) => { const b = box(req); res.json(b ? contextBases(b, Number(req.query.z) || 2) : { bases: [] }); });
  app.get('/api/context/cameras', (req, res) => { const b = box(req); res.json(b ? contextCameras(b) : { cameras: [] }); });
  app.get('/api/context/near', (req, res) => {
    const lat = Number(req.query.lat), lon = Number(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return res.status(400).json({ error: 'lat and lon required' });
    res.json(contextNear(lat, lon));
  });
  app.get('/api/context/camera', rateLimit('camera', 60), async (req, res) => {
    try {
      const shot = await cameraImage(String(req.query.id || '').slice(0, 80), req.query.kind === 'video' ? 'video' : 'image');
      if (!shot) return res.status(404).json({ error: 'unknown camera' });
      res.set({ 'Content-Type': shot.type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).send(shot.body);
    } catch { res.status(502).json({ error: 'camera did not answer' }); }
  });
  app.get('/api/happenings/city', (req, res) => { const out = cityHappenings(String(req.query.key || '').slice(0, 200), String(req.query.kinds || '').split(',').filter(Boolean)); res.json(out?.status ? { ...out, status: seen(req, out.status) } : out); });
}
