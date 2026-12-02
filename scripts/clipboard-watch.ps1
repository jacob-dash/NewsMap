param([int]$ParentPid)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
# Password managers and other apps mark secrets they copy so that clipboard history tools leave them alone. Windows'
# own clipboard history honours these markers and so does this watcher: such a copy is never read or reported.
#   ExcludeClipboardContentFromMonitorProcessing, Clipboard Viewer Ignore   present = keep out
#   CanIncludeInClipboardHistory, CanUploadToCloudClipboard                 a DWORD 0 = keep out
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NewsMapClipboard {
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
    [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
    [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll")] static extern bool CloseClipboard();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr handle);
    [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr handle);
    static readonly uint Exclude = RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");
    static readonly uint ViewerIgnore = RegisterClipboardFormat("Clipboard Viewer Ignore");
    static readonly uint History = RegisterClipboardFormat("CanIncludeInClipboardHistory");
    static readonly uint Cloud = RegisterClipboardFormat("CanUploadToCloudClipboard");

    // 0: may be kept. 1: marked private, skip it. 2: could not be checked now (clipboard busy), try again.
    public static int Privacy() {
        if (IsClipboardFormatAvailable(Exclude) || IsClipboardFormatAvailable(ViewerIgnore)) return 1;
        bool history = IsClipboardFormatAvailable(History), cloud = IsClipboardFormatAvailable(Cloud);
        if (!history && !cloud) return 0;
        if (!OpenClipboard(IntPtr.Zero)) return 2;
        try {
            if (history && DwordIsZero(History)) return 1;
            if (cloud && DwordIsZero(Cloud)) return 1;
            return 0;
        } finally { CloseClipboard(); }
    }
    static bool DwordIsZero(uint format) {
        IntPtr handle = GetClipboardData(format);
        if (handle == IntPtr.Zero) return true; // marked but unreadable: treat as private
        IntPtr data = GlobalLock(handle);
        if (data == IntPtr.Zero) return true;
        try { return (ulong)GlobalSize(handle) < 4 || Marshal.ReadInt32(data) == 0; } finally { GlobalUnlock(handle); }
    }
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
        $privacy = [NewsMapClipboard]::Privacy()
        if ($privacy -eq 2) { continue } # busy: look again on the next turn
        if ($privacy -eq 1) { $lastSequence = $sequence; continue } # marked private: never read
        $text = Get-Clipboard -Raw -Format Text
        # The clipboard may have changed while it was read; the new content gets its own check on the next turn.
        if ($sequence -ne [NewsMapClipboard]::GetClipboardSequenceNumber()) { continue }
        $lastSequence = $sequence
        if ($null -ne $text -and $text.Length -le 64000 -and $text.Trim().Length -gt 0) {
            [Console]::WriteLine((ConvertTo-Json -InputObject ([string]$text) -Compress))
        }
    } catch { } # A locked clipboard is retried; never print clipboard contents or errors.
}
