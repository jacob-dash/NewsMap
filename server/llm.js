// Every model call goes through askModel(). LLM_PROVIDER=sphere pins every tier to SPHERE_MODEL with no fallback.
// Otherwise: Claude first, the OmniRoute gateway (free NVIDIA models) as the fallback.
//
// Routing, per call:
//  1. Claude while today's priced Claude spend (usage.js, UTC day) is under the cap for the call's tier:
//     CLAUDE_DAILY_USD (default 2.50) for the pipeline, CLAUDE_BRIEF_DAILY_USD (3.00) for the morning brief, and
//     CLAUDE_SMART_DAILY_USD (2.00) for the optional Sonnet review (geocheck.js), so the review stops first and leaves
//     the rest of the budget to the desk. Claude runs through the Claude Code CLI (CLAUDE_MODE=cli, the default: the
//     Claude plan) or straight on the API (CLAUDE_MODE=api with ANTHROPIC_API_KEY). CLI calls are booked at API list
//     prices, so the cap means the same thing on both.
//  2. Otherwise, or when a Claude call fails, the gateway model for that tier (TRIAGE_MODEL, STAGE1_MODEL, ...). A tier
//     with no gateway model (the review) is skipped.
//
// Tiers: fast (screen, merge, locate, translate, stream wall; Haiku), desk (the full verdict; Haiku), smart (the pin
// and headline review; Sonnet), brief (the morning brief; Opus).
//
// OmniRoute forwards `output_config.format` to Anthropic but drops it when it translates for OpenAI-style providers,
// so through the gateway the JSON Schema is also written into the system prompt, and the answer is read leniently
// (code fences, prose around the object) instead of failing the whole call.
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { config } from './config.js';
import { askClaude, findClaude, cliQueue } from './claudecli.js';
import { record, spentToday, committedToday, reserve, estimateUsd } from './usage.js';
import { warmGateway, withGateway, gatewayProcessStatus } from './omniroute.js';
import { sphereRequest, sphereQueue } from './sphere.js';

export class NoModelError extends Error {}

export const llmGateway = () => config.llm.gateway;
export const llmName = () => (config.sphere.enabled ? 'Sphere' : claudeReady() ? 'Claude' : config.llm.gateway ? 'OmniRoute' : 'model');

// The JSON text in a model answer: as is, without ``` fences, or the outermost {...}.
export function jsonText(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { JSON.parse(t); return t; } catch { /* look inside */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  return a >= 0 && b > a ? t.slice(a, b + 1) : t;
}
const parseJson = (text) => { try { return JSON.parse(jsonText(text)); } catch { return null; } };

function withSchema(params) {
  const f = params.output_config?.format;
  if (f?.type !== 'json_schema' || !f.schema) return params;
  const note = { type: 'text', text: `\n## Response format\nReply with one JSON object only (no prose, no code fences) that matches this JSON Schema exactly:\n${JSON.stringify(f.schema)}` };
  const system = Array.isArray(params.system) ? [...params.system, note] : params.system ? [{ type: 'text', text: String(params.system) }, note] : [note];
  return { ...params, system };
}

function wrap(raw) {
  // Gateway models (e.g. NVIDIA Nemotron) reason in their output, so the caps sized for Claude cut them off mid-answer
  // (a 2,000-token merge came back truncated). Free tokens: give them three times the room, up to 32k.
  // Reasoning is also slow: a 40-item merge took thousands of tokens of it. Only the main desk (TRIAGE_MODEL, a few
  // hundred calls a day) keeps it; everything else runs with thinking off unless the caller set it.
  // OmniRoute ranks output_config.effort above thinking:disabled, so effort is dropped when thinking is turned off.
  const create = (params, opts) => {
    const p = withSchema({ ...params, max_tokens: Math.min(32_000, Math.max(params.max_tokens || 0, (params.max_tokens || 0) * 3)) });
    if (!p.thinking && p.model !== config.model) {
      p.thinking = { type: 'disabled' };
      if (p.output_config?.effort) { const { effort: _effort, ...rest } = p.output_config; p.output_config = rest; }
    }
    return raw.messages.create(p, opts);
  };
  const parse = async (params, opts) => {
    const res = await create(params, opts);
    const f = params.output_config?.format;
    const text = (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    let parsed_output = null;
    if (f?.parse && res.stop_reason !== 'refusal') { try { parsed_output = f.parse(jsonText(text)); } catch (e) { console.warn(`[llm] ${params.model} answer did not match the schema: ${String(e.message).split('\n')[0].slice(0, 200)}`); } }
    return { ...res, parsed_output };
  };
  return { messages: { create, parse }, raw };
}

const clients = new Map();
// A gateway client for the current settings; cached per key/endpoint/options, so a changed key gets a fresh one.
export function llmClient({ maxRetries = 2, timeout = 60_000 } = {}) {
  const { key, baseURL, gateway } = config.llm;
  if (!key || !gateway) return null;
  const id = `${baseURL}|${key}|${maxRetries}|${timeout}`;
  let c = clients.get(id);
  if (!c) { c = wrap(new Anthropic({ apiKey: key, maxRetries, timeout, baseURL })); clients.set(id, c); }
  return c;
}

// ---------- Routing ----------
let cliFound = null, cliCheckedAt = 0;
function claudeReady() {
  const c = config.claude;
  if (c.mode === 'api') return Boolean(c.apiKey);
  if (c.mode !== 'cli') return false;
  if (Date.now() - cliCheckedAt > 10 * 60_000) { cliFound = findClaude(); cliCheckedAt = Date.now(); }
  return Boolean(cliFound);
}
const gatewayReady = () => Boolean(config.llm.gateway && config.llm.key);

// extra: the same model as fast for the jobs that can do without Claude first (translation, merge check, locate, stream
// wall picks). They leave Claude at a lower spend (CLAUDE_EXTRA_DAILY_USD) so the screen and desk keep it to the cap.
const claudeModelFor = (tier) => ({ fast: config.claude.fastModel, extra: config.claude.fastModel, desk: config.claude.deskModel, smart: config.claude.smartModel, brief: config.claude.briefModel })[tier];
const gatewayModelFor = (tier, lane) => ({ fast: config.stage1Model, extra: config.stage1Model, desk: lane === 'wide' ? config.deskModelWide : config.model, smart: null, brief: config.digest.model })[tier];
const capFor = (tier) => ({ brief: config.claude.briefUsd, smart: config.claude.smartUsd, extra: config.claude.extraUsd })[tier] ?? config.claude.dailyUsd;

// A failing Claude (the CLI logged out, the plan's limit hit, an outage) is set aside for a while and the gateway takes
// the calls: 2, 5, 15, then 30 minutes.
const PAUSES = [2, 5, 15, 30].map((m) => m * 60_000);
let fails = 0, pausedUntil = 0, lastClaudeError = null;
function claudeFailed(e) {
  lastClaudeError = String(e?.message || e).slice(0, 200);
  pausedUntil = Date.now() + PAUSES[Math.min(fails, PAUSES.length - 1)];
  fails++;
  console.warn(`[llm] Claude call failed (${lastClaudeError}); using the gateway until ${new Date(pausedUntil).toISOString().slice(11, 16)}Z`);
}

// Where a call of this tier would go right now: { provider: 'claude' | 'gateway', model } or null (nothing to call).
export function route(tier, lane) {
  if (config.sphere.enabled) return { provider: 'sphere', model: config.sphere.model };
  if (claudeReady() && Date.now() >= pausedUntil && committedToday() < capFor(tier)) return { provider: 'claude', model: claudeModelFor(tier) };
  const g = gatewayReady() ? gatewayModelFor(tier, lane) : null;
  return g ? { provider: 'gateway', model: g } : null;
}
export const llmAvailable = () => config.sphere.enabled || claudeReady() || gatewayReady();
export const onClaude = (model) => /^claude-/.test(String(model || ''));

export function llmStatus() {
  const spent = spentToday();
  const r = (tier, lane) => route(tier, lane)?.model || null;
  return {
    sphere: { enabled: config.sphere.enabled, model: config.sphere.model, context: config.sphere.context, queue: sphereQueue() },
    claude: { mode: config.claude.mode, ready: claudeReady(), pausedUntil: pausedUntil > Date.now() ? new Date(pausedUntil).toISOString() : null, lastError: lastClaudeError, cli: config.claude.mode === 'cli' ? cliQueue() : null },
    gateway: gatewayReady(),
    gatewayProcess: gatewayReady() ? gatewayProcessStatus() : null,
    spentToday: Math.round(spent * 10000) / 10000,
    caps: { pipeline: config.claude.dailyUsd, extras: config.claude.extraUsd, brief: config.claude.briefUsd, review: config.claude.smartUsd },
    routes: { fast: r('fast'), extra: r('extra'), desk: r('desk'), deskWide: r('desk', 'wide'), review: r('smart'), brief: r('brief') },
  };
}

// ---------- Calls ----------
// Thinking per model. `off`: none where the model allows it (Haiku: disabled; Sonnet 5.5: between_tools, which is no
// thinking for a call without tools). Opus always thinks; effort is its only lever.
function thinkingParam(model, thinking) {
  if (thinking !== 'off') return {};
  if (/claude-haiku/.test(model)) return { thinking: { type: 'disabled' } };
  if (/claude-sonnet-5-5/.test(model)) return { thinking: { type: 'between_tools' } };
  return {};
}

const textLength = (req) => req.system.join('').length + (Array.isArray(req.prompt) ? req.prompt.filter((b) => b.type === 'text').map((b) => b.text).join('') : req.prompt).length;
const textOf = (res) => (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');

let apiClient = null, apiKeyUsed = '';
function anthropicApi() {
  if (!apiClient || apiKeyUsed !== config.claude.apiKey) { apiClient = new Anthropic({ apiKey: config.claude.apiKey, maxRetries: 1, timeout: 180_000 }); apiKeyUsed = config.claude.apiKey; }
  return apiClient;
}

// One overall deadline per askModel call (the caller's timeoutMs), shared by every attempt and provider: at most one
// retry (the SDK backs off with jitter), each attempt given only what is left, and the signal ends a retry still
// running at the deadline. Before, the API client allowed 180 s x 3 attempts whatever the caller asked for.
export class DeadlineError extends Error {}
function deadlineOf(timeoutMs) {
  const at = Date.now() + Math.max(1, timeoutMs);
  const signal = AbortSignal.timeout(Math.max(1, timeoutMs));
  const left = () => {
    const ms = at - Date.now();
    if (ms <= 0) throw new DeadlineError(`model call ran past its ${Math.round(timeoutMs / 1000)} s deadline`);
    return ms;
  };
  return { left, expired: () => Date.now() >= at, opts: () => ({ timeout: left(), maxRetries: 1, signal }) };
}

// Prompt caching on the API. A request is laid out fixed part first: the output schema and the leading `cacheSystem`
// system blocks (the stage's rules, module constants with no time or counter in them), then the user turn with this
// call's items (and any timestamp, as the brief puts its "Current time" there). One breakpoint, on the last fixed block.
// Haiku 5.5, Sonnet 5.5 and Opus 5.5 cache from 512 tokens; the screen's fixed part is about 1.9k, the desk's about
// 3.5k (rules plus schema). A shorter prefix is silently not cached and costs nothing extra.
// TTL: 1 hour. The desk runs every 4-6 minutes and the screen every 1-4, so a 5-minute entry would often lapse
// between calls; a 1-hour write costs 2x input once, each read 0.1x. A prefix is only marked when the same stage sent
// it within the last hour: the brief (daily), the review and other rare calls would pay the write and never read it.
export const CACHE_TTL_MS = 3600_000;
const lastSent = new Map(); // stage|model|fixed text -> start time of the last call
export function cachePlan(key, now = Date.now()) {
  const prev = lastSent.get(key);
  lastSent.set(key, now);
  if (lastSent.size > 200) lastSent.delete(lastSent.keys().next().value);
  return prev != null && now - prev < CACHE_TTL_MS;
}

export function apiParams({ model, system, cacheSystem = 1, prompt, schema, maxTokens, effort, thinking }, cache = false) {
  const mark = cache ? Math.min(cacheSystem, system.length) - 1 : -1;
  return {
    model, max_tokens: maxTokens,
    system: system.map((text, i) => ({ type: 'text', text, ...(i === mark ? { cache_control: { type: 'ephemeral', ttl: '1h' } } : {}) })),
    messages: [{ role: 'user', content: prompt }],
    output_config: { effort, ...(schema ? { format: zodOutputFormat(schema) } : {}) },
    ...thinkingParam(model, thinking),
  };
}

async function viaApi({ stage, deadline, ...req }) {
  const { model, system, cacheSystem, schema } = req;
  const fixed = system.slice(0, cacheSystem).join('\n\n');
  const params = apiParams(req, fixed ? cachePlan(`${stage}|${model}|${fixed}`) : false);
  // Sonnet 5.5 and Opus 5.5 can decline (stop_reason "refusal") on war and terror headlines; the server-side fallback
  // re-runs such a request on another Claude model inside the same call.
  const res = /claude-(sonnet|opus)-5-5|claude-fable/.test(model)
    ? await anthropicApi().beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, deadline.opts())
    : await anthropicApi().messages.create(params, deadline.opts());
  const text = textOf(res);
  return { model: res.model || model, text, data: schema ? parseJson(text) : null, usages: [{ model: res.model || model, usage: res.usage }], truncated: res.stop_reason === 'max_tokens', refusal: res.stop_reason === 'refusal' };
}

// The CLI has no switch for thinking, and Haiku thinks adaptively even at low effort: about 3,000 thinking tokens on a
// 100-headline screen. Told the job is quick triage it thinks none (measured 2026-12-08: 3,140 -> 0 thinking tokens,
// 19 s -> 7 s, the same items kept), so calls that want thinking off get this line.
const NO_THINKING = 'This is quick triage: judge each item at a glance and answer directly, without deliberating item by item.';

// CLI calls stay uncached (claudecli.js sets DISABLE_PROMPT_CACHING unless CLAUDE_CLI_CACHE=true). Measured 2026-12-09:
// with caching on, the CLI puts its one breakpoint after the user turn with a 1-hour TTL, so every call writes its
// one-off batch at 2x input to read the fixed ~2.6k (CLI ~640 + rules ~1.3k + schema tool ~660 on the screen) at
// 0.1x; with the batch longer than the fixed part (screen ~3.6k, desk ~10k) that costs more than no cache at all.
async function viaCli({ model, system, prompt, schema, effort, thinking, deadline }) {
  // The CLI takes text only; pictures (the stream wall's frames) are left out and the text decides.
  const text = Array.isArray(prompt) ? prompt.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : prompt;
  const sys = thinking === 'off' && !/claude-opus/.test(model) ? [...system, NO_THINKING] : system;
  const res = await askClaude({ model, system: sys.join('\n\n'), schema: schema ? z.toJSONSchema(schema) : null, effort, prompt: text, timeoutMs: deadline.left() });
  const usages = res.models?.length ? res.models : [{ model, usage: res.usage }];
  return { model, text: res.text, data: schema ? (res.data ?? parseJson(res.text)) : null, usages, truncated: res.stopReason === 'max_tokens', refusal: res.stopReason === 'refusal' };
}

async function viaGateway({ model, system, cacheSystem, prompt, schema, maxTokens, effort, deadline }) {
  const c = llmClient({ maxRetries: 1, timeout: 180_000 });
  if (!c) throw new NoModelError('no gateway configured');
  const res = await c.messages.create({
    model, max_tokens: maxTokens,
    system: system.map((text, i) => ({ type: 'text', text, ...(i < cacheSystem ? { cache_control: { type: 'ephemeral' } } : {}) })),
    messages: [{ role: 'user', content: prompt }],
    output_config: { effort, ...(schema ? { format: zodOutputFormat(schema) } : {}) },
  }, deadline.opts());
  const text = textOf(res);
  return { model, text, data: schema ? parseJson(text) : null, usages: [{ model, usage: res.usage }], truncated: res.stop_reason === 'max_tokens', refusal: res.stop_reason === 'refusal' };
}

// One model call. Returns { provider, model, data (parsed JSON when a schema was given), text, truncated, refusal,
// cost (USD, null on the gateway) }. Throws NoModelError when nothing can take it (no Claude within budget and no gateway
// model for the tier), or the provider's error when the last option failed.
//   system: string or array of strings, stable first; cacheSystem: how many leading blocks to mark cacheable (API).
//   items: how many things the call covers (for the ledger's per-item numbers).
// Half an emoji in a prompt makes the local server refuse the whole call (util.js clipText). Our own cuts never leave one,
// but a feed can deliver one and an older saved row can hold one: it goes out as U+FFFD.
const whole = (v) => (typeof v === 'string' ? v.toWellFormed() : v?.type === 'text' ? { ...v, text: String(v.text ?? '').toWellFormed() } : v);
export async function askModel({ stage, tier = 'fast', lane, system, cacheSystem = 1, prompt, schema, maxTokens = 8000, effort = 'low', thinking = 'off', items = 1, timeoutMs = 240_000 }) {
  const deadline = deadlineOf(timeoutMs);
  const req = { system: [].concat(system || []).filter(Boolean).map(whole), cacheSystem, prompt: Array.isArray(prompt) ? prompt.map(whole) : whole(String(prompt ?? '')), schema, maxTokens, effort, thinking, timeoutMs, deadline };
  const r = route(tier, lane);
  if (!r) throw new NoModelError(tier === 'smart' ? 'the Claude review budget is used up for today' : 'no model available (no Claude and no gateway)');
  let out = null, provider = r.provider;
  if (provider === 'sphere') {
    out = await sphereRequest({ ...req, timeoutMs: deadline.left(), stage });
    out.data = schema ? parseJson(out.text) : null;
    if (schema && !out.truncated && !out.refusal) {
      const checked = schema.safeParse(out.data);
      if (!checked.success) throw new Error(`Sphere returned invalid structured output for ${stage}`);
      out.data = checked.data;
    }
  }
  // The gateway is started on demand (omniroute.js): warm it once today's spend is within 10% of this tier's cap, so it
  // is up before the calls move over.
  if (r.provider === 'claude' && gatewayReady() && gatewayModelFor(tier, lane) && committedToday() >= 0.9 * capFor(tier)) warmGateway();
  // The worst case of this call is held against the cap while it runs (usage.js reserve), released once it is booked.
  const held = r.provider === 'claude' ? reserve(estimateUsd(r.model, Math.ceil(textLength(req) / 3), maxTokens)) : null;
  try {
    if (r.provider === 'claude') {
      try {
        out = await (config.claude.mode === 'api' ? viaApi : viaCli)({ ...req, stage, model: r.model });
        fails = 0;
      } catch (e) {
        if (e instanceof Anthropic.BadRequestError) throw e; // our request is wrong; another provider will not fix it
        claudeFailed(e);
        const g = gatewayReady() ? gatewayModelFor(tier, lane) : null;
        if (!g || deadline.expired()) throw e; // no time left for the gateway either
        provider = 'gateway'; r.model = g;
      }
    }
    if (!out) out = await withGateway(() => viaGateway({ ...req, model: r.model }));
  } catch (e) {
    held?.settle();
    throw e;
  }
  let cost = provider === 'claude' ? 0 : null;
  try {
    for (const u of out.usages) { const booked = record(u.model, stage, u.usage, items); if (cost != null && booked.cost != null) cost += booked.cost; }
  } finally { held?.settle(); }
  return { provider, model: out.model, data: out.data, text: out.text, truncated: out.truncated, refusal: out.refusal, cost, usage: out.usages[0]?.usage || null };
}
