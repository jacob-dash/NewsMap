import v8 from 'node:v8';

// Save and restart while there is still headroom, rather than dying at V8's limit.
export function startMemoryGuard(flush) {
  const configured = Number(process.env.MEMORY_RESTART_MB) || 1536;
  const limit = Math.min(Math.max(256, configured) * 1048576, v8.getHeapStatistics().heap_size_limit * 0.65);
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
    try { flush(); } catch (e) { console.error('[memory] Save before restart failed:', e.code || 'filesystem error'); }
    setTimeout(() => process.exit(1), 250);
  }, 15_000);
  timer.unref();
  return timer;
}

// On Node 22 the built-in fetch keeps a connection pool for every site it has ever talked to (about 27 KB each, more
// with TLS) and never lets one go, even long after the connection closed. This server polls thousands of feeds, so
// that grew by tens of MB an hour until the restart above. Once a minute, pools with no connection and no request
// are closed and forgotten; the next request to that site simply opens a new one. Newer Node versions do this by
// themselves (their table has a different shape, which this leaves alone).
export function sweepFetchPools() {
  const agent = globalThis[Symbol.for('undici.globalDispatcher.1')];
  if (!agent) return 0;
  const key = Object.getOwnPropertySymbols(agent).find((s) => s.description === 'clients');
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
export function startFetchPoolSweep() { setInterval(sweepFetchPools, 60_000).unref(); }
