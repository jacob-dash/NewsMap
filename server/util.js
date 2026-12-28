import crypto from 'node:crypto';
import fs from 'node:fs';
import { writeAtomic } from './sphere-kit.js';

export const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');
// A short fingerprint of a saved row's JSON: tells whether the row has to be written again (store.js, queue-rows.js).
export const fingerprint = (json) => crypto.createHash('sha1').update(json).digest('base64').slice(0, 12);

// Saves a data file by writing beside it and renaming over it, so a crash mid-write leaves the old copy rather than a
// cut-off file (which every loader reads as "nothing saved yet": the usage ledger, the figures...). Both forms are
// sphere-kit's writeAtomic (unique temp file, fsync, rename retried while Windows holds the target); the async one
// keeps the old promise interface for its callers. The files are small (the large state is in PostgreSQL, server/pg).
export async function writeFileAtomic(file, data) { writeAtomic(file, data); }
export const writeFileAtomicSync = (file, data) => writeAtomic(file, data);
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
// The first n characters of a text, never half an emoji: outside the basic plane a character takes two places in a
// JavaScript string, and slice() can cut between them. JSON then carries a lone \ud83d, which llama.cpp refuses with a
// 500 for the whole batch (231 times from 2026-12-19 to 2026-12-27). Every text that can reach a model is shortened here.
export function clipText(s, n) {
  const t = String(s ?? '').slice(0, n), last = t.charCodeAt(t.length - 1);
  return last >= 0xD800 && last <= 0xDBFF ? t.slice(0, -1) : t;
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
    // A number that is no character (too large, or half a surrogate pair) becomes U+FFFD instead of a RangeError.
    .replace(/&#(\d+);/g, (_, n) => { const c = Number(n); return c > 0x10FFFF || (c >= 0xD800 && c <= 0xDFFF) ? '�' : String.fromCodePoint(c); })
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

// The magnitude an earthquake headline names (7.1), or null when it is not about an earthquake or names none. The word
// split above drops it ("M7.1" -> "m7", "1", both too short), so a main quake and its aftershock had the same words.
const QUAKE = /quake|aftershock|tremor|seism|sism[oi]|séisme|terremoto|temblor|erdbeben|aardbeving|jordskj[aæä]lv|jordb[aä]v|землетряс|землетрус|deprem|gempa|magnitud|زلزال|地震/iu;
const CATALOGUE = /^m(?:w|b|l)? ?\d[.,]\d\b.*\b\d+ ?km [nsew]{1,3}\b/iu; // USGS style: "M 5.1 - 45 km SSE of ..."
const MAGNITUDE = [/\bmagnitud\p{L}*[\s-]+(?:of |de |von |di )?(\d(?:[.,]\d+)?)(?![\d.,]*\d)/iu, /(?<![\d.,])(\d(?:[.,]\d+)?)[\s-]+magnitud/iu, /\bm(?:w|b|l|ag\.?)? ?(\d[.,]\d)(?!\d)/iu, /\bm(?:w|ag\.?)? ?(\d)(?![\d.,]*\d)\b/iu, /(?<![\d.,])(\d[.,]\d)(?![\d%]|[.,]\d| ?(?:%|percent|km|million|billion|m\b))/iu];
export function quakeMagnitude(s) {
  const t = String(s || '');
  if (!QUAKE.test(t) && !CATALOGUE.test(t)) return null;
  for (const re of MAGNITUDE) { const m = re.exec(t); if (m) { const n = Number(m[1].replace(',', '.')); if (n >= 1 && n < 10) return n; } }
  return null;
}
// Agencies revise a magnitude by a few tenths in the first hours; more than this apart, two headlines are not taken for one
// quake without asking.
export const MAGNITUDE_SLACK = 0.35;
export const otherQuake = (a, b) => a != null && b != null && Math.abs(a - b) > MAGNITUDE_SLACK;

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
