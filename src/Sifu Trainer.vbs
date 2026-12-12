' Sifu Trainer launcher (portable) - runs .\runtime\sifu_lite.py with no console window.
Set sh = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
root = fs.GetParentFolderName(WScript.ScriptFullName)
rt = root & "\runtime"
If Not (fs.FileExists(rt & "\python.exe") And fs.FileExists(rt & "\sifu_lite.py")) Then
  MsgBox "Couldn't find python.exe and sifu_lite.py in:" & vbCrLf & rt & vbCrLf & vbCrLf & _
         "Keep the 'runtime' folder next to this launcher.", 16, "Sifu Trainer"
Else
  sh.CurrentDirectory = rt
  sh.Run """" & rt & "\python.exe"" """ & rt & "\sifu_lite.py""", 0, False
End If
