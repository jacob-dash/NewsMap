// Fetchers turn a source into a list of normalised items:
// { id, sourceId, source, trust, title, text, url, ts (ISO), lang, geo?: {lat, lon, place, country, precision}, direct?: {...} }
// `direct` means the source itself is structured enough to become an event without Claude (USGS, GDACS).
import Parser from 'rss-parser';
import { execFile } from 'node:child_process';
import { config } from '../config.js';
import { sha1, canonicalUrl, stripHtml } from '../util.js';
import { readText, assertPublicUrl, fetchPublic, isRefused } from './network.js';

const parser = new Parser({
  timeout: 20_000,
  headers: { 'User-Agent': config.userAgent, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
  customFields: { item: [['geo:lat', 'geoLat'], ['geo:long', 'geoLong'], ['georss:point', 'georssPoint'], ['gdacs:alertlevel', 'alertLevel'], ['gdacs:eventtype', 'eventType'], ['gdacs:country', 'gdacsCountry'], ['gdacs:datemodified', 'dateModified']] },
});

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchOnce(url, timeoutMs, signal) {
  await assertPublicUrl(url); // outside the try: a refused address must not fall through to curl
  try {
    signal?.throwIfAborted();
    const res = await fetchPublic(url, { headers: { 'User-Agent': config.userAgent, Accept: ACCEPT }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    if ([401, 403, 406, 429, 503].includes(res.status)) {
      // Probably a bot shield: one more go through curl with a browser UA before giving up.
      await res.body?.cancel().catch(() => {});
      try { return await curlText(url, timeoutMs, BROWSER_UA, signal); } catch { signal?.throwIfAborted(); throw new Error(`HTTP ${res.status}`); }
    }
    if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
    return await readText(res);
  } catch (e) {
    // Some hosts (notably Iranian and Venezuelan state media) refuse Node's TLS handshake but accept curl's.
    signal?.throwIfAborted();
    if (isRefused(e)) throw e; // a refused address must not be retried through curl either
    if (!/fetch failed|ECONNRESET|EPROTO|certificate|TLS|SSL/i.test(String(e.message) + String(e.cause?.message || ''))) throw e;
    return curlText(url, timeoutMs, config.userAgent, signal);
  }
}

export async function fetchFeedText(url, { timeoutMs = 20_000, signal } = {}) {
  let text;
  try { text = await fetchOnce(url, timeoutMs, signal); }
  catch (e) {
    signal?.throwIfAborted();
    if (isRefused(e) || !transient(e)) throw e;
    await sleep(1500 + Math.random() * 2000);
    text = await fetchOnce(url, timeoutMs, signal);
  }
  text = text.replace(/^﻿/, '');
  const start = text.search(/<\?xml|<rss|<feed|<rdf:RDF/i);
  if (start < 0 && /^\s*<!doctype html|<html/i.test(text)) throw new Error('not a feed: server returned an HTML page');
  if (start > 0) text = text.slice(start);
  return text;
}

// rss-parser hands back objects for some malformed fields ({ _: 'text', $: {...} }); flatten them to strings.
const txt = (v) => v == null ? '' : typeof v === 'object' ? String(v._ ?? v['#text'] ?? v.$t ?? (Array.isArray(v) ? v[0] : '') ?? '') : String(v);

export async function parseFeed(url, opts = {}) {
  const text = await fetchFeedText(url, opts);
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
  const feed = await parseFeed(source.url, { signal, timeoutMs: (source.tier || 1) >= 3 ? 35_000 : 20_000 });
  const out = [];
  for (const it of feed.items || []) {
    const title = stripHtml(txt(it.title));
    if (!title) continue;
    let url = txt(it.link) || txt(it.guid) || '';
    // Google News RSS wraps links; keep them (they redirect) but dedupe on title+source for those.
    const isGoogle = /news\.google\.com/.test(source.url);    // Google News "content" is just the title plus publisher name; it adds nothing and pollutes summaries.
    const text = isGoogle ? '' : stripHtml(txt(it.contentSnippet || it.content || it.summary || it.description)).slice(0, 600);
    const ts = parseDate(it.isoDate, it.pubDate, it.published, it.updated) || new Date().toISOString();
    // Google News titles end with " - Publisher"
    let cleanTitle = title;
    if (isGoogle) cleanTitle = title.replace(/\s+-\s+[^-]{2,60}$/, '');
    out.push({
      id: isGoogle ? sha1(`${source.id}|${cleanTitle.toLowerCase()}`) : itemId(source.id, url, cleanTitle),
      sourceId: source.id, source: source.name, trust: source.trust, lang: source.lang || '',
      title: cleanTitle, text, url, ts,
    });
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
    const title = (firstSentence.length >= 20 && firstSentence.length <= 220 ? firstSentence : text.slice(0, 180)).trim();
    out.push({
      id: sha1(`tg|${post}`), sourceId: source.id, source: source.name, trust: source.trust, lang: source.lang || '',
      title, text: text.slice(0, 600), url: links[0] || `https://t.me/${post}`, ts: parseDate(dt) || new Date().toISOString(),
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
    const place = p.place || 'unknown location';
    const title = `M${mag.toFixed(1)} earthquake ${place}${p.tsunami ? ' — tsunami advisory' : ''}`;
    out.push({
      id: sha1(`usgs|${f.id}`), sourceId: source.id, source: source.name, trust: 3, lang: 'en',
      title, text: `Magnitude ${mag.toFixed(1)}, depth ${Math.round(f.geometry.coordinates[2])} km. ${p.alert ? `PAGER alert: ${p.alert}.` : ''}`.trim(),
      url: p.url, ts: new Date(p.time).toISOString(),
      direct: { category: 'disaster', severity, score: 55 + severity * 9, place, country: '', precision: 'city', lat, lon, summary: `Magnitude ${mag.toFixed(1)} earthquake, ${place}, depth ${Math.round(f.geometry.coordinates[2])} km.` },
    });
  }
  return out;
}

export async function fetchGdacs(source, { signal } = {}) {
  const feed = await parseFeed(source.url, { signal });
  const out = [];
  for (const it of feed.items || []) {
    const title = stripHtml(it.title);
    const level = (it.alertLevel || title.match(/^(Green|Orange|Red)/i)?.[1] || 'Green').toLowerCase();
    if (level === 'green') continue; // only Orange/Red alerts are noteworthy
    let lat = Number(it.geoLat), lon = Number(it.geoLong);
    if ((!lat && !lon) && it.georssPoint) [lat, lon] = String(it.georssPoint).split(/\s+/).map(Number);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const severity = level === 'red' ? 5 : 3;
    const ts = parseDate(it.dateModified, it.isoDate, it.pubDate) || new Date().toISOString();
    out.push({
      id: sha1(`gdacs|${it.guid || it.link}|${level}`), sourceId: source.id, source: source.name, trust: 3, lang: 'en',
      title: title.replace(/\s+\d{2}\/\d{2}\/\d{4}.*$/, ''), text: stripHtml(it.contentSnippet || it.content || '').slice(0, 500), url: it.link, ts,
      direct: { category: 'disaster', severity, score: 60 + severity * 8, place: it.gdacsCountry || '', country: it.gdacsCountry || '', precision: 'region', lat, lon, summary: stripHtml(it.contentSnippet || it.content || '').slice(0, 300) },
    });
  }
  return out;
}

export const FETCHERS = { rss: fetchRss, telegram: fetchTelegram, usgs: fetchUsgs, gdacs: fetchGdacs };
