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
#
# What is approved at the Administrator prompt is what runs. Before asking, this script takes the SHA-256 of itself,
# of netguard.exe and of the hidden launcher, and prints them. The elevated copy is started with those three hashes
# on its command line: it reads this script once, runs exactly the bytes it hashed, and checks the two program files
# after copying them into the admin-only folder. A program running as you that swaps any of the three between the
# prompt and the install is refused. (It cannot protect against files that were already changed before you ran it:
# compare the printed hashes with your build if that matters.)
param([string]$Dir = '', [string]$TaskName = '', [string]$User = "$env:USERDOMAIN\$env:USERNAME", [string]$ScriptRoot = '', [string]$ExeHash = '', [string]$VbsHash = '')
$ErrorActionPreference = 'Stop'
if (!$ScriptRoot) { $ScriptRoot = $PSScriptRoot }
$root = (Resolve-Path (Join-Path $ScriptRoot '..')).Path
function EnvValue($name) {
  $line = Get-Content (Join-Path $root '.env') -ErrorAction SilentlyContinue | Where-Object { $_ -match "^\s*$name\s*=" } | Select-Object -Last 1
  if ($line) { return ($line -replace "^\s*$name\s*=\s*", '').Trim().Trim('"') } else { return '' }
}
if (!$Dir) { $Dir = EnvValue 'NETGUARD_DIR' }
if (!$TaskName) { $TaskName = EnvValue 'NETGUARD_TASK' }
if (!$TaskName) { $TaskName = 'NewsMap NetGuard' }
if ($TaskName -notmatch '^NewsMap[\w .-]{0,48}$') { throw "The task name must start with 'NewsMap' (letters, digits, spaces, dots and dashes): '$TaskName'." }
if (!$Dir) { throw 'Set NETGUARD_DIR in .env (the netguard folder) or pass -Dir.' }
$Dir = (Resolve-Path $Dir).Path
# These values are passed to an elevated PowerShell below; refuse characters that could end the argument early.
$self = Join-Path $ScriptRoot 'install-netguard-task.ps1'
$builtVbs = Join-Path $ScriptRoot 'netguard-hidden.vbs'
foreach ($v in @($Dir, $TaskName, $User, $ScriptRoot)) { if ($v -match '["''`$;&|<>\r\n]') { throw "Unsupported character in '$v'." } }
function Sha256($path) { (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
$builtExe = Join-Path $Dir 'target\release\netguard.exe'
if (!(Test-Path -LiteralPath $builtExe)) { throw "No target\release\netguard.exe in $Dir. Build it first: cargo build --release" }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (!$admin) {
  # Ask once, in a hidden window, and report what the elevated copy did.
  # The elevated copy writes its report into the admin-only data folder (readable by this account), not into %TEMP%,
  # where a link planted under that name would have been written through as Administrator.
  $out = Join-Path (Join-Path $env:ProgramData 'NewsMap NetGuard') 'install-log.txt'
  $selfHash = Sha256 $self; $exeHash = Sha256 $builtExe; $vbsHash = Sha256 $builtVbs
  "Asking for Administrator to install these files (SHA-256):"
  "  $selfHash  install-netguard-task.ps1"
  "  $exeHash  netguard.exe"
  "  $vbsHash  netguard-hidden.vbs"
  # The elevated PowerShell reads the script once, refuses it unless those bytes have the hash above, and runs those
  # same bytes: there is no second read of the file that a swap could slip into.
  $boot = "`$b=[IO.File]::ReadAllBytes('$self'); `$h=-join([Security.Cryptography.SHA256]::Create().ComputeHash(`$b)|ForEach-Object{`$_.ToString('X2')}); if(`$h -ne '$selfHash'){exit 3}; & ([scriptblock]::Create([Text.Encoding]::UTF8.GetString(`$b).TrimStart([char]0xFEFF))) -Dir '$Dir' -TaskName '$TaskName' -User '$User' -ScriptRoot '$ScriptRoot' -ExeHash '$exeHash' -VbsHash '$vbsHash'"
  $argLine = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand $([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($boot)))"
  $started = Get-Date
  try { $elevated = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList $argLine -Wait -PassThru } catch { throw 'Administrator approval was declined, so the task was not registered.' }
  if ($elevated.ExitCode -eq 3) { throw 'install-netguard-task.ps1 changed between the prompt and the install, so nothing was installed. Run it again.' }
  # Only a report written by this run is shown; an older one says nothing about it.
  if ((Test-Path -LiteralPath $out) -and (Get-Item -LiteralPath $out).LastWriteTime -ge $started) { Get-Content -LiteralPath $out }
  if ($elevated.ExitCode -ne 0) { throw "The elevated install failed (exit $($elevated.ExitCode)); the task was not changed or may be incomplete." }
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }
}
$bin = Join-Path $env:ProgramFiles 'NewsMap NetGuard'
$data = Join-Path $env:ProgramData 'NewsMap NetGuard'
$log = Join-Path $data 'install-log.txt'
$sid = (New-Object Security.Principal.NTAccount($User)).Translate([Security.Principal.SecurityIdentifier]).Value
$transcribing = $false
try {
  # Fresh, non-inherited permissions on the folder: SYSTEM and Administrators full control, the signed-in account read
  # only. Everything inside then simply inherits them. (Pushing the folder's rules down with /T stripped each file's
  # inherited rules without adding any, leaving files that even Administrators could not open or run.)
  function Set-AdminOnly($path) {
    New-Item -ItemType Directory -Force -Path $path | Out-Null
    # The folder itself first. ProgramData lets any account create folders: one made ahead of the first install by
    # another program would keep that program as its owner (an owner can always rewrite the rules) and any rules it
    # added. Administrators take ownership, and every rule that is not one of the three below is removed.
    & takeown.exe /F $path /A | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not take ownership of $path" }
    & icacls.exe $path /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${sid}:(OI)(CI)RX" /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not set permissions on $path" }
    $keep = @('S-1-5-18', 'S-1-5-32-544', $sid)
    $extra = @((Get-Acl -LiteralPath $path).GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Where-Object { $keep -notcontains $_ } | Select-Object -Unique)
    foreach ($other in $extra) { & icacls.exe $path /remove "*$other" /Q | Out-Null; if ($LASTEXITCODE -ne 0) { throw "Could not remove a permission from $path" } }
    if (Get-ChildItem -LiteralPath $path -Force | Select-Object -First 1) {
      # Administrators take ownership first, so files left with no rules at all can still be reset.
      & takeown.exe /F "$path\*" /A /R /D Y | Out-Null
      & icacls.exe "$path\*" /reset /T /Q | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Could not reset permissions inside $path" }
    }
  }
  Set-AdminOnly $bin
  Set-AdminOnly $data
  # The report goes into the admin-only folder. Whatever sits under its name is removed first (a link is removed as a
  # link, not followed).
  if (Test-Path -LiteralPath $log) { Remove-Item -LiteralPath $log -Force }
  Start-Transcript -LiteralPath $log -Force | Out-Null; $transcribing = $true

  # Stop a running copy so its files can be replaced, and so the database is copied whole.
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Get-Process netguard -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2

  # Copy first, then check the copy: it now sits where only Administrators can write, so what is checked is what
  # will run. A file that does not match what was approved at the prompt is removed again.
  function Install-Checked($from, $name, $want) {
    $to = Join-Path $bin $name
    # A stopped netguard can hold its file for a few seconds, and NewsMap starts the task again as soon as it sees
    # the dashboard down: keep stopping it and retry for up to 20 seconds.
    for ($try = 1; ; $try++) {
      try { Copy-Item -LiteralPath $from -Destination $to -Force -ErrorAction Stop; break }
      catch {
        if ($try -ge 20) { throw }
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Get-Process netguard -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
      }
    }
    if ($want -and (Sha256 $to) -ne $want) { Remove-Item -LiteralPath $to -Force; throw "$name changed after it was approved; nothing was installed. Run the installer again." }
  }
  if (!$ExeHash -or !$VbsHash) { 'Started as Administrator directly: the files are installed as they are now, without an approval hash.' }
  Install-Checked $builtExe 'netguard.exe' $ExeHash
  Install-Checked $builtVbs 'netguard-hidden.vbs' $VbsHash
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
} finally { if ($transcribing) { Stop-Transcript | Out-Null } }
