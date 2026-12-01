// Summarises a heap profile written by server/heapdiag.js: which code allocated the memory that is still alive.
//   node scripts/heap-summary.mjs data/heap-<time>.heapprofile [rows]
// "self" is memory allocated directly on that line; the second table adds up everything allocated underneath a
// function of this project (server/...), which is usually the more useful view.
import fs from 'node:fs';

const [file, rows = '25'] = process.argv.slice(2);
if (!file) { console.error('usage: node scripts/heap-summary.mjs <file.heapprofile> [rows]'); process.exit(1); }
const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
const short = (u) => String(u || '').replace(/^file:\/\/\/?/, '').replace(/^.*[\\/](server|node_modules)[\\/]/, '$1/');
const label = (c) => `${c.functionName || '(anonymous)'} ${short(c.url)}:${c.lineNumber + 1}`;
const self = new Map(), under = new Map();
let total = 0;
function walk(node, owners) {
  const c = node.callFrame, name = label(c);
  const mine = /^server\//.test(short(c.url)) && !owners.includes(name) ? [...owners, name] : owners;
  if (node.selfSize) {
    total += node.selfSize;
    self.set(name, (self.get(name) || 0) + node.selfSize);
    for (const o of mine) under.set(o, (under.get(o) || 0) + node.selfSize);
  }
  for (const child of node.children || []) walk(child, mine);
}
walk(profile.head, []);
const mb = (n) => (n / 1048576).toFixed(1).padStart(7) + ' MB';
const table = (title, map) => {
  console.log(`\n${title}`);
  for (const [k, v] of [...map].sort((a, b) => b[1] - a[1]).slice(0, Number(rows))) console.log(`${mb(v)}  ${k}`);
};
console.log(`live sampled memory: ${mb(total).trim()}`);
table('Allocated directly by (self):', self);
table('Allocated by, or underneath, project code:', under);
