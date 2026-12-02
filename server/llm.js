// One place where model clients are made. By default calls go straight to Anthropic with ANTHROPIC_API_KEY. With
// OMNIROUTE_API_KEY set they go to a local OmniRoute gateway instead (its Anthropic-compatible /v1/messages), which
// routes each model name (a combo such as `newsmap-screen`, or `provider/model`) to whatever providers are configured
// there. ANTHROPIC_API_KEY can stay in .env for other apps; NewsMap does not use it while the gateway is on.
//
// OmniRoute forwards `output_config.format` to Anthropic but drops it when it translates for OpenAI-style providers,
// so through the gateway the JSON Schema is also written into the system prompt, and `messages.parse` reads the
// answer leniently (code fences, prose around the object) instead of failing the whole call.
import Anthropic from '@anthropic-ai/sdk';
import { config } from './config.js';

export const llmGateway = () => config.llm.gateway;
export const llmName = () => (config.llm.gateway ? 'OmniRoute' : 'Anthropic');

// The JSON text in a model answer: as is, without ``` fences, or the outermost {...}.
export function jsonText(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { JSON.parse(t); return t; } catch { /* look inside */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  return a >= 0 && b > a ? t.slice(a, b + 1) : t;
}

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
// A client for the current settings; cached per key/endpoint/options, so a changed key gets a fresh one.
export function llmClient({ maxRetries = 2, timeout = 60_000 } = {}) {
  const { key, baseURL, gateway } = config.llm;
  if (!key) return null;
  const id = `${gateway}|${baseURL}|${key}|${maxRetries}|${timeout}`;
  let c = clients.get(id);
  if (!c) {
    const raw = new Anthropic({ apiKey: key, maxRetries, timeout, ...(gateway ? { baseURL } : {}) });
    c = gateway ? wrap(raw) : raw;
    clients.set(id, c);
  }
  return c;
}
