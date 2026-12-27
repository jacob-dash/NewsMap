// The triage queues as rows of table queue_items: what a save has to write so the table holds the lists as they are.
//
// Each queued item object has one row for as long as it waits, whichever list it is in: a number `n`, its list `q`, its
// place `pos` and a fingerprint of the JSON last saved. A save compares the lists with these and yields the rows that are
// new, edited, moved or gone.
//
// A failed save may still have reached the database (the connection dropped during COMMIT). So a row is marked unknown
// (print '') before it is written or deleted and gets its fingerprint only when saved() says the save is in; until then
// every try writes or deletes it again, under the same number.
import { fingerprint } from './util.js';

export const LISTS = ['queue', 'wideQueue', 'candidates'];

// Gives every row of one list a `pos` that rises along the list, changing as few as possible: the longest run already in
// order stays, the others get numbers between their neighbours'. Returns the rows whose pos changed.
export function place(rows) {
  // Longest increasing subsequence of the known positions: tails[k] = index of the smallest last row of a run of k + 1.
  const tails = [], before = new Int32Array(rows.length).fill(-1);
  for (let i = 0; i < rows.length; i++) {
    const p = rows[i].pos;
    if (p == null) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[tails[mid]].pos < p) lo = mid + 1; else hi = mid; }
    if (lo) before[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const keep = [];
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = before[i]) keep.push(i);
  keep.reverse().push(rows.length);
  const moved = [];
  let from = 0, low = null;
  for (const to of keep) {
    const high = to < rows.length ? rows[to].pos : null, count = to - from;
    if (count) {
      const step = low == null || high == null ? 1 : (high - low) / (count + 1);
      // No room left between two numbers (dozens of inserts at one spot): the whole list is numbered afresh.
      if (step <= Math.max(Math.abs(low ?? 0), Math.abs(high ?? 0)) * 2 ** -50) return rows.map((r, i) => { r.pos = i + 1; return r; });
      const start = low ?? (high == null ? 0 : high - count - 1);
      for (let k = 0; k < count; k++) { rows[from + k].pos = start + step * (k + 1); moved.push(rows[from + k]); }
    }
    low = high; from = to + 1;
  }
  return moved;
}

export class QueueRows {
  constructor() {
    this.rows = new Map(); // item -> { n, q, pos, print }: every row that is, or may be, in the table
    this.next = 1;         // the next row number
    this.whole = true;     // the next save empties the table and writes every row
  }

  // Takes what boot() read: `rows` of the table, or (from: 'kv') the lists of the old kv row, which the next save turns
  // into rows. Returns { queue, wideQueue, candidates }.
  load({ from, rows = [], lists = {} } = {}) {
    const out = Object.fromEntries(LISTS.map((q) => [q, Array.isArray(lists?.[q]) ? lists[q] : []]));
    if (from !== 'rows') return out;
    this.whole = false;
    for (const { n, q, pos, data } of rows) {
      if (!out[q]) continue;
      this.rows.set(data, { n: Number(n), q, pos, print: fingerprint(JSON.stringify(data)) });
      this.next = Math.max(this.next, Number(n) + 1);
      out[q].push(data);
    }
    return out;
  }

  // The operations (server/pg/state.js) that bring the table to `lists` ({ queue, wideQueue, candidates }). Call saved()
  // when they are in the database; without it the next call yields them again.
  changes(lists) {
    const ops = this.whole ? [{ t: 'queueClear' }] : [], prints = [], waiting = new Set();
    for (const q of LISTS) {
      const list = [];
      for (const item of lists[q]) {
        if (waiting.has(item)) continue;
        waiting.add(item);
        let row = this.rows.get(item);
        if (!row) this.rows.set(item, row = { n: this.next++, q, pos: null, print: '' });
        if (row.q !== q) { row.q = q; row.pos = null; row.print = ''; }
        list.push([item, row]);
      }
      for (const row of place(list.map(([, row]) => row))) row.print = '';
      for (const [item, row] of list) {
        const json = JSON.stringify(item), print = fingerprint(json);
        if (!this.whole && row.print === print) continue;
        row.print = '';
        ops.push({ t: 'queueItem', n: row.n, q, pos: row.pos, json });
        prints.push([row, print]);
      }
    }
    const gone = [];
    for (const [item, row] of this.rows) if (!waiting.has(item)) { row.print = ''; gone.push(item); }
    if (gone.length && !this.whole) ops.push({ t: 'queueDel', n: gone.map((item) => this.rows.get(item).n) });
    // The kv row says from now on that the rows count (see state.js, queueCopy).
    if (this.whole) ops.push({ t: 'queueCopy' });
    const saved = () => { for (const [row, print] of prints) row.print = print; for (const item of gone) this.rows.delete(item); this.whole = false; };
    return { ops, saved, rows: prints.length, deleted: gone.length };
  }
}
