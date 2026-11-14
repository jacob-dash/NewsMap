# Registers the "NewsMap NetGuard" scheduled task: netguard, elevated, with no window. Run once; it asks for
# Administrator itself. After that NewsMap starts the task whenever the firewall is not running, with no prompt.
# The folder comes from NETGUARD_DIR in .env, or pass -Dir. Remove with: Unregister-ScheduledTask 'NewsMap NetGuard'
param([string]$Dir = '', [string]$TaskName = '', [string]$User = "$env:USERDOMAIN\$env:USERNAME")
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
function EnvValue($name) {
  $line = Get-Content (Join-Path $root '.env') -ErrorAction SilentlyContinue | Where-Object { $_ -match "^\s*$name\s*=" } | Select-Object -Last 1
  if ($line) { return ($line -replace "^\s*$name\s*=\s*", '').Trim().Trim('"') } else { return '' }
}
if (!$Dir) { $Dir = EnvValue 'NETGUARD_DIR' }
if (!$TaskName) { $TaskName = EnvValue 'NETGUARD_TASK' }
if (!$TaskName) { $TaskName = 'NewsMap NetGuard' }
if (!$Dir) { throw 'Set NETGUARD_DIR in .env (the netguard folder) or pass -Dir.' }
$Dir = (Resolve-Path $Dir).Path
if (!(Test-Path (Join-Path $Dir 'target\release\netguard.exe'))) { throw "No target\release\netguard.exe in $Dir. Build it first: cargo build --release" }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (!$admin) {
  # Ask once, in a hidden window, and report what the elevated copy did.
  $out = Join-Path $env:TEMP 'newsmap-netguard-task.txt'; Remove-Item $out -ErrorAction SilentlyContinue
  $argLine = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"& '$PSCommandPath' -Dir '$Dir' -TaskName '$TaskName' -User '$User' *> '$out'`""
  try { Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList $argLine -Wait } catch { throw 'Administrator approval was declined, so the task was not registered.' }
  if (Test-Path $out) { Get-Content $out }
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }
}

$vbs = Join-Path $PSScriptRoot 'netguard-hidden.vbs'
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B //Nologo `"$vbs`" `"$Dir`"" -WorkingDirectory $Dir
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName $TaskName -Action $action -Settings $settings -Principal $principal -Force `
  -Description 'netguard firewall monitor, started by NewsMap. Runs elevated with no window.' | Out-Null
"Registered '$TaskName' for $User, running netguard from $Dir"
