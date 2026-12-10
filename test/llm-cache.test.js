// Prompt caching on the API path of llm.js (CLAUDE_MODE=api), against a stand-in API on 127.0.0.1: the fixed part
// (system rules, schema) comes first and is byte-identical across calls, the batch goes in the user turn, one 1-hour
// breakpoint sits on the last fixed block once the stage repeats within the hour, and cache tokens reach the ledger.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { z } from 'zod';

let server;
const seen = [];
let usage = { input_tokens: 10, output_tokens: 5 };
before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const b = JSON.parse(body);
      seen.push({ url: req.url, body: b });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: `msg_${seen.length}`, type: 'message', role: 'assistant', model: b.model, content: [{ type: 'text', text: '{"keep":[]}' }], stop_reason: 'end_turn', usage }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('apiParams: fixed blocks first, one 1-hour breakpoint on the last fixed block, the batch in the user turn', async () => {
  const { apiParams } = await import('../server/llm.js');
  const req = { model: 'claude-haiku-5-5', system: ['RULES', 'MORE RULES', 'per-call note'], cacheSystem: 2, prompt: '0 | headline', schema: z.object({ keep: z.array(z.number()) }), maxTokens: 100, effort: 'low', thinking: 'off' };
  const p = apiParams(req, true);
  assert.deepEqual(p.system.map((b) => b.cache_control || null), [null, { type: 'ephemeral', ttl: '1h' }, null]);
  assert.deepEqual(p.messages, [{ role: 'user', content: '0 | headline' }]);
  assert.equal(p.output_config.format.type, 'json_schema');
  assert.deepEqual(p.thinking, { type: 'disabled' });
  assert.ok(apiParams(req, false).system.every((b) => !b.cache_control));
  // Another batch: everything before the user turn is the same bytes.
  const q = apiParams({ ...req, prompt: '0 | another headline' }, true);
  const head = (x) => JSON.stringify({ model: x.model, system: x.system, output_config: x.output_config, thinking: x.thinking });
  assert.equal(head(q), head(p));
  // cacheSystem larger than the block count marks the last block.
  assert.equal(apiParams({ ...req, system: ['ONLY'], cacheSystem: 5 }, true).system[0].cache_control.ttl, '1h');
});

test('cachePlan: a prefix is marked only when the same key was sent within the hour', async () => {
  const { cachePlan, CACHE_TTL_MS } = await import('../server/llm.js');
  const t = 1_000_000_000;
  assert.equal(cachePlan('k1', t), false);
  assert.equal(cachePlan('k1', t + 60_000), true);
  assert.equal(cachePlan('k1', t + 60_000 + CACHE_TTL_MS + 1), false);
  assert.equal(cachePlan('k2', t + 61_000), false);
});

test('askModel on the API: first call unmarked, repeats cached, cache tokens booked at their prices', async () => {
  const { config } = await import('../server/config.js');
  const { askModel } = await import('../server/llm.js');
  const saved = { ...config.claude }, savedLlm = { ...config.llm };
  try {
    Object.assign(config.claude, { mode: 'api', apiKey: 'sk-ant-test', fastModel: 'claude-haiku-5-5', dailyUsd: 1e9 });
    Object.assign(config.llm, { gateway: false, key: '' });
    const schema = z.object({ keep: z.array(z.number()) });
    const call = (prompt) => askModel({ stage: 'screen-test', tier: 'fast', system: 'FIXED SCREEN RULES', prompt, schema, maxTokens: 100 });

    await call('0 | first batch');
    usage = { input_tokens: 40, output_tokens: 5, cache_creation_input_tokens: 2000, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 2000 } };
    const second = await call('0 | second batch');
    usage = { input_tokens: 40, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 2000 };
    const third = await call('0 | third batch');

    assert.equal(seen.length, 3);
    assert.ok(seen.every((s) => s.url === '/v1/messages'));
    assert.equal(seen[0].body.system[0].cache_control, undefined);
    assert.deepEqual(seen[1].body.system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
    assert.deepEqual(seen[2].body.system, seen[1].body.system);
    assert.deepEqual(seen[2].body.output_config, seen[1].body.output_config);
    assert.equal(seen[2].body.messages[0].content, '0 | third batch');

    // Haiku 5.5: input $0.10, output $0.50, 1-hour write $0.20, read $0.01 per million.
    const M = 1e6;
    assert.equal(Math.round(second.cost * 1e9), Math.round(((40 * 0.1 + 5 * 0.5 + 2000 * 0.2) / M) * 1e9));
    assert.equal(Math.round(third.cost * 1e9), Math.round(((40 * 0.1 + 5 * 0.5 + 2000 * 0.01) / M) * 1e9));
  } finally { Object.assign(config.claude, saved); Object.assign(config.llm, savedLlm); }
});
