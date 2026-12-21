# Restarts the NewsMap server run by the "NewsMap" scheduled task (after editing .env or the code).
# Stopping the task ends sphere-run, whose job object ends node (and with it Anubis and the other children it
# started attached); Nova keeps running. With the old supervisor task (run-server.ps1) stopping the task ended only the launcher loop, so the
# supervisor and the server processes are still stopped here explicitly.
#   powershell -ExecutionPolicy Bypass -File scripts\restart-task.ps1
# Stopping the task ends node with no signal, so its own last save never runs. First ask the running server to save
# everything (POST /api/admin/drain: the store, the usage ledger, the translation cache, and the database queue) and
# wait for its answer; only then stop the task. A server that does not answer (hung, already down) is stopped anyway.
$root = Split-Path $PSScriptRoot -Parent
$port = '3001'
try { $line = Get-Content (Join-Path $root '.env') -ErrorAction Stop | Where-Object { $_ -match '^\s*PORT\s*=' } | Select-Object -First 1; if ($line) { $port = ($line -split '=', 2)[1].Trim().Trim('"') } } catch { }
$key = ''
try { $key = ((Get-Content (Join-Path $root 'data\local-session.key') -ErrorAction Stop | Select-Object -First 1) -split '\s+')[1] } catch { }
if ($key) {
  $out = & curl.exe -s -m 30 -o NUL -w '%{http_code}' -X POST -H 'Host: localhost:3000' -H 'Content-Type: application/json' -H "X-NewsMap-Local: $key" --data '{}' "http://127.0.0.1:$port/api/admin/drain"
  Write-Host "NewsMap drain before stop -> $out"
} else { Write-Host 'NewsMap drain skipped (no local key yet); stopping without the last save' }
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
