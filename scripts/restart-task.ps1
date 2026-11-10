# Restarts the NewsMap server run by the "NewsMap" scheduled task (after editing .env or the code).
# Stopping the task ends only the launcher loop, so the server process is stopped here explicitly.
#   powershell -ExecutionPolicy Bypass -File scripts\restart-task.ps1
Stop-ScheduledTask -TaskName 'NewsMap' -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'server[\/]index\.js' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2
Start-ScheduledTask -TaskName 'NewsMap'
Start-Sleep -Seconds 6
try { $code = (Invoke-WebRequest -UseBasicParsing 'http://localhost:3000/api/events?hours=1' -TimeoutSec 20).StatusCode } catch { $code = $_.Exception.Message }
Write-Host "NewsMap restarted; http://localhost:3000 -> $code"
