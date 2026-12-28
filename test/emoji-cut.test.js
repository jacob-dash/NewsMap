// A text shortened in the middle of an emoji leaves half of it, and the local model server refuses the whole call with a
// 500. FACES starts with one plain letter, so every cut at an even length falls inside an emoji.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { config } from '../server/config.js';
import { store } from '../server/store.js';
import { askModel } from '../server/llm.js';
import { screenCall, mergeCall, deskCall } from '../server/triage.js';
import { checkBatch } from '../server/geocheck.js';
import { buildContext, plainBrief } from '../server/digest.js';
import { heuristicTriage } from '../server/heuristic.js';
import { defuse } from '../server/huge.js';
import { plain, outletOf } from '../server/huge-rule.js';
import { fetchRss, fetchTelegram } from '../server/ingest/fetchers.js';
import * as util from '../server/util.js';

const FACES = `a${'\u{1F525}'.repeat(3000)}`;
// Neither half an emoji nor the U+FFFD that askModel puts in its place: our own cuts must not need that net.
// Rows sent as JSON hold a half as the six letters \ud83d instead: not refused, but noise for the model.
const sound = (text, what) => {
  assert.ok(text.includes('\u{1F525}'), `${what}: no emoji came through, so nothing was tested`);
  assert.ok(text.isWellFormed() && !text.includes('\uFFFD') && !/\\ud[89ab]/i.test(text), `${what}: cut inside an emoji`);
};

let server, base, sent = null, reply = '{}', page = '';
const saved = { ...config.sphere }, savedPrivate = process.env.ALLOW_PRIVATE_FEEDS;
before(async () => {
  fs.writeFileSync('sphere-key', 'test-sphere');
  server = http.createServer(async (req, res) => {
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page); return; }
    let text = '';
    for await (const chunk of req) text += chunk;
    sent = JSON.parse(text).messages.map((m) => m.content);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.ALLOW_PRIVATE_FEEDS = 'true';
  Object.assign(config.sphere, { enabled: true, keyFile: 'sphere-key', baseURL: `${base}/v1`, model: 'test/model', context: 65536 });
});
after(() => {
  Object.assign(config.sphere, saved);
  if (savedPrivate === undefined) delete process.env.ALLOW_PRIVATE_FEEDS; else process.env.ALLOW_PRIVATE_FEEDS = savedPrivate;
  server.closeAllConnections(); server.close();
});

const now = () => new Date().toISOString();
const item = () => ({ id: 'i1', source: FACES, title: FACES, text: FACES, trust: 2, lang: 'en', ts: now() });
const event = (id) => ({ id, headline: 'Fire at a port', summary: FACES, category: 'accident', severity: 3, place: 'Odesa', countryCode: 'UA', precision: 'city', lat: 46.5, lon: 30.7,
  firstSeen: now(), lastUpdate: now(), sourceCount: 1, status: 'new', updates: [], sources: [{ name: 'A', title: FACES }] });
async function promptOf(answer, call) {
  sent = null; reply = JSON.stringify(answer);
  await call();
  assert.ok(sent, 'the model was asked');
  return sent[1];
}

test('clipText keeps whole characters only', () => {
  const { clipText } = util;
  assert.equal(clipText('ab\u{1F525}c', 3), 'ab');
  assert.equal(clipText('ab\u{1F525}c', 4), 'ab\u{1F525}');
  assert.equal(clipText('abcdef', 3), 'abc');
  assert.equal(clipText('abc', 10), 'abc');
  assert.equal(clipText('\u{1F525}', 1), '');
  assert.equal(clipText(undefined, 5), '');
  assert.equal(clipText(null, 5), '');
  assert.equal(clipText(12345, 3), '123');
});

test('the screen prompt', async () => {
  sound(await promptOf({ items: [] }, () => screenCall([item()])), 'screen');
});

test('the merge prompt', async () => {
  sound(await promptOf({ pairs: [] }, () => mergeCall([{ a: event('ev_a'), b: event('ev_b') }])), 'merge');
});

test('the desk prompt', async () => {
  sound(await promptOf({ items: [] }, () => deskCall([item()], 'main')), 'desk');
});

test('the pin check prompt', async () => {
  sound(await promptOf({ fixes: [] }, () => checkBatch([event('ev_c')])), 'geocheck');
  store.events.delete('ev_c');
});

test('the brief', () => {
  sound(buildContext(24, 5, [event('ev_d')]).text, 'brief');
  sound(plainBrief(FACES), 'stored brief');
});

test('the huge news rule and its message', () => {
  sound(plain(FACES), 'plain');
  sound(defuse(`b${FACES}`, 200), 'defuse');
  sound(outletOf({ source: FACES, sourceId: 'x' }).shown, 'outlet name');
});

test('an event placed by keywords', () => {
  sound(heuristicTriage({ ...item(), title: 'Fire at a port' }).summary, 'summary');
});

test('feeds: a title and a text cut on arrival', async () => {
  page = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title><item><title>${FACES}</title><link>https://example.com/1</link><description>${FACES}</description></item></channel></rss>`;
  const [rss] = await fetchRss({ id: 'emoji-rss', name: 'Feed', url: `${base}/feed`, trust: 1 });
  sound(rss.title, 'feed title'); sound(rss.text, 'feed text');
  page = `<div class="tgme_widget_message_wrap"><div data-post="chan/1"><div class="tgme_widget_message_text">${FACES}</div><time datetime="${now()}"></time></div></div>`;
  const [post] = await fetchTelegram({ id: 'emoji-tg', name: 'Channel', url: `${base}/s/chan`, trust: 1 });
  sound(post.title, 'post title'); sound(post.text, 'post text');
});

test('half an emoji that comes from outside goes to the model as U+FFFD', async () => {
  const half = '\uD83D';
  await askModel({ stage: 'emoji-test', system: `s${half}`, prompt: `Fire ${half} at a port` });
  assert.deepEqual(sent, ['s\uFFFD', 'Fire \uFFFD at a port']);
  await askModel({ stage: 'emoji-test', system: 's', prompt: [{ type: 'text', text: `Fire ${half}` }] });
  assert.equal(sent[1], 'Fire \uFFFD');
});
