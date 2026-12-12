import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { clients, broadcast, openStream, wire } from '../server/stream.js';

const source = (i, kind) => ({ sourceId: `s${i}`, name: `Outlet ${i}`, title: `Report number ${i} `.repeat(8), url: `https://example.com/${i}`, ts: new Date(1e12 + i * 1000).toISOString(), ...(kind ? { kind } : {}) });
const bigEvent = (id, n) => ({ id, headline: 'Big story', sourceCount: n, sources: Array.from({ length: n }, (_, i) => source(i, i === 3 ? 'government' : '')), updates: Array.from({ length: 60 }, (_, i) => ({ ts: new Date(1e12 + i).toISOString(), headline: `update ${i}` })) });

test('wire keeps the newest sources and the official ones, and leaves small events alone', () => {
  const small = { id: 'a', sources: [source(1)], updates: [] };
  { const { tags, ...rest } = wire(small); assert.deepEqual(rest, small); assert.ok(tags); assert.equal(small.tags, undefined); } // a copy with the filter tags
  const big = bigEvent('b', 2000), w = wire(big);
  assert.equal(w.partial, true);
  assert.equal(w.sourceCount, 2000);
  assert.ok(w.sources.length <= 50 && w.updates.length === 20);
  assert.equal(w.sources.at(-1).sourceId, 's1999');
  assert.ok(w.sources.some((s) => s.kind === 'government'));
  assert.ok(JSON.stringify(w).length < 40_000, 'a huge event stays small on the wire');
  assert.equal(big.sources.length, 2000, 'the stored event is untouched');
});

test('a burst of large updates neither drops a slow reader nor loses the latest state', async () => {
  const server = http.createServer((req, res) => openStream(req, res, { hello: true }));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const req = http.get({ host: '127.0.0.1', port: server.address().port, path: '/' });
  const [res] = await once(req, 'response');
  res.pause(); // a reader that takes nothing for a while
  while (!clients.size) await new Promise((r) => setTimeout(r, 5));
  let closed = false; res.on('close', () => { closed = true; });

  // What used to cut every stream: megabytes of updates written in one go.
  for (let round = 0; round < 40; round++) for (const id of ['x', 'y']) broadcast('event.update', { ...bigEvent(id, 2000), round });
  broadcast('event.new', { id: 'n', sources: [], updates: [], round: 0 });
  broadcast('event.update', { id: 'n', sources: [], updates: [], round: 1 });
  for (let i = 0; i < 10; i++) broadcast('status', { n: i });
  const [, c] = [...clients][0];
  assert.ok(c.queue.size <= 4, `the queue holds one message per subject, not one per write (${c.queue.size})`);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(closed, false, 'the slow reader is still connected');

  let text = ''; res.setEncoding('utf8'); res.on('data', (d) => { text += d; }); res.resume();
  const until = Date.now() + 5000;
  while (!/"n":9/.test(text) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  const frames = text.split('\n\n').filter((f) => f.startsWith('event:') || f.startsWith('retry:')).map((f) => ({ type: f.match(/event: (\S+)/)[1], data: JSON.parse(f.slice(f.indexOf('data: ') + 6)) }));
  assert.match(text, /^retry: 1000\n/);
  const last = (id) => frames.filter((f) => f.data.id === id).at(-1);
  assert.equal(last('x').data.round, 39); assert.equal(last('y').data.round, 39);
  assert.deepEqual([last('n').type, last('n').data.round], ['event.new', 1], 'a queued new event stays "new" with its latest content');
  assert.equal(frames.filter((f) => f.type === 'status').at(-1).data.n, 9);
  assert.equal(c.queue.size, 0);
  assert.equal(closed, false);

  req.destroy(); server.close();
  while (clients.size) await new Promise((r) => setTimeout(r, 5));
});
