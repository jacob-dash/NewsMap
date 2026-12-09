import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// npm test runs from an empty temp folder (scripts/test.mjs): find undici next to this file, not in the cwd.
const REPO = fileURLToPath(new URL('..', import.meta.url));

// undici crashed the whole process (assert(!this.paused) in Parser.finish) when a Connection: close response's last
// bytes arrived while the body stream was full. scripts/patch-undici.mjs fixes it on install. This hits that timing by
// sweeping body sizes against a slow reader, in a child process so an unpatched undici fails the test instead of
// killing the runner. (Node's built-in fetch is not affected: its bundled undici 6.21 completes the message on 'end'
// without Parser.finish.)
const child = `
import net from 'node:net';
import { fetch, Agent } from 'undici';
let size = 0, mode = '';
const srv = net.createServer((s) => s.once('data', () => {
  const head = mode === 'length' ? 'Content-Length: ' + size + '\\r\\n' : mode === 'chunked' ? 'Transfer-Encoding: chunked\\r\\n' : '';
  s.write('HTTP/1.1 200 OK\\r\\nConnection: close\\r\\n' + head + '\\r\\n');
  const body = Buffer.alloc(size, 97);
  s.end(mode === 'chunked' ? Buffer.concat([Buffer.from(size.toString(16) + '\\r\\n'), body, Buffer.from('\\r\\n0\\r\\n\\r\\n')]) : body);
})).listen(0, '127.0.0.1', async () => {
  const url = 'http://127.0.0.1:' + srv.address().port + '/';
  const agent = new Agent();
  const bad = [];
  for (mode of ['length', 'close', 'chunked']) {
    for (size = 1000; size < 120000; size += 499) {
      try {
        const res = await fetch(url, { dispatcher: agent });
        await new Promise((r) => setTimeout(r, 3));
        const n = (await res.arrayBuffer()).byteLength;
        if (n !== size) bad.push(mode + ' ' + size + ': got ' + n);
      } catch (e) { bad.push(mode + ' ' + size + ': ' + (e.cause?.message || e.message)); }
    }
  }
  console.log(JSON.stringify(bad));
  srv.close(); agent.close();
});
`;

test('undici: a full body stream at connection close neither crashes nor truncates', () => {
  assert.ok(fs.readFileSync(new URL('../node_modules/undici/lib/dispatcher/client-h1.js', import.meta.url), 'utf8').includes('newsmap: finish-while-paused'), 'run npm install (or node scripts/patch-undici.mjs)');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], { cwd: REPO, encoding: 'utf8', timeout: 90_000 });
  assert.equal(r.status, 0, r.stderr.slice(0, 2000));
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()), []);
});
