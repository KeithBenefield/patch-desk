# One-shot runner for the scheduled task. Does not register or change any task.
# -WorkDir and -NpmExe are optional. With no arguments it scans the checkout this
# script lives in. Results stay local under data\ (gitignored); nothing is pushed.
param(
  [string]$WorkDir = '',
  [string]$NpmExe = ''
)

$ErrorActionPreference = 'Stop'

if (-not $WorkDir) {
  $WorkDir = Split-Path -Parent $PSScriptRoot
}

if (-not $NpmExe) {
  $NpmExe = (Get-Command npm.cmd -ErrorAction Stop).Source
}

Set-Location -LiteralPath $WorkDir
$logDir = Join-Path $WorkDir 'data'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 'daily-scan.log'
$start = (Get-Date).ToUniversalTime()

$npmArgs = 'run daily-scan'
# cmd.exe runs npm.cmd. Stdout and stderr stay on the process pipes, so a line
# on stderr cannot become a terminating NativeCommandError under
# $ErrorActionPreference = 'Stop' (that is what made the scheduled task report 1).
# Do not append "exit /b %ERRORLEVEL%": cmd expands %ERRORLEVEL% before npm runs.
$argLine = '/d /c "' + $NpmExe + '" ' + $npmArgs

$stdout = ''
$stderr = ''
$exitCode = 1
try {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $env:ComSpec
  $psi.Arguments = $argLine
  $psi.WorkingDirectory = $WorkDir
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()
  $outTask = $proc.StandardOutput.ReadToEndAsync()
  $errTask = $proc.StandardError.ReadToEndAsync()
  $proc.WaitForExit()
  $exitCode = $proc.ExitCode
  $stdout = $outTask.Result
  $stderr = $errTask.Result
} catch {
  $stderr = $_.Exception.Message
  $exitCode = 1
}

$reason = $null
$found = [regex]::Matches([string]$stdout, 'exit-reason:\s*(ok|scan failed|push failed|nothing to push)')
if ($found.Count -gt 0) {
  $reason = $found[$found.Count - 1].Groups[1].Value
} elseif ($exitCode -eq 0) {
  $reason = 'ok'
} else {
  $reason = 'scan failed'
}

$finish = (Get-Date).ToUniversalTime()
$stderrText = if ([string]::IsNullOrWhiteSpace($stderr)) { '(none)' } else { $stderr.TrimEnd() }
$stdoutText = if ([string]::IsNullOrWhiteSpace($stdout)) { '(none)' } else { $stdout.TrimEnd() }
$block = @"
----
start: $($start.ToString('u'))
finish: $($finish.ToString('u'))
exit_code: $exitCode
exit_reason: $reason
stderr:
$stderrText
stdout:
$stdoutText
----
"@

$utf8 = New-Object System.Text.UTF8Encoding $false
[System.IO.File]::AppendAllText($log, ($block + [Environment]::NewLine), $utf8)
exit $exitCode
