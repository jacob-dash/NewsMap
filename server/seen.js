// The seen-id file: one id per line, "<id> <time in base 36>". Read and written in small pieces so a million ids
// never have to sit in memory twice. See store.js for why it is its own file.
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

export const seenLine = (id, ts) => `${String(id).replace(/[\r\n]/g, ' ')} ${ts.toString(36)}\n`;

// Fills `into` (a Map of id -> time). Returns false when there is no file. A later line for the same id wins, and
// lines that do not end in a plausible time are skipped.
export function readSeen(file, into) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return false; }
  try {
    const buf = Buffer.allocUnsafe(4 << 20), decoder = new StringDecoder('utf8');
    let rest = '', n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      const lines = (rest + decoder.write(buf.subarray(0, n))).split('\n'); rest = lines.pop();
      for (const line of lines) {
        const i = line.lastIndexOf(' '), ts = i > 0 ? parseInt(line.slice(i + 1), 36) : 0;
        if (ts > 1e11) into.set(line.slice(0, i), ts);
      }
    }
  } finally { fs.closeSync(fd); }
  return true;
}

// Replaces the file with the Map's contents: written beside it first, then swapped in.
export function writeSeen(file, seen) {
  const tmp = `${file}.${process.pid}.tmp`, fd = fs.openSync(tmp, 'w');
  try {
    let part = [];
    for (const [id, ts] of seen) { part.push(seenLine(id, ts)); if (part.length >= 20_000) { fs.writeSync(fd, part.join('')); part = []; } }
    if (part.length) fs.writeSync(fd, part.join(''));
  } catch (e) { fs.closeSync(fd); try { fs.unlinkSync(tmp); } catch { /* nothing to remove */ } throw e; }
  fs.closeSync(fd);
  fs.renameSync(tmp, file);
}
