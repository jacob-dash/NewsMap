# Stops and removes the "NewsMap" scheduled task created by install-task.ps1, and the server it runs.
Stop-ScheduledTask -TaskName 'NewsMap' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'NewsMap' -Confirm:$false -ErrorAction SilentlyContinue
& (Join-Path $PSScriptRoot 'stop-services.ps1') -WithNova
Write-Host "Task 'NewsMap' removed and server stopped."
