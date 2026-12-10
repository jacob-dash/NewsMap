// The public tier's copy of the live map: every row of table event_wire (written by the pipeline, server/pg/publish.js)
// held in memory, kept current by reading only rows with a higher sequence number than the last one seen. A NOTIFY on
// newsmap_wire wakes the reader at once; a poll every POLL_MS covers a missed or dropped notification.
//
// Emits 'new', 'update' (with the wire event) and 'remove' ({ id }), like the store does on Windows, for the live
// stream. `version` grows with every change (the event-list cache keys on it).
import { EventEmitter } from 'node:events';
import { getPool, newClient } from '../pg/conn.js';

const POLL_MS = 3_000, PAGE = 5_000;
// Tombstones stay an hour (publish.js); a reader that has not caught up for longer than this reloads everything.
const RELOAD_AFTER_MS = 45 * 60_000;

export class WireFeed extends EventEmitter {
  constructor({ log = console.log } = {}) {
    super();
    this.log = log;
    this.events = new Map(); // id -> { e (wire event), lastSeenMs, lastUpdate }
    this.seq = 0;
    this.version = 0;
    this.loaded = false;
    this.okAt = 0;           // last successful read
    this.lastError = null;
    this.busy = null;
    this.again = false;
    this.listener = null;
  }

  async start() {
    await this.reload();
    setInterval(() => this.poll(), POLL_MS).unref();
    this.listen();
  }

  async listen() {
    try {
      const c = newClient();
      c.on('notification', () => this.poll());
      c.on('end', () => { if (this.listener === c) { this.listener = null; setTimeout(() => this.listen(), 5_000).unref(); } });
      await c.connect();
      await c.query('LISTEN newsmap_wire');
      this.listener = c;
    } catch (e) {
      this.lastError = e.code || e.message;
      setTimeout(() => this.listen(), 5_000).unref();
    }
  }

  async reload() {
    const pool = getPool();
    const top = (await pool.query('SELECT coalesce(max(seq), 0) AS s FROM event_wire')).rows[0].s;
    const rows = (await pool.query('SELECT id, last_seen_ms, wire FROM event_wire WHERE NOT deleted')).rows;
    const next = new Map();
    for (const r of rows) if (r.wire) next.set(r.id, { e: r.wire, lastSeenMs: Number(r.last_seen_ms), lastUpdate: String(r.wire.lastUpdate || '') });
    // Tell live-stream listeners about what changed across the reload.
    if (this.loaded) {
      for (const id of this.events.keys()) if (!next.has(id)) this.emit('remove', { id });
      for (const [id, v] of next) { const old = this.events.get(id); if (!old) this.emit('new', v.e); else if (old.lastSeenMs !== v.lastSeenMs || old.lastUpdate !== v.lastUpdate) this.emit('update', v.e); }
    }
    this.events = next;
    this.seq = Number(top);
    this.version++;
    this.loaded = true;
    this.okAt = Date.now();
    this.lastError = null;
  }

  // One read at a time; a wake-up during a read runs one more read after it.
  poll() {
    if (this.busy) { this.again = true; return this.busy; }
    this.busy = (async () => {
      try {
        do {
          this.again = false;
          if (!this.loaded || Date.now() - this.okAt > RELOAD_AFTER_MS) { await this.reload(); continue; }
          for (;;) {
            const { rows } = await getPool().query('SELECT id, seq, last_seen_ms, deleted, wire FROM event_wire WHERE seq > $1 ORDER BY seq LIMIT $2', [this.seq, PAGE]);
            for (const r of rows) {
              this.seq = Math.max(this.seq, Number(r.seq));
              if (r.deleted || !r.wire) { if (this.events.delete(r.id)) this.emit('remove', { id: r.id }); continue; }
              const had = this.events.has(r.id);
              this.events.set(r.id, { e: r.wire, lastSeenMs: Number(r.last_seen_ms), lastUpdate: String(r.wire.lastUpdate || '') });
              this.emit(had ? 'update' : 'new', r.wire);
            }
            if (rows.length) this.version++;
            if (rows.length < PAGE) break;
          }
          this.okAt = Date.now();
          this.lastError = null;
        } while (this.again);
      } catch (e) {
        this.lastError = e.code || e.message;
      } finally { this.busy = null; }
    })();
    return this.busy;
  }

  get(id) { return this.events.get(id)?.e || null; }

  // Live events active within `hours`, newest development first (the order /api/events had on Windows).
  list(hours) {
    const cutoff = Date.now() - hours * 3600_000, out = [];
    for (const v of this.events.values()) if (v.lastSeenMs >= cutoff) out.push(v);
    out.sort((a, b) => (a.lastUpdate < b.lastUpdate ? 1 : a.lastUpdate > b.lastUpdate ? -1 : 0));
    return out.map((v) => v.e);
  }

  status() { return { loaded: this.loaded, events: this.events.size, seq: this.seq, okAgoMs: this.okAt ? Date.now() - this.okAt : null, listening: Boolean(this.listener), lastError: this.lastError }; }
}
