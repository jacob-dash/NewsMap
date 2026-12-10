// What NewsMap keeps alive on this PC that has nothing to do with the news: Nova, the Discord bridge, the DoujinVault
// engine, the anime site and the T3 pin watcher. index.js imports this before anything that waits for PostgreSQL
// (server/pg/ready.js), and none of these modules import that, so they start at once, even while the database is
// unreachable (an ES module's top-level await holds only the modules that depend on it).
// The vault engine's unlock gate is derived from SESSION_SECRET, which auth.js makes on a first start; without one yet,
// index.js starts the engine after prepareAuth instead.
import { config } from './config.js';
import { startNova } from './nova.js';
import { startDiscord } from './discord.js';
import { startVault } from './vault.js';
import { startAnimeSite } from './animesite.js';
import { startT3Pins } from './t3pins.js';

export let vaultStarted = false;
export function startVaultOnce() { if (vaultStarted) return; vaultStarted = true; startVault(); }

// Only in the server process (the test runner imports modules one by one and must not spawn anything).
if (process.env.NEWSMAP_STORE !== 'memory' && !process.env.NODE_TEST_CONTEXT) {
  if (config.desktopAgent) {
    startNova();
    startAnimeSite();
    startT3Pins();
    startDiscord();
  } else {
    // The pipeline role (config.js NM_ROLE) is a server: none of the owner's desktop programs are started or watched.
    console.log(`[role] ${config.role}: Nova, the Discord bridge, the anime site and the T3 pin watcher are not kept alive here`);
  }
  // The vault engine: only with VAULT_DIR and VAULT_KEEPALIVE (default on in the full role, off in the pipeline role).
  if (config.sessionSecret) startVaultOnce();
}
