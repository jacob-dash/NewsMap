# Stops and removes the "NewsMap" scheduled task created by install-task.ps1, and the server it runs.
Stop-ScheduledTask -TaskName 'NewsMap' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'NewsMap' -Confirm:$false -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'server\\index\.js' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Write-Host "Task 'NewsMap' removed and server stopped."
