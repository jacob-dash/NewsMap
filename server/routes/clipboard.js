import { requirePrivate } from '../local-key.js';
import { clipboardHistory, clipboardStatus, CLIP_TEXT_LIMIT } from '../clipboard.js';

export function clipboardRoutes(app) {
  // This PC also needs its per-boot key (local-key.js): any program could read the history otherwise.
  app.use('/api/clipboard', requirePrivate);
  app.get('/api/clipboard', (_req, res) => res.json({ entries: clipboardHistory.list(), ...clipboardStatus() }));
  app.post('/api/clipboard', (req, res) => {
    if (typeof req.body?.text !== 'string' || req.body.text.length > CLIP_TEXT_LIMIT) return res.status(400).json({ error: 'Use text up to 64,000 characters.' });
    clipboardHistory.add(req.body.text, req.body.source === 'Paste' ? 'Paste' : 'Copy');
    res.json({ ok: true });
  });
  app.put('/api/clipboard', (req, res) => {
    if (typeof req.body?.paused !== 'boolean') return res.status(400).json({ error: 'Paused must be true or false.' });
    clipboardHistory.setPaused(req.body.paused); res.json(clipboardStatus());
  });
  app.delete('/api/clipboard', (_req, res) => { clipboardHistory.clear(); res.json({ ok: true }); });
  app.delete('/api/clipboard/:id', (req, res) => { clipboardHistory.remove(req.params.id); res.json({ ok: true }); });
}
