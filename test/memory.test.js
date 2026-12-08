import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Agent, fetch as undiciFetch } from 'undici';
import { sweepFetchPools, trackAgent } from '../server/memory.js';

const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });
const pools = () => { const a = globalThis[Symbol.for('undici.globalDispatcher.1')]; const k = Object.getOwnPropertySymbols(a).find((s) => s.description === 'clients'); return a[k]; };

test('idle fetch pools are closed; a site with a request in flight keeps its pool and works afterwards', async (t) => {
  if (!(pools() instanceof Map) || ![...pools().values()].every((p) => p?.stats)) return t.skip('this Node version manages fetch pools itself');
  sweepFetchPools();
  const quick = [];
  for (let i = 0; i < 5; i++) quick.push(await listen((_q, r) => { r.setHeader('Connection', 'close'); r.end('ok'); }));
  const slow = await listen((_q, r) => setTimeout(() => r.end('slow'), 400));
  const url = (s) => `http://127.0.0.1:${s.address().port}/`;
  try {
    for (const s of quick) assert.equal(await (await fetch(url(s))).text(), 'ok');
    const before = pools().size;
    assert.ok(before >= 5);
    const pending = fetch(url(slow)).then((r) => r.text());
    await new Promise((r) => setTimeout(r, 150)); // the quick connections have closed; the slow request is in flight
    assert.equal(sweepFetchPools(), before);
    assert.equal(pools().size, 1);
    assert.equal(await pending, 'slow');
    assert.equal(await (await fetch(url(quick[0]))).text(), 'ok', 'a swept site is reachable again');
  } finally { for (const s of [...quick, slow]) { s.closeAllConnections(); s.close(); } }
});

test('a tracked undici Agent (safeFetch) has its idle pools swept too', async () => {
  const agent = trackAgent(new Agent());
  const clients = () => agent[Object.getOwnPropertySymbols(agent).find((s) => s.description === 'clients')];
  const servers = [];
  for (let i = 0; i < 3; i++) servers.push(await listen((_q, r) => { r.setHeader('Connection', 'close'); r.end('ok'); }));
  try {
    for (const s of servers) assert.equal(await (await undiciFetch(`http://127.0.0.1:${s.address().port}/`, { dispatcher: agent })).text(), 'ok');
    assert.equal(clients().size, 3);
    await new Promise((r) => setTimeout(r, 100));
    sweepFetchPools();
    assert.equal(clients().size, 0);
    assert.equal(await (await undiciFetch(`http://127.0.0.1:${servers[0].address().port}/`, { dispatcher: agent })).text(), 'ok', 'a swept site is reachable again');
  } finally { for (const s of servers) { s.closeAllConnections(); s.close(); } await agent.close(); }
});
