// Hidden filter tags for an event: the country it is placed in, every country its text involves (named outright, by a
// demonym, or through a city or landmark the gazetteer knows: "Kremlin" -> Russia, "Kursk" -> Russia), the groups it
// names (NATO, Hamas, ...) and a few themes. The page's filter box matches on them as well as on the text, so "russia"
// finds a drone strike filed under Kursk and a NATO statement about the Kremlin. They travel with the wire form
// (stream.js) and are never stored in the event itself; the page does not show them.
import { COUNTRIES, CITIES, NAME_TO_CC, countryName } from './gazetteer.js';

// Gazetteer aliases that are organisations, not countries: a topic, and a country only where the group belongs to one.
const GROUPS = {
  nato: ['NATO'], eu: ['EU'], 'european union': ['EU'], hamas: ['Hamas', 'PS'], hezbollah: ['Hezbollah', 'LB'],
  houthi: ['Houthis', 'YE'], houthis: ['Houthis', 'YE'], taliban: ['Taliban', 'AF'], kurdish: ['Kurds'],
  'united nations': ['United Nations'],
};
// Themes, by word stem.
const THEMES = [
  ['war', /\b(war|invasion|offensive|front ?line|shelling|airstrikes?|missiles?)\b/i], ['drones', /\bdrones?\b/i],
  ['ceasefire', /\b(cease-?fire|truce|peace talks?)\b/i], ['sanctions', /\bsanction/i], ['nuclear', /\bnuclear\b/i],
  ['election', /\b(election|vote|ballot|referendum)/i], ['protest', /\b(protest|demonstrat|riot)/i],
  ['earthquake', /\b(earthquake|quake|tremor)/i], ['flood', /\bflood/i], ['wildfire', /\b(wildfire|bushfire|forest fire)/i],
  ['storm', /\b(storm|hurricane|typhoon|cyclone|tornado)/i], ['terrorism', /\b(terror|suicide bomb)/i],
  ['refugees', /\b(refugee|migrant|asylum)/i], ['hostages', /\bhostage/i],
];

// One pass over the text: every known name, longest first, whole words only (so "Prussia" is not Russia).
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NAMES = new Map(); // lower-case name -> { cc?, group? }
for (const [name, cc] of NAME_TO_CC) if (name.length >= 3 || name === 'uk') NAMES.set(name, GROUPS[name] ? { group: GROUPS[name] } : { cc });
// City names count only when written with a capital ("Kursk"), and never ones that are everyday words ("all-male").
const COMMON_WORDS = new Set(['male']);
for (const [name, cc] of CITIES) {
  const n = name.replace(/\s*\(.*\)$/, '').toLowerCase(); // "Brussels (EU)" -> "brussels"
  if (cc && COUNTRIES[cc] && !NAMES.has(n) && !COMMON_WORDS.has(n)) NAMES.set(n, GROUPS[n] ? { group: GROUPS[n], cc } : { cc, city: true });
}
for (const [name, group] of Object.entries(GROUPS)) NAMES.set(name, { group });
const NAME_RE = new RegExp(`(?<![\\p{L}\\p{N}])(${[...NAMES.keys()].sort((a, b) => b.length - a.length).map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'giu');

const MAX = 12, TEXT_SOURCES = 12;
const cache = new WeakMap(); // event -> { key, tags }: events change in place, so the key says when to redo it

export function eventTags(e) {
  if (!e || typeof e !== 'object') return { country: '', countries: [], topics: [] };
  const sources = Array.isArray(e.sources) ? e.sources.slice(-TEXT_SOURCES) : [];
  const text = [e.headline, e.summary, e.place, ...sources.map((s) => s?.titleEn || s?.title)].filter(Boolean).join(' \n ');
  const key = `${e.countryCode}|${e.country}|${e.category}|${text.length}|${text.slice(0, 200)}`;
  const hit = cache.get(e);
  if (hit?.key === key) return hit.tags;

  const country = countryName(e.countryCode) || String(e.country || '');
  const countries = new Set(country ? [country] : []);
  const topics = new Set(e.category && e.category !== 'other' ? [e.category] : []);
  for (const m of text.matchAll(NAME_RE)) {
    const hitName = NAMES.get(m[1].toLowerCase());
    if (!hitName || (hitName.city && !/^\p{Lu}/u.test(m[1]))) continue;
    const [group, groupCc] = hitName.group || [];
    if (group) topics.add(group);
    const cc = groupCc || hitName.cc;
    if (cc && COUNTRIES[cc]) countries.add(countryName(cc));
  }
  for (const [theme, re] of THEMES) if (re.test(text)) topics.add(theme);
  const tags = { country, countries: [...countries].slice(0, MAX), topics: [...topics].slice(0, MAX) };
  cache.set(e, { key, tags });
  return tags;
}
