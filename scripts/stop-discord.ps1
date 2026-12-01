# Stops the copy of Nova's Discord bridge that NewsMap started (data\discord.pid), with everything it started in
# turn. A copy started by hand with its run.bat is not touched. While NewsMap is running it starts the bridge again
# within about 15 seconds, so this is also how to restart it after editing discord.env or the bridge:
#   powershell -ExecutionPolicy Bypass -File scripts\stop-discord.ps1
$bridgeRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$bridgePidFile = Join-Path $bridgeRoot 'data\discord.pid'
if (!(Test-Path -LiteralPath $bridgePidFile)) { Write-Host 'No Discord bridge started by NewsMap is running (no data\discord.pid).'; return }
$bridgeId = 0
[void][int]::TryParse((Get-Content -LiteralPath $bridgePidFile -Raw).Trim(), [ref]$bridgeId)
$bridgeProcess = if ($bridgeId -gt 0) { Get-CimInstance Win32_Process -Filter "ProcessId=$bridgeId" -ErrorAction SilentlyContinue }
# Only the bridge counts (nova-bridge.exe, or Node running bridge.mjs where that has not been built); a stale file
# could name an unrelated program.
if ($bridgeProcess -and ($bridgeProcess.Name -eq 'nova-bridge.exe' -or ($bridgeProcess.Name -eq 'node.exe' -and $bridgeProcess.CommandLine -match 'bridge\.mjs'))) {
  & taskkill.exe /PID $bridgeId /T /F | Out-Null
  # Ended this way the bridge cannot clear its own lock.
  $bridgeLock = Join-Path $env:LOCALAPPDATA 'waifu\discord-bridge\bridge.pid'
  if ((Test-Path -LiteralPath $bridgeLock) -and (Get-Content -LiteralPath $bridgeLock -Raw).Trim() -eq "$bridgeId") { Remove-Item -LiteralPath $bridgeLock -Force -ErrorAction SilentlyContinue }
  Write-Host "Discord bridge stopped (PID $bridgeId)."
} else { Write-Host 'The Discord bridge is not running.' }
Remove-Item -LiteralPath $bridgePidFile -Force -ErrorAction SilentlyContinue
