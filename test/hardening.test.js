import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';
import express from 'express';
import { isLocalRequest, clientIp, rateLimit, securityHeaders, allowInlineStyle, notFound } from '../server/security.js';
import { sealNotes, openNotes } from '../server/notes.js';
import { badPath, edgeClientIp, forwardHeaders, scopeKey, createEdge, SCOPE_HEADER } from '../server/edge.js';
import { listWire, wire } from '../server/stream.js';
import { healthRoute, eventListRoute, streamSlots } from '../server/public-feeds.js';
import { publicTrafficStatus } from '../server/traffic.js';
import { config } from '../server/config.js';

// The names this process answers to over the tunnel, as PUBLIC_HOSTS / VAULT_HOST would set them.
config.publicHosts.push('news.example.test', 'vault.example.test');
config.vault.dir ||= 'C:/vault'; config.vault.host = 'vault.example.test';

// A tiny HTTP helper: one request, the whole answer.
const call = (port, path, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
  r.on('error', reject); r.end();
});
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s)); });
const LOCAL_HOST = { Host: 'localhost:3000' };
const TUNNEL = { Host: 'news.example.test', 'cf-ray': 'abc', 'cf-connecting-ip': '203.0.113.9' };

// ---- 1. The real client address ----
test('the client address is CF-Connecting-IP via loopback, else the socket; forwarding headers are ignored', () => {
  const r = (headers, remoteAddress = '127.0.0.1') => ({ headers, socket: { remoteAddress } });
  assert.equal(clientIp(r({ 'cf-connecting-ip': '203.0.113.9' })), '203.0.113.9');
  assert.equal(clientIp(r({ 'cf-connecting-ip': '2001:db8::5' }, '::1')), '2001:db8::5');
  assert.equal(clientIp(r({ 'x-forwarded-for': '198.51.100.1', 'x-real-ip': '198.51.100.2' })), '127.0.0.1', 'spoofed X-Forwarded-For / X-Real-IP are ignored');
  assert.equal(clientIp(r({ 'cf-connecting-ip': '127.0.0.1, 1.2.3.4' })), '127.0.0.1', 'a malformed value is not an address');
  assert.equal(clientIp(r({ 'cf-connecting-ip': '203.0.113.9' }, '192.168.1.5')), '192.168.1.5', 'only a loopback connection may name its client');
  assert.equal(clientIp(r({}, '::ffff:192.168.1.5')), '192.168.1.5');
});

test('rate limits count each tunnel visitor apart, and a forged X-Forwarded-For does not get a fresh budget', () => {
  const limit = rateLimit(`probe-${Date.now()}`, 2);
  const hit = (headers) => { let code = 200; limit({ headers, socket: { remoteAddress: '127.0.0.1' } }, { set() { return this; }, status(c) { code = c; return this; }, json() { return this; } }, () => {}); return code; };
  const a = { 'cf-connecting-ip': '203.0.113.9' }, b = { 'cf-connecting-ip': '198.51.100.7' };
  assert.equal(hit(a), 200); assert.equal(hit(a), 200); assert.equal(hit(a), 429);
  assert.equal(hit({ ...a, 'x-forwarded-for': '10.9.9.9' }), 429, 'the same visitor with a forged header is still the same visitor');
  assert.equal(hit(b), 200, 'another visitor has its own budget (they used to share 127.0.0.1)');
});

test('a tunnel visitor is never local, whatever forwarding headers it adds', () => {
  const r = (headers) => ({ headers: { host: 'localhost:3000', ...headers }, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } });
  assert.equal(isLocalRequest(r({ 'cf-connecting-ip': '127.0.0.1', 'x-forwarded-for': '127.0.0.1' })), false);
  assert.equal(isLocalRequest(r({ 'x-real-ip': '127.0.0.1' })), true, 'the edge/gateway headers for this PC keep it local');
});

// ---- 1 + 3 + 5. The edge in front of Anubis ----
test('edge: client address, per-host pass scope, and forged headers dropped', () => {
  assert.equal(edgeClientIp('127.0.0.1', { 'cf-connecting-ip': '203.0.113.9' }), '203.0.113.9');
  assert.equal(edgeClientIp('::ffff:127.0.0.1', {}), '127.0.0.1');
  assert.equal(edgeClientIp('192.168.1.5', { 'cf-connecting-ip': '203.0.113.9' }), '192.168.1.5');
  assert.equal(edgeClientIp('127.0.0.1', { 'cf-connecting-ip': 'nonsense' }), '127.0.0.1');
  assert.equal(scopeKey('203.0.113.9'), '203.0.113.9');
  assert.equal(scopeKey('2001:db8:1:2:aaaa::1'), scopeKey('2001:0db8:0001:0002:bbbb:0:0:9'));
  assert.equal(scopeKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
  assert.equal(scopeKey('::1'), '0:0:0:0::/64');
  const h = forwardHeaders({ headers: { host: 'News.Example.Test', 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '6.6.6.6', 'x-real-ip': '6.6.6.6', forwarded: 'for=6.6.6.6', [SCOPE_HEADER]: 'forged', connection: 'keep-alive', cookie: 'a=b' }, socket: { remoteAddress: '127.0.0.1' } });
  assert.equal(h['x-real-ip'], '203.0.113.9'); assert.equal(h['x-forwarded-for'], '203.0.113.9');
  assert.equal(h[SCOPE_HEADER], 'news.example.test|203.0.113.9');
  assert.equal(h.forwarded, undefined); assert.equal(h.connection, undefined); assert.equal(h.cookie, 'a=b');
  const local = forwardHeaders({ headers: { host: 'localhost:3000', 'x-real-ip': '6.6.6.6' }, socket: { remoteAddress: '127.0.0.1' } });
  assert.equal(local['x-real-ip'], '127.0.0.1');
  assert.notEqual(local[SCOPE_HEADER], forwardHeaders({ headers: { host: 'vault.example.test' }, socket: { remoteAddress: '127.0.0.1' } })[SCOPE_HEADER], 'a pass earned on one name does not fit another');
});

test('edge: dot-segment paths that made Anubis fail are a clean 404; ordinary paths are not', () => {
  for (const p of ['/api/health/../events', '/api/health/..%2f..%2f', '/api/health%2f..%2fevents', '/x/./y', '/a/%2e%2e/b', '/a/%2E/b', '/..', '/a\\..\\b', '/bad%zz', 'http://news.example.test/', '*'])
    assert.equal(badPath(p), true, p);
  for (const p of ['/', '/api/health', '/api/events?hours=24', '/admin?next=%2Fvault%2F..', '/e/ev_abc', '/a%2e%2e/b', '/file.name.js', '/...', '/vendor/leaflet/leaflet.css', '/vault/a%2Fb'])
    assert.equal(badPath(p), false, p);
});

test('edge: proxies to the gateway with the real address and answers probes without reaching it', async () => {
  const seen = [];
  const upstream = await listen((req, res) => { seen.push({ url: req.url, h: req.headers }); res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': ['a=1; Path=/', 'b=2; Path=/'] }); res.end('{"ok":true}'); });
  const edge = createEdge({ target: `http://127.0.0.1:${upstream.address().port}` });
  await new Promise((r) => edge.listen(0, '127.0.0.1', r));
  const port = edge.address().port;
  try {
    const ok = await call(port, '/api/health', { ...TUNNEL, 'x-real-ip': '6.6.6.6' });
    assert.equal(ok.status, 200); assert.equal(ok.body, '{"ok":true}');
    assert.deepEqual(ok.headers['set-cookie'], ['a=1; Path=/', 'b=2; Path=/']);
    assert.equal(seen[0].h['x-real-ip'], '203.0.113.9');
    for (const p of ['/api/health/../events', '/api/health/..%2f..%2f', '/api/health%2f..%2fevents']) {
      const r = await call(port, p, TUNNEL);
      assert.equal(r.status, 404, p); assert.equal(r.body, 'Not found');
      assert.doesNotMatch(r.body, /localhost|misconfigured/i);
    }
    assert.equal(seen.length, 1, 'probe paths never reach the gateway');
    upstream.closeAllConnections(); upstream.close();
    await new Promise((r) => upstream.once('close', r));
    const down = await call(port, '/', LOCAL_HOST);
    assert.equal(down.status, 502); assert.doesNotMatch(down.body, /127\.0\.0\.1|localhost/);
  } finally { edge.close(); if (upstream.listening) upstream.close(); }
});

test('the supervisor gives Anubis the edge address, SameSite=Lax and a per-host pass', () => {
  const ps = fs.readFileSync(new URL('../scripts/run-server.ps1', import.meta.url), 'utf8');
  assert.match(ps, /\$env:COOKIE_SAME_SITE = 'Lax'/);
  assert.doesNotMatch(ps, /\$env:COOKIE_SAME_SITE_MODE\s*=/, 'COOKIE_SAME_SITE_MODE is not a setting Anubis reads');
  assert.doesNotMatch(ps, /\$env:USE_REMOTE_ADDRESS\s*=/, 'the socket address would make every visitor 127.0.0.1');
  assert.match(ps, /\$env:JWT_RESTRICTION_HEADER = 'X-NewsMap-Pass-Scope'/);
  assert.match(ps, /\$env:BIND = "127\.0\.0\.1:\$\(\$newsConfig\.anubisPort\)"/);
  // The edge runs inside the server (server/index.js starts it when EDGE_BIND is set), not as its own node process.
  assert.match(ps, /\$env:EDGE_BIND = "127\.0\.0\.1:\$\(\$newsConfig\.publicPort\)"/);
  assert.doesNotMatch(ps, /ArgumentList 'server\/edge\.js'/, 'a second node process for the edge costs about 60 MB');
  assert.match(fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8'), /process\.env\.EDGE_BIND[\s\S]*startEdge\(\)/);
  const policy = JSON.parse(fs.readFileSync(new URL('../security/anubis-policy.json', import.meta.url), 'utf8'));
  assert.ok(policy.bots.find((b) => b.action === 'CHALLENGE').challenge.difficulty >= 5);
});

// ---- 2. Heavy open endpoints ----
test('the event list is trimmed, capped, cached with an ETag, and rate limited per visitor', async () => {
  const many = (n, k) => Array.from({ length: n }, (_, i) => ({ ts: `2026-12-03T00:00:${String(i % 60).padStart(2, '0')}Z`, url: `https://x.test/${k}${i}`, name: 'x' }));
  const events = Array.from({ length: 30 }, (_, i) => ({ id: `ev${i}`, lastUpdate: i === 0 ? '2026-12-04T00:00:00Z' : `2026-12-03T${String(i % 24).padStart(2, '0')}:00:00Z`, sources: many(i === 0 ? 50 : 2, 's'), updates: many(i === 0 ? 30 : 1, 'u') }));
  let builds = 0;
  const app = express();
  eventListRoute(app, { list: () => { builds++; return [...events]; }, categories: () => ['conflict'], maxAgeHours: 72, max: 20, perMinute: 5 });
  const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const first = await call(port, '/api/events?hours=24', TUNNEL);
    const j = JSON.parse(first.body);
    assert.equal(j.events.length, 20, 'at most `max` events');
    assert.equal(j.events[0].lastUpdate >= j.events[19].lastUpdate, true, 'most recently active first');
    const big = j.events.find((e) => e.id === 'ev0');
    assert.ok(big.sources.length <= 12 && big.updates.length === 4 && big.partial, 'a big story travels trimmed');
    assert.match(first.headers['cache-control'], /max-age=10/);
    const etag = first.headers.etag; assert.ok(etag);
    const again = await call(port, '/api/events?hours=7', { ...TUNNEL, 'If-None-Match': etag });
    assert.equal(again.status, 304); assert.equal(again.body, '');
    assert.equal(builds, 1, 'a burst within the cache window costs one build; odd windows snap to 24h');
    await call(port, '/api/events?hours=9999', TUNNEL);
    assert.equal(builds, 2, 'anything over a day is the full live list');
    for (let i = 0; i < 2; i++) await call(port, '/api/events', TUNNEL);
    assert.equal((await call(port, '/api/events', TUNNEL)).status, 429, 'one visitor is limited');
    assert.equal((await call(port, '/api/events', { ...TUNNEL, 'cf-connecting-ip': '198.51.100.7' })).status, 200, 'another visitor is not');
  } finally { server.close(); }
});

test('listWire keeps what the popup shows; the stream keeps more', () => {
  const src = Array.from({ length: 50 }, (_, i) => ({ ts: String(i), kind: i === 3 ? 'government' : '' }));
  const e = { id: 'x', sources: src, updates: Array.from({ length: 30 }, (_, i) => ({ ts: String(i) })) };
  const l = listWire(e);
  assert.equal(l.partial, true); assert.equal(l.updates.length, 4);
  assert.deepEqual(l.sources.slice(-8), src.slice(-8)); assert.ok(l.sources.some((s) => s.kind === 'government'), 'the official badge survives');
  assert.equal(wire(e).sources.length > l.sources.length, true);
  const small = { id: 'y', sources: src.slice(0, 2), updates: [] };
  { const { tags, ...rest } = listWire(small); assert.deepEqual(rest, small); assert.ok(tags); } // a copy with the filter tags
});

test('live streams: a few per internet visitor, more for this PC, and a slot is released once', () => {
  let open = 0;
  const slot = streamSlots({ total: 10, local: 3, remote: 2, open: () => open });
  const req = (headers) => ({ headers, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } });
  const visitor = req({ host: 'news.example.test', 'cf-connecting-ip': '203.0.113.9' });
  const a = slot(visitor), b = slot(visitor);
  assert.ok(a && b); assert.equal(slot(visitor), null, 'a third stream from one visitor is refused');
  assert.equal(slot(req({ host: 'news.example.test', 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '1.1.1.1' })), null, 'a forged header does not open a new budget');
  assert.ok(slot(req({ host: 'news.example.test', 'cf-connecting-ip': '198.51.100.7' })), 'another visitor has its own');
  a(); a(); assert.ok(slot(visitor), 'a released slot is reused, and releasing twice frees only one');
  assert.equal(slot(visitor), null);
  const pc = req({ host: 'localhost:3000' });
  assert.ok(slot(pc) && slot(pc) && slot(pc)); assert.equal(slot(pc), null);
  open = 10; assert.equal(slot(req({ host: 'news.example.test', 'cf-connecting-ip': '192.0.2.1' })), null, 'the total cap holds');
});

// ---- 7. Information leaks ----
test('/api/health answers only { ok } to the internet and the details to this PC', async () => {
  const app = express();
  let problems = [];
  healthRoute(app, () => ({ problems, details: { tunnel: 'up', uptimeSec: 5, queued: 3, triage: 'claude' } }));
  const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const pub = await call(port, '/api/health', TUNNEL);
    assert.equal(pub.status, 200); assert.deepEqual(JSON.parse(pub.body), { ok: true });
    const spoof = await call(port, '/api/health', { ...TUNNEL, 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1' });
    assert.deepEqual(JSON.parse(spoof.body), { ok: true });
    const local = JSON.parse((await call(port, '/api/health', LOCAL_HOST)).body);
    assert.equal(local.uptimeSec, 5, 'restart-task.ps1 and the desktop shell still see the details');
    problems = ['no source polled in 15 min'];
    const down = await call(port, '/api/health', TUNNEL);
    assert.equal(down.status, 503); assert.deepEqual(JSON.parse(down.body), { ok: false });
  } finally { server.close(); }
});

test('/healthz answers { ok, problems, build }, public problems in fixed wording', async () => {
  const app = express();
  let problems = [];
  healthRoute(app, () => ({ problems, details: {} }));
  const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const up = await call(port, '/healthz', TUNNEL);
    assert.equal(up.status, 200); assert.equal(up.headers['cache-control'], 'no-store');
    const body = JSON.parse(up.body);
    assert.deepEqual(Object.keys(body), ['ok', 'problems', 'build']);
    assert.equal(body.ok, true); assert.deepEqual(body.problems, []);
    assert.deepEqual(Object.keys(body.build).sort(), ['built_at', 'commit', 'dirty', 'source']);
    assert.ok(['env', 'git', 'none'].includes(body.build.source));
    problems = ['triage fallback: upstream said 401 key=abc'];
    const down = await call(port, '/healthz', TUNNEL);
    assert.equal(down.status, 503);
    assert.deepEqual(JSON.parse(down.body).problems, ['triage is in fallback mode']);
    assert.deepEqual(JSON.parse((await call(port, '/healthz', LOCAL_HOST)).body).problems, problems);
  } finally { server.close(); }
});

test('public traffic status carries no upstream errors, credits or account details', () => {
  const s = { enabled: true, air: { enabled: true, count: 5, source: 'OpenSky', lastOk: 't', lastError: null, credits: 3999, auth: true, turning: 2 }, mil: { enabled: true, count: 1, source: 'adsb.lol', lastOk: 't', lastError: 'adsb.lol HTTP 429' }, sea: { enabled: false, count: 0, source: 'aisstream.io', lastOk: null, lastError: null, msgs: 9 } };
  const p = publicTrafficStatus(s);
  assert.doesNotMatch(JSON.stringify(p), /429|3999|credits|auth|msgs/);
  assert.equal(p.mil.lastError, 'The feed is unavailable right now');
  assert.equal(p.air.turning, 2); assert.equal(p.sea.enabled, false); assert.equal(p.air.count, 5);
});

test('unknown paths get a plain JSON 404', () => {
  let out; notFound({}, { headersSent: false, status(c) { out = { c }; return this; }, json(b) { out.b = b; } });
  assert.deepEqual(out, { c: 404, b: { error: 'Not found' } });
});

// ---- 5. Headers ----
test('CSP: no inline <style> on NewsMap pages except a hashed block; HSTS on the tunnel names only', () => {
  const headers = (host, path = '/') => { const h = {}; securityHeaders({ headers: { host }, path }, { set(k, v) { if (typeof k === 'object') Object.assign(h, k); else h[k] = v; }, get(k) { return h[k]; } }, () => {}); return h; };
  const local = headers('localhost:3000'), tunnel = headers('news.example.test');
  const dir = (csp, name) => csp.split(';').map((d) => d.trim()).find((d) => d.split(' ')[0] === name);
  assert.equal(dir(local['Content-Security-Policy'], 'style-src'), "style-src 'self'");
  assert.equal(dir(local['Content-Security-Policy'], 'style-src-elem'), "style-src-elem 'self'");
  assert.equal(local['Strict-Transport-Security'], undefined);
  assert.equal(tunnel['Strict-Transport-Security'], 'max-age=31536000; includeSubDomains');
  const res = { h: { 'Content-Security-Policy': local['Content-Security-Policy'] }, set(k, v) { this.h[k] = v; }, get(k) { return this.h[k]; } };
  allowInlineStyle(res, 'body{margin:0}');
  const hash = `'sha256-${crypto.createHash('sha256').update('body{margin:0}').digest('base64')}'`;
  assert.equal(dir(res.h['Content-Security-Policy'], 'style-src-elem'), `style-src-elem 'self' ${hash}`);
  for (const d of ['style-src', 'style-src-elem']) assert.doesNotMatch(dir(res.h['Content-Security-Policy'], d), /unsafe-inline/);
  // The vault's own name serves the vault program's pages, which need inline styles.
  assert.equal(dir(headers('vault.example.test')['Content-Security-Policy'], 'style-src'), "style-src 'self' 'unsafe-inline'");
  assert.equal(headers('vault.example.test')['Strict-Transport-Security'], 'max-age=31536000; includeSubDomains');
});

// ---- 4. javascript: links from feed data ----
test('feed-driven links and pictures accept only http(s) addresses', () => {
  // schedule.js and the other add-ons take esc and safeUrl from app.js (window.NewsMap) rather than keeping copies.
  assert.match(fs.readFileSync(new URL('../public/schedule.js', import.meta.url), 'utf8'), /const \{ esc, safeUrl \} = window\.NewsMap/);
  for (const file of ['app.js']) {
    const src = fs.readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
    const esc = src.match(/(?:function esc\(s\)|const esc = \(s\) =>)[^\n]*/)[0];
    const safe = src.match(/(?:function safeUrl\(s\)|const safeUrl = \(s\) =>)[^\n]*/)[0];
    const fn = vm.runInNewContext(`${esc}\n${safe}\nsafeUrl`, { location: { href: 'https://news.example.test/' }, URL });
    for (const bad of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x', 'file:///c:/x', 'http://[bad'])
      assert.equal(fn(bad), '#', `${file}: ${bad}`);
    assert.equal(fn('https://example.com/a?b=1&c="x"'), 'https://example.com/a?b=1&amp;c=%22x%22');
    assert.equal(fn('/e/ev_1'), 'https://news.example.test/e/ev_1');
  }
  // Every href/src filled from data goes through safeUrl.
  for (const file of ['app.js', 'context.js', 'elections.js', 'schedule.js', 'anime.js', 'happenings.js']) {
    const src = fs.readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /(?:href|src)="\$\{esc\(/, `${file} still puts an escaped-only value in a link`);
  }
});

const req = (headers = {}, { remote = '127.0.0.1', ip = '127.0.0.1', hostname = 'localhost' } = {}) => ({ headers, ip, hostname, socket: { remoteAddress: remote } });

test('only a browser on this PC counts as local, not one relayed by a tunnel', () => {
  assert.equal(isLocalRequest(req()), true);
  assert.equal(isLocalRequest(req({ 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1' })), true); // the gateway's own headers
  assert.equal(isLocalRequest(req({ forwarded: 'for="[::1]:5050"' })), true);
  assert.equal(isLocalRequest(req({}, { remote: '192.168.1.5', ip: '192.168.1.5' })), false);
  assert.equal(isLocalRequest(req({}, { ip: '203.0.113.9' })), false); // the gateway reported a remote client
  assert.equal(isLocalRequest(req({}, { hostname: 'news.example.com' })), false);
  assert.equal(isLocalRequest(req({ 'x-forwarded-for': '203.0.113.9, 127.0.0.1' })), false);
  assert.equal(isLocalRequest(req({ forwarded: 'for=2001:db8::5' })), false);
  assert.equal(isLocalRequest(req({ 'cf-connecting-ip': '127.0.0.1' })), false); // cloudflared
  assert.equal(isLocalRequest(req({ 'ngrok-trace-id': 'x' })), false);
});

test('notes are encrypted at rest and a wrong key or a tampered file is refused', () => {
  const key = crypto.randomBytes(32), list = [{ id: 'a', title: 'Bank', body: 'PIN 1234', pinned: false, createdAt: '', updatedAt: '' }];
  const sealed = sealNotes(list, key);
  assert.ok(!sealed.includes('PIN 1234') && !sealed.includes('Bank'));
  assert.deepEqual(openNotes(JSON.parse(sealed), key), list);
  assert.throws(() => openNotes(JSON.parse(sealed), crypto.randomBytes(32)));
  const bad = JSON.parse(sealed); bad.data = Buffer.from('x'.repeat(40)).toString('base64');
  assert.throws(() => openNotes(bad, key));
});
