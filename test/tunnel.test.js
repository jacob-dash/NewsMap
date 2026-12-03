import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shapeReady } from '../server/tunnel.js';

test('tunnel is up only with a 200 and at least one edge connection', () => {
  assert.deepEqual(shapeReady(200, { status: 200, readyConnections: 4, connectorId: 'abc' }), { state: 'up', connections: 4, connector: 'abc' });
  assert.equal(shapeReady(503, { status: 503, readyConnections: 0 }).state, 'degraded');
  assert.equal(shapeReady(200, { readyConnections: 0 }).state, 'degraded');
});

test('tunnel readiness ignores junk from the metrics server', () => {
  assert.deepEqual(shapeReady(200, { readyConnections: 'lots', connectorId: 42 }), { state: 'degraded', connections: 0, connector: '' });
  assert.deepEqual(shapeReady(200, null), { state: 'degraded', connections: 0, connector: '' });
  assert.equal(shapeReady(200, { readyConnections: -3 }).connections, 0);
});
