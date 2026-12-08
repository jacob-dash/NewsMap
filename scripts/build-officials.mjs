#!/usr/bin/env node
// Validates data/officials-candidates.json (governments, militaries, state media, official Telegram channels) and
// writes data/officials.json, which the server loads. For each entry: the first direct feed URL that parses and is
// fresh wins; otherwise a Google News site/keyword search is used (if it returns items); Telegram handles are checked
// through their public preview. Re-run any time; it only takes a few minutes.
import fs from 'node:fs';
import path from 'node:path';
import { parseFeed } from '../server/ingest/fetchers.js';
import { fetchPublic, readText } from '../server/ingest/network.js';
import { pLimit } from '../server/util.js';

const DATA = path.resolve('data');
const cands = JSON.parse(fs.readFileSync(path.join(DATA, 'officials-candidates.json'), 'utf8'));
const limit = pLimit(10);
const out = [], report = [];

import Parser from 'rss-parser';
const looseParser = new Parser({ xml2js: { strict: false, normalizeTags: true } });
async function tryFeed(url) {
  let f;
  try { f = await parseFeed(url); }
  catch (e) {
    // Node's TLS stack is refused by some hosts (Iran, Venezuela, Kuwait); curl usually gets through.
    if (!/fetch failed|timeout|aborted/i.test(String(e.message))) throw e;
    const text = (await curl(url)).replace(/^﻿/, '');
    if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(text.slice(0, 4000))) throw new Error(`curl: not a feed`);
    try { f = await new Parser().parseString(text); } catch { f = await looseParser.parseString(text); }
  }
  const items = f.items || [];
  if (!items.length) throw new Error('no items');
  const dates = items.map((i) => Date.parse(i.isoDate || i.pubDate || '')).filter((n) => !Number.isNaN(n));
  const newest = dates.length ? Math.max(...dates) : null;
  if (newest && Date.now() - newest > 30 * 86400_000) throw new Error(`stale ${new Date(newest).toISOString().slice(0, 10)}`);
  return { items: items.length, newest: newest ? new Date(newest).toISOString().slice(0, 10) : 'nodate' };
}
// Google News editions by country, for native-language fallbacks.
const EDITION = { BR: ['pt-BR', 'BR', 'BR:pt-419'], AR: ['es-419', 'AR', 'AR:es-419'], MX: ['es-419', 'MX', 'MX:es-419'], CO: ['es-419', 'CO', 'CO:es-419'], CL: ['es-419', 'CL', 'CL:es-419'], PE: ['es-419', 'PE', 'PE:es-419'], VE: ['es-419', 'VE', 'VE:es-419'], EC: ['es-419', 'CO', 'CO:es-419'], BO: ['es-419', 'PE', 'PE:es-419'], CU: ['es-419', 'MX', 'MX:es-419'], NI: ['es-419', 'MX', 'MX:es-419'],
  DE: ['de', 'DE', 'DE:de'], AT: ['de', 'AT', 'AT:de'], CH: ['de', 'CH', 'CH:de'], FR: ['fr', 'FR', 'FR:fr'], SN: ['fr', 'SN', 'SN:fr'], ML: ['fr', 'SN', 'SN:fr'], BF: ['fr', 'SN', 'SN:fr'], NE: ['fr', 'SN', 'SN:fr'], CD: ['fr', 'SN', 'SN:fr'], MA: ['fr', 'MA', 'MA:fr'], DZ: ['fr', 'MA', 'MA:fr'], TN: ['fr', 'MA', 'MA:fr'],
  TR: ['tr', 'TR', 'TR:tr'], RU: ['ru', 'RU', 'RU:ru'], BY: ['ru', 'BY', 'BY:ru'], KZ: ['ru', 'KZ', 'KZ:ru'], KG: ['ru', 'RU', 'RU:ru'], TJ: ['ru', 'RU', 'RU:ru'], TM: ['ru', 'RU', 'RU:ru'], UZ: ['ru', 'RU', 'RU:ru'], MD: ['ro', 'RO', 'RO:ro'], UA: ['uk', 'UA', 'UA:uk'],
  PL: ['pl', 'PL', 'PL:pl'], HU: ['hu', 'HU', 'HU:hu'], NL: ['nl', 'NL', 'NL:nl'], IT: ['it', 'IT', 'IT:it'], ES: ['es', 'ES', 'ES:es'], PT: ['pt-PT', 'PT', 'PT:pt-150'], CZ: ['cs', 'CZ', 'CZ:cs'], RO: ['ro', 'RO', 'RO:ro'], BG: ['bg', 'BG', 'BG:bg'], RS: ['sr', 'RS', 'RS:sr'], GR: ['el', 'GR', 'GR:el'], SE: ['sv', 'SE', 'SE:sv'], NO: ['no', 'NO', 'NO:no'], DK: ['da', 'DK', 'DK:da'], FI: ['fi', 'FI', 'FI:fi'],
  JP: ['ja', 'JP', 'JP:ja'], KR: ['ko', 'KR', 'KR:ko'], TW: ['zh-TW', 'TW', 'TW:zh-Hant'], CN: ['zh-CN', 'CN', 'CN:zh-Hans'], HK: ['zh-HK', 'HK', 'HK:zh-Hant'], TH: ['th', 'TH', 'TH:th'], VN: ['vi', 'VN', 'VN:vi'], ID: ['id', 'ID', 'ID:id'], IL: ['he', 'IL', 'IL:he'],
  EG: ['ar', 'EG', 'EG:ar'], SA: ['ar', 'SA', 'SA:ar'], AE: ['ar', 'AE', 'AE:ar'], KW: ['ar', 'SA', 'SA:ar'], BH: ['ar', 'SA', 'SA:ar'], QA: ['ar', 'SA', 'SA:ar'], OM: ['ar', 'SA', 'SA:ar'], IQ: ['ar', 'EG', 'EG:ar'], LB: ['ar', 'LB', 'LB:ar'], JO: ['ar', 'EG', 'EG:ar'], SY: ['ar', 'EG', 'EG:ar'], YE: ['ar', 'SA', 'SA:ar'], LY: ['ar', 'EG', 'EG:ar'], SD: ['ar', 'EG', 'EG:ar'], PS: ['ar', 'EG', 'EG:ar'],
  IR: ['fa', 'IR', 'IR:fa'], AF: ['fa', 'IR', 'IR:fa'], PK: ['en-PK', 'PK', 'PK:en'], IN: ['en-IN', 'IN', 'IN:en'], BD: ['bn', 'BD', 'BD:bn'], NP: ['en-IN', 'IN', 'IN:en'], LK: ['en-IN', 'IN', 'IN:en'], MY: ['ms', 'MY', 'MY:ms'], PH: ['en-PH', 'PH', 'PH:en'], KH: ['en-SG', 'SG', 'SG:en'], LA: ['en-SG', 'SG', 'SG:en'], MM: ['en-SG', 'SG', 'SG:en'],
  ET: ['en-ET', 'ET', 'ET:en'], KE: ['en-KE', 'KE', 'KE:en'], NG: ['en-NG', 'NG', 'NG:en'], GH: ['en-GH', 'GH', 'GH:en'], ZA: ['en-ZA', 'ZA', 'ZA:en'], ZW: ['en-ZW', 'ZW', 'ZW:en'], TZ: ['en-TZ', 'TZ', 'TZ:en'], UG: ['en-UG', 'UG', 'UG:en'], RW: ['en-KE', 'KE', 'KE:en'], SO: ['en-KE', 'KE', 'KE:en'], AO: ['pt-PT', 'PT', 'PT:pt-150'], MZ: ['pt-PT', 'PT', 'PT:pt-150'],
  AU: ['en-AU', 'AU', 'AU:en'], NZ: ['en-NZ', 'NZ', 'NZ:en'], CA: ['en-CA', 'CA', 'CA:en'], GB: ['en-GB', 'GB', 'GB:en'], IE: ['en-IE', 'IE', 'IE:en'] };
const gnUrl = (q, cc, days = 7) => { const [hl, gl, ceid] = EDITION[cc] || ['en-US', 'US', 'US:en']; return `https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:${days}d`)}&hl=${hl}&gl=${gl}&ceid=${ceid}`; };
const gnUrlEn = (q, days = 7) => `https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:${days}d`)}&hl=en-US&gl=US&ceid=US:en`;

// Candidate addresses are data: fetched like the server fetches a feed (public addresses only, every redirect
// checked, a bounded body), not handed to curl, which followed any redirect and read a leading "-" as an option.
async function curl(url) {
  const res = await fetchPublic(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(25_000) });
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
  return readText(res, 16 * 1024 * 1024);
}
async function tryTelegram(handle) {
  if (!/^\w{3,40}$/.test(String(handle))) throw new Error('not a Telegram handle');
  const html = await curl(`https://t.me/s/${handle}`);
  const blocks = html.split('<div class="tgme_widget_message_wrap').slice(1);
  if (blocks.length < 2) throw new Error('no public posts');
  const times = blocks.map((b) => Date.parse(b.match(/<time[^>]*datetime="([^"]+)"/)?.[1] || '')).filter((n) => !Number.isNaN(n));
  const newest = times.length ? Math.max(...times) : 0;
  if (!newest || Date.now() - newest > 14 * 86400_000) throw new Error('stale');
  const title = (html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] || handle;
  return { title: title.replace(/&amp;/g, '&').replace(/&quot;/g, '"'), newest: new Date(newest).toISOString().slice(0, 10), posts: blocks.length };
}

await Promise.all(cands.map((c) => limit(async () => {
  const trust = c.kind === 'state-media' ? 1 : 2;
  const tier = c.kind === 'state-media' ? 2 : 2;
  const base = { country: c.country, kind: c.kind, trust, tier, lang: c.lang || 'en', site: c.site };
  let picked = null, why = [];
  for (const u of c.urls || []) {
    try { const v = await tryFeed(u); picked = { id: `off:${c.id}`, name: c.name, type: 'rss', url: u, ...base, note: `feed ${v.items} items, newest ${v.newest}` }; break; }
    catch (e) { why.push(`${u.slice(0, 60)}: ${String(e.message).slice(0, 50)}`); }
  }
  if (!picked) {
    // Google News fallbacks, best first: the given query in English, the same in the country's own edition,
    // a site: search in the native edition, then the outlet's quoted name in both.
    const q = c.gnq || `site:${c.site}`;
    const tries = [['google-en', gnUrlEn(q)], ['google-native', gnUrl(q, c.country)], ['google-site-native', gnUrl(`site:${c.site}`, c.country)], ['google-name-en', gnUrlEn(`"${c.name.replace(/\s*\(.*\)$/, '')}"`)], ['google-name-native', gnUrl(`"${c.name.replace(/\s*\(.*\)$/, '')}"`, c.country)]];
    const seen = new Set();
    for (const [label, u] of tries) {
      if (seen.has(u)) continue; seen.add(u);
      try { const v = await tryFeed(u); if (v.items >= 3) { picked = { id: `off:${c.id}`, name: `${c.name} (via Google News)`, type: 'rss', url: u, ...base, note: `${label} ${v.items} items, newest ${v.newest}` }; break; } why.push(`${label}: only ${v.items}`); }
      catch (e) { why.push(`${label}: ${String(e.message).slice(0, 40)}`); }
    }
  }
  if (picked) out.push(picked);
  for (const h of c.tg || []) {
    try { const v = await tryTelegram(h); out.push({ id: `off:tg:${h}`, name: `${v.title} (TG)`, type: 'telegram', handle: h, url: `https://t.me/s/${h}`, ...base, tier: 1, note: `telegram ${v.posts} posts, newest ${v.newest}` }); report.push(`  TG ok  @${h} -> "${v.title}"`); }
    catch (e) { report.push(`  TG FAIL @${h}: ${e.message}`); }
  }
  report.push(`${picked ? 'OK ' : 'MISS'} ${c.id.padEnd(22)} ${c.kind.padEnd(12)} ${picked ? picked.note : why.join(' | ')}`);
})));

out.sort((a, b) => a.country.localeCompare(b.country) || a.name.localeCompare(b.name));
fs.writeFileSync(path.join(DATA, 'officials.json'), JSON.stringify(out, null, 1));
report.sort().forEach((l) => console.log(l));
const kinds = {}; for (const o of out) kinds[o.kind] = (kinds[o.kind] || 0) + 1;
console.log(`\nwrote ${out.length} official sources (${Object.entries(kinds).map(([k, v]) => `${k}: ${v}`).join(', ')}), ${new Set(out.map((o) => o.country)).size} countries; ${cands.length - new Set(out.filter((o) => o.type === 'rss').map((o) => o.id)).size} candidates without any feed`);
