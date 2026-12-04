# Register the Patch Desk daily scan as a Windows Scheduled Task.
# Run this yourself from your checkout. This script does not scan, patch, or release.
#
# Task name is exactly "Patch Desk Daily Scan". It refuses to create, change, or
# delete any other task.
#
# Logon type: S4U (Service-for-User). The task runs as the current user whether
# that user is logged on or the machine is locked, and Windows does not store a
# password. Results are written locally to data\ (gitignored); nothing is pushed.
# Re-run this installer after Node or npm moves, because the task stores the
# npm.cmd path from this session.

$ErrorActionPreference = 'Stop'

$TaskName = 'Patch Desk Daily Scan'
$WorkDir = Split-Path -Parent $PSScriptRoot

foreach ($arg in $args) {
  if ($arg -and $arg -ne $TaskName) {
    throw "Refusing to create or change task '$arg'. This installer only registers '$TaskName'."
  }
}

if (-not (Test-Path -LiteralPath (Join-Path $WorkDir 'package.json'))) {
  throw "Expected Patch Desk at $WorkDir."
}

$npm = Get-Command npm.cmd -ErrorAction Stop
$runner = Join-Path $WorkDir 'scripts\run-daily-scan.ps1'
if (-not (Test-Path -LiteralPath $runner)) {
  throw "Missing $runner"
}

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$runner`" -WorkDir `"$WorkDir`"" -WorkingDirectory $WorkDir
$trigger = New-ScheduledTaskTrigger -Daily -At 7:00am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
$settings.ExecutionTimeLimit = 'PT2H'
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

$created = Get-ScheduledTask -TaskName $TaskName
if ($created.TaskName -ne $TaskName) {
  throw "Registered task name was '$($created.TaskName)', expected '$TaskName'."
}

Write-Output "Registered '$TaskName' daily at 7:00 AM."
Write-Output "Logon type: S4U (no password stored). Runs whether you are logged on or the machine is locked."
Write-Output "Working directory: $WorkDir"
Write-Output "npm: $($npm.Source)"
Write-Output "Results and log: data\blocked-fixes.json and data\daily-scan.log (local only)."
