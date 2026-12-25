// Races found on 2026-12-09: settings.json written by two toggles at once, and the "is one running? then start one"
// checks around Nova and her Discord bridge, which two starters could both pass. Temp folders only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { updateJsonFile, writeFileAtomic } from '../server/util.js';
import { takeLock, dropLock } from '../server/pidlock.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newsmap-races-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('50 overlapping settings saves leave valid JSON holding the last state and the other keys', async () => {
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ theme: 'dark', disabledSources: ['old'] }));
  // As the scheduler does it: the set changes, and each save takes the list when its turn comes.
  const disabled = new Set();
  const saves = [];
  for (let i = 0; i < 50; i++) {
    if (i % 3 === 2) disabled.delete(`src-${i - 1}`); else disabled.add(`src-${i}`);
    saves.push(updateJsonFile(file, () => ({ disabledSources: [...disabled] })));
    // A reader in between never sees a cut-off file.
    saves.push(fs.promises.readFile(file, 'utf8').then((text) => { JSON.parse(text); }));
  }
  await Promise.all(saves);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.disabledSources, [...disabled]);
  assert.equal(saved.theme, 'dark', 'keys of other features are kept');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temp files left');
});

test('a change sees what the change before it saved, and a broken or missing file counts as empty', async () => {
  const file = path.join(dir, 'counter.json');
  await Promise.all(Array.from({ length: 30 }, () => updateJsonFile(file, (now) => ({ n: (now.n || 0) + 1 }))));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 30);
  fs.writeFileSync(file, '{"n": 3');   // cut off, as the old writer could leave it
  assert.deepEqual(await updateJsonFile(file, () => ({ ok: true })), { ok: true });
  // A failed change does not block the ones after it.
  await assert.rejects(updateJsonFile(file, () => { throw new Error('no'); }));
  assert.deepEqual(await updateJsonFile(file, () => ({ again: 1 })), { ok: true, again: 1 });
});

test('writeFileAtomic tries again when Windows refuses the rename for a moment', async () => {
  const file = path.join(dir, 'busy.json');
  const real = fs.renameSync; // sphere-kit's writeAtomic renames synchronously
  let refusals = 3;
  fs.renameSync = (...a) => { if (refusals-- > 0) throw Object.assign(new Error('busy'), { code: 'EPERM' }); return real(...a); };
  try { await writeFileAtomic(file, 'saved'); } finally { fs.renameSync = real; }
  assert.ok(refusals < 0, 'the rename was retried');
  assert.equal(fs.readFileSync(file, 'utf8'), 'saved');
});

// A child process that says it is ready, tries for the lock when `go` appears, prints won/lost, and stays up until `end`
// appears: on a busy PC a late one would otherwise find the winner gone, and rightly take its lock.
const lockFile = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'pidlock.js')).href;
const taker = (lock, go, end) => { const c = {}; c.ready = new Promise((ready) => { c.answer = new Promise((resolve, reject) => {
  const code = `
    import fs from 'node:fs';
    const { takeLock } = await import(${JSON.stringify(lockFile)});
    console.log('ready');
    while (!fs.existsSync(${JSON.stringify(go)})) ;
    console.log(takeLock(${JSON.stringify(lock)}, { staleMs: 120000 }) ? 'won' : 'lost');
    const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(end)})) clearInterval(wait); }, 50);
    setTimeout(() => process.exit(), 60_000).unref();`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  p.stdout.on('data', (d) => { out += d; if (out.includes('ready')) ready(); const m = /won|lost/.exec(out); if (m) resolve(m[0]); });
  p.once('error', reject);
  c.gone = new Promise((r) => p.once('exit', () => { ready(); resolve('died'); r(); }));
}); }); return c; };

test('of six starters at the same moment exactly one takes the lock', async () => {
  for (const leftover of [null, '999999999', '']) {   // no lock, one left by a dead process, an empty one from a crash
    const lock = path.join(dir, `race-${String(leftover)}.starting`), go = `${lock}.go`, end = `${lock}.end`;
    if (leftover !== null) { fs.writeFileSync(lock, leftover); const old = new Date(Date.now() - 10_000); fs.utimesSync(lock, old, old); }
    const all = Array.from({ length: 6 }, () => taker(lock, go, end));
    await Promise.all(all.map((c) => c.ready));   // all six are spinning on `go` now
    fs.writeFileSync(go, '');
    const results = await Promise.all(all.map((c) => c.answer));
    fs.writeFileSync(end, '');
    await Promise.all(all.map((c) => c.gone));
    assert.equal(results.filter((r) => r === 'won').length, 1, `leftover ${JSON.stringify(leftover)}: ${results.join(',')}`);
    assert.equal(results.filter((r) => r === 'lost').length, 5);
  }
});

test('a lock is held while its process lives, and replaced when its process is gone or it is too old', () => {
  const lock = path.join(dir, 'held.starting');
  assert.equal(takeLock(lock), true);
  assert.equal(takeLock(lock), false, 'held by a live process (this one)');
  // Its process id is running, but the lock is older than a start ever takes: the id was handed to another program.
  const old = new Date(Date.now() - 300_000); fs.utimesSync(lock, old, old);
  assert.equal(takeLock(lock), false, 'age does not count unless asked for');
  assert.equal(takeLock(lock, { staleMs: 120_000 }), true);
  fs.writeFileSync(lock, '999999999');
  dropLock(lock);
  assert.equal(fs.existsSync(lock), true, "another process's lock is not ours to drop");
  assert.equal(takeLock(lock), true, 'left by a process that is gone');
  dropLock(lock);
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('held.starting')), [], 'nothing left beside it');
});
