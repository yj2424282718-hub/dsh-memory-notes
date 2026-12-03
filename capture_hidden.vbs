' Run capture.cmd with no visible console window.
' Register it with Task Scheduler like this:
'   schtasks /Create /TN "DSH-Memory-Capture" /SC MINUTE /MO 30 ^
'     /TR "wscript.exe //nologo \"C:\path\to\capture_hidden.vbs\"" /F
' The .vbs and capture.cmd should live in the same folder.
Dim fso, here, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "cmd.exe /c """ & here & "\capture.cmd"""
CreateObject("WScript.Shell").Run cmd, 0, False
