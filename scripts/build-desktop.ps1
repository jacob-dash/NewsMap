# Builds the desktop shell, installs it over the copy the shortcuts point at, and relaunches it.
#   powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1
# The server is not touched. Use -NoLaunch to build and install without starting the app.
param([switch]$NoLaunch)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$crate = Join-Path $root 'desktop\src-tauri'
# cargo names the binary after the crate; the installed app is called NewsMap.exe.
$built = Join-Path $crate 'target\release\newsmap-desktop.exe'

# Install where the Start Menu shortcut points, so the copy the user launches is the one replaced.
$target = $null
$link = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\NewsMap\NewsMap.lnk'
if (Test-Path -LiteralPath $link) { $target = (New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath }
if (!$target) { $target = Join-Path $env:LOCALAPPDATA 'NewsMap\NewsMap.exe' }

Push-Location -LiteralPath $crate
try {
  # cargo reports progress on stderr; run it through cmd so that is not treated as a failure here.
  cmd /c "cargo build --release 2>&1"
  if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
} finally { Pop-Location }
if (!(Test-Path -LiteralPath $built)) { throw "Build output not found: $built" }

Get-Process NewsMap -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 2
New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
Copy-Item -LiteralPath $built -Destination $target -Force
if ((Get-FileHash -LiteralPath $built).Hash -ne (Get-FileHash -LiteralPath $target).Hash) { throw "Installed copy does not match the build: $target" }
Write-Host "Installed $target"
if (!$NoLaunch) { Start-Process -FilePath $target; Write-Host 'NewsMap desktop relaunched.' }
