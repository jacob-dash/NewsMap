// "Ask the desk": answers questions about what is on the map right now, grounded in the event store.
import Anthropic from '@anthropic-ai/sdk';
import { config } from './config.js';
import { store } from './store.js';
import { countryName } from './gazetteer.js';
import { record as recordLedger } from './usage.js';

const SYSTEM = `You are the analyst desk for NewsMap, a live world-news map. The user watches the map to stay on top of world events. You answer questions about what is happening using ONLY the EVENT DATA provided in the system context; it is the complete set of events the system has seen in the requested window. You have no other knowledge of today's news.

Rules:
- Ground every statement in the event data. Reference events by their headline (not their ids). If the data does not cover something, say so plainly instead of guessing.
- Be concise and concrete: what happened, where, when (relative to the current time given with the question, e.g. "2h ago"), how big. Prefer short bullet lists for briefings; prose for a single answer.
- Lead with the most serious and most recent items. Note when an item is single-source or unconfirmed.
- Severity is 1-5 (5 = mass casualty / war escalation). Status: new (1 source), developing (2), confirmed (3+ or a wire service).
- Sources tagged [government], [military] or [state-media] with a country code are official channels of that state (ministries, armed forces, state agencies such as Xinhua, TASS, IRNA). Attribute their claims explicitly ("Russia's MoD claims…", "per KCNA…") and never present them as independently confirmed. When asked what a government is saying, use these.
- Markdown allowed: bold, bullets, short headers. No tables. No preamble, no sign-off.`;

let client = null;
function getClient() {
  if (!config.apiKey) return null;
  if (!client) client = new Anthropic({ apiKey: config.apiKey, maxRetries: 1, timeout: 180_000 });
  return client;
}

// Absolute times only: the event block is sent as a cached system block, so its text must not change from one
// question to the next just because the clock moved. The current time travels with the question instead.
const fmtTime = (iso) => `${iso.slice(5, 16).replace('T', ' ')}Z`; // MM-DD HH:MM

// One compact line per event. Detail is spent where it matters: summaries only from severity 3 up (full at 4+),
// the latest update headline only at 4+, at most three source names with official channels always tagged.
// Together with the 11-04-style times this is about 40% fewer tokens than the earlier verbose block.
function eventLine(e) {
  const place = [e.place, e.countryCode ? countryName(e.countryCode) : e.country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ') || (e.precision === 'global' ? 'global' : 'place unknown');
  // Sources: one independent outlet by name, plus up to two official channels (name and tag), newest first.
  const seen = new Set(); const names = []; let plain = null, official = 0;
  for (const s of e.sources.slice().reverse()) {
    const name = String(s.name).replace(/\s*\(via Google News\)/, '');
    if (seen.has(name)) continue; seen.add(name);
    if (s.kind) { if (official++ < 2) names.push(`${name} [${s.kind}${s.country ? ' ' + s.country : ''}]`); }
    else if (!plain || (plain.startsWith('Google News') && !name.startsWith('Google News'))) plain = name; // a named outlet beats a Google News edition
  }
  if (plain) names.unshift(plain);
  const srcs = `${e.sourceCount} src${names.length ? ` (${names.join('; ')})` : ''}`;
  const cut = (t, n) => (t.length > n ? `${t.slice(0, n).replace(/\s+\S*$/, '')}…` : t);
  const sum = e.severity >= 4 ? e.summary || '' : e.severity === 3 ? cut(e.summary || '', 110) : '';
  const latest = e.severity >= 4 && e.updates.length ? ` | +${e.updates.length} upd, latest: ${e.updates[e.updates.length - 1].headline}` : e.updates.length ? ` | +${e.updates.length} upd` : '';
  return `- ${fmtTime(e.lastUpdate)} ${e.category} sev${e.severity} ${e.status} · ${place} · ${srcs}\n  ${e.headline}${sum ? ` — ${sum}` : ''}${latest}`;
}

export function buildContext(hours = 24, limit = config.askMaxEvents) {
  const events = store.listEvents(hours)
    .sort((a, b) => (b.severity - a.severity) || (Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate)))
    .slice(0, limit)
    .sort((a, b) => Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate));
  return { count: events.length, text: `WINDOW: last ${hours} hours · ${events.length} events (most recent first; severity 1-5; times are UTC month-day hour:minute; "N src" = source count; [tags] mark official channels)\n\nEVENT DATA:\n${events.map(eventLine).join('\n') || '(no events in this window)'}` };
}

// Streams plain text chunks to `res`, then a trailer (record separator + JSON) with what the answer cost.
// `history` is [{role:'user'|'assistant', content:string}, ...] ending with the user's question.
export async function streamAnswer({ history, hours }, res) {
  const c = getClient();
  if (!c) { res.write('No Anthropic API key is configured (set ANTHROPIC_API_KEY in .env), so the desk cannot answer.'); return; }
  const ctx = buildContext(hours);
  // The event data is a cached system block: follow-up questions in the same few minutes reuse it at a tenth of the
  // price instead of paying for the whole window again. Only the question and the clock go in the user turn.
  const msgs = history.slice(-10).map((m, i, arr) => ({ role: m.role, content: i === arr.length - 1 && m.role === 'user' ? `Current time: ${new Date().toISOString()}\n\nQUESTION: ${m.content}` : m.content }));
  const t0 = Date.now();
  try {
    const stream = c.messages.stream({
      model: config.askModel,
      max_tokens: 4000,
      system: [
        { type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: ctx.text, cache_control: { type: 'ephemeral' } },
      ],
      messages: msgs,
      output_config: { effort: 'medium' },
    });
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') res.write(event.delta.text);
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') res.write(`\n\n[The model declined to answer${final.stop_details?.category ? ` (${final.stop_details.category})` : ''}.]`);
    else if (final.stop_reason === 'max_tokens') res.write('\n\n[Answer cut off at the token limit.]');
    store.stats.askCalls = (store.stats.askCalls || 0) + 1;
    store.stats.inputTokens += final.usage.input_tokens || 0;
    store.stats.outputTokens += final.usage.output_tokens || 0;
    store.stats.cacheRead += final.usage.cache_read_input_tokens || 0;
    store.stats.cacheWrite = (store.stats.cacheWrite || 0) + (final.usage.cache_creation_input_tokens || 0);
    const booked = recordLedger(config.askModel, 'ask', final.usage, 1);
    res.write(`\u001e${JSON.stringify({ model: config.askModel, events: ctx.count, hours, ms: Date.now() - t0, ...booked })}`);
  } catch (e) {
    const msg = e instanceof Anthropic.AuthenticationError ? 'API key rejected.' : e instanceof Anthropic.RateLimitError ? 'Rate limited; try again in a minute.' : e instanceof Anthropic.APIError ? `API error ${e.status}: ${e.message}` : `Error: ${e.message || e}`;
    res.write(`\n\n[${msg}]`);
  }
}
