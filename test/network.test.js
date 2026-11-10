import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readText, withPollDeadline } from '../server/ingest/network.js';
import { fetchFeedText } from '../server/ingest/fetchers.js';

test('oversized streamed feeds cancel their response body', async () => {
  let canceled = false;
  const body = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(16)); }, cancel() { canceled = true; } });
  await assert.rejects(readText(new Response(body), 8), /size limit/);
  assert.equal(canceled, true);
});

test('oversized declared bodies are canceled before buffering', async () => {
  let canceled = false;
  const body = new ReadableStream({ cancel() { canceled = true; } });
  await assert.rejects(readText(new Response(body, { headers: { 'content-length': '100' } }), 8), /size limit/);
  assert.equal(canceled, true);
});

test('a timed-out poll aborts the underlying operation', async () => {
  let aborted = false;
  await assert.rejects(withPollDeadline((signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
  }), 20), /poll deadline/);
  assert.equal(aborted, true);
  assert.equal(await withPollDeadline(async () => 'ok', 100), 'ok');
});

test('a stalled HTTP feed is disconnected when its poll deadline expires', async () => {
  let closed;
  const disconnected = new Promise((r) => { closed = r; });
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
    res.write('<rss>');
    res.on('close', closed);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(withPollDeadline((signal) => fetchFeedText(`http://127.0.0.1:${server.address().port}`, { signal }), 150), /poll deadline/);
    let timer;
    try { await Promise.race([disconnected, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('HTTP request was not canceled')), 2000); })]); }
    finally { clearTimeout(timer); }
  } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
});
