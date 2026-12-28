' Launcher: starts the local server (hidden) if needed, then opens http://127.0.0.1:8899/
Option Explicit
Dim fso, sh, root, serverJs, nodeExe, c, http, already, base, fld, dirs, d, pi, pii

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

root = fso.GetParentFolderName(WScript.ScriptFullName)
serverJs = root & "\ui\server.js"
If Not fso.FileExists(serverJs) Then
  MsgBox "ui\server.js not found: " & serverJs, 16, "PoolGuan Assistant"
  WScript.Quit
End If

' Already running?
already = False
On Error Resume Next
Set http = CreateObject("MSXML2.XMLHTTP")
http.Open "GET", "http://127.0.0.1:8899/api/status", False
http.Send
If Err.Number = 0 Then
  If http.Status = 200 Then already = True
End If
Err.Clear
On Error GoTo 0

If Not already Then
  nodeExe = ""

  ' 1) common Node.js install locations (Windows installer / winget / nvm)
  dirs = Array( _
    sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe", _
    sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\nodejs\node.exe", _
    sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Programs\nodejs\node.exe", _
    "C:\Program Files\nodejs\node.exe")
  For Each c In dirs
    If nodeExe = "" Then
      If fso.FileExists(c) Then nodeExe = c
    End If
  Next

  ' 2) any node.exe on PATH
  If nodeExe = "" Then
    For Each d In Split(sh.ExpandEnvironmentStrings("%PATH%"), ";")
      If nodeExe = "" Then
        If d <> "" Then
          If fso.FileExists(d & "\node.exe") Then nodeExe = d & "\node.exe"
        End If
      End If
    Next
  End If

  ' 3) last resort: scan runtime folders shipped with the original environment
  If nodeExe = "" Then
    base = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Doubao\User Data\sandbox_runtime\bases"
    If fso.FolderExists(base) Then
      On Error Resume Next
      For Each fld In fso.GetFolder(base).SubFolders
        If nodeExe = "" Then
          If fso.FileExists(fld.Path & "\node\node.exe") Then nodeExe = fld.Path & "\node\node.exe"
        End If
      Next
      Err.Clear
      On Error GoTo 0
    End If
  End If

  If nodeExe = "" Then
    MsgBox "node.exe not found." & vbCrLf & vbCrLf & "Please install Node.js 18+ (LTS) from https://nodejs.org/ , then run this launcher again.", 16, "PoolGuan Assistant"
    WScript.Quit
  End If
  sh.CurrentDirectory = root
  sh.Run """" & nodeExe & """ """ & serverJs & """", 0, False
  WScript.Sleep 1500
End If

sh.Run "http://127.0.0.1:8899/", 1, False