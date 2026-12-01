// Launch the local AnimDL installation with an interactive console for source selection.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function findAnimdl(env = process.env, exists = fs.existsSync) {
  const root = (env.ANIMDL_DIR || '').trim() || path.join(env.USERPROFILE || os.homedir(), 'animdl');
  const exe = path.join(root, '.venv', 'Scripts', 'animdl.exe');
  return exists(exe) ? { root, exe } : null;
}

export function streamArgs({ title, episode } = {}) {
  const query = typeof title === 'string' ? title.trim() : '';
  if (!query || query.length > 200 || /[\x00-\x1f\x7f]/.test(query)) throw new Error('A valid anime title is required');
  if (episode != null && (!Number.isSafeInteger(episode) || episode < 0 || episode > 100000)) throw new Error('Invalid episode');
  return ['-x', 'stream', '-r', String(episode || 1), '--', query];
}

const encoded = (s) => Buffer.from(s, 'utf16le').toString('base64');

export function launchScript(installation, args) {
  // All variable data is decoded as JSON, never interpolated into executable PowerShell text.
  const data = Buffer.from(JSON.stringify({ ...installation, args }), 'utf8').toString('base64');
  const session = `$d = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json
$Host.UI.RawUI.WindowTitle = 'NewsMap - AnimDL'
Set-Location -LiteralPath $d.root
$streamArgs = @($d.args)
& $d.exe @streamArgs
Write-Host "AnimDL finished (exit $LASTEXITCODE)."
Read-Host 'Press Enter to close'`;
  // Start-Process creates a real console even when NewsMap runs as a windowless scheduled task.
  return `Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WindowStyle Normal -ArgumentList @('-NoProfile', '-EncodedCommand', '${encoded(session)}') -ErrorAction Stop`;
}

function childEnv() {
  const env = {};
  for (const k of ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'windir', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'ANIMDL_CONFIG']) if (process.env[k]) env[k] = process.env[k];
  return env;
}

export async function openAnimdl(target, { platform = process.platform, find = findAnimdl, spawnProcess = spawn } = {}) {
  const args = streamArgs(target);
  if (platform !== 'win32') return { opened: false, reason: 'AnimDL launching requires the Windows PC running NewsMap' };
  const installation = find();
  if (!installation) return { opened: false, reason: 'AnimDL not found. Set ANIMDL_DIR to its installation folder.' };
  return new Promise((resolve) => {
    const c = spawnProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(launchScript(installation, args))], { env: childEnv(), windowsHide: true, stdio: 'ignore' });
    c.once('error', () => resolve({ opened: false, reason: 'Could not start AnimDL' }));
    c.once('exit', (code) => resolve(code === 0 ? { opened: true, episode: Number(args[3]) } : { opened: false, reason: 'Could not open the AnimDL console' }));
  });
}
