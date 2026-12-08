// Fixes from the 2026-12-05 audit: what an untrusted feed, a steered model answer or an internet visitor can no
// longer do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Parser from 'rss-parser';
import { stripHtml, dropTags } from '../server/util.js';
import { MAX_ITEMS, MAX_TITLE } from '../server/ingest/fetchers.js';
import { publicView } from '../server/security.js';
import { streamSlots } from '../server/public-feeds.js';
import { thin } from '../server/traffic.js';
import { relatedHeadline } from '../server/triage.js';
import { plainBrief } from '../server/digest.js';
import { cliEnv } from '../server/claudecli.js';

const timed = (fn) => { const t = Date.now(); fn(); return Date.now() - t; };

test('stripHtml keeps its output and takes linear time on a run of "<"', () => {
  assert.equal(stripHtml('a<b>bold</b><br/>x <script>alert(1)</script> &amp; 1 < 2 <i'), 'a bold x & 1 < 2 <i');
  assert.equal(stripHtml('<style>p{}</style><p>Hello&nbsp;<a href="x">world</a></p>'), 'Hello world');
  assert.equal(stripHtml('<SCRIPT>x</SCRIPT>kept <script>never closed'), 'kept never closed');
  assert.equal(dropTags('a<>b<c>d', ''), 'a<>bd');
  // The old regexes needed about 4 s for 80,000 characters and hours for a 4 MB title.
  assert.ok(timed(() => stripHtml('<'.repeat(4_000_000))) < 1000);
  assert.ok(timed(() => stripHtml('<script'.repeat(500_000))) < 1000);
  assert.ok(timed(() => stripHtml(`${'<a '.repeat(500_000)}`)) < 1000);
});

test('the feed parser no longer stalls on a hostile description, and one poll is bounded', async () => {
  assert.ok(MAX_ITEMS <= 500 && MAX_TITLE <= 500);
  const xml = `<rss version="2.0"><channel><item><title>t</title><description><![CDATA[${'<'.repeat(400_000)}]]></description></item><item><title>x</title><description>&lt;p&gt;hello &lt;b&gt;w&lt;/b&gt;&lt;/p&gt;</description></item></channel></rss>`;
  const started = Date.now();
  const feed = await new Parser().parseString(xml);
  assert.ok(Date.now() - started < 2000, 'parsed in linear time');
  assert.equal(feed.items[1].contentSnippet, 'hello w');
});

test('a new headline only rewrites an event it is recognisably about', () => {
  const event = { headline: 'Russian missile strike kills 12 in Kharkiv apartment block', updates: [{ headline: 'Death toll in Kharkiv strike rises to 14' }] };
  assert.ok(relatedHeadline('Kharkiv strike death toll reaches 20 as rescuers search rubble', event));
  assert.ok(relatedHeadline('Death toll in Kharkiv strike rises to 15', event));
  assert.equal(relatedHeadline('Government announces free cryptocurrency giveaway at example.com', event), false);
  assert.equal(relatedHeadline('', event), false);
});

test('the public view of a status hides upstream errors, call counts, the model and cost', () => {
  const seen = publicView({ enabled: true, error: 'HTTP 401 from gateway http://127.0.0.1:20128', digest: { text: 'brief', model: 'newsmap-screen', cost: 0.01 }, feeds: { fires: { lastOk: 'x', lastError: 'getaddrinfo ENOTFOUND internal.host' }, tm: { calls: 12, unresolved: ['A'], lastError: null } } });
  assert.deepEqual(seen, { enabled: true, error: 'unavailable', digest: { text: 'brief' }, feeds: { fires: { lastOk: 'x', lastError: 'unavailable' }, tm: { lastError: null } } });
});

test('this PC keeps its live stream when visitors hold every shared slot', () => {
  const slot = streamSlots({ total: 10, local: 3, remote: 2, open: () => 10 });
  const req = (headers) => ({ headers, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } });
  assert.equal(slot(req({ host: 'news.example.test', 'cf-connecting-ip': '192.0.2.1' })), null);
  assert.ok(slot(req({ host: 'localhost:3000' })));
});

test('thinning traffic for a deep zoom and a small limit stays cheap and within the limit', () => {
  const items = [];
  for (let i = 0; i < 60_000; i++) items.push({ lat: ((i * 37) % 16000) / 100 - 80, lon: ((i * 91) % 36000) / 100 - 180, hex: `h${i}`, id: i, ts: 0 });
  let out;
  const ms = timed(() => { out = thin(items, [-180, -90, 180, 90], 100, 18); });
  assert.ok(out.length > 0 && out.length <= 100);
  assert.ok(ms < 1000, `took ${ms} ms`);
});

test('the brief carries no links of the model\'s making', () => {
  assert.equal(plainBrief('- **Ukraine**: strike on Kharkiv. [Sign in again](https://evil.example/x) now'), '- **Ukraine**: strike on Kharkiv. Sign in again now');
  assert.equal(plainBrief('see https://evil.example/a?b=1 and www.evil.example today'), 'see  and  today');
});

test('the CLI child gets none of the names NewsMap\'s own .env sets', () => {
  const env = cliEnv({ PATH: 'C:/bin', SESSION_SECRET: 's', OMNIROUTE_API_KEY: 'k', CLAUDE_CONFIG_DIR: 'C:/c', TEMP: 'C:/t' }, new Set(['SESSION_SECRET', 'OMNIROUTE_API_KEY', 'CLAUDE_CONFIG_DIR']));
  assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'DISABLE_PROMPT_CACHING', 'PATH', 'TEMP']);
});
