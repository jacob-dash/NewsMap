// Secrets at rest. On Windows a JSON value is sealed with DPAPI (CurrentUser scope): only this Windows account on this
// machine can open it, so a copy of the file in a cloud-synced folder or a backup is useless elsewhere. The plaintext
// goes to PowerShell on stdin, never on a command line. Other platforms fall back to a 0600 plain file.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const PS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];
const SEAL = "Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd(); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($in),$null,'CurrentUser'))";
const OPEN = "Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd().Trim(); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in),$null,'CurrentUser'))";
const run = (script, input) => execFileSync('powershell.exe', [...PS, script], { input, encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 1024 * 1024 }).trim();
export const sealed = () => process.platform === 'win32';

export function writeSecret(file, value) {
  const json = JSON.stringify(value);
  const body = sealed() ? JSON.stringify({ v: 1, dpapi: run(SEAL, json) }) : json;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
// Returns the value, or null when the file is missing or cannot be opened by this account. A plain file left by an
// older version is sealed in place on first read.
export function readSecret(file) {
  let raw; try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (raw && typeof raw.dpapi === 'string') {
    if (!sealed()) return null;
    try { return JSON.parse(run(OPEN, raw.dpapi)); } catch { console.warn('[secrets] could not open a sealed file (different Windows account or machine?)'); return null; }
  }
  if (raw && sealed()) { try { writeSecret(file, raw); console.log('[secrets] sealed a plaintext secret file with DPAPI'); } catch (e) { console.warn(`[secrets] could not seal: ${e.message}`); } }
  return raw;
}
