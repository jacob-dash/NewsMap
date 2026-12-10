// Opens a secret file that Windows sealed with DPAPI (server/secret-store.js: data/anilist.json) and writes it as the
// plain 0600 JSON the Linux copy reads. Run it on the Windows PC, as the account NewsMap runs under, and move the
// output to the Linux data folder over a private channel; delete the plain copy on Windows afterwards.
//   node scripts/export-secret.mjs <sealed file> <plain output file>
import fs from 'node:fs';
import { readSecret } from '../server/secret-store.js';

const [from, to] = process.argv.slice(2);
if (!from || !to) { console.error('usage: node scripts/export-secret.mjs <sealed file> <plain output file>'); process.exit(2); }
if (process.platform !== 'win32') { console.error('run this on the Windows PC that sealed the file'); process.exit(2); }
const value = readSecret(from);
if (value == null) { console.error(`could not open ${from}`); process.exit(1); }
fs.writeFileSync(to, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
console.log(`wrote ${to} (plain JSON: keep it private, delete it once copied)`);
