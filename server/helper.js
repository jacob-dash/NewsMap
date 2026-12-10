// Builds scripts/nm-helper.cs into data/tools/nm-helper-<hash>.exe with the C# compiler that ships with .NET
// Framework, once per source change. The clipboard and window-title watchers run this small exe instead of a resident
// PowerShell (about 10 MB instead of about 90 MB each). Resolves to null when it cannot be built (not Windows, no
// compiler, a failed build): callers then fall back to PowerShell.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './config.js';

const SOURCE = fileURLToPath(new URL('../scripts/nm-helper.cs', import.meta.url));
const TOOLS = path.join(DATA_DIR, 'tools');

function compiler() {
  const win = process.env.WINDIR || 'C:\\Windows';
  return ['Framework64', 'Framework'].map((f) => path.join(win, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((p) => fs.existsSync(p)) || null;
}

async function build() {
  if (process.platform !== 'win32' || process.env.NM_HELPER === 'false') return null;
  const src = await fs.promises.readFile(SOURCE);
  const exe = path.join(TOOLS, `nm-helper-${crypto.createHash('sha256').update(src).digest('hex').slice(0, 12)}.exe`);
  if (fs.existsSync(exe)) return exe;
  const csc = compiler();
  if (!csc) return null;
  await fs.promises.mkdir(TOOLS, { recursive: true });
  const tmp = `${exe}.${process.pid}.tmp.exe`;
  await new Promise((resolve, reject) => execFile(csc, ['/nologo', '/target:exe', '/optimize+', `/out:${tmp}`, SOURCE], { windowsHide: true, timeout: 60_000 }, (e, stdout) => (e ? reject(new Error(String(stdout || e.message).trim().slice(0, 300))) : resolve())));
  // Another server process may have built and started the same exe meanwhile; then keep that one.
  try { await fs.promises.rename(tmp, exe); } catch (e) { await fs.promises.rm(tmp, { force: true }); if (!fs.existsSync(exe)) throw e; }
  // Builds of older sources are no longer used.
  for (const f of await fs.promises.readdir(TOOLS)) if (/^nm-helper-[0-9a-f]{12}\.exe/.test(f) && path.join(TOOLS, f) !== exe) fs.promises.rm(path.join(TOOLS, f), { force: true }).catch(() => {});
  return exe;
}

let pending = null;
export function nativeHelper() {
  pending ??= build().catch((e) => { console.warn(`[helper] could not build nm-helper.exe, using PowerShell: ${e.message}`); return null; });
  return pending;
}
