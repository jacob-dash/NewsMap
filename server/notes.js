// Personal notes, reachable only when signed in. No Claude tokens.
// At rest data/notes.json is encrypted (AES-256-GCM). Its key is in data/notes.key, sealed with Windows DPAPI like the
// AniList token (see secret-store.js), so a copy of the data folder in a backup or a synced folder cannot be read on
// another machine or account. A file left by an older version in plain JSON is read once and saved encrypted.
// If the notes cannot be opened (a different account, a damaged file) nothing is overwritten: every route fails until
// that is sorted out.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';
import { readSecret, writeSecret } from './secret-store.js';
import { readDoc, writeDoc } from './pg/ready.js';

const KEY_FILE = path.join(DATA_DIR, 'notes.key');
export const LIMITS = { notes: 500, title: 200, body: 100_000 };
// The work board (public/board.js) shows the same notes as cards. Every note sits in one column; notes saved before
// the board existed have none and are put in the backlog the first time they are read (their text is not touched).
export const COLUMNS = [{ id: 'backlog', name: 'Backlog' }, { id: 'todo', name: 'To Do' }, { id: 'inprogress', name: 'In Progress' }, { id: 'done', name: 'Done' }];
const COLUMN_IDS = new Set(COLUMNS.map((c) => c.id));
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
const fail = (status, message) => Object.assign(new Error(message), { status });

let key = null;
function noteKey() {
  if (key) return key;
  const saved = readSecret(KEY_FILE);
  if (typeof saved === 'string' && /^[a-f0-9]{64}$/.test(saved)) return (key = Buffer.from(saved, 'hex'));
  // A key file that exists but cannot be opened must not be replaced: the notes sealed with it would be lost.
  if (fs.existsSync(KEY_FILE)) throw fail(500, 'The notes key cannot be opened by this Windows account');
  const fresh = crypto.randomBytes(32);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeSecret(KEY_FILE, fresh.toString('hex'));
  return (key = fresh);
}
export function sealNotes(list, k = noteKey()) {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(list), 'utf8'), cipher.final()]);
  return JSON.stringify({ v: 1, alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
}
export function openNotes(sealed, k = noteKey()) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  const list = JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8'));
  if (!Array.isArray(list)) throw new Error('not a note list');
  return list;
}

let notes = null; // read on first use, so importing this module touches neither the disk nor the key
function load() {
  if (notes) return notes;
  let raw;
  // The sealed notes are kv row 'doc:notes.json' in PostgreSQL (data/notes.json until 2026-12-09); the key that opens
  // them stays in data/notes.key on this PC, so a database dump holds no readable note.
  try { raw = readDoc('notes.json'); } catch (e) {
    if (e.code === 'ENOENT') return (notes = []);
    console.warn(`[notes] data/notes.json cannot be read: ${e.message}`);
    throw fail(500, 'The notes file cannot be read');
  }
  if (Array.isArray(raw)) { notes = raw; boardFields(notes); save().catch(() => {}); console.log('[notes] encrypted the notes file'); return notes; } // older plain file
  try { notes = openNotes(raw); } catch (e) {
    if (e.status) throw e;
    console.warn(`[notes] data/notes.json cannot be decrypted: ${e.message}`);
    throw fail(500, 'The notes cannot be decrypted');
  }
  const moved = boardFields(notes);
  if (moved) { console.log(`[notes] put ${moved} note(s) in the board's backlog`); save().catch(() => {}); } // a failed save is redone by the next one
  return notes;
}

// Gives every note the board's fields: notes from before the board go to the backlog, in the order the notes list
// showed them. Title, body, pin and times are left exactly as they were. Returns how many notes changed.
export function boardFields(list) {
  let changed = 0;
  sortNotes(list).forEach((n, i) => {
    if (n.column && COLUMN_IDS.has(n.column) && Number.isFinite(n.rank) && n.due !== undefined) return;
    if (!n.column || !COLUMN_IDS.has(n.column)) n.column = 'backlog';
    if (!Number.isFinite(n.rank)) n.rank = i + 1;
    if (n.due === undefined) n.due = null;
    changed += 1;
  });
  return changed;
}
const nextRank = (list, column) => list.reduce((m, n) => (n.column === column && n.rank > m ? n.rank : m), 0) + 1;

// Writes are queued and go through a temp file, so a crash mid-write cannot leave half a file behind.
let writing = Promise.resolve();
function save() {
  const body = sealNotes(notes);
  const saved = writing.then(() => writeDoc('notes.json', JSON.parse(body)));
  writing = saved.catch(() => {}); // the next save still runs
  // A save that failed is the caller's to know: it puts the note back as it was and the page says so.
  return saved.catch((e) => { console.warn(`[notes] cannot save: ${e.code || e.message}`); throw fail(503, 'The note could not be saved. Try again in a moment.'); });
}

// Only the fields a client may set, each checked. Unknown fields are dropped; a wrong type is an error.
export function cleanNote(input) {
  const out = {};
  if (input?.title !== undefined) { if (typeof input.title !== 'string') throw fail(400, 'title must be text'); out.title = input.title.replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.title); }
  if (input?.body !== undefined) { if (typeof input.body !== 'string') throw fail(400, 'body must be text'); if (input.body.length > LIMITS.body) throw fail(413, 'that note is too long'); out.body = input.body.replace(/\r\n/g, '\n'); }
  if (input?.pinned !== undefined) out.pinned = Boolean(input.pinned);
  if (input?.column !== undefined) { out.column = columnId(input.column); if (!out.column) throw fail(400, `column must be one of: ${COLUMNS.map((c) => c.name).join(', ')}`); }
  if (input?.due !== undefined) { out.due = dueDate(input.due); if (out.due === undefined) throw fail(400, 'due must be a date as YYYY-MM-DD, or empty'); }
  if (input?.rank !== undefined) { if (typeof input.rank !== 'number' || !Number.isFinite(input.rank)) throw fail(400, 'rank must be a number'); out.rank = input.rank; }
  return out;
}
// Pinned first, then the most recently edited.
export const sortNotes = (list) => list.slice().sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));

export function listNotes() { return sortNotes(load()); }
export async function createNote(input) {
  const list = load();
  if (list.length >= LIMITS.notes) throw fail(409, `There is room for ${LIMITS.notes} notes; delete one first`);
  const now = new Date().toISOString();
  const fields = cleanNote(input), column = fields.column || 'backlog';
  const note = { id: crypto.randomBytes(9).toString('base64url'), title: '', body: '', pinned: false, due: null, ...fields, column, rank: fields.rank ?? nextRank(list, column), doneAt: column === 'done' ? now : null, createdAt: now, updatedAt: now };
  list.push(note);
  try { await save(); } catch (e) { const i = list.indexOf(note); if (i >= 0) list.splice(i, 1); throw e; }
  return note;
}
export async function updateNote(id, input) {
  const note = load().find((n) => n.id === id);
  if (!note) throw fail(404, 'That note no longer exists');
  const patch = cleanNote(input), edited = (patch.title !== undefined && patch.title !== note.title) || (patch.body !== undefined && patch.body !== note.body);
  const before = { ...note };
  Object.assign(note, patch); if (edited) note.updatedAt = new Date().toISOString(); // pinning or moving a card does not reorder by time
  if (patch.column && patch.column !== before.column) {
    note.doneAt = patch.column === 'done' ? new Date().toISOString() : null;
    if (patch.rank === undefined) note.rank = nextRank(load().filter((n) => n !== note), patch.column);
  }
  try { await save(); } catch (e) { Object.assign(note, before); throw e; }
  return note;
}
export async function deleteNote(id) {
  const list = load(), i = list.findIndex((n) => n.id === id);
  if (i < 0) throw fail(404, 'That note no longer exists');
  const [gone] = list.splice(i, 1);
  try { await save(); } catch (e) { list.splice(Math.min(i, list.length), 0, gone); throw e; }
}

// ---- The work board, for the page and for Nova (README "Work board") ----
export function board() { return { columns: COLUMNS, tasks: load().slice().sort((a, b) => a.rank - b.rank) }; }
// A task is a note with a title. The column defaults to To Do.
export async function addTask(input) {
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  if (!title) throw fail(400, 'title is required');
  return createNote({ title, body: input.body ?? '', column: input.column ?? 'todo', ...(input.due !== undefined ? { due: input.due } : {}) });
}
export const completeTask = (id) => updateNote(id, { column: 'done' });
