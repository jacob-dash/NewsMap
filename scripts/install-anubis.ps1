$ErrorActionPreference = 'Stop'
$newsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$newsVersion = '1.28.2'
$newsDigest = '21f03c35b376efdb6e5b36274340e644464d0622201d59a73b34d8e135f4498f'
$newsDir = Join-Path $newsRoot 'data\tools\anubis'
New-Item -ItemType Directory -Force -Path $newsDir | Out-Null
$newsZip = Join-Path $newsDir "anubis-$newsVersion.zip"
Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/TecharoHQ/anubis/releases/download/v$newsVersion/anubis-$newsVersion-windows-amd64.zip" -OutFile $newsZip
if ((Get-FileHash -LiteralPath $newsZip -Algorithm SHA256).Hash.ToLowerInvariant() -ne $newsDigest) { throw 'Anubis archive checksum mismatch; refusing to install.' }
Expand-Archive -LiteralPath $newsZip -DestinationPath (Join-Path $newsDir "v$newsVersion") -Force
Write-Output "Anubis $newsVersion installed and SHA-256 verified."
