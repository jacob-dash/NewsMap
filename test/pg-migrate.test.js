// migrate() raises the session's lock and statement timeouts around the migration lock (Review 09: the role now has
// lock_timeout 5 s, which would end the wait for another copy that is migrating) and resets them before the
// connection goes back to the pool. A fake pool records the statements; no database is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, migrationFiles } from '../server/pg/migrate.js';

function fakePool({ failReset = false, done = [] } = {}) {
  const sent = [], released = [];
  const client = {
    async query(sql) {
      sent.push(String(sql));
      if (failReset && /^RESET/.test(sql)) throw new Error('connection lost');
      if (/SELECT version FROM schema_migrations/.test(sql)) return { rows: done.map((version) => ({ version })) };
      return { rows: [] };
    },
    release(err) { released.push(err); },
  };
  return { sent, released, async connect() { return client; } };
}

test('migrate raises the timeouts before waiting for the lock and resets them after', async () => {
  const all = migrationFiles().map((m) => m.version);
  const p = fakePool({ done: all });
  assert.equal(await migrate(p, { log: () => {} }), 0);
  const at = (re) => p.sent.findIndex((s) => re.test(s));
  const set = at(/SET lock_timeout = '120s'; SET statement_timeout = 0/), lock = at(/pg_advisory_lock\(/);
  const unlock = at(/pg_advisory_unlock\(/), reset = at(/RESET lock_timeout; RESET statement_timeout/);
  assert.ok(set >= 0 && set < lock, 'timeouts raised before the lock wait');
  assert.ok(unlock >= 0 && reset > unlock, 'reset after the unlock');
  assert.deepEqual(p.released, [undefined], 'connection returned to the pool');
});

test('a connection whose reset fails is dropped, not returned to the pool', async () => {
  const p = fakePool({ failReset: true, done: migrationFiles().map((m) => m.version) });
  await migrate(p, { log: () => {} });
  assert.equal(p.released.length, 1);
  assert.ok(p.released[0] instanceof Error, 'release(err) destroys the connection');
});
