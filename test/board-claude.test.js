import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

// "Send to Claude" on a board card goes to Nova (her /api/t3/jobs/new), never to Claude itself: Opus 5.5 unless the
// card's note names another model, only for the owner, and only once the page says the send was confirmed.
test('board: send to Claude through Nova', async () => {
  const oldCwd = process.cwd(), oldLocal = process.env.LOCALAPPDATA;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-board-claude-'));
  const servers = [];
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    await fs.writeFile('.env', 'SESSION_SECRET=s\nADMIN_GITHUB_IDS=42\nPUBLIC_HOSTS=news.example.test\n');
    const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', () => r(s.address().port)); });

    // Nova: records what she is asked; `answer` decides her reply.
    const seen = []; let answer = (body) => [200, { ok: true, message: `Started a thread on Claude ${body.model} (id th-123). The agent is working on it now.` }];
    const novaPort = await listen(http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const json = body ? JSON.parse(body) : null;
        seen.push({ method: req.method, url: req.url, token: req.headers['x-nova-token'], body: json });
        const [status, out] = req.url === '/api/t3/jobs/new' && req.method === 'POST' ? answer(json) : [404, { detail: 'Not Found' }];
        res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out));
      });
    }));
    process.env.NOVA_DIR = path.join(dir, 'nova'); process.env.NOVA_AUTOSTART = 'false';
    process.env.LOCALAPPDATA = path.join(dir, 'local');
    await fs.mkdir(process.env.NOVA_DIR); await fs.mkdir(path.join(dir, 'local', 'waifu'), { recursive: true });
    await fs.writeFile(path.join(process.env.NOVA_DIR, 'config.json'), JSON.stringify({ port: novaPort }));
    await fs.writeFile(path.join(dir, 'local', 'waifu', 'nova-local.token'), 'nova-key\n');

    const { config } = await import('../server/config.js');
    const security = await import('../server/security.js');
    const b = await import('../server/board.js');
    const notes = await import('../server/notes.js');
    const bc = await import('../server/board-claude.js');
    const { localKey, LOCAL_KEY_HEADER } = await import('../server/local-key.js');
    const { extraRoutes } = await import('../server/routes/extras.js');

    // ---- Which model: Opus 5.5 by default; a "model:" line or an asking phrase in the note changes it ----
    assert.deepEqual(bc.claudeTarget({ title: 'x', body: 'Look at Haiku costs in the screen stage' }), { model: 'Opus 5.5', project: 'No project', fromNote: false }, 'a model merely mentioned does not count');
    assert.deepEqual(bc.claudeTarget({ title: 'x', body: 'details\nmodel: sonnet 5.5\nproject: NewsMap' }), { model: 'sonnet 5.5', project: 'NewsMap', fromNote: true });
    assert.equal(bc.claudeTarget({ title: 'x', body: 'Please use Fable 5.2 for this one.' }).model, 'Fable 5.2');
    assert.equal(bc.claudeTarget({ title: 'x', body: 'Model = haiku; rm -rf /' }).model, 'haiku', 'a remark after the model is left out');
    assert.equal(bc.claudeTarget({ title: 'x', body: 'model: sonnet 5.5 (cheaper)' }).model, 'sonnet 5.5');
    assert.equal(bc.claudeTarget({ title: 'x', body: 'model: <b>opus</b>/5' }).model, 'b opus b 5', 'only plain characters reach Nova');
    const note = await notes.createNote({ title: 'From a note', body: 'Fix the map\nClaude: sonnet' });
    const linked = await b.addTask({ noteId: note.id });
    await b.updateTask(linked.id, { body: 'Fix the map' });
    assert.equal(bc.claudeTarget(b.board().tasks.find((t) => t.id === linked.id)).model, 'sonnet', 'a card copied from a note also reads that note');
    assert.equal(bc.claudePrompt({ title: 'Do it', body: 'step one\nmodel: opus\nproject: x\nstep two' }), 'Do it\n\nstep one\nstep two\n\n(Sent from a card on the NewsMap work board.)');

    // ---- Over HTTP ----
    const app = express();
    app.use(security.securityHeaders, security.sameOrigin, express.json());
    extraRoutes(app);
    const port = await listen(http.createServer(app));
    config.publicUrl = `http://localhost:${port}`;
    const owner = { [LOCAL_KEY_HEADER]: localKey() };
    const call = (method, route, headers = {}, body) => new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const all = { Host: `localhost:${port}`, 'Sec-Fetch-Site': 'same-origin', ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers };
      const r = http.request({ host: '127.0.0.1', port, path: route, method, headers: all }, (res) => {
        let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d ? JSON.parse(d) : null }));
      });
      r.on('error', reject); r.end(data);
    });
    const plain = await b.addTask({ title: 'Tidy the logs', body: 'all of them' });
    const route = `/api/board/tasks/${plain.id}/claude`;

    // The board read names each card's model, so the menu can show it before the click.
    const read = await call('GET', '/api/board', owner);
    assert.equal(read.status, 200);
    assert.equal(read.body.tasks.find((t) => t.id === plain.id).claude.model, 'Opus 5.5');
    assert.equal(read.body.tasks.find((t) => t.id === linked.id).claude.model, 'sonnet');

    // Nobody but the owner, and nothing without the confirmation: Nova is not even asked.
    assert.equal((await call('POST', route, {}, { confirmed: true })).status, 401);
    assert.equal((await call('POST', route, owner, {})).status, 428);
    assert.equal((await call('POST', route, owner, { confirmed: 'true' })).status, 428);
    assert.equal((await call('POST', '/api/board/tasks/nope/claude', owner, { confirmed: true })).status, 404);
    assert.equal(seen.length, 0);

    // Confirmed: to Nova with her key, Opus 5.5, the card's text.
    const sent = await call('POST', route, owner, { confirmed: true });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.threadId, 'th-123');
    assert.equal(sent.body.model, 'Opus 5.5');
    assert.deepEqual(seen.at(-1), { method: 'POST', url: '/api/t3/jobs/new', token: 'nova-key', body: { project: 'No project', model: 'Opus 5.5', message: 'Tidy the logs\n\nall of them\n\n(Sent from a card on the NewsMap work board.)' } });

    // The note's model wins.
    assert.equal((await call('POST', `/api/board/tasks/${linked.id}/claude`, owner, { confirmed: true })).status, 200);
    assert.equal(seen.at(-1).body.model, 'sonnet');

    // Nova's refusal is passed on in her words; a Nova without the route says so; a Nova that is down is a 503.
    answer = () => [409, { error: "'Nope' is not a T3 Code project." }];
    const refused = await call('POST', route, owner, { confirmed: true });
    assert.equal(refused.status, 409); assert.match(refused.body.error, /not a T3 Code project/);
    answer = () => [404, { detail: 'Not Found' }];
    assert.equal((await call('POST', route, owner, { confirmed: true })).status, 501);
    await fs.writeFile(path.join(process.env.NOVA_DIR, 'config.json'), JSON.stringify({ port: 1 }));
    assert.equal((await call('POST', route, owner, { confirmed: true })).status, 503);
  } finally {
    for (const s of servers) s.close();
    process.chdir(oldCwd);
    if (oldLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocal;
  }
});
