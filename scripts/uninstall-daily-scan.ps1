# Remove only the task named "Patch Desk Daily Scan".
# Refuses to delete any other task.

$ErrorActionPreference = 'Stop'

$TaskName = 'Patch Desk Daily Scan'

foreach ($arg in $args) {
  if ($arg -and $arg -ne $TaskName) {
    throw "Refusing to delete '$arg'. This script only removes '$TaskName'."
  }
}

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $existing) {
  Write-Output "'$TaskName' is not installed."
  exit 0
}
if ($existing.TaskName -ne $TaskName) {
  throw "Refusing to delete '$($existing.TaskName)'."
}

Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Output "Removed '$TaskName'."
