// The keeper: starts and restarts Nova, her monitor, her Discord bridge, the vault engine and the T3 pin watcher, in a
// process and scheduled task of its own, so that restarting NewsMap no longer interrupts any of them. The supervisors
// are the ones NewsMap uses without a keeper (nova.js, discord.js, vault.js, t3pins.js); KEEPER_PORT in .env decides who
// runs them (config.js), so there is never a moment when both do.
//   node server/keeper.js        run in NewsMap's folder: it reads the same .env
// GET /healthz on 127.0.0.1:KEEPER_PORT: 200 { ok: true }, or 503 when its own loop has stood still for 90 s. It says
// nothing about the services: GET /status does. Nova's monitor watches /healthz and only reports; it starts nothing.
// It takes no commands: scripts/stop-nova.ps1 and stop-discord.ps1 end one service, and the keeper starts it again.
// Stopping its task leaves Nova running, and the next keeper finds and keeps her. The others end with it and are back a few
// seconds after it is: Node on Windows ends the children it did not start detached. The vault engine is locked after that.
import http from 'node:http';
import { config } from './config.js';

const LOOP_MS = 10_000, STALLED_MS = 90_000;

export function keeperServer({ services, now = Date.now, beat }) {
  return http.createServer((req, res) => {
    const send = (code, body) => { const text = JSON.stringify(body); res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(text); };
    // A web page in a browser on this PC can reach a loopback port too; it always sends one of these.
    if (req.method !== 'GET' || req.headers.origin || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')) return send(403, { error: 'loopback only' });
    if (req.url === '/healthz') { const stalled = now() - beat() > STALLED_MS; return send(stalled ? 503 : 200, { ok: !stalled }); }
    if (req.url === '/status') return send(200, { now: new Date(now()).toISOString(), pid: process.pid, rssMb: Math.round(process.memoryUsage().rss / 1e6), ...Object.fromEntries(Object.entries(services).map(([k, f]) => [k, f()])) });
    return send(404, { error: 'not found' });
  });
}

// The monitor's command line from KEEPER_MONITOR: a JSON array of strings, else null.
export function monitorCommand(text) {
  if (!text) return null;
  try { const c = JSON.parse(text); if (Array.isArray(c) && c.length && c.every((x) => typeof x === 'string' && x)) return c; } catch { /* below */ }
  console.warn('[keeper] KEEPER_MONITOR is not a JSON array of strings; Nova\'s monitor is not started');
  return null;
}

async function main() {
  const { port } = config.keeper;
  if (!port) { console.error('[keeper] KEEPER_PORT is not set: NewsMap looks after these programs itself'); process.exit(1); }
  const [{ startNova, novaStatus }, { startDiscord, discordStatus }, { startVault, vaultStatus }, { startT3Pins, t3PinsStatus }, { Service }] = await Promise.all([import('./nova.js'), import('./discord.js'), import('./vault.js'), import('./t3pins.js'), import('./service.js')]);
  let beat = Date.now(), monitor = null;
  const services = { nova: novaStatus, discord: discordStatus, vault: vaultStatus, t3Pins: t3PinsStatus, monitor: () => monitor?.status() ?? { enabled: false } };
  const server = keeperServer({ services, beat: () => beat });
  // The port is also what keeps a second keeper from starting anything.
  server.once('error', (e) => { console.error(`[keeper] cannot open port ${port}: ${e.code || e.message}`); process.exit(1); });
  server.listen(port, '127.0.0.1', () => {
    console.log(`[keeper] on 127.0.0.1:${port}`);
    setInterval(() => { beat = Date.now(); }, LOOP_MS);
    startNova();
    startDiscord({ leave: true });
    if (config.sessionSecret) startVault(); else console.warn('[keeper] no SESSION_SECRET yet: the vault engine is not started');
    startT3Pins();
    const command = monitorCommand(config.keeper.monitor);
    if (command) { monitor = new Service({ name: 'Nova\'s monitor', command, cwd: config.nova.dir, health: config.keeper.monitorHealth }); monitor.start(); }
  });
}
if (process.argv[1]?.replace(/\\/g, '/').endsWith('server/keeper.js')) main();
