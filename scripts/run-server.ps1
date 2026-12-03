param([Parameter(Mandatory=$true)][string]$NodePath)
$ErrorActionPreference = 'Stop'
$newsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location -LiteralPath $newsRoot
$env:NM_QUIET_STDOUT = '1'
Add-Content -LiteralPath 'data/supervisor.log' -Value "$(Get-Date -Format o) Supervisor started."
while ($true) {
  $newsChild = $null
  $newsGateway = $null
  try {
    $newsConfig = (& $NodePath scripts/runtime-config.mjs | ConvertFrom-Json)
    if ($LASTEXITCODE -ne 0) { throw 'Cannot load runtime configuration.' }
    if (Get-NetTCPConnection -LocalPort $newsConfig.publicPort -State Listen -ErrorAction SilentlyContinue) {
      Start-Sleep -Seconds 10
      continue
    }
    # Model calls go through the local OmniRoute gateway when .env sets OMNIROUTE_API_KEY; make sure it is up first.
    if (Select-String -LiteralPath (Join-Path $newsRoot '.env') -Pattern '^\s*OMNIROUTE_API_KEY\s*=\s*\S' -Quiet -ErrorAction SilentlyContinue) {
      try { & (Join-Path $PSScriptRoot 'start-omniroute.ps1') | Out-Null } catch { Add-Content -LiteralPath 'data/supervisor.log' -Value "$(Get-Date -Format o) OmniRoute start failed: $($_.Exception.Message)" }
    }
    $newsAnubis = Join-Path $newsRoot 'data/tools/anubis/v1.28.2/anubis-1.28.2-windows-amd64/bin/anubis.exe'
    if ($newsConfig.anubis -and !(Test-Path -LiteralPath $newsAnubis)) { throw 'Anubis is required but missing. Run scripts/install-anubis.ps1.' }
    # Every run writes new log files; keep the last 14 days and never more than the newest 40.
    $newsLogs = @(Get-ChildItem -LiteralPath 'data' -File | Where-Object { $_.Name -match '^(server|anubis)-\d{8}-\d{6}-[0-9a-f]{8}(-error)?\.log$' } | Sort-Object LastWriteTime -Descending)
    $newsCut = (Get-Date).AddDays(-14)
    for ($i = 0; $i -lt $newsLogs.Count; $i++) { if ($i -ge 40 -or $newsLogs[$i].LastWriteTime -lt $newsCut) { Remove-Item -LiteralPath $newsLogs[$i].FullName -Force -ErrorAction SilentlyContinue } }
    # Use a new filename per run: legacy launchers/OneDrive can hold server.log open.
    $newsRun = "$(Get-Date -Format yyyyMMdd-HHmmss)-$([guid]::NewGuid().ToString('N').Substring(0,8))"
    $newsChild = Start-Process -FilePath $NodePath -ArgumentList 'server/index.js' -WorkingDirectory $newsRoot -WindowStyle Hidden -RedirectStandardOutput "data/server-$newsRun.log" -RedirectStandardError "data/server-$newsRun-error.log" -PassThru
    Add-Content -LiteralPath 'data/supervisor.log' -Value "$(Get-Date -Format o) Started server PID $($newsChild.Id)."
    if ($newsConfig.anubis) {
      $newsReadyUntil = (Get-Date).AddSeconds(60)
      while (!(Get-NetTCPConnection -LocalPort $newsConfig.port -State Listen -ErrorAction SilentlyContinue)) {
        if ($newsChild.HasExited -or (Get-Date) -gt $newsReadyUntil) { throw 'Backend did not start in time.' }
        Start-Sleep -Seconds 1
      }
      $env:BIND = "127.0.0.1:$($newsConfig.publicPort)"
      $env:TARGET = "http://127.0.0.1:$($newsConfig.port)"
      # No TARGET_HOST: the browser's own Host reaches the backend, which accepts only this site's names. Rewriting it
      # to one fixed name would let a DNS-rebinding page through the backend's host check.
      Remove-Item Env:TARGET_HOST -ErrorAction SilentlyContinue
      $env:USE_REMOTE_ADDRESS = 'true'
      $env:COOKIE_SECURE = "$($newsConfig.secure)".ToLowerInvariant()
      $env:COOKIE_HTTP_ONLY = 'true'
      # Partitioned cookies require Secure, which is incompatible with local HTTP.
      $env:COOKIE_PARTITIONED = 'false'
      $env:COOKIE_SAME_SITE_MODE = 'Lax'
      $env:COOKIE_PREFIX = 'newsmap-anubis'
      # Hosts the browser check may return to: PUBLIC_URL, its loopback twin, and PUBLIC_HOSTS (a tunnel name).
      $env:REDIRECT_DOMAINS = $newsConfig.redirectDomains
      $env:POLICY_FNAME = Join-Path $newsRoot 'security/anubis-policy.json'
      $env:SERVE_ROBOTS_TXT = 'true'
      # Sign the browser check with a key that survives restarts. With a new key every start, each restart made every
      # open page fail until it was refreshed by hand.
      $newsKey = Join-Path $newsRoot 'data/anubis-key.hex'
      if (!(Test-Path -LiteralPath $newsKey)) {
        $newsBytes = New-Object byte[] 32
        [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($newsBytes)
        [IO.File]::WriteAllText($newsKey, (-join ($newsBytes | ForEach-Object { $_.ToString('x2') })))
      }
      $env:ED25519_PRIVATE_KEY_HEX_FILE = $newsKey
      $env:METRICS_BIND = '127.0.0.1:9090'
      $newsGateway = Start-Process -FilePath $newsAnubis -WorkingDirectory $newsRoot -WindowStyle Hidden -RedirectStandardOutput "data/anubis-$newsRun.log" -RedirectStandardError "data/anubis-$newsRun-error.log" -PassThru
      Add-Content -LiteralPath 'data/supervisor.log' -Value "$(Get-Date -Format o) Started Anubis PID $($newsGateway.Id)."
      while (!$newsChild.HasExited -and !$newsGateway.HasExited) { Start-Sleep -Seconds 2 }
    } else { $newsChild.WaitForExit() }
  } catch { Add-Content -LiteralPath 'data/supervisor.log' -Value "$(Get-Date -Format o) Launch failed: $($_.Exception.Message)" }
  finally {
    foreach ($newsManaged in @($newsGateway, $newsChild)) {
      if ($null -ne $newsManaged) {
        if (!$newsManaged.HasExited) { Stop-Process -Id $newsManaged.Id -Force -ErrorAction SilentlyContinue }
        $newsManaged.Dispose()
      }
    }
  }
  Start-Sleep -Seconds 10
}
