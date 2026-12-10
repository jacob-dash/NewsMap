// npm test: runs the unit tests from an empty temp folder.
// config.js takes ROOT from the cwd, so a test run in the repo folder loaded the live store (data/state.json): that
// rewrote data/seen.txt, queued translations of the live headlines and started a real `claude -p` call, and the
// pending call kept the runner from exiting (the pre-commit hook hung, 2026-12-09). From a temp folder every test
// starts with no data, no .env and no model access.
//   node scripts/test.mjs [test files...]   (default: test/*.test.js)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const files = args.length
  ? args.map((f) => path.resolve(f))
  : fs.readdirSync(path.join(repo, 'test')).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join(repo, 'test', f));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newsmap-test-'));
let status = 1;
try {
  // node:sqlite (the legacy importer, server/pg/legacy.js) needs the flag on Node 22.12; the test runner passes it on to each test file's process.
  const sqlite = process.allowedNodeEnvironmentFlags.has('--experimental-sqlite') ? ['--experimental-sqlite', '--disable-warning=ExperimentalWarning'] : [];
  // NM_ROLE=full unless set: the suite tests the desktop features on every platform (test/linux-port.test.js starts
  // its own children in the pipeline role). NEWSMAP_STORE=memory: the state layer (server/pg) keeps everything in memory, so no test needs or touches PostgreSQL.
  const r = spawnSync(process.execPath, [...sqlite, '--test', ...files], { cwd: dir, stdio: 'inherit', env: { NM_ROLE: 'full', ...process.env, NEWSMAP_STORE: 'memory' } });
  status = r.status ?? 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(status);
