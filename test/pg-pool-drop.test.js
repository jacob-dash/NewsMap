// 2026-12-22: PostgreSQL's connection dropped while a pooled client was out on loan, and the "error" it emitted had no
// listener (pg-pool takes its own off for the length of a loan), so node ended: NewsMap, and with it Nova's Discord
// bridge, went down on a busy evening. A stand-in server on loopback that accepts a session and hangs up.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

const sockets = [];
const message = (type, body = Buffer.alloc(0)) => { const head = Buffer.alloc(5); head.write(type); head.writeInt32BE(body.length + 4, 1); return Buffer.concat([head, body]); };
const server = net.createServer((s) => {
  sockets.push(s);
  s.on('error', () => {});
  s.once('data', () => s.write(Buffer.concat([message('R', Buffer.from([0, 0, 0, 0])), message('Z', Buffer.from('I'))])));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.NEWSMAP_DATABASE_URL = `postgresql://u:p@127.0.0.1:${server.address().port}/x`;
const { getPool, closePool } = await import('../server/pg/conn.js');
after(async () => { for (const s of sockets) s.destroy(); server.close(); await closePool(); });

test('a connection that drops while a pooled client is in use is not an unhandled error', async () => {
  const client = await getPool().connect();
  assert.ok(client.listenerCount('error') > 0, 'someone listens while the client is out');
  const gone = new Promise((r) => client.once('end', r));
  for (const s of sockets) s.destroy();
  await gone;
  await assert.rejects(client.query('SELECT 1'));
  client.release(true);
});
