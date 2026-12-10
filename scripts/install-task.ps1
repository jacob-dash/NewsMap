# Registers a Windows Scheduled Task "NewsMap" that starts the server at logon, hidden. No admin rights needed:
#   powershell -ExecutionPolicy Bypass -File scripts\install-task.ps1 [-Supervisor]
# By default the task runs sphere-run (Infrastructure\sphere-run\deploy\sphere-run.exe, the shared launcher), which
# starts node with no window, restarts it when it exits, writes its console output to data\logs\server-<day>.log, and
# ends it when the task is stopped. The server itself starts the edge and Anubis (NM_GATEWAY=self, server/anubis.js).
# With -Supervisor, or without sphere-run, it runs the old PowerShell supervisor (scripts\run-server.ps1) instead.
# Restart after changes with scripts\restart-task.ps1 (npm run restart); remove with scripts\uninstall-task.ps1.
param([switch]$Supervisor)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$newsNode = (Get-Command node -ErrorAction Stop).Source
$sphereRun = Join-Path (Split-Path -Parent $root) 'sphere-run\deploy\sphere-run.exe'
if (!$Supervisor -and (Test-Path -LiteralPath $sphereRun)) {
  $action = New-ScheduledTaskAction -Execute $sphereRun -WorkingDirectory $root -Argument ("--log data\logs\server --keep-days 14 --restart --job child " +
    "--env NM_QUIET_STDOUT=1 --env NM_GATEWAY=self -- `"$newsNode`" --experimental-sqlite --disable-warning=ExperimentalWarning server/index.js")
  $how = 'sphere-run'
} else {
  # Started through wscript so no console or terminal window ever appears (see scripts\newsmap-hidden.vbs).
  $runner = Join-Path $root 'scripts\run-server.ps1'
  $hidden = Join-Path $root 'scripts\newsmap-hidden.vbs'
  $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B //Nologo `"$hidden`" `"$runner`" `"$newsNode`"" -WorkingDirectory $root
  $how = 'run-server.ps1'
}
# At logon, and every minute "start if not running" (IgnoreNew), like every other sphere app task.
$trigger = @(
  (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),
  (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1))
)
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
Stop-ScheduledTask -TaskName 'NewsMap' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'NewsMap' -Confirm:$false -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName 'NewsMap' -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
  -Description "NewsMap server (node server/index.js) on http://localhost:3000, started by $how" | Out-Null
Start-ScheduledTask -TaskName 'NewsMap'
Write-Host "Task 'NewsMap' registered ($how) and started. Logs: $root\data\logs."
