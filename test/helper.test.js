import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { nativeHelper } from '../server/helper.js';
import { createClipboardHistory, CLIP_TTL } from '../server/clipboard.js';

const run = (exe, args, ms = 4000) => new Promise((resolve) => {
  const child = spawn(exe, args, { windowsHide: true });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { out += d; if (out.includes('--\n')) child.kill(); });
  const t = setTimeout(() => child.kill(), ms);
  child.on('exit', (code) => { clearTimeout(t); resolve({ code, out }); });
});

test('nm-helper builds and reports window titles in batches ending with "--"', { skip: process.platform !== 'win32' }, async () => {
  const exe = await nativeHelper();
  assert.ok(exe, 'the helper should build with the in-box C# compiler');
  const { out } = await run(exe, ['titles', String(process.pid), '1', 'no-such-process-nm']);
  assert.equal(out, '--\n');
});

test('nm-helper refuses bad arguments and exits when its parent is gone', { skip: process.platform !== 'win32' }, async () => {
  const exe = await nativeHelper();
  assert.equal((await run(exe, ['titles'])).code, 2);
  assert.equal((await run(exe, ['nonsense', String(process.pid)])).code, 2);
  // PID 0 is never a parent it can wait on: it must exit at once rather than run forever.
  assert.equal((await run(exe, ['clipboard', '0'])).code, 0);
  // A parent that exits takes the helper with it.
  const parent = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600)']);
  const started = Date.now();
  assert.equal((await run(exe, ['clipboard', String(parent.pid)], 8000)).code, 0);
  assert.ok(Date.now() - started < 5000);
});

test('clipboard history prune drops expired copies without a read', () => {
  let now = 1_000;
  const h = createClipboardHistory(() => now);
  h.add('first copy');
  now += CLIP_TTL + 1;
  h.prune();
  now -= CLIP_TTL + 1; // even if the clock went back, the pruned copy is gone
  assert.equal(h.list().length, 0);
});
