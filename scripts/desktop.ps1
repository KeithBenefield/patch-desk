# Launch Patch Desk: agent (+ built UI) in a WebView2 window.
# Usage:
#   .\scripts\desktop.ps1              # production-style: build UI if needed, agent, WebView2
#   .\scripts\desktop.ps1 -Dev         # Vite :5175 + agent :8787, WebView2 -> Vite (proxy /api)
#   .\scripts\desktop.ps1 -SkipBuild   # assume ui/dist + desktop exe already built
#   .\scripts\desktop.ps1 -BuildOnly   # build UI + release shell exe, then exit (no launch)

param(
  [switch]$Dev,
  [switch]$SkipBuild,
  [switch]$BuildOnly
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root
. (Join-Path $Root 'scripts\ui-freshness.ps1')

function Wait-HttpOk {
  param(
    [string]$Url,
    [int]$TimeoutSec = 60
  )
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
      if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 500) {
        return $true
      }
    }
    catch {
      # still waiting
    }
    Start-Sleep -Milliseconds 300
  }
  return $false
}

function Ensure-CargoAudit {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $ver = & cargo audit --version 2>$null
  $ok = ($LASTEXITCODE -eq 0 -and $ver)
  $ErrorActionPreference = $prevEap
  if ($ok) {
    Write-Host "cargo-audit: $ver"
    return
  }
  Write-Host 'cargo-audit not found - installing (first time can take several minutes)...'
  cargo install cargo-audit --locked
  if ($LASTEXITCODE -ne 0) {
    Write-Warning 'cargo install cargo-audit failed. Scans will not work until it is on PATH.'
  }
}

# npm is a .cmd shim on Windows - invoke via cmd.exe
function Start-Npm {
  param([string[]]$NpmArgs)
  return Start-Process -FilePath 'cmd.exe' `
    -ArgumentList (@('/c', 'npm') + $NpmArgs) `
    -WorkingDirectory $Root `
    -PassThru `
    -WindowStyle Minimized
}

function Stop-DeskHelpers {
  param(
    $AgentJob,
    $UiJob
  )
  if ($null -ne $UiJob -and -not $UiJob.HasExited) {
    Stop-Process -Id $UiJob.Id -Force -ErrorAction SilentlyContinue
  }
  if ($null -ne $AgentJob -and -not $AgentJob.HasExited) {
    # /T so npm/tsx children die; do not call Get-CimInstance (hangs on this machine)
    cmd /c "taskkill /PID $($AgentJob.Id) /T /F" 2>$null | Out-Null
    Stop-Process -Id $AgentJob.Id -Force -ErrorAction SilentlyContinue
  }
}

$ShellExe = Join-Path $Root 'desktop\target\release\security-desk-desktop.exe'
$DistIndex = Join-Path $Root 'ui\dist\index.html'

function Build-DeskArtifacts {
  Write-Host 'Building UI...'
  npm run build -w ui
  if ($LASTEXITCODE -ne 0) {
    throw 'UI build failed'
  }
  Write-Host 'Building WebView2 shell (release)...'
  cargo build --release --manifest-path (Join-Path $Root 'desktop\Cargo.toml')
  if ($LASTEXITCODE -ne 0) {
    throw 'Desktop shell build failed'
  }
  if (-not (Test-Path $ShellExe)) {
    throw "Expected shell exe missing: $ShellExe"
  }
  Write-Host "Shell ready: $ShellExe"
}

if ($BuildOnly) {
  try {
    Ensure-CargoAudit
    Build-DeskArtifacts
    Write-Host ''
    Write-Host 'Build complete. Double-click "Patch Desk.vbs" or run: npm run desktop:launch'
    exit 0
  }
  catch {
    Write-Error $_
    exit 1
  }
}

Ensure-CargoAudit

$agentJob = $null
$uiJob = $null
$url = 'http://127.0.0.1:8787/'
$exitCode = 0

try {
  if (Test-TcpPortOpen -Port 8787) {
    Write-Host 'Port 8787 is already in use. Stop the other Patch Desk agent before starting this one.'
    exit 1
  }

  if ($Dev) {
    Write-Host 'Dev mode: agent :8787 + Vite :5175 + WebView2'
    $agentJob = Start-Npm -NpmArgs @('run', 'dev:agent')
    $uiJob = Start-Npm -NpmArgs @('run', 'dev:ui')
    $url = 'http://127.0.0.1:5175/'
    if (-not (Wait-HttpOk -Url 'http://127.0.0.1:8787/api/health' -TimeoutSec 90)) {
      throw 'Agent did not become ready on :8787'
    }
    if (-not (Wait-HttpOk -Url 'http://127.0.0.1:5175/' -TimeoutSec 90)) {
      throw 'Vite UI did not become ready on :5175'
    }
  }
  else {
    if (-not $SkipBuild) {
      $needUi = -not (Test-Path $DistIndex)
      $needShell = -not (Test-Path $ShellExe)
      if ($needUi -or $needShell) {
        Build-DeskArtifacts
      }
      else {
        Write-Host 'Using existing ui/dist + release shell (pass without -SkipBuild rebuilds only when missing).'
        Write-Host 'Force rebuild: npm run desktop:build'
      }
    }
    else {
      if (-not (Test-Path $ShellExe)) {
        throw 'desktop shell missing - run: npm run desktop:build'
      }
      if (Test-UiSourceNewerThanDist -Root $Root) {
        Write-Host 'Building UI...'
        npm run build -w ui
        if ($LASTEXITCODE -ne 0) {
          throw 'UI build failed'
        }
        Write-Host 'UI was out of date; rebuilt'
      }
    }

    Write-Host 'Starting agent (serves UI + API on :8787)...'
    $agentJob = Start-Npm -NpmArgs @('run', 'start', '-w', 'agent')
    if (-not (Wait-HttpOk -Url 'http://127.0.0.1:8787/api/health' -TimeoutSec 90)) {
      throw 'Agent did not become ready on :8787'
    }
  }

  Write-Host "Opening WebView2 -> $url"
  $env:SECURITY_DESK_URL = $url

  if ((-not $Dev) -and (Test-Path $ShellExe)) {
    $shell = Start-Process -FilePath $ShellExe -WorkingDirectory (Join-Path $Root 'desktop') -PassThru
    Wait-Process -Id $shell.Id
    $exitCode = $shell.ExitCode
    if ($null -eq $exitCode) { $exitCode = 0 }
  }
  else {
    Push-Location (Join-Path $Root 'desktop')
    cargo run --release
    $exitCode = $LASTEXITCODE
    Pop-Location
  }
}
catch {
  Write-Error $_
  $exitCode = 1
  if ((Get-Location).Path -eq (Join-Path $Root 'desktop')) {
    Pop-Location -ErrorAction SilentlyContinue
  }
}
finally {
  Stop-DeskHelpers -AgentJob $agentJob -UiJob $uiJob
}

exit $exitCode
