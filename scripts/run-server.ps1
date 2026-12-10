param([Parameter(Mandatory=$true)][string]$NodePath)
$ErrorActionPreference = 'Stop'
# Get-NetTCPConnection would load the NetTCPIP CIM module, which keeps about 50 MB in this long-running process.
function Test-NewsListening([int]$Port) { @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq $Port }).Count -gt 0 }
$newsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location -LiteralPath $newsRoot
$env:NM_QUIET_STDOUT = '1'
# The supervisor's own log gains a few lines per start and was never trimmed: past 1 MB, keep the newest 2,000 lines.
try { if ((Get-Item -LiteralPath 'data/supervisor.log' -ErrorAction Stop).Length -gt 1MB) { $newsTail = Get-Content -LiteralPath 'data/supervisor.log' -Tail 2000; Set-Content -LiteralPath 'data/supervisor.log' -Value $newsTail } } catch { }
Add-Content -LiteralPath 'data/supervisor.log' -Value "$(Get-Date -Format o) Supervisor started."
while ($true) {
  $newsChild = $null
  $newsGateway = $null
  try {
    $newsConfig = (& $NodePath scripts/runtime-config.mjs | ConvertFrom-Json)
    if ($LASTEXITCODE -ne 0) { throw 'Cannot load runtime configuration.' }
    if (Test-NewsListening $newsConfig.publicPort) {
      Start-Sleep -Seconds 10
      continue
    }
    # The OmniRoute gateway (the fallback behind Claude) is not started here: the server starts it when a fallback is
    # near and stops it after 30 idle minutes (server/omniroute.js).
    $newsAnubis = Join-Path $newsRoot 'data/tools/anubis/v1.28.2/anubis-1.28.2-windows-amd64/bin/anubis.exe'
    if ($newsConfig.anubis -and !(Test-Path -LiteralPath $newsAnubis)) { throw 'Anubis is required but missing. Run scripts/install-anubis.ps1.' }
    # Every run writes new log files; keep the last 14 days and never more than the newest 40.
    $newsLogs = @(Get-ChildItem -LiteralPath 'data' -File | Where-Object { $_.Name -match '^(server|anubis|edge)-\d{8}-\d{6}-[0-9a-f]{8}(-error)?\.log$' } | Sort-Object LastWriteTime -Descending)
    $newsCut = (Get-Date).AddDays(-14)
    for ($i = 0; $i -lt $newsLogs.Count; $i++) { if ($i -ge 40 -or $newsLogs[$i].LastWriteTime -lt $newsCut) { Remove-Item -LiteralPath $newsLogs[$i].FullName -Force -ErrorAction SilentlyContinue } }
    # Use a new filename per run: legacy launchers/OneDrive can hold server.log open.
    $newsRun = "$(Get-Date -Format yyyyMMdd-HHmmss)-$([guid]::NewGuid().ToString('N').Substring(0,8))"
    # The public port's proxy in front of Anubis (server/edge.js) runs inside the server process, which starts it once
    # its own port listens. A separate node process for it cost about 60 MB.
    if ($newsConfig.anubis) {
      $env:EDGE_BIND = "127.0.0.1:$($newsConfig.publicPort)"
      $env:EDGE_TARGET = "http://127.0.0.1:$($newsConfig.anubisPort)"
    } else { Remove-Item Env:EDGE_BIND, Env:EDGE_TARGET -ErrorAction SilentlyContinue }
    # Anubis's Go settings (set below) are for Anubis only, not for the server and what it starts.
    Remove-Item Env:GOMEMLIMIT, Env:GOGC -ErrorAction SilentlyContinue
    $newsChild = Start-Process -FilePath $NodePath -ArgumentList '--experimental-sqlite --disable-warning=ExperimentalWarning server/index.js' -WorkingDirectory $newsRoot -WindowStyle Hidden -RedirectStandardOutput "data/server-$newsRun.log" -RedirectStandardError "data/server-$newsRun-error.log" -PassThru
    Add-Content -LiteralPath 'data/supervisor.log' -Value "$(Get-Date -Format o) Started server PID $($newsChild.Id)."
    if ($newsConfig.anubis) {
      # A normal start listens in ~15 s, but with the PC pegged (builds, Defender scans) loading the store took over
      # 60 s, and killing the slow backend only to start it again kept the site down. Give it five minutes.
      $newsReadyUntil = (Get-Date).AddSeconds(300)
      while (!(Test-NewsListening $newsConfig.port)) {
        if ($newsChild.HasExited -or (Get-Date) -gt $newsReadyUntil) { throw 'Backend did not start in time.' }
        Start-Sleep -Seconds 1
      }
      # Anubis listens on its own loopback port; the public port belongs to the edge (server/edge.js, started below),
      # which hands every request to Anubis with the real client address in X-Real-IP.
      $env:BIND = "127.0.0.1:$($newsConfig.anubisPort)"
      $env:TARGET = "http://127.0.0.1:$($newsConfig.port)"
      # No TARGET_HOST: the browser's own Host reaches the backend, which accepts only this site's names. Rewriting it
      # to one fixed name would let a DNS-rebinding page through the backend's host check.
      Remove-Item Env:TARGET_HOST -ErrorAction SilentlyContinue
      # The client address comes from the edge's X-Real-IP. USE_REMOTE_ADDRESS would replace it with 127.0.0.1 (the
      # edge's own connection), and CUSTOM_REAL_IP_HEADER would leave it empty for a browser on this PC.
      Remove-Item Env:USE_REMOTE_ADDRESS, Env:CUSTOM_REAL_IP_HEADER -ErrorAction SilentlyContinue
      # A pass is valid only for the name and the client it was earned on (the edge sets this header to "host|client").
      $env:JWT_RESTRICTION_HEADER = 'X-NewsMap-Pass-Scope'
      $env:COOKIE_SECURE = "$($newsConfig.secure)".ToLowerInvariant()
      $env:COOKIE_HTTP_ONLY = 'true'
      # Partitioned cookies require Secure, which is incompatible with local HTTP.
      $env:COOKIE_PARTITIONED = 'false'
      # COOKIE_SAME_SITE is the name Anubis reads (an earlier COOKIE_SAME_SITE_MODE was ignored, leaving SameSite=None).
      Remove-Item Env:COOKIE_SAME_SITE_MODE -ErrorAction SilentlyContinue
      $env:COOKIE_SAME_SITE = 'Lax'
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
      # Go's default lets an idle heap sit at twice what is live. Anubis keeps about 5 MB live; a soft 32 MiB limit
      # and a tighter GC target keep it near that, and the limit is soft, so a burst of challenges still gets memory.
      $env:GOMEMLIMIT = '32MiB'
      $env:GOGC = '50'
      # Anubis reads a .env file from its working directory. Started in the project folder it loaded NewsMap's own
      # (session secret, API keys) into its environment, so it starts in its own folder instead.
      $newsGateway = Start-Process -FilePath $newsAnubis -WorkingDirectory (Split-Path -Parent $newsAnubis) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $newsRoot "data/anubis-$newsRun.log") -RedirectStandardError (Join-Path $newsRoot "data/anubis-$newsRun-error.log") -PassThru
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
