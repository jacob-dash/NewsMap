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
const get = (port, url, headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: url, method, headers }, (res) => {
    let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
  });
  req.on('error', reject); req.end(body);
});
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("vault host: only the owner's GitHub account; only the vault page's own POST unlocks; guests only read an open vault", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-test-vaulthost-'));
  const oldCwd = process.cwd();
  const seen = [];
  const vault = { mode: 'locked', locked_since: Date.now() / 1000, github_unlock: true };
  let gateHeader = null;
  const engine = await listen((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/api/vault/state')) return json(200, vault);
    if (req.url === '/api/vault/github-unlock') { gateHeader = req.headers['x-vault-gate']; vault.mode = 'unlocked'; return json(200, vault); }
    if (req.url.startsWith('/api/') || req.url.startsWith('/media/')) return vault.mode === 'locked' ? json(423, { locked: true }) : json(200, { ok: true });
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html lang="en"><script src="/app.js"></script>');
  });
  let server;
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    const sphereKey = crypto.randomBytes(32);
    process.env.SPHERE_AUTH_KEY_FILE = path.join(dir, 'shared.key');
    await fs.writeFile(process.env.SPHERE_AUTH_KEY_FILE, sphereKey.toString('hex'));
    const sessionSecret = 'x'.repeat(40), ghSecret = 'gh-secret';
    await fs.writeFile('.env', [`SESSION_SECRET=${sessionSecret}`, 'OAUTH_GITHUB_CLIENT_ID=id', `OAUTH_GITHUB_CLIENT_SECRET=${ghSecret}`, 'LOGIN_REMOTE=github', 'PUBLIC_HOSTS=news.test', 'VAULT_HOST=vault.test', 'ADMIN_GITHUB_IDS=111,222', 'VAULT_GITHUB_IDS=111', `VAULT_DIR=${dir.replace(/\\/g, '/')}`, `VAULT_PORT=${engine.address().port}`, ''].join('\n'));
    const { config } = await import('../server/config.js');
    const { vaultHostGate, guestMay } = await import('../server/routes/vault.js');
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
    // The gateway's assertion, as auth-spherein-space mints it.
    const mint = (claims) => {
      const now = Math.floor(Date.now() / 1000);
      const body = Buffer.from(JSON.stringify({ sub: '111', login: 'me', host: 'vault.test', amr: ['github', 'hwk'], iat: now, exp: now + 60, ...claims })).toString('base64url');
      return `v1.${body}.${crypto.createHmac('sha256', sphereKey).update(`v1.${body}`).digest('base64url')}`;
    };
    const remote = { Host: 'vault.test', 'CF-Ray': '1', Accept: 'text/html' };
    const ORIGIN = 'https://vault.test';
    const writeHeaders = (h) => ({ ...h, Accept: 'application/json', 'Content-Type': 'application/json', Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' });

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
    // An assertion minted for the news name is not one for the vault.
    assert.equal((await get(port, '/', { ...remote, 'X-Sphere-Auth': mint({ host: 'news.test' }) })).status, 302);
    assert.equal(seen.length, 0);

    // ---- the owner ----
    const owner = { ...remote, Accept: 'application/json', Cookie: cookie('github', Date.now()) };
    // No GET unlocks: not the old ?wake=1, not opening a page, not a page another site linked to (same-site
    // included, and even right after signing in).
    for (const [url, extra] of [['/api/queue', {}], ['/api/vault/state', {}], ['/api/vault/state?wake=1', {}], ['/g/5/', { Accept: 'text/html' }],
      ['/g/5/', { Accept: 'text/html', 'Sec-Fetch-Site': 'same-site' }], ['/g/5/', { Accept: 'text/html', 'Sec-Fetch-Site': 'cross-site' }]]) {
      await get(port, url, { ...owner, ...extra });
      assert.equal(vault.mode, 'locked', url); assert.equal(gateHeader, null, url);
    }
    // The page shell may start the lock screen's wake by itself only when opened directly (address bar, bookmark, the
    // vault itself), not when another site sent the browser there. The vault is the whole site (no /vault rewriting).
    r = await get(port, '/g/5/', { ...owner, Accept: 'text/html', 'Sec-Fetch-Site': 'none' });
    assert.equal(r.status, 200); assert.match(r.body, /data-wake="auto"/); assert.match(r.body, /src="\/app\.js"/); assert.doesNotMatch(r.body, /data-base/);
    assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow');
    for (const site of ['same-site', 'cross-site']) assert.doesNotMatch((await get(port, '/g/5/', { ...owner, Accept: 'text/html', 'Sec-Fetch-Site': site })).body, /data-wake/, site);
    // The wake (and every other write) only from the vault's own page.
    for (const [why, h] of [
      ['same-site page', { ...writeHeaders(owner), Origin: 'https://other.test', 'Sec-Fetch-Site': 'same-site' }],
      ['same-site, faked Origin', { ...writeHeaders(owner), 'Sec-Fetch-Site': 'same-site' }],
      ['no Origin', { ...writeHeaders(owner), Origin: undefined }],
      ['http origin', { ...writeHeaders(owner), Origin: 'http://vault.test' }],
    ]) {
      for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
      assert.equal((await get(port, '/api/vault/wake', h, 'POST', '{}')).status, 403, why);
      assert.equal((await get(port, '/api/vault/lock', h, 'POST', '{}')).status, 403, why);
    }
    assert.equal(vault.mode, 'locked'); assert.equal(gateHeader, null);
    r = await get(port, '/api/vault/wake', writeHeaders(owner), 'POST', '{}');
    assert.equal(r.status, 200); assert.equal(JSON.parse(r.body).mode, 'unlocked');
    assert.equal(gateHeader, config.vault.gateSecret); assert.ok(gateHeader.length >= 32);
    assert.ok(!seen.includes('POST /api/vault/wake'), 'the wake is NewsMap\'s, never forwarded');
    // The owner through the gateway (security key) works the same way.
    vault.mode = 'locked'; gateHeader = null;
    await wait(4100); // past NewsMap's cached copy of the lock state
    const sphereOwner = { ...remote, 'X-Sphere-Auth': mint() };
    r = await get(port, '/api/vault/wake', writeHeaders(sphereOwner), 'POST', '{}');
    assert.equal(r.status, 200); assert.equal(vault.mode, 'unlocked');

    // ---- a guest link (the owner's id, amr ["guest"]) ----
    const guestH = (h = {}) => ({ ...remote, Accept: 'application/json', 'X-Sphere-Auth': mint({ login: 'guest', amr: ['guest'] }), ...h });
    // While the owner has it open: the library can be read.
    for (const url of ['/', '/g/5/', '/api/galleries?page=2', '/api/galleries/5', '/api/videos', '/api/videos/3', '/api/tags?type=artist', '/api/suggest?q=a', '/media/galleries/5/1.webp']) {
      r = await get(port, url, guestH());
      assert.equal(r.status, 200, url);
    }
    assert.doesNotMatch((await get(port, '/', guestH({ Accept: 'text/html', 'Sec-Fetch-Site': 'none' }))).body, /data-wake/);
    // Nothing else: no lock state, queue or stats, no writes of any kind, not even from the vault's own page.
    const before = seen.length;
    for (const url of ['/api/vault/state', '/api/queue', '/api/stats', '/api/status?g=1']) assert.equal((await get(port, url, guestH())).status, 403, url);
    for (const [method, url] of [['POST', '/api/vault/wake'], ['POST', '/api/vault/unlock'], ['POST', '/api/vault/github-unlock'], ['POST', '/api/vault/lock'], ['POST', '/api/vault/passphrase'],
      ['POST', '/api/vault/encrypt'], ['POST', '/api/save'], ['POST', '/api/galleries/5/favorite'], ['DELETE', '/api/galleries/5'], ['DELETE', '/api/queue/failed']])
      assert.equal((await get(port, url, writeHeaders(guestH()), method, method === 'POST' ? '{"passphrase":"x"}' : undefined)).status, 403, `${method} ${url}`);
    assert.equal(seen.length, before, 'none of it reached the engine');
    // Locked: a guest can neither read nor open it.
    vault.mode = 'locked'; gateHeader = null;
    await wait(4100);
    for (const url of ['/api/galleries', '/media/galleries/5/1.webp']) assert.equal((await get(port, url, guestH())).status, 403, url);
    assert.equal((await get(port, '/api/vault/wake', writeHeaders(guestH()), 'POST', '{}')).status, 403);
    assert.equal((await get(port, '/g/5/', guestH({ Accept: 'text/html', 'Sec-Fetch-Site': 'none' }))).status, 200, 'the empty page shell only');
    assert.equal(vault.mode, 'locked'); assert.equal(gateHeader, null);
    // An assertion with no amr at all is treated as a guest too.
    assert.equal((await get(port, '/api/vault/wake', writeHeaders(guestH({ 'X-Sphere-Auth': mint({ amr: undefined }) })), 'POST', '{}')).status, 403);
    assert.equal(vault.mode, 'locked');
    // The route table itself.
    const req = (method, p) => ({ method, path: p });
    assert.equal(guestMay(req('GET', '/api/galleries/12/')), true);
    for (const p of ['/api/galleries/1/favorite', '/api/vault/state', '/api/queue', '/api/stats', '/api/status']) assert.equal(guestMay(req('GET', p)), false, p);
  } finally {
    process.chdir(oldCwd);
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    engine.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
