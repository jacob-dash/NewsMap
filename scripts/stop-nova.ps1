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
# Started at boot she runs in the background session, and a shell without elevation can neither read her command line nor
# end her. That is not "not running": keep nova.pid, or NewsMap stops looking after her (2026-12-24).
if ($novaProcess -and $novaProcess.Name -match '^pythonw?\.exe$' -and !$novaProcess.CommandLine) {
  Write-Host "Nova (PID $novaId) runs in the background session: run this again from an elevated PowerShell. Nothing was changed."
  exit 1
}
# Only a Python running her server counts; a stale file could name an unrelated program.
if ($novaProcess -and $novaProcess.Name -match '^pythonw?\.exe$' -and $novaProcess.CommandLine -match '-m\s+app\.server') {
  & taskkill.exe /PID $novaId /T /F | Out-Null
  # A process that is ending can still be listed for a moment: look for up to 10 seconds before saying it failed.
  for ($i = 0; $i -lt 40 -and (Get-Process -Id $novaId -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 250 }
  if (Get-Process -Id $novaId -ErrorAction SilentlyContinue) { Write-Host "Nova (PID $novaId) could not be stopped. Nothing was changed."; exit 1 }
  Write-Host "Nova stopped (PID $novaId)."
} else { Write-Host 'Nova is not running.' }
# Only while it still names her: she may have been started again already.
$novaNow = "$(Get-Content -LiteralPath $novaPidFile -Raw -ErrorAction SilentlyContinue)".Trim()
if ($novaNow -eq "$novaId" -or $novaNow -notmatch '^[1-9]\d*$') { Remove-Item -LiteralPath $novaPidFile -Force -ErrorAction SilentlyContinue }
