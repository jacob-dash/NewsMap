// Faults found on 2026-12-24, each test written before its fix.
// Runs under scripts/test.mjs (empty temp folder, NEWSMAP_STORE=memory): no database and no live data are touched.
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.CLAUDE_MODE = 'off';
process.env.ANTHROPIC_API_KEY = '';
delete process.env.LLM_PROVIDER;
let store, state, triage;
before(async () => {
  ({ store } = await import('../server/store.js'));
  state = await import('../server/pg/state.js');
  triage = await import('../server/triage.js');
});
const HOUR = 3600_000;
const ago = (h) => new Date(Date.now() - h * HOUR).toISOString();
const ev = (id, headline, over = {}) => {
  const ts = over.firstSeen || ago(0);
  return { id, headline, summary: '', category: 'conflict', severity: 3, score: 70, lat: null, lon: null, place: '', country: '', countryCode: '', precision: 'none', createdAt: Date.now(), firstSeen: ts, lastUpdate: ts, lastSeen: ts, status: 'new', maxTrust: 1, sourceCount: 1, sources: [{ sourceId: `s-${id}`, name: 'Wire', title: headline, url: `https://x/${id}`, ts, trust: 1 }], updates: [], ...over };
};

// ---- A. the merge check ----
test('a full merge call goes out at once, also when a call holds fewer pairs than the usual minimum', () => {
  const now = Date.now(), wait = 15 * 60_000;
  assert.equal(triage.mergeDue({ waiting: 5, cap: 5, since: now, now }), true, 'a full Sphere call must not wait');
  assert.equal(triage.mergeDue({ waiting: 40, cap: 5, since: now, now }), true);
  assert.equal(triage.mergeDue({ waiting: 3, cap: 5, since: now, now }), false, 'a part-filled call waits for more pairs');
  assert.equal(triage.mergeDue({ waiting: 3, cap: 5, since: now - wait, now }), true, 'but not for ever');
  assert.equal(triage.mergeDue({ waiting: 10, cap: 60, since: now, now }), false, 'off Sphere the minimum is still 16');
  assert.equal(triage.mergeDue({ waiting: 16, cap: 60, since: now, now }), true);
  assert.equal(triage.mergeDue({ waiting: 0, cap: 5, since: 0, now }), false);
});

// ---- B. expired events and the archive ----
let restore = null;
afterEach(() => { restore?.(); restore = null; });
function databaseAway() {
  // isWriter() false is how a lost lock looks to write(); any other failure takes the same path.
  const t = state.memoryTables, real = t.archive.set, realDel = t.events.delete;
  t.archive.set = () => { throw Object.assign(new Error('Connection terminated due to connection timeout'), { code: 'ECONNRESET' }); };
  restore = () => { t.archive.set = real; t.events.delete = realDel; };
}
test('an expired event whose archive write fails keeps its row and is archived by a later save', async () => {
  const t = state.memoryTables;
  store.events.clear(); await store.flush({ force: true });
  store.upsertEvent(ev('old1', 'Bridge collapses in Genoa', { firstSeen: ago(100), lastUpdate: ago(90), lastSeen: ago(90) }));
  store.upsertEvent(ev('new1', 'Protest in Lima turns violent'));
  await store.flush({ force: true });
  assert.ok(t.events.has('old1'));
  databaseAway();
  store.prune();
  assert.ok(!store.events.has('old1'), 'it leaves the live map');
  await store.flush({ force: true });
  assert.ok(t.events.has('old1'), 'its row must stay until the archive has it');
  restore(); restore = null;
  await store.flush({ force: true });
  assert.ok(t.archive.has('old1'), 'archived by the next save that works');
  assert.ok(!t.events.has('old1'));
  assert.ok(t.events.has('new1'));
  assert.equal(t.archive.get('old1').data.archived, true);
});
test('an event deleted by hand is not archived', async () => {
  const t = state.memoryTables;
  store.upsertEvent(ev('del1', 'Deleted by the owner'));
  await store.flush({ force: true });
  store.events.delete('del1');
  await store.flush({ force: true });
  assert.ok(!t.events.has('del1') && !t.archive.has('del1'));
});

// ---- C. the status page rule must leave a starting Nova alone ----
test('a status page that is not up yet does not end a Nova that has just been seen', async () => {
  const { statusVerdict } = await import('../server/sites.js');
  const s = 1000;
  const wake = 120 * s;
  assert.equal(statusVerdict({ state: 'down', misses: 0, novaHealthy: true, novaSince: 0, now: 20 * s, wakeMs: wake }), 'wait');
  assert.equal(statusVerdict({ state: 'hung', misses: 20, novaHealthy: true, novaSince: 0, now: 60 * s, wakeMs: wake }), 'wait');
  assert.equal(statusVerdict({ state: 'down', misses: 1, novaHealthy: true, novaSince: 0, now: 130 * s, wakeMs: wake }), 'wait', 'one look is not enough');
  assert.equal(statusVerdict({ state: 'down', misses: 9, novaHealthy: true, novaSince: 0, now: 300 * s, wakeMs: wake }), 'restart');
  assert.equal(statusVerdict({ state: 'hung', misses: 9, novaHealthy: false, novaSince: 0, now: 300 * s, wakeMs: wake }), 'nova', 'when she does not answer either, her own supervisor decides');
  assert.equal(statusVerdict({ state: 'up', misses: 0, novaHealthy: true, novaSince: 0, now: 300 * s, wakeMs: wake }), 'none');
});

// ---- D. nova.pid ----
test('only a process list that names another program says "not her"; empty or odd output is "unknown"', async () => {
  const { isPython } = await import('../server/nova.js');
  const says = (out) => isPython(7, { platform: 'win32', run: (_f, _a, _o, done) => done(null, out) });
  assert.equal(await says(''), null);
  assert.equal(await says('\r\n'), null);
  assert.equal(await says('ERROR: The RPC server is unavailable.\r\n'), null);
  assert.equal(await says('"pythonw.exe","70","Services","0","90,000 K"\r\n'), null, 'a row about another process id');
  assert.equal(await says('"pythonw.exe","7","Services","0","90,000 K"\r\n'), true);
  assert.equal(await says('"chrome.exe","7","Console","1","90,000 K"\r\n'), false);
  assert.equal(await says('INFO: No tasks are running which match the specified criteria.\r\n'), false);
});

// ---- E. no site is started through its old Windows task ----
test('the site watch knows no scheduled task of the gateway, Flights or the homepage', async () => {
  const { config } = await import('../server/config.js');
  assert.deepEqual(Object.keys(config.sites).sort(), ['enabled', 'statusPage']);
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../server/sites.js', import.meta.url), 'utf8') + fs.readFileSync(new URL('../server/config.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /SphereAuth|SphereinSite|flightsTask|gatewayTask|runScheduledTask/);
});

// ---- F. earthquakes ----
test('an aftershock is not merged into, or attached to, the main quake', async () => {
  const { quakeMagnitude } = await import('../server/util.js');
  assert.equal(quakeMagnitude('M 7.1 - 45 km SSE of Hualien City, Taiwan'), 7.1);
  assert.equal(quakeMagnitude('Magnitude 6 earthquake strikes northern Japan'), 6);
  assert.equal(quakeMagnitude('5.8-magnitude quake hits Taiwan'), 5.8);
  assert.equal(quakeMagnitude('Terremoto de magnitud 6,2 sacude Chile'), 6.2);
  assert.equal(quakeMagnitude('Inflation rises 5.8 percent in Taiwan'), null);
  assert.equal(quakeMagnitude('M4 motorway closed after crash'), null);
  store.events.clear();
  const at = { category: 'disaster', countryCode: 'TW', place: 'Hualien', lat: 23.9, lon: 121.6, precision: 'city' };
  store.upsertEvent(ev('main', 'Magnitude 7.1 earthquake strikes near Hualien, Taiwan', { ...at, firstSeen: ago(2) }));
  store.upsertEvent(ev('after', 'Magnitude 5.8 earthquake strikes near Hualien, Taiwan', { ...at, firstSeen: ago(1) }));
  assert.equal(store.mergeDuplicates(), 0);
  assert.equal(store.events.size, 2);
  assert.equal(store.findFuzzyMatch('Magnitude 5.8 earthquake strikes near Hualien, Taiwan, no tsunami', 24, 0.6).id, 'after');
  assert.equal(store.findFuzzyMatch('Magnitude 6.4 earthquake strikes near Hualien, Taiwan', 24, 0.6), null);
  // Agencies revise a magnitude by a tenth or two: that is one quake.
  store.upsertEvent(ev('main2', 'Magnitude 7.2 earthquake strikes near Hualien, Taiwan', { ...at, firstSeen: ago(1.9) }));
  assert.equal(store.mergeDuplicates(), 1);
});
test('two incidents in one city are not merged on a few shared words', () => {
  store.events.clear();
  const at = { category: 'crime', countryCode: 'ZA', place: 'Johannesburg', lat: -26.2, lon: 28.05, precision: 'city' };
  store.upsertEvent(ev('j1', 'Gunmen kill four in Johannesburg tavern shooting', { ...at, firstSeen: ago(3) }));
  store.upsertEvent(ev('j2', 'Gunmen kill four in Johannesburg taxi rank attack', { ...at, firstSeen: ago(1) }));
  assert.equal(store.mergeDuplicates(), 0);
  assert.equal(store.duplicateCandidates(0.3, 0.6, 24).length, 1, 'the model is still asked');
});
test('two quakes from one catalogue are two quakes, whatever their magnitudes', () => {
  store.events.clear();
  const usgs = (id, mag, h) => ev(id, `M ${mag} - 45 km SSE of Hualien City, Taiwan`, { category: 'disaster', direct: true, firstSeen: ago(h), sources: [{ sourceId: 'usgs', name: 'USGS', title: `M ${mag} - 45 km SSE of Hualien City, Taiwan`, url: `https://usgs/${id}`, ts: ago(h), trust: 3 }] });
  store.upsertEvent(usgs('u1', '5.1', 1)); store.upsertEvent(usgs('u2', '5.2', 0.8));
  assert.equal(store.mergeDuplicates(), 0);
});
test('the same headline with another number in it is not a repeat', () => {
  const it = (id, title) => ({ id, title, sourceId: 'x', ts: ago(0) });
  assert.equal(triage.isRepeatTitle(it('1', 'Magnitude 7.1 earthquake strikes Taiwan coast')), false);
  assert.equal(triage.isRepeatTitle(it('2', 'Magnitude 7.1 earthquake strikes Taiwan coast')), true);
  assert.equal(triage.isRepeatTitle(it('3', 'Magnitude 5.8 earthquake strikes Taiwan coast')), false);
  assert.equal(triage.isRepeatTitle(it('4', 'Blast in Kabul market kills 12')), false);
  assert.equal(triage.isRepeatTitle(it('5', 'Blast in Kabul market kills 30')), false);
});

// ---- D, second half: who is looked after ----
async function fakeNova() {
  const fs = await import('node:fs'), path = await import('node:path'), { EventEmitter } = await import('node:events');
  const { config } = await import('../server/config.js');
  const { _test } = await import('../server/nova.js');
  fs.mkdirSync('data', { recursive: true }); fs.mkdirSync('nova/app', { recursive: true }); fs.writeFileSync('nova/app/server.py', '');
  config.nova.dir = path.resolve('nova'); config.nova.python = 'python'; config.nova.enabled = true;
  for (const f of Object.values(_test.files)) fs.rmSync(f, { force: true });
  _test.reset();
  const w = { now: 1e12, healthy: true, listening: false, ended: [], spawned: 0, verdict: 'none', child: null };
  Object.assign(_test.deps, {
    now: () => w.now, checkHealth: async () => w.healthy, listening: async () => w.listening, pidVerdict: async (pid) => (pid ? w.verdict : 'none'),
    end: async (pid) => { w.ended.push(pid); w.listening = false; w.verdict = 'stale'; w.child?.emit('exit', 1); },
    spawn: () => { w.spawned++; w.listening = true; w.verdict = 'hers'; w.child = Object.assign(new EventEmitter(), { pid: process.pid, unref() {} }); return w.child; },
  });
  const look = async (n = 1, step = 15_000) => { for (let i = 0; i < n; i++) { w.now += step; await _test.look(); } };
  return { w, look, files: _test.files, fs, done: () => _test.reset() };
}

test('a Nova this NewsMap started is checked too: hung, she is ended and started again', async () => {
  const { w, look, done } = await fakeNova();
  try {
    await look();
    assert.equal(w.spawned, 1);
    await look(12); // healthy
    assert.deepEqual(w.ended, []);
    w.healthy = false;
    await look(7);
    assert.deepEqual(w.ended, [], 'a short stall is not a hang');
    await look(3);
    assert.equal(w.ended.length, 1);
    w.healthy = true;
    await look(4);
    assert.equal(w.spawned, 2);
  } finally { done(); }
});
test('checks this process makes late are not held against her', async () => {
  const { w, look, done } = await fakeNova();
  try {
    await look(); await look(12);
    w.healthy = false;
    await look(30, 60_000); // each look runs 45 s after it was due: the PC is starved
    assert.deepEqual(w.ended, []);
  } finally { done(); }
});
test('a lost nova.pid is put back while she runs, also by a NewsMap that never saw her', async () => {
  const { w, look, files, fs, done } = await fakeNova();
  try {
    await look();
    fs.unlinkSync(files.PID_FILE);
    await look();
    assert.equal(fs.readFileSync(files.PID_FILE, 'utf8'), String(process.pid));
    // Another NewsMap: no memory of her, and no nova.pid.
    const { _test } = await import('../server/nova.js');
    _test.reset(); fs.unlinkSync(files.PID_FILE);
    await look();
    assert.equal(fs.readFileSync(files.PID_FILE, 'utf8'), String(process.pid));
    assert.equal(w.spawned, 1);
    w.healthy = false; await look(9);
    assert.equal(w.ended.length, 1, 'and she is looked after again');
  } finally { done(); }
});
test('an unreadable process list neither deletes nova.pid nor stops the checks', async () => {
  const { w, look, files, fs, done } = await fakeNova();
  try {
    await look();
    const { _test } = await import('../server/nova.js');
    _test.reset();
    await look();
    w.verdict = 'unknown';
    await look(12);
    assert.ok(fs.existsSync(files.PID_FILE));
    w.healthy = false; await look(12);
    assert.equal(w.ended.length, 0, 'nothing is ended on an id that could not be checked');
    w.verdict = 'hers'; await look(2);
    assert.equal(w.ended.length, 1);
  } finally { done(); }
});
