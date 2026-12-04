// Patches a crash in undici's HTTP/1 client (every version up to at least 8.14). Runs on `npm install` (postinstall).
//
// When a response ends with the connection closing (Connection: close) and the body stream was full at the moment the
// last bytes arrived, the parser is left "paused" for backpressure with nothing left to read. The socket's 'end' (or
// 'close') handler then calls Parser.finish(), which asserts !this.paused and throws outside any promise, so the
// whole process dies. NewsMap fetches thousands of feeds, and this was taking the server (and DoujinVault, which it
// serves) down every 20-90 minutes.
//
// The bytes the parser paused on were already handed to the response body, so it is safe to un-pause llhttp, flush it
// (which completes a Content-Length body) and let finish() complete a close-delimited one. If unread data is still buffered (which can only happen on 'close'), the body would
// be cut short, so that case fails the request with a socket error instead.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'node_modules', 'undici', 'lib', 'dispatcher', 'client-h1.js');
const MARK = '/* newsmap: finish-while-paused */';
const FIND = '  finish () {\n    assert(currentParser === null)\n    assert(this.ptr != null)\n    assert(!this.paused)\n';
const REPLACE = `  finish () {
    assert(currentParser === null)
    assert(this.ptr != null)
    ${MARK}
    if (this.paused) {
      if (this.socket.readableLength > 0) {
        return new SocketError('other side closed', util.getSocketInfo(this.socket))
      }
      this.llhttp.llhttp_resume(this.ptr)
      this.paused = false
      if (this.contentLength) {
        // Flush the parser, as resume() does: a Content-Length body completes here. (A close-delimited body must not
        // be flushed: llhttp would hand onBody an empty chunk, the full stream would pause it again, and only
        // llhttp_finish below completes that kind anyway.)
        this.execute(EMPTY_BUF)
        if (this.statusCode == null) {
          return null
        }
        if (this.paused || this.ptr == null) {
          return new SocketError('other side closed', util.getSocketInfo(this.socket))
        }
      }
    }
`;

export function patchUndici() {
  if (!fs.existsSync(file)) return 'missing';
  const src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  if (src.includes(MARK)) return 'already';
  if (!src.includes(FIND)) throw new Error(`patch-undici: Parser.finish() in ${file} no longer looks as expected; check whether undici fixed the paused-finish crash and update or drop this patch.`);
  const head = src.slice(0, src.indexOf(FIND));
  for (const name of ['SocketError', 'EMPTY_BUF', 'util']) {
    if (!new RegExp(`\\b${name}\\b`).test(head)) throw new Error(`patch-undici: ${name} is not in scope in client-h1.js.`);
  }
  fs.writeFileSync(file, src.replace(FIND, REPLACE));
  return 'patched';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(`undici paused-finish patch: ${patchUndici()}`);
}
