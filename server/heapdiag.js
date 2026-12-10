// Finds out what is holding memory, on request and without stopping the server. Create the empty file
// data/heap-profile.request: within 15 s the server starts sampling allocations (when the file is there at startup,
// from the first line of code). Create it again later and the objects sampled since then that are STILL alive are
// written to data/heap-<time>.heapprofile, grouped by the code that allocated them (open it in Chrome DevTools >
// Memory, or summarise it with scripts/heap-summary.mjs). Sampling keeps running until the server restarts; it costs
// close to nothing, and nothing at all while it has never been requested.
import fs from 'node:fs';
import path from 'node:path';
import inspector from 'node:inspector';
import { DATA_DIR } from './config.js';

const DIR = DATA_DIR, REQUEST = path.join(DIR, 'heap-profile.request');
let session = null;

function check() {
  if (!fs.existsSync(REQUEST)) return;
  try { fs.unlinkSync(REQUEST); } catch { return; }
  if (!session) {
    session = new inspector.Session(); session.connect();
    session.post('HeapProfiler.startSampling', { samplingInterval: 32768 }, (e) => console.log(e ? `[heap] sampling failed: ${e.message}` : '[heap] sampling allocations'));
    return;
  }
  session.post('HeapProfiler.getSamplingProfile', (e, r) => {
    if (e) return console.log(`[heap] profile failed: ${e.message}`);
    const file = path.join(DIR, `heap-${new Date().toISOString().replace(/[:.]/g, '-')}.heapprofile`);
    fs.promises.writeFile(file, JSON.stringify(r.profile)).then(() => console.log(`[heap] wrote ${file} (heap ${Math.round(process.memoryUsage().heapUsed / 1048576)} MB)`), () => {});
  });
}
check();
setInterval(check, 15_000).unref();
