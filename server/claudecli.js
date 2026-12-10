// Claude through the Claude Code CLI (`claude -p`): it runs on the Claude plan, the login Claude Code keeps, and
// never on an API key. The child gets no ANTHROPIC_* or CLAUDE* variables: with ANTHROPIC_API_KEY in its environment
// (NewsMap's .env has one for other apps) the CLI would bill that key instead of the plan.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';

export class ClaudeCliError extends Error {}

// The names NewsMap's own .env sets: its session secret and API keys are no business of a child process.
// Under systemd there is no .env (the unit's EnvironmentFile, root-only, fills the environment instead), so every
// name the documented examples know (.env.example, deploy/linux/newsmap.env.example, commented-out ones too) counts
// as NewsMap's own as well.
const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export function exampleKeys(text) {
  return [...String(text).matchAll(/^[ \t]*#?[ \t]*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
}
function ownEnvKeys() {
  const keys = new Set();
  try { for (const k of Object.keys(dotenv.parse(fs.readFileSync(path.join(process.cwd(), '.env'))))) keys.add(k.toUpperCase()); } catch { /* no .env */ }
  for (const f of [path.join(REPO, '.env.example'), path.join(REPO, 'deploy', 'linux', 'newsmap.env.example')]) {
    try { for (const k of exampleKeys(fs.readFileSync(f, 'utf8'))) keys.add(k); } catch { /* not shipped */ }
  }
  return keys;
}
// The CLI caches the whole prompt, the one-off part included, as 1-hour entries (2x the input price) and reads it back
// at a tenth. NewsMap's prompts are mostly one-off (a batch of headlines) behind a short fixed part, so a plain read of
// everything costs less: caching is off unless CLAUDE_CLI_CACHE=true.
export function cliEnv(env = process.env, own = env === process.env ? ownEnvKeys() : new Set()) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    const K = k.toUpperCase();
    if (own.has(K) && K !== 'CLAUDE_CONFIG_DIR' && K !== 'CLAUDE_CLI') continue;
    if (K === 'CLAUDE_CONFIG_DIR' || !(K.startsWith('ANTHROPIC_') || K.startsWith('CLAUDE'))) out[k] = v;
  }
  out.DISABLE_AUTOUPDATER = '1';
  if (!/^(1|true|yes|on)$/i.test(env.CLAUDE_CLI_CACHE || '')) out.DISABLE_PROMPT_CACHING = '1';
  return out;
}

// Each `claude -p` is a 200-300 MB process for a few seconds. At most this many at once (CLAUDE_CLI_CONCURRENCY,
// default 2); the rest wait their turn.
const MAX_RUNNING = Math.max(1, Number(process.env.CLAUDE_CLI_CONCURRENCY) || 2);
let running = 0;
const waiting = [];
async function slot() {
  if (running >= MAX_RUNNING) await new Promise((r) => waiting.push(r));
  running++;
  return () => { running--; waiting.shift()?.(); };
}
export const cliQueue = () => ({ running, waiting: waiting.length, max: MAX_RUNNING });

// CLAUDE_CLI names the program; otherwise PATH, then where the native installer puts it.
export function findClaude(env = process.env) {
  if (env.CLAUDE_CLI) return fs.existsSync(env.CLAUDE_CLI) ? env.CLAUDE_CLI : null;
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude'];
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(os.homedir(), '.local', 'bin'));
  for (const d of dirs) for (const n of names) { const p = path.join(d, n); if (fs.existsSync(p)) return p; }
  return null;
}

export function cliArgs({ model, system, schema, effort = 'low' }) {
  const args = ['-p', '--model', model, '--effort', effort, '--output-format', 'json', '--no-session-persistence',
    '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands'];
  if (system) args.push('--system-prompt', system);
  // The CLI's validator does not know zod's draft-2020-12 `$schema` tag; the schema itself is fine without it.
  if (schema) { const { $schema, ...rest } = schema; args.push('--json-schema', JSON.stringify(rest)); }
  return args;
}

// The CLI's `--output-format json` result: the structured output when a schema was given, else the text.
export function parseResult(stdout) {
  let r;
  try { r = JSON.parse(String(stdout).trim().split('\n').pop()); } catch { throw new ClaudeCliError(`unreadable CLI output: ${String(stdout).slice(0, 160)}`); }
  if (r.is_error || r.subtype !== 'success') throw new ClaudeCliError(`Claude CLI: ${String(r.result || r.subtype || 'error').slice(0, 200)}`);
  // modelUsage: per model, in case the CLI ever makes a side call on another model; each is priced on its own.
  const models = Object.entries(r.modelUsage || {}).map(([model, m]) => ({ model, usage: {
    input_tokens: m.inputTokens || 0, output_tokens: m.outputTokens || 0, cache_read_input_tokens: m.cacheReadInputTokens || 0,
    cache_creation_input_tokens: m.cacheCreationInputTokens || 0, cache_creation: { ephemeral_1h_input_tokens: m.cacheCreationEphemeral1hInputTokens || 0 },
  } }));
  return { data: r.structured_output ?? null, text: r.result ?? '', usage: r.usage || null, models, stopReason: r.stop_reason || null };
}

export async function askClaude({ prompt, timeoutMs = 300_000, run = spawn, exe = findClaude(), ...opts }) {
  if (!exe) throw new ClaudeCliError('the Claude CLI is not installed');
  const done = await slot();
  try { return await spawnClaude({ prompt, timeoutMs, run, exe, ...opts }); } finally { done(); }
}

function spawnClaude({ prompt, timeoutMs, run, exe, ...opts }) {
  return new Promise((resolve, reject) => {
    const child = run(exe, cliArgs(opts), { cwd: os.tmpdir(), env: cliEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new ClaudeCliError(`Claude CLI timed out after ${timeoutMs / 1000} s`)); }, timeoutMs);
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { err += b; });
    child.on('error', (e) => { clearTimeout(timer); reject(new ClaudeCliError(`Claude CLI did not start: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      try { resolve(parseResult(out)); } catch (e) {
        const unread = e.message.startsWith('unreadable');
        reject(code && unread ? new ClaudeCliError(`Claude CLI exited ${code}: ${(err || out).trim().slice(0, 200)}`) : e);
      }
    });
    // A CLI that exits before it has read the prompt breaks the pipe: without a listener that EPIPE is an uncaught
    // 'error' and ends the server. 'close' above reports what happened.
    for (const s of [child.stdin, child.stdout, child.stderr]) s?.on('error', () => {});
    child.stdin.end(prompt);
  });
}
