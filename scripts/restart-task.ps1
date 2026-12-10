# Restarts the NewsMap server run by the "NewsMap" scheduled task (after editing .env or the code).
# Stopping the task ends sphere-run, whose job object ends node (and with it Anubis and the other children it
# started attached); Nova keeps running. With the old supervisor task (run-server.ps1) stopping the task ended only the launcher loop, so the
# supervisor and the server processes are still stopped here explicitly.
#   powershell -ExecutionPolicy Bypass -File scripts\restart-task.ps1
Stop-ScheduledTask -TaskName 'NewsMap' -ErrorAction SilentlyContinue
# The supervisor is a child of the windowless launcher; make sure it is gone before the server is stopped, or it would relaunch it.
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match 'scripts[\\/]run-server\.ps1' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
& (Join-Path $PSScriptRoot 'stop-services.ps1')
Start-Sleep -Seconds 2
Start-ScheduledTask -TaskName 'NewsMap'
# The gateway answers 503 until the backend has polled its first source, so wait for a 200 instead of probing once.
$code = 'no answer'
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 2
  try { $code = (Invoke-WebRequest -UseBasicParsing 'http://localhost:3000/api/health' -TimeoutSec 5).StatusCode } catch { $code = $_.Exception.Message }
  if ($code -eq 200) { break }
}
Write-Host "NewsMap restarted; http://localhost:3000 -> $code"
