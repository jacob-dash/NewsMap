// Scores the pipeline's model calls (screen, desk, merge, geocheck) against hand labels, on the model the app uses.
//   node scripts/eval.mjs --data <folder> --env <.env file> [--only screen,desk,merge,pins,code] [--out result.json]
// The labelled set is real news and stays outside the repo; the folder holds screen-items.json, labels.json,
// pairs.json, pins.json and events.json (the events on the map when the items were frozen). Of the .env file only the
// SPHERE_* lines are read. Runs from an empty temp folder with an in-memory store, so it touches no live state; the
// model calls are real and share the one GPU slot with the live app (about 100 calls for a full run).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const arg = (name, dflt = '') => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const data = path.resolve(arg('data')), out = arg('out') && path.resolve(arg('out')), only = arg('only', 'screen,desk,merge,pins').split(',');
for (const line of fs.readFileSync(path.resolve(arg('env')), 'utf8').split(/\r?\n/)) {
  const m = /^(SPHERE_\w+)=(.*)$/.exec(line);
  if (m) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}
Object.assign(process.env, { LLM_PROVIDER: 'sphere', CLAUDE_MODE: 'off', NEWSMAP_STORE: 'memory', MIN_SCORE: process.env.MIN_SCORE || '55' });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'newsmap-eval-'));
process.chdir(tmp);

const triage = await import('../server/triage.js');
const { config } = await import('../server/config.js');
const { checkBatch } = await import('../server/geocheck.js');
const { store } = await import('../server/store.js');
const { haversineKm } = await import('../server/util.js');
store.translateEvent = () => {}; // no translation calls
store.mergeDuplicates = store.prune = () => 0; // the set stays as it is while the run lasts

const load = (f) => JSON.parse(fs.readFileSync(path.join(data, f), 'utf8'));
const chunk = (list, n) => { const o = []; for (let i = 0; i < list.length; i += n) o.push(list.slice(i, i + n)); return o; };
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const items = load('screen-items.json'), labels = load('labels.json');
// "Now" is the moment the set was frozen, so ages and windows are those of the live run.
const frozen = Math.max(...items.map((it) => Date.parse(it.ts)).filter((t) => t < Date.now()));
const real = Date.now, shift = real() - frozen;
Date.now = () => real() - shift;

const calls = { n: 0, failed: 0, ms: 0 };
// The worker is shared: a busy or failed call is tried again after a pause.
async function ask(what, fn) {
  for (let i = 0; i < 6; i++) {
    const t = real();
    try { const r = await fn(); if (r) { calls.n++; calls.ms += real() - t; return r; } } catch (e) { console.warn(`  ${what}: ${e.message}`); }
    calls.failed++;
    await new Promise((r) => setTimeout(r, 5000 * (i + 1)));
  }
  throw new Error(`${what}: no answer after 6 tries`);
}
const save = () => { if (out) fs.writeFileSync(out, JSON.stringify(result, null, 1)); };
const result = { at: new Date(real()).toISOString(), model: process.env.SPHERE_MODEL };

const keep = new Set(labels.screen.keep), marginal = new Set(labels.screen.marginal);
if (only.includes('screen')) {
  const kept = new Set(), scores = {}, bar = Number(arg('bar', config.stage1MinScore));
  for (const [b, batch] of chunk(items, 16).entries()) {
    const r = await ask(`screen ${b}`, async () => { const x = await triage.screenCall(batch); return x.ok ? x : null; });
    for (const x of r.items) if (batch[x.i]) { const at = b * 16 + x.i; scores[at] = x.score; if (x.score >= bar) kept.add(at); }
  }
  const drop = items.map((_, i) => i).filter((i) => !keep.has(i) && !marginal.has(i));
  const missed = [...keep].filter((i) => !kept.has(i)), noise = drop.filter((i) => kept.has(i));
  result.screen = { recall: pct(keep.size - missed.length, keep.size), falseKeep: pct(noise.length, drop.length), kept: kept.size, missed, noise, unscored: items.length - Object.keys(scores).length, scores };
  console.log('screen', JSON.stringify({ ...result.screen, scores: undefined }));
  save();
}

if (only.includes('desk')) {
  // English titles from the app's own translator, as the pipeline asks for them.
  const { translate, needsTranslation } = await import('../server/translate.js');
  const en = {}, want = Object.keys(labels.events).map(Number).filter((i) => needsTranslation(items[i].title, items[i].lang));
  for (const i of want) translate(items[i].title, items[i].lang, (t) => { en[i] = t; }, { soon: true });
  for (const end = real() + 5 * 60_000; Object.keys(en).length < want.length * 0.95 && real() < end;) await new Promise((r) => setTimeout(r, 2000));
  console.log(`english titles: ${Object.keys(en).length} of ${want.length}`);
  // The map as it was, without the items' own reports (else every item would find itself).
  const own = new Set(items.map((it) => it.url));
  store.events.clear();
  for (const e of load('events.json')) {
    const sources = e.sources.filter((s) => !own.has(s.url));
    if (sources.length) store.events.set(e.id, { ...e, sources });
  }
  const chosen = items.map((it, i) => ({ ...it, en: en[i], at: i, s1: { score: 70, category: 'other' } })).filter((it) => labels.events[it.at]);
  // Mixed like a live batch, the same way every run.
  chosen.sort((a, b) => (a.at * 7919) % 101 - (b.at * 7919) % 101);
  const r = { found: 0, wrong: [], fresh: [], dropped: [], newOk: 0, attachedNew: [], old: 0, new: 0 };
  const answers = [];
  for (const [b, batch] of chunk(chosen, 3).entries()) {
    const v = await ask(`desk ${b}`, () => triage.deskCall(batch, 'trusted'));
    for (const it of batch) {
      const x = v.results.find((y) => y.id === it.id), right = labels.events[it.at].filter((id) => store.events.has(id));
      let to = x?.event_id;
      // The guards the app applies to the answer.
      if (to && triage.sameCountry && store.events.has(to) && !triage.sameCountry(`${x.headline || it.en || it.title} ${x.summary || ''}`, store.events.get(to))) { (r.guarded ||= []).push(`${it.at}->${to}`); to = null; }
      // Joined another item of its batch: right when that item is the same story.
      const mate = to && batch.find((o) => o.id === to);
      if (mate) to = labels.events[mate.at].some((id) => right.includes(id)) ? right[0] : `item ${mate.at}`;
      if (!x) { if (keep.has(it.at)) r.dropped.push(it.at); continue; }
      answers.push({ it, right, to });
    }
  }
  // The app's second look at every attach, five at a time.
  if (triage.attachCheck) for (const [b, part] of chunk(answers.filter((x) => store.events.has(x.to)), triage.MERGE_CAP).entries()) {
    const same = await ask(`attach ${b}`, () => triage.mergeCall(part.map((x) => ({ a: triage.asEvent(x.it), b: store.events.get(x.to) })), 'attach'));
    part.forEach((x, n) => { if (!same.has(n)) { (r.refused ||= []).push(`${x.it.at}->${x.to}`); x.to = null; } });
  }
  for (const { it, right, to } of answers) {
    if (right.length) { r.old++; if (right.includes(to)) r.found++; else if (to) r.wrong.push(`${it.at}->${to}`); else r.fresh.push(it.at); }
    else { r.new++; if (to) r.attachedNew.push(`${it.at}->${to}`); else r.newOk++; }
  }
  result.desk = { attachRecall: pct(r.found, r.old), wrongAttach: pct(r.wrong.length + r.attachedNew.length, r.old + r.new), ...r };
  console.log('desk', JSON.stringify(result.desk));
  save();
}

if (only.includes('merge')) {
  const pairs = load('pairs.json');
  const yes = new Set();
  const size = triage.MERGE_CAP;
  for (const [b, part] of chunk(pairs.map((p, i) => ({ ...p, i })), size).entries()) for (const n of await ask(`merge ${b}`, () => triage.mergeCall(part))) yes.add(part[n].i);
  const all = pairs.map((p, i) => ({ i, said: yes.has(i), same: p.same }));
  const tp = all.filter((x) => x.said && x.same).length, fp = all.filter((x) => x.said && x.same === false), fn = all.filter((x) => !x.said && x.same);
  result.merge = { precision: pct(tp, tp + fp.length), recall: pct(tp, tp + fn.length), falseMerges: fp.map((x) => x.i), missed: fn.map((x) => x.i) };
  console.log('merge', JSON.stringify(result.merge));
  save();
}

if (only.includes('pins')) {
  const pins = load('pins.json').filter((p) => p.score);
  const right = (e, t) => (t.global ? e.lat == null : e.lat != null && (!t.cc || !e.countryCode || e.countryCode === t.cc) && haversineKm(e.lat, e.lon, t.lat, t.lon) <= t.km);
  store.events.clear();
  for (const p of pins) store.events.set(p.event.id, p.event);
  const before = pins.map((p) => right(p.event, p.truth));
  for (const [b, part] of chunk(pins, 3).entries()) await ask(`geocheck ${b}`, async () => { await checkBatch(part.map((p) => p.event)); return true; });
  const after = pins.map((p) => right(p.event, p.truth));
  const names = (test) => pins.filter((_, i) => test(i)).map((p) => `${p.event.headline.slice(0, 60)} -> ${p.event.place}`);
  result.pins = { scored: pins.length, rightBefore: pct(before.filter(Boolean).length, pins.length), rightAfter: pct(after.filter(Boolean).length, pins.length), fixed: names((i) => !before[i] && after[i]), harmed: names((i) => before[i] && !after[i]) };
  console.log('pins', JSON.stringify(result.pins));
  save();
}

// The same pins through the code alone: the guard against another country's place, the geocoder, and the locate call for
// what the guard sent back. Lookups come from geocache.json (a copy of the table) and, for new names, Nominatim.
if (only.includes('code')) {
  const { refine, hitCache } = await import('../server/geocode.js');
  for (const { key, data: hit } of load('geocache.json')) { const at = key.lastIndexOf('|'); hitCache(key.slice(0, at), key.slice(at + 1), hit); }
  const pins = load('pins.json').filter((p) => p.score);
  const right = (e, t) => (t.global ? e.lat == null : e.lat != null && (!t.cc || !e.countryCode || e.countryCode === t.cc) && haversineKm(e.lat, e.lon, t.lat, t.lon) <= t.km);
  const before = pins.map((p) => right(p.event, p.truth));
  store.events.clear();
  const sent = [];
  for (const p of pins) {
    const e = p.event;
    delete e.refined;
    const l = triage.deskLocation({ title: e.sources[0]?.title || '' }, { headline: e.headline, summary: e.summary, score: 0, model: 'claude-x', location: { name: e.place, country: e.countryCode, lat: e.lat, lon: e.lon, precision: e.precision } });
    if (l.precision === 'none' && e.precision !== 'none') { Object.assign(e, { lat: null, lon: null, precision: 'none', place: '', locateModelOnly: true, firstSeen: new Date(Date.now()).toISOString(), lastSeen: new Date(Date.now()).toISOString() }); delete e.locateTried; store.events.set(e.id, e); sent.push(p); continue; }
    const patch = e.lat == null ? null : await refine(e);
    if (patch) Object.assign(e, patch);
  }
  for (let i = 0; i < sent.length && [...store.events.values()].some((e) => e.locateModelOnly); i += 5) await ask('locate', async () => { await triage.locatePass(); return true; });
  await new Promise((r) => setTimeout(r, 8000)); // the lookups of what was just located
  const after = pins.map((p) => right(p.event, p.truth));
  const names = (test) => pins.filter((_, i) => test(i)).map((p) => `${p.event.headline.slice(0, 60)} -> ${p.event.place} ${p.event.lat?.toFixed(1)},${p.event.lon?.toFixed(1)}`);
  result.code = { scored: pins.length, rightBefore: pct(before.filter(Boolean).length, pins.length), rightAfter: pct(after.filter(Boolean).length, pins.length), sentBack: sent.map((p) => p.event.headline.slice(0, 60)), fixed: names((i) => !before[i] && after[i]), harmed: names((i) => before[i] && !after[i]), stillWrong: names((i) => !before[i] && !after[i]) };
  console.log('code', JSON.stringify(result.code, null, 1));
  save();
}

result.calls = { ...calls, msEach: Math.round(calls.ms / Math.max(1, calls.n)), outEach: Math.round(store.stats.outputTokens / Math.max(1, calls.n)) };
console.log('calls', JSON.stringify(result.calls));
save();
process.chdir(os.tmpdir());
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(0);
