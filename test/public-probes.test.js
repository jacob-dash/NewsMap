// Board card "Review 02": the public tier's /readyz must not drop every replica when PostgreSQL is away, and must
// answer within the kubelet's 1 s default timeout even when a database check would hang.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { createReadiness } = await import('../server/public-tier/probes.js');

test('ready while the feed is in memory, even with the database down and its check hanging', async () => {
  const dbState = { ok: false };
  let pings = 0;
  const readiness = createReadiness({ feed: { loaded: true }, dbState, ping: () => { pings++; return new Promise(() => {}); } });
  const t0 = Date.now();
  const r = readiness();
  assert.ok(Date.now() - t0 < 50, 'answers at once, never waits for the database');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, db: false });
  readiness(); readiness();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pings, 1, 'one database check at a time');
});

test('not ready until the feed has loaded', () => {
  const r = createReadiness({ feed: { loaded: false }, dbState: { ok: true }, ping: async () => true })();
  assert.equal(r.status, 503);
  assert.deepEqual(r.body, { ok: false, db: true });
});

test('the background check keeps the database state fresh and runs again once done', async () => {
  const dbState = { ok: false };
  let pings = 0;
  const ping = async () => { pings++; dbState.ok = true; return true; };
  const readiness = createReadiness({ feed: { loaded: true }, dbState, ping });
  readiness();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dbState.ok, true);
  assert.deepEqual(readiness().body, { ok: true, db: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pings, 2);
});

test('a check that throws does not break the probe', async () => {
  const readiness = createReadiness({ feed: { loaded: true }, dbState: { ok: false }, ping: async () => { throw new Error('boom'); } });
  assert.equal(readiness().status, 200);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(readiness().status, 200);
});
