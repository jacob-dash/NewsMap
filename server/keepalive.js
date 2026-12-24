// What is kept alive on this PC that has nothing to do with the news: Nova, her Discord bridge, the DoujinVault engine and
// the T3 pin watcher (and the anime site, which is part of NewsMap's own front). index.js imports this before anything
// that waits for PostgreSQL (server/pg/ready.js), and none of these modules import that, so they start at once, even while
// the database is unreachable (an ES module's top-level await holds only the modules that depend on it).
// With KEEPER_PORT set they belong to the keeper, a process of its own (keeper.js); NewsMap then starts none of them and
// only shows what the keeper says about them.
// The vault engine's unlock gate is derived from SESSION_SECRET, which auth.js makes on a first start; without one yet,
// index.js starts the engine after prepareAuth instead.
import { config } from './config.js';
import { startNova } from './nova.js';
import { startDiscord } from './discord.js';
import { startVault } from './vault.js';
import { startAnimeSite } from './animesite.js';
import { startT3Pins } from './t3pins.js';

const byKeeper = config.keeper.port > 0;
export let vaultStarted = false;
export function startVaultOnce() { if (vaultStarted || byKeeper) return; vaultStarted = true; startVault(); }

// The keeper's word on one service, or, without a keeper, `own()`.
let last = null, lastAt = 0, down = 'not asked yet';
export function kept(name, own) {
  if (!byKeeper) return own();
  if (name === 'keeper') return { port: config.keeper.port, ok: !down, error: down || null, at: lastAt ? new Date(lastAt).toISOString() : null };
  return down ? { enabled: true, running: null, lastError: `the keeper does not answer (${down})` } : last?.[name] ?? null;
}
async function askKeeper() {
  try {
    const res = await fetch(`http://127.0.0.1:${config.keeper.port}/status`, { signal: AbortSignal.timeout(5000) });
    last = await res.json(); lastAt = Date.now(); down = '';
  } catch (e) { down = e.cause?.code || e.name; }
}

// Only in the server process (the test runner imports modules one by one and must not spawn anything).
if (process.env.NEWSMAP_STORE !== 'memory' && !process.env.NODE_TEST_CONTEXT) {
  startAnimeSite();
  if (byKeeper) {
    askKeeper();
    setInterval(askKeeper, 15_000).unref();
  } else {
    startNova();
    startT3Pins();
    startDiscord();
    if (config.sessionSecret) startVaultOnce();
  }
}
