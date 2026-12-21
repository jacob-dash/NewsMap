// A backlog the model cannot keep up with must not hold fresh news back: items left waiting past backlogMaxAgeHours
// are dropped from every triage queue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../server/config.js';
import { store } from '../server/store.js';
import { pruneStale } from '../server/triage.js';

test('queued items older than backlogMaxAgeHours are dropped from all three queues', () => {
  const saved = config.backlogMaxAgeHours, now = Date.parse('2026-12-18T20:00:00Z');
  const at = (h) => new Date(now - h * 3600_000).toISOString();
  try {
    config.backlogMaxAgeHours = 6;
    store.queue.push({ id: 'q-old', ts: at(7) }, { id: 'q-new', ts: at(1) });
    store.wideQueue.push({ id: 'w-old', ts: at(30) }, { id: 'w-nodate', qAt: now - 60_000 });
    store.candidates.push({ id: 'c-old', ts: at(6.5) }, { id: 'c-new', ts: at(5) });
    const before = store.stats.stale || 0;
    assert.equal(pruneStale(now), 3);
    assert.equal(store.stats.stale - before, 3);
    const ids = (q) => q.map((it) => it.id).filter((id) => /^[qwc]-/.test(id));
    assert.deepEqual(ids(store.queue), ['q-new']);
    assert.deepEqual(ids(store.wideQueue), ['w-nodate']);
    assert.deepEqual(ids(store.candidates), ['c-new']);
    config.backlogMaxAgeHours = 0;
    store.queue.push({ id: 'q-ancient', ts: at(100) });
    assert.equal(pruneStale(now), 0);
  } finally {
    config.backlogMaxAgeHours = saved;
    for (const k of ['queue', 'wideQueue']) store[k].splice(0, store[k].length, ...store[k].filter((it) => !/^[qwc]-/.test(it.id)));
    store.candidates = store.candidates.filter((it) => !/^[qwc]-/.test(it.id));
  }
});
