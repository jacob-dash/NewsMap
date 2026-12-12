// Routes for the morning brief and the figure release list.
import { requireAuth, isAuthed } from '../auth.js';
import { notesKeyOk } from '../notes-key.js';
import { requirePrivate } from '../local-key.js';
import { rateLimit, publicView } from '../security.js';
import { getDigest, generateDigest, autoDigest } from '../digest.js';
import { getFigures, refreshFigures, setFigureUser, figuresStatus } from '../figures.js';
import { listNotes, createNote, updateNote, deleteNote } from '../notes.js';
import { board, addTask, updateTask, completeTask, deleteTask } from '../board.js';
import { getNetguard } from '../netguard.js';

export function extraRoutes(app) {
  // The brief summarises public events, so reading it is public. Writing one spends tokens: signed-in only.
  app.get('/api/digest', (req, res) => res.json(isAuthed(req) ? getDigest() : publicView(getDigest())));
  // { auto: true } is the open panel's timer: it writes only when the brief is old enough (digest.js autoDigest) and
  // otherwise answers with the brief there is, so it is not counted against the hand-pressed button's limit.
  const digestErr = (res, e) => res.status(e.status >= 400 && e.status < 600 ? e.status : 502).json({ error: e.message });
  const autoRefresh = (req, res, next) => (req.body?.auto === true ? autoDigest().then(() => res.json(getDigest())).catch((e) => digestErr(res, e)) : next());
  app.post('/api/digest/refresh', requireAuth, autoRefresh, rateLimit('digest', 3, 10 * 60_000), (_req, res) => {
    generateDigest().then(() => res.json(getDigest())).catch((e) => digestErr(res, e));
  });
  // A personal collection: signed-in only, both ways. The username is set from the admin page.
  const figErr = (res, e) => res.status(e.status >= 400 && e.status < 500 ? e.status : 502).json({ error: e.message });
  app.post('/api/figures/settings', requireAuth, (req, res) => { setFigureUser(req.body?.user).then((s) => res.json(s)).catch((e) => figErr(res, e)); });
  app.post('/api/figures/refresh', requireAuth, rateLimit('figures-refresh', 6, 10 * 60_000), (_req, res) => { refreshFigures().catch(() => {}); res.json(figuresStatus()); });
  app.get('/api/figures', requireAuth, (_req, res) => res.json(getFigures()));
  // PC alerts and private repository findings share this signed-in, read-only route.
  app.get('/api/netguard', requireAuth, (_req, res) => { getNetguard().then((s) => res.json(s)).catch(() => res.status(502).json({ error: 'The firewall could not be read' })); });
  // Notes are private: every route needs a session. Saving is frequent (the editor saves as you type), so the limit is loose.
  const noteErr = (res, e) => res.status(e.status >= 400 && e.status < 500 ? e.status : 500).json({ error: e.status ? e.message : 'The note could not be saved' });
  const writes = rateLimit('notes-write', 600, 10 * 60_000);
  const saveNote = (req, res) => { updateNote(String(req.params.id), req.body).then((n) => res.json(n)).catch((e) => noteErr(res, e)); };
  // Listing and adding also take Nova's notes key (notes-key.js); editing and deleting need the user's session. On this PC
  // that means its per-boot key too (local-key.js), so a plain local request reads no notes.
  const signedInOrNova = (req, res, next) => (notesKeyOk(req) ? next() : requirePrivate(req, res, next));
  app.get('/api/notes', signedInOrNova, (_req, res) => res.json({ notes: listNotes() }));
  app.post('/api/notes', signedInOrNova, writes, (req, res) => { createNote(req.body).then((n) => res.status(201).json(n)).catch((e) => noteErr(res, e)); });
  app.put('/api/notes/:id', requirePrivate, writes, saveNote);
  app.post('/api/notes/:id/save', requirePrivate, writes, saveNote); // the same save for navigator.sendBeacon, which can only POST
  app.delete('/api/notes/:id', requirePrivate, writes, (req, res) => { deleteNote(String(req.params.id)).then(() => res.status(204).end()).catch((e) => noteErr(res, e)); });
  // The work board (board.js): its own cards. Reading, adding and completing also take Nova's notes key (README "Work
  // board"); editing, moving and deleting a card need the user's session, like editing a note. Never open to visitors.
  const boardErr = (res, e) => res.status(e.status >= 400 && e.status < 500 ? e.status : e.status === 503 ? 503 : 500).json({ error: e.status ? e.message : 'The board could not be read or saved' });
  app.get('/api/board', signedInOrNova, (_req, res) => { try { res.json(board()); } catch (e) { boardErr(res, e); } });
  app.post('/api/board/tasks', signedInOrNova, writes, (req, res) => { addTask(req.body).then((t) => res.status(201).json(t)).catch((e) => boardErr(res, e)); });
  app.post('/api/board/tasks/:id/complete', signedInOrNova, writes, (req, res) => { completeTask(String(req.params.id)).then((t) => res.json(t)).catch((e) => boardErr(res, e)); });
  app.put('/api/board/tasks/:id', requirePrivate, writes, (req, res) => { updateTask(String(req.params.id), req.body).then((t) => res.json(t)).catch((e) => boardErr(res, e)); });
  app.delete('/api/board/tasks/:id', requirePrivate, writes, (req, res) => { deleteTask(String(req.params.id)).then(() => res.status(204).end()).catch((e) => boardErr(res, e)); });
}
