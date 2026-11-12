import dns from 'node:dns/promises';
import net from 'node:net';

// Feed URLs come from files anyone with disk access can edit, and from discovery. Refuse anything that is not plain
// http(s) to a public address, so a feed entry cannot be used to read services on this machine or the LAN.
// ALLOW_PRIVATE_FEEDS=true lifts this (tests, or a feed you host yourself). Callers check every redirect hop.
export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb') || v.startsWith('ff');
}
const checked = new Map(); // host -> { ok, until }
export async function assertPublicUrl(url) {
  if (process.env.ALLOW_PRIVATE_FEEDS === 'true') return;
  let u; try { u = new URL(url); } catch { throw new Error('Invalid feed URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Feed URL must be http(s)');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const hit = checked.get(host);
  if (hit && hit.until > Date.now()) { if (!hit.ok) throw new Error('Feed host is a private address'); return; }
  let addrs;
  if (net.isIP(host)) addrs = [host];
  else { try { addrs = (await dns.lookup(host, { all: true })).map((a) => a.address); } catch { return; } } // DNS trouble: let the fetch report it
  const ok = !addrs.some(isPrivateAddress);
  if (checked.size > 5000) checked.clear();
  checked.set(host, { ok, until: Date.now() + 10 * 60_000 });
  if (!ok) throw new Error('Feed host is a private address');
}

// Bound remote response bodies and cancel readers on every error path.
export async function readText(response, maxBytes = 4 * 1024 * 1024) {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Response exceeds size limit');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = []; let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('Response exceeds size limit');
      chunks.push(value);
    }
    return Buffer.concat(chunks, bytes).toString('utf8');
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function withPollDeadline(run, ms) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`poll deadline (${ms / 1000}s)`);
      controller.abort(error); reject(error);
    }, ms);
  });
  return Promise.race([Promise.resolve().then(() => run(controller.signal)), timeout]).finally(() => clearTimeout(timer));
}
