// Which active events is a text most likely about? The local model's context holds only a few dozen events, so the desk
// is shown the most similar ones rather than the most recent ones, and the merge check looks for pairs over the whole
// day. Plain word overlap weighted by rarity (idf): "Kinshasa" says more than "kills".
// Measured 2026-12-24 on 57 labelled items: the right event was among the 8 most recent for 4 of them, and among the 8
// most similar for 40 (nearly all the others had a title in another language than the event's reports; see `en` in
// triage.js).
import { tokens } from './util.js';
import { countryName } from './gazetteer.js';

// Words are cut to a stem of six characters ("Pakistan"/"Pakistani", "Путин"/"Путина") and kept as 32-bit hashes, so
// the word list of an event is a small typed array. Titles in Chinese, Japanese and Thai have no spaces: they are cut
// into pairs of characters.
const NO_SPACES = /[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0e7f]/;
function hash(w, from, to) { let h = 0x811c9dc5; for (let i = from; i < to; i++) h = Math.imul(h ^ w.charCodeAt(i), 0x01000193); return h >>> 0; }
export function stems(text, out = new Set()) {
  for (const w of tokens(text)) {
    if (NO_SPACES.test(w)) for (let i = 0; i + 1 < w.length; i++) out.add(hash(w, i, i + 2));
    else out.add(hash(w, 0, Math.min(6, w.length)));
  }
  return out;
}

// An event's words, remembered until it changes (about 0.3 KB an event).
const TITLES = 6; // newest source titles that count: they carry the event's words in other languages
const memo = new WeakMap();
function wordsOf(e) {
  const recent = e.sources.slice(-TITLES);
  const key = `${e.headline}|${e.place}|${e.sources.length}|${recent.filter((s) => s.titleEn).length}`;
  const had = memo.get(e);
  if (had?.key === key) return had.words;
  const all = new Set();
  for (const t of [e.headline, e.summary, e.place, countryName(e.countryCode), ...recent.flatMap((s) => [s.title, s.titleEn])]) if (t) stems(t, all);
  const words = Uint32Array.from(all);
  memo.set(e, { key, words });
  return words;
}

export class EventIndex {
  constructor(events) {
    this.events = events;
    this.postings = new Map(); // stem -> positions of the events that have it
    this.words = events.map(wordsOf);
    this.words.forEach((words, i) => { for (const w of words) { const at = this.postings.get(w); if (at) at.push(i); else this.postings.set(w, [i]); } });
    this.sizes = this.words.map((words) => { let sum = 0; for (const w of words) sum += this.weight(w); return Math.sqrt(sum) || 1; });
  }
  weight(w) { return Math.log(1 + this.events.length / (this.postings.get(w)?.length || 1)) ** 2; }

  // The `limit` events most like these words, best first: [{ e, i, score }].
  // `power`: how much a long record is held against an event. 1 = plain cosine (0 to 1, for comparing two events); a
  // short title against a story with many reports does better with 0.5.
  query(words, limit = 10, { power = 0.5, min = 0 } = {}) {
    const sums = new Map();
    let own = 0;
    for (const w of words) {
      const weight = this.weight(w);
      own += weight;
      for (const i of this.postings.get(w) || []) sums.set(i, (sums.get(i) || 0) + weight);
    }
    own = Math.sqrt(own) || 1;
    const hits = [];
    for (const [i, s] of sums) { const score = s / (own * this.sizes[i] ** power); if (score >= min) hits.push({ e: this.events[i], i, score }); }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}

// One list for a whole batch: every text's best match first, then every text's second, and so on, until `limit`.
export function mostSimilar(index, texts, { each = 8, limit = 24 } = {}) {
  const ranked = texts.map((t) => index.query(stems(t), each));
  const out = new Map();
  for (let r = 0; r < each; r++) for (const list of ranked) if (list[r] && out.size < limit) out.set(list[r].e.id, list[r].e);
  return [...out.values()];
}

// Pairs of events that may be one story, best first: [{ a, b, score }]. `skip(a, b)` rules a pair out.
export function similarPairs(index, { min, each = 8, skip = () => false }) {
  const pairs = new Map();
  index.events.forEach((a, i) => {
    for (const m of index.query(index.words[i], each + 1, { power: 1, min })) {
      if (m.i === i) continue;
      const key = i < m.i ? `${i}|${m.i}` : `${m.i}|${i}`;
      if (!pairs.has(key) && !skip(a, m.e)) pairs.set(key, i < m.i ? { a, b: m.e, score: m.score } : { a: m.e, b: a, score: m.score });
    }
  });
  return [...pairs.values()].sort((x, y) => y.score - x.score);
}
