// Regression tests for the December security review fixes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowAttempt, clientKey, isLocalRequest } from '../server/security.js';
import { assertPublicUrl } from '../server/ingest/network.js';
import { looksSecret } from '../server/clipboard.js';

test('feed URLs with credentials or backslashes are refused before any fetch (curl parses them differently)', async () => {
  const bs = String.fromCharCode(92);
  await assert.rejects(assertPublicUrl(`http://example.com${bs}@127.0.0.1:8777/x`), /backslash/);
  await assert.rejects(assertPublicUrl('http://user:pass@example.com/feed'), /credentials/);
  await assert.rejects(assertPublicUrl('http://user@example.com/feed'), /credentials/);
});

test('a full rate-limit table evicts old clients instead of refusing new ones', () => {
  const tag = `fill-${Date.now()}`;
  for (let i = 0; i < 10_050; i++) allowAttempt(`${tag}:c${i}`, 5, 60_000);
  assert.equal(allowAttempt(`${tag}:newcomer`, 5, 60_000), true);
  // Global budgets are kept apart and stay a hard cap.
  const g = `${tag}-global`;
  for (let i = 0; i < 3; i++) assert.equal(allowAttempt(g, 3, 60_000), true);
  for (let i = 0; i < 10_050; i++) allowAttempt(`${tag}b:c${i}`, 5, 60_000);
  assert.equal(allowAttempt(g, 3, 60_000), false);
});

test('IPv6 clients are counted per /64', () => {
  assert.equal(clientKey('2001:db8:1:2:aaaa::1'), clientKey('2001:db8:1:2:bbbb::9'));
  assert.notEqual(clientKey('2001:db8:1:2::1'), clientKey('2001:db8:1:3::1'));
  assert.equal(clientKey('::ffff:203.0.113.5'), '203.0.113.5');
  assert.equal(clientKey('203.0.113.5'), '203.0.113.5');
});

test('a forged X-Forwarded-Host does not make a request local; the Host header decides', () => {
  const r = (host) => ({ headers: { host, 'x-forwarded-host': 'localhost' }, ip: '127.0.0.1', hostname: 'localhost', socket: { remoteAddress: '127.0.0.1' } });
  assert.equal(isLocalRequest(r('localhost:3000')), true);
  assert.equal(isLocalRequest(r('127.0.0.1:3000')), true);
  assert.equal(isLocalRequest(r('news.example.com')), false);
  assert.equal(isLocalRequest(r('rebind.evil.example:3000')), false);
});

test('clipboard capture skips copies shaped like credentials', () => {
  for (const s of ['sk-ant-api03-abcdefghijklmnopqrstuvwx', 'ghp_' + 'a1B2'.repeat(9), 'AKIAABCDEFGHIJKLMNOP', 'Tr0ub4dor&3xKq!vB9zLmP2w', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc']) // privacy-guard: allow (fake samples)
    assert.equal(looksSecret(s), true, s);
  for (const s of ['hello world', 'https://example.com/a/very/long/path?with=Query1&x=2', String.raw`C:\Users\Someone\Documents\File_2026.txt`, 'someone@example.com', 'short', 'The quick brown fox jumps over the lazy dog 123!'])
    assert.equal(looksSecret(s), false, s);
});
