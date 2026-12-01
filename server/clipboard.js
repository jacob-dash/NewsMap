// Clipboard text is deliberately memory-only. Nothing is written to logs, disk, or SSE.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const CLIP_TTL = 60 * 60_000;
export const CLIP_LIMIT = 100;
export const CLIP_TEXT_LIMIT = 64_000;

export function createClipboardHistory(clock = Date.now) {
  let entries = [], paused = false;
  const prune = () => { const now = clock(); entries = entries.filter((e) => e.expiresAt > now); };
  return {
    list() { prune(); return entries.map((e) => ({ ...e })); },
    add(text, source = 'NewsMap') {
      prune();
      if (paused || typeof text !== 'string' || !text.trim() || text.length > CLIP_TEXT_LIMIT) return null;
      // Re-copying a saved item must not extend its one-hour lifetime.
      const existing = entries.find((e) => e.text === text);
      if (existing) return { ...existing };
      const createdAt = clock();
      const entry = { id: crypto.randomUUID(), text, source, createdAt, expiresAt: createdAt + CLIP_TTL };
      entries.unshift(entry); entries = entries.slice(0, CLIP_LIMIT);
      return { ...entry };
    },
    remove(id) { prune(); entries = entries.filter((e) => e.id !== id); },
    clear() { entries = []; },
    setPaused(value) { paused = value; },
    get paused() { return paused; },
  };
}

export const clipboardHistory = createClipboardHistory();
let watcher = null, watching = false;
export function clipboardStatus() { return { watching, paused: clipboardHistory.paused }; }
export function startClipboard() {
  setInterval(() => clipboardHistory.list(), 1000).unref();
  if (process.platform !== 'win32' || process.env.CLIPBOARD_CAPTURE === 'false' || watcher) return;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('../scripts/clipboard-watch.ps1', import.meta.url)), '-ParentPid', String(process.pid)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  watcher = child;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    if (line === 'READY') { watching = true; return; }
    try { clipboardHistory.add(JSON.parse(line), 'Windows'); } catch { /* no clipboard contents in error logs */ }
  });
  child.once('error', () => { watching = false; watcher = null; });
  child.once('exit', () => { watching = false; watcher = null; lines.close(); });
  process.once('exit', () => child.kill());
}
