// Console output goes to stdout as before and, in addition, to a daily file under data/logs (kept for LOG_DAYS days),
// each line stamped with the time. The scheduled task sets NM_QUIET_STDOUT=1 so its own redirect only ever captures
// what happens before this module loads (a syntax error, a missing module); everything else is in the daily files.
// Under systemd (JOURNAL_STREAM set: stdout is the journal, which stamps and keeps lines itself) there are no files and
// stdout is never quiet; NM_LOG_FILES=true|false overrides that choice.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const DIR = path.join(DATA_DIR, 'logs');
const KEEP_DAYS = Math.max(1, Number(process.env.LOG_DAYS) || 7);
const files = process.env.NM_LOG_FILES ? /^(1|true|yes|on)$/i.test(process.env.NM_LOG_FILES) : !process.env.JOURNAL_STREAM;
const quiet = files && process.env.NM_QUIET_STDOUT === '1';
let day = '', stream = null;

function open(d) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    stream?.end();
    const next = fs.createWriteStream(path.join(DIR, `${d}.log`), { flags: 'a' });
    // A full disk or a locked file must not end the server (an 'error' nobody listens for does): stdout only then.
    next.on('error', () => { if (stream === next) stream = null; });
    stream = next;
    day = d;
    for (const f of fs.readdirSync(DIR)) if (/^\d{4}-\d{2}-\d{2}\.log$/.test(f) && f.slice(0, 10) < new Date(Date.now() - KEEP_DAYS * 86400_000).toISOString().slice(0, 10)) fs.unlinkSync(path.join(DIR, f));
  } catch { stream = null; }
}

const fmt = (args) => args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ');
if (files) for (const level of ['log', 'info', 'warn', 'error']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    const now = new Date(), d = now.toISOString().slice(0, 10);
    if (d !== day) open(d);
    stream?.write(`${now.toISOString().slice(11, 19)} ${level === 'log' || level === 'info' ? '' : level.toUpperCase() + ' '}${fmt(args)}\n`);
    if (!quiet || level === 'error') orig(...args);
  };
}
export const logDir = DIR;
