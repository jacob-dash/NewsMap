import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

// The work board: the notes are its cards. Notes saved before the board keep their text and land in the backlog;
// Nova adds tasks and marks them done with her notes key, from this PC only.
test('work board', async () => {
  const oldCwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'newsmap-board-'));
  let server;
  try {
    process.chdir(dir);
    process.env.DOTENV_CONFIG_PATH = path.join(dir, '.env');
    await fs.writeFile('.env', 'SESSION_SECRET=s\nADMIN_GITHUB_IDS=42\nPUBLIC_HOSTS=news.example.test\n');
    const { config } = await import('../server/config.js');
    const security = await import('../server/security.js');
    const { writeDoc } = await import('../server/pg/ready.js');
    // Two notes as the notes panel saved them before the board existed (an older plain list, no column, no due date).
    const old = [
      { id: 'old1', title: 'Groceries', body: '☐ milk\n☑ eggs', pinned: false, createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-02T10:00:00.000Z' },
      { id: 'old2', title: '', body: 'Pinned thought', pinned: true, createdAt: '2026-10-01T10:00:00.000Z', updatedAt: '2026-10-01T10:00:00.000Z' },
    ];
    await writeDoc('notes.json', JSON.parse(JSON.stringify(old)));
    const notes = await import('../server/notes.js');
    const { ensureNotesKey } = await import('../server/notes-key.js');
    const { extraRoutes } = await import('../server/routes/extras.js');

    // ---- Migration: same text, same times, backlog, in the order the notes list showed them ----
    const b0 = notes.board();
    assert.deepEqual(b0.columns.map((c) => c.name), ['Backlog', 'To Do', 'In Progress', 'Done']);
    assert.deepEqual(b0.tasks.map((t) => t.id), ['old2', 'old1'], 'pinned first, as in the notes list');
    for (const o of old) {
      const t = b0.tasks.find((x) => x.id === o.id);
      for (const k of Object.keys(o)) assert.equal(t[k], o[k], `${o.id}.${k} unchanged`);
      assert.equal(t.column, 'backlog'); assert.equal(t.due, null);
    }

    // ---- Field checks ----
    assert.deepEqual(notes.cleanNote({ column: 'In progress', due: '2026-12-31', rank: 2.5 }), { column: 'inprogress', due: '2026-12-31', rank: 2.5 });
    assert.equal(notes.cleanNote({ column: 'to-do' }).column, 'todo');
    assert.equal(notes.cleanNote({ due: '' }).due, null);
    assert.throws(() => notes.cleanNote({ column: 'someday' }), /column must be one of/);
    assert.throws(() => notes.cleanNote({ due: '2026-02-30' }), /YYYY-MM-DD/);
    assert.throws(() => notes.cleanNote({ due: 'tomorrow' }), /YYYY-MM-DD/);
    assert.throws(() => notes.cleanNote({ rank: 'x' }), /rank/);

    // ---- Moving a card keeps its text and edit time; Done stamps doneAt, leaving Done clears it ----
    const moved = await notes.updateNote('old1', { column: 'done' });
    assert.equal(moved.body, old[0].body); assert.equal(moved.updatedAt, old[0].updatedAt);
    assert.ok(moved.doneAt);
    assert.equal((await notes.updateNote('old1', { column: 'todo', due: '2027-01-05' })).doneAt, null);

    // ---- Over HTTP: Nova's key adds and completes; visitors and the tunnel get nothing ----
    ensureNotesKey();
    const key = (await fs.readFile(config.notesKey.file, 'utf8')).trim();
    const app = express();
    app.use(security.securityHeaders, security.sameOrigin, express.json());
    extraRoutes(app);
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    config.publicUrl = `http://localhost:${port}`;
    const send = (method, route, headers = {}, body) => new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const all = { Host: `localhost:${port}`, 'Sec-Fetch-Site': 'same-site', ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers };
      const r = http.request({ host: '127.0.0.1', port, path: route, method, headers: all }, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : null }));
      });
      r.on('error', reject); r.end(data);
    });
    const nova = { Authorization: `Bearer ${key}` };

    assert.equal((await send('GET', '/api/board')).status, 401, 'no key, no session');
    assert.equal((await send('POST', '/api/board/tasks', {}, { title: 'x' })).status, 401);
    const refused = (r) => assert.ok([401, 403].includes(r.status), `refused, got ${r.status}`);
    refused(await send('POST', '/api/board/tasks', { ...nova, 'cf-ray': 'x', 'cf-connecting-ip': '203.0.113.9' }, { title: 'x' }));
    refused(await send('POST', '/api/board/tasks', { ...nova, Host: 'news.example.test', 'cf-ray': 'x' }, { title: 'x' }));
    refused(await send('POST', '/api/board/tasks/old1/complete', { ...nova, 'X-Forwarded-For': '203.0.113.9' }, {}));

    const added = await send('POST', '/api/board/tasks', nova, { title: 'Renew passport', column: 'In Progress', due: '2027-01-10' });
    assert.equal(added.status, 201);
    assert.equal(added.body.column, 'inprogress'); assert.equal(added.body.due, '2027-01-10'); assert.equal(added.body.title, 'Renew passport');
    const plain = await send('POST', '/api/board/tasks', nova, { title: 'Call the bank' });
    assert.equal(plain.body.column, 'todo', 'To Do by default'); assert.equal(plain.body.due, null);
    assert.ok(plain.body.rank > notes.board().tasks.find((t) => t.id === 'old1').rank, 'added at the bottom of its column');
    assert.equal((await send('POST', '/api/board/tasks', nova, { title: '  ' })).status, 400);
    assert.equal((await send('POST', '/api/board/tasks', nova, { title: 'x', column: 'later' })).status, 400);
    assert.equal((await send('POST', '/api/board/tasks', nova, { title: 'x', due: '12/01/2026' })).status, 400);

    const done = await send('POST', `/api/board/tasks/${added.body.id}/complete`, nova, {});
    assert.equal(done.status, 200); assert.equal(done.body.column, 'done'); assert.ok(done.body.doneAt);
    assert.equal((await send('POST', '/api/board/tasks/nope/complete', nova, {})).status, 404);

    const read = await send('GET', '/api/board', nova);
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.tasks.map((t) => [t.title || t.body, t.column]).sort(), [['Call the bank', 'todo'], ['Groceries', 'todo'], ['Pinned thought', 'backlog'], ['Renew passport', 'done']]);
    // The key still cannot edit or delete a card directly.
    assert.equal((await send('PUT', `/api/notes/${plain.body.id}`, nova, { column: 'done' })).status, 401);
    assert.equal((await send('DELETE', `/api/notes/${plain.body.id}`, nova)).status, 401);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    process.chdir(oldCwd);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
