// Runs the T3 pin watcher (Infrastructure/t3-pin-watcher) inside NewsMap, so it is up whenever NewsMap is: every
// working T3 Code thread is pinned while it runs and unpinned when it is done. The watcher lives in its own folder
// next to NewsMap; when it is missing this does nothing. T3_PIN_WATCHER=false turns it off, and
// T3_PIN_WATCHER_PATH points at another copy of watcher.mjs.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
let watcher = null, note = 'off';

export async function startT3Pins() {
  if (String(process.env.T3_PIN_WATCHER || '').toLowerCase() === 'false') return;
  const file = process.env.T3_PIN_WATCHER_PATH || path.join(here, '..', '..', 't3-pin-watcher', 'watcher.mjs');
  if (!fs.existsSync(file)) { note = 'watcher not found'; return; }
  try {
    const { startPinWatcher } = await import(pathToFileURL(file).href);
    watcher = startPinWatcher({ log: (m) => console.log(`[t3-pins] ${m}`) });
    note = 'on';
  } catch (e) {
    note = `failed: ${e.message}`;
    console.error('[t3-pins] could not start:', e.message);
  }
}

export function t3PinsStatus() {
  return watcher ? { state: note, ...watcher.status() } : { state: note };
}
