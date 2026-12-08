// Clipboard text is deliberately memory-only. Nothing is written to logs, disk, or SSE.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { nativeHelper } from './helper.js';

export const CLIP_TTL = 60 * 60_000;
export const CLIP_LIMIT = 100;
export const CLIP_TEXT_LIMIT = 64_000;

export function createClipboardHistory(clock = Date.now) {
  let entries = [], paused = false;
  const prune = () => { const now = clock(); entries = entries.filter((e) => e.expiresAt > now); };
  return {
    list() { prune(); return entries.map((e) => ({ ...e })); },
    prune,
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

// Copies captured from Windows that look like credentials are not kept, even when the app they came from did not
// mark them private: well-known key and token shapes, private keys, and single long random-looking words.
const SECRET_SHAPES = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+)/;
export function looksSecret(text) {
  const t = String(text).trim();
  if (SECRET_SHAPES.test(t)) return true;
  // One word, 20-200 characters, no spaces, mixing at least three of lower/upper/digit/symbol, and not an address
  // or a path: the shape of a generated password or API key.
  if (/\s/.test(t) || t.length < 20 || t.length > 200 || /^(?:https?:\/\/|[a-z]:\\|\/|www\.)/i.test(t) || t.includes('@')) return false;
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(t)).length;
  return kinds >= 3 && new Set(t).size >= Math.min(16, t.length * 0.5);
}

export const clipboardHistory = createClipboardHistory();
let watcher = null, watching = false;
export function clipboardStatus() { return { watching, paused: clipboardHistory.paused }; }
export function startClipboard() {
  // Every read already drops expired copies; this sweep only makes sure an unread copy leaves memory on time too.
  setInterval(() => clipboardHistory.prune(), 60_000).unref();
  if (process.platform !== 'win32' || process.env.CLIPBOARD_CAPTURE === 'false' || watcher) return;
  watcher = true; // claimed while the helper is built
  nativeHelper().then((exe) => {
    // The small native helper when it could be built, else the PowerShell script that does the same job.
    const [cmd, args] = exe ? [exe, ['clipboard', String(process.pid)]]
      : ['powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('../scripts/clipboard-watch.ps1', import.meta.url)), '-ParentPid', String(process.pid)]];
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    watcher = child;
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (line === 'READY') { watching = true; return; }
      try { const text = JSON.parse(line); if (!looksSecret(text)) clipboardHistory.add(text, 'Windows'); } catch { /* no clipboard contents in error logs */ }
    });
    child.once('error', () => { watching = false; watcher = null; });
    child.once('exit', () => { watching = false; watcher = null; lines.close(); });
    process.once('exit', () => child.kill());
  });
}
