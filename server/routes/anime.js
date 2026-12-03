// Anime routes: the AniList calendar, the connected account's list, and watch detection. No Claude tokens involved.
import { config } from '../config.js';
import { requireAuth, isAuthed } from '../auth.js';
import { rateLimit, isLocalRequest } from '../security.js';
import { getSchedule, getMedia, searchAnime, accountInfo, getLists, getSeason, getStats, saveEntry, removeEntry, disconnect as animeDisconnect, connectStart, connectCallback } from '../anime.js';
import { nowPayload, skipCurrent, addCurrent, testTitle } from '../watch.js';
import { openAnimdl, streamArgs } from '../animdl.js';

export function animeRoutes(app) {
  // AniList (anime calendar): /auth/anilist -> anilist.co -> /auth/callback (the redirect URL registered with the client).
  app.get('/auth/anilist', requireAuth, connectStart);
  app.get('/auth/callback', requireAuth, connectCallback);
  // Anime calendar (AniList). The week's schedule and the connected account's list; no Claude tokens involved.
  const animeErr = (res, e) => res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 502).json({ error: e.message });
  // The MyFigureCollection username names the owner, so it goes to signed-in pages only.
  // The whole week's schedule is a large answer, so it has its own per-client budget.
  app.get('/api/anime/schedule', rateLimit('anime-schedule', 30), (req, res) => res.json({ ...getSchedule(), adult: config.anime.adult, mfc: isAuthed(req) ? config.mfc.user : '', account: isAuthed(req) ? accountInfo() : { connected: false, configured: true, loginRequired: true }, now: new Date().toISOString() }));
  // A connected AniList account and screen/window titles are private, including all mutations.
  app.use(['/api/anime/me', '/api/anime/list', '/api/anime/entry', '/api/anime/disconnect', '/api/anime/now', '/api/anime/stats', '/api/anime/open'], requireAuth);
  app.use('/api/anime', rateLimit('anime', 90));
  app.get('/api/anime/media/:id', (req, res) => { const id = Number(req.params.id); if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' }); getMedia(id).then((m) => res.json(m)).catch((e) => animeErr(res, e)); });
  app.get('/api/anime/search', (req, res) => { const q = String(req.query.q || '').trim().slice(0, 100); if (q.length < 2) return res.json({ results: [] }); searchAnime(q).then((results) => res.json({ results })).catch((e) => animeErr(res, e)); });
  app.get('/api/anime/season', (req, res) => getSeason(String(req.query.season || '').toUpperCase(), Number(req.query.year)).then((items) => res.json({ items })).catch((e) => animeErr(res, e)));
  app.get('/api/anime/stats', (_req, res) => getStats().then((s) => res.json(s)).catch((e) => animeErr(res, e)));
  app.get('/api/anime/me', (_req, res) => res.json(accountInfo()));
  app.get('/api/anime/list', (req, res) => getLists({ force: req.query.refresh === '1' }).then((l) => res.json(l)).catch((e) => animeErr(res, e)));
  app.post('/api/anime/entry', (req, res) => {
    const b = req.body || {}, mediaId = Number(b.mediaId);
    if (!Number.isInteger(mediaId) || mediaId <= 0) return res.status(400).json({ error: 'mediaId required' });
    if (b.progress != null && (!Number.isSafeInteger(b.progress) || b.progress < 0 || b.progress > 100000)) return res.status(400).json({ error: 'Invalid episode progress' });
    saveEntry({ mediaId, status: b.status ? String(b.status) : undefined, progress: b.progress == null ? undefined : b.progress }).then((r) => res.json(r)).catch((e) => animeErr(res, e));
  });
  app.delete('/api/anime/entry/:id', (req, res) => { const id = Number(req.params.id); if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' }); removeEntry(id).then((r) => res.json(r)).catch((e) => animeErr(res, e)); });
  app.post('/api/anime/disconnect', (_req, res) => { animeDisconnect(); res.json({ ok: true }); });
  // Launch AnimDL only for an authenticated page on this PC, never through a tunnel or another device.
  app.post('/api/anime/open', (req, res) => {
    const b = req.body || {}, target = { id: Number(b.id), episode: b.episode == null ? 1 : Number(b.episode), title: String(b.title || '') };
    if (!isLocalRequest(req)) return res.status(403).json({ opened: false, error: 'Open NewsMap on this PC to use AnimDL' });
    try { streamArgs(target); } catch (e) { return res.status(400).json({ error: e.message }); }
    openAnimdl(target).then((r) => res.status(r.opened ? 200 : 503).json(r)).catch((e) => animeErr(res, e));
  });
  // Watch detection: what is on screen right now, and the two buttons on the calendar's bar.
  app.get('/api/anime/now', (_req, res) => res.json(nowPayload()));
  app.post('/api/anime/now/skip', (_req, res) => res.json(skipCurrent()));
  app.post('/api/anime/now/add', (_req, res) => addCurrent().then((p) => res.json(p)).catch((e) => animeErr(res, e)));
  app.post('/api/anime/now/test', (req, res) => testTitle(String(req.body?.title || '').slice(0, 300), String(req.body?.app || 'librewolf'), { simulate: Boolean(req.body?.simulate), url: String(req.body?.url || '').slice(0, 500) }).then((r) => res.json(r)).catch((e) => animeErr(res, e)));
}
