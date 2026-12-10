/* global document -- used inside page.evaluate, which runs in the browser */
// Figure releases from a MyFigureCollection profile. The username is set on the admin page (MFC_USER in .env) and the
// public collection is read twice a day. MFC sits behind a browser check that refuses plain HTTP clients and headless
// browsers, so the read drives the Edge that ships with Windows in a real window parked off-screen for a few seconds.
// Only what a signed-out visitor sees is read: items MFC hides from guests are missing here.
// Kept in data/figures.json. No Claude tokens.
import { execFile } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { config } from './config.js';
import { persistEnv } from './settings.js';

// kv row 'doc:figures.json' in PostgreSQL (data/figures.json until 2026-12-09). The scrape worker (inWorker) loads this
// module again; only the main thread waits for the database.
const DOC = 'figures.json';
const db = isMainThread ? await import('./pg/ready.js') : null;
const SITE = 'https://myfigurecollection.net';
const IMG = 'https://static.myfigurecollection.net/';
let saved = null; // { user, fetchedAt, items, details: { [itemId]: { v, releases, offers, at } }, resale: { [itemId]: { at, price, buy, gcode, stock } }, fx }
try { saved = db ? db.readDoc(DOC) : null; } catch { /* nothing yet */ }
let lastError = null, lastTry = 0, running = null;
const save = () => db.writeDoc(DOC, saved);

export const validUser = (u) => typeof u === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(u);

// "2027-03-00", "2027-03" and MFC's "2027-00" mean the month or the year; anything else is treated as unannounced.
export function releaseOf(v) {
  const m = String(v || '').trim().match(/^(\d{4})(?:[-/.](\d{1,2}))?(?:[-/.](\d{1,2}))?/);
  if (!m) return '';
  const mm = Number(m[2] || 0), dd = Number(m[3] || 0);
  return `${m[1]}${mm >= 1 && mm <= 12 ? `-${String(mm).padStart(2, '0')}${dd >= 1 && dd <= 31 ? `-${String(dd).padStart(2, '0')}` : ''}` : ''}`;
}

// ---- Prices ----
// An item page lists every release with its retail price ("07/28/2014 as Standard (Japan)\n8,800 JPY (USD) • barcode"),
// and sometimes a partner shop's current offer ("AmiAmi Available | 7,680 JPY (13% OFF)"). MFC has no resale prices.
const money = (v) => { const n = Number(String(v).replace(/,/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };
export function parseReleases(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/(\d{2}\/\d{2}\/\d{4}|\d{2}\/\d{4}|\d{4})\s+as\s+([^\n]*?)\s*\n\s*([\d,.]+)\s*(JPY|USD|EUR|CNY|GBP|KRW|TWD|HKD)(?:[^\n]*?\b(\d{12,13})\b)?/g)) {
    const d = m[1].split('/'), date = d.length === 3 ? `${d[2]}-${d[0]}-${d[1]}` : d.length === 2 ? `${d[1]}-${d[0]}` : d[0];
    const amount = money(m[3]); if (amount) out.push({ date, kind: m[2].trim().slice(0, 60), amount, currency: m[4], ...(m[5] ? { jan: m[5] } : {}) });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
export function parseOffer(text) {
  const m = String(text || '').replace(/\s+/g, ' ').match(/^(.{2,40}?)\s+(Available|Pre-?order|Back-?order|In stock|Sold out|Out of stock)?\s*\|?\s*([\d,.]+)\s*(JPY|USD|EUR|CNY|GBP)/i);
  if (!m) return null;
  const amount = money(m[3]); if (!amount || /sold out|out of stock/i.test(m[2] || '')) return null;
  return { shop: m[1].replace(/\s*\(MFC Partner\)/i, '').replace(/[|:]\s*$/, '').trim(), state: (m[2] || '').toLowerCase(), amount, currency: m[4].toUpperCase() };
}
// Exchange rates against the dollar, once a day, from the European Central Bank's reference rates (keyless).
async function refreshRates() {
  if (saved?.fx && Date.now() - Date.parse(saved.fx.at) < 20 * 3600_000) return;
  for (const url of ['https://api.frankfurter.dev/v1/latest?base=USD', 'https://api.frankfurter.app/latest?from=USD']) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': config.userAgent, Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
      const j = await r.json();
      if (r.ok && j?.rates?.JPY) { saved.fx = { at: new Date().toISOString(), rates: { USD: 1, ...j.rates } }; return; }
    } catch { /* try the next address */ }
  }
  console.warn('[figures] exchange rates could not be fetched; prices show in their own currency only');
}

// ---- Pre-owned prices ----
// MFC has no resale prices and no shop publishes an API for them. AmiAmi's own site search answers plain HTTP by
// barcode, with the price of its pre-owned copy and what it pays to buy one back. Unofficial, so every failure is quiet.
const AMIAMI = 'https://api.amiami.com/api/v1.0/items';
const RESALE_DAYS = 2;
// The cheapest pre-owned listing carrying one of the figure's barcodes; in-stock copies win over sold-out ones.
export function pickResale(rows, jans) {
  const hits = (Array.isArray(rows) ? rows : []).filter((r) => jans.includes(String(r?.jancode || '')) && /-R\d*$/.test(String(r?.gcode || '')) && money(r.min_price));
  if (!hits.length) return null;
  const stocked = (r) => (Number(r.instock_flg) === 1 ? 0 : 1);
  const best = hits.sort((a, b) => stocked(a) - stocked(b) || a.min_price - b.min_price)[0];
  return { price: Number(best.min_price), buy: money(best.buy_price), currency: 'JPY', gcode: String(best.gcode).slice(0, 40), stock: Number(best.instock_flg) === 1 };
}
// AmiAmi's front door refuses Node's own HTTP client but lets curl through, the same quirk some news feeds have.
function amiami(jan) {
  const url = `${AMIAMI}?${new URLSearchParams({ pagemax: '20', lang: 'eng', s_keywords: jan, s_st_condition_flg: '1' })}`;
  const args = ['-s', '--proto', '=https', '--max-time', '15', '--compressed', '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', '-H', 'X-User-Key: amiami_dev', '-H', 'Origin: https://www.amiami.com', '-H', 'Referer: https://www.amiami.com/', '-H', 'Accept: application/json', url];
  return new Promise((resolve, reject) => {
    execFile('curl', args, { maxBuffer: 4 * 1024 * 1024, timeout: 25_000, killSignal: 'SIGKILL' }, (err, stdout) => {
      if (err) return reject(new Error(`curl exit ${err.code ?? '?'}`));
      let j; try { j = JSON.parse(stdout); } catch { return reject(new Error('AmiAmi did not answer with JSON')); }
      if (!j?.RSuccess) return reject(new Error('AmiAmi refused the search'));
      resolve(j.items || []);
    });
  });
}
async function refreshResale() {
  const old = saved.resale || {}, next = {}; let asked = 0, failed = 0;
  for (const id of [...new Set(saved.items.map((f) => f.id))]) {
    const had = old[id], jans = [...new Set((saved.details?.[id]?.releases || []).map((r) => r.jan).filter(Boolean))].slice(-3);
    if (!jans.length) continue;
    if ((had && Date.now() - Date.parse(had.at) < RESALE_DAYS * 86400_000) || failed >= 3 || asked >= 200) { if (had) next[id] = had; continue; }
    try {
      const rows = [];
      for (const jan of jans) { rows.push(...await amiami(jan)); asked++; await new Promise((r) => setTimeout(r, 700)); }
      next[id] = { at: new Date().toISOString(), ...(pickResale(rows, jans) || {}) };
    } catch (e) { failed++; if (had) next[id] = had; await new Promise((r) => setTimeout(r, 2000)); if (failed === 3) console.warn(`[figures] pre-owned prices stopped early: ${e.message}`); }
  }
  saved.resale = failed >= 3 && !Object.keys(next).length ? null : next;
  return { asked, found: Object.values(next).filter((r) => r.price).length };
}

// ---- Second-hand shops that need a real browser ----
// Suruga-ya and Mandarake refuse plain HTTP clients, so they are read in the same off-screen Edge as the profile.
// Suruga-ya searches by barcode. Mandarake does not, so it is searched with the Japanese name Suruga-ya gave and a
// listing only counts when every word of that name is in its title.
const MARKET_DAYS = 3;
const flat = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
export function parseSuruga(row) {
  const id = String(row?.href || '').match(/\/product\/detail\/([A-Za-z0-9]+)/)?.[1], text = String(row?.price || '').replace(/\s+/g, ' ');
  if (!id) return null;
  const used = money(text.match(/中古[：:]\s*[￥¥]([\d,]+)/)?.[1]), market = money(text.match(/マケプレ\s*[￥¥]([\d,]+)/)?.[1]);
  // A lone marketplace seller sometimes asks many times the list price; that is a wish, not a market price.
  const list = money(text.match(/定価[：:]\s*[￥¥]([\d,]+)/)?.[1]), lone = !used && market && list && market > list * 8;
  const price = lone ? Infinity : Math.min(used || Infinity, market || Infinity);
  return { title: String(row.title || '').trim().slice(0, 200), url: `https://www.suruga-ya.jp/product/detail/${id}`, price: Number.isFinite(price) ? price : null };
}
// "湊智花～うさぎさんVer.～ 「ロウきゅーぶ!SS」 1/7 PVC製塗装済み完成品" with scale 1/7 gives ["湊智花", "うさぎさんver.", "ロウきゅーぶ!ss", "1/7"].
// The series is part of it: a bare name and scale also matches model kits of the warship a character is named after.
export function mandarakeWords(surugaTitle, scale) {
  const title = String(surugaTitle || '').normalize('NFKC'), clean = (s) => s.replace(/[~〜[\]()【】<>]/g, ' ').split(/\s+/).map((w) => w.toLowerCase()).filter((w) => w.length >= 2);
  const series = clean(title.match(/「([^」]+)」/)?.[1] || '')[0], words = clean(title.split('「')[0]).slice(0, 4);
  if (!words.length || !series) return null;
  words.push(series);
  return scale ? [...words, scale] : words;
}
export function pickMandarake(rows, words) {
  const hits = (Array.isArray(rows) ? rows : []).map((r) => ({ id: String(r?.href || '').match(/itemCode=(\d+)/)?.[1], title: flat(r?.title), price: money((String(r?.price || '').match(/税込\s*([\d,]+)/) || String(r?.price || '').match(/([\d,]+)/))?.[1]), stock: !r?.sold }))
    .filter((r) => r.id && r.price && words.every((w) => (/^1\/\d+$/.test(w) ? new RegExp(`(?<!\\d)${w}(?!\\d)`).test(r.title) : r.title.includes(flat(w)))));
  if (!hits.length) return null;
  const best = hits.sort((a, b) => Number(b.stock) - Number(a.stock) || a.price - b.price)[0];
  return { price: best.price, stock: best.stock, url: `https://order.mandarake.co.jp/order/detailPage/item?itemCode=${best.id}` };
}
// The browser reads run in a worker thread that exits when they are done. playwright-core is two bundles of over 3 MB
// each; imported into the server they stayed in its heap for good (about 13 MB of source plus the compiled code) for
// a read that happens twice a day. The worker's console lines are passed back to the server's log.
function inWorker(fn, ...args) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { fn, args } });
    let done = false;
    w.on('message', (m) => {
      if (m.log) { console[m.log[0]](m.log[1]); return; }
      done = true;
      if (m.error) reject(Object.assign(new Error(m.error), m.status ? { status: m.status } : {})); else resolve(m.result);
    });
    w.once('error', (e) => { done = true; reject(e); });
    w.once('exit', (code) => { if (!done) reject(new Error(`the browser read stopped (exit ${code})`)); });
  });
}
async function launchEdge() {
  let chromium;
  try { ({ chromium } = await import('playwright-core')); } catch { throw new Error('playwright-core is not installed (npm install)'); }
  try { return await chromium.launch({ channel: 'msedge', headless: false, args: ['--disable-blink-features=AutomationControlled', '--window-position=-2400,-2400', '--window-size=1280,900', '--no-first-run', '--no-default-browser-check', '--mute-audio'] }); }
  catch (e) { throw new Error(`Microsoft Edge could not be started: ${String(e.message).split('\n')[0]}`); }
}
// todo: [{ id, jans, scale }]. Returns { [id]: { at, suruga, mandarake } } for the figures it got through.
async function scrapeShops(todo) {
  const out = {}; if (!todo.length) return out;
  const browser = await launchEdge();
  try {
    const page = await (await browser.newContext({ locale: 'ja-JP' })).newPage();
    const open = async (url) => {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      for (let i = 0; i < 16; i++) { if (!/Security check|Just a moment|Attention Required|しばらくお待ちください/i.test(await page.title())) return; await page.waitForTimeout(1500); }
      throw new Error('a shop kept showing its security check');
    };
    const pause = () => page.waitForTimeout(900); // unhurried: these are other people's sites
    await open('https://order.mandarake.co.jp/order/?lang=ja').catch(() => {}); // the first visit sets the cookie its search wants
    let failed = 0;
    for (const f of todo) {
      if (failed >= 4) break;
      try {
        let suruga = null;
        for (const jan of f.jans) {
          await open(`https://www.suruga-ya.jp/search?category=&search_word=${jan}`);
          const row = await page.evaluate(() => { const it = document.querySelector('.item_box .item, .item'); return it ? { title: it.querySelector('.title')?.innerText || '', href: it.querySelector('a[href*="/product/detail/"]')?.getAttribute('href') || '', price: it.querySelector('.item_price')?.innerText || '' } : null; });
          await pause();
          suruga = parseSuruga(row); if (suruga) break;
        }
        let mandarake = null; const words = suruga && mandarakeWords(suruga.title, f.scale);
        if (words) {
          const list = `https://order.mandarake.co.jp/order/listPage/list?keyword=${encodeURIComponent(words.join(' '))}&lang=ja`;
          await open(list); if (!page.url().includes('/listPage/')) await open(list);
          const rows = await page.evaluate(() => [...document.querySelectorAll('.thumlarge .block[data-itemidx]')].slice(0, 30).map((b) => ({ title: b.querySelector('.title')?.innerText || '', href: b.querySelector('.title a')?.getAttribute('href') || '', price: b.querySelector('.price')?.innerText || '', sold: Boolean(b.querySelector('.soldout')) })));
          await pause();
          mandarake = pickMandarake(rows, words);
        }
        out[f.id] = { at: new Date().toISOString(), suruga, mandarake };
      } catch (e) { failed++; if (failed === 4) console.warn(`[figures] shop prices stopped early: ${String(e.message).split('\n')[0]}`); }
    }
    return out;
  } finally { await browser.close().catch(() => {}); }
}
async function refreshMarket() {
  const old = saved.market || {}, todo = [];
  for (const f of saved.items) {
    const had = old[f.id], jans = [...new Set((saved.details?.[f.id]?.releases || []).map((r) => r.jan).filter(Boolean))].slice(-2).reverse();
    if (!jans.length || todo.some((t) => t.id === f.id) || (had && Date.now() - Date.parse(had.at) < MARKET_DAYS * 86400_000) || todo.length >= 150) continue;
    todo.push({ id: f.id, jans, scale: f.scale });
  }
  const got = await inWorker('scrapeShops', todo);
  const ids = new Set(saved.items.map((f) => f.id));
  saved.market = Object.fromEntries(Object.entries({ ...old, ...got }).filter(([id]) => ids.has(id)));
  const all = Object.values(saved.market);
  return { asked: todo.length, suruga: all.filter((m) => m.suruga?.price).length, mandarake: all.filter((m) => m.mandarake?.price).length };
}

// ---- Reading the profile ----
// One row as scraped from a collection page grouped by release date, to the shape the page shows.
export function shapeScraped(row, status) {
  const id = String(row?.id || '').replace(/\D/g, ''), title = String(row?.title || '').trim();
  if (!id || !title) return null;
  const scale = title.match(/(?:^|\s-\s)(1\/\d{1,3})(?=\s|$)/)?.[1] || '';
  return { id, title: title.slice(0, 300), category: '', release: releaseOf(row.date), price: '', scale, status, shop: '', note: '', image: String(row.image || '').startsWith(IMG) ? String(row.image).slice(0, 300) : '' };
}
const listUrl = (user, status, page) => `${SITE}/?${new URLSearchParams({ mode: 'view', username: user, tab: 'collection', page: String(page), status: String(status), current: 'keywords', rootId: '-1', categoryId: '-1', output: '2', sort: 'category', groupBy: 'releaseDates', order: 'asc', _tb: 'user' })}`;

const DETAIL_DAYS = 7; // shop offers move; retail prices do not, so a week is plenty
async function scrapeProfile(user, details = {}) {
  const browser = await launchEdge();
  try {
    const page = await (await browser.newContext({ locale: 'en-US' })).newPage();
    const open = async (url) => {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      for (let i = 0; i < 24; i++) { const title = await page.title(); if (!/Security check|Just a moment/i.test(title)) return title; await page.waitForTimeout(1500); }
      throw new Error('MyFigureCollection kept showing its security check');
    };
    const profile = await open(`${SITE}/profile/${encodeURIComponent(user)}`);
    if (!profile.toLowerCase().includes(user.toLowerCase())) throw Object.assign(new Error(`There is no MyFigureCollection profile named ${user}`), { status: 404 });
    const items = [];
    for (const [code, status] of [[2, 'owned'], [1, 'ordered'], [0, 'wished']]) {
      for (let p = 1; p <= 15; p++) {
        const title = await open(listUrl(user, code, p));
        const rows = await page.evaluate(() => [...document.querySelectorAll('.item-group-by')].flatMap((g) => { const date = g.querySelector('h3')?.textContent.trim() || ''; return [...g.querySelectorAll('a[href^="/item/"]')].map((a) => ({ id: a.getAttribute('href'), title: a.querySelector('img')?.alt || '', image: a.querySelector('img')?.src || '', date })); }));
        for (const row of rows) { const f = shapeScraped(row, status); if (f && !items.some((x) => x.id === f.id && x.status === status)) items.push(f); }
        const m = title.match(/Page (\d+) of (\d+)/);
        if (!m || Number(m[1]) >= Number(m[2])) break;
      }
    }
    // Prices come from each item's own page: only those never read, or read more than a week ago, a bounded number per run.
    const fresh = {}; let read = 0;
    for (const id of [...new Set(items.map((f) => f.id))]) {
      const had = details[id];
      if (had?.v === 2 && Date.now() - Date.parse(had.at) < DETAIL_DAYS * 86400_000) { fresh[id] = had; continue; } // v2 keeps barcodes
      if (read >= 120) { if (had) fresh[id] = had; continue; }
      try {
        await open(`${SITE}/item/${id}`);
        const got = await page.evaluate(() => ({
          releases: [...document.querySelectorAll('.data-field')].find((d) => d.querySelector('.data-label')?.textContent.trim() === 'Releases')?.querySelector('.data-value')?.innerText || '',
          offers: [...document.querySelectorAll('.stamp')].filter((st) => st.querySelector('.item-is-available')).map((st) => `${st.querySelector('.stamp-anchor')?.innerText || ''} ${st.querySelector('.item-availability')?.innerText || ''}`.replace(/\s+/g, ' ').trim()).slice(0, 6),
        }));
        fresh[id] = { v: 2, releases: parseReleases(got.releases), offers: got.offers.map(parseOffer).filter(Boolean), at: new Date().toISOString() };
        read++;
        await page.waitForTimeout(600); // unhurried: this is someone else's site
      } catch (e) { if (had) fresh[id] = had; if (/security check/i.test(e.message)) break; }
    }
    return { items, details: fresh, read };
  } finally { await browser.close().catch(() => {}); }
}

export function refreshFigures() {
  if (running) return running;
  const user = config.mfc.user;
  if (!validUser(user)) return Promise.reject(Object.assign(new Error('Set a MyFigureCollection username first'), { status: 400 }));
  lastTry = Date.now();
  running = inWorker('scrapeProfile', user, saved?.user === user ? saved.details : {}).then(async ({ items, details, read }) => {
    if (user !== config.mfc.user) return getFigures(); // the username changed while this ran
    saved = { user, fetchedAt: new Date().toISOString(), items, details, resale: saved?.user === user ? saved.resale : {}, market: saved?.user === user ? saved.market : null, fx: saved?.fx || null };
    await refreshRates();
    const pre = await refreshResale().catch((e) => { console.warn(`[figures] pre-owned prices failed: ${e.message}`); return { asked: 0, found: 0 }; });
    await save().catch(() => {}); // the shop read below takes minutes; keep what is known so far
    const shops = await refreshMarket().catch((e) => { console.warn(`[figures] shop prices failed: ${e.message}`); return { asked: 0, suruga: 0, mandarake: 0 }; });
    lastError = null;
    await save().catch((e) => console.warn(`[figures] cannot save: ${e.message}`));
    console.log(`[figures] ${user}: ${items.length} figures, ${read} item pages read for prices, pre-owned prices: AmiAmi ${pre.found}, Suruga-ya ${shops.suruga}, Mandarake ${shops.mandarake} (${shops.asked} figures looked up in the shops)`);
    return getFigures();
  }).catch((e) => { lastError = e.message; console.warn(`[figures] refresh failed: ${e.message}`); throw e; }).finally(() => { running = null; });
  return running;
}
export async function setFigureUser(user) {
  const next = String(user || '').trim();
  if (next && !validUser(next)) throw Object.assign(new Error('That is not a MyFigureCollection username'), { status: 400 });
  await persistEnv({ MFC_USER: next || null });
  config.mfc.user = next; lastError = null;
  if (saved && saved.user !== next) { saved = null; await db.writeDoc(DOC, null).catch(() => {}); }
  if (next) refreshFigures().catch(() => {});
  return figuresStatus();
}

// ---- What the page and the admin panel read ----
export function getFigures() {
  // Each figure carries its latest retail price and, when MFC lists one, a shop's current offer.
  const rates = saved?.fx?.rates;
  const items = (saved?.items || []).map((f) => {
    const d = saved.details?.[f.id], last = d?.releases?.[d.releases.length - 1];
    // The cheapest shop offer, compared in dollars when the rates are known.
    const usd = (o) => (rates?.[o.currency] ? o.amount / rates[o.currency] : Infinity);
    const offer = (d?.offers || []).slice().sort((a, b) => usd(a) - usd(b))[0] || null;
    const r = saved.resale?.[f.id];
    // Every shop that lists a pre-owned copy, in stock first and cheapest first. All of them price in yen.
    const m = saved.market?.[f.id], shops = [];
    if (r?.price) shops.push({ shop: 'AmiAmi', amount: r.price, stock: Boolean(r.stock), url: `https://www.amiami.com/eng/detail/?gcode=${encodeURIComponent(r.gcode)}` });
    if (m?.suruga?.price) shops.push({ shop: 'Suruga-ya', amount: m.suruga.price, stock: true, url: m.suruga.url });
    if (m?.mandarake?.price) shops.push({ shop: 'Mandarake', amount: m.mandarake.price, stock: Boolean(m.mandarake.stock), url: m.mandarake.url });
    shops.sort((a, b) => Number(b.stock) - Number(a.stock) || a.amount - b.amount);
    const resale = shops.length ? { amount: shops[0].amount, currency: 'JPY', shop: shops[0].shop, stock: shops[0].stock, url: shops[0].url, buy: r?.buy || null, shops } : null;
    return { ...f, retail: last ? { amount: last.amount, currency: last.currency, date: last.date, kind: last.kind } : null, offer, resale, releases: d?.releases?.length || 0 };
  });
  const count = (status) => items.filter((f) => f.status === status).length;
  return { user: config.mfc.user, profile: config.mfc.user ? `${SITE}/profile/${encodeURIComponent(config.mfc.user)}` : '', fetchedAt: saved?.fetchedAt || null, refreshing: Boolean(running), error: lastError, items, currency: config.mfc.currency, rates: saved?.fx?.rates || null, counts: { owned: count('owned'), ordered: count('ordered'), wished: count('wished') } };
}
export function figuresStatus() { const f = getFigures(); return { user: f.user, fetchedAt: f.fetchedAt, refreshing: f.refreshing, error: f.error, counts: f.counts, refreshHours: config.mfc.refreshHours }; }

export function startFigures() {
  const tick = () => {
    if (!validUser(config.mfc.user) || running) return;
    const current = saved?.fetchedAt && saved.user === config.mfc.user && !saved.source && saved.details && 'resale' in saved && 'market' in saved; // an older version's file (no price keys) is read afresh; a failed price read (null) is not
    const age = current ? Date.now() - Date.parse(saved.fetchedAt) : Infinity;
    if (age < config.mfc.refreshHours * 3600_000 || Date.now() - lastTry < 2 * 3600_000) return; // a failure waits two hours
    refreshFigures().catch(() => {});
  };
  setTimeout(tick, 120_000).unref();
  setInterval(tick, 30 * 60_000).unref();
}

// Inside the worker started by inWorker: run the one read and hand back its result.
if (!isMainThread && workerData?.fn) {
  for (const level of ['log', 'warn', 'error']) console[level] = (...a) => parentPort.postMessage({ log: [level, a.join(' ')] });
  const reads = { scrapeProfile, scrapeShops };
  reads[workerData.fn](...workerData.args).then((result) => parentPort.postMessage({ result }), (e) => parentPort.postMessage({ error: e.message, status: e.status }));
}
