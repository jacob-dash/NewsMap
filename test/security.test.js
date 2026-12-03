import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import http from 'node:http';

test('CSRF and host checks, settings persistence, session revocation, no password routes', async () => {
  const oldCwd = process.cwd(), realFetch = globalThis.fetch;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-security-'));
  let server;
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    // No SESSION_SECRET yet: startup makes one and keeps it in .env.
    await fs.writeFile('.env', 'OAUTH_GITHUB_CLIENT_ID=gh\nOAUTH_GITHUB_CLIENT_SECRET=gh-secret\nADMIN_GITHUB_IDS=42\nANIME_ADULT=false\nUNCHANGED=yes\n');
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
    app.post('/api/logout', auth.logout);
    app.get('/api/me', auth.me);
    app.get('/auth/:provider', auth.oauthStart);
    app.get('/auth/:provider/callback', auth.oauthCallback);
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const url = `http://127.0.0.1:${server.address().port}`; config.publicUrl = url;
    const request = (route, body, cookie, headers = {}) => realFetch(url + route, { method: body == null ? 'GET' : 'POST', redirect: 'manual', headers: { ...(body == null ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers }, ...(body == null ? {} : { body: JSON.stringify(body) }) });

    assert.equal((await request('/private')).status, 401);
    assert.equal((await request('/api/logout', {}, null, { Origin: 'https://evil.example' })).status, 403, 'cross-site write refused');
    assert.equal((await request('/api/me', null, 'nm_auth=%invalid')).status, 200);
    const wrongHost = await new Promise((resolve, reject) => { const r = http.get(url + '/api/me', { headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); }); r.on('error', reject); });
    assert.equal(wrongHost, 403);
    assert.equal((await realFetch(url + '/api/logout', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
    assert.match((await request('/api/me')).headers.get('content-security-policy'), /frame-ancestors 'none'/);

    // Two sign-ins with GitHub (stubbed) give two independent sessions.
    globalThis.fetch = async (u) => new Response(JSON.stringify(String(u).includes('access_token') ? { access_token: 't' } : { id: 42, login: 'owner' }), { headers: { 'Content-Type': 'application/json' } });
    const signIn = async () => {
      const start = await request('/auth/github');
      const state = new URL(start.headers.get('location')).searchParams.get('state');
      const back = await request(`/auth/github/callback?code=c&state=${state}`, null, start.headers.get('set-cookie').split(';')[0]);
      assert.equal(back.status, 302);
      return back.headers.getSetCookie().find((c) => c.startsWith('nm_auth=')).split(';')[0];
    };
    const first = await signIn(), second = await signIn();
    assert.notEqual(first, second);
    assert.equal((await request('/private', null, first)).status, 200);
    assert.equal((await request('/api/logout', {}, second)).status, 200);
    assert.equal((await request('/private', null, second)).status, 401, 'a copied signed-out cookie is revoked');
    assert.equal((await request('/private', null, first)).status, 200, 'other sessions are unaffected');
    const revocations = await fs.readFile(path.join(dir, 'data', 'session-revocations.json'), 'utf8');
    assert(!revocations.includes(second.split('=')[1]), 'revocations never store raw bearer tokens');
    const persisted = await import('../server/session-revocations.js?verify-persistence');
    assert.equal(persisted.isRevoked(second.split('=')[1]), true, 'logout survives a process restart');
    const sessionStore = await import('../server/session-revocations.js');
    const originalRename = fs.rename;
    try {
      fs.rename = async () => { throw Object.assign(new Error('Disk unavailable'), { code: 'EACCES' }); };
      await assert.rejects(sessionStore.revokeSession('persistence-failure-test', Date.now() + 60_000), /Disk unavailable/);
      assert.equal(sessionStore.isRevoked('persistence-failure-test'), false, 'failed persistence must not cause a later logout retry to skip saving');
    } finally { fs.rename = originalRename; }
    await sessionStore.revokeSession('persistence-failure-test', Date.now() + 60_000);
    assert.equal(sessionStore.isRevoked('persistence-failure-test'), true, 'revocation can be retried after disk recovery');

    assert.equal(auth.safeNext('//evil.example'), '/');
    assert.equal(auth.safeNext('/\\evil.example'), '/');
    assert.equal(auth.safeNext('/" onmouseover="x'), '/');
    assert.equal(auth.safeNext('/admin'), '/admin');
    // The password and puzzle code is gone, not just switched off.
    for (const name of ['login', 'changePassword', 'migratePassword', 'hashPassword']) assert.equal(auth[name], undefined, `auth.${name} is removed`);
    for (const name of ['captcha', 'verifyCaptcha']) assert.equal(security[name], undefined, `security.${name} is removed`);
  } finally {
    globalThis.fetch = realFetch;
    if (server) await new Promise((r) => server.close(r));
    process.chdir(oldCwd);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
