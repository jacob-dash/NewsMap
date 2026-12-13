import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

// The work board has its own cards (server/board.js), separate from the notes. A note goes on the board only when the
// user puts it there; the first board's fields inside the notes are taken over once and then removed from the notes.
// Nova adds, completes, moves and edits cards (title, details, due date) with her notes key, from this PC only, and
// removes one only by naming its current title; she cannot use DELETE or the full edit.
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
    const { writeDoc, readDoc } = await import('../server/pg/ready.js');
    // Notes as the first board left them: every note had board fields; one had been moved and dated.
    const old = [
      { id: 'n1', title: 'Groceries', body: '☐ milk\n☑ eggs', pinned: false, createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-02T10:00:00.000Z', column: 'backlog', rank: 2, due: null, doneAt: null },
      { id: 'n2', title: 'Taxes', body: 'file them', pinned: true, createdAt: '2026-10-01T10:00:00.000Z', updatedAt: '2026-10-01T10:00:00.000Z', column: 'inprogress', rank: 1, due: '2027-04-15', doneAt: null },
      { id: 'n3', title: 'Plain', body: 'never on the board', pinned: false, createdAt: '2026-10-05T10:00:00.000Z', updatedAt: '2026-10-05T10:00:00.000Z' },
    ];
    await writeDoc('notes.json', JSON.parse(JSON.stringify(old)));
    const notes = await import('../server/notes.js');
    const b = await import('../server/board.js');
    const { ensureNotesKey } = await import('../server/notes-key.js');
    const { extraRoutes } = await import('../server/routes/extras.js');

    // ---- First start: only the note with a board state of its own comes over, with its column, order and date ----
    const b0 = b.board();
    assert.deepEqual(b0.columns.map((c) => c.name), ['Backlog', 'To Do', 'In Progress', 'Done']);
    assert.equal(b0.tasks.length, 1, 'notes that sat untouched in the backlog are not put on the board');
    assert.deepEqual({ ...b0.tasks[0], id: undefined, createdAt: undefined, updatedAt: undefined }, { id: undefined, title: 'Taxes', body: 'file them', column: 'inprogress', due: '2027-04-15', rank: 1, doneAt: null, noteId: 'n2', createdAt: undefined, updatedAt: undefined });
    await new Promise((r) => setTimeout(r, 50)); // the board saves, then the notes drop the old fields
    const stored = notes.openNotes(readDoc('notes.json'));
    for (const n of stored) for (const k of ['column', 'rank', 'due', 'doneAt']) assert.ok(!(k in n), `note ${n.id} no longer has ${k}`);
    for (const o of old) { const n = stored.find((x) => x.id === o.id); for (const k of ['title', 'body', 'pinned', 'createdAt', 'updatedAt']) assert.equal(n[k], o[k], `${o.id}.${k} unchanged`); }
    assert.ok(readDoc('board.json').data, 'the board has its own sealed record');

    // ---- Field checks ----
    assert.deepEqual(b.cleanCard({ column: 'In progress', due: '2026-12-31', rank: 2.5, noteId: 'x' }), { column: 'inprogress', due: '2026-12-31', rank: 2.5 });
    assert.equal(b.cleanCard({ column: 'to-do' }).column, 'todo');
    assert.equal(b.cleanCard({ due: '' }).due, null);
    assert.throws(() => b.cleanCard({ column: 'someday' }), /column must be one of/);
    assert.throws(() => b.cleanCard({ due: '2026-02-30' }), /YYYY-MM-DD/);
    assert.throws(() => b.cleanCard({ rank: 'x' }), /rank/);

    // ---- Putting a note on the board copies it; the copy is the board's own; taking it off leaves the note ----
    const onBoard = await b.addTask({ noteId: 'n1' });
    assert.equal(onBoard.title, 'Groceries'); assert.equal(onBoard.body, old[0].body); assert.equal(onBoard.column, 'backlog'); assert.equal(onBoard.noteId, 'n1');
    assert.equal((await b.addTask({ noteId: 'n1' })).id, onBoard.id, 'a note is on the board once');
    await assert.rejects(b.addTask({ noteId: 'gone' }), /no longer exists/);
    await b.updateTask(onBoard.id, { title: 'Groceries (Sat)', column: 'done' });
    assert.equal(notes.noteById('n1').title, 'Groceries', 'editing the card leaves the note alone');
    assert.ok(b.board().tasks.find((t) => t.id === onBoard.id).doneAt, 'Done stamps doneAt');
    await b.deleteTask(onBoard.id);
    assert.ok(notes.noteById('n1'), 'taking it off the board keeps the note');
    assert.ok(!b.board().tasks.some((t) => t.noteId === 'n1'));
    assert.equal(notes.listNotes().length, 3, 'the notes are all still there');

    // ---- Over HTTP: Nova's key reads, adds and completes; visitors and the tunnel get nothing ----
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
        let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d ? JSON.parse(d) : null }));
      });
      r.on('error', reject); r.end(data);
    });
    const nova = { Authorization: `Bearer ${key}` };
    const refused = (r) => assert.ok([401, 403].includes(r.status), `refused, got ${r.status}`);

    assert.equal((await send('GET', '/api/board')).status, 401, 'no key, no session');
    refused(await send('POST', '/api/board/tasks', { ...nova, 'cf-ray': 'x', 'cf-connecting-ip': '203.0.113.9' }, { title: 'x' }));
    refused(await send('POST', '/api/board/tasks', { ...nova, Host: 'news.example.test', 'cf-ray': 'x' }, { title: 'x' }));

    const added = await send('POST', '/api/board/tasks', nova, { title: 'Renew passport', column: 'In Progress', due: '2027-01-10' });
    assert.equal(added.status, 201);
    assert.equal(added.body.column, 'inprogress'); assert.equal(added.body.due, '2027-01-10'); assert.equal(added.body.noteId, null);
    const plain = await send('POST', '/api/board/tasks', nova, { title: 'Call the bank' });
    assert.equal(plain.body.column, 'todo', 'To Do by default');
    assert.equal((await send('POST', '/api/board/tasks', nova, { title: '  ' })).status, 400);
    assert.equal((await send('POST', '/api/board/tasks', nova, { title: 'x', column: 'later' })).status, 400);
    const done = await send('POST', `/api/board/tasks/${added.body.id}/complete`, nova, {});
    assert.equal(done.status, 200); assert.equal(done.body.column, 'done');
    assert.equal((await send('POST', '/api/board/tasks/nope/complete', nova, {})).status, 404);
    // ---- Nova's narrow edit: move between columns, change title, details or due date; nothing else ----
    const edit = (id, body, headers = nova) => send('POST', `/api/board/tasks/${id}/edit`, headers, body);
    const moved = await edit(plain.body.id, { column: 'In Progress' });
    assert.equal(moved.status, 200); assert.equal(moved.body.column, 'inprogress'); assert.equal(moved.body.doneAt, null);
    assert.equal((await edit(plain.body.id, { column: 'Backlog' })).body.column, 'backlog');
    assert.equal((await edit(plain.body.id, { column: 'to do' })).body.column, 'todo');
    const toDone = await edit(plain.body.id, { column: 'done' });
    assert.ok(toDone.body.doneAt, 'moving to Done stamps doneAt');
    assert.equal((await edit(plain.body.id, { column: 'todo' })).body.doneAt, null, 'and moving out clears it');
    const rankBefore = (await send('GET', '/api/board', nova)).body.tasks.find((t) => t.id === plain.body.id).rank;
    const changed = await edit(plain.body.id, { title: 'Call the bank (Monday)', body: 'ask about the fee', due: '2027-02-01', rank: -99, noteId: 'n3', id: 'x', doneAt: 'x' });
    assert.equal(changed.status, 200);
    assert.deepEqual([changed.body.id, changed.body.title, changed.body.body, changed.body.due, changed.body.rank, changed.body.noteId], [plain.body.id, 'Call the bank (Monday)', 'ask about the fee', '2027-02-01', rankBefore, null], 'rank, noteId and the rest are ignored');
    assert.equal((await edit(plain.body.id, { due: '' })).body.due, null, 'an empty due date clears it');
    assert.equal((await edit(plain.body.id, {})).status, 400, 'an empty edit is refused');
    assert.equal((await edit(plain.body.id, { rank: 3 })).status, 400, 'rank alone is not something the key may change');
    assert.equal((await edit(plain.body.id, { title: '   ' })).status, 400, 'a card keeps a title');
    assert.equal((await edit(plain.body.id, { column: 'someday' })).status, 400);
    assert.equal((await edit(plain.body.id, { due: '2027-02-30' })).status, 400);
    assert.equal((await edit(plain.body.id, { title: 7 })).status, 400);
    assert.equal((await edit('nope', { column: 'done' })).status, 404);
    assert.equal((await edit(plain.body.id, { column: 'done' }, {})).status, 401, 'no key, no edit');
    refused(await edit(plain.body.id, { column: 'done' }, { ...nova, 'cf-ray': 'x', 'cf-connecting-ip': '203.0.113.9' }));
    refused(await edit(plain.body.id, { column: 'done' }, { ...nova, Host: 'news.example.test' }));
    refused(await edit(plain.body.id, { column: 'done' }, { Authorization: `Bearer ${'0'.repeat(64)}` }));
    const sealed = JSON.stringify(readDoc('board.json'));
    assert.ok(!sealed.includes('Call the bank (Monday)') && !sealed.includes('ask about the fee'), 'the edit is saved sealed');
    assert.equal(b.board().tasks.find((t) => t.id === plain.body.id).title, 'Call the bank (Monday)', 'and opens again');
    await edit(plain.body.id, { title: 'Call the bank', body: '', column: 'todo' });
    assert.equal((await send('PUT', `/api/board/tasks/${plain.body.id}`, nova, { column: 'done' })).status, 401, 'the key cannot use the full edit');
    assert.equal((await send('DELETE', `/api/board/tasks/${plain.body.id}`, nova)).status, 401, 'the key cannot use DELETE');
    // ---- Nova's remove: one card, and only when the body names its current title ----
    const remove = (id, body, headers = nova) => send('POST', `/api/board/tasks/${id}/remove`, headers, body);
    const extra = await send('POST', '/api/board/tasks', nova, { title: 'Old idea', body: 'drop me' });
    assert.equal((await remove(extra.body.id, {})).status, 409, 'no title, nothing removed');
    assert.equal((await remove(extra.body.id, { title: 'Call the bank' })).status, 409, "another card's title removes nothing");
    assert.equal((await remove(extra.body.id, { title: 7 })).status, 409);
    assert.equal((await remove('nope', { title: 'Old idea' })).status, 404);
    assert.equal((await remove(extra.body.id, { title: 'Old idea' }, {})).status, 401, 'no key, no remove');
    refused(await remove(extra.body.id, { title: 'Old idea' }, { ...nova, 'cf-ray': 'x', 'cf-connecting-ip': '203.0.113.9' }));
    refused(await remove(extra.body.id, { title: 'Old idea' }, { ...nova, Host: 'news.example.test' }));
    assert.ok(b.board().tasks.some((t) => t.id === extra.body.id), 'still there after every refusal');
    const removed = await remove(extra.body.id, { title: 'Old idea' });
    assert.equal(removed.status, 200); assert.deepEqual([removed.body.id, removed.body.title, removed.body.body], [extra.body.id, 'Old idea', 'drop me']);
    assert.ok(!b.board().tasks.some((t) => t.id === extra.body.id), 'gone from the board');
    assert.equal((await remove(extra.body.id, { title: 'Old idea' })).status, 404, 'a second remove finds nothing');
    const fromNote = await b.addTask({ noteId: 'n3' });
    assert.equal((await remove(fromNote.id, { title: 'Plain' })).status, 200);
    assert.ok(notes.noteById('n3'), 'removing a card that came from a note keeps the note');
    const read = await send('GET', '/api/board', nova);
    assert.deepEqual(read.body.tasks.map((t) => [t.title, t.column]).sort(), [['Call the bank', 'todo'], ['Renew passport', 'done'], ['Taxes', 'inprogress']]);
    // Nova reads the cards opened here (titles, details, due dates); the sealed record and the keys never leave NewsMap.
    const passport = read.body.tasks.find((t) => t.title === 'Renew passport');
    assert.equal(passport.due, '2027-01-10'); assert.equal(typeof passport.body, 'string');
    const wire = JSON.stringify(read.body);
    assert.ok(!wire.includes(key) && !/"(iv|tag|data|ciphertext|sealed)"/.test(wire), 'nothing sealed or secret in the answer');
    // The notes routes no longer carry board fields.
    const listed = await send('GET', '/api/notes', nova);
    assert.ok(listed.body.notes.every((n) => !('column' in n) && !('due' in n)));
  } finally {
    if (server) await new Promise((r) => server.close(r));
    process.chdir(oldCwd);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
