#requires -Version 7.0
<#
.SYNOPSIS
  Emergency-only terminal launcher for Cohavero sessions when the web UI is completely unresponsive.
  Refuses to start while Cohavero web manager is still running (parallel RUN + web is forbidden).
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('codex', 'claude', 'gemini')]
  [string]$Engine,

  [Parameter(Mandatory = $true)]
  [string]$Profile,

  [Parameter(Mandatory = $true)]
  [string]$Workdir,

  [string]$SessionId = '',
  [string]$UserRoot = '',
  [string]$ConfigPath = '',
  [int]$ManagerPort = 47831,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

# 1. Safety guard: refuse to launch while Cohavero web manager is alive or port is occupied!
function Test-TcpPortFree {
  param([int]$Port)
  $listener = $null
  try {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $Port)
    $listener.ExclusiveAddressUse = $true
    $listener.Start()
    return $true
  } catch {
    return $false
  } finally {
    if ($listener) {
      try { $listener.Stop() } catch {}
    }
  }
}

if (-not $Force) {
  $managerAlive = $false
  $portBusy = -not (Test-TcpPortFree -Port $ManagerPort)
  if ($portBusy) {
    $managerAlive = $true
  }
  if (-not $managerAlive) {
    try {
      $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$ManagerPort/api/health" -TimeoutSec 2 -NoProxy -UseBasicParsing -ErrorAction Stop
      if ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 600) {
        $managerAlive = $true
      }
    } catch [System.Net.Http.HttpRequestException] {
      # HTTP error response (e.g. 503 during startup/shutdown) still means manager is running!
      if ($_.Exception.StatusCode) {
        $managerAlive = $true
      }
    } catch {
      # Connection refused or timeout with a free TCP port means manager is stopped.
    }
  }
  if ($managerAlive) {
    [Console]::Error.WriteLine("Cohavero web manager is currently running on port $ManagerPort. Emergency RUN cannot run in parallel with the web service. Stop the Cohavero web service first, then retry.")
    exit 2
  }
}

# 2. Load config.json if available to resolve UserRoot and engine binary paths.
$cfg = $null
if (-not $ConfigPath) {
  $candidates = @(
    $env:AW_CONFIG,
    (Join-Path (Join-Path $HOME '.cohavero') 'config.json')
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) }
  if ($candidates) { $ConfigPath = $candidates[0] }
}
if ($ConfigPath -and (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
  try { $cfg = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
}

if (-not $UserRoot) {
  if ($cfg -and $cfg.userRoot) { $UserRoot = [string]$cfg.userRoot }
  else { $UserRoot = $env:USERPROFILE }
}

if (-not (Test-Path -LiteralPath $Workdir -PathType Container)) {
  Write-Error "Working directory not found: $Workdir"
  exit 3
}

Set-Location -LiteralPath $Workdir
Write-Host "=== Cohavero Emergency RUN ===" -ForegroundColor Yellow
Write-Host "Engine:  $Engine"
Write-Host "Profile: $Profile"
Write-Host "Workdir: $Workdir"
if ($SessionId) { Write-Host "Session: $SessionId" }

switch ($Engine) {
  'codex' {
    $profileDir = Join-Path $UserRoot $Profile
    if (-not (Test-Path -LiteralPath $profileDir -PathType Container)) {
      Write-Error "Codex profile directory not found: $profileDir"
      exit 4
    }
    $env:CODEX_HOME = $profileDir
    $exe = if ($cfg -and $cfg.codex) { [string]$cfg.codex } else { 'codex' }
    if ($SessionId) { & $exe resume $SessionId } else { & $exe }
    exit $LASTEXITCODE
  }
  'claude' {
    $profileDir = Join-Path $UserRoot $Profile
    if (-not (Test-Path -LiteralPath $profileDir -PathType Container)) {
      Write-Error "Claude profile directory not found: $profileDir"
      exit 4
    }
    $env:CLAUDE_CONFIG_DIR = $profileDir
    $exe = if ($cfg -and $cfg.claude) { [string]$cfg.claude } else { 'claude' }
    if ($SessionId) { & $exe --resume $SessionId } else { & $exe }
    exit $LASTEXITCODE
  }
  'gemini' {
    $gp = $null
    if ($cfg -and $cfg.geminiProfiles) {
      $gp = $cfg.geminiProfiles | Where-Object { $_.id -eq $Profile } | Select-Object -First 1
    }
    if ($gp -and $gp.path) {
      $env:USERPROFILE = [string]$gp.path
      $env:HOME = [string]$gp.path
    }
    $exe = if ($cfg -and $cfg.gemini) { [string]$cfg.gemini } else { 'agy' }
    if ($SessionId) {
      Write-Host "Saved Gemini conversation ID: $SessionId" -ForegroundColor Cyan
    }
    & $exe
    exit $LASTEXITCODE
  }
}
