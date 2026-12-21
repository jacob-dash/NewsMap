// How NewsMap keeps Nova running (board card "Review 14"): she is checked on her HTTP /healthz with a deadline, not by
// a TCP connect (a hung Nova kept her port open for ever); restarts back off instead of every 15 s; a crash loop stops
// after a cap with one alert to the owner, instead of restarting for ever. Stand-in servers on loopback only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const servers = [];
after(() => { for (const s of servers) { s.closeAllConnections?.(); s.close(); } });
async function serve(handler) {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { host: '127.0.0.1', port: s.address().port };
}

test('health: ok only when /healthz answers ok within the deadline', async () => {
  const { checkHealth } = await import('../server/nova.js');
  const good = await serve((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: req.url === '/healthz' })); });
  const sick = await serve((_req, res) => { res.statusCode = 500; res.end('{}'); });
  const hung = await serve(() => { /* port open, never answers */ });
  assert.equal(await checkHealth(good, 1000), true);
  assert.equal(await checkHealth(sick, 1000), false);
  const t0 = Date.now();
  assert.equal(await checkHealth(hung, 300), false);
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(await checkHealth({ host: '127.0.0.1', port: 1 }, 300), false);
});

test('restarts back off, and reset once she has stayed up', async () => {
  const { Supervisor } = await import('../server/nova.js');
  const s = new Supervisor({ stableMs: 600_000 });
  let t = 0;
  const delays = [];
  for (let i = 0; i < 5; i++) { s.started(t); t += 1000; delays.push(s.exited(t)); }
  assert.deepEqual(delays, [15_000, 30_000, 60_000, 120_000, 300_000]);
  s.started(t); t += 700_000; // up for longer than stableMs
  assert.equal(s.exited(t), 15_000);
});

test('a crash loop stops after the cap with one alert, and starts are allowed again after the pause', async () => {
  const { Supervisor } = await import('../server/nova.js');
  const alerts = [];
  const s = new Supervisor({ maxStarts: 3, windowMs: 1_800_000, pauseMs: 1_800_000, alert: (text) => alerts.push(text) });
  let t = 0;
  for (let i = 0; i < 3; i++) { assert.equal(s.mayStart(t), true); s.started(t); t += 60_000; s.exited(t); }
  assert.equal(s.mayStart(t), false);
  assert.equal(s.mayStart(t + 1000), false);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /Nova/);
  assert.doesNotMatch(alerts[0], /\d{4,5}\b|[A-Z]:\\|\.py|\.log/); // no ports, paths or files in an alert
  assert.equal(s.mayStart(t + 1_900_000), true);
});

test('a hung Nova is restarted only after several failed checks and never during her start-up', async () => {
  const { Supervisor } = await import('../server/nova.js');
  const s = new Supervisor({ failsToRestart: 3, startupGraceMs: 120_000 });
  s.started(0);
  assert.equal(s.checked(false, 10_000), false);   // still starting
  assert.equal(s.checked(false, 20_000), false);
  assert.equal(s.checked(false, 130_000), false);
  assert.equal(s.checked(false, 145_000), false);
  assert.equal(s.checked(true, 160_000), false);   // one good answer starts the count again
  assert.equal(s.checked(false, 175_000), false);
  assert.equal(s.checked(false, 190_000), false);
  assert.equal(s.checked(false, 205_000), true);
});

test('the alert goes to the Discord bridge outbox as one plain message', async () => {
  const { queueOwnerAlert } = await import('../server/nova.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-outbox-'));
  try {
    const file = queueOwnerAlert('**Nova keeps crashing.** test', dir);
    assert.ok(file && file.endsWith('.json'));
    const box = path.join(dir, 'data', 'discord', 'outbox');
    const files = fs.readdirSync(box);
    assert.equal(files.length, 1);
    assert.match(files[0], /^msg-\d+\.json$/);
    const msg = JSON.parse(fs.readFileSync(path.join(box, files[0]), 'utf8'));
    assert.equal(msg.kind, 'alert');
    assert.match(msg.text, /Nova keeps crashing/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
