// Nova's notes key. Nova (the AI companion on this PC) lists and adds notes for the user. She used to do that by
// signing her own session from NewsMap's .env, which made her a second way into the whole account. Now NewsMap gives
// her a key that does only this:
//   - GET /api/notes and POST /api/notes (list and add), and the work board's GET /api/board, POST /api/board/tasks
//     (add a card), POST /api/board/tasks/<id>/complete (move it to Done) and POST /api/board/tasks/<id>/edit (move
//     it to another column, or change its title, details or due date) and POST /api/board/tasks/<id>/remove (delete
//     that one card, only when the body names its current title). Not the full edit, not DELETE, no other route.
//   - Only from this PC: the socket and every forwarding header are loopback, the Host is localhost and no tunnel
//     header is present (security.js isLocalRequest), so the key is worthless through the Cloudflare tunnel or the LAN.
//   - Sent as "Authorization: Bearer <key>". The key lives in data/notes-api.key (made at startup, readable by this
//     Windows account only), outside .env. Deleting the file revokes it at once; NOVA_NOTES=false turns it off.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config } from './config.js';
import { isLocalRequest } from './security.js';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
let cached = { mtimeMs: -1, hash: null };

export function ensureNotesKey() {
  const { enabled, file } = config.notesKey;
  if (!enabled) return;
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${crypto.randomBytes(32).toString('hex')}
`, { mode: 0o600, flag: 'wx' });
  // On Windows the mode above does nothing: drop the inherited permissions and keep this account, SYSTEM and Administrators.
  if (process.platform === 'win32' && process.env.USERNAME) {
    execFile('icacls', [file, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:(R,W)`, '*S-1-5-18:(R)', '*S-1-5-32-544:(F)'], { windowsHide: true }, (e) => { if (e) console.warn(`[notes] could not restrict ${file}: ${e.message}`); });
  }
  console.log('[notes] made a new notes key for Nova (data/notes-api.key)');
}

// The key's hash, read again only when the file changes; null when there is none.
function keyHash() {
  if (!config.notesKey.enabled) return null;
  try {
    const st = fs.statSync(config.notesKey.file);
    if (st.mtimeMs !== cached.mtimeMs) {
      const k = fs.readFileSync(config.notesKey.file, 'utf8').trim();
      cached = { mtimeMs: st.mtimeMs, hash: /^[a-f0-9]{64}$/.test(k) ? sha(k) : null };
    }
    return cached.hash;
  } catch { cached = { mtimeMs: -1, hash: null }; return null; }
}

// True for a request carrying Nova's key, from this PC.
export function notesKeyOk(req) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(String(req.headers.authorization || ''));
  if (!m) return false;
  const want = keyHash();
  return Boolean(want) && crypto.timingSafeEqual(sha(m[1]), want) && isLocalRequest(req);
}
