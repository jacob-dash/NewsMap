#!/usr/bin/env node
// Discovers public news Telegram channels from ranking directories, validates each one through its public
// t.me/s/<handle> preview, and writes data/discovered_telegram.json (loaded by the server as tier 4).
//
//   node scripts/discover-telegram.mjs             # full run
//   node scripts/discover-telegram.mjs --limit 50  # quick test
import fs from 'node:fs';
import path from 'node:path';
import { pLimit } from '../server/util.js';
import { CURATED } from '../server/sources.js';

const DATA = path.resolve('data');
const CACHE_FILE = path.join(DATA, 'telegram-cache.json');
const OUT_FILE = path.join(DATA, 'discovered_telegram.json');
const CACHE_DAYS = 7;
const args = process.argv.slice(2);
const LIMIT = Number(args[args.indexOf('--limit') + 1]) || Infinity;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const BAD_HANDLE = /bot$|^(joinchat|addstickers|share|iv|proxy|socks|login|telegram|telemetrio|tgstat)/i;

let cache = {};
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch {}

// The directory sites fingerprint Node's TLS stack and answer 403; curl gets through, so fetch through it.
import { execFile } from 'node:child_process';
function get(url) {
  return new Promise((resolve, reject) => {
    execFile('curl', ['-sL', '--max-time', '30', '--compressed', '-A', UA, '-H', 'Accept-Language: en', '-w', '\n%{http_code}', url], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(new Error(`curl: ${err.message.split('\n')[0]}`));
      const i = stdout.lastIndexOf('\n'); const code = Number(stdout.slice(i + 1)); const body = stdout.slice(0, i);
      if (code !== 200) return reject(new Error(`HTTP ${code}`));
      resolve(body);
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Directory scrapers: each yields {handle, name, source, category} ----
const found = new Map();
const add = (handle, meta) => { handle = handle.replace(/^@/, ''); if (!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(handle) || BAD_HANDLE.test(handle)) return; const k = handle.toLowerCase(); if (!found.has(k)) found.set(k, { handle, ...meta }); };

async function scrapeTelegramRankings() {
  const cats = ['news', 'world-news', 'local-news', 'politics', 'war-conflict'];
  for (const cat of cats) {
    for (let page = 1; page <= 40; page++) {
      const url = `https://telegramrankings.com/best/${cat}-telegram-channels${page > 1 ? `/page/${page}` : ''}`;
      let html; try { html = await get(url); } catch (e) { console.log(`  TR ${cat} p${page}: ${e.message}`); break; }
      let n = 0;
      for (const m of html.matchAll(/<a class="cr-cat-row__name" href="\/channel\/([^"]+)">([^<]*)<\/a>/g)) { add(m[1], { name: m[2].trim(), source: 'telegramrankings', category: cat }); n++; }
      if (!n) break;
      await sleep(400);
    }
    console.log(`telegramrankings/${cat}: ${found.size} total so far`);
  }
}

async function scrapeTgstat() {
  const hosts = ['tgstat.com', 'tgstat.ru', 'uk.tgstat.com', 'ir.tgstat.com', 'uz.tgstat.com', 'et.tgstat.com', 'by.tgstat.com', 'kz.tgstat.com', 'in.tgstat.com', 'id.tgstat.com', 'tr.tgstat.com', 'ar.tgstat.com', 'de.tgstat.com', 'fr.tgstat.com', 'es.tgstat.com', 'it.tgstat.com', 'br.tgstat.com', 'ge.tgstat.com', 'am.tgstat.com', 'az.tgstat.com', 'kg.tgstat.com', 'tj.tgstat.com', 'md.tgstat.com', 'pl.tgstat.com', 'il.tgstat.com', 'ng.tgstat.com', 'ke.tgstat.com', 'za.tgstat.com', 'pk.tgstat.com', 'bd.tgstat.com', 'my.tgstat.com', 'th.tgstat.com', 'vn.tgstat.com', 'ph.tgstat.com', 'kr.tgstat.com', 'jp.tgstat.com', 'cn.tgstat.com', 'mx.tgstat.com', 'ca.tgstat.com', 'au.tgstat.com', 'gb.tgstat.com', 'us.tgstat.com', 'nl.tgstat.com', 'se.tgstat.com', 'ro.tgstat.com', 'cz.tgstat.com', 'gr.tgstat.com', 'pt.tgstat.com', 'eg.tgstat.com', 'sa.tgstat.com', 'ae.tgstat.com', 'iq.tgstat.com', 'sy.tgstat.com', 'lb.tgstat.com', 'ma.tgstat.com', 'dz.tgstat.com', 'tn.tgstat.com', 'ye.tgstat.com', 'af.tgstat.com', 'mn.tgstat.com', 'lk.tgstat.com', 'np.tgstat.com', 'mm.tgstat.com', 'ua.tgstat.com', 'lv.tgstat.com', 'lt.tgstat.com', 'ee.tgstat.com', 'fi.tgstat.com', 'no.tgstat.com', 'dk.tgstat.com', 'hu.tgstat.com', 'bg.tgstat.com', 'rs.tgstat.com', 'hr.tgstat.com', 'sk.tgstat.com', 'at.tgstat.com', 'ch.tgstat.com', 'be.tgstat.com', 'ie.tgstat.com', 'ar.tgstat.com', 'cl.tgstat.com', 'co.tgstat.com', 'pe.tgstat.com', 've.tgstat.com', 'cu.tgstat.com'];
  for (const host of hosts) {
    let total = 0;
    for (let page = 1; page <= 15; page++) {
      const url = `https://${host}/news${page > 1 ? `?page=${page}` : ''}`;
      let html; try { html = await get(url); } catch (e) { if (page === 1) console.log(`  tgstat ${host}: ${e.message}`); break; }
      let n = 0;
      for (const m of html.matchAll(/href="https?:\/\/[a-z.]*tgstat\.(?:com|ru)\/channel\/@([A-Za-z0-9_]+)"[^>]*>\s*<div class="row">\s*<div class="col">\s*<div>\s*<div class="font-16 text-dark text-truncate">([^<]*)<\/div>/g)) { add(m[1], { name: m[2].trim(), source: `tgstat:${host}`, category: 'news' }); n++; total++; }
      if (!n) { for (const m of html.matchAll(/\/channel\/@([A-Za-z0-9_]+)/g)) { add(m[1], { name: m[1], source: `tgstat:${host}`, category: 'news' }); n++; total++; } }
      if (!n) break;
      await sleep(600);
    }
    if (total) console.log(`tgstat ${host}: ${total} rows → ${found.size} total`);
  }
}

async function scrapeTelemetr() {
  for (let page = 1; page <= 40; page++) {
    const url = `https://telemetr.io/en/catalog/global/news-and-media${page > 1 ? `?page=${page}` : ''}`;
    let html; try { html = await get(url); } catch (e) { console.log(`  telemetr p${page}: ${e.message}`); break; }
    let n = 0;
    for (const m of html.matchAll(/href="\/en\/channels\/\d+-([A-Za-z0-9_]+)">([^<]*)<\/a>/g)) { add(m[1], { name: m[2].trim(), source: 'telemetr', category: 'news-and-media' }); n++; }
    if (!n) break;
    await sleep(600);
  }
  console.log(`telemetr: ${found.size} total so far`);
}

// ---- Validation through the public preview page ----
async function validate(handle) {
  const html = await get(`https://t.me/s/${handle}`);
  const blocks = html.split('<div class="tgme_widget_message_wrap').slice(1);
  if (blocks.length < 3) throw new Error(`only ${blocks.length} public posts`);
  const times = blocks.map((b) => Date.parse(b.match(/<time[^>]*datetime="([^"]+)"/)?.[1] || '')).filter((n) => !Number.isNaN(n));
  const newest = times.length ? Math.max(...times) : 0;
  if (!newest || Date.now() - newest > 3 * 86400_000) throw new Error(`stale (${newest ? new Date(newest).toISOString().slice(0, 10) : 'no dates'})`);
  const span = Math.max(...times) - Math.min(...times);
  const postsPerDay = span > 0 ? (times.length / (span / 86400_000)) : times.length;
  const title = (html.match(/<div class="tgme_channel_info_header_title"[^>]*>\s*<span[^>]*>([^<]*)<\/span>/) || html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] || handle;
  const subs = (html.match(/<div class="tgme_channel_info_counter"><span class="counter_value">([^<]*)<\/span><span class="counter_type">subscribers/) || [])[1] || '';
  const textLen = blocks.map((b) => (b.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/)?.[1] || '').replace(/<[^>]+>/g, '').length);
  const withText = textLen.filter((l) => l >= 25).length;
  if (withText < 3) throw new Error('posts are mostly media without text');
  return { title: title.replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim().slice(0, 80), subs, newest: new Date(newest).toISOString(), postsPerDay: Math.round(postsPerDay * 10) / 10 };
}

// ---- Main ----
console.log('scraping directories…');
await scrapeTelegramRankings();
await scrapeTelemetr();
await scrapeTgstat();
const curated = new Set(CURATED.filter((s) => s.type === 'telegram').map((s) => s.handle.toLowerCase()));
const list = [...found.values()].filter((c) => !curated.has(c.handle.toLowerCase())).slice(0, LIMIT);
console.log(`\nvalidating ${list.length} channels…`);
const limit = pLimit(6);
const out = [];
let done = 0;
const fresh = (c) => c && Date.now() - Date.parse(c.checkedAt) < CACHE_DAYS * 86400_000;
await Promise.all(list.map((c) => limit(async () => {
  const k = c.handle.toLowerCase();
  let rec = cache[k];
  if (!fresh(rec)) {
    rec = { checkedAt: new Date().toISOString() };
    try { rec.ok = await validate(c.handle); } catch (e) { rec.error = String(e.message).slice(0, 120); }
    cache[k] = rec;
    await sleep(150);
  }
  if (rec.ok) out.push({ id: `tg:${c.handle}`, name: `${rec.ok.title || c.name} (TG)`, type: 'telegram', handle: c.handle, url: `https://t.me/s/${c.handle}`, tier: 4, trust: 1, country: '', lang: '', subs: rec.ok.subs, postsPerDay: rec.ok.postsPerDay, category: c.category, via: c.source });
  done++;
  if (done % 50 === 0) { console.log(`${done}/${list.length} validated · ${out.length} ok`); fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); }
})));
fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
out.sort((a, b) => (b.postsPerDay || 0) - (a.postsPerDay || 0));
fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 1));
const errs = {}; for (const c of list) { const e = cache[c.handle.toLowerCase()]?.error; if (e) errs[e.replace(/\(.*\)|\d+/g, '').trim()] = (errs[e.replace(/\(.*\)|\d+/g, '').trim()] || 0) + 1; }
console.log(`\nwrote ${out.length} channels to ${OUT_FILE}`);
console.log('rejections:', errs);
