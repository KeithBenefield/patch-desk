# Create a Desktop launcher for Patch Desk (no CLI).
# Usage: powershell -File scripts/install-shortcut.ps1
#
# Writes:
#   Desktop\security-desk-desktop.exe  (copy of the built shell — this is what you double-click)
#   Desktop\Patch Desk.lnk          (same target, with the app icon)
#   %LOCALAPPDATA%\SecurityDesk\repo-root.txt  so a Desktop copy can find the repo

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$Desktop = [Environment]::GetFolderPath('Desktop')
$ExeSrc = Join-Path $Root 'desktop\target\release\security-desk-desktop.exe'
$ExeDst = Join-Path $Desktop 'security-desk-desktop.exe'
$LnkPath = Join-Path $Desktop 'Patch Desk.lnk'
$Vbs = Join-Path $Root 'Patch Desk.vbs'

if (-not (Test-Path $ExeSrc)) {
  throw "Missing shell exe: $ExeSrc`nRun: npm run desktop:build"
}

Copy-Item -LiteralPath $ExeSrc -Destination $ExeDst -Force

$persistDir = Join-Path $env:LOCALAPPDATA 'SecurityDesk'
New-Item -ItemType Directory -Force -Path $persistDir | Out-Null
Set-Content -LiteralPath (Join-Path $persistDir 'repo-root.txt') -Value $Root -NoNewline -Encoding utf8

$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($LnkPath)
$lnk.TargetPath = $ExeDst
$lnk.WorkingDirectory = $Root
$lnk.WindowStyle = 1
$lnk.Description = 'Patch Desk — fleet Cargo advisory dashboard'
$lnk.IconLocation = "$ExeDst,0"
$lnk.Save()

Write-Host "Desktop launcher updated:"
Write-Host "  $ExeDst"
Write-Host "  $LnkPath"
if (Test-Path $Vbs) {
  Write-Host "Also double-clickable from repo:"
  Write-Host "  $Vbs"
}
