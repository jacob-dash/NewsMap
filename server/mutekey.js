// The LibreWolf mute button: a small background Python script of the user's own (Mouse Button 4 toggles LibreWolf's audio).
// NewsMap only makes sure one copy is running when it starts: it looks for a pythonw.exe whose command line names
// the script and starts one, with no window, only when there is none. A running copy is never touched, and it is
// left running when NewsMap quits. Anything missing or failing is a single log line; NewsMap starts regardless.
// MUTEKEY_AUTOSTART=false turns this off; MUTEKEY_SCRIPT and MUTEKEY_PYTHON override the paths. No Claude tokens.
// MUTEKEY_EXE names a native build of the same helper (librewolf_mute.exe): when that file exists it is the one
// looked for and started, and Python is not needed. Both builds claim the same name, so they never run together.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import dotenv from 'dotenv';
import { ROOT } from './config.js';

const SCRIPT = (process.env.MUTEKEY_SCRIPT || '').trim() || path.join(os.homedir(), 'librewolf_mute.pyw');
const PYTHON = (process.env.MUTEKEY_PYTHON || '').trim() || path.join(os.homedir(), 'Anaconda3', 'pythonw.exe');
const EXE = (process.env.MUTEKEY_EXE || '').trim();
const native = () => Boolean(EXE) && fs.existsSync(EXE);

// Resolves true (running), false (not running) or null (could not tell, in which case nothing is started, so a
// failed check can never produce a second copy).
const running = () => new Promise((resolve) => {
  const quote = (text) => text.replace(/'/g, "''");
  const name = quote(path.basename(SCRIPT)).replace(/[[\]*?`]/g, '`$&');
  const ps = native()
    ? `@(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.Name -eq '${quote(path.basename(EXE))}' }).Count`
    : `@(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.Name -eq 'pythonw.exe' -and $_.CommandLine -like '*${name}*' }).Count`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 30_000 }, (e, out) => {
    const n = Number(String(out).trim());
    resolve(e || !Number.isInteger(n) ? null : n > 0);
  });
});

export async function startMuteKey() {
  try {
    if (process.platform !== 'win32' || process.env.MUTEKEY_AUTOSTART === 'false') return;
    if (!native() && (!fs.existsSync(SCRIPT) || !fs.existsSync(PYTHON))) { console.warn(`[mutekey] not started: ${fs.existsSync(SCRIPT) ? PYTHON : SCRIPT} is missing`); return; }
    const up = await running();
    if (up === null) { console.warn('[mutekey] could not list processes; not starting it'); return; }
    if (up) { console.log('[mutekey] already running; leaving it alone'); return; }
    // The ordinary user environment, minus everything NewsMap loaded from its own .env (keys, session secret).
    const env = { ...process.env };
    try { for (const k of Object.keys(dotenv.parse(fs.readFileSync(path.join(ROOT, '.env'))))) delete env[k]; } catch { /* no .env */ }
    // Detached with nothing inherited: it has no window, and it outlives NewsMap.
    const [program, args, cwd] = native() ? [EXE, [], path.dirname(EXE)] : [PYTHON, [SCRIPT], path.dirname(SCRIPT)];
    const c = spawn(program, args, { cwd, env, detached: true, windowsHide: true, stdio: 'ignore' });
    c.once('error', (e) => console.warn(`[mutekey] cannot start ${program}: ${e.code || e.message}`));
    c.unref();
    if (c.pid) console.log(`[mutekey] started (PID ${c.pid})`);
  } catch (e) { console.warn(`[mutekey] ${e.message}`); }
}
