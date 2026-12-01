import test from 'node:test';
import assert from 'node:assert/strict';
import { createClipboardHistory, CLIP_TTL, CLIP_LIMIT, CLIP_TEXT_LIMIT } from '../server/clipboard.js';

test('clipboard entries expire at one hour, including when re-copied', () => {
  let now = 1000;
  const history = createClipboardHistory(() => now);
  const entry = history.add('keep this\nexactly', 'Windows');
  now += CLIP_TTL - 1;
  assert.equal(history.add(entry.text).expiresAt, entry.expiresAt);
  assert.equal(history.list().length, 1);
  now++;
  assert.deepEqual(history.list(), []);
  const fresh = history.add(entry.text);
  assert.notEqual(fresh.id, entry.id);
  assert.equal(fresh.createdAt, now);
});

test('clipboard is bounded, newest first, and ignores empty or oversized text', () => {
  const history = createClipboardHistory();
  for (const value of [null, 12, '', ' \n ', 'x'.repeat(CLIP_TEXT_LIMIT + 1)]) assert.equal(history.add(value), null);
  for (let n = 0; n <= CLIP_LIMIT; n++) history.add(`item ${n}`);
  assert.equal(history.list().length, CLIP_LIMIT);
  assert.equal(history.list()[0].text, `item ${CLIP_LIMIT}`);
  assert.equal(history.list().at(-1).text, 'item 1');
  const snapshot = history.list(); snapshot[0].text = 'changed';
  assert.equal(history.list()[0].text, `item ${CLIP_LIMIT}`);
});

test('pause, deletion, and clearing do not allow old entries to linger', () => {
  let now = 0;
  const history = createClipboardHistory(() => now);
  const a = history.add('a'); history.add('b');
  history.setPaused(true);
  assert.equal(history.add('private'), null);
  history.remove(a.id);
  assert.deepEqual(history.list().map((e) => e.text), ['b']);
  now = CLIP_TTL;
  assert.deepEqual(history.list(), []);
  history.setPaused(false);
  history.add('c'); history.clear();
  assert.deepEqual(history.list(), []);
});
