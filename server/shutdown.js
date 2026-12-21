// The one way out. Every stop runs the same save hooks and waits for them (up to a grace period) before the process
// ends: SIGINT/SIGTERM, the memory guard (memory.js, code 1) and the restart script's drain request
// (POST /api/admin/drain, which saves and keeps running so the script can then stop the task; sphere-run restarts the
// server on its own when it exits, so the script stops the task instead of asking the server to exit).
// On Windows, Stop-ScheduledTask ends node with no signal at all, which is why the restart script drains first.
//   onShutdown(fn)              a save: the store, the usage ledger, the translation cache
//   onShutdown(fn, {last:true}) runs after the others: the kv/doc rows and the database write queue they fill
const GRACE_MS = 8000;

export function createShutdown({ exit = (code) => process.exit(code), log = console.log, graceMs = GRACE_MS } = {}) {
  const first = [], last = [];
  let leaving = null, saving = null, drained = false;

  const runAll = (hooks) => Promise.allSettled(hooks.map((fn) => Promise.resolve().then(fn).catch((e) => {
    console.error(`[shutdown] a save failed: ${e?.code || e?.message || e}`);
  })));
  // Both phases, one after the other, within one grace period. The first gets three quarters of it, so a save that
  // hangs (the store on a dead database connection) still leaves time for the last phase. A stop that comes while a
  // save runs waits for it rather than starting another.
  const within = (p, ms) => {
    let timer;
    const late = new Promise((r) => { timer = setTimeout(() => r('timeout'), Math.max(0, ms)); }); // not unref'd: a stop must not end early
    return Promise.race([p.then(() => 'saved'), late]).finally(() => clearTimeout(timer));
  };
  function save() {
    if (saving) return saving;
    const end = Date.now() + graceMs;
    saving = (async () => {
      const one = await within(runAll(first), graceMs * 0.75);
      const two = await within(runAll(last), end - Date.now());
      const how = one === 'saved' && two === 'saved' ? 'saved' : 'timeout';
      if (how === 'timeout') console.error(`[shutdown] saves still running after ${graceMs} ms; going on without them`);
      return how;
    })().finally(() => { saving = null; });
    return saving;
  }

  return {
    onShutdown(fn, { last: isLast = false } = {}) { (isLast ? last : first).push(fn); },
    // Save everything and end the process with `code`. Called again while leaving, it returns the same promise.
    shutdown(code = 0, reason = '') {
      if (leaving) return leaving;
      log(`[shutdown] ${reason || 'stopping'}: saving before exit (code ${code})`);
      leaving = save().finally(() => exit(code));
      return leaving;
    },
    // Save everything and keep running (the restart script stops the process next).
    async drain(reason = '') {
      drained = true;
      log(`[shutdown] ${reason || 'drain'}: saving; the process is stopped next`);
      const how = await save();
      return { ok: how === 'saved', how };
    },
    draining: () => drained,
  };
}

const main = createShutdown();
export const { onShutdown, shutdown, drain, draining } = main;

let signals = false;
export function installSignals() {
  if (signals) return;
  signals = true;
  process.on('SIGINT', () => shutdown(0, 'SIGINT'));
  process.on('SIGTERM', () => shutdown(0, 'SIGTERM'));
}
