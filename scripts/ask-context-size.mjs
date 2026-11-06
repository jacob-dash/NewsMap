// Prints how big the Ask console's event block is, in real tokens (the count-tokens endpoint is free), for the
// current store. Compares against the earlier verbose format so trims can be measured instead of guessed.
//   node scripts/ask-context-size.mjs [hours]
import Anthropic from '@anthropic-ai/sdk';
import { config } from '../server/config.js';
import { store } from '../server/store.js';
import { buildContext } from '../server/ask.js';
import { countryName } from '../server/gazetteer.js';

const hours = Number(process.argv[2]) || 24;
const verbose = (() => {
  const events = store.listEvents(hours).sort((a, b) => (b.severity - a.severity) || (Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate))).slice(0, 180).sort((a, b) => Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate));
  return events.map((e) => {
    const place = [e.place, e.countryCode ? countryName(e.countryCode) : e.country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ') || (e.precision === 'global' ? 'global' : 'location unknown');
    const srcs = e.sources.slice(-3).map((s) => s.kind ? `${s.name} [${s.kind}${s.country ? ' ' + s.country : ''}]` : s.name).join('; ');
    const upd = e.updates.length ? ` | ${e.updates.length} update(s), latest: ${e.updates[e.updates.length - 1].headline}` : '';
    return `- [${e.lastUpdate.slice(0, 16).replace('T', ' ')}Z] ${e.category} sev${e.severity} ${e.status} · ${place} · ${e.sourceCount} source(s): ${srcs}\n  ${e.headline}${e.summary ? ` — ${e.summary}` : ''}${upd}`;
  }).join('\n');
})();
const compact = buildContext(hours);
const c = new Anthropic({ apiKey: config.apiKey });
const count = async (text) => (await c.messages.countTokens({ model: config.askModel, system: text, messages: [{ role: 'user', content: 'x' }] })).input_tokens;
const [a, b] = await Promise.all([count(verbose), count(compact.text)]);
console.log(`${compact.count} events in the last ${hours} h`);
console.log(`verbose format: ${a} tokens (${Math.round(a / compact.count)} per event)`);
console.log(`compact format: ${b} tokens (${Math.round(b / compact.count)} per event), ${Math.round(100 - 100 * b / a)}% smaller`);
console.log('\nSample:\n' + compact.text.split('\n').slice(2, 10).join('\n'));
process.exit(0);
