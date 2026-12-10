// Doujin/Media Vault. The archive itself is a separate local program (Python, in VAULT_DIR) that listens on
// loopback only and keeps its files outside this repository. NewsMap starts it and shows it under /vault to
// signed-in users, so it sits behind the same gateway, login and headers as everything else. No Claude tokens.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from './config.js';
import { collectBrowserLinks } from './browserlinks.js';

const PREFIX = '/vault';
// The Host the engine is asked with: its own address (127.0.0.1:8765 unless VAULT_ENGINE_URL says otherwise).
const engineHostHeader = () => `${config.vault.engineHost.includes(':') ? `[${config.vault.engineHost}]` : config.vault.engineHost}:${config.vault.port}`;
const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control'];
// The Images page's upload: one picture as the raw request body (not JSON), passed through as it is.
export const UPLOAD = /^\/api\/images\/upload\/?$/;
const UPLOAD_MAX = 64 * 1024 * 1024;
let child = null, lastError = '', startedAt = null;

const listening = () => new Promise((resolve) => {
  const s = net.connect({ host: config.vault.engineHost, port: config.vault.port });
  s.setTimeout(1500);
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('timeout', () => { s.destroy(); resolve(false); });
  s.once('error', () => resolve(false));
});

async function launch() {
  const again = (ms) => setTimeout(launch, ms).unref();
  // Already up (started by hand, or left over from a previous run): use it as it is.
  if (child || await listening()) return again(30_000);
  const script = path.join(config.vault.dir, 'server', 'vault.py');
  if (!fs.existsSync(script)) { lastError = 'VAULT_DIR has no server/vault.py'; console.warn(`[vault] ${lastError}`); return; }
  // The engine gets its own small environment: none of NewsMap's keys or secrets are passed on.
  const env = { VAULT_PORT: String(config.vault.port), PYTHONIOENCODING: 'utf-8' };
  // The one exception: the gate secret that lets NewsMap, and nothing else, ask for a GitHub unlock (see vault.py).
  if (config.vault.host && config.vault.gateSecret) env.VAULT_GATE_SECRET = config.vault.gateSecret;
  // With a public name it is the only way in: no short local name, and direct visits on this PC are sent there.
  if (config.vault.host) Object.assign(env, { VAULT_ALIAS: '', VAULT_PUBLIC_URL: `https://${config.vault.host}` });
  for (const k of ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'VAULT_DATA', 'VAULT_VIDEO_SITES']) if (process.env[k]) env[k] = process.env[k];
  child = spawn(config.vault.python, [script], { cwd: config.vault.dir, env, windowsHide: true, stdio: 'ignore' });
  startedAt = new Date().toISOString();
  console.log(`[vault] engine started (PID ${child.pid}) on 127.0.0.1:${config.vault.port}`);
  child.once('error', (e) => { lastError = `cannot start ${config.vault.python}: ${e.code || e.message}`; console.warn(`[vault] ${lastError}`); child = null; again(60_000); });
  // 75 is a Lock (by hand or the idle lock): back at once, locked, so the next click can open it again.
  child.once('exit', (code) => { if (!child) return; child = null; if (code === 75) { console.log('[vault] locked; engine restarting'); return again(500); } lastError = `engine exited (${code})`; console.warn(`[vault] ${lastError}`); again(15_000); });
}

export function startVault() {
  if (!config.vault.keepalive) {
    if (config.vault.enabled) console.log(`[vault] engine not started here (${config.vault.dir ? 'VAULT_KEEPALIVE=false' : 'no VAULT_DIR'}); using http://${engineHostHeader()}`);
    return;
  }
  process.once('exit', () => { const c = child; child = null; c?.kill(); });
  launch();
}
export const vaultStatus = () => ({ enabled: config.vault.enabled, keepalive: config.vault.keepalive, engine: `http://${engineHostHeader()}`, managed: Boolean(child), startedAt, lastError });

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const notice = (res, status, text) => res.status(status).set('Cache-Control', 'no-store').type('html')
  .send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Vault</title><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#0d0d0d;color:#d9d9d9;font:15px system-ui,sans-serif"><p>${esc(text)}</p>`);

// Forwards one request to the engine. The caller has already checked the session. Only what the engine needs is
// passed along: no cookies, no client address, no Origin. The marker header is what the engine accepts from its
// own addon; a browser page cannot set it across sites.
export const proxyVault = (req, res, opts) => proxyVaultAt(req, res, PREFIX, typeof opts === 'object' ? opts : {});
// prefix '' when the vault is the whole site (its own public name): its pages then need no rewriting.
// autoWake: the caller (routes/vault.js) lets this page shell start the lock screen's unlock without a click.
// guest: a guest-link holder's read. The engine then doesn't count it as use, so a guest browsing an open library
// can't hold the idle lock off.
export function proxyVaultAt(req, res, prefix, { autoWake = false, guest = false } = {}) {
  if (!['GET', 'HEAD', 'POST', 'DELETE'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
  const headers = { host: engineHostHeader(), 'x-doujinvault': '1', ...(guest ? { 'x-vault-guest': '1' } : {}) };
  for (const h of ['range', 'if-range']) if (req.headers[h]) headers[h] = req.headers[h];
  let body = null;
  const raw = req.method === 'POST' && UPLOAD.test(req.path);
  if (raw) {
    const n = Number(req.headers['content-length']);
    if (n > UPLOAD_MAX) return res.status(413).set('Cache-Control', 'no-store').json({ error: 'file too large (64 MB at most)' });
    headers['content-type'] = String(req.headers['content-type'] || 'application/octet-stream').slice(0, 100);
    if (n > 0) headers['content-length'] = n;
  } else if (req.method === 'POST') {
    body = Buffer.from(JSON.stringify(req.body ?? {}));
    headers['content-type'] = 'application/json';
    headers['content-length'] = body.length;
  }
  const up = http.request({ host: config.vault.engineHost, port: config.vault.port, method: req.method, path: req.url, headers, timeout: 30_000 }, (r) => {
    const type = String(r.headers['content-type'] || '');
    if (type.startsWith('text/html')) {
      // The page shell: point its absolute paths at the prefix and tell its script where it lives.
      const parts = [];
      let size = 0;
      r.on('data', (c) => { size += c.length; if (size > 512 * 1024) { up.destroy(); return; } parts.push(c); });
      r.on('end', () => {
        const page = Buffer.concat(parts).toString('utf8');
        let html = !prefix ? page : page.replace(/\b(href|src)="\/(?!\/)/g, `$1="${prefix}/`).replace('<html lang="en">', `<html lang="en" data-base="${prefix}">`);
        if (autoWake) html = html.replace('<html lang="en"', '<html lang="en" data-wake="auto"');
        res.status(r.statusCode).set('Cache-Control', 'no-store').type('html').send(html);
      });
      return;
    }
    res.status(r.statusCode);
    for (const h of PASS_HEADERS) if (r.headers[h]) res.set(h, r.headers[h]);
    if (!r.headers['cache-control'] || req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    r.pipe(res);
  });
  up.on('timeout', () => up.destroy(new Error('timeout')));
  up.on('error', () => {
    if (res.headersSent) return res.destroy();
    if (req.path.startsWith('/api/')) return res.status(502).set('Cache-Control', 'no-store').json({ error: 'The vault is not running' });
    notice(res, 502, 'The vault is starting or not running. Try again in a moment.');
  });
  res.on('close', () => up.destroy());
  if (!raw) return up.end(body || undefined);
  if (headers['content-length']) return req.pipe(up);
  // No length given (a proxy on the way sent it chunked): collect it first, the engine needs the length.
  const parts = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > UPLOAD_MAX) { req.destroy(); up.destroy(); if (!res.headersSent) res.status(413).set('Cache-Control', 'no-store').json({ error: 'file too large (64 MB at most)' }); return; }
    parts.push(c);
  });
  req.on('end', () => { if (size > UPLOAD_MAX) return; const all = Buffer.concat(parts); up.setHeader('content-length', all.length); up.end(all); });
  req.on('error', () => up.destroy());
}

// ---- the plus button: what is open in the browsers on this PC now that the vault does not have yet ----
const engine = (method, pathname, body, extra = {}) => new Promise((resolve, reject) => {
  const data = body ? Buffer.from(JSON.stringify(body)) : null;
  const headers = { host: engineHostHeader(), 'x-doujinvault': '1', ...extra };
  if (data) { headers['content-type'] = 'application/json'; headers['content-length'] = data.length; }
  const req = http.request({ host: config.vault.engineHost, port: config.vault.port, method, path: pathname, headers, timeout: 20_000 }, (r) => {
    const parts = []; r.on('data', (c) => parts.push(c));
    r.on('end', () => { try { const j = JSON.parse(Buffer.concat(parts).toString('utf8')); if (r.statusCode === 200) resolve(j); else reject(Object.assign(new Error(j.error || `vault answered ${r.statusCode}`), { status: r.statusCode, locked: r.statusCode === 423 && Boolean(j.locked) })); } catch { reject(new Error('The vault gave an unreadable answer')); } });
  });
  req.on('timeout', () => req.destroy(new Error('The vault did not answer')));
  req.on('error', () => reject(new Error('The vault is not running')));
  req.end(data || undefined);
});
const chunks = (list, n) => { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; };

export async function browserFinds() {
  const found = collectBrowserLinks();
  const fresh = { galleries: [], videos: [] };
  let locked = false;
  try {
    for (const ids of chunks(found.galleries, 200)) {
      const have = (await engine('GET', `/api/status?g=${ids.join(',')}`)).galleries || {};
      for (const id of ids) if (!have[id]) fresh.galleries.push(id);
    }
    for (const url of found.videos) if (!(await engine('GET', `/api/status?u=${encodeURIComponent(url)}`)).video) fresh.videos.push(url);
  } catch (e) {
    // Locked: the library cannot be read, but it still takes new links (sealed until the next unlock). Offer
    // everything; whatever it already holds is skipped when it unlocks.
    if (!e.locked) throw e;
    locked = true;
    fresh.galleries = [...found.galleries]; fresh.videos = [...found.videos];
  }
  return { browsers: found.browsers.filter((b) => b.galleries || b.videos), found: { galleries: found.galleries.length, videos: found.videos.length }, fresh, locked };
}
export async function addBrowserFinds() {
  const { fresh } = await browserFinds();
  let queued = 0, locked = false;
  for (const part of chunks([...fresh.galleries.map((id) => `https://nhentai.net/g/${id}/`), ...fresh.videos], 80)) {
    const r = await engine('POST', '/api/save', { input: part.join('\n') });
    queued += (r.saved || []).filter((x) => x.kind !== 'unknown').length;
    locked ||= Boolean(r.locked);
  }
  console.log(`[vault] ${locked ? 'sealed' : 'queued'} ${queued} link(s) from open browser tabs (${fresh.galleries.length} galleries, ${fresh.videos.length} videos)`);
  return { queued, locked, galleries: fresh.galleries.length, videos: fresh.videos.length };
}

// ---- GitHub unlock: any request from the vault's own GitHub account (VAULT_GITHUB_IDS) opens a locked vault ----
// The engine's state is asked at most every few seconds, and parallel requests share one unlock.
let known = null, knownAt = 0, opening = null;
async function lockState() {
  if (known && Date.now() - knownAt < 4000) return known;
  known = await engine('GET', '/api/vault/state'); knownAt = Date.now();
  return known;
}
// The vault's owner: a GitHub session carrying one of the allowed numeric account ids (a login name is not trusted).
// A guest-link holder's gateway assertion carries the owner's id too (marked guest): never the owner.
export const isVaultOwner = (s) => s?.v === 'github' && !s.guest && typeof s.g === 'string' && config.vault.githubIds.includes(s.g);
// The engine's lock state, as NewsMap last saw it (a few seconds old at most). Throws when the engine is down.
export const vaultLockState = () => lockState();
// 'open' (go ahead) or 'locked' (not the owner, or GitHub unlock not set up yet: the vault shows its passphrase
// screen). The request itself also counts as use in the vault, which keeps the idle lock away.
export async function openForGithub(session) {
  let st;
  try { st = await lockState(); } catch { return 'open'; }     // not running: the proxy says so
  if (st.mode !== 'locked') return 'open';
  if (!isVaultOwner(session) || !st.github_unlock || !config.vault.gateSecret) return 'locked';
  opening ||= engine('POST', '/api/vault/github-unlock', {}, { 'x-vault-gate': config.vault.gateSecret })
    .then(() => { console.log(`[vault] unlocked for ${session.u} (GitHub)`); return 'open'; })
    .catch((e) => { console.warn(`[vault] GitHub unlock failed: ${e.message}`); return 'locked'; })
    .finally(() => { opening = null; known = null; });
  return opening;
}
// The lock screen's "open it" button (POST .../api/vault/wake): tries the GitHub unlock, then answers with the
// engine's state as /api/vault/state would.
export async function wakeForGithub(session) {
  await openForGithub(session);
  known = null;
  return lockState();
}
