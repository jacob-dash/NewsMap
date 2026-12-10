// This PC's key for the private add-ons: clipboard history, notes and the desktop tools (and the Stream Wall and Market
// Wall control pages behind them). "This PC" (auth.js thisPc) needs no secret, so before this any program on the PC
// could read the clipboard history or the notes, or start the desktop helpers, with one plain request. Those routes now
// also want a key that NewsMap makes once per boot of the PC:
//   - NewsMap's own page gets it as an HttpOnly, SameSite=Strict cookie (nm_local) on every page load from this PC
//     (a top-level or frame navigation), and again from GET /api/local-session when an open page was loaded before
//     the key existed (notes.js and the others ask for it once on a 401 that says localKey). Page scripts never see it.
//   - Scripts send it as X-NewsMap-Local; it is in data/local-session.key (this Windows account, SYSTEM and
//     Administrators only), next to the boot it belongs to. Nova lists and adds notes with her own notes key instead.
//   - Through the spherein.space gateway the owner's sign-in is enough, as before.
// What it stops: a plain request (curl, a script, an agent) from reading or driving these routes. What it cannot stop:
// a local program that imitates a browser page load to collect the cookie. Separating accounts is the real fix there.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DATA_DIR } from './config.js';
import { thisPc, sphereSession } from './auth.js';

export const LOCAL_KEY_FILE = path.join(DATA_DIR, 'local-session.key');
export const LOCAL_KEY_HEADER = 'x-newsmap-local';
const COOKIE = 'nm_local';
const KEY = /^[a-f0-9]{64}$/;

// The minute the PC started. os.uptime() and the clock drift a little against each other, so a key whose boot is
// within two minutes of this one is the same boot.
const bootMinute = () => Math.round((Date.now() / 1000 - os.uptime()) / 60);

let key = null;
export function localKey() {
  if (key) return key;
  const boot = bootMinute();
  try {
    const [b, k] = fs.readFileSync(LOCAL_KEY_FILE, 'utf8').trim().split(/\s+/);
    if (KEY.test(k || '') && Math.abs(Number(b) - boot) <= 2) return (key = k);
  } catch { /* none yet */ }
  key = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(LOCAL_KEY_FILE), { recursive: true });
    fs.writeFileSync(LOCAL_KEY_FILE, `${boot} ${key}\n`, { mode: 0o600 });
    // On Windows the mode does nothing: drop the inherited permissions and keep this account, SYSTEM and Administrators.
    if (process.platform === 'win32' && process.env.USERNAME) {
      execFile('icacls', [LOCAL_KEY_FILE, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:(R,W)`, '*S-1-5-18:(R)', '*S-1-5-32-544:(F)'], { windowsHide: true }, (e) => { if (e) console.warn(`[local-key] could not restrict ${LOCAL_KEY_FILE}: ${e.message}`); });
    }
  } catch (e) { console.warn(`[local-key] could not write ${LOCAL_KEY_FILE}: ${e.message}`); }
  return key;
}

function cookieValue(req) {
  for (const part of String(req.headers?.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function localKeyOk(req) {
  const want = localKey();
  const got = [String(req.headers?.[LOCAL_KEY_HEADER] || '').trim(), cookieValue(req)];
  return got.some((g) => KEY.test(g) && same(g, want));
}

function giveCookie(res) {
  res.append('Set-Cookie', `${COOKIE}=${localKey()}; Path=/; HttpOnly; SameSite=Strict`);
}
// A page load in this PC's browser (thisPc already refuses requests other sites make, except top-level links).
export function isNavigation(req) {
  const h = req.headers || {};
  return (req.method === 'GET' || req.method === 'HEAD') && h['sec-fetch-mode'] === 'navigate' && ['document', 'iframe'].includes(h['sec-fetch-dest']);
}
// Global middleware: every page load from this PC carries the key away in the cookie.
export function localKeyCookie(req, res, next) {
  if (isNavigation(req) && thisPc(req)) giveCookie(res);
  next();
}
// GET /api/local-session: the cookie again, for a page that was open before NewsMap made this boot's key. Only for a
// script running on NewsMap's own page (same-origin fetch); 204 with the cookie, or 403.
export function localSession(req, res) {
  const h = req.headers || {};
  res.set('Cache-Control', 'no-store');
  if (!thisPc(req) || h['sec-fetch-site'] !== 'same-origin' || !['cors', 'same-origin'].includes(h['sec-fetch-mode']) || h['sec-fetch-dest'] !== 'empty') {
    return res.status(403).json({ error: 'Only NewsMap\'s own page on this PC can ask for this' });
  }
  giveCookie(res);
  res.status(204).end();
}

// The owner signed in through the gateway, or this PC with the key. pages: true also lets a page load from this PC
// through (the Stream Wall and Market Wall control pages; the load itself hands over the cookie).
export function privateAccess(req, { pages = false } = {}) {
  const s = sphereSession(req);
  if (s && !s.guest) return true;
  if (!thisPc(req)) return false;
  return localKeyOk(req) || (pages && isNavigation(req));
}
export function refusePrivate(req, res) {
  return res.status(401).json({ error: 'login required', ...(thisPc(req) ? { localKey: true } : {}) });
}
export function requirePrivate(req, res, next) {
  return privateAccess(req) ? next() : refusePrivate(req, res);
}
