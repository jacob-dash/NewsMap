import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s)); });
// fetch cannot set Host, which is the whole point here.
const get = (port, url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: url, method, headers }, (res) => {
    let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject); req.end();
});

test("vault host: only the owner's GitHub account, and anything it does unlocks the vault", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-test-vaulthost-'));
  const oldCwd = process.cwd();
  const seen = [];
  const vault = { mode: 'locked', locked_since: Date.now() / 1000, github_unlock: true };
  let gateHeader = null;
  const engine = await listen((req, res) => {
    seen.push(req.url);
    const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/api/vault/state')) return json(200, vault);
    if (req.url === '/api/vault/github-unlock') { gateHeader = req.headers['x-vault-gate']; vault.mode = 'unlocked'; return json(200, vault); }
    if (req.url.startsWith('/api/')) return vault.mode === 'locked' ? json(423, { locked: true }) : json(200, { ok: true });
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html lang="en"><script src="/app.js"></script>');
  });
  let server;
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    const sessionSecret = 'x'.repeat(40), ghSecret = 'gh-secret';
    await fs.writeFile('.env', [`SESSION_SECRET=${sessionSecret}`, 'OAUTH_GITHUB_CLIENT_ID=id', `OAUTH_GITHUB_CLIENT_SECRET=${ghSecret}`, 'LOGIN_REMOTE=github', 'VAULT_HOST=vault.test', 'ADMIN_GITHUB_IDS=111,222', 'VAULT_GITHUB_IDS=111', `VAULT_DIR=${dir.replace(/\\/g, '/')}`, `VAULT_PORT=${engine.address().port}`, ''].join('\n'));
    const { config } = await import('../server/config.js');
    const { vaultHostGate } = await import('../server/routes/vault.js');
    const app = express();
    app.use(express.json());
    vaultHostGate(app);
    app.get('/auth/github', (_req, res) => res.send('oauth start'));
    app.use((_req, res) => res.send('newsmap'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const port = server.address().port;

    // A session token the way auth.js signs one.
    const key = crypto.createHash('sha256').update(`${sessionSecret}|nm-session|github-only`).digest('hex');
    const cookie = (v, issued, g = '111') => {
      const p = Buffer.from(JSON.stringify({ u: 'me', v, ...(g ? { g } : {}), j: 'j', i: issued, e: Date.now() + 86400_000 })).toString('base64url');
      return `nm_auth=${p}.${crypto.createHmac('sha256', key).update(p).digest('base64url')}`;
    };
    const remote = { Host: 'vault.test', 'CF-Ray': '1', Accept: 'text/html' };

    // Other names are NewsMap as usual.
    assert.equal((await get(port, '/', { Host: 'news.test' })).body, 'newsmap');
    // No session: off to GitHub, nothing reaches the engine. Sign-in itself is let through.
    let r = await get(port, '/g/5/', remote);
    assert.equal(r.status, 302); assert.equal(r.headers.location, `/auth/github?next=${encodeURIComponent('/g/5/')}`);
    r = await get(port, '/api/galleries', { ...remote, Accept: 'application/json' });
    assert.equal(r.status, 401); assert.equal(JSON.parse(r.body).login.startsWith('/auth/github'), true);
    assert.equal((await get(port, '/auth/github', remote)).body, 'oauth start');
    // A password session is not enough on this name, even one that would be valid locally.
    assert.equal((await get(port, '/', { ...remote, Cookie: cookie('password', Date.now(), '') })).status, 302);
    // A GitHub session without the account id (made before sessions carried it): sign in once more.
    r = await get(port, '/', { ...remote, Cookie: cookie('github', Date.now(), '') });
    assert.equal(r.status, 302); assert.match(r.headers.location, /^\/auth\/github\?next=/);
    // Another account NewsMap itself allows (ADMIN_GITHUB_IDS) is still not the vault's owner.
    assert.equal((await get(port, '/', { ...remote, Cookie: cookie('github', Date.now(), '222') })).status, 403);
    assert.equal(seen.length, 0);

    // The owner, with an old session: background polls from an open tab pass through but do not unlock...
    const owner = { ...remote, Accept: 'application/json', Cookie: cookie('github', Date.now() - 20 * 86400_000) };
    for (const url of ['/api/queue', '/api/stats', '/api/vault/state']) await get(port, url, owner);
    assert.equal(vault.mode, 'locked'); assert.equal(gateHeader, null);
    // ...a click on the lock screen does,
    await get(port, '/api/vault/state?wake=1', owner);
    assert.equal(vault.mode, 'unlocked');
    assert.equal(gateHeader, config.vault.gateSecret); assert.ok(gateHeader.length >= 32);

    // ...and so does opening anything once it has locked again. The vault is the whole site (no /vault rewriting).
    vault.mode = 'locked'; gateHeader = null;
    await new Promise((resolve) => setTimeout(resolve, 4100)); // past NewsMap's cached copy of the lock state
    r = await get(port, '/g/5/', { ...owner, Accept: 'text/html' });
    assert.equal(r.status, 200); assert.match(r.body, /src="\/app\.js"/); assert.doesNotMatch(r.body, /data-base/);
    assert.equal(vault.mode, 'unlocked'); assert.equal(gateHeader, config.vault.gateSecret);
    assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow');
  } finally {
    process.chdir(oldCwd);
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    engine.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
