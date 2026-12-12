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
  if (Array.isArray(raw)) { notes = raw; save().catch(() => {}); console.log('[notes] encrypted the notes file'); return notes; } // older plain file
  try { return (notes = openNotes(raw)); } catch (e) {
    if (e.status) throw e;
    console.warn(`[notes] data/notes.json cannot be decrypted: ${e.message}`);
    throw fail(500, 'The notes cannot be decrypted');
  }
}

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
  return out;
}
// Pinned first, then the most recently edited.
export const sortNotes = (list) => list.slice().sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));

// The first work board (2026-12-12) kept its cards inside the notes: column, rank, due and doneAt on each note. The
// board has its own store now (board.js). These fields are never shown; the board takes over the notes that had a
// board state of their own (moved out of the backlog or given a due date), then forgetBoardFields removes them.
const BOARD_FIELDS = ['column', 'rank', 'due', 'doneAt'];
const view = (n) => { if (!BOARD_FIELDS.some((k) => k in n)) return n; const out = { ...n }; for (const k of BOARD_FIELDS) delete out[k]; return out; };
export function legacyBoardState() {
  return load().filter((n) => (n.column && n.column !== 'backlog') || n.due).map((n) => ({ noteId: n.id, title: n.title, body: n.body, column: n.column || 'backlog', due: n.due || null, rank: n.rank, doneAt: n.doneAt || null }));
}
export async function forgetBoardFields() {
  const list = load(); let changed = 0;
  for (const n of list) for (const k of BOARD_FIELDS) if (k in n) { delete n[k]; changed = 1; }
  if (changed) await save();
  return Boolean(changed);
}
// A note's text, for the board when a note is put on it (the card gets its own copy).
export function noteById(id) { const n = load().find((x) => x.id === id); return n ? view(n) : null; }

export function listNotes() { return sortNotes(load()).map(view); }
export async function createNote(input) {
  const list = load();
  if (list.length >= LIMITS.notes) throw fail(409, `There is room for ${LIMITS.notes} notes; delete one first`);
  const now = new Date().toISOString();
  const note = { id: crypto.randomBytes(9).toString('base64url'), title: '', body: '', pinned: false, ...cleanNote(input), createdAt: now, updatedAt: now };
  list.push(note);
  try { await save(); } catch (e) { const i = list.indexOf(note); if (i >= 0) list.splice(i, 1); throw e; }
  return view(note);
}
export async function updateNote(id, input) {
  const note = load().find((n) => n.id === id);
  if (!note) throw fail(404, 'That note no longer exists');
  const patch = cleanNote(input), edited = (patch.title !== undefined && patch.title !== note.title) || (patch.body !== undefined && patch.body !== note.body);
  const before = { ...note };
  Object.assign(note, patch); if (edited) note.updatedAt = new Date().toISOString(); // pinning does not reorder by time
  try { await save(); } catch (e) { Object.assign(note, before); throw e; }
  return view(note);
}
export async function deleteNote(id) {
  const list = load(), i = list.findIndex((n) => n.id === id);
  if (i < 0) throw fail(404, 'That note no longer exists');
  const [gone] = list.splice(i, 1);
  try { await save(); } catch (e) { list.splice(Math.min(i, list.length), 0, gone); throw e; }
}
