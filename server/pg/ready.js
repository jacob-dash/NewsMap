// Imported by every pipeline module that keeps state (store, translate, traffic, geocode, digest, ...): its top-level
// await holds their evaluation until PostgreSQL answers, the migrations ran, the old files were imported once and the
// tables were preloaded. Modules that do not import this (Nova's keep-alive, the Discord bridge, the vault engine,
// the anime site, the T3 pin watcher: server/keepalive.js) start without waiting, so a database outage never takes
// them down with it.
import { boot } from './state.js';

await boot({ preload: true, legacy: process.env.NEWSMAP_STORE !== 'memory' });

export * from './state.js';
