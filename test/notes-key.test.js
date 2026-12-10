import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

// Nova's notes key: list and add notes from this PC, nothing else, and never through the tunnel.
test("Nova's notes key", async () => {
  const oldCwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-noteskey-'));
  let server;
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    await fs.writeFile('.env', 'SESSION_SECRET=s\nADMIN_GITHUB_IDS=42\nPUBLIC_HOSTS=news.example.test\n');
    const { config } = await import('../server/config.js');
    const security = await import('../server/security.js');
    const { ensureNotesKey } = await import('../server/notes-key.js');
    const { extraRoutes } = await import('../server/routes/extras.js');
    ensureNotesKey();
    const key = (await fs.readFile(config.notesKey.file, 'utf8')).trim();
    assert.match(key, /^[a-f0-9]{64}$/);
    ensureNotesKey();
    assert.equal((await fs.readFile(config.notesKey.file, 'utf8')).trim(), key, 'an existing key is kept');

    const app = express();
    app.use(security.securityHeaders, security.sameOrigin, express.json());
    extraRoutes(app);
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    config.publicUrl = `http://localhost:${port}`;
    // A request from this PC is the owner already (auth.js thisPc). Sec-Fetch-Site: same-site keeps that rule out, so
    // these requests test the key alone; the key itself does not look at that header.
    const send = (method, route, headers = {}, body) => new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const all = { Host: `localhost:${port}`, 'Sec-Fetch-Site': 'same-site', ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers };
      for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
      const r = http.request({ host: '127.0.0.1', port, path: route, method, headers: all }, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
      });
      r.on('error', reject); r.end(data);
    });
    const nova = { Authorization: `Bearer ${key}` };

    assert.equal((await send('GET', '/api/notes')).status, 401, 'no key, no session');
    // This PC is the owner only with its per-boot key (local-key.js), as a header or as the page's cookie.
    const { localKey, LOCAL_KEY_FILE } = await import('../server/local-key.js');
    const here = localKey();
    assert.equal((await fs.readFile(LOCAL_KEY_FILE, 'utf8')).trim().split(' ')[1], here, 'scripts find the key in its file');
    assert.equal((await send('GET', '/api/notes', { 'Sec-Fetch-Site': undefined })).status, 401, 'this PC without its key');
    assert.equal((await send('GET', '/api/notes', { 'Sec-Fetch-Site': undefined, 'X-NewsMap-Local': here })).status, 200, 'this PC with its key');
    assert.equal((await send('GET', '/api/notes', { 'Sec-Fetch-Site': undefined, Cookie: `a=b; nm_local=${here}` })).status, 200, "the page's cookie");
    assert.equal((await send('GET', '/api/notes', { 'Sec-Fetch-Site': undefined, 'X-NewsMap-Local': '0'.repeat(64) })).status, 401, 'a wrong key');
    assert.equal((await send('GET', '/api/notes', { 'X-NewsMap-Local': here })).status, 401, 'the key from another site');
    assert.equal(JSON.parse((await send('GET', '/api/notes', { 'Sec-Fetch-Site': undefined })).body).localKey, true, 'the page is told to ask for the key');
    assert.equal((await send('PUT', '/api/notes/x', { 'Sec-Fetch-Site': undefined }, { title: 't' })).status, 401, 'no edits without the key');
    assert.equal((await send('GET', '/api/notes', { Authorization: `Bearer ${'0'.repeat(64)}` })).status, 401, 'a wrong key');
    assert.equal((await send('GET', '/api/notes', { Authorization: key })).status, 401, 'not a bearer header');

    const added = await send('POST', '/api/notes', nova, { title: 'From Nova', body: 'hello' });
    assert.equal(added.status, 201);
    const id = JSON.parse(added.body).id;
    const listed = await send('GET', '/api/notes', nova);
    assert.equal(listed.status, 200);
    assert.deepEqual(JSON.parse(listed.body).notes.map((n) => n.title), ['From Nova']);

    // Only list and add.
    assert.equal((await send('PUT', `/api/notes/${id}`, nova, { title: 'changed' })).status, 401, 'cannot edit');
    assert.equal((await send('POST', `/api/notes/${id}/save`, nova, { title: 'changed' })).status, 401, 'cannot edit via the beacon route');
    assert.equal((await send('DELETE', `/api/notes/${id}`, nova)).status, 401, 'cannot delete');
    assert.equal((await send('GET', '/api/figures', nova)).status, 401, 'no other signed-in route');

    // Only from this PC: the tunnel, the public name, a forwarded address or another Host all fail (401 or 403).
    const refused = (r) => assert.ok([401, 403].includes(r.status), `refused, got ${r.status}`);
    refused(await send('GET', '/api/notes', { ...nova, 'cf-ray': 'x', 'cf-connecting-ip': '203.0.113.9' }));
    refused(await send('GET', '/api/notes', { ...nova, Host: 'news.example.test', 'cf-ray': 'x' }));
    refused(await send('GET', '/api/notes', { ...nova, 'X-Forwarded-For': '203.0.113.9' }));

    // Deleting the file revokes it at once; NOVA_NOTES=false turns it off.
    await fs.rm(config.notesKey.file);
    assert.equal((await send('GET', '/api/notes', nova)).status, 401, 'revoked');
    ensureNotesKey();
    const fresh = (await fs.readFile(config.notesKey.file, 'utf8')).trim();
    assert.notEqual(fresh, key);
    assert.equal((await send('GET', '/api/notes', { Authorization: `Bearer ${fresh}` })).status, 200);
    config.notesKey.enabled = false;
    assert.equal((await send('GET', '/api/notes', { Authorization: `Bearer ${fresh}` })).status, 401, 'switched off');
  } finally {
    if (server) await new Promise((r) => server.close(r));
    process.chdir(oldCwd);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
