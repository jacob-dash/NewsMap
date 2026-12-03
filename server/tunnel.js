// Cloudflare Tunnel watch. cloudflared is a separate program that carries the public site to this PC. It runs from a
// scheduled task (TUNNEL_TASK) through a hidden launcher, so it has no window that could be closed by accident.
// NewsMap only does two things with it:
//   1. reads cloudflared's own loopback readiness check (TUNNEL_METRICS_URL + /ready), which says how many
//      connections to Cloudflare's edge are up, and shows that in the admin panel and /api/health;
//   2. when cloudflared is not answering at all, starts its task again. Starting an existing task needs no
//      elevation and shows no window. With no connections but cloudflared still answering, it is left to
//      reconnect on its own, which it does.
// The tunnel token never passes through here. No Claude tokens.
import { execFile } from 'node:child_process';
import { config } from './config.js';

const t = config.tunnel;
let ready = null;
try { const u = new URL('/ready', t.metricsUrl); if (u.protocol === 'http:' && u.hostname === '127.0.0.1') ready = u; } catch { /* handled below */ }
let lastError = ready ? '' : 'TUNNEL_METRICS_URL must be an http://127.0.0.1:<port> address';
let state = 'pending', connections = 0, connector = '', lastOk = null, lastStart = null, downSince = null;

// What /ready answers, down to the panel's needs: 200 with readyConnections > 0 means traffic can reach this PC.
export function shapeReady(httpStatus, body) {
  const n = Number(body?.readyConnections);
  const count = Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
  return { state: httpStatus === 200 && count > 0 ? 'up' : 'degraded', connections: count, connector: typeof body?.connectorId === 'string' ? body.connectorId.slice(0, 36) : '' };
}

async function probe() {
  try {
    const r = await fetch(ready, { signal: AbortSignal.timeout(3000), redirect: 'error' });
    return shapeReady(r.status, await r.json().catch(() => ({})));
  } catch { return { state: 'down', connections: 0, connector: '' }; }
}

function runTask() {
  return new Promise((resolve) => {
    execFile('schtasks.exe', ['/Run', '/TN', t.task], { windowsHide: true, timeout: 15_000 }, (err, _out, stderr) => {
      if (!err) { lastStart = new Date().toISOString(); console.log(`[tunnel] started the "${t.task}" task`); return resolve(true); }
      const missing = /cannot find|does not exist/i.test(String(stderr));
      const next = missing ? `the "${t.task}" task is not installed` : `could not start the "${t.task}" task: ${String(stderr || err.message).trim().split('\n')[0]}`;
      if (next !== lastError) console.warn(`[tunnel] ${next}`);
      lastError = next; resolve(false);
    });
  });
}

async function tick() {
  const p = await probe();
  if (p.state !== state) {
    if (p.state === 'up') console.log(`[tunnel] up, ${p.connections} connection${p.connections === 1 ? '' : 's'}`);
    else console.warn(`[tunnel] ${p.state === 'down' ? 'cloudflared is not answering' : 'cloudflared has no edge connections'}`);
  }
  state = p.state; connections = p.connections; connector = p.connector || connector;
  if (state === 'up') { lastOk = new Date().toISOString(); downSince = null; lastError = ''; } else downSince ||= new Date().toISOString();
  // Not answering at all: cloudflared is not running. The task ignores a start while a copy runs, so this never doubles it.
  if (state === 'down' && t.autostart && process.platform === 'win32') await runTask();
}

export function startTunnel() {
  if (!t.enabled) return;
  if (!ready) { state = 'down'; console.warn(`[tunnel] ${lastError}`); return; }
  setTimeout(tick, 2000).unref();
  setInterval(tick, 30_000).unref();
}

export function tunnelStatus() {
  return { enabled: t.enabled, state: t.enabled ? state : 'off', connections, connector, host: t.host, task: t.task, autostart: t.autostart, lastOk, lastStart, downSince, error: lastError || null };
}
