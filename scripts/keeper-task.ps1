# The keeper (server\keeper.js) as a scheduled task of its own, "NewsMapKeeper": it then looks after Nova, her Discord
# bridge, the vault engine and the T3 pin watcher, and restarting NewsMap no longer touches them. Run it elevated (the
# task runs whether or not anybody is signed in, like NewsMap's):
#   powershell -ExecutionPolicy Bypass -File scripts\keeper-task.ps1 on [-Port 8785]
#   powershell -ExecutionPolicy Bypass -File scripts\keeper-task.ps1 off
#   powershell -ExecutionPolicy Bypass -File scripts\keeper-task.ps1 status
# Each of on and off restarts NewsMap once: KEEPER_PORT in .env is what decides who looks after those programs, and
# NewsMap reads it when it starts. Nova keeps running through both.
param([Parameter(Mandatory)][ValidateSet('on', 'off', 'status')][string]$Do, [int]$Port = 8785)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$envFile = Join-Path $root '.env'
$task = 'NewsMapKeeper'
function Get-KeeperStatus([int]$At) { try { Invoke-RestMethod -UseBasicParsing "http://127.0.0.1:$At/status" -TimeoutSec 5 } catch { $null } }
# Only the KEEPER_PORT line changes; the rest of the file stays byte for byte.
function Set-KeeperPort([int]$Value) {
  $bytes = [IO.File]::ReadAllBytes($envFile)
  $latin = [Text.Encoding]::GetEncoding(28591)
  $text = $latin.GetString($bytes)
  $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
  if ($text -match '(?m)^KEEPER_PORT=[^\r\n]*') { $text = [regex]::Replace($text, '(?m)^KEEPER_PORT=[^\r\n]*', "KEEPER_PORT=$Value") }
  else { if (!$text.EndsWith("`n")) { $text += $nl }; $text += "KEEPER_PORT=$Value$nl" }
  [IO.File]::WriteAllBytes($envFile, $latin.GetBytes($text))
}
if ($Do -eq 'status') { Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Format-List TaskName, State; Get-KeeperStatus $Port | ConvertTo-Json -Depth 5; return }
if (!([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators')) { throw 'Run this from an elevated PowerShell.' }
if ($Do -eq 'on') {
  if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { throw "Port $Port is taken." }
  # The same launcher, account, triggers and settings as NewsMap's own task; only the program and the log differ.
  $news = Get-ScheduledTask -TaskName 'NewsMap'
  $was = $news.Actions[0]
  if ($was.Execute -notmatch 'sphere-run\.exe$' -or $was.Arguments -notmatch 'server/index\.js') { throw 'The NewsMap task does not run through sphere-run; not touched.' }
  $arguments = $was.Arguments.Replace('data\logs\server', 'data\logs\keeper').Replace('server/index.js', 'server/keeper.js').Replace('--env NM_GATEWAY=self ', '')
  $action = New-ScheduledTaskAction -Execute $was.Execute -Argument $arguments -WorkingDirectory $root
  Register-ScheduledTask -TaskName $task -Action $action -Trigger $news.Triggers -Settings $news.Settings -Principal $news.Principal -Description "NewsMap's keeper (server/keeper.js): Nova, her bridge, the vault engine and the T3 pin watcher" -Force | Out-Null
  Disable-ScheduledTask -TaskName $task | Out-Null
  Set-KeeperPort $Port
} else {
  Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  Disable-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Out-Null
  Set-KeeperPort 0
}
# NewsMap lets go of them (on) or takes them back (off).
& (Join-Path $PSScriptRoot 'restart-task.ps1')
if ($Do -eq 'on') {
  Enable-ScheduledTask -TaskName $task | Out-Null
  Start-ScheduledTask -TaskName $task
  $seen = $null
  for ($i = 0; $i -lt 30 -and !$seen; $i++) { Start-Sleep -Seconds 2; $seen = Get-KeeperStatus $Port }
  if (!$seen) { Write-Host "The keeper does not answer on $Port. Undo with: scripts\keeper-task.ps1 off"; exit 1 }
  Start-Sleep -Seconds 20
  Get-KeeperStatus $Port | ConvertTo-Json -Depth 5
}
