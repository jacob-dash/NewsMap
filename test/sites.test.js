import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { probe } from '../server/sites.js';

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
