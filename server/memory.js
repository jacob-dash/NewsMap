import v8 from 'node:v8';

// Save and restart while there is still headroom, rather than dying at V8's limit.
export function startMemoryGuard(flush) {
  const configured = Number(process.env.MEMORY_RESTART_MB) || 1536;
  const limit = Math.min(Math.max(256, configured) * 1048576, v8.getHeapStatistics().heap_size_limit * 0.65);
  let lastLog = 0;
  const timer = setInterval(() => {
    const mem = process.memoryUsage();
    if (Date.now() - lastLog > 5 * 60_000) {
      console.log(`[memory] heap=${Math.round(mem.heapUsed / 1048576)}MB rss=${Math.round(mem.rss / 1048576)}MB restart-at=${Math.round(limit / 1048576)}MB`);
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
