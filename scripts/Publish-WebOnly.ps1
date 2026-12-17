# Fast, zero-manager-restart UI deployment. Builds Vite bundle, updates assets
# pointer in config.json, restarts ONLY the stateless web server, and verifies HTTP 200.
#requires -Version 7
param(
  [string]$Config = $(if ($env:AW_CONFIG) { $env:AW_CONFIG } else { Join-Path (Join-Path $HOME '.cohavero') 'config.json' }),
  [string]$Source = $(Split-Path $PSScriptRoot -Parent),
  [string]$Label = "ui"
)
$ErrorActionPreference = 'Stop'
$sw = [Diagnostics.Stopwatch]::StartNew()
$Config = (Resolve-Path -LiteralPath $Config).Path
$Source = (Resolve-Path -LiteralPath $Source).Path
. (Join-Path $PSScriptRoot 'Workspace.Files.ps1')
. (Join-Path $PSScriptRoot 'Workspace.Generations.ps1')

# Audit R10 P1-2: Capture exact config bytes, SHA-256, runtime/port/assetsRoot and active generation BEFORE Vite build
# so a concurrent generation or config change during build fails closed BEFORE writing config.json or restarting web!
$initialCfgBytes = [IO.File]::ReadAllBytes($Config)
$initialCfgSha = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($initialCfgBytes)).ToLowerInvariant()
$cfg = [Text.Encoding]::UTF8.GetString($initialCfgBytes) | ConvertFrom-Json
$initialRuntime = [IO.Path]::GetFullPath([string]$cfg.runtime)
$initialPort = [string]$cfg.port
$selection = Get-WorkspaceGeneration $initialRuntime
if (-not $selection) { throw "No active Workspace generation found in $initialRuntime" }
$initialGeneration = [string]$selection.Record.Generation
$initialSelectionSha = [string]$selection.Sha256
$webTaskName = [string]$selection.Record.Tasks.web.Name

$sha12 = (& git -C $Source rev-parse --short=12 HEAD).Trim()
$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss-fff')
$randHex = ([guid]::NewGuid().ToString('N')).Substring(0, 8)
$safeLabel = ($Label -replace '[^a-zA-Z0-9_-]', '-').Trim('-')
$releasesRoot = Split-Path (Split-Path $cfg.assets -Parent) -Parent
$initialReleasesRoot = [IO.Path]::GetFullPath($releasesRoot)
$buildId = "web-only-$stamp-$randHex-$sha12-$safeLabel"
$destRelease = Join-Path $releasesRoot $buildId
$destWeb = Join-Path $destRelease "web"
if ([IO.Directory]::Exists($destRelease)) {
  throw "PUBLISH_DIR_COLLISION: release directory already exists: $destRelease"
}
[void][IO.Directory]::CreateDirectory($destRelease)
[void][IO.Directory]::CreateDirectory($destWeb)
$buildingMarker = Join-Path $destRelease '.building'
$webOnlyMetaPath = Join-Path $destRelease '.cohavero-web-only.json'
$markerBytes = [Text.Encoding]::UTF8.GetBytes(([ordered]@{
  version = 1
  buildId = $buildId
  pid = $PID
  generation = $initialGeneration
  configSha = $initialCfgSha
  startedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
} | ConvertTo-Json -Compress))
$markerFs = [IO.File]::Open($buildingMarker, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
try { $markerFs.Write($markerBytes, 0, $markerBytes.Length) } finally { $markerFs.Dispose() }
Set-Content -LiteralPath $webOnlyMetaPath -Value ([ordered]@{
  version = 1
  kind = 'web-only'
  buildId = $buildId
  generation = $initialGeneration
  commit = $sha12
  status = 'building'
  startedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
} | ConvertTo-Json -Depth 3) -Encoding utf8

$configActivated = $false
try {
  $env:AW_BUILD_DIR = $destWeb
  $env:AW_UI_BUILD_ID = "web-only-$sha12-$stamp"
  Push-Location $Source
  try {
    & $cfg.node "node_modules/vite/bin/vite.js" build | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Vite build failed with exit code $LASTEXITCODE" }
  } finally {
    Pop-Location
  }

  if (-not (Test-Path -LiteralPath (Join-Path $destWeb 'index.html'))) {
    throw "Missing built index.html in $destWeb"
  }

  # Audit R10 P1-2 & R11 P1-3: Serialize generation verification, config.json assets update, AND targeted web restart
  # with Install-Workspace.ps1 via the shared runtime `task-installation.lock` (strict lock order:
  # task-installation.lock -> config.json.lock, deadlock-free!). If generation registration is in progress
  # or active generation/config changed during Vite build, fail closed BEFORE writing config.json or restarting web!
  $genLockPath = Join-Path $initialRuntime 'task-installation.lock'
  $genLease = $null
  try {
    try {
      $genLease = [IO.File]::Open($genLockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    } catch {
      throw "PUBLISH_GENERATION_CONFLICT: generation installation/switch is currently holding $genLockPath"
    }

    $rawObj = [Text.Encoding]::UTF8.GetString($initialCfgBytes) | ConvertFrom-Json
    $previousAssets = $rawObj.assets
    if ($rawObj.PSObject.Properties['assets']) { $rawObj.assets = $destWeb } else { $rawObj | Add-Member -NotePropertyName assets -NotePropertyValue $destWeb -Force }
    Write-WorkspaceJson -Path $Config -Value $rawObj -ExpectedSha256 $initialCfgSha -Precondition {
      $curCfg = [IO.File]::ReadAllText($Config, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
      $curRuntime = [IO.Path]::GetFullPath([string]$curCfg.runtime)
      $curPort = [string]$curCfg.port
      $curReleasesRoot = [IO.Path]::GetFullPath((Split-Path (Split-Path $curCfg.assets -Parent) -Parent))
      if (($curRuntime -ine $initialRuntime) -or ($curPort -cne $initialPort) -or ($curReleasesRoot -ine $initialReleasesRoot)) {
        throw "PUBLISH_GENERATION_CONFLICT: config runtime/port/releasesRoot changed during build (${initialRuntime}:${initialPort} -> ${curRuntime}:${curPort})"
      }
      $curSel = Get-WorkspaceGeneration $initialRuntime
      if (-not $curSel -or ($curSel.Record.Generation -cne $initialGeneration) -or ($curSel.Sha256 -cne $initialSelectionSha) -or ($curSel.Record.Tasks.web.Name -cne $webTaskName)) {
        throw "PUBLISH_GENERATION_CONFLICT: active workspace generation changed during build ($initialGeneration/$webTaskName -> $($curSel.Record.Generation)/$($curSel.Record.Tasks.web.Name))"
      }
    }
    $configActivated = $true
    Set-Content -LiteralPath $webOnlyMetaPath -Value ([ordered]@{
      version = 1
      kind = 'web-only'
      buildId = $buildId
      generation = $initialGeneration
      commit = $sha12
      status = 'active'
      activatedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
    } | ConvertTo-Json -Depth 3) -Encoding utf8
    Remove-Item -LiteralPath $buildingMarker -Force -ErrorAction SilentlyContinue

    $oldWebMeta = Get-Content -LiteralPath (Join-Path $initialRuntime 'web-process.json') -Raw -Encoding utf8 | ConvertFrom-Json
    $null = Invoke-WebRequest -Uri "http://127.0.0.1:$($cfg.port)/internal/shutdown" -Method POST -ContentType 'application/json' -Body '{}' -UseBasicParsing -TimeoutSec 5 -NoProxy

    $stopDeadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $stopDeadline) {
      $m = Get-Content -LiteralPath (Join-Path $initialRuntime 'web-process.json') -Raw -Encoding utf8 | ConvertFrom-Json
      if ($m.state -eq 'stopped') { break }
      Start-Sleep -Milliseconds 100
    }

    (Get-WorkspaceScheduleFolder).GetTask("\$webTaskName").Run($null) | Out-Null

    $startDeadline = (Get-Date).AddSeconds(10)
    $newHealth = $null
    while ((Get-Date) -lt $startDeadline) {
      try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$($cfg.port)/internal/health" -TimeoutSec 2
        if ($h.ok -eq $true -and $h.pid -ne $oldWebMeta.pid) { $newHealth = $h; break }
      } catch {}
      Start-Sleep -Milliseconds 120
    }
    if (-not $newHealth) { throw "Web server failed to become healthy after restart" }

    $indexResp = Invoke-WebRequest -Uri "http://127.0.0.1:$($cfg.port)/" -UseBasicParsing -TimeoutSec 3
    if ($indexResp.StatusCode -ne 200) { throw "GET / returned $($indexResp.StatusCode)" }
  } finally {
    if ($genLease) { $genLease.Dispose() }
  }
} catch {
  # G164-R2-16: Mark failed unactivated build explicitly and remove .building so Prune can safely retire it later.
  if (-not $configActivated) {
    try {
      Set-Content -LiteralPath $webOnlyMetaPath -Value ([ordered]@{
        version = 1
        kind = 'web-only'
        buildId = $buildId
        generation = $initialGeneration
        commit = $sha12
        status = 'failed'
        failedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        error = $_.Exception.Message
      } | ConvertTo-Json -Depth 3) -Encoding utf8
    } catch {}
    Remove-Item -LiteralPath $buildingMarker -Force -ErrorAction SilentlyContinue
  }
  throw
}

$sw.Stop()
[ordered]@{
  Published = $true
  Assets = $destWeb
  PreviousAssets = $previousAssets
  OldWebPid = $oldWebMeta.pid
  NewWebPid = $newHealth.pid
  ManagerTouched = $false
  ElapsedMs = [math]::Round($sw.Elapsed.TotalMilliseconds)
} | ConvertTo-Json -Compress
