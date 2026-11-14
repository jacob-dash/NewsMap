// Map layer routes: live traffic, elections and happenings. Public, read-only, and off the Claude token path.
import { queryTraffic, trafficNear, trafficTrack } from '../traffic.js';
import { listElections, electionsStatus } from '../elections.js';
import { queryHappenings, cityHappenings } from '../happenings.js';

export function layerRoutes(app) {
  // Live traffic for the current viewport: ?bbox=west,south,east,north&kinds=air,mil,sea&limit=5000
  app.get('/api/traffic', (req, res) => {
    const bbox = String(req.query.bbox || '').split(',').map(Number);
    const kinds = String(req.query.kinds || '').split(',').filter((k) => ['air', 'mil', 'sea'].includes(k));
    res.json(queryTraffic({ bbox: bbox.length === 4 ? bbox : null, kinds, limit: req.query.limit, zoom: req.query.z === undefined ? null : Number(req.query.z) }));
  });
  app.get('/api/elections', (_req, res) => res.json({ elections: listElections(), status: electionsStatus(), now: new Date().toISOString() }));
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
    res.json(queryHappenings({ bbox: bbox.length === 4 && bbox.every(Number.isFinite) ? bbox : null, zoom: Number(req.query.zoom) || 2, kinds }));
  });
  app.get('/api/happenings/city', (req, res) => res.json(cityHappenings(String(req.query.key || ''), String(req.query.kinds || '').split(',').filter(Boolean))));
}
