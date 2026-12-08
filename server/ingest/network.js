import dns from 'node:dns';
import dnsp from 'node:dns/promises';
import net from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { trackAgent } from '../memory.js';

// Feed URLs come from files anyone with disk access can edit, from discovery, and from redirects chosen by remote
// servers. Refuse anything that is not plain http(s) to a public address, so a feed entry cannot be used to read
// services on this machine or the LAN. The address is checked twice: once up front (assertPublicUrl, which also
// covers address literals) and again on the address the connection really uses (safeFetch's lookup, and curl's
// --resolve pin), so a host whose DNS answer changes between the two (rebinding) gets nowhere.
// ALLOW_PRIVATE_FEEDS=true lifts this (tests, or a feed you host yourself). Callers check every redirect hop.
const allowPrivate = () => process.env.ALLOW_PRIVATE_FEEDS === 'true';

function v4Private(ip) {
  const [a, b, c] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}
// An IPv6 address as its eight 16-bit groups, or null when it is not one.
export function ipv6Groups(input) {
  let s = String(input).toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!net.isIPv6(s)) return null;
  const tail4 = s.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (tail4) { const [a, b, c, d] = tail4.slice(1).map(Number); s = `${s.slice(0, -tail4[0].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`; }
  const gap = s.includes('::'), [head, tail = ''] = s.split('::');
  const h = head ? head.split(':') : [], t = gap && tail ? tail.split(':') : [];
  const groups = [...h, ...Array(gap ? 8 - h.length - t.length : 0).fill('0'), ...t].map((x) => parseInt(x, 16));
  return groups.length === 8 && groups.every((n) => n >= 0 && n <= 0xffff) ? groups : null;
}
export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) return v4Private(ip);
  const g = ipv6Groups(ip);
  if (!g) return true; // not an address we understand: refuse
  const v4 = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zeros = (from, to) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 5) && g[5] === 0xffff) return v4Private(v4(g[6], g[7])); // IPv4-mapped, in either spelling
  if (zeros(0, 6)) return true; // ::, ::1 and the old IPv4-compatible form
  if (g[0] === 0x64 && g[1] === 0xff9b) return !(zeros(2, 6) && !v4Private(v4(g[6], g[7]))); // NAT64: judge the IPv4 inside; local-use prefix refused
  if (g[0] === 0x2002) return v4Private(v4(g[1], g[2])); // 6to4 carries an IPv4 address too
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true; // Teredo tunnels, documentation range
  if (g[0] === 0x100 && zeros(1, 4)) return true; // discard prefix
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00;
}

const checked = new Map(); // host -> { ok, addrs, until }
const refuse = (host) => Object.assign(new Error(`Feed host ${host} is a private address`), { code: 'EPRIVATE' });
// Resolves when the URL is http(s) to a public host, with the checked addresses ([] when the check is switched off).
export async function assertPublicUrl(url) {
  let u; try { u = new URL(url); } catch { throw new Error('Invalid feed URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Feed URL must be http(s)');
  // user:pass@ and backslashes are where URL parsers disagree about the host; no real feed needs either.
  if (u.username || u.password || String(url).includes('\\')) throw new Error('Feed URL must not contain credentials or backslashes');
  if (allowPrivate()) return [];
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const hit = checked.get(host);
  if (hit && hit.until > Date.now()) { if (!hit.ok) throw refuse(host); return hit.addrs; }
  let addrs;
  if (net.isIP(host)) addrs = [host];
  else {
    // A name that does not resolve is refused here too: nothing may be fetched from an address that was never checked.
    try { addrs = (await dnsp.lookup(host, { all: true })).map((a) => a.address); }
    catch (e) { throw Object.assign(new Error(`DNS lookup failed for ${host} (${e.code || e.message})`), { code: e.code }); }
  }
  const ok = addrs.length > 0 && !addrs.some(isPrivateAddress);
  if (checked.size > 5000) checked.clear();
  checked.set(host, { ok, addrs, until: Date.now() + 10 * 60_000 });
  if (!ok) throw refuse(host);
  return addrs;
}

// The lookup every safeFetch connection uses: the same check, on the answer the socket is about to connect to.
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, list) => {
    if (err) return callback(err);
    if (!allowPrivate() && (!list.length || list.some((a) => isPrivateAddress(a.address)))) return callback(refuse(hostname));
    if (options?.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}
const agent = trackAgent(new Agent({ connect: { lookup: guardedLookup } })); // idle per-site pools swept (memory.js)
// fetch for addresses that come from feeds and remote servers. Redirects are the caller's to follow (and check).
export const safeFetch = (url, init = {}) => undiciFetch(url, { ...init, dispatcher: agent });
export const isRefused = (e) => e?.code === 'EPRIVATE' || e?.cause?.code === 'EPRIVATE';

// Follows redirects by hand so every hop passes the public-address check.
export async function fetchPublic(url, init = {}, maxRedirects = 5) {
  for (let hop = 0; ; hop++) {
    await assertPublicUrl(url);
    const res = await safeFetch(url, { ...init, redirect: 'manual' });
    const to = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!to) return res;
    await res.body?.cancel().catch(() => {});
    if (hop >= maxRedirects) throw new Error('Too many redirects');
    url = new URL(to, url).href;
  }
}

// Bound remote response bodies and cancel readers on every error path.
export async function readBytes(response, maxBytes = 4 * 1024 * 1024) {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Response exceeds size limit');
  }
  if (!response.body) return Buffer.alloc(0);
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
    return Buffer.concat(chunks, bytes);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
export const readText = async (response, maxBytes) => (await readBytes(response, maxBytes)).toString('utf8');

// Text in the charset it declares: the Content-Type header, else the XML declaration or an HTML meta tag. Feeds in
// windows-1251, GBK, Shift_JIS, ISO-8859-x and so on used to be read as UTF-8 and arrived garbled. Servers often
// label UTF-8 as ISO-8859-1, so a body that is valid UTF-8 is kept as UTF-8 (real single- or double-byte text is
// almost never valid UTF-8 by accident).
const utf8Strict = new TextDecoder('utf-8', { fatal: true });
export function decodeText(buf, contentType = '') {
  const head = buf.subarray(0, 512).toString('latin1');
  const declared = (/charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1] || /<\?xml[^>]*\bencoding\s*=\s*["']([\w.:-]+)/i.exec(head)?.[1] || /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1] || '').toLowerCase();
  if (!declared || declared === 'utf-8' || declared === 'utf8') return buf.toString('utf8');
  try { return utf8Strict.decode(buf); } catch { /* not UTF-8: use the declared charset */ }
  try { return new TextDecoder(declared).decode(buf); } catch { return buf.toString('utf8'); } // unknown label
}
export const readDecoded = async (response, maxBytes) => decodeText(await readBytes(response, maxBytes), response.headers.get('content-type') || '');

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
