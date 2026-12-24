// Site watch: the status page (status.<domain>), a loopback port of Nova's (status_port and status_hostname in her
// config.json). It only reports: a dead status port says nothing about Nova, whom nova.js looks after by her own
// /healthz. On 2026-12-24 this file ended her 20 seconds after a start because her main port was open and the status port
// not yet; one rule for one process, so nothing here ends or starts anything any more. (It also used to start the
// Windows tasks of Flights, the sign-in gateway and the homepage, which live in k3s now.)
// STATUS_WATCH=false or SITE_WATCH=false turns it off. No Claude tokens.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { config } from './config.js';

const CHECK_MS = 30_000;
const s = config.sites;
let timer = null, target = null;

// Nova's config.json (read each time, so an edit there is picked up): the status port and its name.
function novaConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(config.nova.dir, 'config.json'), 'utf8')); } catch { return {}; }
}

// 'up': an HTTP answer below 500 within 5 s. 'hung': the port takes the connection but gives no usable answer.
// 'down': nothing listening.
export function probe(url, host) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = http.get({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, headers: { host: host || u.host, 'user-agent': 'NewsMap site watch' }, timeout: 5000 }, (res) => {
      res.resume();
      resolve(res.statusCode < 500 ? 'up' : 'hung');
    });
    req.once('timeout', () => { req.destroy(); resolve('hung'); });
    req.once('error', (e) => resolve(e.code === 'ECONNREFUSED' ? 'down' : 'hung'));
  });
}

async function check(t) {
  const c = novaConfig(), host = String(c.status_hostname || '').trim().toLowerCase();
  if (!host) { t.state = 'off'; return; }
  t.shows = host;
  const state = await probe(`http://127.0.0.1:${Number(c.status_port) || 8779}/`, host);
  if (state !== t.state && !(t.state === 'pending' && state === 'up')) console[state === 'up' ? 'log' : 'warn'](`[sites] ${t.name} is ${{ up: 'up', down: 'not listening', hung: 'not answering' }[state]}`);
  t.state = state;
  if (state === 'up') { t.lastOk = new Date().toISOString(); t.downSince = null; } else t.downSince ||= new Date().toISOString();
}

async function tick() {
  try { await check(target); } catch (e) { target.error = e.message; } finally { timer = setTimeout(tick, CHECK_MS); timer.unref(); }
}

export function startSites() {
  if (!s.enabled || !s.statusPage || !config.nova.enabled || timer) return;
  target = { name: 'Status page', shows: '', state: 'pending', lastOk: null, downSince: null, error: '' };
  timer = setTimeout(tick, 5000);
  timer.unref();
}

export const sitesStatus = () => ({
  enabled: Boolean(target),
  sites: target ? [{ name: target.name, host: target.shows, state: target.state, lastOk: target.lastOk, downSince: target.downSince, note: target.error || null }] : [],
});
