import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { findAnimdl, streamArgs, launchScript, openAnimdl } from '../server/animdl.js';
import { parseTitle } from '../server/watch.js';

test('AnimDL finds the user installation and honors the configured folder', () => {
  const root = path.join('C:', 'Users', 'example', 'animdl');
  assert.deepEqual(findAnimdl({ USERPROFILE: path.dirname(root) }, () => true), { root, exe: path.join(root, '.venv', 'Scripts', 'animdl.exe') });
  assert.equal(findAnimdl({ ANIMDL_DIR: 'D:\\Anime Tools' }, () => true).root, 'D:\\Anime Tools');
  assert.equal(findAnimdl({}, () => false), null);
});

test('stream arguments select exactly one episode and keep titles as data', () => {
  assert.deepEqual(streamArgs({ title: ' Frieren ' }), ['-x', 'stream', '-r', '1', '--', 'Frieren']);
  assert.deepEqual(streamArgs({ title: '--help & $(exit)', episode: 19 }), ['-x', 'stream', '-r', '19', '--', '--help & $(exit)']);
  for (const title of ['', 'a\nexit', 'a'.repeat(201)]) assert.throws(() => streamArgs({ title }));
  for (const episode of [-1, 1.2, NaN, 100001]) assert.throws(() => streamArgs({ title: 'Frieren', episode }));
});

test('launch reports missing installation, spawn failure and console creation result', async () => {
  const target = { title: 'Frieren', episode: 5 };
  assert.equal((await openAnimdl(target, { platform: 'linux' })).opened, false);
  assert.equal((await openAnimdl(target, { platform: 'win32', find: () => null })).opened, false);
  for (const event of ['error', 'exit']) for (const code of [0, 1]) {
    let options;
    const result = await openAnimdl(target, { platform: 'win32', find: () => ({ root: 'C:\\animdl', exe: 'C:\\animdl\\animdl.exe' }), spawnProcess: (_exe, _args, opts) => {
      options = opts;
      const child = new EventEmitter();
      queueMicrotask(() => child.emit(event, code));
      return child;
    } });
    assert.equal(result.opened, event === 'exit' && code === 0);
    assert.equal(options.windowsHide, true);
    assert.equal(options.env.ANILIST_CLIENT_SECRET, undefined);
  }
});

test('PowerShell session preserves Unicode, quotes and shell characters without executing them', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'newsmap animdl '));
  try {
    const exe = path.join(root, 'capture.ps1');
    fs.writeFileSync(exe, '$args | ConvertTo-Json -Compress | Write-Output');
    const title = '葬送 Frieren "quoted" & $(throw "executed") ` ; --help';
    const script = launchScript({ root, exe }, streamArgs({ title, episode: 7 }));
    const base64 = script.match(/'-EncodedCommand', '([^']+)'/)[1];
    const session = Buffer.from(base64, 'base64').toString('utf16le').replace("Read-Host 'Press Enter to close'", '');
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from("[Console]::OutputEncoding = [Text.Encoding]::UTF8\n" + session, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim().split(/\r?\n/)[0]), streamArgs({ title, episode: 7 }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('AnimDL browser player titles remain compatible with watch detection', () => {
  assert.deepEqual(parseTitle('[Window Video] Sousou no Frieren: Episode 5 — LibreWolf'), { title: 'Sousou no Frieren', episode: 5, season: null });
});
