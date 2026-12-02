// The OmniRoute path of llm.js against a stand-in gateway: the schema goes into the system prompt, the request uses
// the OmniRoute key, and a fenced answer still parses.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';

let server, seen = null, reply = '';
before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen = { url: req.url, key: req.headers['x-api-key'], auth: req.headers.authorization, body: JSON.parse(body) };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: seen.body.model, content: [{ type: 'text', text: reply }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.OMNIROUTE_API_KEY = 'sk-omni-test';
  process.env.OMNIROUTE_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-unused';
});
after(() => server.close());

test('gateway: schema in system prompt, OmniRoute key, lenient parse', async () => {
  const { llmClient, llmGateway } = await import('../server/llm.js');
  assert.equal(llmGateway(), true);
  const c = llmClient({ maxRetries: 0, timeout: 5000 });
  reply = 'Here you go:\n```json\n{"items":[{"id":"a","keep":true}]}\n```';
  const res = await c.messages.parse({
    model: 'newsmap-screen', max_tokens: 100,
    system: [{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'x' }],
    output_config: { effort: 'low', format: zodOutputFormat(z.object({ items: z.array(z.object({ id: z.string(), keep: z.boolean() })) })) },
  });
  assert.equal(seen.url, '/v1/messages');
  assert.ok(seen.key === 'sk-omni-test' || seen.auth === 'Bearer sk-omni-test', JSON.stringify(seen.auth || seen.key));
  assert.equal(seen.body.system.length, 2);
  assert.match(seen.body.system[1].text, /JSON Schema/);
  assert.match(seen.body.system[1].text, /"keep"/);
  assert.deepEqual(res.parsed_output, { items: [{ id: 'a', keep: true }] });

  reply = 'not json at all';
  const bad = await c.messages.parse({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'x' }], output_config: { format: zodOutputFormat(z.object({ a: z.string() })) } });
  assert.equal(bad.parsed_output, null);
});
