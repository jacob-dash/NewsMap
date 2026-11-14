# Registers a Windows Scheduled Task "NewsMap" that starts the server at logon, hidden (scripts\run-server.ps1, which
# also relaunches it when it exits). The server then runs independently of any terminal or editor session. No admin
# rights needed:
#   powershell -ExecutionPolicy Bypass -File scripts\install-task.ps1
# Restart after changes with scripts\restart-task.ps1; remove with scripts\uninstall-task.ps1. Output: data\server.log.
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$runner = Join-Path $root 'scripts\run-server.ps1'
$newsNode = (Get-Command node -ErrorAction Stop).Source
# Started through wscript so no console or terminal window ever appears (see scripts\newsmap-hidden.vbs).
$hidden = Join-Path $root 'scripts\newsmap-hidden.vbs'
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B //Nologo `"$hidden`" `"$runner`" `"$newsNode`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
Stop-ScheduledTask -TaskName 'NewsMap' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'NewsMap' -Confirm:$false -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName 'NewsMap' -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
  -Description 'NewsMap server (node server/index.js) on http://localhost:3000' | Out-Null
Start-ScheduledTask -TaskName 'NewsMap'
Write-Host "Task 'NewsMap' registered and started. Logs: $root\data\supervisor.log and data\logs."
