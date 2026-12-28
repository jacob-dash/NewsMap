// Fetchers turn a source into a list of normalised items:
// { id, sourceId, source, trust, title, text, url, ts (ISO), lang, geo?: {lat, lon, place, country, precision}, direct?: {...} }
// `direct` means the source itself is structured enough to become an event without Claude (USGS, GDACS).
import Parser from 'rss-parser';
import rssUtils from 'rss-parser/lib/utils.js';
import { execFile } from 'node:child_process';
import { config } from '../config.js';
import { sha1, canonicalUrl, stripHtml, dropTags, STRIP_MAX, sleep, clipText } from '../util.js';
import { readText, readDecoded, assertPublicUrl, fetchPublic, isRefused } from './network.js';

const parser = new Parser({
  timeout: 20_000,
  headers: { 'User-Agent': config.userAgent, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
  customFields: { item: [['geo:lat', 'geoLat'], ['geo:long', 'geoLong'], ['georss:point', 'georssPoint'], ['gdacs:alertlevel', 'alertLevel'], ['gdacs:eventtype', 'eventType'], ['gdacs:country', 'gdacsCountry'], ['gdacs:datemodified', 'dateModified']] },
});

// rss-parser builds a plain-text "snippet" of every description while it parses, with regexes that take quadratic time
// on a long run of "<" (one hostile item froze the server). Its parser calls utils.stripHtml through this shared
// object, so the linear version from util.js takes its place.
rssUtils.stripHtml = (str) => dropTags(String(str ?? '').slice(0, STRIP_MAX), '');

// What one poll may bring in, whatever the feed sends: a feed is untrusted, and every item is held in memory, compared
// with the map and sent to the model.
export const MAX_ITEMS = 300, MAX_TITLE = 400, MAX_URL = 2000;
const clipUrl = (u) => (String(u || '').length <= MAX_URL ? String(u || '') : '');

function itemId(sourceId, url, title) {
  return sha1(url ? canonicalUrl(url) : `${sourceId}|${title}`);
}

function parseDate(...candidates) {
  for (const c of candidates) {
    if (!c) continue;
    const t = Date.parse(c);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  return null;
}

const looseParser = new Parser({ xml2js: { strict: false, normalizeTags: true }, customFields: parser.options.customFields });

// Fetch the feed text ourselves so we can repair the sloppy XML many outlets publish before parsing.
// Some hosts (notably Iranian and Venezuelan state media) refuse Node's TLS handshake but accept curl's.
// pin: the address assertPublicUrl checked, so curl connects to exactly that one and does not look the name up again.
// curl parses URLs differently from Node (a backslash before "@" makes curl connect to the host after it, while Node
// sees the host before it), so curl only ever gets Node's normalised form of the URL that was checked, never the raw
// string, and --globoff stops it expanding [1-100] or {a,b} into several requests.
function curlOnce(url, ms, ua, signal, pin) {
  const u = new URL(url), host = u.hostname.replace(/^\[|\]$/g, '');
  if (u.username || u.password) return Promise.reject(new Error('Feed URL must not contain credentials'));
  const pinArgs = pin && pin !== host ? ['--resolve', `${host}:${u.port || (u.protocol === 'https:' ? 443 : 80)}:${pin.includes(':') ? `[${pin}]` : pin}`] : [];
  return new Promise((resolve, reject) => {
    execFile('curl', ['-s', '--globoff', '--proto', '=http,https', ...pinArgs, '--max-time', String(Math.ceil(ms / 1000)), '--compressed', '-A', ua, '-H', 'Accept: application/rss+xml, application/atom+xml, application/xml, text/xml, */*', '-w', '\n%{http_code} %{redirect_url}', '--url', u.href], { signal, maxBuffer: 4 * 1024 * 1024, timeout: ms + 10_000, killSignal: 'SIGKILL' }, (err, stdout) => {
      if (err) return reject(new Error(`curl exit ${err.code ?? '?'}${err.code === 28 ? ' (timeout)' : err.code === 35 ? ' (TLS)' : err.code === 6 ? ' (DNS)' : err.code === 7 ? ' (connect)' : ''}`));
      const i = stdout.lastIndexOf('\n'); const [code, redirect = ''] = stdout.slice(i + 1).trim().split(' ');
      resolve({ code: Number(code), redirect, body: stdout.slice(0, i) });
    });
  });
}
// Redirects are followed here, not by curl, so every hop passes the public-address check.
const MAX_REDIRECTS = 5;
async function curlText(url, ms = 25_000, ua = config.userAgent, signal) {
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const [pin] = await assertPublicUrl(url);
    const r = await curlOnce(url, ms, ua, signal, pin);
    if (r.code >= 300 && r.code < 400 && r.redirect) { url = new URL(r.redirect, url).href; continue; }
    if (r.code !== 200) throw new Error(`HTTP ${r.code} (curl)`);
    return r.body;
  }
  throw new Error('Too many redirects (curl)');
}

// Bot shields (Cloudflare & co.) often 403 a plain client UA but let a browser UA through curl.
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const ACCEPT = 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*';
// Network-level failures worth a second try a moment later: resolver hiccups under load, resets, slow hosts.
const transient = (e) => /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|timeout|aborted|curl exit (6|7|28|35|52|56)\b/i.test(`${e?.message || e} ${e?.cause?.message || ''}`);

// ---- Feeds that have not changed ----
// Most polls bring back the feed that the poll before brought: some 300 feeds a minute were downloaded, unpacked and
// parsed in full to find nothing new (a third of this server's CPU, and most of its download traffic). A poll with a
// `memo` (fetchRss keeps one per source) now does two cheaper things first:
//   1. it sends the ETag / Last-Modified the server gave last time, and a 304 answer ends the poll with no body;
//   2. a body that is byte for byte the one parsed last time is not parsed again.
// Either way the poll ends as UNCHANGED, which is exact: the same feed holds the same items, all of them seen already.
// A server that answers 304 when it should not would hide its news, so every CONDITIONAL_MS the feed is asked for in
// full, whatever it said before. Nothing is remembered until a body has been parsed successfully.
export const UNCHANGED = Symbol('unchanged feed');
const CONDITIONAL_MS = 6 * 3600_000;
const feedMemo = new Map(); // source id -> { etag, modified, hash, fullAt }: one small entry per source
export const feedSkips = { notModified: 0, sameBody: 0, full: 0 };
const validators = (memo) => (memo?.hash && Date.now() - memo.fullAt < CONDITIONAL_MS
  ? { ...(memo.etag ? { 'If-None-Match': memo.etag } : {}), ...(memo.modified ? { 'If-Modified-Since': memo.modified } : {}) } : {});

async function fetchOnce(url, timeoutMs, signal, memo) {
  await assertPublicUrl(url); // outside the try: a refused address must not fall through to curl
  try {
    signal?.throwIfAborted();
    const cond = validators(memo);
    const res = await fetchPublic(url, { headers: { 'User-Agent': config.userAgent, Accept: ACCEPT, ...cond }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    if (res.status === 304 && Object.keys(cond).length) { await res.body?.cancel().catch(() => {}); return UNCHANGED; }
    if (memo && res.ok) memo.seen = { etag: String(res.headers.get('etag') || '').slice(0, 300), modified: String(res.headers.get('last-modified') || '').slice(0, 60) };
    if ([401, 403, 406, 429, 503].includes(res.status)) {
      // Probably a bot shield: one more go through curl with a browser UA before giving up.
      await res.body?.cancel().catch(() => {});
      try { return await curlText(url, timeoutMs, BROWSER_UA, signal); } catch { signal?.throwIfAborted(); throw new Error(`HTTP ${res.status}`); }
    }
    if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
    return await readDecoded(res);
  } catch (e) {
    // Some hosts (notably Iranian and Venezuelan state media) refuse Node's TLS handshake but accept curl's.
    signal?.throwIfAborted();
    if (isRefused(e)) throw e; // a refused address must not be retried through curl either
    if (!/fetch failed|ECONNRESET|EPROTO|certificate|TLS|SSL/i.test(String(e.message) + String(e.cause?.message || ''))) throw e;
    return curlText(url, timeoutMs, config.userAgent, signal);
  }
}

// With a `memo` (see "Feeds that have not changed") the answer can be UNCHANGED instead of the text; `memo.next` is
// then what to remember once the text has been parsed.
export async function fetchFeedText(url, { timeoutMs = 20_000, signal, memo } = {}) {
  let text;
  if (memo) memo.seen = null; // validators only ever come from the answer of this poll
  try { text = await fetchOnce(url, timeoutMs, signal, memo); }
  catch (e) {
    signal?.throwIfAborted();
    if (isRefused(e) || !transient(e)) throw e;
    await sleep(1500 + Math.random() * 2000);
    text = await fetchOnce(url, timeoutMs, signal, memo);
  }
  if (text === UNCHANGED) { feedSkips.notModified++; return UNCHANGED; }
  text = text.replace(/^﻿/, '');
  const start = text.search(/<\?xml|<rss|<feed|<rdf:RDF/i);
  if (start < 0 && /^\s*<!doctype html|<html/i.test(text)) throw new Error('not a feed: server returned an HTML page');
  if (start > 0) text = text.slice(start);
  if (memo) {
    const hash = sha1(text);
    memo.next = { etag: memo.seen?.etag || '', modified: memo.seen?.modified || '', hash, fullAt: Date.now() };
    if (hash === memo.hash) { feedSkips.sameBody++; return UNCHANGED; }
    feedSkips.full++;
  }
  return text;
}

// rss-parser hands back objects for some malformed fields ({ _: 'text', $: {...} }); flatten them to strings.
const txt = (v) => v == null ? '' : typeof v === 'object' ? String(v._ ?? v['#text'] ?? v.$t ?? (Array.isArray(v) ? v[0] : '') ?? '') : String(v);

export async function parseFeed(url, opts = {}) {
  const text = await fetchFeedText(url, opts);
  if (text === UNCHANGED) return UNCHANGED; // only with opts.memo
  try { return await parser.parseString(text); }
  catch (e1) {
    // Repair bare ampersands / stray control chars and retry with the tolerant parser.
    const fixed = text.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
    try { return await parser.parseString(fixed); }
    catch { try { return await looseParser.parseString(fixed); } catch { throw e1; } }
  }
}

export async function fetchRss(source, { signal } = {}) {
  // The wide net is full of slow small sites: give tier 3/4 more time than the wires.
  const memo = { ...feedMemo.get(source.id) };
  const feed = await parseFeed(source.url, { signal, timeoutMs: (source.tier || 1) >= 3 ? 35_000 : 20_000, memo });
  // Parsed (now, or this very body before): remember it. A 304 leaves the memo alone, so its age keeps counting.
  if (memo.next) feedMemo.set(source.id, memo.next);
  if (feed === UNCHANGED) return Object.assign([], { unchanged: true });
  const out = [];
  for (const it of (feed.items || []).slice(0, MAX_ITEMS)) {
    // One item this code cannot read must not cost the feed's other items (the body is remembered above, so an
    // error here would skip the whole feed until its body changed).
    try {
    const title = clipText(stripHtml(clipText(txt(it.title), 4000)), MAX_TITLE);
    if (!title) continue;
    let url = clipUrl(txt(it.link)) || clipUrl(txt(it.guid)) || '';
    // Google News RSS wraps links; keep them (they redirect) but dedupe on title+source for those.
    const isGoogle = /news\.google\.com/.test(source.url);    // Google News "content" is just the title plus publisher name; it adds nothing and pollutes summaries.
    const text = isGoogle ? '' : clipText(stripHtml(txt(it.contentSnippet || it.content || it.summary || it.description)), 600);
    const ts = parseDate(it.isoDate, it.pubDate, it.published, it.updated) || new Date().toISOString();
    // Google News titles end with " - Publisher"
    let cleanTitle = title, publisher = '';
    if (isGoogle) cleanTitle = title.replace(/\s+-\s+([^-]{2,60})$/, (_m, p) => { publisher = p.trim(); return ''; });
    out.push({
      id: isGoogle ? sha1(`${source.id}|${cleanTitle.toLowerCase()}`) : itemId(source.id, url, cleanTitle),
      sourceId: source.id, source: source.name, trust: source.trust, lang: source.lang || '',
      title: cleanTitle, text, url, ts, ...(publisher ? { publisher } : {}),
    });
    } catch { /* skip this item */ }
  }
  return out;
}

// Public Telegram channels expose their last ~20 posts at https://t.me/s/<handle> as plain HTML.
export async function fetchTelegram(source, { signal } = {}) {
  const res = await fetchPublic(source.url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NewsMap/0.1)' }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000) });
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
  const html = await readText(res);
  const blocks = html.split('<div class="tgme_widget_message_wrap').slice(1);
  const out = [];
  for (const b of blocks) {
    const post = b.match(/data-post="([^"]+)"/)?.[1];
    const dt = b.match(/<time[^>]*datetime="([^"]+)"/)?.[1];
    const textHtml = b.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/)?.[1];
    if (!post || !textHtml) continue;
    const text = stripHtml(textHtml);
    if (text.length < 15) continue;
    const links = [...b.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) => m[1]).filter((u) => !/t\.me\//.test(u));
    const firstSentence = text.split(/(?<=[.!?])\s+/)[0];
    const title = (firstSentence.length >= 20 && firstSentence.length <= 220 ? firstSentence : clipText(text, 180)).trim();
    out.push({
      id: sha1(`tg|${post}`), sourceId: source.id, source: source.name, trust: source.trust, lang: source.lang || '',
      title, text: clipText(text, 600), url: clipUrl(links[0]) || `https://t.me/${String(post).slice(0, 200)}`, ts: parseDate(dt) || new Date().toISOString(),
    });
  }
  return out;
}

export async function fetchUsgs(source, { signal } = {}) {
  const res = await fetchPublic(source.url, { headers: { 'User-Agent': config.userAgent }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000) });
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
  const gj = JSON.parse(await readText(res));
  const out = [];
  for (const f of gj.features || []) {
    const p = f.properties, [lon, lat] = f.geometry.coordinates;
    const mag = Number(p.mag);
    if (!(mag >= 5.0)) continue; // only quakes people actually care about
    const severity = mag >= 7 ? 5 : mag >= 6.3 ? 4 : mag >= 5.8 ? 3 : 2;
    const place = clipText(p.place || 'unknown location', 200);
    const title = `M${mag.toFixed(1)} earthquake ${place}${p.tsunami ? ' — tsunami advisory' : ''}`;
    out.push({
      id: sha1(`usgs|${f.id}`), sourceId: source.id, source: source.name, trust: 3, lang: 'en',
      title, text: `Magnitude ${mag.toFixed(1)}, depth ${Math.round(f.geometry.coordinates[2])} km. ${p.alert ? `PAGER alert: ${p.alert}.` : ''}`.trim(),
      url: clipUrl(p.url), ts: new Date(p.time).toISOString(),
      direct: { category: 'disaster', severity, score: 55 + severity * 9, place, country: '', precision: 'city', lat, lon, summary: `Magnitude ${mag.toFixed(1)} earthquake, ${place}, depth ${Math.round(f.geometry.coordinates[2])} km.` },
    });
  }
  return out;
}

export async function fetchGdacs(source, { signal } = {}) {
  const feed = await parseFeed(source.url, { signal });
  const out = [];
  for (const it of (feed.items || []).slice(0, MAX_ITEMS)) {
    const title = clipText(stripHtml(clipText(txt(it.title), 4000)), MAX_TITLE);
    const country = clipText(it.gdacsCountry || '', 120);
    const level = (it.alertLevel || title.match(/^(Green|Orange|Red)/i)?.[1] || 'Green').toLowerCase();
    if (level === 'green') continue; // only Orange/Red alerts are noteworthy
    let lat = Number(it.geoLat), lon = Number(it.geoLong);
    if ((!lat && !lon) && it.georssPoint) [lat, lon] = String(it.georssPoint).split(/\s+/).map(Number);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const severity = level === 'red' ? 5 : 3;
    const ts = parseDate(it.dateModified, it.isoDate, it.pubDate) || new Date().toISOString();
    out.push({
      id: sha1(`gdacs|${it.guid || it.link}|${level}`), sourceId: source.id, source: source.name, trust: 3, lang: 'en',
      title: title.replace(/\s+\d{2}\/\d{2}\/\d{4}.*$/, ''), text: clipText(stripHtml(it.contentSnippet || it.content || ''), 500), url: clipUrl(txt(it.link)), ts,
      direct: { category: 'disaster', severity, score: 60 + severity * 8, place: country, country, precision: 'region', lat, lon, summary: clipText(stripHtml(it.contentSnippet || it.content || ''), 300) },
    });
  }
  return out;
}

export const FETCHERS = { rss: fetchRss, telegram: fetchTelegram, usgs: fetchUsgs, gdacs: fetchGdacs };
