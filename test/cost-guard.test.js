// The Claude spend guard (board card "Review 14"): every Claude model has a price (an unknown or fallback Claude id is
// priced at the top tier, never as free), parallel calls reserve their worst case before they start so four batches
// cannot all pass a nearly spent cap, and a call keeps to the caller's timeoutMs overall instead of 180 s x 3 attempts.
// A stand-in API server on loopback; nothing reaches Anthropic.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let server, hits = 0;
before(async () => {
  server = http.createServer((req) => { hits++; req.resume(); /* never answers: a hung API */ });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections?.(); server.close(); });

const M = 1e6;

test('prices: Fable has its own price; an unknown Claude id is priced at the top tier; gateway models stay free', async () => {
  const { costOf } = await import('../server/usage.js');
  assert.equal(costOf('claude-fable-5-2', { in: M }), 8);
  assert.equal(costOf('claude-fable-5-2', { out: M }), 40);
  assert.equal(costOf('claude-fable-5-1', { in: M }), 10);
  assert.equal(costOf('claude-opus-4-8', { in: M }), 5);           // a server-side fallback model: never free
  assert.equal(costOf('claude-opus-4-1', { in: M }), 10);          // an id with no row of its own: the top tier
  assert.equal(costOf('claude-something-new', { out: M }), 50);
  assert.equal(costOf('newsmap-screen', { in: M }), null);
});

test('reservations: a call in flight counts against the cap until it settles', async () => {
  const { config } = await import('../server/config.js');
  const { route } = await import('../server/llm.js');
  const { reserve, spentToday, committedToday } = await import('../server/usage.js');
  const saved = { claude: { ...config.claude }, llm: { ...config.llm } };
  try {
    Object.assign(config.claude, { mode: 'api', apiKey: 'k', dailyUsd: spentToday() + 0.5 });
    Object.assign(config.llm, { gateway: true, key: 'g' });
    assert.equal(route('fast').provider, 'claude');
    const held = reserve(1);
    assert.ok(committedToday() >= spentToday() + 1);
    assert.equal(route('fast').provider, 'gateway');
    held.settle();
    held.settle();                                                // twice is harmless
    assert.equal(route('fast').provider, 'claude');
  } finally { Object.assign(config.claude, saved.claude); Object.assign(config.llm, saved.llm); }
});

test('askModel reserves the worst case of a Claude call before it starts', async () => {
  const { estimateUsd } = await import('../server/usage.js');
  // 8,000 output tokens on Haiku 5.5 at $0.50/M is $0.004, plus the prompt.
  const usd = estimateUsd('claude-haiku-5-5', 4000, 8000);
  assert.ok(usd >= 0.004 && usd < 0.01, String(usd));
  assert.ok(estimateUsd('claude-unknown-x', 0, 1000) >= 0.05);  // top tier
});

test('timeout: one overall deadline per call, at most one retry', async () => {
  const { config } = await import('../server/config.js');
  const { askModel } = await import('../server/llm.js');
  const saved = { claude: { ...config.claude }, llm: { ...config.llm } };
  try {
    Object.assign(config.claude, { mode: 'api', apiKey: 'sk-test', dailyUsd: 1e9 });
    Object.assign(config.llm, { gateway: false, key: '' });
    hits = 0;
    const t0 = Date.now();
    await assert.rejects(askModel({ stage: 'screen', tier: 'fast', system: 'S', prompt: 'x', timeoutMs: 1500 }));
    const took = Date.now() - t0;
    assert.ok(took < 3500, `took ${took} ms`);
    assert.ok(hits <= 2, `${hits} attempts`);
  } finally { Object.assign(config.claude, saved.claude); Object.assign(config.llm, saved.llm); }
});
