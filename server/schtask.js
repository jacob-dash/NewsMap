// Starts a Windows scheduled task by name (netguard.js and tunnel.js keep their helpers running this way). A task that
// is not installed is not asked for again for ten minutes: both callers tick every 30 s, and each ask is a process.
import { execFile } from 'node:child_process';

const MISSING_WAIT_MS = 10 * 60_000;
const missingUntil = new Map(); // task name -> time before which it is not asked for again

// Resolves { ok, missing, error }; never rejects. `error` is a one-line reason when the task did not start.
export function runScheduledTask(name) {
  if (Date.now() < (missingUntil.get(name) || 0)) return Promise.resolve({ ok: false, missing: true, error: `the "${name}" task is not installed` });
  return new Promise((resolve) => {
    execFile('schtasks.exe', ['/Run', '/TN', name], { windowsHide: true, timeout: 15_000 }, (err, _out, stderr) => {
      if (!err) { missingUntil.delete(name); return resolve({ ok: true, missing: false, error: '' }); }
      const missing = /cannot find|does not exist/i.test(String(stderr));
      if (missing) missingUntil.set(name, Date.now() + MISSING_WAIT_MS);
      resolve({ ok: false, missing, error: missing ? `the "${name}" task is not installed` : `could not start the "${name}" task: ${String(stderr || err.message).trim().split('\n')[0]}` });
    });
  });
}
