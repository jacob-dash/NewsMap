// Desktop panel: the helpers in DESKTOP_DIR and the Stream Wall's control page. All of it is about this PC, so every
// route needs a session, and none of it appears on the public event stream.
import { config } from '../config.js';
import { isAuthed, requireAuth } from '../auth.js';
import { rateLimit } from '../security.js';
import { getDesktop, setDesktop, proxyWall } from '../desktop.js';

export function desktopRoutes(app) {
  if (!config.desktop.dir) return;
  app.get('/api/desktop', requireAuth, (_req, res) => { getDesktop().then((s) => res.json(s)).catch(() => res.status(502).json({ error: 'The desktop tools could not be read' })); });
  app.post('/api/desktop/:id/:verb', requireAuth, rateLimit('desktop', 30), (req, res) => {
    setDesktop(String(req.params.id), String(req.params.verb)).then(() => getDesktop()).then((s) => res.json(s))
      .catch((e) => res.status(e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.status ? e.message : 'That did not work' }));
  });
  const writes = rateLimit('streamwall-write', 240);
  app.use('/streamwall', (req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    if (!isAuthed(req)) {
      res.set('Cache-Control', 'no-store');
      if (req.method === 'GET' && req.accepts(['json', 'html']) === 'html') return res.redirect(`/admin?next=${encodeURIComponent(req.originalUrl)}`);
      return res.status(401).json({ error: 'login required' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return writes(req, res, next);
    next();
  }, proxyWall);
}
