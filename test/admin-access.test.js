import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

// NewsMap has no sign-in of its own. Admin is this PC itself, or the spherein.space gateway's v2 assertion for an id
// in ADMIN_GITHUB_IDS. No OAuth routes, no cookie, no password.
test('admin: this PC or the gateway, nothing else', async () => {
  const oldCwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-admin-'));
  const servers = [];
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    const pair = crypto.generateKeyPairSync('ed25519');
    process.env.SPHERE_AUTH_PUBLIC_KEY_FILE = path.join(dir, 'signing.pub');
    await fs.writeFile(process.env.SPHERE_AUTH_PUBLIC_KEY_FILE, pair.publicKey.export({ type: 'spki', format: 'pem' }));
    // A left-over password, GitHub OAuth client and LOGIN_REMOTE: none of them may open anything or bring a route back.
    await fs.writeFile('.env', `SESSION_SECRET=test-session-secret\nADMIN_PASSWORD=hunter2hunter2\nOAUTH_GITHUB_CLIENT_ID=gh-client\nOAUTH_GITHUB_CLIENT_SECRET=gh-secret\nADMIN_GITHUB_IDS=42\nLOGIN_REMOTE=github\nPUBLIC_HOSTS=news.spherein.space\n`);
    const { config } = await import('../server/config.js');
    const auth = await import('../server/auth.js');
    const security = await import('../server/security.js');
    await auth.prepareAuth();
    const env = await fs.readFile('.env', 'utf8');
    assert.doesNotMatch(env, /ADMIN_PASSWORD/, 'startup removes any password from .env');
    assert.match(env, /^SESSION_SECRET=test-session-secret$/m, 'SESSION_SECRET is kept (the vault gate comes from it)');
    for (const name of ['oauthStart', 'oauthCallback', 'logout', 'providers', 'authEnabled', 'login', 'safeNext', 'isLanRequest']) assert.equal(auth[name], undefined, `auth.${name} is gone`);
    assert.equal(config.oauth, undefined); assert.equal(config.vault.github, undefined);

    const app = express();
    app.use(security.securityHeaders, security.sameOrigin, express.json());
    app.get('/private', auth.requireAuth, (_req, res) => res.json({ ok: true }));
    app.get('/api/me', auth.me);
    app.use(security.notFound);
    const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', () => r(s.address().port)); });
    const port = await listen(http.createServer(app));
    config.publicUrl = `http://localhost:${port}`;
    const get = (route, headers = {}) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: route, headers }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
      r.on('error', reject); r.end();
    });
    const mint = (claims, k = pair.privateKey) => {
      const now = Math.floor(Date.now() / 1000);
      const body = Buffer.from(JSON.stringify({ sub: '42', login: 'Owner', host: 'news.spherein.space', amr: ['github', 'hwk'], iat: now, exp: now + 60, ...claims })).toString('base64url');
      return `v2.${body}.${crypto.sign(null, Buffer.from(`v2.${body}`), k).toString('base64url')}`;
    };
    // This PC as the edge and Anubis deliver it (Anubis drops the edge's X-Forwarded-For for a private address).
    const LOCAL = { Host: `localhost:${port}`, 'X-Real-IP': '127.0.0.1', 'X-NewsMap-Pass-Scope': `localhost:${port}|127.0.0.1` };
    // The gateway's request as it reaches NewsMap: the visitor's Host, Cloudflare's headers, the gateway's own.
    const GATEWAY = { Host: 'news.spherein.space', 'cf-ray': 'abc', 'cf-connecting-ip': '203.0.113.9', 'cf-visitor': '{"scheme":"https"}', 'X-Forwarded-Host': 'news.spherein.space', 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.9', 'X-Real-IP': '203.0.113.9' };

    // This PC: admin with no sign-in, and nothing is set.
    let r = await get('/private', LOCAL);
    assert.equal(r.status, 200); assert.equal(r.headers['set-cookie'], undefined);
    assert.deepEqual(JSON.parse((await get('/api/me', LOCAL)).body), { authed: true, local: true, user: { name: 'this PC', via: 'this PC' }, sphere: false });
    assert.equal((await get('/private', { Host: `127.0.0.1:${port}` })).status, 200);

    // The gateway without a sign-in: nobody. With the owner's assertion: admin. Not local either way.
    assert.equal((await get('/private', GATEWAY)).status, 401);
    assert.deepEqual(JSON.parse((await get('/api/me', GATEWAY)).body), { authed: false, local: false, user: null, sphere: true });
    r = await get('/private', { ...GATEWAY, 'X-Sphere-Auth': mint() });
    assert.equal(r.status, 200); assert.equal(r.headers['set-cookie'], undefined);
    assert.deepEqual(JSON.parse((await get('/api/me', { ...GATEWAY, 'X-Sphere-Auth': mint() })).body).user, { name: 'Owner', via: 'spherein.space' });
    // A guest, another id, another host's assertion, another key: nobody.
    for (const t of [mint({ amr: ['guest'] }), mint({ sub: '43' }), mint({ host: 'vault.spherein.space' }), mint({}, crypto.generateKeyPairSync('ed25519').privateKey)])
      assert.equal((await get('/private', { ...GATEWAY, 'X-Sphere-Auth': t })).status, 401);
    // Even with its Host forged to localhost, a gateway request keeps its other headers and is not this PC.
    assert.equal((await get('/private', { ...GATEWAY, Host: `localhost:${port}` })).status, 401);
    // A leftover session cookie of the old GitHub sign-in means nothing.
    const p = Buffer.from(JSON.stringify({ u: 'Owner', v: 'github', g: '42', j: 'j', i: Date.now(), e: Date.now() + 86400_000 })).toString('base64url');
    const key = crypto.createHash('sha256').update('test-session-secret|nm-session|github-only').digest('hex');
    assert.equal((await get('/private', { ...GATEWAY, Cookie: `nm_auth=${p}.${crypto.createHmac('sha256', key).update(p).digest('base64url')}` })).status, 401);

    // The OAuth routes are gone.
    for (const route of ['/auth/github', '/auth/github/callback?code=c&state=s']) assert.equal((await get(route, GATEWAY)).status, 404, route);

    // Taking the id off the list locks the gateway's owner out at once; this PC stays admin.
    config.adminGithubIds = [];
    assert.equal((await get('/private', { ...GATEWAY, 'X-Sphere-Auth': mint() })).status, 401);
    assert.equal((await get('/private', LOCAL)).status, 200);
    config.adminGithubIds = ['42'];

    // The rule itself, request by request.
    const req = (headers, remoteAddress = '127.0.0.1', method = 'GET') => ({ method, socket: { remoteAddress }, headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) });
    for (const [why, h, remote] of [
      ['localhost', { host: 'localhost:3000' }],
      ['127.0.0.1', { host: '127.0.0.1:3001' }],
      ['another loopback address', { host: '127.0.0.2' }],
      ['IPv6 loopback', { host: '[::1]:3000' }, '::1'],
      ['IPv4-mapped loopback peer', { host: 'localhost:3000' }, '::ffff:127.0.0.1'],
      ['the edge\'s X-Real-IP', { host: 'localhost:3000', 'x-real-ip': '127.0.0.1' }],
      ['opened from the address bar', { host: 'localhost:3000', 'sec-fetch-site': 'none' }],
      ['the page itself', { host: 'localhost:3000', 'sec-fetch-site': 'same-origin' }],
      ['a link from another site', { host: 'localhost:3000', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }],
    ]) assert.equal(auth.thisPc(req(h, remote)), true, why);
    for (const [why, h, remote, method] of [
      ['a LAN peer', { host: 'localhost:3000' }, '192.168.1.5'],
      ['a public peer', { host: 'localhost:3000' }, '203.0.113.9'],
      ['no peer', { host: 'localhost:3000' }, null],
      ['no Host', {}],
      ['the public name', { host: 'news.spherein.space' }],
      ['the vault name', { host: 'vault.spherein.space' }],
      ['a rebinding name', { host: 'localhost.evil.example' }],
      ['userinfo trick', { host: 'localhost:3000@evil.example' }],
      ['a LAN Host', { host: '192.168.1.20:3000' }],
      ['cf-ray', { host: 'localhost:3000', 'cf-ray': 'x' }],
      ['cf-connecting-ip, even loopback', { host: 'localhost:3000', 'cf-connecting-ip': '127.0.0.1' }],
      ['cf-visitor', { host: 'localhost:3000', 'cf-visitor': '{}' }],
      ['cf-ipcountry', { host: 'localhost:3000', 'cf-ipcountry': 'US' }],
      ['cdn-loop', { host: 'localhost:3000', 'cdn-loop': 'cloudflare' }],
      ['true-client-ip', { host: 'localhost:3000', 'true-client-ip': '127.0.0.1' }],
      ['X-Forwarded-For, even loopback', { host: 'localhost:3000', 'x-forwarded-for': '127.0.0.1' }],
      ['X-Forwarded-Host, even loopback', { host: 'localhost:3000', 'x-forwarded-host': 'localhost:3000' }],
      ['X-Forwarded-Proto', { host: 'localhost:3000', 'x-forwarded-proto': 'https' }],
      ['Forwarded', { host: 'localhost:3000', forwarded: 'for=127.0.0.1' }],
      ['X-Sphere-Auth', { host: 'localhost:3000', 'x-sphere-auth': 'v2.x.y' }],
      ['X-Sphere-User', { host: 'localhost:3000', 'x-sphere-user': 'owner' }],
      ['a remote X-Real-IP', { host: 'localhost:3000', 'x-real-ip': '203.0.113.9' }],
      ['an <img> on another site', { host: 'localhost:3000', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }],
      ['a fetch from another site', { host: 'localhost:3000', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' }],
      ['a sibling site', { host: 'localhost:3000', 'sec-fetch-site': 'same-site' }],
      ['a form post from another site', { host: 'localhost:3000', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }, '127.0.0.1', 'POST'],
      ['the whole gateway request', GATEWAY],
    ]) assert.equal(auth.thisPc(req(h, remote, method)), false, why);
    // A request from this PC to a public name is not local, and the gateway's assertion means nothing on localhost.
    assert.equal(auth.sphereSession(req({ host: 'localhost:3000', 'x-sphere-auth': mint({ host: 'localhost' }) })), null);
  } finally {
    for (const s of servers) { s.closeAllConnections?.(); s.close(); }
    process.chdir(oldCwd);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
