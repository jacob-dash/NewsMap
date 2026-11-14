' Runs netguard with no console window. Used by the "NewsMap NetGuard" scheduled task, which runs elevated so the
' firewall can see every program and enforce blocks. Argument: the netguard folder (the one holding netguard.toml).
' netguard reads its settings and keeps its database in the current directory, so that is set first.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
If WScript.Arguments.Count < 1 Then WScript.Quit 2
dir = WScript.Arguments(0)
exe = fso.BuildPath(dir, "target\release\netguard.exe")
If Not fso.FileExists(exe) Then WScript.Quit 3
sh.CurrentDirectory = dir
WScript.Quit sh.Run("""" & exe & """ run", 0, True)
