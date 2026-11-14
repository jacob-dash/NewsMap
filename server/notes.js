// Personal notes: plain text kept in data/notes.json, reachable only when signed in. No Claude tokens.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';

const FILE = path.join(DATA_DIR, 'notes.json');
export const LIMITS = { notes: 500, title: 200, body: 100_000 };
let notes = [];
try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (Array.isArray(j)) notes = j; } catch { /* none yet */ }

// Writes are queued and go through a temp file, so a crash mid-write cannot leave half a file behind.
let writing = Promise.resolve();
function save() {
  writing = writing.then(async () => {
    await fs.promises.mkdir(DATA_DIR, { recursive: true });
    await fs.promises.writeFile(`${FILE}.tmp`, JSON.stringify(notes));
    await fs.promises.rename(`${FILE}.tmp`, FILE);
  }).catch((e) => console.warn(`[notes] cannot save: ${e.message}`));
  return writing;
}
const fail = (status, message) => Object.assign(new Error(message), { status });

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

export function listNotes() { return sortNotes(notes); }
export async function createNote(input) {
  if (notes.length >= LIMITS.notes) throw fail(409, `There is room for ${LIMITS.notes} notes; delete one first`);
  const now = new Date().toISOString();
  const note = { id: crypto.randomBytes(9).toString('base64url'), title: '', body: '', pinned: false, ...cleanNote(input), createdAt: now, updatedAt: now };
  notes.push(note); await save();
  return note;
}
export async function updateNote(id, input) {
  const note = notes.find((n) => n.id === id);
  if (!note) throw fail(404, 'That note no longer exists');
  const patch = cleanNote(input), edited = (patch.title !== undefined && patch.title !== note.title) || (patch.body !== undefined && patch.body !== note.body);
  Object.assign(note, patch); if (edited) note.updatedAt = new Date().toISOString(); // pinning does not reorder by time
  await save();
  return note;
}
export async function deleteNote(id) {
  const i = notes.findIndex((n) => n.id === id);
  if (i < 0) throw fail(404, 'That note no longer exists');
  notes.splice(i, 1); await save();
}
