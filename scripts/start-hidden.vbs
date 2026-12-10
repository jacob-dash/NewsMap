' Runs the NewsMap server with no console window and relaunches it ten seconds after it exits for any reason, so the
' scheduled task that starts this at logon keeps the site up without relying on Task Scheduler's restart rules.
' Output goes to data\server.log (the previous run is kept as data\server.prev.log).
' Stopping the task (Stop-ScheduledTask NewsMap) ends this loop and the server with it.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.CurrentDirectory = root
' The server writes its own daily logs to data\logs (see server/log.js); NM_QUIET_STDOUT keeps server.log to startup errors.
cmd = "cmd.exe /c ""(if exist data\server.log move /y data\server.log data\server.prev.log >nul) & set NM_QUIET_STDOUT=1& node --experimental-sqlite --disable-warning=ExperimentalWarning server\index.js > data\server.log 2>&1"""
Do
  rc = sh.Run(cmd, 0, True)
  WScript.Sleep 10000
Loop
