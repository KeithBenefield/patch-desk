# Decision only: does ui/src or ui/index.html need a rebuild of ui/dist?
# Dot-source this file. It does not run a build.

function Test-UiSourceNewerThanDist {
  param([string]$Root)

  $dist = Join-Path $Root 'ui\dist\index.html'
  if (-not (Test-Path -LiteralPath $dist)) {
    return $true
  }
  $distTime = (Get-Item -LiteralPath $dist).LastWriteTimeUtc

  $index = Join-Path $Root 'ui\index.html'
  if ((Test-Path -LiteralPath $index) -and (Get-Item -LiteralPath $index).LastWriteTimeUtc -gt $distTime) {
    return $true
  }

  $src = Join-Path $Root 'ui\src'
  if (-not (Test-Path -LiteralPath $src)) {
    return $false
  }
  $newer = Get-ChildItem -LiteralPath $src -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTimeUtc -gt $distTime } |
    Select-Object -First 1
  return $null -ne $newer
}

function Test-TcpPortOpen {
  param(
    [string]$HostName = '127.0.0.1',
    [int]$Port = 8787
  )
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $wait = $client.BeginConnect($HostName, $Port, $null, $null)
    $opened = $wait.AsyncWaitHandle.WaitOne(400, $false)
    if (-not $opened) {
      return $false
    }
    $client.EndConnect($wait)
    return $true
  }
  catch {
    return $false
  }
  finally {
    $client.Close()
  }
}
