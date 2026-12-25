// One slot on the remote GPU. A failed worker never falls through to a different model.
//
// Every model call waits for that one slot. Two rules keep a waiting call from hanging the app:
//  - a call's timeoutMs counts from the moment it is queued, not from when it reaches the slot: a call still waiting
//    when its time is up fails with SphereError (busy) instead of waiting behind the whole triage backlog;
//  - calls someone is waiting on (the brief, the stream wall) go ahead of the background pipeline (screen, desk, merge,
//    locate, geocheck, translate), which would otherwise keep the slot busy all day.
import fs from 'node:fs';
import net from 'node:net';
import { z } from 'zod';
import { config } from './config.js';

// Node's happy eyeballs gives each resolved address only 250 ms to connect. Through Cloudflare a TCP connect can take
// over a second (and IPv6 has no route here), so every attempt timed out and calls failed as "unreachable (ETIMEDOUT)".
if (net.getDefaultAutoSelectFamilyAttemptTimeout() < 2500) net.setDefaultAutoSelectFamilyAttemptTimeout(2500);

const INTERACTIVE = new Set(['digest', 'streamwall', 'huge']);
const MAX_REQUEST_MS = 85_000;

// status: HTTP status (0 when there was no answer); transient: a worker, link or network failure that may clear by itself.
export class SphereError extends Error {
  constructor(message, { status = 0, transient = false, busy = false } = {}) {
    super(message);
    this.name = 'SphereError';
    this.status = status; this.transient = transient; this.busy = busy;
  }
}

const queues = { now: [], later: [] };
let active = false;

export function sphereRequest(req) {
  return new Promise((resolve, reject) => {
    const wait = Math.max(1, req.timeoutMs ?? 240_000);
    const lane = INTERACTIVE.has(req.stage) ? queues.now : queues.later;
    const job = { req, resolve, reject, deadline: Date.now() + wait };
    job.timer = setTimeout(() => {
      const at = lane.indexOf(job);
      if (at < 0) return; // already running; the request's own timeout covers it
      lane.splice(at, 1);
      reject(new SphereError(`Sphere is busy: no free slot within ${Math.round(wait / 1000)} s`, { transient: true, busy: true }));
    }, wait);
    job.timer.unref?.();
    lane.push(job);
    pump();
  });
}

export const sphereQueue = () => ({ active, interactive: queues.now.length, background: queues.later.length });

function pump() {
  if (active) return;
  const job = queues.now.shift() || queues.later.shift();
  if (!job) return;
  clearTimeout(job.timer);
  active = true;
  send({ ...job.req, timeoutMs: job.deadline - Date.now() })
    .then(job.resolve, job.reject)
    .finally(() => { active = false; pump(); });
}

async function send({ system, prompt, schema, maxTokens, timeoutMs }) {
  const s = config.sphere;
  const key = fs.readFileSync(s.keyFile, 'utf8').trim();
  if (!key) throw new Error('Sphere credential file is empty');
  // This worker is deployed without a vision projector; stream-wall decisions use titles/descriptions.
  const requestContent = Array.isArray(prompt) ? prompt.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : prompt;
  const messages = [{ role: 'system', content: system.join('\n\n') }, { role: 'user', content: requestContent }];
  // Approximate budgeting only; the server's tokenizer is authoritative and rejects overflows.
  // Never truncate an incoming batch to make it fit.
  const estimatedInput = Math.ceil(Buffer.byteLength(JSON.stringify(messages)) / 3) + 512;
  const available = s.context - estimatedInput;
  if (available < 512) throw new Error('Sphere prompt exceeds the configured context budget; reduce the batch');
  const body = {
    model: s.model, messages, stream: false, temperature: 0,
    max_tokens: Math.min(maxTokens, 2000, available),
    chat_template_kwargs: { enable_thinking: false },
    ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'newsmap', schema: z.toJSONSchema(schema) } } } : {}),
  };
  const limit = Math.max(1000, Math.min(timeoutMs, MAX_REQUEST_MS));
  let result, response;
  try {
    response = await fetch(`${s.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'NewsMap/1.0', Authorization: /^Bearer /i.test(key) ? key : `Bearer ${key}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(limit),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      // Do not echo upstream bodies: they can contain a prompt or credentials.
      // 5xx (and Cloudflare's 52x/530) means the worker or its link is down or failing: transient.
      throw new SphereError(`Sphere request failed (HTTP ${response.status})`, { status: response.status, transient: response.status >= 500 || response.status === 429 });
    }
    result = await response.json();
  } catch (e) {
    if (e instanceof SphereError) throw e;
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new SphereError(`Sphere request timed out after ${Math.round(limit / 1000)} s`, { transient: true });
    if (response) throw new SphereError('Sphere returned an unreadable answer', { status: response.status, transient: true });
    throw new SphereError(`Sphere unreachable (${e?.cause?.code || e?.message || 'network error'})`, { transient: true });
  }
  const choice = result.choices?.[0];
  if (!choice) throw new Error('Sphere returned no completion');
  const content = choice.message?.content;
  if (content != null && typeof content !== 'string') throw new Error('Sphere returned invalid text content');
  const usage = result.usage || {};
  return {
    model: s.model, text: content || '',
    usages: [{ model: s.model, usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 } }],
    truncated: choice.finish_reason === 'length',
    refusal: choice.finish_reason === 'content_filter' || Boolean(choice.message?.refusal),
  };
}
