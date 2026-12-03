# Registers the "NewsMap NetGuard" scheduled task: netguard, elevated, with no window. Run once (and again after
# rebuilding netguard); it asks for Administrator itself. After that NewsMap starts the task whenever the firewall is
# not running, with no prompt.
#
# The task runs elevated, so everything it runs or reads lives where only Administrators can write:
#   C:\Program Files\NewsMap NetGuard      netguard.exe and the hidden launcher (copied from the build folder)
#   C:\ProgramData\NewsMap NetGuard        netguard.toml, its keys, lists and database (your account may read)
# Otherwise any program running as you could replace netguard.exe or its settings and be started as Administrator
# with no prompt. The data is copied from the build folder the first time only; later runs refresh the program.
#
# The build folder comes from NETGUARD_DIR in .env, or pass -Dir. Remove with: Unregister-ScheduledTask 'NewsMap NetGuard'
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
# These values are passed to an elevated PowerShell below; refuse characters that could end the argument early.
foreach ($v in @($Dir, $TaskName, $User)) { if ($v -match '["''`$;&|<>\r\n]') { throw "Unsupported character in '$v'." } }
$builtExe = Join-Path $Dir 'target\release\netguard.exe'
if (!(Test-Path -LiteralPath $builtExe)) { throw "No target\release\netguard.exe in $Dir. Build it first: cargo build --release" }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (!$admin) {
  # Ask once, in a hidden window, and report what the elevated copy did.
  $out = Join-Path $env:TEMP 'newsmap-netguard-task.txt'; Remove-Item -LiteralPath $out -ErrorAction SilentlyContinue
  $argLine = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`" -Dir `"$Dir`" -TaskName `"$TaskName`" -User `"$User`""
  try { Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList $argLine -Wait } catch { throw 'Administrator approval was declined, so the task was not registered.' }
  if (Test-Path -LiteralPath $out) { Get-Content -LiteralPath $out }
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }
}
$log = Join-Path $env:TEMP 'newsmap-netguard-task.txt'
Start-Transcript -LiteralPath $log -Force | Out-Null
try {
  $bin = Join-Path $env:ProgramFiles 'NewsMap NetGuard'
  $data = Join-Path $env:ProgramData 'NewsMap NetGuard'
  $sid = (New-Object Security.Principal.NTAccount($User)).Translate([Security.Principal.SecurityIdentifier]).Value
  # Fresh, non-inherited permissions on the folder: SYSTEM and Administrators full control, the signed-in account read
  # only. Everything inside then simply inherits them. (Pushing the folder's rules down with /T stripped each file's
  # inherited rules without adding any, leaving files that even Administrators could not open or run.)
  function Set-AdminOnly($path) {
    New-Item -ItemType Directory -Force -Path $path | Out-Null
    & icacls.exe $path /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${sid}:(OI)(CI)RX" /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not set permissions on $path" }
    if (Get-ChildItem -LiteralPath $path -Force | Select-Object -First 1) {
      # Administrators take ownership first, so files left with no rules at all can still be reset.
      & takeown.exe /F "$path\*" /A /R /D Y | Out-Null
      & icacls.exe "$path\*" /reset /T /Q | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Could not reset permissions inside $path" }
    }
  }
  Set-AdminOnly $bin
  Set-AdminOnly $data

  # Stop a running copy so its files can be replaced, and so the database is copied whole.
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Get-Process netguard -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2

  Copy-Item -LiteralPath $builtExe -Destination (Join-Path $bin 'netguard.exe') -Force
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'netguard-hidden.vbs') -Destination (Join-Path $bin 'netguard-hidden.vbs') -Force
  if (!(Test-Path -LiteralPath (Join-Path $data 'netguard.toml'))) {
    # First install: bring the settings, keys, lists and database over (not the source code or build output).
    Get-ChildItem -LiteralPath $Dir -File | Where-Object { $_.Name -like 'netguard*' } |
      ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $data $_.Name) -Force }
    "Copied netguard's settings and data to $data. The copies in $Dir are no longer used and can be deleted."
  }
  # Copied files keep their old permissions; reapply the admin-only ones to everything.
  Set-AdminOnly $bin
  Set-AdminOnly $data

  $vbs = Join-Path $bin 'netguard-hidden.vbs'
  $exe = Join-Path $bin 'netguard.exe'
  $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\wscript.exe" -Argument "//B //Nologo `"$vbs`" `"$data`" `"$exe`"" -WorkingDirectory $data
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
  $principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Highest
  Register-ScheduledTask -TaskName $TaskName -Action $action -Settings $settings -Principal $principal -Force `
    -Description 'netguard firewall monitor, started by NewsMap. Runs elevated with no window, from admin-only folders.' | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  "Registered '$TaskName' for $User, running $exe with data in $data"
} finally { Stop-Transcript | Out-Null }
