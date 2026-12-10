// The AnimeViewer keep-alive must not start the site after Nova's "stop" removed the on-note, even when the note
// goes while a check is waiting on the site. A temp folder stands in for Nova's; nothing is started or ended.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('the anime site is not started again when its on-note is removed during a check', async () => {
  const oldCwd = process.cwd(), oldDir = process.env.NOVA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newsmap-animesite-'));
  const flag = path.join(dir, 'data', 'anime-site.on');
  fs.mkdirSync(path.dirname(flag));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ anime_port: 1 }));
  process.chdir(dir);
  process.env.NOVA_DIR = dir;
  try {
    const { _test, animeSiteStatus } = await import('../server/animesite.js');
    const started = [], ended = [];
    Object.assign(_test.deps, { listening: async () => false, endHung: async (port) => { ended.push(port); }, launch: (s) => { started.push(s.port); } });

    // Down, and meant to be on: started, as before.
    fs.writeFileSync(flag, 'on');
    _test.deps.healthy = async () => false;
    await _test.check();
    assert.deepEqual(started, [1]);

    // Nova's stop (note removed, site ended) lands while the check waits on /healthz: not started.
    _test.deps.healthy = async () => { fs.unlinkSync(flag); return false; };
    await _test.check();
    assert.deepEqual(started, [1], 'no start after the note is gone');

    // The same while the port is being looked at.
    fs.writeFileSync(flag, 'on');
    _test.deps.healthy = async () => false;
    _test.deps.listening = async () => { fs.unlinkSync(flag); return false; };
    await _test.check();
    assert.deepEqual(started, [1]);
    assert.deepEqual(ended, [], 'and nothing is ended for it');
    assert.equal(animeSiteStatus().running, false);

    // Answering: left alone.
    fs.writeFileSync(flag, 'on');
    _test.deps.healthy = async () => true;
    await _test.check();
    assert.deepEqual(started, [1]);
    assert.equal(animeSiteStatus().running, true);
  } finally {
    process.chdir(oldCwd);
    if (oldDir === undefined) delete process.env.NOVA_DIR; else process.env.NOVA_DIR = oldDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the anime health check takes the plain ok and the shared JSON body', async () => {
  const { healthBody } = await import('../server/animesite.js');
  assert.equal(healthBody('ok\n'), true);
  assert.equal(healthBody('{"ok":true,"providers":3}'), true);
  assert.equal(healthBody('{"ok":false}'), false);
  assert.equal(healthBody('{"ok":"true"}'), false);
  assert.equal(healthBody('<html>'), false);
  assert.equal(healthBody(''), false);
});
