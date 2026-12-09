# Starts the local OmniRoute gateway (http://127.0.0.1:20128) when it is not already listening. NewsMap
# (server/omniroute.js) runs it on demand, when a fallback from Claude is near, and runs it with -Stop after 30 idle
# minutes. It can also be run by hand:
#   powershell -ExecutionPolicy Bypass -File scripts\start-omniroute.ps1 [-Stop]
param([switch]$Stop)
# OmniRoute needs Node >= 22.22.2. It runs on a portable Node in %LOCALAPPDATA%\omniroute-node, so the system Node
# that NewsMap and other apps use is left alone. OMNIROUTE_NODE overrides the node.exe that is used.
# Its own settings (loopback only, API key required, secrets) live in %USERPROFILE%\.omniroute\.env.
$ErrorActionPreference = 'Stop'
# Get-NetTCPConnection would load the NetTCPIP CIM module, which keeps about 50 MB in this long-running process.
function Test-NewsListening([int]$Port) { @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq $Port }).Count -gt 0 }
$port = 20128
if (!$Stop -and (Test-NewsListening $port)) { Write-Host "OmniRoute already listening on $port"; exit 0 }
if ($Stop -and !(Test-NewsListening $port)) { Write-Host "OmniRoute is not running"; exit 0 }

$node = $env:OMNIROUTE_NODE
if (!$node) {
  $node = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'omniroute-node') -Filter node.exe -Recurse -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (!$node) { throw "No portable Node for OmniRoute in $env:LOCALAPPDATA\omniroute-node (set OMNIROUTE_NODE)." }
$cli = Join-Path $env:APPDATA 'npm\node_modules\omniroute\bin\omniroute.mjs'
if (!(Test-Path -LiteralPath $cli)) { throw "OmniRoute is not installed ($cli). Run: npm install -g omniroute" }

if ($Stop) {
  # `omniroute stop` lets the server finish its own shutdown (database checkpoint) before it would force it.
  $home_ = Join-Path $env:USERPROFILE '.omniroute'
  Push-Location -LiteralPath $home_
  $ErrorActionPreference = 'Continue'
  try { & $node $cli stop --port $port 2>&1 | Out-Null } finally { Pop-Location; $ErrorActionPreference = 'Stop' }
  for ($i = 0; $i -lt 15; $i++) {
    if (!(Test-NewsListening $port)) { Write-Host "OmniRoute stopped"; exit 0 }
    Start-Sleep -Seconds 1
  }
  throw "OmniRoute still listens on $port after stop."
}

# OmniRoute sizes its V8 heap from total RAM (4096 MB on this PC) and lets garbage pile up to that. It is only the
# fallback behind Claude now, so cap it; OMNIROUTE_MEMORY_MB set outside this script still wins.
if (!$env:OMNIROUTE_MEMORY_MB) { $env:OMNIROUTE_MEMORY_MB = '512' }
# Run from its data folder, not from NewsMap, so it does not read NewsMap's .env.
$home_ = Join-Path $env:USERPROFILE '.omniroute'
New-Item -ItemType Directory -Force -Path $home_ | Out-Null
Push-Location -LiteralPath $home_
# It prints warnings on stderr, which Windows PowerShell would turn into a terminating error under 'Stop'.
$ErrorActionPreference = 'Continue'
try { & $node $cli serve --daemon --no-open --no-tray 2>&1 | Out-Null } finally { Pop-Location; $ErrorActionPreference = 'Stop' }

for ($i = 0; $i -lt 60; $i++) {
  if (Test-NewsListening $port) { Write-Host "OmniRoute started on 127.0.0.1:$port"; exit 0 }
  Start-Sleep -Seconds 1
}
throw "OmniRoute did not start listening on $port within 60 s."
