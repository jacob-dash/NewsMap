import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { decide, probe } from '../server/sites.js';

test('site watch starts a site with nothing listening, and restarts a hung one only after a minute', () => {
  assert.equal(decide('up', 0, Infinity, 60_000), 'none');
  assert.equal(decide('down', 0, Infinity, 60_000), 'start');
  assert.equal(decide('hung', 1, Infinity, 60_000), 'wait');
  assert.equal(decide('hung', 2, Infinity, 60_000), 'wait');
  assert.equal(decide('hung', 3, Infinity, 60_000), 'restart');
});

test('site watch leaves a site it just started alone while it wakes up', () => {
  assert.equal(decide('down', 0, 10_000, 60_000), 'wait');
  assert.equal(decide('hung', 5, 59_000, 60_000), 'wait');
  assert.equal(decide('down', 0, 61_000, 60_000), 'start');
});

test('site probe tells up, hung and down apart, and sends the Host it is given', async () => {
  let seenHost = '';
  const srv = http.createServer((req, res) => {
    seenHost = req.headers.host;
    if (req.url === '/slow') return; // never answers
    res.statusCode = req.url === '/broken' ? 503 : 200; res.end('ok');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal(await probe(`${base}/healthz`, 'auth.example.test'), 'up');
    assert.equal(seenHost, 'auth.example.test');
    assert.equal(await probe(`${base}/broken`), 'hung');
    assert.equal(await probe(`${base}/slow`), 'hung');
  } finally { srv.closeAllConnections(); await new Promise((r) => srv.close(r)); }
  assert.equal(await probe(base + '/'), 'down');
});
