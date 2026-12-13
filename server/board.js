// The work board: its own cards, separate from the notes (public/board.js shows it; README "Work board").
// A card can be made on the board, by Nova (/api/board/tasks with her notes key), or from a note the user puts on the
// board: then it gets its own copy of the note's title and text and remembers the note's id (noteId), so the notes
// panel can show which notes are on the board and take one off again. Editing either one does not change the other.
// Stored like the notes: kv row 'doc:board.json', sealed with the notes key (AES-256-GCM), which stays on this PC.
import crypto from 'node:crypto';
import { readDoc, writeDoc } from './pg/ready.js';
import { sealNotes, openNotes, legacyBoardState, forgetBoardFields, noteById } from './notes.js';

export const COLUMNS = [{ id: 'backlog', name: 'Backlog' }, { id: 'todo', name: 'To Do' }, { id: 'inprogress', name: 'In Progress' }, { id: 'done', name: 'Done' }];
export const LIMITS = { cards: 1000, title: 200, body: 20_000 };
const COLUMN_IDS = new Set(COLUMNS.map((c) => c.id));
const fail = (status, message) => Object.assign(new Error(message), { status });

// 'To Do', 'to-do', 'In progress', 'doing' and the like all name a column; anything else is an error.
export function columnId(v) {
  const k = String(v ?? '').toLowerCase().replace(/[^a-z]/g, '');
  const id = { doing: 'inprogress', progress: 'inprogress', wip: 'inprogress', complete: 'done', completed: 'done', finished: 'done' }[k] || k;
  return COLUMN_IDS.has(id) ? id : null;
}
// A due date is a calendar day, YYYY-MM-DD, that really exists. Empty or null clears it.
export function dueDate(v) {
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : undefined;
}
// Only the fields a client may set, each checked. Unknown fields are dropped; a wrong type is an error.
export function cleanCard(input) {
  const out = {};
  if (input?.title !== undefined) { if (typeof input.title !== 'string') throw fail(400, 'title must be text'); out.title = input.title.replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.title); }
  if (input?.body !== undefined) { if (typeof input.body !== 'string') throw fail(400, 'body must be text'); if (input.body.length > LIMITS.body) throw fail(413, 'that card is too long'); out.body = input.body.replace(/\r\n/g, '\n'); }
  if (input?.column !== undefined) { out.column = columnId(input.column); if (!out.column) throw fail(400, `column must be one of: ${COLUMNS.map((c) => c.name).join(', ')}`); }
  if (input?.due !== undefined) { out.due = dueDate(input.due); if (out.due === undefined) throw fail(400, 'due must be a date as YYYY-MM-DD, or empty'); }
  if (input?.rank !== undefined) { if (typeof input.rank !== 'number' || !Number.isFinite(input.rank)) throw fail(400, 'rank must be a number'); out.rank = input.rank; }
  return out;
}

let cards = null; // read on first use
const newId = () => crypto.randomBytes(9).toString('base64url');
const nextRank = (list, column) => list.reduce((m, c) => (c.column === column && c.rank > m ? c.rank : m), 0) + 1;
function load() {
  if (cards) return cards;
  let raw;
  try { raw = readDoc('board.json'); } catch (e) {
    if (e.code !== 'ENOENT') { console.warn(`[board] cannot be read: ${e.message}`); throw fail(500, 'The board cannot be read'); }
    return firstStart();
  }
  try { return (cards = openNotes(raw)); } catch (e) {
    if (e.status) throw e;
    console.warn(`[board] cannot be decrypted: ${e.message}`);
    throw fail(500, 'The board cannot be decrypted');
  }
}
// No board yet: take over the notes the first board had moved out of the backlog or dated (each keeps its column,
// order and due date, linked to its note), save, and only then drop those fields from the notes.
function firstStart() {
  let old = [];
  try { old = legacyBoardState(); } catch (e) { console.warn(`[board] could not read the notes for the first board: ${e.message}`); }
  const now = new Date().toISOString();
  cards = old.map((o, i) => ({ id: newId(), title: o.title || '', body: o.body || '', column: COLUMN_IDS.has(o.column) ? o.column : 'backlog', due: dueDate(o.due ?? null) ?? null, rank: Number.isFinite(o.rank) ? o.rank : i + 1, doneAt: o.doneAt, noteId: o.noteId, createdAt: now, updatedAt: now }));
  save().then(() => forgetBoardFields()).then((dropped) => { if (dropped) console.log(`[board] started its own store; ${cards.length} card(s) taken over from the notes`); })
    .catch((e) => console.warn(`[board] first save: ${e.message}`));
  return cards;
}

let writing = Promise.resolve();
function save() {
  const body = sealNotes(cards);
  const saved = writing.then(() => writeDoc('board.json', JSON.parse(body)));
  writing = saved.catch(() => {});
  return saved.catch((e) => { console.warn(`[board] cannot save: ${e.code || e.message}`); throw fail(503, 'The board could not be saved. Try again in a moment.'); });
}

export function board() { return { columns: COLUMNS, tasks: load().slice().sort((a, b) => a.rank - b.rank) }; }

// A new card. With noteId (the notes panel's "On board" button) the title and text are copied from that note, and a
// note is on the board at most once.
export async function addTask(input) {
  const list = load();
  if (list.length >= LIMITS.cards) throw fail(409, `There is room for ${LIMITS.cards} cards; delete one first`);
  const fields = cleanCard(input);
  let noteId = null;
  if (input?.noteId !== undefined && input.noteId !== null) {
    const note = typeof input.noteId === 'string' ? noteById(input.noteId) : null;
    if (!note) throw fail(404, 'That note no longer exists');
    const already = list.find((c) => c.noteId === note.id); if (already) return already;
    noteId = note.id;
    if (!fields.title) fields.title = (note.title || note.body.split('\n').find((l) => l.trim())?.replace(/^[☐☑]\s*/, '') || 'Untitled').trim().slice(0, LIMITS.title);
    if (fields.body === undefined) fields.body = note.body.slice(0, LIMITS.body);
  }
  if (!fields.title) throw fail(400, 'title is required');
  const column = fields.column || (noteId ? 'backlog' : 'todo'), now = new Date().toISOString();
  const card = { id: newId(), title: fields.title, body: fields.body || '', column, due: fields.due ?? null, rank: fields.rank ?? nextRank(list, column), doneAt: column === 'done' ? now : null, noteId, createdAt: now, updatedAt: now };
  list.push(card);
  try { await save(); } catch (e) { const i = list.indexOf(card); if (i >= 0) list.splice(i, 1); throw e; }
  return card;
}
export async function updateTask(id, input) {
  const card = load().find((c) => c.id === id);
  if (!card) throw fail(404, 'That card no longer exists');
  const patch = cleanCard(input), before = { ...card };
  if (patch.title === '' && !(patch.body ?? card.body).trim()) throw fail(400, 'title is required');
  Object.assign(card, patch);
  if (patch.column && patch.column !== before.column) {
    card.doneAt = patch.column === 'done' ? new Date().toISOString() : null;
    if (patch.rank === undefined) card.rank = nextRank(load().filter((c) => c !== card), patch.column);
  }
  if ((patch.title !== undefined && patch.title !== before.title) || (patch.body !== undefined && patch.body !== before.body)) card.updatedAt = new Date().toISOString();
  try { await save(); } catch (e) { Object.assign(card, before); throw e; }
  return card;
}
export const completeTask = (id) => updateTask(id, { column: 'done' });
// Nova's edit (POST /api/board/tasks/<id>/edit with her notes key): move a card to another column, or change its title,
// details (body) or due date. Only those four fields are taken; rank, noteId and anything else are dropped, and an edit
// never deletes. An edit with none of them is refused, so a stray call shows up as an error instead of a silent save.
export const NOVA_FIELDS = ['title', 'body', 'due', 'column'];
export function editTask(id, input) {
  const picked = {};
  for (const k of NOVA_FIELDS) if (input?.[k] !== undefined) picked[k] = input[k];
  if (!Object.keys(picked).length) return Promise.reject(fail(400, `nothing to change: send one of ${NOVA_FIELDS.join(', ')}`));
  if (typeof picked.title === 'string' && !picked.title.trim()) return Promise.reject(fail(400, 'title cannot be empty'));
  return updateTask(id, picked);
}
// Nova's remove (POST /api/board/tasks/<id>/remove with her notes key): deletes one card, and only when the body names
// that card's current title. A stray call, or one made from a stale read (the card was renamed since), is refused
// instead of deleting something. Answers with the card that was removed. A note the card came from is kept.
export async function removeTask(id, input) {
  const card = load().find((c) => c.id === id);
  if (!card) throw fail(404, 'That card no longer exists');
  const plain = (s) => s.replace(/\s+/g, ' ').trim();
  if (typeof input?.title !== 'string' || plain(input.title) !== plain(card.title)) throw fail(409, "title must be the card's current title; read the board again");
  await deleteTask(id);
  return card;
}
export async function deleteTask(id) {
  const list = load(), i = list.findIndex((c) => c.id === id);
  if (i < 0) throw fail(404, 'That card no longer exists');
  const [gone] = list.splice(i, 1);
  try { await save(); } catch (e) { list.splice(Math.min(i, list.length), 0, gone); throw e; }
}
