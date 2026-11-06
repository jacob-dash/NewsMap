#!/usr/bin/env node
// Prints an scrypt hash for ADMIN_PASSWORD_HASH so the password itself does not have to sit in .env.
//   node scripts/hash-password.mjs            (prompts, input hidden)
//   node scripts/hash-password.mjs 'secret'   (from the command line)
import crypto from 'node:crypto';
import readline from 'node:readline';

const hash = (pw) => { const salt = crypto.randomBytes(16); return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex')}`; };
const print = (pw) => {
  if (!pw) { console.error('empty password'); process.exit(1); }
  console.log(`ADMIN_PASSWORD_HASH=${hash(pw)}`);
  console.log('# Put that line in .env (and remove ADMIN_PASSWORD), then restart.');
};

if (process.argv[2]) print(process.argv[2]);
else {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  process.stdout.write('Password: ');
  rl._writeToOutput = () => {}; // hide the input
  rl.question('', (pw) => { process.stdout.write('\n'); rl.close(); print(pw.trim()); });
}
