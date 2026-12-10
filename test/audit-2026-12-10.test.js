import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Fixes from the 2026-12-10 audit.
const { config } = await import('../server/config.js');
const auth = await import('../server/auth.js');
const security = await import('../server/security.js');
const { ensureClusterKey, CLUSTER_HEADER } = await import('../server/cluster-key.js');
const edge = await import('../server/edge.js');
const { stripHtml } = await import('../server/util.js');
const { layerPath, LAYERS } = await import('../server/public-tier/layers.js');
const { siteEnv } = await import('../server/animesite.js');

const req = (over = {}) => ({
  method: 'GET', url: '/api/status', originalUrl: over.url || '/api/status',
  socket: { remoteAddress: '127.0.0.1', localPort: config.port, ...over.socket },
  headers: { host: `localhost:${config.port}`, ...over.headers },
  ...Object.fromEntries(Object.entries(over).filter(([k]) => !['socket', 'headers'].includes(k))),
});

test('a request that came in from the cluster is never this PC', () => {
  assert.ok(config.cluster.port && config.cluster.port !== config.port);
  assert.equal(auth.thisPc(req()), true, 'a program on this PC still is');
  // hostlink ends on the cluster node port: loopback socket, loopback Host, no relay headers, and still not this PC
  assert.equal(auth.thisPc(req({ socket: { localPort: config.cluster.port } })), false);
  assert.equal(security.isLocalRequest(req({ socket: { localPort: config.cluster.port } })), false);
  // what the cluster edge passes on (through the gateway, to the main node port) carries its mark
  assert.equal(auth.thisPc(req({ headers: { [edge.VIA_HEADER]: 'cluster' } })), false);
  assert.equal(auth.isAuthed(req({ socket: { localPort: config.cluster.port } })), false);
});

test("the cluster's key opens the AniList routes and the status, nothing else", () => {
  ensureClusterKey();
  const key = fs.readFileSync(config.cluster.keyFile, 'utf8').trim();
  assert.match(key, /^[a-f0-9]{64}$/);
  const cl = (over = {}) => req({ ...over, socket: { localPort: config.cluster.port, ...over.socket }, headers: { [CLUSTER_HEADER]: key, ...over.headers } });
  assert.equal(auth.clusterOwner(cl()), true);
  assert.equal(auth.isAuthed(cl()), true);
  assert.equal(auth.session(cl()).local, undefined, 'not the this-PC session');
  assert.equal(auth.clusterOwner(cl({ url: '/api/anime/watching' })), true);
  assert.equal(auth.clusterOwner(cl({ url: '/api/anime/watched', method: 'POST' })), true);
  for (const url of ['/api/notes', '/api/clipboard', '/api/admin/sources', '/api/desktop/windows', '/vault/', '/api/status/../notes'])
    assert.equal(auth.clusterOwner(cl({ url })), false, url);
  assert.equal(auth.clusterOwner(cl({ method: 'POST' })), false, 'the status is read only');
  // a wrong key, the main port, a marked (edge) request, a public Host
  assert.equal(auth.clusterOwner(cl({ headers: { [CLUSTER_HEADER]: 'a'.repeat(64) } })), false);
  assert.equal(auth.clusterOwner(cl({ headers: { [CLUSTER_HEADER]: '' } })), false);
  assert.equal(auth.clusterOwner(cl({ socket: { localPort: config.port } })), false);
  assert.equal(auth.clusterOwner(cl({ headers: { [edge.VIA_HEADER]: 'cluster' } })), false);
  assert.equal(auth.clusterOwner(cl({ headers: { host: 'news.spherein.space' } })), false);
  assert.equal(auth.clusterOwner(cl({ socket: { remoteAddress: '10.42.0.9' } })), false);
  // without the key file there is no key
  const moved = `${config.cluster.keyFile}.away`;
  fs.renameSync(config.cluster.keyFile, moved);
  try { assert.equal(auth.clusterOwner(cl()), false); } finally { fs.renameSync(moved, config.cluster.keyFile); }
});

test('the edge takes neither the cluster mark nor the cluster key from a client', () => {
  const r = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'news.spherein.space', [edge.VIA_HEADER]: 'x', [CLUSTER_HEADER]: 'k', accept: '*/*' } };
  const plain = edge.forwardHeaders(r);
  assert.equal(plain[edge.VIA_HEADER], undefined);
  assert.equal(plain[CLUSTER_HEADER], undefined);
  assert.equal(plain.accept, '*/*');
  assert.equal(edge.forwardHeaders(r, false, 'cluster')[edge.VIA_HEADER], 'cluster');
});

test('another site cannot frame this PC as the owner', () => {
  const nav = (dest) => req({ url: '/', headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': dest } });
  assert.equal(auth.thisPc(nav('document')), true, 'a link from elsewhere still opens the page');
  assert.equal(auth.thisPc(nav('iframe')), false);
  assert.equal(auth.thisPc(nav('embed')), false);
  assert.equal(auth.thisPc(req({ headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } })), false);
});

test('a character reference that is no character does not throw', () => {
  assert.equal(stripHtml('a &#99999999; b'), 'a � b');
  assert.equal(stripHtml('&#55296;'), '�');
  assert.equal(stripHtml('&#233;'), 'é');
});

test('a map layer is asked for, and kept, by the parameters its route reads', () => {
  const p = (u, allowed) => { const url = new URL(u, 'http://x'); return layerPath(url.pathname, url.searchParams, allowed); };
  const traffic = LAYERS.find(([re]) => re.test('/api/traffic'))[2];
  assert.equal(p('/api/traffic?z=3&bbox=1,2,3,4&junk=1&cb=99', traffic), p('/api/traffic?bbox=1,2,3,4&z=3', traffic));
  assert.equal(p('/api/traffic?bbox=1,2,3,4&z=3', traffic), '/api/traffic?bbox=1%2C2%2C3%2C4&z=3');
  assert.equal(p('/api/elections?x=1', []), '/api/elections');
  assert.equal(p(`/api/happenings/city?key=${'k'.repeat(500)}`, ['key']).length, '/api/happenings/city?key='.length + 200);
  // every layer path has a rule, and the catch-all keeps nothing
  for (const path of ['/api/traffic', '/api/traffic/track', '/api/traffic/near', '/api/context', '/api/context/fires', '/api/context/cables', '/api/context/bases', '/api/context/cameras', '/api/context/near', '/api/happenings', '/api/happenings/city', '/api/elections'])
    assert.ok(LAYERS.find(([re]) => re.test(path))[1] > 0, path);
  assert.equal(LAYERS.find(([re]) => re.test('/api/context/camera'))[1], 0);
  assert.equal(LAYERS.find(([re]) => re.test('/api/traffic/whatever'))[1], 0);
});

test("the anime site does not get NewsMap's own settings", () => {
  const env = { PATH: 'p', DATABASE_URL: 'secret', NVIDIA_API_KEY: 'secret', ANIME_SITE_PORT: '8796', SystemRoot: 'w' };
  const out = siteEnv({ animdl: path.join('x', 'animdl') }, env, new Set(['DATABASE_URL', 'NVIDIA_API_KEY', 'ANIME_SITE_PORT']));
  assert.deepEqual(Object.keys(out).sort(), ['ANIMDL_DIR', 'ANIME_SITE_PORT', 'PATH', 'SystemRoot']);
});
