// Morning brief: one short summary of the last 24 hours, written once a day by the small model. It is the only
// scheduled Claude call outside triage, and it is small: about sixty event lines in, a few hundred words out. Nothing
// a visitor does can trigger it; only the clock here and the signed-in refresh button. DIGEST=false turns it off.
import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { config, DATA_DIR } from './config.js';
import { store } from './store.js';
import { countryName } from './gazetteer.js';
import { record as recordLedger } from './usage.js';

const FILE = path.join(DATA_DIR, 'digest.json');
const SYSTEM = `You write the morning brief for NewsMap, a live world-news map. From the EVENT DATA, write a brief a busy reader finishes in under a minute.

Rules:
- Use ONLY the event data. Do not add background, dates or numbers that are not in it.
- Open with one sentence on the single most important development. Then 5 to 7 bullets, most serious first, each one sentence: what happened and where. Merge events that are the same story.
- Attribute claims from official or state channels ("Russia's MoD says…"). Mark single-source items as unconfirmed.
- Plain language. Bold the place or actor that starts each bullet. No headers, no preamble, no sign-off. Under 190 words.`;

let digest = null;
try { digest = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* none yet */ }
let running = null, lastError = null, lastTry = 0;
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const fmtTime = (iso) => `${iso.slice(5, 16).replace('T', ' ')}Z`; // MM-DD HH:MM

// One compact line per event. Detail is spent where it matters: summaries only from severity 3 up (full at 4+),
// the latest update headline only at 4+, at most three source names with official channels always tagged.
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

// The event block the brief is written from: the `limit` most severe events of the window, newest first.
function buildContext(hours, limit) {
  const events = store.listEvents(hours)
    .sort((a, b) => (b.severity - a.severity) || (Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate)))
    .slice(0, limit)
    .sort((a, b) => Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate));
  return { count: events.length, text: `WINDOW: last ${hours} hours · ${events.length} events (most recent first; severity 1-5; times are UTC month-day hour:minute; "N src" = source count; [tags] mark official channels)\n\nEVENT DATA:\n${events.map(eventLine).join('\n') || '(no events in this window)'}` };
}

export function getDigest() { return { enabled: config.digest.enabled && Boolean(config.apiKey), hour: config.digest.hour, digest, error: lastError }; }

export function generateDigest() {
  if (running) return running;
  running = (async () => {
    if (!config.apiKey) throw Object.assign(new Error('No Anthropic API key is configured'), { status: 503 });
    const ctx = buildContext(24, 60);
    if (ctx.count < 5) throw Object.assign(new Error('Too few events for a brief yet'), { status: 409 });
    const client = new Anthropic({ apiKey: config.apiKey, maxRetries: 1, timeout: 60_000 });
    const msg = await client.messages.create({
      // Haiku writes this without thinking; other models think regardless, so the cap leaves room for that.
      model: config.digest.model, max_tokens: 2000, system: SYSTEM, ...(/claude-haiku/.test(config.digest.model) ? { thinking: { type: 'disabled' } } : {}),
      messages: [{ role: 'user', content: `Current time: ${new Date().toISOString()}\n\n${ctx.text}\n\nWrite the brief.` }],
    });
    const booked = recordLedger(config.digest.model, 'digest', msg.usage, 1);
    store.stats.inputTokens += msg.usage.input_tokens || 0; store.stats.outputTokens += msg.usage.output_tokens || 0;
    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    if (msg.stop_reason === 'refusal' || !text) throw new Error(`The model returned no brief (${msg.stop_reason})`);
    digest = { day: localDay(), at: new Date().toISOString(), text, events: ctx.count, model: config.digest.model, cost: booked.cost };
    lastError = null;
    await fs.promises.writeFile(FILE, JSON.stringify(digest)).catch((e) => console.warn(`[digest] cannot save: ${e.message}`));
    console.log(`[digest] brief written from ${ctx.count} events${booked.cost != null ? ` ($${booked.cost.toFixed(4)})` : ''}`);
    return digest;
  })().catch((e) => { lastError = e.message; console.warn(`[digest] failed: ${e.message}`); throw e; }).finally(() => { running = null; });
  return running;
}

export function startDigest() {
  if (!config.digest.enabled) return;
  // Once a day, the first check after DIGEST_HOUR local time. A failure is retried hourly, never in a tight loop.
  const tick = () => {
    if (!config.apiKey || new Date().getHours() < config.digest.hour || digest?.day === localDay() || Date.now() - lastTry < 3600_000) return;
    lastTry = Date.now();
    generateDigest().catch(() => {});
  };
  setTimeout(tick, 90_000).unref(); // after the first polls, so a cold start has events to summarise
  setInterval(tick, 10 * 60_000).unref();
}
