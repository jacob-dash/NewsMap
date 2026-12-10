import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

// This PC's per-boot key for clipboard, notes and the desktop tools (server/local-key.js).
test("this PC's key for the private add-ons", async () => {
  const oldCwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-localkey-'));
  let server;
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    await fs.writeFile('.env', 'SESSION_SECRET=s\nADMIN_GITHUB_IDS=42\nPUBLIC_HOSTS=news.example.test\n');
    const { config } = await import('../server/config.js');
    const security = await import('../server/security.js');
    const lk = await import('../server/local-key.js');
    const { clipboardRoutes } = await import('../server/routes/clipboard.js');
    const app = express();
    app.use(security.securityHeaders, security.sameOrigin, lk.localKeyCookie, express.json());
    app.get('/api/local-session', lk.localSession);
    app.get('/', (_req, res) => res.send('page'));
    clipboardRoutes(app);
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    config.publicUrl = `http://localhost:${port}`;
    const send = (method, route, headers = {}) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: route, method, headers: { Host: `localhost:${port}`, ...headers } }, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b, cookie: String(res.headers['set-cookie'] || '') }));
      });
      r.on('error', reject); r.end();
    });
    const key = lk.localKey();
    const nav = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'none' };
    const page = { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Site': 'same-origin' };

    // A page load from this PC carries the key away in an HttpOnly cookie; a plain request or a fetch does not.
    const loaded = await send('GET', '/', nav);
    assert.match(loaded.cookie, new RegExp(`nm_local=${key};.*HttpOnly`));
    assert.match(loaded.cookie, /SameSite=Strict/);
    assert.equal((await send('GET', '/')).cookie, '');
    assert.equal((await send('GET', '/', { ...nav, 'cf-ray': 'x' })).cookie, '', 'not through the tunnel');

    // The clipboard needs the key on this PC.
    assert.equal((await send('GET', '/api/clipboard')).status, 401);
    assert.equal((await send('GET', '/api/clipboard', nav)).status, 401, 'a faked page load reads no API');
    assert.equal((await send('GET', '/api/clipboard', { Cookie: `nm_local=${key}` })).status, 200);
    assert.equal((await send('GET', '/api/clipboard', { 'X-NewsMap-Local': key })).status, 200);
    assert.equal((await send('GET', '/api/clipboard', { 'X-NewsMap-Local': key, 'Sec-Fetch-Site': 'cross-site' })).status, 401);

    // An open page asks for the cookie again; nothing else gets it.
    const again = await send('GET', '/api/local-session', page);
    assert.equal(again.status, 204);
    assert.match(again.cookie, new RegExp(`nm_local=${key}`));
    for (const h of [{}, { ...page, 'Sec-Fetch-Site': 'cross-site' }, { ...page, 'Sec-Fetch-Mode': 'no-cors' }, { ...page, 'X-Forwarded-For': '203.0.113.9' }]) {
      const r = await send('GET', '/api/local-session', h);
      assert.equal(r.status, 403); assert.equal(r.cookie, '');
    }

    // One key per boot: a file from another boot is replaced, this boot's is kept.
    await fs.writeFile(lk.LOCAL_KEY_FILE, `1 ${'a'.repeat(64)}\n`);
    assert.equal(lk.localKey(), key, 'kept in memory for the life of the process');
  } finally {
    process.chdir(oldCwd);
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
