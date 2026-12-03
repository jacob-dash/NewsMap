import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import http from 'node:http';

// GitHub is the only way in, for the account ids in ADMIN_GITHUB_IDS. With LOGIN_REMOTE=github that also works on a
// PUBLIC_HOSTS name. No password, no Google, no login-name allowlist.
test('GitHub-only sign-in, allowlisted by account id', async () => {
  const oldCwd = process.cwd(), realFetch = globalThis.fetch;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-github-'));
  let server;
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    const keyFile = path.join(dir, 'github.key').replace(/\\/g, '/');
    await fs.writeFile(keyFile, '﻿file-secret\n');
    // A left-over password and Google client, and ADMIN_USERS naming a login: none of them may open anything.
    await fs.writeFile('.env', `SESSION_SECRET=test-session-secret\nADMIN_PASSWORD_HASH=scrypt$${'0'.repeat(32)}$${'0'.repeat(64)}\nADMIN_PASSWORD=hunter2hunter2\nOAUTH_GITHUB_CLIENT_ID=gh-client\nOAUTH_GITHUB_CLIENT_SECRET_FILE=${keyFile}\nADMIN_GITHUB_IDS=42\nADMIN_USERS=owner,intruder\nOAUTH_GOOGLE_CLIENT_ID=g-client\nOAUTH_GOOGLE_CLIENT_SECRET=g-secret\nLOGIN_REMOTE=github\nPUBLIC_HOSTS=news.example.test\n`);
    const { config } = await import('../server/config.js');
    const auth = await import('../server/auth.js');
    const security = await import('../server/security.js');
    await auth.prepareAuth();
    const env = await fs.readFile('.env', 'utf8');
    assert.doesNotMatch(env, /ADMIN_PASSWORD/, 'startup removes any password from .env');
    assert.match(env, /^SESSION_SECRET=test-session-secret$/m);

    const app = express();
    app.use(security.securityHeaders, security.sameOrigin, express.json());
    app.get('/private', auth.requireAuth, (_req, res) => res.json({ ok: true }));
    app.get('/api/me', auth.me);
    app.post('/api/logout', auth.logout);
    app.get('/auth/:provider', auth.oauthStart);
    app.get('/auth/:provider/callback', auth.oauthCallback);
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    config.publicUrl = `http://127.0.0.1:${port}`;
    const LOCAL = { Host: `127.0.0.1:${port}` };
    // A request as the tunnel delivers it: from loopback, addressed to the public name, with Cloudflare's headers.
    const TUNNEL = { Host: 'news.example.test', 'cf-ray': 'abc', 'cf-connecting-ip': '203.0.113.9' };
    const get = (route, headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
      r.on('error', reject); r.end(body);
    });
    const cookieOf = (res, name) => (res.headers['set-cookie'] || []).find((c) => c.startsWith(`${name}=`) && !/Max-Age=0/.test(c));

    for (const h of [LOCAL, TUNNEL]) {
      const me = JSON.parse((await get('/api/me', h)).body);
      assert.deepEqual([me.enabled, me.local, me.password, me.providers], [true, true, false, ['github']], 'only GitHub is offered');
      assert.equal((await get('/private', h)).status, 401);
      assert.equal((await get('/auth/google', h)).status, 404, 'Google sign-in does not exist');
    }
    assert.equal((await get('/private', { ...TUNNEL, Host: `127.0.0.1:${port}` })).status, 403, 'a tunnel request to any other name is refused');

    // Sessions forged the old ways do not work: a password session signed with the old key layout, and one with the
    // new key but no allowlisted account id.
    const forge = (key, payload) => { const p = Buffer.from(JSON.stringify({ j: 'j', i: Date.now(), e: Date.now() + 86400_000, ...payload })).toString('base64url'); return `nm_auth=${p}.${crypto.createHmac('sha256', key).update(p).digest('base64url')}`; };
    const oldKey = crypto.createHash('sha256').update(`test-session-secret|nm-session|scrypt$${'0'.repeat(32)}$${'0'.repeat(64)}|g-secret|`).digest('hex');
    const newKey = crypto.createHash('sha256').update('test-session-secret|nm-session|github-only').digest('hex');
    assert.equal((await get('/private', { ...LOCAL, Cookie: forge(oldKey, { u: 'admin', v: 'password' }) })).status, 401, 'an old password session is dead');
    assert.equal((await get('/private', { ...LOCAL, Cookie: forge(newKey, { u: 'admin', v: 'password' }) })).status, 401, 'no password session is honoured');
    assert.equal((await get('/private', { ...LOCAL, Cookie: forge(newKey, { u: 'owner', v: 'google' }) })).status, 401, 'no Google session is honoured');
    assert.equal((await get('/private', { ...LOCAL, Cookie: forge(newKey, { u: 'owner', v: 'github' }) })).status, 401, 'a GitHub session without an account id is not honoured');
    assert.equal((await get('/private', { ...LOCAL, Cookie: forge(newKey, { u: 'owner', v: 'github', g: '43' }) })).status, 401, 'an account id off the list is not honoured');

    // GitHub, stubbed: the account that signs in is whatever `account` holds.
    let account = { id: 42, login: 'Owner' }, tokenForm, requested = [];
    globalThis.fetch = async (url, init) => {
      requested.push(String(url));
      const json = (o) => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
      if (String(url) === 'https://github.com/login/oauth/access_token') { tokenForm = new URLSearchParams(String(init.body)); return json({ access_token: 'tok' }); }
      if (String(url) === 'https://api.github.com/user') return json(account);
      throw new Error(`unexpected request to ${url}`);
    };
    const signIn = async (headers) => {
      const start = await get('/auth/github?next=/admin', headers);
      assert.equal(start.status, 302);
      const to = new URL(start.headers.location), state = cookieOf(start, 'nm_oauth');
      const back = await get(`/auth/github/callback?code=c&state=${to.searchParams.get('state')}`, { ...headers, Cookie: state.split(';')[0] });
      return { to, state, back };
    };

    const ok = await signIn(TUNNEL);
    assert.equal(ok.to.origin + ok.to.pathname, 'https://github.com/login/oauth/authorize');
    assert.equal(ok.to.searchParams.get('client_id'), 'gh-client');
    assert.equal(ok.to.searchParams.get('redirect_uri'), 'https://news.example.test/auth/github/callback');
    assert.equal(ok.to.searchParams.get('allow_signup'), 'false');
    assert.match(ok.state, /; Secure/);
    assert.equal(tokenForm.get('client_secret'), 'file-secret', 'the secret comes from the key file, without its byte order mark');
    assert.equal(ok.back.status, 302); assert.equal(ok.back.headers.location, '/admin');
    const sessionCookie = cookieOf(ok.back, 'nm_auth');
    assert.match(sessionCookie, /HttpOnly; SameSite=Lax; Secure/);
    const cookie = sessionCookie.split(';')[0];
    assert.equal((await get('/private', { ...TUNNEL, Cookie: cookie })).status, 200);
    assert.deepEqual(JSON.parse((await get('/api/me', { ...TUNNEL, Cookie: cookie })).body).user, { name: 'Owner', via: 'github' });
    assert.equal((await get('/private', { ...LOCAL, Cookie: cookie })).status, 200, 'the same session works locally');

    // Only the id counts: an account with an allowlisted login (ADMIN_USERS, ignored now) or the owner's old name is refused.
    for (const other of [{ id: 43, login: 'Owner' }, { id: 44, login: 'intruder' }]) {
      account = other;
      const refused = await signIn(TUNNEL);
      assert.equal(refused.back.status, 403);
      assert(!cookieOf(refused.back, 'nm_auth'));
      assert(!/ADMIN_/.test(refused.back.body), 'a stranger is not told how the allowlist is configured');
    }

    // A state from another browser (no cookie) does not complete a sign-in.
    account = { id: 42, login: 'Owner' };
    const start = await get('/auth/github', TUNNEL);
    assert.equal((await get(`/auth/github/callback?code=c&state=${new URL(start.headers.location).searchParams.get('state')}`, TUNNEL)).status, 400);
    // The state cookie is signed with the same key but is never a session.
    assert.equal((await get('/private', { ...LOCAL, Cookie: cookieOf(start, 'nm_oauth').split(';')[0].replace('nm_oauth=', 'nm_auth=') })).status, 401);

    // Locally the redirect goes back to PUBLIC_URL.
    const local = await signIn(LOCAL);
    assert.equal(local.to.searchParams.get('redirect_uri'), `http://127.0.0.1:${port}/auth/github/callback`);
    assert.equal(local.back.status, 302);

    // Taking the id off the list locks that account out at once, whatever cookie it holds.
    config.oauth.githubIds = [];
    assert.equal((await get('/private', { ...LOCAL, Cookie: cookie })).status, 503, 'no allowlist: sign-in is off');
    config.oauth.githubIds = ['7'];
    assert.equal((await get('/private', { ...LOCAL, Cookie: cookie })).status, 401);
    config.oauth.githubIds = ['42'];
    assert.equal((await get('/private', { ...LOCAL, Cookie: cookie })).status, 200);

    // Without LOGIN_REMOTE the public name is closed again, even to a session made there.
    config.loginRemoteGithub = false;
    assert.equal((await get('/private', { ...TUNNEL, Cookie: cookie })).status, 403);
    assert.equal((await get('/auth/github', TUNNEL)).status, 403);
    assert.deepEqual(JSON.parse((await get('/api/me', TUNNEL)).body).providers, []);
  } finally {
    globalThis.fetch = realFetch;
    if (server) await new Promise((r) => server.close(r));
    process.chdir(oldCwd);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
