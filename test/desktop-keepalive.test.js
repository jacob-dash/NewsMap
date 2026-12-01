import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopKeepalive } from '../server/desktop-keepalive.js';

test('starts a missing managed helper, leaves running/manual/one-shot helpers alone, and recovers after exit', async () => {
  const started = [];
  let live = [];
  const managed = { id: 'screen-translate', keepRunning: true, args: [] };
  const job = desktopKeepalive({
    tools: () => [managed, { id: 'manual' }, { id: 'once', keepRunning: true, once: true }],
    running: async () => live,
    matches: (tool, list) => list.filter((id) => id === tool.id),
    launch: async (tool) => started.push(tool.id),
  });
  await job.tick();
  live = ['screen-translate'];
  await job.tick();
  assert.deepEqual(started, ['screen-translate']);
  live = [];
  await job.tick();
  assert.deepEqual(started, ['screen-translate', 'screen-translate']);
  managed.keepRunning = false;
  await job.tick();
  assert.equal(started.length, 2);
});

test('overlapping rounds do not spawn duplicates; a failed launch is retried', async () => {
  let release, launches = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const job = desktopKeepalive({
    tools: () => [{ id: 'screen-translate', keepRunning: true, args: [] }],
    running: async () => { await gate; return []; },
    matches: () => [],
    launch: async () => { if (++launches === 1) throw new Error('missing Python'); },
  });
  const first = job.tick();
  await job.tick();
  release();
  await first;
  assert.equal(launches, 1);
  assert.match(job.status.error, /missing Python/);
  await job.tick();
  assert.equal(launches, 2);
  assert.equal(job.status.error, null);
});
