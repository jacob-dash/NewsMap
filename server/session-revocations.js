import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const file = path.join(DATA_DIR, 'session-revocations.json');
const revoked = new Map();
try {
  for (const [id, expiry] of JSON.parse(readFileSync(file, 'utf8'))) {
    if (/^[a-f0-9]{64}$/.test(id) && Number.isFinite(expiry) && expiry > Date.now()) revoked.set(id, expiry);
  }
} catch (e) { if (e.code !== 'ENOENT') throw new Error('Cannot load session revocations; refusing to ignore revoked sessions.'); }
const tokenId = (token) => crypto.createHash('sha256').update(token).digest('hex');
export const isRevoked = (token) => revoked.has(tokenId(token));
let saving = Promise.resolve();
export async function revokeSession(token, expiry) {
  const id = tokenId(token);
  const task = saving.then(async () => {
    for (const [key, until] of revoked) if (until <= Date.now()) revoked.delete(key);
    if (revoked.size >= 10_000 && !revoked.has(id)) throw new Error('Session revocation capacity reached');
    const next = new Map(revoked); next.set(id, expiry);
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    try { await fs.writeFile(tmp, JSON.stringify([...next]), { mode: 0o600, flag: 'wx' }); await fs.rename(tmp, file); revoked.set(id, expiry); }
    finally { await fs.unlink(tmp).catch(() => {}); }
  });
  saving = task.catch(() => {});
  await task;
}
