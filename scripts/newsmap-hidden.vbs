' Starts the NewsMap supervisor (run-server.ps1) with no window at all. The scheduled task used to start PowerShell
' directly with -WindowStyle Hidden, but where Windows Terminal is the default terminal that still opens a terminal
' window and leaves it there. A process started hidden from here never gets a terminal.
' Arguments: the path of run-server.ps1, then the path of node.exe. Waits, so stopping the task stops the supervisor.
Set sh = CreateObject("WScript.Shell")
If WScript.Arguments.Count < 2 Then WScript.Quit 2
cmd = "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & WScript.Arguments(0) & """ -NodePath """ & WScript.Arguments(1) & """"
WScript.Quit sh.Run(cmd, 0, True)
