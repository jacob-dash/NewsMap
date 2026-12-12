import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

// The schedule routes against a stand-in for Nova's local API: reading passes her answer on (with what may be
// written), and a reminder is added or removed only when the request says the owner confirmed it.
test('schedule: reads pass through; reminder writes need confirmation and go to Nova as asked', async () => {
  const oldCwd = process.cwd(), oldLocal = process.env.LOCALAPPDATA;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-schedule-'));
  const servers = [];
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    await fs.writeFile('.env', '');
    const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', () => r(s.address().port)); });

    // Nova: records what it is asked. `old` = a Nova started before she had the write routes.
    const seen = []; let old = false;
    const novaPort = await listen(http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, token: req.headers['x-nova-token'], body: body ? JSON.parse(body) : null });
        const send = (status, json) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
        if (req.method === 'GET' && req.url.startsWith('/api/schedule?')) return send(200, { events: [{ title: 'Mine', kind: 'reminder', source: 'Nova', id: 4 }], notes: [], writes: { calendar: false, reminders: !old } });
        if (old) return send(req.method === 'DELETE' ? 405 : 404, { detail: 'Not Found' });
        if (req.method === 'POST' && req.url === '/api/schedule/reminders') return JSON.parse(body).at.startsWith('2020') ? send(400, { error: 'that time has already passed' }) : send(200, { ok: true });
        if (req.method === 'DELETE' && req.url === '/api/schedule/reminders/4') return send(200, { ok: true });
        if (req.method === 'DELETE') return send(404, { error: 'No reminder with that id.' });
        send(404, {});
      });
    }));
    process.env.NOVA_DIR = path.join(dir, 'nova'); process.env.NOVA_AUTOSTART = 'false';
    process.env.LOCALAPPDATA = path.join(dir, 'local');
    await fs.mkdir(process.env.NOVA_DIR); await fs.mkdir(path.join(dir, 'local', 'waifu'), { recursive: true });
    await fs.writeFile(path.join(process.env.NOVA_DIR, 'config.json'), JSON.stringify({ port: novaPort }));
    await fs.writeFile(path.join(dir, 'local', 'waifu', 'nova-local.token'), 'nova-key\n');

    const { config } = await import('../server/config.js');
    const auth = await import('../server/auth.js');
    const security = await import('../server/security.js');
    const { scheduleRoutes } = await import('../server/routes/schedule.js');
    await auth.prepareAuth();
    const app = express();
    app.use(security.securityHeaders, security.sameOrigin, express.json());
    scheduleRoutes(app);
    const port = await listen(http.createServer(app));
    config.publicUrl = `http://localhost:${port}`;
    const call = (method, route, body, headers = {}) => new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const r = http.request({ host: '127.0.0.1', port, path: route, method, headers: { Host: `localhost:${port}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, json: b ? JSON.parse(b) : null }));
      });
      r.on('error', reject); r.end(data);
    });
    const good = { text: '  Call   the dentist ', date: '2099-03-04', time: '09:30', repeat: 'weekly' };

    // Reading: Nova's answer, her key sent, and what can be written passed on. The calendar never can be.
    const read = await call('GET', '/api/schedule?start=2026-12-01');
    assert.equal(read.status, 200);
    assert.deepEqual(read.json.writes, { calendar: false, reminders: true });
    assert.equal(read.json.briefUrl, `http://127.0.0.1:${novaPort}/brief`);
    assert.equal(seen.at(-1).token, 'nova-key');

    // Nothing is added or removed without the confirmation flag: Nova is not even asked.
    const before = seen.length;
    assert.equal((await call('POST', '/api/schedule/reminders', good)).status, 428);
    assert.equal((await call('POST', '/api/schedule/reminders', { ...good, confirmed: 'true' })).status, 428);
    assert.equal((await call('DELETE', '/api/schedule/reminders/4')).status, 428);
    assert.equal((await call('DELETE', '/api/schedule/reminders/4', {})).status, 428);
    assert.equal(seen.length, before, 'an unconfirmed write never reaches Nova');

    // Confirmed: sent as her set_reminder takes it, with the text tidied.
    assert.equal((await call('POST', '/api/schedule/reminders', { ...good, confirmed: true })).status, 200);
    assert.deepEqual(seen.at(-1), { method: 'POST', url: '/api/schedule/reminders', token: 'nova-key', body: { text: 'Call the dentist', at: '2099-03-04 09:30', repeat: 'weekly' } });
    for (const bad of [{ text: ' ' }, { text: 'x'.repeat(301) }, { date: '2099-02-30' }, { date: 'tomorrow' }, { time: '24:00' }, { time: '9:30' }, { repeat: 'yearly' }]) {
      const n = seen.length;
      assert.equal((await call('POST', '/api/schedule/reminders', { ...good, ...bad, confirmed: true })).status, 400, JSON.stringify(bad));
      assert.equal(seen.length, n);
    }
    // Her refusal comes back in her words, as a failure.
    const past = await call('POST', '/api/schedule/reminders', { ...good, date: '2020-01-01', confirmed: true });
    assert.deepEqual([past.status, past.json.error], [400, 'that time has already passed']);

    assert.equal((await call('DELETE', '/api/schedule/reminders/4', { confirmed: true })).status, 200);
    assert.equal(seen.at(-1).method, 'DELETE');
    assert.equal((await call('DELETE', '/api/schedule/reminders/9', { confirmed: true })).status, 404);
    assert.equal((await call('DELETE', '/api/schedule/reminders/4%2F..%2Fx', { confirmed: true })).status, 400);

    // Another site's page cannot write, confirmed or not; and a visitor from outside is not the owner.
    assert.equal((await call('POST', '/api/schedule/reminders', { ...good, confirmed: true }, { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://elsewhere.example' })).status, 403);
    const reached = seen.length;
    assert.ok([401, 403].includes((await call('POST', '/api/schedule/reminders', { ...good, confirmed: true }, { Host: 'news.spherein.space', 'CF-Connecting-IP': '203.0.113.9' })).status));
    assert.equal(seen.length, reached);

    // A Nova without the routes: said plainly, never reported as done.
    old = true;
    assert.deepEqual((await call('GET', '/api/schedule?start=2026-12-01')).json.writes, { calendar: false, reminders: false });
    const cannot = await call('POST', '/api/schedule/reminders', { ...good, confirmed: true });
    assert.equal(cannot.status, 501); assert.match(cannot.json.error, /cannot take reminders/);
    assert.equal((await call('DELETE', '/api/schedule/reminders/4', { confirmed: true })).status, 501);
  } finally {
    for (const s of servers) s.close();
    process.chdir(oldCwd);
    if (oldLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocal;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
});
