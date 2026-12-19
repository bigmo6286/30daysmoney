' Runs paper-task.cmd with no window, so the hourly check never flashes on screen.
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
CreateObject("WScript.Shell").Run """" & dir & "\paper-task.cmd""", 0, True
