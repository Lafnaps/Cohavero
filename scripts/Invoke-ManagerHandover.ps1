#requires -Version 7
# Safe manager handover barrier:
# 1) Requests graceful /internal/shutdown of the running manager,
# 2) Waits for confirmed OS process exit of the old manager PID (and guardian if present)
#    AND confirmed release of the manager TCP port (default 47831),
# 3) Only then starts the new manager generation and verifies /api/health == 200.
[CmdletBinding()]
param(
  [string]$Config = $(if ($env:AW_CONFIG) { $env:AW_CONFIG } else { Join-Path (Join-Path $HOME '.cohavero') 'config.json' }),
  [string]$Generation,
  [ValidateRange(5, 300)][int]$StopTimeoutSeconds = 45,
  [ValidateRange(5, 300)][int]$StartTimeoutSeconds = 45,
  [switch]$SkipStart
)
$ErrorActionPreference = 'Stop'

$Config = (Resolve-Path -LiteralPath $Config).Path
. (Join-Path $PSScriptRoot 'Workspace.Files.ps1')
. (Join-Path $PSScriptRoot 'Workspace.Generations.ps1')

$cfg = [IO.File]::ReadAllText($Config, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
$runtime = [IO.Path]::GetFullPath([string]$cfg.runtime)
$managerPort = if ($cfg.managerPort) { [int]$cfg.managerPort } else { 47831 }

function Test-ProcessAlive {
  param([int]$ProcessId, [string]$ExpectedStartUtcTicks)
  if ($ProcessId -le 0) { return $false }
  $proc = $null
  try {
    $proc = [Diagnostics.Process]::GetProcessById($ProcessId)
    if ($proc.HasExited) { return $false }
    if ($ExpectedStartUtcTicks) {
      try {
        $actualTicks = $proc.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()
        if ($actualTicks -cne $ExpectedStartUtcTicks) { return $false }
      } catch {
        # If StartTime cannot be read (race with exit), re-check HasExited below.
        if ($proc.HasExited) { return $false }
      }
    }
    return (-not $proc.HasExited)
  } catch [ArgumentException] {
    return $false
  } catch [InvalidOperationException] {
    return $false
  } finally {
    if ($proc) { $proc.Dispose() }
  }
}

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

$processMetaPath = Join-Path $runtime 'manager-process.json'
$metaPid = 0
$healthPid = 0
$oldPid = 0
$oldGuardianPid = 0
$oldGuardianCreated = $null

if (Test-Path -LiteralPath $processMetaPath) {
  try {
    $meta = [IO.File]::ReadAllText($processMetaPath, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
    if ($meta.pid -and [int]$meta.pid -gt 0) { $metaPid = [int]$meta.pid }
    if ($meta.guardianPid -and [int]$meta.guardianPid -gt 0) { $oldGuardianPid = [int]$meta.guardianPid }
    if ($meta.guardianCreated) { $oldGuardianCreated = [string]$meta.guardianCreated }
  } catch {}
}

$healthBefore = $null
try {
  $healthBefore = Invoke-RestMethod -Uri "http://127.0.0.1:$managerPort/api/health" -TimeoutSec 3 -NoProxy
  if ($healthBefore -and $healthBefore.pid -and [int]$healthBefore.pid -gt 0) {
    $healthPid = [int]$healthBefore.pid
  }
} catch {}

# S1S8-P1-09 / 102-P1-03: Always inspect actual OS TCP listener owner when port is busy,
# even if manager-process.json contains a stale/dead PID. Never treat a dead stale PID as proof
# that the active listener exited!
$portWasBusy = -not (Test-TcpPortFree -Port $managerPort)
$listenerPids = New-Object System.Collections.Generic.List[int]
if ($portWasBusy) {
  try {
    $conns = Get-NetTCPConnection -LocalPort $managerPort -State Listen -ErrorAction SilentlyContinue | Where-Object {
      $_.LocalAddress -in @('127.0.0.1', '::1', '0.0.0.0', '::')
    }
    foreach ($conn in $conns) {
      if ($conn.OwningProcess -and [int]$conn.OwningProcess -gt 0) {
        $lp = [int]$conn.OwningProcess
        if (-not $listenerPids.Contains($lp)) { [void]$listenerPids.Add($lp) }
      }
    }
  } catch {}
}

$trackedPids = New-Object System.Collections.Generic.List[int]
if ($listenerPids.Count -gt 0) {
  # R2-P1-04: When OS TCP table identifies the exact live port owner(s), track ONLY those authoritative
  # listener PID(s) so an unrelated live PID in stale manager-process.json cannot block handover after exit.
  foreach ($lp in $listenerPids) {
    if (-not $trackedPids.Contains($lp)) { [void]$trackedPids.Add($lp) }
  }
  $oldPid = $listenerPids[0]
  if ($metaPid -gt 0 -and (-not $listenerPids.Contains($metaPid))) {
    # Stale metadata belongs to a different/former process; do not wait on its unrelated guardian either.
    $oldGuardianPid = 0
    $oldGuardianCreated = $null
  }
} elseif ($healthPid -gt 0 -and (Test-ProcessAlive -ProcessId $healthPid)) {
  [void]$trackedPids.Add($healthPid)
  $oldPid = $healthPid
  if ($metaPid -gt 0 -and $metaPid -ne $healthPid) {
    $oldGuardianPid = 0
    $oldGuardianCreated = $null
  }
} elseif ($metaPid -gt 0 -and (Test-ProcessAlive -ProcessId $metaPid)) {
  [void]$trackedPids.Add($metaPid)
  $oldPid = $metaPid
} else {
  $oldPid = 0
}

$hadRunningManager = ($null -ne $healthBefore) -or $portWasBusy
if ($hadRunningManager -and $trackedPids.Count -eq 0) {
  throw "HANDOVER_OLD_PID_UNKNOWN: detected an active manager listener on port ${managerPort} (health=$($null -ne $healthBefore), portBusy=$portWasBusy, staleMetaPid=$metaPid), but could not resolve live listener PID; refusing unsafe handover."
}

$shutdownRequested = $false
if ($healthBefore -or $portWasBusy) {
  try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$managerPort/internal/shutdown" -Method POST -ContentType 'application/json' -Body '{}' -UseBasicParsing -TimeoutSec 10 -NoProxy
    if ($resp.StatusCode -ne 200) {
      throw "HANDOVER_SHUTDOWN_REFUSED: /internal/shutdown returned HTTP $($resp.StatusCode)"
    }
    $shutdownRequested = $true
  } catch {
    $msg = $_.Exception.Message
    if (-not (Test-TcpPortFree -Port $managerPort)) {
      throw "HANDOVER_SHUTDOWN_FAILED: could not cleanly request manager shutdown on port ${managerPort}: $msg"
    }
  }
}

$stopDeadline = (Get-Date).AddSeconds($StopTimeoutSeconds)
$confirmedStopped = $false
while ((Get-Date) -lt $stopDeadline) {
  $anyTrackedAlive = $false
  foreach ($tp in $trackedPids) {
    if (Test-ProcessAlive -ProcessId $tp) {
      $anyTrackedAlive = $true
      break
    }
  }
  $guardianAlive = Test-ProcessAlive -ProcessId $oldGuardianPid -ExpectedStartUtcTicks $oldGuardianCreated
  $portFree = Test-TcpPortFree -Port $managerPort
  if ((-not $anyTrackedAlive) -and (-not $guardianAlive) -and $portFree) {
    $confirmedStopped = $true
    break
  }
  Start-Sleep -Milliseconds 150
}

if (-not $confirmedStopped) {
  $aliveTracked = @($trackedPids | Where-Object { Test-ProcessAlive -ProcessId $_ })
  $stillGuardian = Test-ProcessAlive -ProcessId $oldGuardianPid -ExpectedStartUtcTicks $oldGuardianCreated
  $stillPortBusy = -not (Test-TcpPortFree -Port $managerPort)
  throw "HANDOVER_STOP_TIMEOUT: old manager not confirmed gone within ${StopTimeoutSeconds}s (oldPid=$oldPid, alivePids=[$($aliveTracked -join ',')], guardianPid=$oldGuardianPid alive=$stillGuardian, port=$managerPort busy=$stillPortBusy). New manager was NOT started."
}

if ($SkipStart) {
  [ordered]@{
    HandedOver = $false
    StoppedConfirmed = $true
    OldPid = $oldPid
    OldGuardianPid = $oldGuardianPid
    Port = $managerPort
    PortFree = $true
    ShutdownRequested = $shutdownRequested
  } | ConvertTo-Json -Compress
  return
}

$selection = Get-WorkspaceGeneration $runtime
if (-not $selection) {
  throw "HANDOVER_NO_GENERATION: no active Workspace generation found in $runtime"
}
if ($Generation -and ($selection.Record.Generation -cne $Generation)) {
  throw "HANDOVER_GENERATION_MISMATCH: expected generation '$Generation' but active generation is '$($selection.Record.Generation)'"
}
$managerTaskName = [string]$selection.Record.Tasks.manager.Name
if (-not $managerTaskName) {
  throw "HANDOVER_TASK_MISSING: manager scheduled task name missing in active generation manifest"
}

(Get-WorkspaceScheduleFolder).GetTask("\$managerTaskName").Run($null) | Out-Null

$startDeadline = (Get-Date).AddSeconds($StartTimeoutSeconds)
$newHealth = $null
while ((Get-Date) -lt $startDeadline) {
  try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$managerPort/api/health" -TimeoutSec 2 -NoProxy
    if ($h -and $h.ok -eq $true -and $h.pid -and ([int]$h.pid -ne $oldPid -or $oldPid -eq 0)) {
      $newHealth = $h
      break
    }
  } catch {}
  Start-Sleep -Milliseconds 150
}

if (-not $newHealth) {
  throw "HANDOVER_START_TIMEOUT: new manager ($managerTaskName) did not report healthy on port $managerPort within ${StartTimeoutSeconds}s"
}

[ordered]@{
  HandedOver = $true
  StoppedConfirmed = $true
  OldPid = $oldPid
  NewPid = [int]$newHealth.pid
  Port = $managerPort
  Generation = [string]$selection.Record.Generation
  TaskName = $managerTaskName
  ManagerEpoch = if ($newHealth.managerEpoch) { [string]$newHealth.managerEpoch } else { $null }
} | ConvertTo-Json -Compress
