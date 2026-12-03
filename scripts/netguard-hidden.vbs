' Runs netguard with no console window. Used by the "NewsMap NetGuard" scheduled task, which runs elevated so the
' firewall can see every program and enforce blocks. Arguments: the netguard data folder (the one holding
' netguard.toml; netguard reads its settings and keeps its database in the current directory, so that is set first),
' and optionally the netguard.exe to run. Without the second argument it is looked for in the data folder, then in
' its target\release build folder. The installer passes copies in admin-only folders, so the elevated task never
' runs a file a normal account can replace.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
If WScript.Arguments.Count < 1 Then WScript.Quit 2
dir = WScript.Arguments(0)
If WScript.Arguments.Count >= 2 Then
  exe = WScript.Arguments(1)
ElseIf fso.FileExists(fso.BuildPath(dir, "netguard.exe")) Then
  exe = fso.BuildPath(dir, "netguard.exe")
Else
  exe = fso.BuildPath(dir, "target\release\netguard.exe")
End If
If Not fso.FileExists(exe) Then WScript.Quit 3
sh.CurrentDirectory = dir
WScript.Quit sh.Run("""" & exe & """ run", 0, True)
