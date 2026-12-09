// Small Windows helper for the server, compiled on first use by server/helper.js with the C# compiler that ships with
// .NET Framework (no SDK needed). It replaces two long-running PowerShell processes (about 90 MB each) with one
// process of about 10 MB per job. C# 5 only: that is what the in-box compiler understands.
//
//   nm-helper clipboard <parentPid>                  print READY, then each new clipboard text as one JSON string line
//   nm-helper titles <parentPid> <seconds> <a,b,c>   every <seconds>: "<process>\t<window title>" lines, then "--"
//
// Both modes exit when the parent process exits or stops reading stdout.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class NmHelper {
    static StreamWriter output;

    static int Main(string[] args) {
        int parent;
        if (args.Length < 2 || !int.TryParse(args[1], out parent)) return 2;
        output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        output.AutoFlush = true;
        output.NewLine = "\n";
        ExitWithParent(parent);
        try {
            if (args[0] == "clipboard") { Clipboard(); return 0; }
            int seconds;
            if (args[0] == "titles" && args.Length >= 4 && int.TryParse(args[2], out seconds)) { Titles(Math.Max(1, seconds), args[3].Split(',')); return 0; }
        } catch (IOException) { return 0; } // the server closed the pipe
        return 2;
    }

    // A parent that is gone, or one this process may not wait on, ends the helper too: it must never outlive the server.
    static void ExitWithParent(int pid) {
        Process parent = null;
        try { if (pid > 0) parent = Process.GetProcessById(pid); } catch { }
        if (parent == null) Environment.Exit(0);
        Thread t = new Thread(delegate () {
            try { parent.WaitForExit(); } catch { }
            Environment.Exit(0);
        });
        t.IsBackground = true;
        t.Start();
    }

    // ---- window titles ----
    // One pass over the top-level windows per check. Process.GetProcessesByName read the whole process list (about 600
    // here) once per app name, 15 lists every 5 s: about 3% of a core for this one loop. The output is the same as
    // Process.MainWindowTitle gave: per process, the first visible window without an owner (in z-order) that has a title.
    delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);
    const uint GW_OWNER = 4, PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

    // The process's exe name without ".exe" (what Process.ProcessName gives), or null when it cannot be read.
    static string ProcessNameOf(uint pid) {
        IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) return null;
        try {
            StringBuilder path = new StringBuilder(1024);
            uint size = (uint)path.Capacity;
            if (!QueryFullProcessImageName(h, 0, path, ref size)) return null;
            return Path.GetFileNameWithoutExtension(path.ToString(0, (int)size));
        } catch { return null; } finally { CloseHandle(h); }
    }

    static void Titles(int seconds, string[] apps) {
        System.Collections.Generic.HashSet<string> wanted = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (string app in apps) { string name = app.Trim(); if (name.Length > 0) wanted.Add(name); }
        System.Collections.Generic.Dictionary<uint, string> names = new System.Collections.Generic.Dictionary<uint, string>();
        System.Collections.Generic.HashSet<uint> done = new System.Collections.Generic.HashSet<uint>();
        StringBuilder sb = new StringBuilder(), text = new StringBuilder(512);
        EnumWindowsProc visit = delegate (IntPtr hwnd, IntPtr lParam) {
            if (!IsWindowVisible(hwnd) || GetWindow(hwnd, GW_OWNER) != IntPtr.Zero) return true;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid == 0 || done.Contains(pid)) return true;
            done.Add(pid); // this is the process's main window, titled or not (as MainWindowTitle had it)
            string name;
            if (!names.TryGetValue(pid, out name)) { name = ProcessNameOf(pid); names[pid] = name; }
            if (name == null || !wanted.Contains(name)) return true;
            int len = GetWindowTextLength(hwnd);
            if (len <= 0) return true;
            text.Length = 0; text.EnsureCapacity(len + 1);
            if (GetWindowText(hwnd, text, len + 1) <= 0) return true;
            sb.Append(name).Append('\t').Append(text.ToString().Replace('\r', ' ').Replace('\n', ' ')).Append('\n');
            return true;
        };
        while (true) {
            sb.Length = 0;
            done.Clear();
            try { EnumWindows(visit, IntPtr.Zero); } catch { }
            // Names are kept only for processes that still have a main window, so a reused process id is read again.
            System.Collections.Generic.List<uint> gone = new System.Collections.Generic.List<uint>();
            foreach (uint pid in names.Keys) if (!done.Contains(pid)) gone.Add(pid);
            foreach (uint pid in gone) names.Remove(pid);
            sb.Append("--\n");
            output.Write(sb.ToString());
            Thread.Sleep(seconds * 1000);
        }
    }

    // ---- clipboard ----
    // Password managers and other apps mark secrets they copy so that clipboard history tools leave them alone.
    // Windows' own clipboard history honours these markers and so does this watcher: such a copy is never read.
    //   ExcludeClipboardContentFromMonitorProcessing, Clipboard Viewer Ignore   present = keep out
    //   CanIncludeInClipboardHistory, CanUploadToCloudClipboard                 a DWORD 0 = keep out
    [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
    [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
    [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll")] static extern bool CloseClipboard();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr handle);
    [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr handle);
    const uint CF_UNICODETEXT = 13;
    const int TEXT_LIMIT = 64000;

    static void Clipboard() {
        uint exclude = RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");
        uint viewerIgnore = RegisterClipboardFormat("Clipboard Viewer Ignore");
        uint history = RegisterClipboardFormat("CanIncludeInClipboardHistory");
        uint cloud = RegisterClipboardFormat("CanUploadToCloudClipboard");
        // Start with the next clipboard change, rather than collecting old clipboard contents.
        uint last = GetClipboardSequenceNumber();
        output.WriteLine("READY");
        while (true) {
            Thread.Sleep(350);
            uint seq = GetClipboardSequenceNumber();
            if (seq == last) continue;
            if (IsClipboardFormatAvailable(exclude) || IsClipboardFormatAvailable(viewerIgnore)) { last = seq; continue; }
            if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) { last = seq; continue; }
            if (!OpenClipboard(IntPtr.Zero)) continue; // busy: look again on the next turn
            string text = null;
            bool secret;
            try {
                secret = DwordIsZero(history) || DwordIsZero(cloud);
                if (!secret) text = ReadText();
            } catch { continue; } finally { CloseClipboard(); }
            // The clipboard may have changed while it was read; the new content gets its own check on the next turn.
            if (seq != GetClipboardSequenceNumber()) continue;
            last = seq;
            if (!secret && text != null && text.Trim().Length > 0) output.WriteLine(Json(text));
        }
    }

    // Only called with the clipboard open. A format that is absent is not a "keep out"; one that is marked but
    // unreadable is treated as private.
    static bool DwordIsZero(uint format) {
        if (!IsClipboardFormatAvailable(format)) return false;
        IntPtr handle = GetClipboardData(format);
        if (handle == IntPtr.Zero) return true;
        IntPtr data = GlobalLock(handle);
        if (data == IntPtr.Zero) return true;
        try { return (ulong)GlobalSize(handle) < 4 || Marshal.ReadInt32(data) == 0; } finally { GlobalUnlock(handle); }
    }

    static string ReadText() {
        IntPtr handle = GetClipboardData(CF_UNICODETEXT);
        if (handle == IntPtr.Zero) return null;
        ulong bytes = (ulong)GlobalSize(handle);
        if (bytes > (ulong)(TEXT_LIMIT + 1) * 2) return null; // too long to keep: never read it
        IntPtr data = GlobalLock(handle);
        if (data == IntPtr.Zero) return null;
        try {
            string s = Marshal.PtrToStringUni(data, (int)(bytes / 2));
            int nul = s.IndexOf('\0');
            if (nul >= 0) s = s.Substring(0, nul);
            return s.Length <= TEXT_LIMIT ? s : null;
        } finally { GlobalUnlock(handle); }
    }

    static string Json(string s) {
        StringBuilder sb = new StringBuilder(s.Length + 16);
        sb.Append('"');
        foreach (char c in s) {
            switch (c) {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20 || c == (char)0x2028 || c == (char)0x2029 || char.IsSurrogate(c)) sb.Append("\\u").Append(((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        return sb.Append('"').ToString();
    }
}
