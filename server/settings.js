import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT } from './config.js';

let pending = Promise.resolve();
// Serialize atomic replacements so simultaneous settings changes cannot lose each other.
export function persistEnv(changes) {
  const task = pending.then(async () => {
    const file = path.join(ROOT, '.env');
    let text = await fs.readFile(file, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
    for (const [key, value] of Object.entries(changes)) {
      if (!/^[A-Z_]+$/.test(key) || (value != null && /[\r\n]/.test(value))) throw new Error('Invalid setting');
      text = text.replace(new RegExp(`^[ \\t]*(?:export[ \\t]+)?${key}[ \\t]*=.*(?:\\r?\\n|$)`, 'gm'), '');
      if (value != null) text = `${text.trimEnd()}\n${key}=${value}\n`;
    }
    const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    try { await fs.writeFile(tmp, text, { mode: 0o600, flag: 'wx' }); await fs.rename(tmp, file); }
    finally { await fs.unlink(tmp).catch(() => {}); }
  });
  pending = task.catch(() => {});
  return task;
}
