// Desktop panel: the helpers in DESKTOP_DIR and the control pages of the Stream Wall and the Market Wall. All of it is about this PC, so every
// route needs a session, and none of it appears on the public event stream.
import http from 'node:http';
import { config } from '../config.js';
import { searchCameras, cameraById } from '../context.js';
import { privateAccess, refusePrivate, requirePrivate } from '../local-key.js';
import { rateLimit } from '../security.js';
import { reportRequest } from '../pg/errors.js';
import { getDesktop, setDesktop, proxyWall, proxyMarket } from '../desktop.js';

export function desktopRoutes(app) {
  if (!config.desktop.dir) return;
  // On this PC these also need its per-boot key (local-key.js), so a plain local request starts nothing.
  app.get('/api/desktop', requirePrivate, (_req, res) => { getDesktop().then((s) => res.json(s)).catch(() => res.status(502).json({ error: 'The desktop tools could not be read' })); });
  app.post('/api/desktop/:id/:verb', requirePrivate, rateLimit('desktop', 30), (req, res) => {
    setDesktop(String(req.params.id), String(req.params.verb)).then(() => getDesktop()).then((s) => res.json(s))
      .catch((e) => {
        if (!e.status) reportRequest(e, req);
        res.status(e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.status ? e.message : 'That did not work' });
      });
  });
  const writes = rateLimit('streamwall-write', 240);
  const gate = (req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    // A page load from this PC gets in (and takes the key's cookie with it); everything else from this PC needs the key.
    if (!privateAccess(req, { pages: true })) {
      res.set('Cache-Control', 'no-store');
      if (req.method === 'GET' && req.accepts(['json', 'html']) === 'html') return res.redirect(`/admin?next=${encodeURIComponent(req.originalUrl)}`);
      return refusePrivate(req, res);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return writes(req, res, next);
    next();
  };
  // The camera picker on the wall's control page. The catalogue is NewsMap's, so these two are answered here; the
  // wall is only ever given a camera that is in it.
  app.get('/streamwall/api/cameras', gate, (req, res) => {
    res.set('Cache-Control', 'no-store').json(searchCameras(String(req.query.q || '').slice(0, 80), String(req.query.place || '').slice(0, 80), Math.max(0, Number(req.query.offset) || 0)));
  });
  app.post('/streamwall/api/camera', gate, (req, res) => {
    const cam = cameraById(String(req.body?.id || '').slice(0, 80));
    if (!cam) return res.status(404).json({ error: 'Unknown camera' });
    const body = Buffer.from(JSON.stringify({ do: 'set', slot: req.body.slot, camera: { id: cam.id, image: cam.image, video: cam.video || '', every: cam.every, title: `${cam.by} camera — ${cam.name}`, channel: `${cam.by} camera`, place: cam.place } }));
    const port = config.desktop.wallPort;
    const up = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/action', timeout: 8000, headers: { host: `localhost:${port}`, 'content-type': 'application/json', 'content-length': body.length } }, (r) => {
      res.status(r.statusCode).type('json'); r.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', () => { if (!res.headersSent) res.status(502).json({ error: 'The stream wall is not running' }); });
    up.end(body);
  });
  app.use('/streamwall', gate, proxyWall);
  app.use('/marketwall', gate, proxyMarket);
}
