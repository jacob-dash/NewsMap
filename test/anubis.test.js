import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gatewaySettings, anubisEnv } from '../server/anubis.js';

const cfg = (over = {}) => ({ publicUrl: 'http://localhost:3000', publicHosts: ['news.example.test'], port: 3001, bindHost: '127.0.0.1', anubisEnabled: true, ...over });

test('gateway settings match what the supervisor computed', () => {
  const s = gatewaySettings(cfg(), {});
  assert.deepEqual(s, { port: 3001, host: '127.0.0.1', publicPort: 3000, anubisPort: 3002, publicHost: 'localhost:3000', redirectDomains: 'localhost:3000,127.0.0.1?3000,news.example.test', secure: true, anubis: true });
  assert.equal(gatewaySettings(cfg({ publicHosts: [] }), {}).secure, false, 'plain local use has no Secure cookie');
  assert.throws(() => gatewaySettings(cfg(), { ANUBIS_PORT: '3001' }), /ANUBIS_PORT/);
});

test('Anubis gets the edge address, SameSite=Lax, a per-host pass and none of the server\'s secrets', () => {
  const env = anubisEnv(gatewaySettings(cfg(), {}), 'C:\\nm', { PATH: 'p', SystemRoot: 'C:\\Windows', SESSION_SECRET: 'x', ANTHROPIC_API_KEY: 'y', EDGE_BIND: '127.0.0.1:3000' });
  assert.equal(env.BIND, '127.0.0.1:3002');
  assert.equal(env.TARGET, 'http://127.0.0.1:3001');
  assert.equal(env.COOKIE_SAME_SITE, 'Lax');
  assert.equal(env.JWT_RESTRICTION_HEADER, 'X-NewsMap-Pass-Scope');
  assert.equal(env.COOKIE_SECURE, 'true');
  assert.equal(env.GOMEMLIMIT, '32MiB');
  assert.equal(env.REDIRECT_DOMAINS, 'localhost:3000,127.0.0.1?3000,news.example.test');
  assert.match(env.ED25519_PRIVATE_KEY_HEX_FILE, /data[\\/]anubis-key\.hex$/);
  for (const k of ['SESSION_SECRET', 'ANTHROPIC_API_KEY', 'EDGE_BIND', 'USE_REMOTE_ADDRESS', 'CUSTOM_REAL_IP_HEADER', 'TARGET_HOST', 'COOKIE_SAME_SITE_MODE']) assert.equal(env[k], undefined, k);
  assert.equal(env.PATH, 'p');
});

test('the server starts Anubis itself only under NM_GATEWAY=self, after its port listens', () => {
  const src = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  assert.match(src, /process\.env\.NM_GATEWAY === 'self'/);
  assert.match(src, /app\.listen\([\s\S]*if \(selfGateway && config\.anubisEnabled\) startAnubis\(\)/);
});
