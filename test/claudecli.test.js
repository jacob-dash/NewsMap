// Claude through the CLI (server/claudecli.js): the plan login, never an API key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import { cliEnv, cliArgs, parseResult, askClaude, ClaudeCliError } from '../server/claudecli.js';

test('the CLI never sees an API key or a parent Claude Code session', () => {
  const env = cliEnv({ ANTHROPIC_API_KEY: 'sk-ant-x', ANTHROPIC_BASE_URL: 'http://gw', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CONFIG_DIR: 'C:/c', PATH: 'C:/bin', OMNIROUTE_API_KEY: 'k' });
  assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'DISABLE_PROMPT_CACHING', 'OMNIROUTE_API_KEY', 'PATH']);
});

test('the call has no tools, settings or session, and the schema loses its $schema tag', () => {
  const args = cliArgs({ model: 'claude-opus-5-5', system: 'sys', schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' } });
  for (const flag of ['-p', '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.deepEqual(JSON.parse(args[args.indexOf('--json-schema') + 1]), { type: 'object' });
});

test('structured output is returned and CLI errors are raised', () => {
  assert.deepEqual(parseResult('{"type":"result","subtype":"success","is_error":false,"result":"","structured_output":{"fixes":[]}}').data, { fixes: [] });
  assert.throws(() => parseResult('{"type":"result","subtype":"success","is_error":true,"result":"Not logged in"}'), /Not logged in/);
  assert.throws(() => parseResult('garbage'), ClaudeCliError);
});

function fakeSpawn(stdout, code = 0, seen = {}) {
  return (exe, args, opts) => {
    Object.assign(seen, { exe, args, opts, stdin: '' });
    const c = new EventEmitter();
    c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.stdin = new PassThrough(); c.kill = () => {};
    c.stdin.on('data', (b) => { seen.stdin += b; });
    c.stdin.on('finish', () => { c.stdout.end(stdout); setImmediate(() => c.emit('close', code)); });
    return c;
  };
}

test('askClaude sends the prompt on stdin with a clean environment', async () => {
  const seen = {};
  const saved = process.env.ANTHROPIC_API_KEY; process.env.ANTHROPIC_API_KEY = 'sk-ant-x';
  try {
    const r = await askClaude({ prompt: '[1]', model: 'm', exe: 'claude.exe', run: fakeSpawn('{"subtype":"success","structured_output":{"ok":1}}', 0, seen) });
    assert.deepEqual(r.data, { ok: 1 });
    assert.equal(seen.stdin, '[1]');
    assert.equal(seen.opts.env.ANTHROPIC_API_KEY, undefined);
  } finally { if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved; }
  await assert.rejects(askClaude({ prompt: 'x', model: 'm', exe: null }), /not installed/);
  await assert.rejects(askClaude({ prompt: 'x', model: 'm', exe: 'c', run: fakeSpawn('', 1) }), /exited 1/);
});

test('geocheck calls models only through the budgeted router', () => {
  const src = fs.readFileSync(new URL('../server/geocheck.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /ANTHROPIC_API_KEY|@anthropic-ai\/sdk|new Anthropic|askClaude/);
  assert.match(src, /askModel\(\{[^}]*tier: 'smart'/);
});

test('CLI caching stays off unless asked for, and per-model usage is read', () => {
  assert.equal(cliEnv({ PATH: 'p', CLAUDE_CLI_CACHE: 'true' }, new Set()).DISABLE_PROMPT_CACHING, undefined);
  const r = parseResult(JSON.stringify({ subtype: 'success', result: 'x', stop_reason: 'end_turn', modelUsage: { 'claude-haiku-5-5': { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 5, cacheCreationInputTokens: 30, cacheCreationEphemeral1hInputTokens: 30 } } }));
  assert.deepEqual(r.models, [{ model: 'claude-haiku-5-5', usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 30, cache_creation: { ephemeral_1h_input_tokens: 30 } } }]);
  assert.equal(r.stopReason, 'end_turn');
});
