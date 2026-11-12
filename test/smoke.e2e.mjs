// Browser smoke test against the running site (npm run smoke). Read-only: it loads the map, opens the anime view and
// checks the outbound links. It drives the Edge that ships with Windows, so nothing is downloaded. Not part of
// `npm test`, because it needs the server up. SMOKE_URL overrides the address.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = (process.env.SMOKE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const failures = [];
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|net::ERR_|Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`); });
  const step = async (name, fn) => { try { await fn(); console.log(`ok   ${name}`); } catch (e) { failures.push(name); console.log(`FAIL ${name}\n     ${String(e.message).split('\n')[0]}`); } };

  await step('map loads behind the gateway', async () => {
    await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForSelector('#map.leaflet-container', { timeout: 60_000 }); // includes the gateway's browser check
  });
  await step('events API answers', async () => {
    const r = await page.evaluate(async () => { const x = await fetch('/api/events'); return { status: x.status, n: (await x.json()).events?.length }; });
    assert.equal(r.status, 200); assert.equal(typeof r.n, 'number');
  });
  await step('anime view opens with a schedule', async () => {
    await page.click('#brandBtn', { timeout: 5000 });
    await page.waitForSelector('#anime:not(.hidden)', { timeout: 10_000 });
    await page.waitForSelector('#anime .an-card, #anime .an-empty, #anime [data-id]', { timeout: 20_000 });
  });
  await step('MyFigureCollection button is a new-tab https link', async () => {
    const a = await page.$eval('.an-mfc', (el) => ({ href: el.href, target: el.target, visible: el.getBoundingClientRect().width > 0 }));
    assert.match(a.href, /^https:\/\/myfigurecollection\.net\/profile\//); assert.equal(a.target, '_blank'); assert.equal(a.visible, true);
  });
  await step('every link on the page is http(s) or local', async () => {
    const bad = await page.$$eval('a[href]', (as) => as.map((a) => a.getAttribute('href')).filter((h) => /^\s*(javascript|data|vbscript|file):/i.test(h)));
    assert.deepEqual(bad, []);
  });
  await step('no script errors or content-policy violations', async () => { assert.deepEqual(errors, []); });
} finally { await browser.close(); }
if (failures.length) { console.log(`\n${failures.length} smoke check(s) failed`); process.exit(1); }
console.log('\nsmoke test passed');
