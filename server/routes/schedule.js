import { requireAuth } from '../auth.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

export function scheduleRoutes(app) {
  app.get('/api/schedule', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!config.nova.dir) return res.status(503).json({ error: 'Nova is not configured. The schedule uses the same sources as her morning brief.' });
    const start = String(req.query.start || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !Number.isFinite(Date.parse(start)) || new Date(start).toISOString().slice(0, 10) !== start) return res.status(400).json({ error: 'Choose a valid start date.' });
    try {
      const cfg = JSON.parse(await fs.readFile(path.join(config.nova.dir, 'config.json'), 'utf8'));
      const url = new URL(`http://127.0.0.1:${Number(cfg.port) || 8777}/api/schedule`);
      url.searchParams.set('start', start);
      url.searchParams.set('days', '42');
      const r = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: 'error' });
      if (!r.ok) throw new Error('unavailable');
      res.json({ ...await r.json(), briefUrl: `http://127.0.0.1:${Number(cfg.port) || 8777}/brief` });
    } catch { res.status(503).json({ error: 'Nova’s schedule is unavailable. Check that Nova is running, then retry.' }); }
  });
}
