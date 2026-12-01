import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromiumOpenTabs, firefoxOpenTabs } from '../server/browserlinks.js';

// One command of a Chromium session file: two bytes of length, one of kind, then its data.
const cmd = (kind, data) => { const head = Buffer.alloc(3); head.writeUInt16LE(data.length + 1, 0); head[2] = kind; return Buffer.concat([head, data]); };
const ints = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((v, i) => b.writeInt32LE(v, i * 4)); return b; };
const inWindow = (win, tab) => cmd(0, ints(win, tab));
const page = (tab, index, url) => { const u = Buffer.from(url); return cmd(6, Buffer.concat([ints(0, tab, index, u.length), u, Buffer.alloc((4 - (u.length % 4)) % 4), ints(0)])); };
const on = (tab, index) => cmd(7, ints(tab, index));
const closed = (kind, id) => cmd(kind, Buffer.concat([ints(id, 0), Buffer.alloc(8)]));
const session = (...cmds) => Buffer.concat([Buffer.from('SNSS'), ints(3), ...cmds]);

test('browser links: a Chromium session gives only the page each open tab is on', () => {
  const urls = chromiumOpenTabs(session(
    inWindow(1, 10), page(10, 0, 'https://nhentai.net/g/111/'), page(10, 1, 'https://nhentai.net/g/222/'), on(10, 1),
    // Went back: the page it is on is the first one, not the last one loaded.
    inWindow(1, 11), page(11, 0, 'https://nhentai.net/g/333/'), page(11, 1, 'https://example.org/'), on(11, 1), on(11, 0),
    // A closed tab, and a tab in a closed window.
    inWindow(1, 12), page(12, 0, 'https://nhentai.net/g/444/'), on(12, 0), closed(16, 12),
    inWindow(2, 13), page(13, 0, 'https://nhentai.net/g/555/'), on(13, 0), closed(17, 2),
    // Front of the list trimmed by two: positions move down with it.
    inWindow(1, 14), page(14, 0, 'https://a.example/'), page(14, 1, 'https://b.example/'), page(14, 2, 'https://nhentai.net/g/666/'), on(14, 2), cmd(11, ints(14, 2)),
  ));
  assert.deepEqual(urls.sort(), ['https://nhentai.net/g/222/', 'https://nhentai.net/g/333/', 'https://nhentai.net/g/666/']);
});

test('browser links: a cut-off or foreign file gives nothing rather than failing', () => {
  assert.deepEqual(chromiumOpenTabs(Buffer.from('not a session file')), []);
  const whole = session(inWindow(1, 10), page(10, 0, 'https://nhentai.net/g/111/'), on(10, 0), inWindow(1, 11), page(11, 0, 'https://nhentai.net/g/222/'));
  assert.deepEqual(chromiumOpenTabs(whole.subarray(0, whole.length - 5)), ['https://nhentai.net/g/111/']);
});

test('browser links: a Firefox session gives open tabs only, not closed ones', () => {
  const state = {
    windows: [{
      tabs: [
        { index: 1, entries: [{ url: 'https://nhentai.net/g/111/' }, { url: 'https://nhentai.net/g/222/' }] },
        { index: 2, entries: [{ url: 'about:newtab' }, { url: 'https://www.xvideos.com/video.abc123/some_title' }] },
        { entries: [] },
      ],
      _closedTabs: [{ state: { index: 1, entries: [{ url: 'https://nhentai.net/g/999/' }] } }],
    }],
    _closedWindows: [{ tabs: [{ index: 1, entries: [{ url: 'https://nhentai.net/g/888/' }] }] }],
  };
  assert.deepEqual(firefoxOpenTabs(Buffer.from(JSON.stringify(state))), ['https://nhentai.net/g/111/', 'https://www.xvideos.com/video.abc123/some_title']);
  assert.deepEqual(firefoxOpenTabs(Buffer.from('{broken')), []);
});
