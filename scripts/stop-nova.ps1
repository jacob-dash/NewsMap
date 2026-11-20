# Stops the copy of Nova that NewsMap started (data\nova.pid), with everything it started in turn. A copy started
# by hand with her run.bat is not touched. While NewsMap is running with NOVA_AUTOSTART on, it starts her again
# within about 15 seconds, so this is also how to restart her after editing her config.json:
#   powershell -ExecutionPolicy Bypass -File scripts\stop-nova.ps1
$novaRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$novaPidFile = Join-Path $novaRoot 'data\nova.pid'
if (!(Test-Path -LiteralPath $novaPidFile)) { Write-Host 'No copy of Nova started by NewsMap is running (no data\nova.pid).'; return }
$novaId = 0
[void][int]::TryParse((Get-Content -LiteralPath $novaPidFile -Raw).Trim(), [ref]$novaId)
$novaProcess = if ($novaId -gt 0) { Get-CimInstance Win32_Process -Filter "ProcessId=$novaId" -ErrorAction SilentlyContinue }
# Only a Python running her server counts; a stale file could name an unrelated program.
if ($novaProcess -and $novaProcess.Name -match '^pythonw?\.exe$' -and $novaProcess.CommandLine -match '-m\s+app\.server') {
  & taskkill.exe /PID $novaId /T /F | Out-Null
  Write-Host "Nova stopped (PID $novaId)."
} else { Write-Host 'Nova is not running.' }
Remove-Item -LiteralPath $novaPidFile -Force -ErrorAction SilentlyContinue
