// English translation for the non-English text that reaches the screen. The desk already writes event headlines and
// summaries in English; what is left is raw outlet titles in the source list, keyword-mode headlines, and the names
// of concerts and club nights. Those go to the fast tier (llm.js) in batches (up to 100 strings, every 6 minutes), each string
// once: results are cached (table translations in PostgreSQL; data/newsmap.db and before that a translations.json of
// 6 MB rewritten every minute, until 2026-12-09), so a restart or a happenings refresh costs nothing. A save writes only new rows.
// A full day is a few thousand short strings, a few cents.
import { askModel, llmAvailable } from './llm.js';
import { config } from './config.js';
import { z } from 'zod';
import { take, write } from './pg/ready.js';
import { onShutdown } from './shutdown.js';

const MAX_CACHE = 30_000;
const cache = new Map(); // text -> English, or '' when the model returned it unchanged (already English)
// Oldest first (insertion order, like the Map's), so the oldest are the first to go.
for (const { text, en } of take('translations')) cache.set(text, en);
const added = new Set(), removed = new Set(); // keys to write / delete at the next flush
const remember = (text, en) => { cache.set(text, en); added.add(text); removed.delete(text); };
function flush() {
  // The oldest entries go from memory as well as from the database; the Map used to grow for as long as the server ran.
  for (const k of cache.keys()) { if (cache.size <= MAX_CACHE) break; cache.delete(k); added.delete(k); removed.add(k); }
  if (!added.size && !removed.size) return;
  const ops = [...[...removed].map((text) => ({ t: 'trDel', text })), ...[...added].filter((k) => !removed.has(k)).map((text) => ({ t: 'tr', text, en: cache.get(text) ?? '' }))];
  const wasAdded = [...added], wasRemoved = [...removed];
  added.clear(); removed.clear();
  // Kept for the next minute when the write fails (unless the key changed meanwhile).
  write(ops).catch((e) => {
    for (const k of wasAdded) if (!removed.has(k) && cache.has(k)) added.add(k);
    for (const k of wasRemoved) if (!added.has(k)) removed.add(k);
    console.error('[translate] save failed', e.code || e.message);
  });
}
setInterval(flush, 60_000).unref();
onShutdown(flush); // its write is awaited by the shutdown's last step (pg settled)

const NON_LATIN = /[\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Greek}\p{Script=Armenian}\p{Script=Georgian}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Gujarati}\p{Script=Gurmukhi}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Lao}\p{Script=Tibetan}\p{Script=Ethiopic}]/u;
const LATIN_ACCENTS = /[àáâãäåæçèéêëìíîïñòóôõöøùúûüýÿœßāăąćčďđēėęěğģīįıķļłńņňőŕřśşšţťūůűųźżž]/i;
// With a known language tag, trust it. Without one, go by script: anything non-Latin, or Latin with accents, is
// worth a look; plain-ASCII text in an unknown language is assumed English (the common case for untagged feeds).
export function needsTranslation(text, lang = '') {
  if (!text) return false;
  const l = String(lang || '').toLowerCase().split('-')[0];
  if (l === 'en') return false;
  if (l) return true;
  return NON_LATIN.test(text) || LATIN_ACCENTS.test(text);
}

const SYSTEM = `You translate short news headlines and event names into natural, concise English, as a wire editor would write them. Keep proper names, places, numbers, dates and the exact meaning; add nothing, drop nothing, no quotation marks around the result, no source name appended. Transliterate names the usual English way (Kyiv, Xi Jinping, Hezbollah). Input: one item per line, "index | text". Answer with {i, en} for each item that is not already English; leave English items out.`;
const Output = z.object({ items: z.array(z.object({ i: z.number().int(), en: z.string() })) });

const queue = new Map(); // text -> callbacks waiting for it
let timer = null, timerAt = 0, busy = false, backoffUntil = 0;
export const translateStatus = () => ({ cached: cache.size, queued: queue.size });
export function resumeTranslate() { backoffUntil = 0; run(); }

// Ask for the English version of `text`; cb(en) runs later only if it differs from the original. Never throws.
// `soon`: something waits for it (the desk), so its batch goes within a minute.
export function translate(text, lang, cb, { soon = false } = {}) {
  const t = String(text || '').trim();
  if (!t || t.length > 400) return;
  const hit = cache.get(t);
  if (hit !== undefined) { if (hit && hit !== t) cb(hit); return; }
  if (!llmAvailable() || !needsTranslation(t, lang)) return;
  const waiting = queue.get(t);
  if (waiting) waiting.push(cb); else queue.set(t, [cb]);
  if (queue.size >= BATCH) return run();
  const at = Date.now() + (soon ? Math.min(SOON_MS, WAIT_MS) : WAIT_MS);
  if (!timer || at < timerAt) { clearTimeout(timer); timer = setTimeout(run, at - Date.now()); timerAt = at; }
}

const BATCH = config.sphere.enabled ? 8 : 100;
// How long the first string of a batch waits for others. Every call is a `claude -p` process: at 3 minutes a call
// carried 12 strings on average (2026-12-08), at 6 about twice that, still far below BATCH (100 strings of at most 400
// characters, a few thousand output tokens; a cut-off answer is not cached and is asked again).
const WAIT_MS = Math.max(10_000, Number(process.env.TRANSLATE_WAIT_SECONDS) * 1000 || 360_000);
const SOON_MS = 45_000;
// At most this many calls an hour (BATCH strings each). A flood of look-alike titles attached to one event used to
// queue a translation each and run call after call with no ceiling.
const MAX_CALLS_PER_HOUR = Math.max(1, Number(process.env.TRANSLATE_CALLS_PER_HOUR) || (config.sphere.enabled ? 90 : 40));
let calls = [];
async function run() {
  clearTimeout(timer); timer = null;
  if (busy || !queue.size) return;
  const hourAgo = Date.now() - 3600_000;
  calls = calls.filter((t) => t > hourAgo);
  if (calls.length >= MAX_CALLS_PER_HOUR) {
    // Over the ceiling: what is waiting beyond one batch is dropped (not cached, so it is asked again when next seen).
    for (const k of [...queue.keys()].slice(BATCH)) queue.delete(k);
    timerAt = Math.max(Date.now() + 5_000, calls[0] + 3600_000); timer = setTimeout(run, timerAt - Date.now()); return;
  }
  calls.push(Date.now());
  if (Date.now() < backoffUntil) { timerAt = backoffUntil + 1000; timer = setTimeout(run, timerAt - Date.now()); return; }
  busy = true;
  const entries = [...queue.entries()].slice(0, BATCH);
  for (const [k] of entries) queue.delete(k);
  try {
    const res = await askModel({ stage: 'translate', tier: 'extra', items: entries.length, system: SYSTEM, schema: Output, maxTokens: 8000,
      prompt: entries.map(([text], i) => `${i} | ${text.replace(/\s+/g, ' ')}`).join('\n') });
    const parsed = Output.safeParse(res.data);
    if (!parsed.success) throw new Error(`unreadable answer from ${res.model}`);
    const by = new Map(parsed.data.items.map((r) => [r.i, String(r.en || '').trim()]));
    const complete = !res.truncated;
    entries.forEach(([text, cbs], i) => {
      // Left out of a complete answer: already English. Left out of a cut-off one: not cached, asked again later.
      const en = by.get(i) ?? (complete ? '' : undefined);
      if (en === undefined) return;
      // A translation is about as long as its original. One that is many times longer is not a translation (the
      // strings are untrusted text and share a batch): the original stays.
      if (en.length > Math.max(120, text.length * 4)) { remember(text, ''); return; }
      remember(text, en && en !== text ? en : '');
      if (en && en !== text) for (const cb of cbs) { try { cb(en); } catch (e) { console.error('[translate] callback', e.message); } }
    });
  } catch (e) {
    backoffUntil = Date.now() + 60_000;
    console.error('[translate]', String(e.message || e).slice(0, 200));
    for (const [k, cbs] of entries) if (!queue.has(k)) queue.set(k, cbs); // try again after the backoff
  } finally {
    busy = false;
    if (queue.size && !timer) { timerAt = Date.now() + 5_000; timer = setTimeout(run, 5_000); }
  }
}
