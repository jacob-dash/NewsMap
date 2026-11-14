// Firewall panel. netguard is a separate program (its own folder, NETGUARD_DIR) that watches this PC's outbound
// traffic and needs Administrator, which NewsMap must never have. So NewsMap only does two things with it:
//   1. keeps it running, by starting a scheduled task that was registered once with the right to run elevated
//      (scripts/install-netguard-task.ps1). Starting an existing task needs no elevation and shows no window.
//   2. reads its loopback dashboard API and hands signed-in users a trimmed, read-only summary.
// Blocking, trusting and packet capture stay on netguard's own page (NETGUARD_PAGE). No Claude tokens.
import net from 'node:net';
import { execFile } from 'node:child_process';
import { config } from './config.js';

const g = config.netguard;
let api = null;
try { const u = new URL(g.url); if (u.protocol === 'http:' && u.hostname === '127.0.0.1') api = u; } catch { /* handled below */ }
let lastError = api ? '' : 'NETGUARD_URL must be an http://127.0.0.1:<port> address', lastStart = null, up = false;

const listening = () => new Promise((resolve) => {
  if (!api) return resolve(false);
  const s = net.connect({ host: '127.0.0.1', port: Number(api.port || 80) });
  s.setTimeout(1500);
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('timeout', () => { s.destroy(); resolve(false); });
  s.once('error', () => resolve(false));
});

// ---- Keeping it running ----
function runTask() {
  return new Promise((resolve) => {
    execFile('schtasks.exe', ['/Run', '/TN', g.task], { windowsHide: true, timeout: 15_000 }, (err, _out, stderr) => {
      if (!err) { lastStart = new Date().toISOString(); lastError = ''; console.log(`[netguard] started the "${g.task}" task`); return resolve(true); }
      const missing = /cannot find|does not exist/i.test(String(stderr));
      const next = missing ? `the "${g.task}" task is not installed: run scripts/install-netguard-task.ps1 once` : `could not start the "${g.task}" task: ${String(stderr || err.message).trim().split('\n')[0]}`;
      if (next !== lastError) console.warn(`[netguard] ${next}`);
      lastError = next; resolve(false);
    });
  });
}
async function tick() {
  const now = await listening();
  if (now !== up) { up = now; if (now) { lastError = ''; console.log('[netguard] dashboard is up'); } else console.warn('[netguard] dashboard is down'); }
  if (!now && g.autostart && process.platform === 'win32') await runTask();
}
export function startNetguard() {
  if (!g.enabled) return;
  if (!api) { console.warn(`[netguard] ${lastError}`); return; }
  setTimeout(tick, 3000).unref();
  setInterval(tick, 30_000).unref();
}

// ---- Reading it ----
const text = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '');
const count = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
// One alert, down to what the panel shows. Paths, pids and signatures stay behind.
function alertOf(a) {
  return { id: count(a?.id), message: text(a?.message, 300), reason: text(a?.reason, 300), process: text(a?.process, 80), host: text(a?.host, 120) || text(a?.remote_ip, 60), port: count(a?.remote_port),
    rule: text(a?.rule, 60), severity: text(a?.severity, 12), priority: a?.priority === 'now' ? 'now' : 'look', count: count(a?.count) || 1, ts: count(a?.last_ts || a?.ts) };
}
export function shapeDashboard(d) {
  const review = (Array.isArray(d?.review) ? d.review : []).filter((a) => a && !a.acked).map(alertOf);
  review.sort((a, b) => Number(b.priority === 'now') - Number(a.priority === 'now') || b.ts - a.ts);
  const p = d?.protection || {}, live = d?.live || {};
  return {
    counts: { now: review.filter((a) => a.priority === 'now').length, look: review.filter((a) => a.priority !== 'now').length, routine: count(d?.routine_open) },
    review: review.slice(0, 40),
    protection: { defender: p.defender === true, elevated: d?.elevated === true, learning: live.learning === true, issues: (Array.isArray(p.issues) ? p.issues : []).slice(0, 8).map((i) => text(typeof i === 'string' ? i : i?.message || i?.label, 200)).filter(Boolean), blocks: Array.isArray(d?.blocks) ? d.blocks.length : 0 },
    live: { down: count(live.rx_rate), up: count(live.tx_rate), connections: count(live.active), programs: count(live.processes) },
    top: (Array.isArray(d?.top_processes) ? d.top_processes : []).slice(0, 5).map((t) => ({ name: text(t?.name, 80), connections: count(t?.conns), flagged: count(t?.flagged) })),
    started: count(d?.started),
  };
}
let cache = null, pending = null;
async function read() {
  const r = await fetch(new URL('/api/dashboard', api), { signal: AbortSignal.timeout(4000), redirect: 'error' });
  if (!r.ok) throw new Error(`netguard answered ${r.status}`);
  return shapeDashboard(await r.json());
}
// What the panel gets. A few seconds of caching so several open tabs cost one read.
export async function getNetguard() {
  const base = { enabled: g.enabled, page: g.page };
  if (!g.enabled) return base;
  if (!api) return { ...base, running: false, error: lastError };
  if (cache && Date.now() - cache.at < 4000) return cache.value;
  pending ||= read().then((s) => ({ ...base, running: true, ...s }), () => ({ ...base, running: false, error: lastError || 'The firewall is not running' }))
    .then((value) => { cache = { at: Date.now(), value }; return value; }).finally(() => { pending = null; });
  return pending;
}
export function netguardStatus() { return { enabled: g.enabled, running: up, autostart: g.autostart, task: g.task, lastStart, error: lastError || null }; }
