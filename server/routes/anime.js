// Anime routes: the AniList calendar, the connected account's list, and watch detection. No Claude tokens involved.
import { config } from '../config.js';
import { requireAuth, isAuthed, ownProgram } from '../auth.js';
import { rateLimit, allowAttempt } from '../security.js';
import { getSchedule, getMedia, searchAnime, accountInfo, getLists, getSeason, getStats, saveEntry, removeEntry, markWatched, getWatching, getArtSources, disconnect as animeDisconnect, connectStart, connectCallback } from '../anime.js';
import { nowPayload, skipCurrent, addCurrent, testTitle } from '../watch.js';

export function animeRoutes(app) {
  // AniList (anime calendar): /auth/anilist -> anilist.co -> /auth/callback (the redirect URL registered with the client).
  app.get('/auth/anilist', requireAuth, connectStart);
  app.get('/auth/callback', requireAuth, connectCallback);
  // Anime calendar (AniList). The week's schedule and the connected account's list; no Claude tokens involved.
  const animeErr = (res, e) => res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 502).json({ error: e.message });
  // What a visitor who is not signed in gets from the AniList lookups:
  //  - one budget shared by all of them. Every uncached lookup is a call to AniList on this server's own allowance
  //    (about 90 a minute), which the schedule refresh and the owner's list need too;
  //  - no adult titles. Those are part of the owner's calendar, not of the public site;
  //  - a plain error, not AniList's own message.
  const visitor = (req, res, next) => {
    if (isAuthed(req)) return next();
    if (!allowAttempt('anilist-visitors', 40, 60_000)) return res.set('Retry-After', '60').status(429).json({ error: 'The anime lookup is busy. Try again in a minute.' });
    req.visitor = true; next();
  };
  const lookupErr = (req, res, e) => (req.visitor ? res.status(e.status === 400 || e.status === 404 ? e.status : 502).json({ error: e.status === 400 ? 'Invalid request' : 'AniList could not be reached' }) : animeErr(res, e));
  const noAdult = (req, list) => (req.visitor ? list.filter((m) => !m.adult) : list);
  // The MyFigureCollection username names the owner, so it goes to signed-in pages only.
  // The whole week's schedule is a large answer, so it has its own per-client budget.
  app.get('/api/anime/schedule', rateLimit('anime-schedule', 30), (req, res) => {
    const authed = isAuthed(req), s = getSchedule();
    res.json({ ...s, ...(authed ? {} : { items: s.items.filter((i) => !i.adult), error: s.error ? 'unavailable' : null }), adult: authed && config.anime.adult, mfc: authed ? config.mfc.user : '', account: authed ? accountInfo() : { connected: false, configured: true, loginRequired: true }, now: new Date().toISOString() });
  });
  // A connected AniList account and screen/window titles are private, including all mutations.
  app.use(['/api/anime/me', '/api/anime/list', '/api/anime/entry', '/api/anime/disconnect', '/api/anime/now', '/api/anime/stats', '/api/anime/watching', '/api/anime/watched'], requireAuth);
  // Programs on this PC (AnimeViewer, Nova) ask through here for every visitor of theirs; the AniList gate in anime.js
  // already paces the real requests, so they are not held to one browser's budget.
  const animeLimit = rateLimit('anime', 90);
  app.use('/api/anime', (req, res, next) => (ownProgram(req) ? next() : animeLimit(req, res, next)));
  app.get('/api/anime/media/:id', visitor, (req, res) => { const id = Number(req.params.id); if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' }); getMedia(id).then((m) => (req.visitor && m?.adult ? res.status(404).json({ error: 'Not found' }) : res.json(m))).catch((e) => lookupErr(req, res, e)); });
  app.get('/api/anime/search', visitor, (req, res) => { const q = String(req.query.q || '').trim().slice(0, 100); if (q.length < 2) return res.json({ results: [] }); const n = Math.min(20, Math.max(1, Number(req.query.n) || 12)); searchAnime(q).then((results) => res.json({ results: noAdult(req, results).slice(0, n) })).catch((e) => lookupErr(req, res, e)); });
  app.get('/api/anime/season', visitor, (req, res) => getSeason(String(req.query.season || '').toUpperCase(), Number(req.query.year)).then((items) => res.json({ items: noAdult(req, items) })).catch((e) => lookupErr(req, res, e)));
  app.get('/api/anime/art', visitor, (req, res) => { const ids = String(req.query.ids || '').split(',').map(Number).filter((i) => Number.isInteger(i) && i > 0).slice(0, 50); if (!ids.length) return res.json({}); getArtSources(ids).then((a) => res.json(a)).catch((e) => lookupErr(req, res, e)); });
  // AnimeViewer's Continue row and its player's "episode watched" (anime.js markWatched, shared with the watch detector).
  app.get('/api/anime/watching', (req, res) => getWatching({ force: req.query.refresh === '1' }).then((w) => res.json(w)).catch((e) => animeErr(res, e)));
  app.post('/api/anime/watched', (req, res) => markWatched(Number(req.body?.mediaId), req.body?.episode).then((r) => res.json(r)).catch((e) => animeErr(res, e)));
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
  // Watch detection: what is on screen right now, and the two buttons on the calendar's bar.
  app.get('/api/anime/now', (_req, res) => res.json(nowPayload()));
  app.post('/api/anime/now/skip', (_req, res) => res.json(skipCurrent()));
  app.post('/api/anime/now/add', (_req, res) => addCurrent().then((p) => res.json(p)).catch((e) => animeErr(res, e)));
  app.post('/api/anime/now/test', (req, res) => testTitle(String(req.body?.title || '').slice(0, 300), String(req.body?.app || 'librewolf'), { simulate: Boolean(req.body?.simulate), url: String(req.body?.url || '').slice(0, 500) }).then((r) => res.json(r)).catch((e) => animeErr(res, e)));
}
