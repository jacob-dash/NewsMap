import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { isLocalRequest } from '../server/security.js';
import { sealNotes, openNotes } from '../server/notes.js';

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
