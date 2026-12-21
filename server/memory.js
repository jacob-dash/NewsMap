import v8 from 'node:v8';
import { shutdown } from './shutdown.js';

// Save and restart while there is still headroom, rather than dying at V8's limit. The way out is shutdown(1): every
// save hook is awaited before the exit (it used to exit 250 ms after a flush it did not wait for), and sphere-run
// starts the server again. limitMb/everyMs/stop are for tests.
export function startMemoryGuard({ limitMb, everyMs = 15_000, stop = (code, why) => shutdown(code, why) } = {}) {
  const configured = Number(process.env.MEMORY_RESTART_MB) || 1536;
  const limit = limitMb ? limitMb * 1048576 : Math.min(Math.max(256, configured) * 1048576, v8.getHeapStatistics().heap_size_limit * 0.65);
  let lastLog = 0;
  const timer = setInterval(() => {
    const mem = process.memoryUsage();
    if (Date.now() - lastLog > 5 * 60_000) {
      console.log(`[memory] heap=${Math.round(mem.heapUsed / 1048576)}MB of ${Math.round(mem.heapTotal / 1048576)}MB rss=${Math.round(mem.rss / 1048576)}MB buffers=${Math.round(mem.arrayBuffers / 1048576)}MB other-native=${Math.round((mem.external - mem.arrayBuffers) / 1048576)}MB restart-at=${Math.round(limit / 1048576)}MB`);
      lastLog = Date.now();
    }
    if (mem.heapUsed < limit) return;
    clearInterval(timer);
    console.error('[memory] Restarting before heap exhaustion; saving pending state.');
    stop(1, 'memory');
  }, everyMs);
  timer.unref();
  return timer;
}

// An undici Agent keeps a connection pool for every site it has ever talked to (about 27 KB each, more with TLS) and
// never lets one go, even long after the connection closed (undici's own comment calls it "a tiny memory leak"). This
// server polls thousands of feeds through two agents: Node 22's built-in fetch, and safeFetch's own Agent
// (ingest/network.js, registered with trackAgent). The second one was never swept and held 56 MB on 2026-12-06. Once
// a minute, pools with no connection and no request are closed and forgotten; the next request to that site simply
// opens a new one. Newer Node versions do this for the built-in fetch (their table has a different shape, which this
// leaves alone).
const agents = new Set();
export function trackAgent(agent) { agents.add(agent); return agent; }
function sweepAgent(agent) {
  const key = agent && Object.getOwnPropertySymbols(agent).find((s) => s.description === 'clients');
  const pools = key && agent[key];
  if (!(pools instanceof Map)) return 0;
  let closed = 0;
  for (const [origin, pool] of pools) {
    const s = pool?.stats;
    if (!s || typeof pool.close !== 'function' || s.connected || s.running || s.pending || s.queued) continue;
    pools.delete(origin);
    pool.close().catch(() => {});
    closed++;
  }
  return closed;
}
export function sweepFetchPools() {
  let closed = sweepAgent(globalThis[Symbol.for('undici.globalDispatcher.1')]);
  for (const a of agents) closed += sweepAgent(a);
  return closed;
}
export function startFetchPoolSweep() { setInterval(sweepFetchPools, 60_000).unref(); }
