// Unhandled errors end up in the table sphere_errors: the route's template, never what was asked for, and no text.
// Needs a throwaway PostgreSQL (SPHERE_TEST_DATABASE_URL); its table sphere_errors is dropped first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

const PG = process.env.SPHERE_TEST_DATABASE_URL;

test('nothing is recorded with the in-memory store, and reporting is still safe', async () => {
  const { errors, reportRequest } = await import('../server/pg/errors.js?memory');
  reportRequest(new Error('x'), undefined);
  assert.equal(errors.rows().length, 0);
});

test('a failed request is one row', { skip: !PG && 'SPHERE_TEST_DATABASE_URL not set' }, async () => {
  process.env.NEWSMAP_DATABASE_URL = PG;
  delete process.env.NEWSMAP_STORE;
  const { getPool, closePool } = await import('../server/pg/conn.js');
  await getPool().query('drop table if exists sphere_errors');
  const { errors, reportRequest } = await import('../server/pg/errors.js?pg');
  const app = express();
  app.get('/api/things/:id', () => { throw new TypeError('Jane Example is not a function'); });
  app.use((err, req, res, _next) => { reportRequest(err, req); res.status(500).end(); });
  const server = http.createServer(app).listen(0, '127.0.0.1');
  try {
    await new Promise((r) => server.once('listening', r));
    for (let i = 0; i < 3; i++) assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/things/jane-${i}?q=secret`)).status, 500);
    assert.equal(await errors.flush(), true);
    const { rows } = await getPool().query('select app, kind, message, route, count from sphere_errors');
    assert.deepEqual(rows, [{ app: 'newsmap', kind: 'TypeError', message: '', route: 'GET /api/things/:id', count: 3 }]);
  } finally {
    await errors.close();
    server.close();
    await closePool();
  }
});
