// One restart and health policy for every program NewsMap (or the keeper, keeper.js) keeps running: Nova, her monitor, her
// Discord bridge and the vault engine. Start-up time, failed checks in a row, back-off after a crash, and a pause with
// one alert when it keeps crashing. No processes in here, so it can be tested with a made-up clock.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

// One message for the owner's Discord DM, in the outbox Nova's bridge posts from (data/discord/outbox in her folder,
// the same file shape as her app/discord_outbox.py). Plain text: no ports, paths or log lines.
let outboxSeq = 0;
export function queueOwnerAlert(text, novaDir = config.nova.dir) {
  try {
    const box = path.join(novaDir, 'data', 'discord', 'outbox');
    fs.mkdirSync(box, { recursive: true });
    const n = `${Date.now()}${String(outboxSeq++ % 1000).padStart(3, '0')}`;
    const tmp = path.join(box, `msg-${n}.tmp`), file = path.join(box, `msg-${n}.json`);
    fs.writeFileSync(tmp, JSON.stringify({ text: String(text).slice(0, 3800), kind: 'alert', at: Date.now() / 1000 }));
    fs.renameSync(tmp, file);
    return file;
  } catch (e) { console.warn(`[keeper] could not queue the alert: ${e.code || e.message}`); return null; }
}

// The restart policy, apart from the processes so it can be tested.
const BACKOFF = [15_000, 30_000, 60_000, 120_000, 300_000];
export class Supervisor {
  constructor({ name = 'Nova', maxStarts = 5, windowMs = 30 * 60_000, pauseMs = 30 * 60_000, stableMs = 10 * 60_000, failsToRestart = 8, startupGraceMs = 120_000, alert = () => {} } = {}) {
    Object.assign(this, { name, maxStarts, windowMs, pauseMs, stableMs, failsToRestart, startupGraceMs, alert });
    this.starts = []; this.streak = 0; this.fails = 0; this.startedAt = null; this.pausedUntil = 0; this.alerted = false;
  }
  // False while restarts are paused after a crash loop (the first refusal sends the one alert).
  mayStart(now = Date.now()) {
    if (now < this.pausedUntil) return false;
    this.starts = this.starts.filter((t) => now - t < this.windowMs);
    if (this.starts.length >= this.maxStarts) {
      this.pausedUntil = now + this.pauseMs;
      if (!this.alerted) {
        this.alerted = true;
        this.alert(`**${this.name} keeps crashing.** Stopped restarting after ${this.starts.length} tries in ${Math.round(this.windowMs / 60_000)} minutes; the next try is in ${Math.round(this.pauseMs / 60_000)} minutes.`);
      }
      return false;
    }
    this.alerted = false;
    return true;
  }
  started(now = Date.now()) { this.starts.push(now); this.startedAt = now; this.fails = 0; }
  // It exited: how long to wait before starting her again.
  exited(now = Date.now()) {
    if (this.startedAt != null && now - this.startedAt >= this.stableMs) this.streak = 0;
    const wait = BACKOFF[Math.min(this.streak, BACKOFF.length - 1)];
    this.streak++; this.startedAt = null;
    return wait;
  }
  // One health check. True when enough checks in a row have failed (outside the start-up time) to restart it.
  checked(ok, now = Date.now()) {
    if (ok) { this.fails = 0; return false; }
    if (this.startedAt != null && now - this.startedAt < this.startupGraceMs) return false;
    if (++this.fails < this.failsToRestart) return false;
    this.fails = 0;
    return true;
  }
}
