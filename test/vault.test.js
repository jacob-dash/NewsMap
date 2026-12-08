import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s)); });

test('vault: signed-in only, and the engine sees a clean request', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-test-vault-'));
  const oldCwd = process.cwd();
  const seen = [];
  // Stand-in for the archive engine.
  const engine = await listen((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url.startsWith('/api/')) { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"ok":true}'); }
      if (req.url.startsWith('/media/')) { res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-3/10', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400', 'Set-Cookie': 'x=1' }); return res.end('abcd'); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html>\n<html lang="en"><link href="/app.css"><a href="/g/1/">x</a><a href="https://example.org/">y</a><script src="/app.js"></script>');
    });
  });
  let server;
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    await fs.writeFile('.env', `ADMIN_PASSWORD_HASH=scrypt$${'0'.repeat(32)}$${'0'.repeat(64)}\nVAULT_DIR=${dir.replace(/\\/g, '/')}\nVAULT_PORT=${engine.address().port}\n`);
    const { vaultRoutes } = await import('../server/routes/vault.js');
    const { proxyVault } = await import('../server/vault.js');
    const app = express();
    app.use(express.json());
    vaultRoutes(app);
    app.use('/open', proxyVault); // the same forwarder without the session check
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    // No session (a visitor through the tunnel; this PC itself would be the owner): a page visit goes to the sign-in
    // form, everything else is refused, and nothing reaches the engine.
    const TUNNEL = { 'CF-Ray': 'x', 'CF-Connecting-IP': '203.0.113.9' };
    let r = await fetch(`${base}/vault/g/5/`, { headers: { ...TUNNEL, Accept: 'text/html' }, redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), `/admin?next=${encodeURIComponent('/vault/g/5/')}`);
    for (const [url, init] of [['/vault/api/galleries', {}], ['/vault/media/videos/1/video.mp4', {}], ['/vault/api/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"input":"1"}' }], ['/vault/api/galleries/1', { method: 'DELETE' }]]) {
      r = await fetch(base + url, { ...init, headers: { ...TUNNEL, ...init.headers } });
      assert.equal(r.status, 401, url);
    }
    assert.equal(seen.length, 0);

    // Forwarding: the page shell is re-pointed at the prefix; external links are left alone.
    r = await fetch(`${base}/open/g/5/`, { headers: { Cookie: 'news_session=secret', Origin: 'http://evil.example', 'X-Forwarded-For': '9.9.9.9' } });
    const html = await r.text();
    assert.match(html, /<html lang="en" data-base="\/vault">/);
    assert.match(html, /href="\/vault\/app\.css"/); assert.match(html, /src="\/vault\/app\.js"/); assert.match(html, /href="\/vault\/g\/1\/"/);
    assert.match(html, /href="https:\/\/example\.org\/"/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    // The engine never sees the visitor's cookies, origin or address, and gets its own Host and marker.
    const h = seen.at(-1).headers;
    assert.equal(seen.at(-1).url, '/g/5/');
    assert.equal(h.host, `127.0.0.1:${engine.address().port}`);
    assert.equal(h['x-doujinvault'], '1');
    for (const k of ['cookie', 'origin', 'x-forwarded-for', 'referer']) assert.equal(h[k], undefined, k);

    // Media: ranges pass through both ways, engine cookies do not.
    r = await fetch(`${base}/open/media/videos/1/video.mp4`, { headers: { Range: 'bytes=0-3' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 0-3/10');
    assert.equal(r.headers.get('set-cookie'), null);
    assert.equal(await r.text(), 'abcd');
    assert.equal(seen.at(-1).headers.range, 'bytes=0-3');

    // Writes arrive as JSON; other methods are refused.
    r = await fetch(`${base}/open/api/save`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"input":"123"}' });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(seen.at(-1).body), { input: '123' });
    r = await fetch(`${base}/open/api/save`, { method: 'PUT' });
    assert.equal(r.status, 405);

    // Engine down: an error, not a hang.
    await new Promise((resolve) => engine.close(resolve));
    r = await fetch(`${base}/open/api/stats`);
    assert.equal(r.status, 502);
  } finally {
    process.chdir(oldCwd);
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    engine.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
