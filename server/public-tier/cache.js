// The shared cache (Valkey, secret valkey/url) for what every public pod would otherwise compute or fetch on its own:
// archive searches, full events, and the answers of the map layers that still come from the Windows pipeline. Also the
// archive's global budget (one counter for all pods).
// The cache is an optimisation only: when Valkey is unreachable every call answers "not cached" at once (no queue, no
// retry loop), and the pods carry on uncached.
import Redis from 'ioredis';

const PREFIX = 'nm:';
let redis = null, ok = false, lastError = null;

export function startCache(url = process.env.VALKEY_URL || '') {
  if (!url) { lastError = 'no VALKEY_URL'; return; }
  redis = new Redis(url, { lazyConnect: false, enableOfflineQueue: false, maxRetriesPerRequest: 1, connectTimeout: 3_000, commandTimeout: 500, retryStrategy: (n) => Math.min(5_000, 200 * n) });
  redis.on('ready', () => { ok = true; lastError = null; });
  redis.on('error', (e) => { ok = false; lastError = e.code || e.message; });
  redis.on('end', () => { ok = false; });
}

export async function getBuf(key) {
  if (!redis || !ok) return null;
  try { return await redis.getBuffer(PREFIX + key); } catch { return null; }
}
export async function setBuf(key, buf, ttlSec) {
  if (!redis || !ok) return;
  try { await redis.set(PREFIX + key, buf, 'EX', ttlSec); } catch { /* uncached */ }
}
// Counts one use in this minute's window; null when the cache is down (the caller decides what that means).
export async function countMinute(key) {
  if (!redis || !ok) return null;
  const k = `${PREFIX}${key}:${Math.floor(Date.now() / 60_000)}`;
  try { const [[, n]] = await redis.multi().incr(k).expire(k, 120).exec(); return Number(n); } catch { return null; }
}

export const cacheStatus = () => ({ configured: Boolean(redis), ok, lastError });
export async function stopCache() { try { await redis?.quit(); } catch { /* gone */ } }
