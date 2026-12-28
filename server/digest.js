// Morning brief: one short summary of the last 24 hours, written once a day by the small model. It is the only
// scheduled Claude call outside triage, and it is small: about sixty event lines in, a few hundred words out. Nothing
// a visitor does can trigger it; only the clock here and the signed-in refresh button. DIGEST=false turns it off.
import { askModel, llmAvailable } from './llm.js';
import { config } from './config.js';
import { store } from './store.js';
import { clipText } from './util.js';
import { readDoc, writeDoc } from './pg/ready.js';
import { countryName, findPlaceInText } from './gazetteer.js';

// Saved as kv row 'doc:digest.json' in PostgreSQL (data/digest.json until 2026-12-09); the public tier reads it there.
const DOC = 'digest.json';
// The brief is grouped here, not left to the model: small models asked to "merge the same story" still list every
// event on its own line, so the same country turns up five times. Code sorts the events into groups (a country, or a
// war that spans borders); the model writes exactly one bullet per group.
const MAX_GROUPS = 12, PER_GROUP = 6;
const SYSTEM = `You write the morning brief for NewsMap, a live world-news map. The EVENT DATA is already sorted into numbered GROUPS, most serious first. Each group is one country, one conflict, or one story reported from several countries.

Write:
1. One opening sentence on the single most important development.
2. Then exactly one bullet per group, in the order given: as many bullets as there are groups, never more. A bullet combines everything in its group into one or two sentences, leading with the most serious event and folding the rest in ("…; separately, …", "…, while …"). Never split a group across bullets and never repeat a group.

Rules:
- Use ONLY the event data. Do not add background, dates or numbers that are not in it. When reports of one incident disagree on a toll, give the range or the latest figure.
- Start each bullet with the group's label in bold (you may shorten it, e.g. **Russia–Ukraine war**, **Gaza**).
- Attribute claims from official or state channels ("Russia's MoD says…"). Mark items backed by a single source as unconfirmed.
- Plain language. No headers, no preamble, no sign-off. Under 350 words.`;

// Wars and standing crises that cross borders. Their conflict and security news is one story whichever side's soil it
// lands on. A neighbour drawn in (Poland, Saudi Arabia) keeps its other news (an election, a mine collapse) separate.
const THEATRES = [
  // `core` countries bring all their news (one bullet per country, the war folded in); the rest only their war news.
  { label: 'Russia–Ukraine war', cc: ['RU', 'UA', 'BY', 'MD', 'PL'], core: ['RU', 'UA'] },
  { label: 'Israel–Gaza–Lebanon', cc: ['IL', 'PS', 'LB'], core: ['IL', 'PS', 'LB'] },
  { label: 'Yemen–Saudi (Houthis)', cc: ['YE', 'SA'], core: ['YE'] },
  { label: 'Ethiopia–Eritrea', cc: ['ET', 'ER'], core: ['ET', 'ER'] },
  { label: 'DR Congo', cc: ['CD', 'RW'], core: ['CD'] },
  { label: 'India–Pakistan', cc: ['IN', 'PK'], core: [], strict: true }, // only when both are named; each has plenty of its own news
];
const WAR_CATS = new Set(['conflict', 'security', 'terror', 'unrest']);
// Words that turn up in every war or disaster headline, so sharing one says nothing about being the same story.
const STOP = new Set(('about after against among amid around attack attacks before being between could during killed killing least people police report reports reported says their there these those under where which while would years '
  + 'death deaths toll rises risen dead injured wounded strike strikes struck missile drone drones forces troops army military civilians officials minister government country region regional city capital '
  + 'outbreak cases fire flood floods earthquake magnitude crash collapse disaster missing feared victims bodies found more over new first latest second third local state national international '
  + 'kills claims dozens hundreds thousands residents homes rescue emergency warns urges calls announces faces global world').split(' '));

// Which country an event belongs to: its own code, or the first country its text names.
function eventCountry(e) {
  if (e.countryCode) return e.countryCode;
  return findPlaceInText(`${e.headline} ${e.summary || ''}`)?.country || '';
}
function theatreOf(e, cc) {
  const core = THEATRES.find((t) => t.core.includes(cc));
  if (core) return core;
  if (!WAR_CATS.has(e.category)) return null;
  const text = `${e.headline} ${e.summary || ''}`.toLowerCase();
  return THEATRES.find((t) => t.cc.includes(cc) && (!t.strict || t.cc.every((c) => text.includes(countryName(c).toLowerCase())))) || null;
}
// Distinctive tokens for spotting one story filed under two countries: tolls and counts (not years), and longer words.
function storyTokens(e) {
  const t = `${e.headline} ${e.summary || ''}`.toLowerCase();
  const nums = new Set((t.match(/\b\d[\d,.]*\b/g) || []).map((n) => n.replace(/[,.]/g, '')).filter((n) => Number(n) >= 20 && !/^(19|20)\d\d$/.test(n)));
  const words = new Set((e.headline.toLowerCase().match(/[a-z]{5,}/g) || []).filter((w) => !STOP.has(w)));
  return { nums, words };
}
// The same toll plus a shared distinctive word ("224" and "migrant"). Round numbers (50, 100, 1000) are too common to
// carry that alone, so they need two shared words.
const sharesStory = (a, b) => {
  const nums = [...a.nums].filter((n) => b.nums.has(n));
  const words = [...a.words].filter((w) => b.words.has(w)).length;
  return (nums.some((n) => Number(n) % 10 !== 0) && words >= 1) || (nums.length > 0 && words >= 2);
};

// Sort the window's events into groups and rank them. Returns at most MAX_GROUPS groups of at most PER_GROUP events.
export function groupEvents(events) {
  const groups = new Map();
  for (const e of events) {
    const cc = eventCountry(e);
    const th = cc && theatreOf(e, cc);
    const key = th ? `T:${th.label}` : cc ? `C:${cc}` : `E:${e.id}`;
    if (!groups.has(key)) groups.set(key, { key, labels: [th ? th.label : cc ? countryName(cc) : e.place || 'Elsewhere'], events: [] });
    groups.get(key).events.push(e);
  }
  // Join groups that carry the same story (one shipwreck reported from Senegal, Mauritania and Spain). Only small
  // groups are folded together, and war groups never, so two crises cannot chain into one. An event with no place
  // at all ("Ebola outbreak kills 100") joins any group that shares a distinctive word with it.
  const list = [...groups.values()];
  for (const g of list) g.tokens = g.events.filter((e) => e.severity >= 3).map(storyTokens);
  const fold = (into, from) => { into.events.push(...from.events); into.tokens.push(...from.tokens); from.events = []; };
  // Unplaced events first: each goes to the placed group it shares the most distinctive words with, if any.
  const placed = list.filter((g) => !g.key.startsWith('E:'));
  for (const g of list.filter((x) => x.key.startsWith('E:'))) {
    const words = new Set(g.tokens.flatMap((t) => [...t.words]));
    let best = null, bestN = 0;
    for (const p of placed) {
      const n = new Set(p.tokens.flatMap((t) => [...t.words]).filter((w) => words.has(w))).size;
      if (n > bestN) { best = p; bestN = n; }
    }
    if (best) fold(best, g);
  }
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      if (!a.events.length || !b.events.length || a.key.startsWith('T:') || b.key.startsWith('T:') || Math.min(a.events.length, b.events.length) > 3) continue;
      if (!a.tokens.some((x) => b.tokens.some((y) => sharesStory(x, y)))) continue;
      for (const l of b.labels) if (!a.labels.includes(l)) a.labels.push(l);
      a.labels = a.labels.filter((l, k, all) => l !== 'Elsewhere' || all.length === 1);
      fold(a, b);
    }
  }
  const score = (g) => [Math.max(...g.events.map((e) => e.severity)), g.events.reduce((s, e) => s + e.severity, 0), g.events.reduce((s, e) => s + (e.sourceCount || 1), 0)];
  return list.filter((g) => g.events.length)
    .map((g) => ({ label: g.labels.length > 1 ? `${g.labels.slice(0, -1).join(', ')} and ${g.labels.at(-1)}` : g.labels[0], total: g.events.length, events: g.events.sort((a, b) => (b.severity - a.severity) || (Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate))).slice(0, PER_GROUP), score: score(g) }))
    .sort((a, b) => (b.score[0] - a.score[0]) || (b.score[1] - a.score[1]) || (b.score[2] - a.score[2]))
    .slice(0, MAX_GROUPS);
}

// Small models still sometimes run past the group count; keep the opening and one bullet per group. Some also drop
// the list markers and write each bullet as a bold-led line; those become list items again.
export function trimBullets(text, n) {
  const lines = text.split('\n').map((l, i) => (i > 0 && /^\*\*[^*]+\*\*/.test(l.trim()) ? `- ${l.trim()}` : l)); let seen = 0;
  const out = [];
  for (const line of lines) {
    if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) { if (++seen > n) continue; }
    else if (seen > n && line.trim() && /^\s{2,}/.test(line)) continue; // continuation of a dropped bullet
    out.push(line);
  }
  return out.join('\n').trim();
}

let digest = null;
try { digest = readDoc(DOC); } catch { /* none yet */ }
// A brief saved by an older version may still hold links; new ones are cleaned when written (generateDigest).
if (digest?.text) digest.text = plainBrief(digest.text);
let running = null, lastError = null, lastTry = 0, lastAuto = 0;
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const fmtTime = (iso) => `${iso.slice(5, 16).replace('T', ' ')}Z`; // MM-DD HH:MM

// One compact line per event. Detail is spent where it matters: summaries only from severity 3 up (full at 4+),
// the latest update headline only at 4+, at most three source names with official channels always tagged.
function eventLine(e) {
  const place = [e.place, e.countryCode ? countryName(e.countryCode) : e.country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ') || (e.precision === 'global' ? 'global' : 'place unknown');
  // Sources: one independent outlet by name, plus up to two official channels (name and tag), newest first.
  const seen = new Set(); const names = []; let plain = null, official = 0;
  for (const s of e.sources.slice().reverse()) {
    const name = String(s.name).replace(/\s*\(via Google News\)/, '');
    if (seen.has(name)) continue; seen.add(name);
    if (s.kind) { if (official++ < 2) names.push(`${name} [${s.kind}${s.country ? ' ' + s.country : ''}]`); }
    else if (!plain || (plain.startsWith('Google News') && !name.startsWith('Google News'))) plain = name; // a named outlet beats a Google News edition
  }
  if (plain) names.unshift(plain);
  const srcs = `${e.sourceCount} src${names.length ? ` (${names.join('; ')})` : ''}`;
  const cut = (t, n) => (t.length > n ? `${clipText(t, n).replace(/\s+\S*$/, '')}…` : t);
  const sum = e.severity >= 4 ? e.summary || '' : e.severity === 3 ? cut(e.summary || '', 110) : '';
  const latest = e.severity >= 4 && e.updates.length ? ` | +${e.updates.length} upd, latest: ${e.updates[e.updates.length - 1].headline}` : e.updates.length ? ` | +${e.updates.length} upd` : '';
  return `- ${fmtTime(e.lastUpdate)} ${e.category} sev${e.severity} ${e.status} · ${place} · ${srcs}\n  ${e.headline}${sum ? ` — ${sum}` : ''}${latest}`;
}

// The event block the brief is written from: the `limit` most severe events of the window, sorted into groups.
export function buildContext(hours, limit, events = store.listEvents(hours)) {
  const top = events
    .sort((a, b) => (b.severity - a.severity) || (Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate)))
    .slice(0, limit);
  const groups = groupEvents(top);
  const block = groups.map((g, i) => `GROUP ${i + 1}: ${g.label}${g.total > g.events.length ? ` (${g.total} events, the ${g.events.length} most serious shown)` : ''}\n${g.events.map(eventLine).join('\n')}`).join('\n\n');
  return { count: top.length, groups: groups.length, text: `WINDOW: last ${hours} hours · ${top.length} events in ${groups.length} groups (severity 1-5; times are UTC month-day hour:minute; "N src" = source count; [tags] mark official channels)\n\nEVENT DATA:\n${block || '(no events in this window)'}` };
}

export function getDigest() { return { enabled: config.digest.enabled && llmAvailable(), hour: config.digest.hour, autoHours: config.digest.enabled ? config.digest.autoHours : 0, digest, error: lastError }; }

// The open brief panel asks for a new brief on a timer (public/app.js). Whether that ask may spend a model call:
// only when there is a brief, it is older than autoHours, and the last automatic try (worked or not) is that old
// too, so several open pages, or a model that keeps failing, never add up to more than one call per autoHours.
export function autoDue({ at, autoHours, lastAuto: last = 0, now = Date.now() }) {
  const age = autoHours * 3600_000;
  return age > 0 && Boolean(at) && now - Date.parse(at) >= age && now - last >= age;
}
export function autoDigest() {
  if (running) return running.then(() => true); // one is being written anyway: wait for it
  if (!config.digest.enabled || !llmAvailable() || !autoDue({ at: digest?.at, autoHours: config.digest.autoHours, lastAuto })) return Promise.resolve(false);
  lastAuto = Date.now();
  return generateDigest({ auto: true }).then(() => true);
}

export function plainBrief(t) { return clipText(t, 12_000).replace(/!?\[([^\]\n]{0,300})\]\([^)\s]{0,2000}\)/g, '$1').replace(/\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi, ''); } // a declaration: also used while the module loads

export function generateDigest({ auto = false } = {}) {
  if (running) return running;
  running = (async () => {
    if (!llmAvailable()) throw Object.assign(new Error('No model is configured (no Claude and no gateway)'), { status: 503 });
    const ctx = buildContext(24, config.sphere.enabled ? 12 : 60);
    if (ctx.count < 5) throw Object.assign(new Error('Too few events for a brief yet'), { status: 409 });
    // The brief tier: CLAUDE_BRIEF_MODEL (Opus) while today's Claude spend is under CLAUDE_BRIEF_DAILY_USD, which sits
    // above the pipeline's cap, so the brief is still written by Claude on a day the pipeline has gone to the gateway.
    const msg = await askModel({
      stage: 'digest', tier: 'brief', maxTokens: 6000, effort: 'medium', thinking: 'auto', timeoutMs: 300_000, system: SYSTEM,
      prompt: `Current time: ${new Date().toISOString()}\n\n${ctx.text}\n\nWrite the brief: the opening sentence, then exactly ${ctx.groups} bullets, one per group.`,
    });
    // The brief is written from untrusted headlines and shown as markdown: a link in it is not ours, so [text](url)
    // is reduced to its text and bare addresses are dropped.
    const text = plainBrief(trimBullets(String(msg.text || '').trim(), ctx.groups));
    if (msg.refusal || !text) throw new Error(`The model returned no brief${msg.refusal ? ' (refusal)' : ''}`);
    // auto: written for an open panel, not asked for; the page does not open itself for one of these.
    digest = { day: localDay(), at: new Date().toISOString(), text, events: ctx.count, model: msg.model, cost: msg.cost, ...(auto ? { auto: true } : {}) };
    lastError = null;
    await writeDoc(DOC, digest).catch((e) => console.warn(`[digest] cannot save: ${e.code || e.message}`));
    console.log(`[digest] brief written from ${ctx.count} events on ${msg.model}${msg.cost != null ? ` ($${msg.cost.toFixed(4)})` : ''}`);
    return digest;
  })().catch((e) => { lastError = e.message; console.warn(`[digest] failed: ${e.message}`); throw e; }).finally(() => { running = null; });
  return running;
}

export function startDigest() {
  if (!config.digest.enabled) return;
  // Once a day, the first check after DIGEST_HOUR local time. A failure is retried hourly, never in a tight loop.
  const tick = () => {
    if (!llmAvailable() || new Date().getHours() < config.digest.hour || digest?.day === localDay() || Date.now() - lastTry < 3600_000) return;
    lastTry = Date.now();
    generateDigest().catch(() => {});
  };
  setTimeout(tick, 90_000).unref(); // after the first polls, so a cold start has events to summarise
  setInterval(tick, 10 * 60_000).unref();
}
