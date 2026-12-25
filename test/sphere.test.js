import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { config } from '../server/config.js';
import { askModel, route } from '../server/llm.js';

let server, folder, seen, active = 0, peak = 0, status = 200, delay = 15;
const order = [];
let reply = '{"place":"Kharkiv","country":"UA"}', finish = 'stop';
const saved = { ...config.sphere };
before(async () => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sphere-test-'));
  const keyFile = path.join(folder, 'key');
  fs.writeFileSync(keyFile, 'Bearer test-sphere');
  server = http.createServer(async (req, res) => {
    active++; peak = Math.max(peak, active);
    let text = '';
    for await (const chunk of req) text += chunk;
    seen = { url: req.url, headers: req.headers, body: JSON.parse(text) };
    order.push(seen.body.messages[1].content);
    await new Promise((r) => setTimeout(r, delay));
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: finish }], usage: { prompt_tokens: 50, completion_tokens: 12 } }));
    active--;
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  Object.assign(config.sphere, { enabled: true, keyFile, baseURL: `http://127.0.0.1:${server.address().port}/v1`, model: 'newsmap-worker/newsmap-qwen35-9b', context: 8192 });
});
after(() => { Object.assign(config.sphere, saved); server.close(); fs.rmSync(folder, { recursive: true }); });
const call = (extra = {}) => askModel({ stage: 'sphere-test', system: 'Locate the event.', prompt: 'Floods in Kharkiv', schema: z.object({ place: z.string(), country: z.string() }), ...extra });

test('all tiers select the explicit remote model even with Claude configured', () => {
  for (const tier of ['fast', 'extra', 'desk', 'smart', 'brief']) assert.deepEqual(route(tier), { provider: 'sphere', model: config.sphere.model });
});
test('OpenAI request, bounded output, schema, credentials, disabled thinking, and token accounting', async () => {
  const result = await call();
  assert.equal(seen.url, '/v1/chat/completions');
  assert.equal(seen.headers.authorization, 'Bearer test-sphere');
  assert.equal(seen.headers['user-agent'], 'NewsMap/1.0');
  assert.equal(seen.body.model, config.sphere.model);
  assert.equal(seen.body.max_tokens, 2000);
  assert.equal(seen.body.response_format.json_schema.schema.type, 'object');
  assert.equal(seen.body.chat_template_kwargs.enable_thinking, false);
  assert.deepEqual(result.data, { place: 'Kharkiv', country: 'UA' });
  assert.equal(result.provider, 'sphere');
  assert.equal(result.usage.input_tokens, 50);
  assert.equal(result.cost, null);
});
test('one remote inference slot across concurrent calls', async () => {
  await Promise.all([call(), call(), call()]);
  assert.equal(peak, 1);
});
test('schema errors and oversized prompts fail without quietly dropping text', async () => {
  reply = '{"country":123}';
  await assert.rejects(call(), /invalid structured output/);
  reply = '{"place":"Kharkiv","country":"UA"}';
  await assert.rejects(call({ prompt: 'x'.repeat(30000) }), /context budget/);
});
test('worker failures never fall back and the request queue recovers', async () => {
  status = 503;
  await assert.rejects(call(), /HTTP 503/);
  status = 200;
  assert.equal((await call()).provider, 'sphere');
});
test('truncation is preserved so the pipeline can retry unanswered items', async () => {
  finish = 'length'; reply = '{"place":';
  const result = await call();
  assert.equal(result.truncated, true);
  assert.equal(result.data, null);
  finish = 'stop';
});

test('a call someone waits on goes ahead of the queued pipeline calls', async () => {
  delay = 60; order.length = 0; reply = '{"place":"Kharkiv","country":"UA"}';
  const background = [1, 2, 3].map((n) => call({ stage: 'screen', prompt: `bg${n}` }));
  await new Promise((r) => setTimeout(r, 10)); // bg1 is on the slot now
  const brief = call({ stage: 'digest', prompt: 'brief' });
  await Promise.all([...background, brief]);
  delay = 15;
  assert.deepEqual(order, ['bg1', 'brief', 'bg2', 'bg3']);
});
test('a queued call fails as busy when its time runs out instead of waiting for the slot', async () => {
  delay = 400;
  let freed = false; // not a clock: on a busy PC everything here runs late
  const first = call({ stage: 'screen' }).then(() => { freed = true; });
  await assert.rejects(call({ stage: 'translate', timeoutMs: 100 }), (e) => e.name === 'SphereError' && e.busy && e.transient);
  assert.equal(freed, false, 'rejected before the slot freed up');
  await first;
  delay = 15;
});
test('worker and network failures are marked transient', async () => {
  status = 530;
  await assert.rejects(call(), (e) => e.name === 'SphereError' && e.status === 530 && e.transient);
  status = 200;
  const url = config.sphere.baseURL;
  config.sphere.baseURL = 'http://127.0.0.1:1/v1';
  await assert.rejects(call(), (e) => e.name === 'SphereError' && e.transient && /unreachable/.test(e.message));
  config.sphere.baseURL = url;
});

// Node gives each resolved address 250 ms to connect (happy eyeballs). The worker sits behind Cloudflare, where a
// TCP connect can take 0.4-1.4 s and IPv6 has no route: every call then failed as "unreachable (ETIMEDOUT)" in about
// half a second while curl to the same URL worked.
test('outgoing connections get more than 250 ms per address', async () => {
  const net = await import('node:net');
  assert.ok(net.getDefaultAutoSelectFamilyAttemptTimeout() >= 2000);
});
