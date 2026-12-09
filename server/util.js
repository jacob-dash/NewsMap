import crypto from 'node:crypto';
import fs from 'node:fs';

export const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');

// Saves a data file by writing beside it and renaming over it, so a crash mid-write leaves the old copy rather than a
// cut-off file (which every loader reads as "nothing saved yet": the ship classes, the usage ledger, the figures...).
let tmpSeq = 0;
const tmpOf = (file) => `${file}.${process.pid}.${++tmpSeq}.tmp`;
// On Windows a rename over a file another program has open just then (a virus scanner, a backup, a reader) fails with
// EPERM, EBUSY or EACCES; it goes through a moment later, so it is tried a few more times (about 0.6 s in all).
async function renameOver(tmp, file) {
  for (let i = 0; ; i++) {
    try { return await fs.promises.rename(tmp, file); }
    catch (e) { if (i >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; await sleep(20 * 2 ** i); }
  }
}
export async function writeFileAtomic(file, data) {
  const tmp = tmpOf(file);
  try { await fs.promises.writeFile(tmp, data); await renameOver(tmp, file); }
  catch (e) { await fs.promises.unlink(tmp).catch(() => {}); throw e; }
}
// Changes a JSON settings file: reads what is there, lays the keys `change(current)` returns over it and saves it
// atomically. Changes to one file run one at a time, each reading the file inside its turn, so two that arrive
// together cannot write over each other or leave a cut-off file. A file that is missing or not JSON counts as {}.
const jsonTurns = new Map();
export function updateJsonFile(file, change) {
  const task = (jsonTurns.get(file) || Promise.resolve()).then(async () => {
    let current = {};
    try { current = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e; }
    if (!current || typeof current !== 'object' || Array.isArray(current)) current = {};
    const next = { ...current, ...change(current) };
    await writeFileAtomic(file, JSON.stringify(next, null, 1));
    return next;
  });
  jsonTurns.set(file, task.catch(() => {}));
  return task;
}
export function writeFileAtomicSync(file, data) {
  const tmp = tmpOf(file);
  try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, file); }
  catch (e) { try { fs.unlinkSync(tmp); } catch { /* never written */ } throw e; }
}
export const hoursAgo = (h) => Date.now() - h * 3600_000;

// A link the page may put in an href: http(s) only. Anything else (javascript:, data:, file:) becomes ''.
export function httpUrl(u) {
  try { const p = new URL(String(u || '')).protocol; return p === 'https:' || p === 'http:' ? String(u) : ''; } catch { return ''; }
}

// A string cut out of a larger one (a link out of a downloaded feed, a regex match in a page) is stored as a pointer
// into the original, so the whole original stays in memory for as long as the piece is kept. An article link of 60
// characters held on an event for three days kept its 500 KB feed with it; the heap grew about 65 MB an hour.
// detach() returns an independent copy. Strings under 13 characters are always copied by the engine already.
export function detach(s) {
  if (typeof s !== 'string' || s.length < 13) return s;
  const copy = Buffer.from(s).toString();
  return copy === s ? copy : Buffer.from(s, 'utf16le').toString('utf16le'); // a broken surrogate pair does not survive UTF-8
}
// The same for every string an object holds, one level into nested objects (an item's `direct` and `geo`).
export function detachStrings(obj, deep = true) {
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (typeof v === 'string') obj[k] = detach(v);
    else if (deep && v && typeof v === 'object' && !Array.isArray(v)) detachStrings(v, false);
  }
  return obj;
}

export function canonicalUrl(u) {
  try {
    const url = new URL(u);
    url.hash = '';
    const drop = [...url.searchParams.keys()].filter((k) => /^(utm_|fbclid|gclid|ref|source|traffic_source|ocid|cmp|ns_|at_)/i.test(k));
    drop.forEach((k) => url.searchParams.delete(k));
    url.hostname = url.hostname.replace(/^www\./, '').toLowerCase();
    let s = url.toString();
    if (s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch { return String(u || '').trim(); }
}

// Feed text is untrusted and can be megabytes long, so tags are removed in one pass with indexOf. The regexes this
// replaces (/<[^>]+>/g, /<script[\s\S]*?<\/script>/gi) took time quadratic in the input on a long run of "<" with no
// ">": one 4 MB title would have blocked the server for hours.
function dropBlocks(s, tag) {
  const low = s.toLowerCase(), open = `<${tag}`, close = `</${tag}>`;
  let out = '', i = 0;
  for (;;) {
    const a = low.indexOf(open, i);
    if (a < 0) break;
    const b = low.indexOf(close, a + open.length);
    if (b < 0) break; // never closed: left for the tag pass
    out += s.slice(i, a); i = b + close.length;
  }
  return i ? out + s.slice(i) : s;
}
// "<...>" becomes `gap`; an empty "<>" stays as it is, and a "<" with no ">" after it is text.
export function dropTags(s, gap = ' ') {
  let out = '', i = 0;
  for (;;) {
    const a = s.indexOf('<', i);
    if (a < 0) break;
    const b = s.indexOf('>', a + 1);
    if (b < 0) break;
    out += s.slice(i, a) + (b > a + 1 ? gap : '<>'); i = b + 1;
  }
  return i ? out + s.slice(i) : s;
}
export const STRIP_MAX = 200_000;
export function stripHtml(s) {
  return dropTags(dropBlocks(dropBlocks(String(s || '').slice(0, STRIP_MAX), 'script'), 'style'))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

// Normalised token set for fuzzy headline matching.
export function tokens(s) {
  return new Set(
    String(s || '').toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
}
const STOP = new Set('the and for with from that this are was were has have had been will into over after says said after amid live latest news update breaking video watch photos'.split(' '));

// The same token set, remembered per string. The duplicate check compares every queued title with every headline and
// source title on the map; re-splitting those each time froze the server for minutes on a long backlog. Read-only.
const tokenMemo = new Map();
export function tokensOf(s) {
  const key = String(s || '');
  let t = tokenMemo.get(key);
  if (!t) { if (tokenMemo.size >= 20_000) tokenMemo.clear(); t = tokens(key); tokenMemo.set(key, t); } // ~5,000 titles in use
  return t;
}

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function pLimit(n) {
  let active = 0; const queue = [];
  const next = () => { active--; if (queue.length) queue.shift()(); };
  return (fn) => new Promise((resolve, reject) => {
    const run = () => { active++; fn().then(resolve, reject).finally(next); };
    active < n ? run() : queue.push(run);
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
