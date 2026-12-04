' Double-click launcher for Patch Desk (no console window).
' Starts the Node agent + WebView2 shell, then stops the agent when you close the window.
' First-time / after UI changes: run "npm run desktop:build" once from the repo.

Option Explicit
Dim fso, sh, root, ps1, cmd, rc
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = root & "\scripts\desktop.ps1"

If Not fso.FileExists(ps1) Then
  MsgBox "Missing scripts\desktop.ps1 under:" & vbCrLf & root, vbCritical, "Patch Desk"
  WScript.Quit 1
End If

' -SkipBuild: use existing ui/dist + release shell. Build once with desktop:build if missing.
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & ps1 & """ -SkipBuild"
rc = sh.Run(cmd, 0, True)

If rc <> 0 Then
  ' Visible retry so the user can see the error (e.g. missing build / node).
  cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & ps1 & """"
  rc = sh.Run(cmd, 1, True)
  If rc <> 0 Then
    MsgBox "Patch Desk exited with code " & rc & "." & vbCrLf & vbCrLf & _
      "Requirements: Node.js 20+, npm install in the repo, WebView2 runtime." & vbCrLf & _
      "If this is the first run: open a terminal in the repo and run:" & vbCrLf & _
      "  npm run desktop:build", vbExclamation, "Patch Desk"
  End If
End If

WScript.Quit rc
