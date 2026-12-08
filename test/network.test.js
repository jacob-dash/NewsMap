import { test } from 'node:test';
process.env.ALLOW_PRIVATE_FEEDS = 'true'; // the fixtures below are served from localhost
import assert from 'node:assert/strict';
import http from 'node:http';
import { readText, readBytes, decodeText, withPollDeadline, isPrivateAddress, assertPublicUrl, safeFetch, isRefused } from '../server/ingest/network.js';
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

test('feed URLs may not target private or loopback addresses', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.10', '172.20.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:0001', '::ffff:a00:1', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::10.0.0.1', '64:ff9b:1::1',
    '2002:7f00:1::', '2001:0:4136:e378::1', 'fe80::1%eth0', '::', '198.18.0.1', '192.0.0.8', 'not an address']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::']) assert.equal(isPrivateAddress(ip), false, ip);
  const was = process.env.ALLOW_PRIVATE_FEEDS; delete process.env.ALLOW_PRIVATE_FEEDS;
  try {
    await assert.rejects(assertPublicUrl('http://127.0.0.1:3001/api/status'), /private/);
    await assert.rejects(assertPublicUrl('http://[::1]/x'), /private/);
    await assert.rejects(assertPublicUrl('http://[::ffff:127.0.0.1]:3001/'), /private/);
    await assert.rejects(assertPublicUrl('http://[64:ff9b::7f00:1]/'), /private/);
    await assert.rejects(assertPublicUrl('http://no-such-host.invalid/feed'), /DNS lookup failed/);
    // The connection itself is checked too: a name that resolves to loopback is refused when the socket connects,
    // even when the up-front check is skipped (as after a DNS answer that changed in between).
    await assert.rejects(safeFetch('http://localhost:39417/'), (e) => isRefused(e));
    await assert.rejects(assertPublicUrl('file:///c:/windows/win.ini'), /http/);
    await assertPublicUrl('https://8.8.8.8/feed');
  } finally { if (was != null) process.env.ALLOW_PRIVATE_FEEDS = was; }
});

test('binary bodies are capped while they stream', async () => {
  assert.equal((await readBytes(new Response(new Uint8Array(6)), 8)).length, 6);
  await assert.rejects(readBytes(new Response(new Uint8Array(16)), 8), /size limit/);
});

test('feed text is decoded in the charset it declares, and mislabelled UTF-8 stays UTF-8', () => {
  const cp1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]); // "Привет" in windows-1251
  assert.equal(decodeText(cp1251, 'application/rss+xml; charset=windows-1251'), 'Привет');
  const xml = Buffer.concat([Buffer.from('<?xml version="1.0" encoding="windows-1251"?><t>'), cp1251, Buffer.from('</t>')]);
  assert.equal(decodeText(xml, 'text/xml'), '<?xml version="1.0" encoding="windows-1251"?><t>Привет</t>');
  const utf8 = Buffer.from('Ünïcödé 東京', 'utf8');
  assert.equal(decodeText(utf8, 'text/xml; charset=ISO-8859-1'), 'Ünïcödé 東京'); // a common server mislabel
  assert.equal(decodeText(utf8, ''), 'Ünïcödé 東京');
  assert.equal(decodeText(Buffer.from([0x93, 0xfa, 0x96, 0x7b]), 'text/html; charset=Shift_JIS'), '日本');
  assert.equal(decodeText(Buffer.from('plain'), 'text/plain; charset=no-such-charset'), 'plain');
});
