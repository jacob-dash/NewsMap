// Routes for the morning brief and the figure release list.
import { requireAuth, isAuthed } from '../auth.js';
import { notesKeyOk } from '../notes-key.js';
import { requirePrivate } from '../local-key.js';
import { rateLimit, publicView } from '../security.js';
import { getDigest, generateDigest, autoDigest } from '../digest.js';
import { getFigures, refreshFigures, setFigureUser, figuresStatus } from '../figures.js';
import { listNotes, createNote, updateNote, deleteNote } from '../notes.js';
import { board, addTask, updateTask, editTask, completeTask, removeTask, deleteTask } from '../board.js';
import { getNetguard } from '../netguard.js';
import { claudeTarget, sendToClaude } from '../board-claude.js';
import { reportRequest } from '../pg/errors.js';
import { config } from '../config.js';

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
  const noteErr = (res, e) => {
    if (!e.status) reportRequest(e, res.req);
    res.status(e.status >= 400 && e.status < 500 ? e.status : 500).json({ error: e.status ? e.message : 'The note could not be saved' });
  };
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
  // The work board (board.js): its own cards. Reading, adding, completing, the narrow edit (column, title, details,
  // due date) and the remove that must name the card's title also take Nova's notes key (README "Work board"); the
  // full edit (rank) and the plain DELETE need the user's session, like editing a note. Never open to visitors.
  const boardErr = (res, e) => {
    if (!e.status) reportRequest(e, res.req);
    res.status(e.status >= 400 && e.status < 500 ? e.status : e.status === 503 ? 503 : 500).json({ error: e.status ? e.message : 'The board could not be read or saved' });
  };
  // Each card carries what "Send to Claude" would use (board-claude.js), so its menu can name the model before the click.
  const withClaude = (t) => ({ ...t, claude: claudeTarget(t) });
  app.get('/api/board', signedInOrNova, (_req, res) => { try { const b = board(); res.json({ ...b, tasks: b.tasks.map(withClaude) }); } catch (e) { boardErr(res, e); } });
  app.post('/api/board/tasks', signedInOrNova, writes, (req, res) => { addTask(req.body).then((t) => res.status(201).json(withClaude(t))).catch((e) => boardErr(res, e)); });
  app.post('/api/board/tasks/:id/complete', signedInOrNova, writes, (req, res) => { completeTask(String(req.params.id)).then((t) => res.json(t)).catch((e) => boardErr(res, e)); });
  app.post('/api/board/tasks/:id/edit', signedInOrNova, writes, (req, res) => { editTask(String(req.params.id), req.body).then((t) => res.json(withClaude(t))).catch((e) => boardErr(res, e)); });
  app.post('/api/board/tasks/:id/remove', signedInOrNova, writes, (req, res) => { removeTask(String(req.params.id), req.body).then((t) => res.json(t)).catch((e) => boardErr(res, e)); });
  app.put('/api/board/tasks/:id', requirePrivate, writes, (req, res) => { updateTask(String(req.params.id), req.body).then((t) => res.json(withClaude(t))).catch((e) => boardErr(res, e)); });
  app.delete('/api/board/tasks/:id', requirePrivate, writes, (req, res) => { deleteTask(String(req.params.id)).then(() => res.status(204).end()).catch((e) => boardErr(res, e)); });
  // Send to Claude: the card goes to Nova, who starts a T3 Code thread with it. The user's session only (never Nova's key),
  // and only with `confirmed: true`, which the menu sends after its second click, so no stray call starts a thread.
  const sends = rateLimit('board-claude', 20, 10 * 60_000);
  app.post('/api/board/tasks/:id/claude', requirePrivate, sends, (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!config.nova.dir) return res.status(503).json({ error: 'Nova is not configured.' });
    if (req.body?.confirmed !== true) return res.status(428).json({ error: 'Confirm the send first.' });
    let card;
    try { card = board().tasks.find((t) => t.id === String(req.params.id)); } catch (e) { return boardErr(res, e); }
    if (!card) return res.status(404).json({ error: 'That card no longer exists' });
    sendToClaude(card).then((r) => res.json(r)).catch((e) => res.status(e.status || 502).json({ error: e.message }));
  });
}
