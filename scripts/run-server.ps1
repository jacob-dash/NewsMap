param([Parameter(Mandatory=$true)][string]$NodePath)
$ErrorActionPreference = 'Stop'
$newsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location -LiteralPath $newsRoot
$env:NM_QUIET_STDOUT = '1'
Add-Content -LiteralPath 'data/supervisor.log' -Value "$(Get-Date -Format o) Supervisor started."
while ($true) {
  if (Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue) {
    Start-Sleep -Seconds 10
    continue
  }
  try {
    # Use a new filename per run: legacy launchers/OneDrive can hold server.log open.
    $newsRun = "$(Get-Date -Format yyyyMMdd-HHmmss)-$([guid]::NewGuid().ToString('N').Substring(0,8))"
    $newsChild = Start-Process -FilePath $NodePath -ArgumentList 'server/index.js' -WorkingDirectory $newsRoot -WindowStyle Hidden -RedirectStandardOutput "data/server-$newsRun.log" -RedirectStandardError "data/server-$newsRun-error.log" -PassThru
    Add-Content -LiteralPath 'data/supervisor.log' -Value "$(Get-Date -Format o) Started server PID $($newsChild.Id)."
    $newsChild.WaitForExit()
    $newsChild.Dispose()
  } catch { Add-Content -LiteralPath 'data/supervisor.log' -Value "$(Get-Date -Format o) Launch failed: $($_.Exception.Message)" }
  Start-Sleep -Seconds 10
}
