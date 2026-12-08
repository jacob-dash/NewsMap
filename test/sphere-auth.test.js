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
    const pair = crypto.generateKeyPairSync('ed25519');
    process.env.SPHERE_AUTH_PUBLIC_KEY_FILE = path.join(dir, 'signing.pub');
    await fs.writeFile(process.env.SPHERE_AUTH_PUBLIC_KEY_FILE, pair.publicKey.export({ type: 'spki', format: 'pem' }));
    await fs.writeFile('.env', 'SESSION_SECRET=s\nADMIN_GITHUB_IDS=42\nPUBLIC_HOSTS=news.spherein.space,other.example.test\n');
    const auth = await import('../server/auth.js');
    const security = await import('../server/security.js');
    const { createEdge } = await import('../server/edge.js');

    const app = express();
    app.use(security.securityHeaders, security.sameOrigin, express.json());
    app.get('/private', auth.requireAuth, (_req, res) => res.json({ ok: true }));
    app.get('/api/me', auth.me);
    const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', () => r(s.address().port)); });
    const port = await listen(http.createServer(app));
    const get = (p, route, headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: p, path: route, method, headers }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
      r.on('error', reject); r.end(body);
    });
    const mint = (claims, k = pair.privateKey) => {
      const now = Math.floor(Date.now() / 1000);
      const body = Buffer.from(JSON.stringify({ sub: '42', login: 'Owner', host: 'news.spherein.space', amr: ['github', 'hwk'], iat: now, exp: now + 60, ...claims })).toString('base64url');
      return `v2.${body}.${crypto.sign(null, Buffer.from(`v2.${body}`), k).toString('base64url')}`;
    };
    const TUNNEL = { Host: 'news.spherein.space', 'cf-ray': 'abc', 'cf-connecting-ip': '203.0.113.9' };

    // Not signed in: as before, and the gateway's sign-in is offered on the spherein.space name only.
    assert.equal((await get(port, '/private', TUNNEL)).status, 401);
    const anon = JSON.parse((await get(port, '/api/me', TUNNEL)).body);
    assert.deepEqual([anon.authed, anon.local, anon.sphere], [false, false, true]);
    assert.equal(JSON.parse((await get(port, '/api/me', { ...TUNNEL, Host: 'other.example.test' })).body).sphere, false);

    const ok = await get(port, '/private', { ...TUNNEL, 'X-Sphere-Auth': mint() });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['set-cookie'], undefined, 'no NewsMap cookie is issued');
    assert.deepEqual(JSON.parse((await get(port, '/api/me', { ...TUNNEL, 'X-Sphere-Auth': mint() })).body).user, { name: 'Owner', via: 'spherein.space' });

    // A guest link on news is an anonymous visitor: no private route (notes, clipboard, desktop, digest refresh, the
    // admin actions, source toggles all sit behind requireAuth), and /api/me says signed out.
    for (const p of ['/api/notes', '/api/clipboard', '/api/status', '/api/desktop']) app.get(p, auth.requireAuth, (_req, res) => res.json({ secret: true }));
    for (const p of ['/api/digest/refresh', '/api/admin/ai/resume', '/api/sources/x/enabled', '/api/desktop/x/start']) app.post(p, auth.requireAuth, (_req, res) => res.json({ ok: true }));
    for (const token of [mint({ login: 'guest', amr: ['guest'] }), mint({ login: 'guest', amr: ['guest', 'member'] }), mint({ amr: undefined }), mint({ amr: 'hwk' })]) {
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
      ['signed with another key', mint({}, crypto.generateKeyPairSync('ed25519').privateKey)],
      ['relabelled as the retired v1', mint().replace(/^v2/, 'v1')],
      ['garbage', 'v2.e30.AAAA'],
    ]) assert.equal((await get(port, '/private', { ...TUNNEL, 'X-Sphere-Auth': token })).status, 401, why);
    // No key file: the header means nothing.
    process.env.SPHERE_AUTH_PUBLIC_KEY_FILE = path.join(dir, 'missing.pub');
    assert.equal((await get(port, '/private', { ...TUNNEL, 'X-Sphere-Auth': mint() })).status, 401);
    process.env.SPHERE_AUTH_PUBLIC_KEY_FILE = path.join(dir, 'signing.pub');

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
