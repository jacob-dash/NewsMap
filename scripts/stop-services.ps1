# Stop only the expected NewsMap processes listening on its documented local ports.
# The copy of her Discord bridge that NewsMap started (data\discord.pid) stops with it. Nova does not: she keeps
# running through a NewsMap restart and the new NewsMap adopts her (server/nova.js). -WithNova stops her too.
param([switch]$WithNova)
$newsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$newsAnubisRoot = Join-Path $newsRoot 'data\tools\anubis\'
$newsPids = @(Get-NetTCPConnection -LocalPort 3000,3001,3002 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
foreach ($newsId in $newsPids) {
  $newsProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$newsId" -ErrorAction SilentlyContinue
  if (!$newsProcess) { continue }
  $newsIsNode = $newsProcess.Name -eq 'node.exe' -and $newsProcess.CommandLine -match 'server[\\/](?:index|edge)\.js(?:\s|$)'
  # The same folder can be reached by more than one path (for example through a directory junction), so the
  # gateway counts when the part of its path from data\tools\anubis\ on names a file in this copy's anubis folder.
  $newsExe = "$($newsProcess.ExecutablePath)"
  $newsAt = $newsExe.IndexOf('\data\tools\anubis\', [StringComparison]::OrdinalIgnoreCase)
  $newsIsGateway = $newsProcess.Name -eq 'anubis.exe' -and $newsAt -ge 0 -and (Test-Path -LiteralPath (Join-Path $newsAnubisRoot $newsExe.Substring($newsAt + '\data\tools\anubis\'.Length)))
  if ($newsIsNode -or $newsIsGateway) { Stop-Process -Id $newsId -Force -ErrorAction SilentlyContinue }
}
# With the keeper on (KEEPER_PORT in .env) the bridge is not NewsMap's and stays up.
$newsKeeper = @(Get-Content -LiteralPath (Join-Path $newsRoot '.env') -ErrorAction SilentlyContinue | Where-Object { $_ -match '^\s*KEEPER_PORT\s*=\s*[1-9]' }).Count -gt 0
if (!$newsKeeper -and (Test-Path -LiteralPath (Join-Path $newsRoot 'data\discord.pid'))) { & (Join-Path $PSScriptRoot 'stop-discord.ps1') }
if ($WithNova -and (Test-Path -LiteralPath (Join-Path $newsRoot 'data\nova.pid'))) { & (Join-Path $PSScriptRoot 'stop-nova.ps1') }
