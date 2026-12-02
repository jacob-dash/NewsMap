import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLocalRequest, isPrivateAddress } from '../server/auth.js';

const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });

test('private addresses', () => {
  for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.0.0.5', '172.16.0.1', '172.31.255.1', '192.168.1.20', '169.254.1.1', 'fd12:3456::1', 'fe80::1%eth0', '[::1]:443', '192.168.1.20:5000'])
    assert.equal(isPrivateAddress(a), true, a);
  for (const a of ['8.8.8.8', '172.32.0.1', '100.64.0.1', '2606:4700::1', '::ffff:8.8.8.8', '', 'unknown', 'localhost'])
    assert.equal(isPrivateAddress(a), false, a);
});

test('local requests', () => {
  assert.equal(isLocalRequest(req('127.0.0.1')), true);
  assert.equal(isLocalRequest(req('::ffff:192.168.1.30')), true);
  assert.equal(isLocalRequest(req('127.0.0.1', { 'x-forwarded-for': '192.168.1.30, 127.0.0.1' })), true);
  assert.equal(isLocalRequest(req('127.0.0.1', { forwarded: 'for="[::1]";proto=https' })), true);
});

test('Cloudflare tunnel and other forwarded traffic is remote', () => {
  // cloudflared connects from loopback, so only the headers give it away.
  assert.equal(isLocalRequest(req('127.0.0.1', { 'cf-connecting-ip': '203.0.113.9', 'cf-ray': 'abc' })), false);
  assert.equal(isLocalRequest(req('127.0.0.1', { 'cf-ray': 'abc' })), false);
  assert.equal(isLocalRequest(req('127.0.0.1', { 'cdn-loop': 'cloudflare' })), false);
  // Even a faked private CF-Connecting-IP is remote.
  assert.equal(isLocalRequest(req('127.0.0.1', { 'cf-connecting-ip': '127.0.0.1' })), false);
  assert.equal(isLocalRequest(req('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' })), false);
  assert.equal(isLocalRequest(req('127.0.0.1', { 'x-forwarded-for': '192.168.1.2, 203.0.113.9' })), false);
  assert.equal(isLocalRequest(req('127.0.0.1', { forwarded: 'for=203.0.113.9' })), false);
  assert.equal(isLocalRequest(req('127.0.0.1', { forwarded: 'proto=https' })), false);
  assert.equal(isLocalRequest(req('203.0.113.9')), false);
  assert.equal(isLocalRequest(req(undefined)), false);
});
