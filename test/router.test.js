// The model router (server/llm.js) and the priced ledger it reads (server/usage.js). Nothing here makes a call or
// books a row, so the live data/usage.json is only read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../server/config.js';
import { route, llmAvailable, llmStatus, onClaude } from '../server/llm.js';
import { costOf, tokensOf } from '../server/usage.js';

test('prices: 1-hour cache writes cost twice the input price, gateway models nothing', () => {
  const M = 1e6;
  assert.equal(Math.round(costOf('claude-haiku-5-5', { in: M, out: M, read: M, write: M, write1h: M }) * 1000) / 1000, 0.935);
  assert.equal(costOf('claude-sonnet-5-5', { read: M }), 0.1);
  assert.equal(costOf('claude-opus-5-5', { write1h: M }), 8);
  assert.equal(costOf('newsmap-screen', { in: M }), null);
  assert.deepEqual(tokensOf({ input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 30 } }), { in: 10, out: 2, read: 3, write: 20, write1h: 30 });
  assert.deepEqual(tokensOf({ cache_creation_input_tokens: 7 }), { in: 0, out: 0, read: 0, write: 7, write1h: 0 });
});

test('routing: Claude within each tier\'s budget, then the gateway, and the review has no fallback', () => {
  const saved = { claude: { ...config.claude }, llm: { ...config.llm } };
  try {
    Object.assign(config.claude, { mode: 'api', apiKey: 'k', dailyUsd: 1e9, briefUsd: 1e9, smartUsd: 1e9, extraUsd: 1e9 });
    Object.assign(config.llm, { gateway: true, key: 'g' });
    assert.deepEqual(route('fast'), { provider: 'claude', model: config.claude.fastModel });
    assert.deepEqual(route('desk', 'wide'), { provider: 'claude', model: config.claude.deskModel });
    assert.deepEqual(route('smart'), { provider: 'claude', model: config.claude.smartModel });
    assert.deepEqual(route('brief'), { provider: 'claude', model: config.claude.briefModel });

    // Side jobs leave first: past their own cap they go to the gateway while the screen stays on Claude.
    Object.assign(config.claude, { extraUsd: -1 });
    assert.deepEqual(route('extra'), { provider: 'gateway', model: config.stage1Model });
    assert.deepEqual(route('fast'), { provider: 'claude', model: config.claude.fastModel });

    // Pipeline budget spent (a cap below any spend): the gateway takes over, lane by lane; the brief keeps its own cap.
    Object.assign(config.claude, { dailyUsd: -1, smartUsd: -1 });
    assert.deepEqual(route('fast'), { provider: 'gateway', model: config.stage1Model });
    assert.deepEqual(route('desk'), { provider: 'gateway', model: config.model });
    assert.deepEqual(route('desk', 'wide'), { provider: 'gateway', model: config.deskModelWide });
    assert.equal(route('smart'), null);
    assert.deepEqual(route('brief'), { provider: 'claude', model: config.claude.briefModel });
    Object.assign(config.claude, { briefUsd: -1 });
    assert.deepEqual(route('brief'), { provider: 'gateway', model: config.digest.model });

    const s = llmStatus();
    assert.equal(s.routes.review, null);
    assert.equal(s.caps.pipeline, -1);

    Object.assign(config.claude, { mode: 'off' });
    Object.assign(config.llm, { gateway: false, key: '' });
    assert.equal(route('fast'), null);
    assert.equal(llmAvailable(), false);
  } finally { Object.assign(config.claude, saved.claude); Object.assign(config.llm, saved.llm); }
});

test('onClaude tells Claude models from gateway combos', () => {
  assert.equal(onClaude('claude-haiku-5-5'), true);
  assert.equal(onClaude('newsmap-desk'), false);
  assert.equal(onClaude(undefined), false);
});
