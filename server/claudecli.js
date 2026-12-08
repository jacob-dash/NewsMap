// Claude through the Claude Code CLI (`claude -p`): it runs on the Claude plan, the login Claude Code keeps, and
// never on an API key. The child gets no ANTHROPIC_* or CLAUDE* variables: with ANTHROPIC_API_KEY in its environment
// (NewsMap's .env has one for other apps) the CLI would bill that key instead of the plan.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';

export class ClaudeCliError extends Error {}

// The names NewsMap's own .env sets: its session secret and API keys are no business of a child process.
function ownEnvKeys() {
  try { return new Set(Object.keys(dotenv.parse(fs.readFileSync(path.join(process.cwd(), '.env')))).map((k) => k.toUpperCase())); } catch { return new Set(); }
}
export function cliEnv(env = process.env, own = env === process.env ? ownEnvKeys() : new Set()) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    const K = k.toUpperCase();
    if (own.has(K) && K !== 'CLAUDE_CONFIG_DIR' && K !== 'CLAUDE_CLI') continue;
    if (K === 'CLAUDE_CONFIG_DIR' || !(K.startsWith('ANTHROPIC_') || K.startsWith('CLAUDE'))) out[k] = v;
  }
  out.DISABLE_AUTOUPDATER = '1';
  return out;
}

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
  return { data: r.structured_output ?? null, text: r.result ?? '', usage: r.usage || null };
}

export function askClaude({ prompt, timeoutMs = 300_000, run = spawn, exe = findClaude(), ...opts }) {
  if (!exe) return Promise.reject(new ClaudeCliError('the Claude CLI is not installed'));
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
    child.stdin.end(prompt);
  });
}
