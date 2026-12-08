import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import http from 'node:http';

test('CSRF and host checks, settings persistence, no password or OAuth routes', async () => {
  const oldCwd = process.cwd(), realFetch = globalThis.fetch;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-security-'));
  let server;
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    // No SESSION_SECRET yet: startup makes one and keeps it in .env.
    await fs.writeFile('.env', 'ADMIN_GITHUB_IDS=42\nANIME_ADULT=false\nUNCHANGED=yes\n');
    const { config } = await import('../server/config.js');
    const auth = await import('../server/auth.js');
    const security = await import('../server/security.js');
    const { persistEnv } = await import('../server/settings.js');
    await auth.prepareAuth();
    let env = await fs.readFile('.env', 'utf8');
    assert.match(env, /^SESSION_SECRET=[a-f0-9]{64}$/m);
    assert.equal(config.sessionSecret.length, 64);
    await Promise.all([persistEnv({ ANIME_ADULT: 'true' }), persistEnv({ UNCHANGED: 'still-yes' })]);
    env = await fs.readFile('.env', 'utf8');
    assert.match(env, /ANIME_ADULT=true/); assert.match(env, /UNCHANGED=still-yes/);

    const app = express();
    app.use(security.securityHeaders, security.sameOrigin, express.json());
    app.get('/private', auth.requireAuth, (_req, res) => res.json({ ok: true }));
    app.post('/api/write', auth.requireAuth, (_req, res) => res.json({ ok: true }));
    app.get('/api/me', auth.me);
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const url = `http://127.0.0.1:${server.address().port}`; config.publicUrl = url;
    const request = (route, body, cookie, headers = {}) => realFetch(url + route, { method: body == null ? 'GET' : 'POST', redirect: 'manual', headers: { ...(body == null ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers }, ...(body == null ? {} : { body: JSON.stringify(body) }) });

    // This PC is the owner (auth.js thisPc); a relayed request is not.
    assert.equal((await request('/private')).status, 200);
    assert.equal((await request('/private', null, null, { 'cf-ray': 'x' })).status, 401);
    assert.equal((await request('/api/write', {})).status, 200);
    assert.equal((await request('/api/write', {}, null, { Origin: 'https://evil.example' })).status, 403, 'cross-site write refused');
    assert.equal((await request('/api/write', {}, null, { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'cross-site write refused');
    assert.equal((await request('/api/me', null, 'nm_auth=%invalid')).status, 200);
    const wrongHost = await new Promise((resolve, reject) => { const r = http.get(url + '/api/me', { headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); }); r.on('error', reject); });
    assert.equal(wrongHost, 403);
    assert.equal((await realFetch(url + '/api/write', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
    assert.match((await request('/api/me')).headers.get('content-security-policy'), /frame-ancestors 'none'/);

    assert.equal((await request('/auth/github')).status, 404, 'no GitHub sign-in route');
    // The password and puzzle code is gone, not just switched off.
    for (const name of ['login', 'changePassword', 'migratePassword', 'hashPassword', 'oauthStart', 'oauthCallback', 'logout']) assert.equal(auth[name], undefined, `auth.${name} is removed`);
    for (const name of ['captcha', 'verifyCaptcha']) assert.equal(security[name], undefined, `security.${name} is removed`);
  } finally {
    globalThis.fetch = realFetch;
    if (server) await new Promise((r) => server.close(r));
    process.chdir(oldCwd);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
