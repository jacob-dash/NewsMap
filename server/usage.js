// Token ledger. Every Claude call (screen, desk, brief) is booked per day, per hour, per model and per stage, persisted
// to data/usage.json so numbers survive restarts, with a cost estimate from list prices. The admin page shows it;
// the server logs an hourly line.
import fs from 'node:fs';
import { writeFileAtomicSync } from './util.js';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const FILE = path.join(DATA_DIR, 'usage.json');
const KEEP_DAYS = 60, KEEP_HOURS = 72;

// List prices, USD per million tokens: input, output, cache read, cache write (5-minute = 1.25x input, 1-hour = 2x).
// Haiku: the <=100K-token tier. Calls made through the Claude Code CLI are priced the same way, as if they were API
// calls. Gateway models (OmniRoute's newsmap-* combos on free NVIDIA models) have no price and cost nothing here.
const PRICES = [
  [/claude-opus-5-5/, { in: 4, out: 20, read: 0.2, write: 5, write1h: 8 }],
  [/claude-opus-5\b/, { in: 5, out: 25, read: 0.5, write: 6.25, write1h: 10 }],
  [/claude-sonnet-5-5/, { in: 2, out: 10, read: 0.1, write: 2.5, write1h: 4 }],
  [/claude-sonnet-5\b/, { in: 2, out: 10, read: 0.2, write: 2.5, write1h: 4 }],
  [/claude-haiku-5-5/, { in: 0.1, out: 0.5, read: 0.01, write: 0.125, write1h: 0.2 }],
];
export function priceFor(model) { return PRICES.find(([re]) => re.test(model))?.[1] || null; }
export function costOf(model, u) {
  const p = priceFor(model); if (!p) return null;
  return ((u.in || 0) * p.in + (u.out || 0) * p.out + (u.read || 0) * p.read + (u.write || 0) * p.write + (u.write1h || 0) * p.write1h) / 1e6;
}

let ledger = { days: {}, hours: {} };
try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (j && j.days) ledger = { days: j.days, hours: j.hours || {} }; } catch { /* first run */ }
let dirty = false;
function flush() {
  if (!dirty) return;
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); writeFileAtomicSync(FILE, JSON.stringify(ledger)); dirty = false; } catch (e) { console.error('[usage] save failed', e.message); }
}
setInterval(flush, 60_000).unref();
process.on('exit', flush);

const empty = () => ({ calls: 0, items: 0, in: 0, out: 0, read: 0, write: 0, write1h: 0 });
const add = (b, u, items) => { b.calls++; b.items += items; b.in += u.in; b.out += u.out; b.read += u.read; b.write += u.write; b.write1h = (b.write1h || 0) + u.write1h; };
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
const hourKey = (t) => new Date(t).toISOString().slice(0, 13);

// usage: the API's `usage` object. stage: screen | desk | desk-wide | merge | translate | digest | streamwall.
// Older ledger rows from the removed Ask console (stage `ask`) may carry billed web searches; the summary still
// prices those at WEB_PRICE each.
const WEB_PRICE = 0.01;
// The API's usage object, with cache writes split by lifetime when `cache_creation` says so (the CLI writes 1-hour
// entries).
export function tokensOf(usage) {
  const written = usage?.cache_creation_input_tokens || 0;
  const w1h = Math.min(written, usage?.cache_creation?.ephemeral_1h_input_tokens || 0);
  return { in: usage?.input_tokens || 0, out: usage?.output_tokens || 0, read: usage?.cache_read_input_tokens || 0, write: written - w1h, write1h: w1h };
}
export function record(model, stage, usage, items = 1) {
  const u = tokensOf(usage);
  const t = Date.now();
  const d = (ledger.days[dayKey(t)] ||= {}), h = (ledger.hours[hourKey(t)] ||= {});
  add(((d[model] ||= {})[stage] ||= empty()), u, items);
  add(((h[model] ||= {})[stage] ||= empty()), u, items);
  dirty = true;
  if (Object.keys(ledger.days).length > KEEP_DAYS) for (const k of Object.keys(ledger.days).sort().slice(0, -KEEP_DAYS)) delete ledger.days[k];
  if (Object.keys(ledger.hours).length > KEEP_HOURS) for (const k of Object.keys(ledger.hours).sort().slice(0, -KEEP_HOURS)) delete ledger.hours[k];
  const cost = costOf(model, u);
  return { ...u, cost };
}

// Sum a set of day (or hour) buckets into rows per model+stage, plus totals.
function roll(buckets) {
  const rows = {}; const total = { ...empty(), cost: 0, priced: true };
  for (const b of buckets) for (const [model, stages] of Object.entries(b)) for (const [stage, v] of Object.entries(stages)) {
    const r = (rows[`${model}|${stage}`] ||= { model, stage, ...empty() });
    for (const k of ['calls', 'items', 'in', 'out', 'read', 'write', 'write1h']) { r[k] += v[k] || 0; total[k] += v[k] || 0; }
    if (v.web) r.web = (r.web || 0) + v.web;
  }
  for (const r of Object.values(rows)) { r.cost = costOf(r.model, r); if (r.cost != null && r.web) r.cost += r.web * WEB_PRICE; if (r.cost == null) total.priced = false; else total.cost += r.cost; }
  return { rows: Object.values(rows).sort((a, b) => (b.cost || 0) - (a.cost || 0)), total };
}

// Priced spend today (UTC day, as Anthropic bills): what the daily Claude budget (llm.js) is measured against.
export function spentToday() { return roll([ledger.days[dayKey(Date.now())] || {}]).total.cost; }

export function usageSummary() {
  const t = Date.now();
  const days = Object.keys(ledger.days).sort();
  const today = dayKey(t), yesterday = dayKey(t - 86400_000);
  const last7 = days.filter((d) => d > dayKey(t - 7 * 86400_000)).map((d) => ledger.days[d]);
  const hours = Object.keys(ledger.hours).sort();
  const lastHour = hours.filter((h) => h >= hourKey(t - 3600_000)).map((h) => ledger.hours[h]);
  const perDay = days.slice(-14).map((d) => { const r = roll([ledger.days[d]]); return { day: d, tokens: r.total.in + r.total.read + r.total.write + r.total.write1h + r.total.out, cost: r.total.priced ? r.total.cost : null }; });
  const daysCovered = Math.max(1, Math.min(7, last7.length));
  const week = roll(last7);
  return {
    today: roll([ledger.days[today] || {}]), yesterday: roll([ledger.days[yesterday] || {}]), week, lastHour: roll(lastHour),
    // No projection until the ledger covers at least six hours: a few minutes after a restart extrapolate to nonsense.
    perDay, projectedMonthly: week.total.priced && hours.length >= 6 ? (week.total.cost / daysCovered) * 30 : null, daysCovered, firstDay: days[0] || null,
  };
}

// Hourly log line so the cost is visible in the server console without opening the admin page.
export function startUsageLog() {
  const line = () => {
    const s = usageSummary();
    const fmt = (r) => r.total.priced ? `$${r.total.cost.toFixed(2)}` : `${r.total.in + r.total.read + r.total.out} tokens`;
    const stages = s.lastHour.rows.map((r) => `${r.stage} ${r.calls} call${r.calls === 1 ? '' : 's'}/${r.items} items`).join(', ') || 'no calls';
    console.log(`[usage] last hour ${fmt(s.lastHour)} (${stages}) · today ${fmt(s.today)} · 7-day avg $${s.projectedMonthly == null ? '?' : (s.projectedMonthly / 30).toFixed(2)}/day`);
  };
  setTimeout(() => { line(); setInterval(line, 3600_000).unref(); }, 3600_000).unref();
}
