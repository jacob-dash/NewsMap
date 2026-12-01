import crypto from 'node:crypto';

export const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');
export const nowIso = () => new Date().toISOString();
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

export function stripHtml(s) {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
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
  if (!t) { if (tokenMemo.size >= 40_000) tokenMemo.clear(); t = tokens(key); tokenMemo.set(key, t); }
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
