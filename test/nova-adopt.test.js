// 2026-12-22: NewsMap restarted while the PC was at 100% CPU, `tasklist` did not answer in its 10 s, that was read as
// "nova.pid names some other program", and the file was deleted: Nova ran on with nobody checking or restarting her.
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('a process list that cannot be read is "unknown", never "not her"', async () => {
  const { isPython } = await import('../server/nova.js');
  const answers = (error, out) => (_file, _args, _opts, done) => done(error, out);
  const windows = { platform: 'win32' };
  assert.equal(await isPython(7, { ...windows, run: answers(null, '"pythonw.exe","7","Console","1","90,000 K"\r\n') }), true);
  assert.equal(await isPython(7, { ...windows, run: answers(null, 'INFO: No tasks are running which match the specified criteria.\r\n') }), false);
  assert.equal(await isPython(7, { ...windows, run: answers(null, '"chrome.exe","7","Console","1","90,000 K"\r\n') }), false);
  assert.equal(await isPython(7, { ...windows, run: answers(Object.assign(new Error('timed out'), { killed: true }), '') }), null);
});

test('nova.pid is only given up when it is known not to be her', async () => {
  const { pidVerdict } = await import('../server/nova.js');
  const says = (v) => async () => v;
  assert.equal(await pidVerdict(0, { check: says(true) }), 'none');
  assert.equal(await pidVerdict(7, { isAlive: () => true, check: says(true) }), 'hers');
  assert.equal(await pidVerdict(7, { isAlive: () => true, check: says(false) }), 'stale');
  assert.equal(await pidVerdict(7, { isAlive: () => true, check: says(null) }), 'unknown');
  assert.equal(await pidVerdict(7, { isAlive: () => false, check: () => { throw new Error('no need to ask'); } }), 'stale');
});
