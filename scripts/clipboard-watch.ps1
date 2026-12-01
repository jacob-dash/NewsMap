param([int]$ParentPid)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class NewsMapClipboard {
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
}
'@
# Start with the next clipboard change, rather than collecting old clipboard contents.
$lastSequence = [NewsMapClipboard]::GetClipboardSequenceNumber()
[Console]::WriteLine('READY')
while (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue) {
    Start-Sleep -Milliseconds 350
    $sequence = [NewsMapClipboard]::GetClipboardSequenceNumber()
    if ($sequence -eq $lastSequence) { continue }
    try {
        $text = Get-Clipboard -Raw -Format Text
        if ($sequence -ne [NewsMapClipboard]::GetClipboardSequenceNumber()) { continue }
        $lastSequence = $sequence
        if ($null -ne $text -and $text.Length -le 64000 -and $text.Trim().Length -gt 0) {
            [Console]::WriteLine((ConvertTo-Json -InputObject ([string]$text) -Compress))
        }
    } catch { } # A locked clipboard is retried; never print clipboard contents or errors.
}
