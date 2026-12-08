#!/usr/bin/env node
// Discovers and validates RSS/Atom feeds from public directories and news-domain datasets, writing
// data/discovered_sources.json (loaded by the server as tier 4). Safe to re-run: results are cached in
// data/discovery-cache.json and only re-checked after CACHE_DAYS.
//
//   node scripts/discover-feeds.mjs            # full run (takes a while: thousands of hosts)
//   node scripts/discover-feeds.mjs --limit 200  # quick test
//
// Inputs (data/directories/): us-news-domains.csv (ercexpo/us-news-domains), world-outlets.csv
// (HF ahmdjlt/available_world_outlets), opml/*.opml (plenaryapp/awesome-rss-feeds), and ../rss-directory.json.
import fs from 'node:fs';
import path from 'node:path';
import { parseFeed } from '../server/ingest/fetchers.js';
import { fetchPublic, readText } from '../server/ingest/network.js';
import { CURATED } from '../server/sources.js';
import { canonicalUrl, pLimit } from '../server/util.js';

const DATA = path.resolve('data');
const DIR = path.join(DATA, 'directories');
const CACHE_FILE = path.join(DATA, 'discovery-cache.json');
const OUT_FILE = path.join(DATA, 'discovered_sources.json');
const CACHE_DAYS = 7;
const args = process.argv.slice(2);
const LIMIT = Number(args[args.indexOf('--limit') + 1]) || Infinity;
const CONCURRENCY = 24;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 NewsMap-discovery/0.1';

let cache = {};
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch {}
const saveCache = () => fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));

const COUNTRY_NAME_TO_CC = { 'United States': 'US', 'United Kingdom': 'GB', Australia: 'AU', Bangladesh: 'BD', Brazil: 'BR', Canada: 'CA', France: 'FR', Germany: 'DE', 'Hong Kong SAR China': 'HK', India: 'IN', Indonesia: 'ID', Iran: 'IR', Ireland: 'IE', Italy: 'IT', Japan: 'JP', Mexico: 'MX', 'Myanmar (Burma)': 'MM', Nigeria: 'NG', Pakistan: 'PK', Philippines: 'PH', Poland: 'PL', Russia: 'RU', 'South Africa': 'ZA', Spain: 'ES', Ukraine: 'UA' };

// Feed/section URLs that are clearly not general news.
// TownNews/BLOX 'search/?f=rss' feeds rate-limit aggressively (429) and are tiny local papers: skip them.
const SKIP_URL = /\/search\/\?f=rss|sport|football|soccer|cricket|rugby|nba|nfl|mlb|nhl|golf|tennis|entertainment|celebrity|lifestyle|fashion|food|recipe|travel|horoscope|comics|podcast|video|photo|gallery|weather|obituar|classified|real-?estate|homes|jobs|careers|crossword|puzzle|games|opinion|editorial|letters|column|blog|comments|review|movies|film|music|arts|books|culture|tech|gadget|science|health|wellness|business|finance|markets|stock|crypto|auto|cars|motor|education|religion|faith|lottery|deals|coupon|shopping|sebi|tutorial|dev/i;

const csv = (file) => {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(',');
  return lines.slice(1).map((l) => { const cells = l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')); return Object.fromEntries(head.map((h, i) => [h.trim(), (cells[i] || '').trim()])); });
};

// ---- Collect candidates: {kind:'feed'|'site', url, name, country} ----
function collectCandidates() {
  const cands = [];
  const seen = new Set();
  const add = (c) => { const k = (c.kind === 'site' ? 'S:' : 'F:') + canonicalUrl(c.url).toLowerCase(); if (!c.url || seen.has(k)) return; seen.add(k); cands.push(c); };
  // 1. OPML collections (direct feed URLs, grouped by country)
  for (const f of fs.readdirSync(path.join(DIR, 'opml'))) {
    const country = COUNTRY_NAME_TO_CC[f.replace(/^.*__/, '').replace(/\.opml$/, '')] || '';
    const xml = fs.readFileSync(path.join(DIR, 'opml', f), 'utf8');
    for (const m of xml.matchAll(/<outline[^>]*xmlUrl="([^"]+)"[^>]*>/g)) {
      const tag = m[0];
      const title = (tag.match(/\stitle="([^"]*)"/) || tag.match(/\stext="([^"]*)"/) || [])[1] || '';
      if (SKIP_URL.test(m[1]) || SKIP_URL.test(title)) continue;
      add({ kind: 'feed', url: m[1].replace(/&amp;/g, '&'), name: title.replace(/&amp;/g, '&'), country });
    }
  }
  // 2. rss-news-list directory (all general sections)
  try {
    const list = JSON.parse(fs.readFileSync(path.join(DATA, 'rss-directory.json'), 'utf8'));
    const CC3 = { GBR: 'GB', USA: 'US', FRA: 'FR', DEU: 'DE', QAT: 'QA', IND: 'IN', CAN: 'CA', AUS: 'AU', SGP: 'SG', IRL: 'IE', BEL: 'BE', JPN: 'JP', ITA: 'IT', ESP: 'ES', NLD: 'NL', PRT: 'PT', AUT: 'AT', CHE: 'CH', POL: 'PL', SWE: 'SE', NOR: 'NO', DNK: 'DK', FIN: 'FI', CZE: 'CZ', HUN: 'HU', ROU: 'RO', UKR: 'UA', SRB: 'RS' };
    for (const f of list) if (!SKIP_URL.test(f.URL) && !SKIP_URL.test(f.name || '')) add({ kind: 'feed', url: f.URL, name: `${f.src_name_short} · ${f.name}`, country: CC3[f.src_country] || '' });
  } catch {}
  // 3. World outlets (site URLs with country)
  const CC_BY_NAME = Object.fromEntries(Object.entries(COUNTRY_NAME_TO_CC).map(([k, v]) => [k, v]));
  for (const r of csv(path.join(DIR, 'world-outlets.csv'))) if (r.URL) add({ kind: 'site', url: r.URL, name: r.Outlet, country: CC_BY_NAME[r.Country] || r.Country });
  // 4. US news domains (bare domains)
  for (const r of csv(path.join(DIR, 'us-news-domains.csv'))) if (r.domain && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(r.domain)) add({ kind: 'site', url: `https://${r.domain}/`, name: r.domain, country: 'US' });
  return cands;
}

// ---- Feed discovery on a site ----
const COMMON_PATHS = ['/feed', '/rss', '/rss.xml', '/feed.xml', '/feeds', '/index.xml', '/atom.xml', '/rss/news', '/news/rss.xml', '/feed/rss', '/?feed=rss2', '/feeds/posts/default', '/rss/index.xml', '/news/feed', '/latest/rss', '/arc/outboundfeeds/rss/'];
async function fetchText(url, ms = 15000) {
  // The addresses come from third-party lists and from the pages themselves: the same guard as the server's own
  // fetches (public addresses only, checked on every redirect and on the address actually connected to), and a
  // bounded body.
  const res = await fetchPublic(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }, signal: AbortSignal.timeout(ms) });
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
  const type = res.headers.get('content-type') || '';
  const text = await readText(res, 4 * 1024 * 1024);
  return { text: text.slice(0, 600_000), finalUrl: res.url || url, type };
}
async function discoverOnSite(siteUrl) {
  const found = [];
  let base = siteUrl;
  try {
    const { text, finalUrl } = await fetchText(siteUrl, 15000);
    base = finalUrl;
    for (const m of text.matchAll(/<link[^>]+>/gi)) {
      const tag = m[0];
      if (!/rel=["']?alternate/i.test(tag) || !/(rss|atom)\+xml/i.test(tag)) continue;
      const href = (tag.match(/href=["']([^"']+)["']/i) || [])[1];
      if (!href) continue;
      try { const u = new URL(href.replace(/&amp;/g, '&'), base).toString(); if (!SKIP_URL.test(new URL(u).pathname + new URL(u).search)) found.push(u); } catch {}
    }
  } catch (e) { return { feeds: [], error: e.message }; }
  if (found.length) return { feeds: [...new Set(found)].slice(0, 3) };
  // Fallback: common paths
  for (const p of COMMON_PATHS) {
    try { const u = new URL(p, base).toString(); const { text } = await fetchText(u, 10000); if (/<(rss|feed|rdf:RDF)[\s>]/i.test(text.slice(0, 2000))) return { feeds: [u] }; } catch {}
  }
  return { feeds: [] };
}

// ---- Validation ----
async function validateFeed(url) {
  const feed = await parseFeed(url);
  const items = feed.items || [];
  if (!items.length) throw new Error('no items');
  const dates = items.map((i) => Date.parse(i.isoDate || i.pubDate || '')).filter((n) => !Number.isNaN(n));
  const newest = dates.length ? Math.max(...dates) : null;
  if (newest && Date.now() - newest > 21 * 86400_000) throw new Error(`stale: newest ${new Date(newest).toISOString().slice(0, 10)}`);
  const titles = items.map((i) => String(i.title || '')).filter(Boolean);
  if (!titles.length) throw new Error('no titles');
  return { title: String(feed.title || '').trim().slice(0, 80), items: items.length, newest: newest ? new Date(newest).toISOString() : null, lang: String(feed.language || '').slice(0, 5).toLowerCase(), link: String(feed.link || '') };
}

// ---- Main ----
const cands = collectCandidates();
console.log(`candidates: ${cands.length} (${cands.filter((c) => c.kind === 'feed').length} feeds, ${cands.filter((c) => c.kind === 'site').length} sites)`);
const curatedUrls = new Set(CURATED.map((s) => canonicalUrl(s.url).toLowerCase()));
const limit = pLimit(CONCURRENCY);
const results = new Map(); // feed url -> record
let done = 0;
const fresh = (c) => c && Date.now() - Date.parse(c.checkedAt) < CACHE_DAYS * 86400_000;

async function handle(c) {
  const key = (c.kind === 'site' ? 'S:' : 'F:') + canonicalUrl(c.url).toLowerCase();
  let rec = cache[key];
  if (!fresh(rec)) {
    rec = { checkedAt: new Date().toISOString(), feeds: [] };
    try {
      const feedUrls = c.kind === 'feed' ? [c.url] : (await discoverOnSite(c.url)).feeds;
      for (const fu of feedUrls) {
        try { const v = await validateFeed(fu); rec.feeds.push({ url: fu, ...v }); if (c.kind === 'site') break; } catch (e) { rec.lastError = `${fu}: ${e.message}`.slice(0, 160); }
      }
    } catch (e) { rec.lastError = String(e.message).slice(0, 160); }
    cache[key] = rec;
  }
  for (const f of rec.feeds) {
    const cu = canonicalUrl(f.url).toLowerCase();
    if (curatedUrls.has(cu) || results.has(cu)) continue;
    results.set(cu, { id: 'disc:' + cu.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '-').slice(0, 90), name: (c.name && c.kind === 'feed' ? c.name : f.title || c.name || cu).slice(0, 80), type: 'rss', url: f.url, tier: 4, trust: 1, country: c.country || '', lang: f.lang || '', site: f.link || c.url, newest: f.newest, items: f.items });
  }
  done++;
  if (done % 100 === 0) { console.log(`${done}/${cands.length} checked · ${results.size} feeds found`); saveCache(); }
}

const slice = cands.slice(0, LIMIT);
await Promise.all(slice.map((c) => limit(() => handle(c).catch((e) => { done++; console.error('err', c.url, e.message); }))));
saveCache();
const out = [...results.values()].sort((a, b) => (a.country || 'zz').localeCompare(b.country || 'zz') || a.name.localeCompare(b.name));
fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 1));
const byCountry = {}; for (const s of out) byCountry[s.country || '??'] = (byCountry[s.country || '??'] || 0) + 1;
console.log(`\nwrote ${out.length} feeds to ${OUT_FILE}`);
console.log('by country:', Object.entries(byCountry).sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, v]) => `${k}:${v}`).join(' '));
