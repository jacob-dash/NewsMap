// The seen-id file: one id per line, "<id> <time in base 36>". Read and written in small pieces so a million ids
// never have to sit in memory twice. See store.js for why it is its own file.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

export const seenLine = (id, ts) => `${String(id).replace(/[\r\n]/g, ' ')} ${ts.toString(36)}\n`;

// The ids in memory. A Map of a million 40-character ids cost 160 MB; this keeps 64 bits of each id and the time in
// seconds in three flat arrays (12 bytes a slot, about 25 MB for a million ids). Ids are SHA-1 hex, so their first 16
// characters are already a uniform 64-bit key; anything else is hashed first. Two different ids sharing a key is a
// one-in-ten-trillion chance per lookup at this size, and the cost would be one skipped feed item.
// The ids themselves are not kept: the file is the only full copy (see compactSeenFile).
const HEX16 = /^[0-9a-f]{16}/;
// The 64-bit key of an id, as two unsigned 32-bit halves [hi, lo].
export function seenKey(id) {
  let s = String(id);
  if (!HEX16.test(s)) s = crypto.createHash('sha1').update(s).digest('hex');
  return [parseInt(s.slice(0, 8), 16), parseInt(s.slice(8, 16), 16)];
}
// The same key as PostgreSQL's signed bigint, in decimal (the seen table, server/pg).
export const seenKeyText = (hi, lo) => BigInt.asIntN(64, (BigInt(hi) << 32n) | BigInt(lo)).toString();
// The table doubles at 85 % full and a prune sizes it to at most 70 %. Linear probing over flat typed arrays stays a
// handful of reads even at 85 %, and the old 60 % / 50 % rule had 1.4 million ids in a 4-million-slot table (48 MB)
// instead of a 2-million one (24 MB).
const MAX_LOAD = 0.85, PRUNED_LOAD = 0.7;
export class SeenSet {
  constructor(capacity = 1 << 16) { this.alloc(capacity); }
  alloc(capacity) {
    this.cap = capacity; this.mask = capacity - 1; this.size = 0;
    this.hi = new Uint32Array(capacity); this.lo = new Uint32Array(capacity); this.ts = new Uint32Array(capacity); // ts 0 = empty slot
  }
  // Slot holding the id, or the bitwise NOT of the empty slot where it would go. Sets this.kh / this.kl.
  find(id) {
    let s = String(id);
    if (!HEX16.test(s)) s = crypto.createHash('sha1').update(s).digest('hex');
    const hi = this.kh = parseInt(s.slice(0, 8), 16), lo = this.kl = parseInt(s.slice(8, 16), 16);
    let i = lo & this.mask;
    while (this.ts[i]) { if (this.hi[i] === hi && this.lo[i] === lo) return i; i = (i + 1) & this.mask; }
    return ~i;
  }
  has(id) { return this.find(id) >= 0; }
  // Adds a key read back from the database (time in seconds); a key already present keeps the later time.
  setKey(hi, lo, sec) {
    if (this.size + 1 > this.cap * MAX_LOAD) this.rebuild(this.cap * 2, 0);
    let i = lo & this.mask;
    while (this.ts[i]) { if (this.hi[i] === hi && this.lo[i] === lo) { if (sec > this.ts[i]) this.ts[i] = sec; return this; } i = (i + 1) & this.mask; }
    this.hi[i] = hi; this.lo[i] = lo; this.ts[i] = Math.max(1, sec); this.size++;
    return this;
  }
  get(id) { const i = this.find(id); return i >= 0 ? this.ts[i] * 1000 : undefined; }
  set(id, ms) {
    let i = this.find(id);
    if (i < 0) {
      if (this.size + 1 > this.cap * MAX_LOAD) { this.rebuild(this.cap * 2, 0); i = this.find(id); }
      if (i < 0) { i = ~i; this.hi[i] = this.kh; this.lo[i] = this.kl; this.size++; }
    }
    this.ts[i] = Math.max(1, Math.floor(ms / 1000));
    return this;
  }
  rebuild(capacity, cutoffSec) {
    const { hi, lo, ts, cap } = this;
    this.alloc(capacity);
    for (let j = 0; j < cap; j++) {
      if (!ts[j] || ts[j] < cutoffSec) continue;
      let i = lo[j] & this.mask;
      while (this.ts[i]) i = (i + 1) & this.mask;
      this.hi[i] = hi[j]; this.lo[i] = lo[j]; this.ts[i] = ts[j]; this.size++;
    }
  }
  // Drops ids older than `cutoffMs`; returns how many went. The table shrinks when it is mostly empty afterwards.
  prune(cutoffMs) {
    const cutoffSec = Math.floor(cutoffMs / 1000);
    let keep = 0;
    for (let j = 0; j < this.cap; j++) if (this.ts[j] >= cutoffSec && this.ts[j]) keep++;
    const gone = this.size - keep;
    if (!gone) return 0;
    let capacity = 1 << 16;
    while (keep > capacity * PRUNED_LOAD) capacity *= 2;
    this.rebuild(Math.min(capacity, this.cap), cutoffSec);
    return gone;
  }
}

// Calls `each(line)` for every line of the file, read 4 MB at a time. Returns false when there is no file.
function eachLine(file, each) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return false; }
  try {
    const buf = Buffer.allocUnsafe(4 << 20), decoder = new StringDecoder('utf8');
    let rest = '', n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      const lines = (rest + decoder.write(buf.subarray(0, n))).split('\n'); rest = lines.pop();
      for (const line of lines) each(line);
    }
  } finally { fs.closeSync(fd); }
  return true;
}
const lineTime = (line) => { const i = line.lastIndexOf(' '); return i > 0 ? parseInt(line.slice(i + 1), 36) : 0; };

// Fills `into` (a SeenSet or a Map of id -> time). Returns false when there is no file. A later line for the same id
// wins, and lines that do not end in a plausible time are skipped.
export function readSeen(file, into) {
  return eachLine(file, (line) => { const ts = lineTime(line); if (ts > 1e11) into.set(line.slice(0, line.lastIndexOf(' ')), ts); });
}

// Replaces the file with the given [id, time] pairs (a Map, or an array of pairs): written beside it first, then
// swapped in.
export function writeSeen(file, seen) {
  const tmp = `${file}.${process.pid}.tmp`, fd = fs.openSync(tmp, 'w');
  try {
    let part = [];
    for (const [id, ts] of seen) { part.push(seenLine(id, ts)); if (part.length >= 20_000) { fs.writeSync(fd, part.join('')); part = []; } }
    if (part.length) fs.writeSync(fd, part.join(''));
  } catch (e) { fs.closeSync(fd); try { fs.unlinkSync(tmp); } catch { /* nothing to remove */ } throw e; }
  fs.closeSync(fd);
  swapIn(tmp, file);
}

// The swap itself can fail (another process has the file open for a moment) and a process can be stopped half way
// through a rewrite. Either used to leave "<file>.<pid>.tmp" behind for good, a full copy each time (sixteen of them,
// 960 MB, by 2026-12-07). A failed swap removes its copy, and every rewrite first removes copies left by processes that
// are long gone (older than ten minutes: a rewrite takes seconds).
function swapIn(tmp, file) {
  try { fs.renameSync(tmp, file); }
  catch (e) { try { fs.unlinkSync(tmp); } catch { /* nothing to remove */ } throw e; }
}
function removeStaleCopies(file) {
  try {
    const dir = path.dirname(file), base = path.basename(file), mine = `${base}.${process.pid}.tmp`;
    for (const f of fs.readdirSync(dir)) {
      if (f === mine || !f.startsWith(`${base}.`) || !/^\.\d+\.tmp$/.test(f.slice(base.length))) continue;
      const p = path.join(dir, f);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 10 * 60_000) fs.unlinkSync(p); } catch { /* in use or already gone */ }
    }
  } catch { /* no folder yet */ }
}

// Rewrites the file without the lines older than `cutoffMs` (and without unreadable ones), straight from the file:
// memory no longer holds the ids. Creates an empty file when there is none.
export function compactSeenFile(file, cutoffMs) {
  removeStaleCopies(file);
  const tmp = `${file}.${process.pid}.tmp`, fd = fs.openSync(tmp, 'w');
  try {
    let part = [];
    eachLine(file, (line) => {
      const ts = lineTime(line);
      if (!(ts > 1e11) || ts < cutoffMs) return;
      part.push(line + '\n');
      if (part.length >= 20_000) { fs.writeSync(fd, part.join('')); part = []; }
    });
    if (part.length) fs.writeSync(fd, part.join(''));
  } catch (e) { fs.closeSync(fd); try { fs.unlinkSync(tmp); } catch { /* nothing to remove */ } throw e; }
  fs.closeSync(fd);
  swapIn(tmp, file);
}
