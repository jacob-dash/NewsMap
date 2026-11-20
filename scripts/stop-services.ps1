# Stop only the expected NewsMap processes listening on its documented local ports.
# The copy of Nova that NewsMap started (data\nova.pid) stops with it.
$newsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$newsAnubisRoot = Join-Path $newsRoot 'data\tools\anubis\'
$newsPids = @(Get-NetTCPConnection -LocalPort 3000,3001 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
foreach ($newsId in $newsPids) {
  $newsProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$newsId" -ErrorAction SilentlyContinue
  if (!$newsProcess) { continue }
  $newsIsNode = $newsProcess.Name -eq 'node.exe' -and $newsProcess.CommandLine -match 'server[\\/]index\.js(?:\s|$)'
  $newsIsGateway = $newsProcess.Name -eq 'anubis.exe' -and $newsProcess.ExecutablePath -and $newsProcess.ExecutablePath.StartsWith($newsAnubisRoot, [StringComparison]::OrdinalIgnoreCase)
  if ($newsIsNode -or $newsIsGateway) { Stop-Process -Id $newsId -Force -ErrorAction SilentlyContinue }
}
if ((Test-Path -LiteralPath (Join-Path $newsRoot 'data\nova.pid'))) { & (Join-Path $PSScriptRoot 'stop-nova.ps1') }
