# The keeper (server\keeper.js) as a scheduled task of its own, "NewsMapKeeper": it then looks after Nova, her Discord
# bridge, the vault engine and the T3 pin watcher, and restarting NewsMap no longer touches them. Run it elevated (the
# task runs whether or not anybody is signed in, like NewsMap's):
#   powershell -ExecutionPolicy Bypass -File scripts\keeper-task.ps1 on [-Port 8785] [-RestartNova]
#   powershell -ExecutionPolicy Bypass -File scripts\keeper-task.ps1 off
#   powershell -ExecutionPolicy Bypass -File scripts\keeper-task.ps1 restart     (after a change in .env; Nova stays up, the others restart)
#   powershell -ExecutionPolicy Bypass -File scripts\keeper-task.ps1 status
# Each of on and off restarts NewsMap once: KEEPER_PORT in .env is what decides who looks after those programs, and
# NewsMap reads it when it starts. Nova keeps running through both, unless -RestartNova is given.
# "on" also makes "NovaDesktop", a task without a trigger that runs only while the owner is signed in: the keeper starts
# Nova through it (NOVA_TASK), so she has a screen and a microphone. With nobody signed in, after a restart of the PC for
# example, the keeper starts her in the background by itself.
# A keeper that does not come up is undone at once, as with "off".
param([Parameter(Mandatory)][ValidateSet('on', 'off', 'restart', 'status')][string]$Do, [int]$Port = 8785, [switch]$RestartNova)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$envFile = Join-Path $root '.env'
$task = 'NewsMapKeeper'
$novaTask = 'NovaDesktop'
function Get-KeeperStatus([int]$At) { try { Invoke-RestMethod -UseBasicParsing "http://127.0.0.1:$At/status" -TimeoutSec 5 } catch { $null } }
function Get-EnvValue([string]$Name) {
  $line = Get-Content -LiteralPath $envFile | Where-Object { $_ -match "^\s*$Name\s*=" } | Select-Object -Last 1
  if ($line) { ($line -split '=', 2)[1].Trim().Trim('"').Trim("'") } else { '' }
}
# Only the named line changes; the rest of the file stays byte for byte.
function Set-EnvValue([string]$Name, [string]$Value) {
  $latin = [Text.Encoding]::GetEncoding(28591)
  $text = $latin.GetString([IO.File]::ReadAllBytes($envFile))
  $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
  if ($text -match "(?m)^$Name=[^\r\n]*") { $text = [regex]::Replace($text, "(?m)^$Name=[^\r\n]*", "$Name=$Value") }
  else { if (!$text.EndsWith("`n")) { $text += $nl }; $text += "$Name=$Value$nl" }
  [IO.File]::WriteAllBytes($envFile, $latin.GetBytes($text))
}
function Stop-Keeper {
  Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  Disable-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Out-Null
  Set-EnvValue 'KEEPER_PORT' '0'
  Set-EnvValue 'NOVA_TASK' ''
  & (Join-Path $PSScriptRoot 'restart-task.ps1')
}
if ($Do -eq 'status') { Get-ScheduledTask -TaskName $task, $novaTask -ErrorAction SilentlyContinue | Format-List TaskName, State; Get-KeeperStatus $Port | ConvertTo-Json -Depth 5; return }
if (!([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators')) { throw 'Run this from an elevated PowerShell.' }
if ($Do -eq 'off') { Stop-Keeper; return }
if ($Do -eq 'restart') {
  $before = (Get-KeeperStatus $Port).pid
  Stop-ScheduledTask -TaskName $task
  Start-Sleep -Seconds 2
  Start-ScheduledTask -TaskName $task
  $seen = $null
  for ($i = 0; $i -lt 30 -and !($seen -and $seen.pid -ne $before); $i++) { Start-Sleep -Seconds 2; $seen = Get-KeeperStatus $Port }
  if (!$seen -or $seen.pid -eq $before) { Write-Host "The keeper did not come back on $Port."; exit 1 }
  Start-Sleep -Seconds 25
  Get-KeeperStatus $Port | ConvertTo-Json -Depth 5
  return
}

if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { throw "Port $Port is taken." }
# The same launcher, account, triggers and settings as NewsMap's own task; only the program and the log differ.
$news = Get-ScheduledTask -TaskName 'NewsMap'
$was = $news.Actions[0]
if ($was.Execute -notmatch 'sphere-run\.exe$' -or $was.Arguments -notmatch 'server/index\.js') { throw 'The NewsMap task does not run through sphere-run; not touched.' }
$arguments = $was.Arguments.Replace('data\logs\server', 'data\logs\keeper').Replace('server/index.js', 'server/keeper.js').Replace('--env NM_GATEWAY=self ', '')
$action = New-ScheduledTaskAction -Execute $was.Execute -Argument $arguments -WorkingDirectory $root
Register-ScheduledTask -TaskName $task -Action $action -Trigger $news.Triggers -Settings $news.Settings -Principal $news.Principal -Description "NewsMap's keeper (server/keeper.js): Nova, her bridge, the vault engine and the T3 pin watcher" -Force | Out-Null
Disable-ScheduledTask -TaskName $task | Out-Null

$novaDir = Get-EnvValue 'NOVA_DIR'
$haveNova = $false
if ($novaDir -and (Test-Path -LiteralPath (Join-Path $novaDir 'app\server.py'))) {
  $novaDir = (Resolve-Path -LiteralPath $novaDir).Path
  $python = Get-EnvValue 'NOVA_PYTHON'
  if (!$python) { $python = Join-Path $env:LOCALAPPDATA 'waifu\venv\Scripts\pythonw.exe' }
  if (!(Test-Path -LiteralPath $python)) { throw "$python is missing." }
  # The same log file name and Python settings as when the keeper starts her itself (server\nova.js). No --restart: the
  # keeper decides about that. --job child: what she starts herself outlives her, as before.
  $novaArguments = "--log `"$(Join-Path $root 'data\logs\nova')`" --keep-days 14 --job child --env PYTHONIOENCODING=utf-8 --env PYTHONUNBUFFERED=1 -- `"$python`" -m app.server --no-browser"
  $novaAction = New-ScheduledTaskAction -Execute $was.Execute -Argument $novaArguments -WorkingDirectory $novaDir
  $novaWho = New-ScheduledTaskPrincipal -UserId $news.Principal.UserId -LogonType Interactive -RunLevel Limited
  $novaSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -Priority 5
  Register-ScheduledTask -TaskName $novaTask -Action $novaAction -Principal $novaWho -Settings $novaSettings -Description 'Nova in the session of the owner who is signed in. Started by the keeper; no trigger.' -Force | Out-Null
  $haveNova = $true
}

Set-EnvValue 'KEEPER_PORT' "$Port"
if ($haveNova) { Set-EnvValue 'NOVA_TASK' $novaTask }
$seen = $null
try {
  # NewsMap lets go of them, then the keeper takes them over.
  & (Join-Path $PSScriptRoot 'restart-task.ps1')
  Enable-ScheduledTask -TaskName $task | Out-Null
  Start-ScheduledTask -TaskName $task
  for ($i = 0; $i -lt 30 -and !$seen; $i++) { Start-Sleep -Seconds 2; $seen = Get-KeeperStatus $Port }
} catch { Write-Host "Failed: $($_.Exception.Message)" }
if (!$seen) { Write-Host "The keeper does not answer on $Port. Undoing it."; Stop-Keeper; exit 1 }
Start-Sleep -Seconds 20
if ($RestartNova) { & (Join-Path $PSScriptRoot 'stop-nova.ps1'); Start-Sleep -Seconds 60 }
Get-KeeperStatus $Port | ConvertTo-Json -Depth 5
