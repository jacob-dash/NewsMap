// The pipeline role (NM_ROLE=pipeline, the default off Windows; config.js) and the settings the Linux service needs.
// config.js is read once per process, so each case runs in a child of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { exampleKeys } from '../server/claudecli.js';
import { anubisBin, anubisEnv, gatewaySettings } from '../server/anubis.js';

const server = (f) => pathToFileURL(path.resolve(import.meta.dirname, '..', 'server', f)).href;
// Runs `code` (an ES module body) in a fresh node with `env` on top of a clean test environment; returns its stdout as JSON.
function child(code, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-role-'));
  try {
    const base = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NEWSMAP_STORE: 'memory' };
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: dir, env: { ...base, ...env }, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) return { error: (r.stderr || '').trim(), status: r.status };
    return JSON.parse(r.stdout.trim().split('\n').pop());
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the pipeline role turns every desktop part off and nobody on the machine is the owner', () => {
  const out = child(`const { config, ROLE } = await import(${JSON.stringify(server('config.js'))});
    console.log(JSON.stringify({ ROLE, agent: config.desktopAgent, localOwner: config.localOwner, notes: config.notesKey.enabled, watch: config.anime.watch,
      nova: config.nova.enabled, desktopDir: config.desktop.dir, netguard: config.netguard.enabled, tunnel: config.tunnel.enabled, sites: config.sites.enabled,
      vault: config.vault }));`,
  { NM_ROLE: 'pipeline', NOVA_DIR: '/x/waifu', DESKTOP_DIR: '/x/desk', NETGUARD_DIR: '/x/ng', TUNNEL_TASK: 't', VAULT_DIR: '/x/vault', VAULT_ENGINE_URL: 'http://10.0.0.5:9765' });
  assert.equal(out.error, undefined, out.error);
  assert.equal(out.ROLE, 'pipeline');
  for (const k of ['agent', 'localOwner', 'notes', 'watch', 'nova', 'netguard', 'tunnel', 'sites']) assert.equal(out[k], false, k);
  assert.equal(out.desktopDir, '');
  // The vault is served (VAULT_DIR or VAULT_ENGINE_URL) but its engine is not started here unless VAULT_KEEPALIVE=true.
  assert.equal(out.vault.enabled, true);
  assert.equal(out.vault.keepalive, false);
  assert.equal(out.vault.engineHost, '10.0.0.5');
  assert.equal(out.vault.port, 9765);
});

test('the full role is unchanged, and NM_LOCAL_OWNER and VAULT_KEEPALIVE override the defaults', () => {
  const code = `const { config } = await import(${JSON.stringify(server('config.js'))}); console.log(JSON.stringify({ agent: config.desktopAgent, localOwner: config.localOwner, keep: config.vault.keepalive, host: config.vault.engineHost, port: config.vault.port }));`;
  assert.deepEqual(child(code, { NM_ROLE: 'full', VAULT_DIR: '/x/vault' }), { agent: true, localOwner: true, keep: true, host: '127.0.0.1', port: 8765 });
  assert.deepEqual(child(code, { NM_ROLE: 'pipeline', NM_LOCAL_OWNER: 'true', VAULT_DIR: '/x/vault', VAULT_KEEPALIVE: 'true' }), { agent: false, localOwner: true, keep: true, host: '127.0.0.1', port: 8765 });
  assert.match(child(code, { NM_ROLE: 'desktop' }).error || '', /NM_ROLE must be one of full, pipeline/);
});

test('in the pipeline role a loopback request is not "this PC"', () => {
  const code = `const { thisPc } = await import(${JSON.stringify(server('auth.js'))}); const { isLocalRequest } = await import(${JSON.stringify(server('security.js'))});
    const req = { method: 'GET', headers: { host: 'localhost:3001' }, socket: { remoteAddress: '127.0.0.1', localPort: 3001 }, ip: '127.0.0.1', hostname: 'localhost' };
    console.log(JSON.stringify({ pc: thisPc(req), local: isLocalRequest(req) }));`;
  assert.deepEqual(child(code, { NM_ROLE: 'pipeline', PORT: '3001' }), { pc: false, local: false });
  assert.deepEqual(child(code, { NM_ROLE: 'full', PORT: '3001' }), { pc: true, local: true });
});

test('NM_CLUSTER_PEERS lets the pod network present the cluster key; nothing else besides loopback', () => {
  const out = child(`const { clusterPeer } = await import(${JSON.stringify(server('auth.js'))});
    console.log(JSON.stringify(['127.0.0.1', '::1', '10.42.3.4', '::ffff:10.42.0.9', '10.43.0.1', '192.168.1.5', '', 'x'].map(clusterPeer)));`,
  { NM_CLUSTER_PEERS: '10.42.0.0/16, 192.168.1.4' });
  assert.deepEqual(out, [true, true, true, true, false, false, false, false]);
  const none = child(`const { clusterPeer } = await import(${JSON.stringify(server('auth.js'))}); console.log(JSON.stringify(['127.0.0.1', '10.42.3.4'].map(clusterPeer)));`);
  assert.deepEqual(none, [true, false]);
});

test('the curated source lists are found next to the code when the data folder is elsewhere', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-data-'));
  try {
    const out = child(`const { allSources } = await import(${JSON.stringify(server('sources.js'))}); const s = allSources();
      console.log(JSON.stringify({ n: s.length, t4: s.filter((x) => x.tier === 4).length }));`, { NEWSMAP_DATA_DIR: empty });
    assert.equal(out.error, undefined, out.error);
    assert.ok(out.t4 > 100, `discovered sources loaded (${out.t4})`);
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});

test('the documented env names count as NewsMap\'s own, so the CLI child never gets them under systemd', () => {
  assert.deepEqual(exampleKeys('A=1\n#B_2=x\n  # C=\nlower=1\n# a comment = no\n'), ['A', 'B_2', 'C']);
  const keys = exampleKeys(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'deploy', 'linux', 'newsmap.env.example'), 'utf8'));
  for (const k of ['SESSION_SECRET', 'NEWSMAP_DATABASE_URL', 'OMNIROUTE_API_KEY', 'ANILIST_CLIENT_SECRET']) assert.ok(keys.includes(k), k);
  for (const k of ['PATH', 'HOME', 'CLAUDE_CONFIG_DIR']) assert.ok(!keys.includes(k), k);
});

test('Anubis: the Linux build by default off Windows, ANUBIS_BIN wins, its key lives in the data folder', () => {
  assert.match(anubisBin({}, 'win32', 'C:\\nm'), /anubis-1\.28\.2-windows-amd64[\\/]bin[\\/]anubis\.exe$/);
  assert.equal(anubisBin({}, 'linux', '/opt/sphere/newsmap'), path.join('/opt/sphere/newsmap', 'tools', 'anubis', 'anubis'));
  assert.equal(anubisBin({ ANUBIS_BIN: '/usr/local/bin/anubis' }, 'linux', '/x'), '/usr/local/bin/anubis');
  const cfg = { publicUrl: 'http://localhost:3000', port: 3001, bindHost: '127.0.0.1', publicHosts: ['news.example.test'], anubisEnabled: true };
  const env = anubisEnv(gatewaySettings(cfg, {}), '/opt/sphere/newsmap', { PATH: '/usr/bin', HOME: '/var/lib/sphere/newsmap', SESSION_SECRET: 'x', TMPDIR: '/tmp' }, '/var/lib/sphere/newsmap');
  assert.equal(env.ED25519_PRIVATE_KEY_HEX_FILE, path.join('/var/lib/sphere/newsmap', 'anubis-key.hex'));
  assert.equal(env.POLICY_FNAME, path.join('/opt/sphere/newsmap', 'security', 'anubis-policy.json'));
  assert.equal(env.SESSION_SECRET, undefined);
  assert.equal(env.TMPDIR, '/tmp');
});

test('the desktop-only routes are answered 404 in the pipeline role, before any of them is registered', () => {
  const src = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  const list = /const DESKTOP_ONLY = \[([^\]]+)\]/.exec(src)?.[1] || '';
  for (const p of ['/api/clipboard', '/api/desktop', '/streamwall', '/marketwall', '/api/notes', '/api/local-session', '/api/netguard', '/api/schedule', '/api/vault/browsers', '/api/anime/now']) assert.ok(list.includes(`'${p}'`), p);
  assert.ok(src.indexOf('app.use(DESKTOP_ONLY') < src.indexOf('animeRoutes(app)'));
  assert.ok(src.indexOf('app.use(DESKTOP_ONLY') < src.indexOf('extraRoutes(app)'));
});
