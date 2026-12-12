// The owner's schedule: the calendar and reminders Nova's morning brief is built from, read through her local API.
// The calendar is read-only everywhere (Nova reads it from the mail program's database; nothing here or there can add
// an event to it). What can be written is one of Nova's own reminders, and only by a Nova that offers it: her
// schedule answer says so in `writes.reminders`, which the page follows.
import { requireAuth } from '../auth.js';
import { rateLimit } from '../security.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

const DOWN = 'Nova’s schedule is unavailable. Check that Nova is running, then retry.';
const validDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;

async function nova(pathname, { method = 'GET', query, body } = {}) {
  const cfg = JSON.parse(await fs.readFile(path.join(config.nova.dir, 'config.json'), 'utf8'));
  const base = `http://127.0.0.1:${Number(cfg.port) || 8777}`;
  const url = new URL(base + pathname);
  for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
  // Nova's /api wants her local key, rewritten at each of her starts (waifu/app/local_token.py).
  const token = (await fs.readFile(path.join(process.env.LOCALAPPDATA || '', 'waifu', 'nova-local.token'), 'utf8').catch(() => '')).trim();
  const headers = { ...(token ? { 'X-Nova-Token': token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) };
  const r = await fetch(url, { method, signal: AbortSignal.timeout(20000), redirect: 'error', headers, body: body ? JSON.stringify(body) : undefined });
  return { base, status: r.status, ok: r.ok, json: await r.json().catch(() => null) };
}

// A write Nova answered: her own refusal (a time that has passed, an unknown id) is passed on in her words; a Nova
// without the route (started before she had it) is said plainly instead of looking like a success.
function passOn(res, r, done) {
  if (r.ok) return res.json(done);
  if (r.status === 400 || (r.status === 404 && r.json?.error)) return res.status(r.status === 404 ? 404 : 400).json({ error: String(r.json?.error || 'Nova refused that reminder.').slice(0, 300) });
  if (r.status === 404 || r.status === 405) return res.status(501).json({ error: 'This Nova cannot take reminders from NewsMap yet. She can after her next restart.' });
  return res.status(503).json({ error: DOWN });
}

export function scheduleRoutes(app) {
  app.get('/api/schedule', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!config.nova.dir) return res.status(503).json({ error: 'Nova is not configured. The schedule uses the same sources as her morning brief.' });
    const start = String(req.query.start || '');
    if (!validDay(start)) return res.status(400).json({ error: 'Choose a valid start date.' });
    try {
      const r = await nova('/api/schedule', { query: { start, days: '42' } });
      if (!r.ok || !r.json) throw new Error('unavailable');
      res.json({ ...r.json, briefUrl: `${r.base}/brief` });
    } catch { res.status(503).json({ error: DOWN }); }
  });

  // Adding and removing a reminder. The page asks the owner first and says so with `confirmed: true`; a request
  // without it changes nothing, so no stray or replayed call can add or remove one unasked.
  const writes = rateLimit('schedule-write', 30, 10 * 60_000);
  const guard = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!config.nova.dir) return res.status(503).json({ error: 'Nova is not configured.' });
    if (req.body?.confirmed !== true) return res.status(428).json({ error: 'Confirm the change first.' });
    next();
  };
  app.post('/api/schedule/reminders', requireAuth, writes, guard, async (req, res) => {
    const text = String(req.body.text ?? '').replace(/\s+/g, ' ').trim();
    const date = String(req.body.date ?? ''), time = String(req.body.time ?? ''), repeat = String(req.body.repeat ?? '');
    if (!text || text.length > 300) return res.status(400).json({ error: 'Give the reminder some text (300 characters at most).' });
    if (!validDay(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return res.status(400).json({ error: 'Choose a valid date and time.' });
    if (!['', 'hourly', 'daily', 'weekly'].includes(repeat)) return res.status(400).json({ error: 'Repeat must be hourly, daily, weekly or nothing.' });
    try { passOn(res, await nova('/api/schedule/reminders', { method: 'POST', body: { text, at: `${date} ${time}`, repeat } }), { ok: true }); }
    catch { res.status(503).json({ error: DOWN }); }
  });
  app.delete('/api/schedule/reminders/:id', requireAuth, writes, guard, async (req, res) => {
    const id = String(req.params.id);
    if (!/^\d{1,9}$/.test(id)) return res.status(400).json({ error: 'Unknown reminder.' });
    try { passOn(res, await nova(`/api/schedule/reminders/${id}`, { method: 'DELETE' }), { ok: true }); }
    catch { res.status(503).json({ error: DOWN }); }
  });
}
