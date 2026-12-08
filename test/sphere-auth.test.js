import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

// The spherein.space gateway's X-Sphere-Auth header counts as a session for an allowlisted id, on the name it was
// minted for, without a cookie; the edge lets exactly those requests skip the browser check.
test('X-Sphere-Auth: a signed-in admin for its own host only, no cookie, and past the browser check', async () => {
  const oldCwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-sphere-'));
  const servers = [];
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    const key = crypto.randomBytes(32);
    process.env.SPHERE_AUTH_KEY_FILE = path.join(dir, 'shared.key');
    await fs.writeFile(process.env.SPHERE_AUTH_KEY_FILE, key.toString('hex'));
    await fs.writeFile(path.join(dir, 'gh.key'), 'secret');
    await fs.writeFile('.env', `SESSION_SECRET=s\nOAUTH_GITHUB_CLIENT_ID=gh\nOAUTH_GITHUB_CLIENT_SECRET_FILE=${path.join(dir, 'gh.key').replace(/\\/g, '/')}\nADMIN_GITHUB_IDS=42\nLOGIN_REMOTE=github\nPUBLIC_HOSTS=news.spherein.space,other.example.test\n`);
    const { config } = await import('../server/config.js');
    const auth = await import('../server/auth.js');
    const security = await import('../server/security.js');
    const { createEdge } = await import('../server/edge.js');

    const app = express();
    app.use(security.securityHeaders, security.sameOrigin, express.json());
    app.get('/private', auth.requireAuth, (_req, res) => res.json({ ok: true }));
    app.get('/api/me', auth.me);
    app.post('/api/logout', auth.logout);
    const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', () => r(s.address().port)); });
    const port = await listen(http.createServer(app));
    const get = (p, route, headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: p, path: route, method, headers }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
      r.on('error', reject); r.end(body);
    });
    const mint = (claims, k = key) => {
      const now = Math.floor(Date.now() / 1000);
      const body = Buffer.from(JSON.stringify({ sub: '42', login: 'Owner', host: 'news.spherein.space', amr: ['github', 'hwk'], iat: now, exp: now + 60, ...claims })).toString('base64url');
      return `v1.${body}.${crypto.createHmac('sha256', k).update(`v1.${body}`).digest('base64url')}`;
    };
    const TUNNEL = { Host: 'news.spherein.space', 'cf-ray': 'abc', 'cf-connecting-ip': '203.0.113.9' };

    // Not signed in: as before, and the gateway's sign-in is offered on the spherein.space name only.
    assert.equal((await get(port, '/private', TUNNEL)).status, 401);
    const anon = JSON.parse((await get(port, '/api/me', TUNNEL)).body);
    assert.deepEqual([anon.authed, anon.providers, anon.sphere], [false, ['github'], true]);
    assert.equal(JSON.parse((await get(port, '/api/me', { ...TUNNEL, Host: 'other.example.test' })).body).sphere, false);

    const ok = await get(port, '/private', { ...TUNNEL, 'X-Sphere-Auth': mint() });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['set-cookie'], undefined, 'no NewsMap cookie is issued');
    assert.deepEqual(JSON.parse((await get(port, '/api/me', { ...TUNNEL, 'X-Sphere-Auth': mint() })).body).user, { name: 'Owner', via: 'spherein.space' });
    const out = await get(port, '/api/logout', { ...TUNNEL, Origin: 'https://news.spherein.space', 'Content-Type': 'application/json', 'X-Sphere-Auth': mint() }, 'POST', '{}');
    assert.equal(out.status, 200, 'signing out with only the header does not fail');

    // v2 (Ed25519, the gateway's newer signature) is taken as well, so the gateway can switch news and vault to it.
    const pair = crypto.generateKeyPairSync('ed25519');
    process.env.SPHERE_AUTH_PUBLIC_KEY_FILE = path.join(dir, 'signing.pub');
    await fs.writeFile(process.env.SPHERE_AUTH_PUBLIC_KEY_FILE, pair.publicKey.export({ type: 'spki', format: 'pem' }));
    const mint2 = (claims, k = pair.privateKey) => {
      const now = Math.floor(Date.now() / 1000);
      const body = Buffer.from(JSON.stringify({ sub: '42', login: 'Owner', host: 'news.spherein.space', amr: ['github', 'hwk'], iat: now, exp: now + 60, ...claims })).toString('base64url');
      return `v2.${body}.${crypto.sign(null, Buffer.from(`v2.${body}`), k).toString('base64url')}`;
    };
    assert.equal((await get(port, '/private', { ...TUNNEL, 'X-Sphere-Auth': mint2() })).status, 200, 'v2 owner');
    assert.equal((await get(port, '/private', { ...TUNNEL, 'X-Sphere-Auth': mint2({}, crypto.generateKeyPairSync('ed25519').privateKey) })).status, 401, 'v2 other key');

    // A guest link on news is an anonymous visitor: no private route (notes, clipboard, desktop, digest refresh, the
    // admin actions, source toggles all sit behind requireAuth), and /api/me says signed out. v1 and v2 alike.
    for (const p of ['/api/notes', '/api/clipboard', '/api/status', '/api/desktop']) app.get(p, auth.requireAuth, (_req, res) => res.json({ secret: true }));
    for (const p of ['/api/digest/refresh', '/api/admin/ai/resume', '/api/sources/x/enabled', '/api/desktop/x/start']) app.post(p, auth.requireAuth, (_req, res) => res.json({ ok: true }));
    for (const token of [mint({ login: 'guest', amr: ['guest'] }), mint2({ login: 'guest', amr: ['guest'] }), mint({ amr: undefined }), mint({ amr: 'hwk' })]) {
      const g = { ...TUNNEL, 'X-Sphere-Auth': token };
      for (const p of ['/private', '/api/notes', '/api/clipboard', '/api/status', '/api/desktop']) assert.equal((await get(port, p, g)).status, 401, p);
      for (const p of ['/api/digest/refresh', '/api/admin/ai/resume', '/api/sources/x/enabled', '/api/desktop/x/start'])
        assert.equal((await get(port, p, { ...g, Origin: 'https://news.spherein.space', 'Content-Type': 'application/json' }, 'POST', '{}')).status, 401, p);
      assert.deepEqual(JSON.parse((await get(port, '/api/me', g)).body), anon, 'the same answer as no header at all');
      assert.equal(auth.sphereSession({ headers: g }), null);
    }
    // On a name that is not one of ours (here: localhost) the header means nothing, whatever host it names.
    assert.equal(auth.sphereSession({ headers: { 'x-sphere-auth': mint({ host: 'localhost' }), host: 'localhost' } }), null);
    assert.equal(auth.sphereSession({ headers: { 'x-sphere-auth': mint(), host: 'news.spherein.space' } })?.g, '42');

    for (const [why, token] of [
      ['minted for another host', mint({ host: 'vault.spherein.space' })],
      ['an id off the list', mint({ sub: '43' })],
      ['expired', mint({ iat: 1, exp: 2 })],
      ['signed with another key', mint({}, crypto.randomBytes(32))],
      ['garbage', 'v1.e30.AAAA'],
    ]) assert.equal((await get(port, '/private', { ...TUNNEL, 'X-Sphere-Auth': token })).status, 401, why);
    // Without LOGIN_REMOTE the public name stays closed, header or not.
    config.loginRemoteGithub = false;
    assert.equal((await get(port, '/private', { ...TUNNEL, 'X-Sphere-Auth': mint() })).status, 403);
    config.loginRemoteGithub = true;
    // No key file: the header means nothing.
    process.env.SPHERE_AUTH_KEY_FILE = path.join(dir, 'missing.key');
    assert.equal((await get(port, '/private', { ...TUNNEL, 'X-Sphere-Auth': mint() })).status, 401);
    process.env.SPHERE_AUTH_KEY_FILE = path.join(dir, 'shared.key');

    // The edge: a verified admin goes straight to the backend, everything else to the gateway (Anubis).
    const hits = [];
    const gateway = await listen(http.createServer((req, res) => { hits.push('gateway'); res.end('challenge'); }));
    const backend = await listen(http.createServer((req, res) => { hits.push('backend'); res.end('app'); }));
    const trusted = (req) => Boolean(auth.sphereSession(req));
    const edge = await listen(createEdge({ target: `http://127.0.0.1:${gateway}`, backend: `http://127.0.0.1:${backend}`, trusted }));
    await get(edge, '/', TUNNEL);
    await get(edge, '/', { ...TUNNEL, 'X-Sphere-Auth': mint({ host: 'vault.spherein.space' }) });
    await get(edge, '/', { ...TUNNEL, 'X-Sphere-Auth': mint({ login: 'guest', amr: ['guest'] }) });
    await get(edge, '/', { ...TUNNEL, 'X-Sphere-Auth': mint() });
    assert.deepEqual(hits, ['gateway', 'gateway', 'gateway', 'backend'], 'a guest goes through the browser check like anyone');
  } finally {
    for (const s of servers) { s.closeAllConnections?.(); s.close(); }
    process.chdir(oldCwd);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
