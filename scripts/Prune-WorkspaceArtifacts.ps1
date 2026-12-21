# Safe, reference-verified disk hygiene for Cohavero / AgentWorkspace.
# Scans config.json, committed task-generations, delivery/state, workspace.sqlite (read-only, fail-closed),
# and repo junctions before pruning cold releases and stale unmanaged legacy Cache entries.
# Work directories are preserved by default (review-only report, never auto-deleted by -Apply).
# Managed Cache containers (_tmp, _scratch, _runs, _quarantine, _*, or workspace-meta.json at any depth)
# are excluded from legacy -Apply and reserved for a separate opt-in managed cleanup pipeline (-ApplyManagedCleanup).
# Scheduled task pruning is restricted strictly to root folder '\', confirmed committed bindings,
# verified task definition SHA/owner, and coordinated via runtime task-installation.lock.
# Defaults to DryRun unless -Apply is explicitly passed.
#requires -Version 7
[CmdletBinding()]
param(
  [string]$Config = $(if ($env:AW_CONFIG) { $env:AW_CONFIG } else { Join-Path (Join-Path $HOME '.cohavero') 'config.json' }),
  [string]$Repo = $(Split-Path $PSScriptRoot -Parent),
  [int]$KeepReleases = 4,
  [int]$KeepWorkDays = 7,
  [int]$ManagedCacheMinAgeDays = 0,
  [switch]$SkipDetailedScan,
  [switch]$SkipTasks,
  [switch]$SkipBackupRetention,
  [switch]$SkipCodexHygiene,
  [switch]$Apply,
  [switch]$ApplyManagedCleanup
)
$ErrorActionPreference = 'Stop'
$sw = [Diagnostics.Stopwatch]::StartNew()
$Config = (Resolve-Path -LiteralPath $Config).Path
. (Join-Path $PSScriptRoot 'Workspace.Generations.ps1')

$cfg = Get-Content -LiteralPath $Config -Raw -Encoding utf8 | ConvertFrom-Json
$python = $cfg.python

function Assert-NoReparseInChain([string]$TargetPath, [string]$Label) {
  $cur = [IO.Path]::GetFullPath($TargetPath).TrimEnd('\')
  while ($cur) {
    if ($cur -match '^[A-Za-z]:$') { break }
    if (Test-Path -LiteralPath $cur) {
      $it = Get-Item -LiteralPath $cur -Force -ErrorAction Stop
      if ($it.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Refusing to prune: reparse/junction detected in $Label path chain: $cur"
      }
    }
    $parent = [IO.Path]::GetDirectoryName($cur)
    if (-not $parent -or $parent.TrimEnd('\') -ieq $cur) { break }
    $cur = $parent.TrimEnd('\')
  }
}

function Assert-SafeScopedRoot([string]$Path, [string]$Label) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    throw "Refusing to prune: config.$Label is empty."
  }
  $full = [IO.Path]::GetFullPath($Path).TrimEnd('\')
  $segments = @($full.Split('\') | Where-Object { $_ -ne '' })
  if ($segments.Count -lt 4) {
    throw "Refusing to prune overly broad $Label path: $full"
  }
  Assert-NoReparseInChain $full $Label
  return $full
}

function Test-PathsOverlap([string]$A, [string]$B) {
  $na = [IO.Path]::GetFullPath($A).TrimEnd('\')
  $nb = [IO.Path]::GetFullPath($B).TrimEnd('\')
  if ($na -ieq $nb) { return $true }
  if ($na.StartsWith($nb + '\', [StringComparison]::OrdinalIgnoreCase)) { return $true }
  if ($nb.StartsWith($na + '\', [StringComparison]::OrdinalIgnoreCase)) { return $true }
  return $false
}

function Test-StrictDirectChild([string]$ParentDir, [string]$ChildPath) {
  $p = [IO.Path]::GetFullPath($ParentDir).TrimEnd('\')
  $c = [IO.Path]::GetFullPath($ChildPath).TrimEnd('\')
  if ($c -ieq $p) { return $false }
  if (-not $c.StartsWith($p + '\', [StringComparison]::OrdinalIgnoreCase)) { return $false }
  $rel = $c.Substring($p.Length + 1)
  return ($rel.Length -gt 0 -and -not $rel.Contains('\'))
}

$managedCacheNames = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($n in @('_tmp', '_scratch', '_runs', '_quarantine')) {
  [void]$managedCacheNames.Add($n)
}

function Get-SafeSubtreeStats([string]$TargetPath) {
  $item = Get-Item -LiteralPath $TargetPath -Force -ErrorAction Stop
  $isReparse = [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
  if (-not $item.PSIsContainer) {
    $isMetaFile = ($item.Name -ieq 'workspace-meta.json')
    return [pscustomobject]@{
      IsDir = $false
      HasReparsePoint = $isReparse
      HasWorkspaceMeta = $isMetaFile
      HasManagedContainer = $false
      HasTopWorkspaceMeta = $false
      HasBuildingMarker = ($item.Name -ieq '.building')
      WalkComplete = $true
      MaxLastWriteTimeUtc = $item.LastWriteTimeUtc
      Files = 1
      Bytes = [int64]$item.Length
    }
  }
  $maxUtc = $item.LastWriteTimeUtc
  $hasReparse = $isReparse
  $hasMeta = $false
  $hasTopMeta = $false
  $hasManaged = ($managedCacheNames.Contains($item.Name) -or $item.Name.StartsWith('_'))
  $hasBuilding = $false
  $walkComplete = $true
  $files = 0
  $bytes = 0L
  if ($isReparse) {
    return [pscustomobject]@{
      IsDir = $true
      HasReparsePoint = $true
      HasWorkspaceMeta = $false
      HasManagedContainer = $hasManaged
      HasTopWorkspaceMeta = $false
      HasBuildingMarker = $false
      WalkComplete = $true
      MaxLastWriteTimeUtc = $maxUtc
      Files = 0
      Bytes = 0L
    }
  }
  $topMetaPath = Join-Path $item.FullName 'workspace-meta.json'
  if ([IO.File]::Exists($topMetaPath)) {
    $hasTopMeta = $true
    $hasMeta = $true
  }
  if ([IO.File]::Exists((Join-Path $item.FullName '.building'))) {
    $hasBuilding = $true
  }
  $stack = [Collections.Generic.Stack[string]]::new()
  $stack.Push($item.FullName)
  while ($stack.Count -gt 0) {
    $cur = $stack.Pop()
    $entries = $null
    try {
      $entries = [IO.Directory]::EnumerateFileSystemEntries($cur)
    } catch {
      $walkComplete = $false
      continue
    }
    foreach ($entryPath in $entries) {
      try {
        $entryName = [IO.Path]::GetFileName($entryPath)
        $attr = [IO.File]::GetAttributes($entryPath)
        $entryReparse = [bool]($attr -band [IO.FileAttributes]::ReparsePoint)
        $entryDir = [bool]($attr -band [IO.FileAttributes]::Directory)
        if ($entryReparse) {
          $hasReparse = $true
          continue
        }
        if ($entryDir) {
          if ($managedCacheNames.Contains($entryName) -or $entryName.StartsWith('_')) {
            $hasManaged = $true
          }
          $di = [IO.DirectoryInfo]::new($entryPath)
          if ($di.LastWriteTimeUtc -gt $maxUtc) { $maxUtc = $di.LastWriteTimeUtc }
          $stack.Push($entryPath)
        } else {
          if ($entryName -ieq 'workspace-meta.json') {
            $hasMeta = $true
          } elseif ($entryName -ieq '.building') {
            $hasBuilding = $true
          }
          $fi = [IO.FileInfo]::new($entryPath)
          if ($fi.LastWriteTimeUtc -gt $maxUtc) { $maxUtc = $fi.LastWriteTimeUtc }
          $files++
          $bytes += $fi.Length
        }
      } catch {
        $walkComplete = $false
      }
    }
  }
  return [pscustomobject]@{
    IsDir = $true
    HasReparsePoint = $hasReparse
    HasWorkspaceMeta = $hasMeta
    HasManagedContainer = $hasManaged
    HasTopWorkspaceMeta = $hasTopMeta
    HasBuildingMarker = $hasBuilding
    WalkComplete = $walkComplete
    MaxLastWriteTimeUtc = $maxUtc
    Files = $files
    Bytes = $bytes
  }
}

$workRoot = Assert-SafeScopedRoot $cfg.work 'work'
$cacheRoot = Assert-SafeScopedRoot $cfg.cache 'cache'
$runtimeRoot = Assert-SafeScopedRoot $cfg.runtime 'runtime'
$assetsFull = [IO.Path]::GetFullPath($cfg.assets).TrimEnd('\')
Assert-NoReparseInChain $assetsFull 'assets'
$assetsParentDir = (Split-Path $assetsFull -Parent).TrimEnd('\')
$assetsGrandParent = (Split-Path $assetsParentDir -Parent).TrimEnd('\')

# G164-R2-02: Only enable release pruning when assets actually points to a confirmed Cohavero release layout
# (<releasesRoot>\<releaseDir>\web where <releaseDir> has release-manifest.json, .cohavero-web-only.json, or web-only-* layout).
# Starter configs (e.g. assets = <repo>\dist) MUST NOT treat parent of repo as a releases root!
function Test-ConfirmedReleaseDirectory([string]$DirPath) {
  if (-not (Test-Path -LiteralPath $DirPath -PathType Container)) { return $false }
  $item = Get-Item -LiteralPath $DirPath -Force -ErrorAction SilentlyContinue
  if (-not $item -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
  if (Test-Path -LiteralPath (Join-Path $DirPath 'COMPACT-INCOMPLETE.json')) { return $false }
  if (Test-Path -LiteralPath (Join-Path $DirPath '.building')) { return $false }
  $manifestPath = Join-Path $DirPath 'release-manifest.json'
  if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
    try {
      $mAttr = [IO.File]::GetAttributes($manifestPath)
      if ($mAttr -band [IO.FileAttributes]::ReparsePoint) { return $false }
      $rm = Get-Content -LiteralPath $manifestPath -Raw -Encoding utf8 | ConvertFrom-Json
      if ($rm -is [pscustomobject] -and ($rm.generation -or $rm.commit -or $rm.version -or $rm.schemaVersion -or $rm.builtAt -or $rm.createdAt)) {
        return $true
      }
    } catch {
      return $false
    }
    return $false
  }
  if ($item.Name -like 'web-only-*') {
    $webMetaPath = Join-Path $DirPath '.cohavero-web-only.json'
    if (Test-Path -LiteralPath $webMetaPath -PathType Leaf) {
      try {
        $wAttr = [IO.File]::GetAttributes($webMetaPath)
        if ($wAttr -band [IO.FileAttributes]::ReparsePoint) { return $false }
        $wm = Get-Content -LiteralPath $webMetaPath -Raw -Encoding utf8 | ConvertFrom-Json
        if ($wm -is [pscustomobject] -and $wm.kind -ceq 'web-only' -and $wm.status -in @('active', 'failed')) {
          return $true
        }
      } catch {
        return $false
      }
      return $false
    }
    # Legacy web-only-* directory (pre-G164): strictly requires web\index.html and ZERO repo markers (.git, package.json, src)
    $hasWebIndex = Test-Path -LiteralPath (Join-Path $DirPath 'web\index.html') -PathType Leaf
    $hasRepoMarkers = (Test-Path -LiteralPath (Join-Path $DirPath '.git')) -or
      (Test-Path -LiteralPath (Join-Path $DirPath 'package.json')) -or
      (Test-Path -LiteralPath (Join-Path $DirPath 'src'))
    return ($hasWebIndex -and -not $hasRepoMarkers)
  }
  return $false
}

$releasesRootConfirmed = $false
$releasesRoot = $null
$assetsLeaf = Split-Path $assetsFull -Leaf
if ($assetsLeaf -ieq 'web' -and $assetsGrandParent) {
  $parentHasManifest = Test-Path -LiteralPath (Join-Path $assetsParentDir 'release-manifest.json') -PathType Leaf
  $parentHasWebMeta = Test-Path -LiteralPath (Join-Path $assetsParentDir '.cohavero-web-only.json') -PathType Leaf
  $parentIsWebOnly = ((Split-Path $assetsParentDir -Leaf) -like 'web-only-*') -and
    (Test-Path -LiteralPath (Join-Path $assetsFull 'index.html') -PathType Leaf) -and
    -not (Test-Path -LiteralPath (Join-Path $assetsParentDir '.git')) -and
    -not (Test-Path -LiteralPath (Join-Path $assetsParentDir 'package.json'))
  if ($parentHasManifest -or $parentHasWebMeta -or $parentIsWebOnly) {
    $releasesRoot = Assert-SafeScopedRoot $assetsGrandParent 'releases'
    $releasesRootConfirmed = $true
  }
}

# G164-03: Refuse overlapping/aliased core roots (e.g. cache == work or nested inside protected zones)
$distinctRoots = @(
  @{ Name = 'work'; Path = $workRoot },
  @{ Name = 'cache'; Path = $cacheRoot },
  @{ Name = 'runtime'; Path = $runtimeRoot }
)
if ($releasesRootConfirmed -and $releasesRoot) {
  $distinctRoots += @{ Name = 'releases'; Path = $releasesRoot }
}
if ($cfg.databasePath) {
  $dbDir = [IO.Path]::GetFullPath((Split-Path ([IO.Path]::GetFullPath($cfg.databasePath)) -Parent)).TrimEnd('\')
  Assert-NoReparseInChain $dbDir 'databaseDir'
  $distinctRoots += @{ Name = 'databaseDir'; Path = $dbDir }
}
for ($i = 0; $i -lt $distinctRoots.Count; $i++) {
  for ($j = $i + 1; $j -lt $distinctRoots.Count; $j++) {
    # Allow databaseDir inside runtime (default test/starter layout), but NEVER allow cache/releases/work to overlap anything
    $a = $distinctRoots[$i]
    $b = $distinctRoots[$j]
    if (($a.Name -eq 'runtime' -and $b.Name -eq 'databaseDir') -or ($a.Name -eq 'databaseDir' -and $b.Name -eq 'runtime')) {
      continue
    }
    if (Test-PathsOverlap $a.Path $b.Path) {
      throw "Refusing to prune: overlapping storage roots '$($a.Name)' ($($a.Path)) and '$($b.Name)' ($($b.Path))."
    }
  }
}

# 1. Collect all database-referenced paths and verify live DB quick_check + schema via read-only Python helper (fail-closed)
# G164-01 & G164-06: Handle plain Windows path columns directly AND parse JSON columns structurally;
# require mandatory core tables and dependent feature tables; fail closed on corrupt JSON or SQL errors.
$pyHelper = @'
import json, os, re, sqlite3, sys
from pathlib import Path

cfg_path = Path(sys.argv[1])
cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
db_path = Path(cfg["databasePath"])
if not db_path.is_file():
    sys.stderr.write(f"Database file does not exist: {db_path}\n")
    sys.exit(2)

db = sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True, timeout=30.0)
try:
    qc = db.execute("PRAGMA quick_check").fetchone()[0]
    if qc != "ok":
        sys.stderr.write(f"PRAGMA quick_check failed: {qc}\n")
        sys.exit(3)

    existing_tables = {
        row[0]
        for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }

    # Mandatory core tables that every valid Cohavero workspace.sqlite MUST have
    for req_tbl in ("conversations", "attachments", "workspace_work"):
        if req_tbl not in existing_tables:
            sys.stderr.write(f"Required core table '{req_tbl}' is missing; aborting fail-closed.\n")
            sys.exit(4)

    # Conditional schema completeness: if a subsystem meta table indicates installation, its protection tables MUST exist
    if "harness_native_sources" in existing_tables and "harness_store_meta" not in existing_tables:
        sys.stderr.write("harness_native_sources exists without harness_store_meta; aborting fail-closed.\n")
        sys.exit(4)
    if "harness_store_meta" in existing_tables and "harness_native_sources" not in existing_tables:
        has_native_roots = db.execute("SELECT 1 FROM harness_store_meta WHERE key='native_source_roots' LIMIT 1").fetchone()
        if has_native_roots:
            sys.stderr.write("harness_store_meta(native_source_roots) exists without harness_native_sources; aborting fail-closed.\n")
            sys.exit(4)
    if "history_contract_versions" in existing_tables:
        for h_tbl in ("history_artifacts", "history_native_archives"):
            if h_tbl not in existing_tables:
                sys.stderr.write(f"history_contract_versions exists without {h_tbl}; aborting fail-closed.\n")
                sys.exit(4)
    if "audit_schema_meta" in existing_tables and "audit_runs" not in existing_tables:
        sys.stderr.write("audit_schema_meta exists without audit_runs; aborting fail-closed.\n")
        sys.exit(4)

    protected = set()
    scanned_tables = []

    # Single backslash OR forward slash after Windows drive letter (works on unescaped strings AND JSON-decoded strings)
    win_path_re = re.compile(r'[A-Za-z]:(?:\\|/)[^"\'\r\n<>|*?\x00-\x1f]+')
    plain_win_re = re.compile(r'^[A-Za-z]:[\\/]')

    def record_exact_path(raw: str):
        # G164-R2-03: Preserve valid Windows filename characters like ), ], ,, ;, . in exact path columns & whole JSON path strings!
        s = raw.strip()
        if len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] == "'" and s[-1] == "'")):
            s = s[1:-1].strip()
        s = s.replace("/", "\\").rstrip("\\")
        if plain_win_re.match(s):
            protected.add(os.path.normcase(os.path.normpath(s)))

    def extract_from_free_text(text: str):
        stripped = text.strip()
        # Whole string looks like a single path (no control chars/newlines) -> always preserve exact path!
        if plain_win_re.match(stripped) and "\n" not in stripped and "\r" not in stripped:
            record_exact_path(stripped)
        for m in win_path_re.finditer(text):
            raw_hit = m.group(0)
            # Add exact match AND optional trimmed-punctuation fallback (never drop exact match!)
            record_exact_path(raw_hit)
            trimmed = raw_hit.rstrip(".,;:)]}'\"\\/")
            if trimmed and trimmed != raw_hit:
                record_exact_path(trimmed)

    def walk_json(obj):
        if isinstance(obj, str):
            extract_from_free_text(obj)
        elif isinstance(obj, dict):
            for v in obj.values():
                walk_json(v)
        elif isinstance(obj, list):
            for v in obj:
                walk_json(v)

    # G164-R2-06: Validate native_source_roots metadata when present and resolve (rootId, relativePath) in harness_native_sources!
    approved_native_roots = {}
    if "harness_store_meta" in existing_tables:
        nsr_row = db.execute("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").fetchone()
        if nsr_row is not None:
            raw_nsr = nsr_row[0]
            if not isinstance(raw_nsr, str) or not raw_nsr.strip():
                sys.stderr.write("harness_store_meta.native_source_roots is empty; aborting fail-closed.\n")
                sys.exit(6)
            try:
                parsed_nsr = json.loads(raw_nsr)
            except Exception as exc:
                sys.stderr.write(f"Corrupt JSON in harness_store_meta.native_source_roots: {exc}\n")
                sys.exit(6)
            if (
                not isinstance(parsed_nsr, dict)
                or parsed_nsr.get("version") != 1
                or not isinstance(parsed_nsr.get("approvedRoots"), dict)
            ):
                sys.stderr.write("Invalid schema in harness_store_meta.native_source_roots; aborting fail-closed.\n")
                sys.exit(6)
            for rk, rv in parsed_nsr["approvedRoots"].items():
                if not isinstance(rk, str) or not rk.strip() or not isinstance(rv, str) or not rv.strip():
                    sys.stderr.write("Invalid entry in harness_store_meta.native_source_roots.approvedRoots; aborting fail-closed.\n")
                    sys.exit(6)
                approved_native_roots[rk] = rv
                record_exact_path(rv)

    json_columns = [
        ("conversations", "data", True),
        ("attachments", "data", True),
        ("workspace_work", "data", True),
        ("harness_native_sources", "data", False),
        ("history_artifacts", "metadata_json", False),
    ]
    plain_path_columns = [
        ("history_native_archives", "file"),
        ("audit_runs", "workdir"),
        ("storage_cold_store", "database_path"),
        ("storage_content_store", "database_path"),
    ]

    for tbl, col, required_table in json_columns:
        if tbl not in existing_tables:
            continue
        cols = {row[1] for row in db.execute(f'PRAGMA table_info("{tbl}")')}
        if col not in cols:
            sys.stderr.write(f"Expected JSON column {tbl}.{col} missing; aborting fail-closed.\n")
            sys.exit(5)
        scanned_tables.append(f"{tbl}.{col}:json")
        for (val,) in db.execute(f'SELECT "{col}" FROM "{tbl}"'):
            # G164-R2-06: Fail closed on NULL, empty string, invalid JSON, or non-object JSON!
            if not isinstance(val, str) or not val.strip():
                sys.stderr.write(f"Empty or NULL JSON value in {tbl}.{col}; aborting fail-closed.\n")
                sys.exit(6)
            try:
                parsed = json.loads(val)
            except Exception as exc:
                sys.stderr.write(f"Corrupt JSON in {tbl}.{col}: {exc}\n")
                sys.exit(6)
            if not isinstance(parsed, dict):
                sys.stderr.write(f"Non-object JSON ({type(parsed).__name__}) in {tbl}.{col}; aborting fail-closed.\n")
                sys.exit(6)
            if tbl == "harness_native_sources":
                rid = parsed.get("rootId")
                rel = parsed.get("relativePath")
                if isinstance(rid, str) and rid.strip() and isinstance(rel, str) and rel.strip():
                    if rid not in approved_native_roots:
                        sys.stderr.write(f"Unresolved native_source_roots rootId '{rid}' in harness_native_sources; aborting fail-closed.\n")
                        sys.exit(6)
                    resolved_hns = os.path.normpath(os.path.join(approved_native_roots[rid], rel))
                    record_exact_path(resolved_hns)
            walk_json(parsed)

    for tbl, col in plain_path_columns:
        if tbl not in existing_tables:
            continue
        cols = {row[1] for row in db.execute(f'PRAGMA table_info("{tbl}")')}
        if col not in cols:
            sys.stderr.write(f"Expected path column {tbl}.{col} missing; aborting fail-closed.\n")
            sys.exit(5)
        scanned_tables.append(f"{tbl}.{col}:path")
        for (val,) in db.execute(f'SELECT "{col}" FROM "{tbl}"'):
            if val is None:
                continue
            s_val = str(val).strip()
            if not s_val:
                continue
            record_exact_path(s_val)
finally:
    db.close()

print(json.dumps({
    "quickCheck": qc,
    "scannedTables": scanned_tables,
    "protectedPaths": sorted(protected),
}))
'@

$scanRaw = $pyHelper | & $python - $Config 2>&1
if ($LASTEXITCODE -ne 0) {
  throw "Read-only SQLite protection scan failed (exit $LASTEXITCODE): $($scanRaw -join ' ')"
}
$scanJson = ($scanRaw -join "`n") | ConvertFrom-Json
if ($scanJson.quickCheck -ne 'ok') {
  throw "Live workspace.sqlite PRAGMA quick_check returned '$($scanJson.quickCheck)'; aborting prune!"
}

$containerRoots = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$baseRoots = @($Config, (Split-Path $Config -Parent), $workRoot, $cacheRoot, $runtimeRoot)
if ($cfg.projects) { $baseRoots += [string]$cfg.projects }
if ($cfg.databasePath) { $baseRoots += (Split-Path ([string]$cfg.databasePath) -Parent) }
if ($cfg.logsPath) { $baseRoots += [string]$cfg.logsPath }
if ($cfg.archivesPath) { $baseRoots += [string]$cfg.archivesPath }
if ($releasesRootConfirmed -and $releasesRoot) { $baseRoots += $releasesRoot }
foreach ($cr in $baseRoots) {
  if ([string]::IsNullOrWhiteSpace($cr)) { continue }
  $curRoot = [IO.Path]::GetFullPath([string]$cr).TrimEnd('\')
  while ($curRoot) {
    [void]$containerRoots.Add($curRoot)
    if ($curRoot -match '^[A-Za-z]:$') { break }
    $parentRoot = [IO.Path]::GetDirectoryName($curRoot)
    if (-not $parentRoot -or $parentRoot.TrimEnd('\') -ieq $curRoot) { break }
    $curRoot = $parentRoot.TrimEnd('\')
  }
}

$protectedSet = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($p in $scanJson.protectedPaths) {
  $clean = $p.TrimEnd('\')
  if ($clean.Split('\').Count -ge 5 -and -not $containerRoots.Contains($clean)) {
    [void]$protectedSet.Add($clean)
  }
}
[void]$protectedSet.Add($assetsFull)
[void]$protectedSet.Add((Split-Path $assetsFull -Parent).TrimEnd('\'))

# Protect repo node_modules junction chain
if ($Repo -and (Test-Path -LiteralPath (Join-Path $Repo 'node_modules'))) {
  $cur = Join-Path $Repo 'node_modules'
  for ($hop = 0; $hop -lt 6; $hop++) {
    $item = Get-Item -LiteralPath $cur -Force
    [void]$protectedSet.Add($item.FullName)
    if (-not $item.Target) { break }
    $cur = if ($item.Target -is [array]) { $item.Target[0] } else { $item.Target }
  }
}

# Protect active + recent $KeepReleases committed task-generations and their RecoveryController -> sourceScripts (fail-closed)
$genRoot = Join-Path $runtimeRoot 'task-generations'
$activeGenSel = Get-WorkspaceGeneration $runtimeRoot
$committedGens = if ($activeGenSel -and $activeGenSel.Committed) { @($activeGenSel.Committed) } else { @() }
$recentCommitted = if ($committedGens.Count -gt 0) {
  @($committedGens | Select-Object -Last ([Math]::Max(1, $KeepReleases)))
} else { @() }

$keepGenNames = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$keepTaskExactNames = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
[void]$keepTaskExactNames.Add('Cohavero Weekly Maintenance Prune')

function Protect-GenerationManifest($Manifest) {
  if (-not $Manifest) { return }
  if ($Manifest.Generation) { [void]$keepGenNames.Add([string]$Manifest.Generation) }
  if ($Manifest.RecoveryController) {
    $rcFull = [IO.Path]::GetFullPath([string]$Manifest.RecoveryController).TrimEnd('\')
    [void]$protectedSet.Add($rcFull)
    $ctrlPath = Join-Path $rcFull 'controller.json'
    if (Test-Path -LiteralPath $ctrlPath) {
      $ctrl = Get-Content -LiteralPath $ctrlPath -Raw -Encoding utf8 | ConvertFrom-Json
      if ($ctrl.sourceScripts) {
        $ssFull = [IO.Path]::GetFullPath([string]$ctrl.sourceScripts).TrimEnd('\')
        [void]$protectedSet.Add($ssFull)
        [void]$protectedSet.Add((Split-Path $ssFull -Parent).TrimEnd('\'))
      }
    }
  }
  if ($Manifest.Tasks) {
    foreach ($prop in @($Manifest.Tasks.PSObject.Properties)) {
      if ($prop.Value -and $prop.Value.Name) {
        [void]$keepTaskExactNames.Add([string]$prop.Value.Name)
      }
    }
  }
}

if ($activeGenSel -and $activeGenSel.Record) {
  Protect-GenerationManifest $activeGenSel.Record
  foreach ($anc in @($activeGenSel.Record.Anchors)) {
    if ($anc -and $anc.Name) { [void]$keepTaskExactNames.Add([string]$anc.Name) }
  }
}
foreach ($genName in $recentCommitted) {
  [void]$keepGenNames.Add([string]$genName)
  $mPath = Join-Path $genRoot "$genName\manifest.json"
  if (-not (Test-Path -LiteralPath $mPath)) {
    throw "Missing manifest for kept committed generation '$genName': $mPath"
  }
  $m = Read-WorkspaceSmallJson $mPath
  Protect-GenerationManifest $m
}

function Test-PathProtected([string]$CandidateDir) {
  $full = [IO.Path]::GetFullPath($CandidateDir).TrimEnd('\')
  $prefix = $full + '\'
  foreach ($prot in $protectedSet) {
    $pNorm = $prot.TrimEnd('\')
    if ($pNorm -ieq $full) { return $true }
    if ($pNorm.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    if ($full.StartsWith($pNorm + '\', [StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

$candidates = [Collections.Generic.List[object]]::new()

function Add-Candidate([IO.FileSystemInfo]$Item, [string]$Category, $PrecomputedStats = $null) {
  if (Test-PathProtected $Item.FullName) { return }
  if ($Item.PSIsContainer) {
    $fileCount = 0
    $bytes = 0L
    if ($null -ne $PrecomputedStats) {
      $fileCount = $PrecomputedStats.Files
      $bytes = $PrecomputedStats.Bytes
    } elseif (-not $SkipDetailedScan) {
      $files = @(Get-ChildItem -LiteralPath $Item.FullName -Recurse -File -Force -ErrorAction SilentlyContinue)
      $fileCount = $files.Count
      $bytes = ($files | Measure-Object Length -Sum).Sum
      if ($null -eq $bytes) { $bytes = 0L }
    }
    $candidates.Add([pscustomobject]@{
      Category = $Category
      Path = $Item.FullName
      IsDir = $true
      Files = $fileCount
      MB = [math]::Round($bytes / 1MB, 2)
    })
  } else {
    $candidates.Add([pscustomobject]@{
      Category = $Category
      Path = $Item.FullName
      IsDir = $false
      Files = 1
      MB = [math]::Round($Item.Length / 1MB, 2)
    })
  }
}

$effectiveDays = [Math]::Max(1, [Math]::Abs($KeepWorkDays))
$cutoff = (Get-Date).ToUniversalTime().AddDays(-$effectiveDays)
$webOnlyMinAgeUtc = (Get-Date).ToUniversalTime().AddDays(-1)

# A. Cold releases (G164-R2-02: ONLY when $releasesRootConfirmed is true AND each candidate dir is explicitly
# confirmed via valid release-manifest.json or web-only registration; NEVER touch sibling repos or COMPACT-INCOMPLETE.json!)
if ($releasesRootConfirmed -and $releasesRoot -and (Test-Path -LiteralPath $releasesRoot)) {
  $allReleases = @(
    Get-ChildItem -LiteralPath $releasesRoot -Directory |
      Where-Object { Test-ConfirmedReleaseDirectory $_.FullName } |
      Sort-Object LastWriteTimeUtc -Descending
  )
  $newestSet = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($r in ($allReleases | Where-Object { $_.Name -notlike 'web-only-*' } | Select-Object -First ([Math]::Max(1, $KeepReleases)))) {
    [void]$newestSet.Add($r.FullName)
  }
  foreach ($r in $allReleases) {
    if ($r.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
    if ($newestSet.Contains($r.FullName)) { continue }
    if (Test-Path -LiteralPath (Join-Path $r.FullName '.building')) { continue }
    if (Test-Path -LiteralPath (Join-Path $r.FullName 'COMPACT-INCOMPLETE.json')) { continue }
    if ($r.Name -like 'web-only-*') {
      $wStats = $null
      try { $wStats = Get-SafeSubtreeStats $r.FullName } catch { continue }
      if (-not $wStats.WalkComplete -or $wStats.HasBuildingMarker -or $wStats.MaxLastWriteTimeUtc -ge $webOnlyMinAgeUtc) {
        continue
      }
      Add-Candidate $r 'releases' $wStats
    } else {
      Add-Candidate $r 'releases'
    }
  }
}

# C. Stale legacy Cache artifacts ONLY (strict age check + nested marker/container protection across full subtree)
$keepCacheNames = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($n in @('tsx-A', 'native-reading', 'node-compile-cache', 'claude', 'backup-restore')) {
  [void]$keepCacheNames.Add($n)
}
$managedSkipped = [Collections.Generic.List[string]]::new()

if (Test-Path -LiteralPath $cacheRoot) {
  foreach ($item in (Get-ChildItem -LiteralPath $cacheRoot -Force)) {
    if ($keepCacheNames.Contains($item.Name)) { continue }
    if ($managedCacheNames.Contains($item.Name) -or $item.Name.StartsWith('_')) {
      $managedSkipped.Add($item.Name)
      continue
    }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
    if (Test-PathProtected $item.FullName) { continue }
    $stats = $null
    try {
      $stats = Get-SafeSubtreeStats $item.FullName
    } catch {
      continue
    }
    if (-not $stats.WalkComplete) { continue }
    if ($stats.HasReparsePoint) { continue }
    if ($stats.HasWorkspaceMeta -or $stats.HasManagedContainer) {
      $managedSkipped.Add($item.Name)
      continue
    }
    if ($stats.MaxLastWriteTimeUtc -ge $cutoff) { continue }
    Add-Candidate $item 'cache' $stats
  }
}

# D. Work directories: PRESERVED by default (STORAGE.md policy).
# Never added to deletion $candidates under -Apply; emits review-only WorkReviewItems.
$permanentWorkNames = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($n in @('sessions', 'backup-exports', 'profile-transfers')) {
  [void]$permanentWorkNames.Add($n)
}
$workReviewItems = [Collections.Generic.List[object]]::new()
$nowUtc = (Get-Date).ToUniversalTime()

if (Test-Path -LiteralPath $workRoot) {
  foreach ($item in (Get-ChildItem -LiteralPath $workRoot -Force)) {
    if ($permanentWorkNames.Contains($item.Name)) { continue }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
    $dbProtected = Test-PathProtected $item.FullName
    $stats = $null
    try {
      $stats = Get-SafeSubtreeStats $item.FullName
    } catch {
      continue
    }
    $metaPath = if ($item.PSIsContainer) { Join-Path $item.FullName 'workspace-meta.json' } else { $null }
    $metaIsReparse = $false
    if ($stats.HasTopWorkspaceMeta -and $metaPath) {
      try {
        $metaIsReparse = [bool]([IO.File]::GetAttributes($metaPath) -band [IO.FileAttributes]::ReparsePoint)
      } catch {
        $metaIsReparse = $true
      }
    }
    if ($stats.HasTopWorkspaceMeta -and $metaPath -and -not $metaIsReparse) {
      $meta = $null
      try {
        $meta = Get-Content -LiteralPath $metaPath -Raw -Encoding utf8 | ConvertFrom-Json
      } catch {
        $workReviewItems.Add([pscustomobject]@{
          Path = $item.FullName
          Status = 'preserved_invalid_meta'
          Retention = $null
          DbProtected = $dbProtected
          LastWriteUtc = $stats.MaxLastWriteTimeUtc.ToString('o')
          MB = [math]::Round($stats.Bytes / 1MB, 2)
        })
        continue
      }
      $ret = if ($meta.retention) { ([string]$meta.retention).ToLowerInvariant() } else { 'keep' }
      if ($ret -eq 'keep') { continue }
      if ($ret -in @('30d', 'ephemeral')) {
        $due = $false
        if ($meta.reviewAfterUtc) {
          try {
            $reviewAt = [DateTimeOffset]::Parse([string]$meta.reviewAfterUtc).UtcDateTime
            if ($reviewAt -le $nowUtc) { $due = $true }
          } catch {
            $workReviewItems.Add([pscustomobject]@{
              Path = $item.FullName
              Status = 'preserved_invalid_meta'
              Retention = $ret
              DbProtected = $dbProtected
              LastWriteUtc = $stats.MaxLastWriteTimeUtc.ToString('o')
              MB = [math]::Round($stats.Bytes / 1MB, 2)
            })
            continue
          }
        } elseif ($stats.MaxLastWriteTimeUtc -lt $cutoff) {
          $due = $true
        }
        if ($due) {
          $workReviewItems.Add([pscustomobject]@{
            Path = $item.FullName
            Status = 'review_due'
            Retention = $ret
            DbProtected = $dbProtected
            LastWriteUtc = $stats.MaxLastWriteTimeUtc.ToString('o')
            MB = [math]::Round($stats.Bytes / 1MB, 2)
          })
        }
      } else {
        $workReviewItems.Add([pscustomobject]@{
          Path = $item.FullName
          Status = 'preserved_unknown_retention'
          Retention = $ret
          DbProtected = $dbProtected
          LastWriteUtc = $stats.MaxLastWriteTimeUtc.ToString('o')
          MB = [math]::Round($stats.Bytes / 1MB, 2)
        })
      }
    } elseif ($stats.MaxLastWriteTimeUtc -lt $cutoff) {
      $workReviewItems.Add([pscustomobject]@{
        Path = $item.FullName
        Status = 'unmarked_legacy_review'
        Retention = $null
        DbProtected = $dbProtected
        LastWriteUtc = $stats.MaxLastWriteTimeUtc.ToString('o')
        MB = [math]::Round($stats.Bytes / 1MB, 2)
      })
    }
  }
}

$removedCount = 0
$removedFiles = 0L
$removedMB = 0.0
$errors = @()
$targetDrivePath = if ($cacheRoot) { $cacheRoot } elseif ($releasesRootConfirmed -and $releasesRoot) { $releasesRoot } else { $Config }
$driveRoot = [IO.Path]::GetPathRoot($targetDrivePath).TrimEnd('\').TrimEnd(':')
$freeBeforeBytes = (Get-PSDrive -Name $driveRoot -ErrorAction SilentlyContinue).Free

function Remove-NestedReparsePoints([string]$DirPath) {
  try {
    $stack = [Collections.Generic.Stack[string]]::new()
    $stack.Push($DirPath)
    while ($stack.Count -gt 0) {
      $cur = $stack.Pop()
      $item = Get-Item -LiteralPath $cur -Force -ErrorAction SilentlyContinue
      if (-not $item) { continue }
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        try { [IO.Directory]::Delete($cur, $false) } catch { try { [IO.File]::Delete($cur) } catch {} }
        continue
      }
      foreach ($child in (Get-ChildItem -LiteralPath $cur -Force -ErrorAction SilentlyContinue)) {
        if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) {
          try {
            if ($child.PSIsContainer) { [IO.Directory]::Delete($child.FullName, $false) } else { [IO.File]::Delete($child.FullName) }
          } catch {}
        } elseif ($child.PSIsContainer) {
          $stack.Push($child.FullName)
        }
      }
    }
  } catch {}
}

function Remove-LiteralDirectoryTree([string]$ExpectedParent, [string]$DirPath) {
  # Pure literal .NET filesystem deletion without invoking cmd.exe (immune to %ENV% expansion).
  Assert-NoReparseInChain $ExpectedParent 'expectedParent'
  if (-not (Test-StrictDirectChild $ExpectedParent $DirPath)) {
    throw "Refusing to remove out-of-scope directory: $DirPath"
  }
  $topAttr = [IO.File]::GetAttributes($DirPath)
  if ($topAttr -band [IO.FileAttributes]::ReparsePoint) {
    throw "Refusing to remove reparse point directory: $DirPath"
  }
  $postOrder = [Collections.Generic.List[string]]::new()
  $stack = [Collections.Generic.Stack[string]]::new()
  $stack.Push($DirPath)
  while ($stack.Count -gt 0) {
    $cur = $stack.Pop()
    $postOrder.Add($cur)
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($cur)) {
      $attr = [IO.File]::GetAttributes($entry)
      $isRep = [bool]($attr -band [IO.FileAttributes]::ReparsePoint)
      $isDir = [bool]($attr -band [IO.FileAttributes]::Directory)
      if ($isRep) {
        if ($isDir) { [IO.Directory]::Delete($entry, $false) } else { [IO.File]::Delete($entry) }
      } elseif ($isDir) {
        if ($attr -band [IO.FileAttributes]::ReadOnly) {
          [IO.File]::SetAttributes($entry, ($attr -band (-bnot [IO.FileAttributes]::ReadOnly)))
        }
        $stack.Push($entry)
      } else {
        if ($attr -band [IO.FileAttributes]::ReadOnly) {
          [IO.File]::SetAttributes($entry, ($attr -band (-bnot [IO.FileAttributes]::ReadOnly)))
        }
        [IO.File]::Delete($entry)
      }
    }
  }
  for ($i = $postOrder.Count - 1; $i -ge 0; $i--) {
    $d = $postOrder[$i]
    $dAttr = [IO.File]::GetAttributes($d)
    if ($dAttr -band [IO.FileAttributes]::ReadOnly) {
      [IO.File]::SetAttributes($d, ($dAttr -band (-bnot [IO.FileAttributes]::ReadOnly)))
    }
    [IO.Directory]::Delete($d, $false)
  }
}

# E. Obsolete Scheduled Tasks (G164-04): strictly root folder '\' AND confirmed COMMITTED generations from
# verified bindings chain ONLY (never arbitrary uncommitted/unknown directories in task-generations).
$obsoleteTaskRefsByName = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($genName in $committedGens) {
  if ($keepGenNames.Contains([string]$genName)) { continue }
  $mPath = Join-Path $genRoot "$genName\manifest.json"
  if (-not (Test-Path -LiteralPath $mPath)) { continue }
  try {
    $m = Read-WorkspaceSmallJson $mPath
    if ($m.Version -ne 2 -or -not $m.Installed -or $m.Generation -cne $genName) { continue }
    if ($keepGenNames.Contains([string]$m.Generation)) { continue }
    if ($m.Tasks) {
      foreach ($prop in @($m.Tasks.PSObject.Properties)) {
        $tRef = $prop.Value
        $tName = if ($tRef -and $tRef.Name) { [string]$tRef.Name } else { '' }
        if ($tName -and -not $keepTaskExactNames.Contains($tName)) {
          $obsoleteTaskRefsByName[$tName] = $tRef
        }
      }
    }
  } catch {
    # Fail-safe: unreadable historical manifest cannot authorize deletion
  }
}

$taskCandidates = [Collections.Generic.List[object]]::new()
$usingTaskFixture = -not [string]::IsNullOrWhiteSpace($env:AW_TEST_PRUNE_TASKS_JSON)
if (-not $SkipTasks -and $obsoleteTaskRefsByName.Count -gt 0) {
  $allRootTasks = if ($usingTaskFixture) {
    @(Get-Content -LiteralPath $env:AW_TEST_PRUNE_TASKS_JSON -Raw -Encoding utf8 | ConvertFrom-Json)
  } else {
    @(Get-ScheduledTask -TaskPath '\' -ErrorAction SilentlyContinue)
  }
  foreach ($t in $allRootTasks) {
    if (-not $t -or $t.TaskPath -cne '\') { continue }
    if ($t.State -eq 'Running') { continue }
    if ($keepTaskExactNames.Contains([string]$t.TaskName)) { continue }
    if ($obsoleteTaskRefsByName.ContainsKey([string]$t.TaskName)) {
      $taskCandidates.Add($t)
    }
  }
}

$removedTasks = 0
$removedTaskRecords = [Collections.Generic.List[object]]::new()
$backupRetentionResult = $null
$codexHygieneResult = $null
$managedCleanupResult = $null
$installLockSkipped = $false

if ($ApplyManagedCleanup) {
  # Step 3.1 quarantine-first managed Cache cleanup (closed Cache only, never Work, verified barriers).
  $nodeExe = $null
  if ($cfg.PSObject.Properties['node'] -and -not [string]::IsNullOrWhiteSpace([string]$cfg.node) -and (Test-Path -LiteralPath ([string]$cfg.node))) {
    $nodeExe = [string]$cfg.node
  } else {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) { $nodeExe = $nodeCmd.Source }
  }
  $qScriptMjs = Join-Path $PSScriptRoot 'managed-cache-quarantine.mjs'
  $qScriptTs = Join-Path $PSScriptRoot 'managed-cache-quarantine.ts'
  if (-not $nodeExe) {
    $errors += "Managed cleanup failed: node executable not found in config.node or PATH."
  } elseif (-not (Test-Path -LiteralPath $qScriptMjs) -and -not (Test-Path -LiteralPath $qScriptTs)) {
    $errors += "Managed cleanup failed: managed-cache-quarantine script not found."
  } else {
    try {
      $qAction = if ($Apply) { 'all' } else { 'plan' }
      $qArgs = if (Test-Path -LiteralPath $qScriptMjs) {
        @($qScriptMjs, '--config', $Config, '--action', $qAction, '--json')
      } else {
        @('--import', 'tsx', $qScriptTs, '--config', $Config, '--action', $qAction, '--json')
      }
      if ($ManagedCacheMinAgeDays -gt 0) {
        $qArgs += @('--min-age-days', [string]$ManagedCacheMinAgeDays)
      }
      if ($env:AW_TEST_ALLOW_CUSTOM_STORAGE_ROOTS -eq '1') {
        $qArgs += '--allow-custom-roots'
      }
      $prevTsxCache = $env:TSX_DISABLE_CACHE
      $prevNodeCompile = $env:NODE_DISABLE_COMPILE_CACHE
      $env:TSX_DISABLE_CACHE = '1'
      $env:NODE_DISABLE_COMPILE_CACHE = '1'
      Push-Location (Split-Path $PSScriptRoot -Parent)
      try {
        $qOut = & $nodeExe @qArgs 2>&1
        $qExit = $LASTEXITCODE
      } finally {
        Pop-Location
        if ($null -eq $prevTsxCache) { Remove-Item Env:TSX_DISABLE_CACHE -ErrorAction SilentlyContinue } else { $env:TSX_DISABLE_CACHE = $prevTsxCache }
        if ($null -eq $prevNodeCompile) { Remove-Item Env:NODE_DISABLE_COMPILE_CACHE -ErrorAction SilentlyContinue } else { $env:NODE_DISABLE_COMPILE_CACHE = $prevNodeCompile }
      }
      if ($qExit -eq 0 -and $qOut) {
        $managedCleanupResult = ($qOut | Select-Object -Last 1) | ConvertFrom-Json
      } else {
        $errors += "Managed cleanup exit $qExit`: $($qOut -join ' ')"
      }
    } catch {
      $errors += "Managed cleanup: $($_.Exception.Message)"
    }
  }
}

if ($Apply) {
  # Re-verify root chains before any deletion
  Assert-NoReparseInChain $cacheRoot 'cache'
  if ($releasesRootConfirmed -and $releasesRoot) {
    Assert-NoReparseInChain $releasesRoot 'releases'
  }

  # 1. Legacy Cache deletions (independent of task-installation.lock)
  foreach ($c in ($candidates | Where-Object { $_.Category -eq 'cache' })) {
    try {
      if (-not (Test-StrictDirectChild $cacheRoot $c.Path)) {
        throw "Refusing to remove out-of-scope cache path"
      }
      $recheck = Get-SafeSubtreeStats $c.Path
      if (-not $recheck.WalkComplete -or $recheck.HasReparsePoint -or $recheck.HasWorkspaceMeta -or $recheck.HasManagedContainer -or $recheck.MaxLastWriteTimeUtc -ge $cutoff) {
        continue
      }
      if (Test-PathProtected $c.Path) { continue }
      $liveItem = Get-Item -LiteralPath $c.Path -Force -ErrorAction SilentlyContinue
      if (-not $liveItem -or ($liveItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
      if ($c.IsDir) {
        Remove-LiteralDirectoryTree $cacheRoot $c.Path
      } else {
        $fAttr = [IO.File]::GetAttributes($c.Path)
        if ($fAttr -band [IO.FileAttributes]::ReadOnly) {
          [IO.File]::SetAttributes($c.Path, ($fAttr -band (-bnot [IO.FileAttributes]::ReadOnly)))
        }
        [IO.File]::Delete($c.Path)
      }
      $removedCount++
      $removedFiles += $c.Files
      $removedMB += $c.MB
    } catch {
      $errors += "$($c.Path): $($_.Exception.Message)"
    }
  }

  # 2. Releases & Scheduled Tasks deletions coordinated via shared runtime task-installation.lock (G164-04 & G164-05)
  $releaseCandidates = @($candidates | Where-Object { $_.Category -eq 'releases' })
  if ($releaseCandidates.Count -gt 0 -or $taskCandidates.Count -gt 0) {
    $genLockPath = Join-Path $runtimeRoot 'task-installation.lock'
    $genLease = $null
    try {
      $genLease = [IO.File]::Open($genLockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    } catch {
      $installLockSkipped = $true
    }
    if ($genLease) {
      try {
        # Re-read live config.json assets AND active generation under lock before deleting any release or task
        $liveCfg = Get-Content -LiteralPath $Config -Raw -Encoding utf8 | ConvertFrom-Json
        $liveAssetsFull = [IO.Path]::GetFullPath([string]$liveCfg.assets).TrimEnd('\')
        $liveAssetsRelease = (Split-Path $liveAssetsFull -Parent).TrimEnd('\')
        $liveSel = Get-WorkspaceGeneration $runtimeRoot
        $liveProtectedReleases = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        [void]$liveProtectedReleases.Add($liveAssetsFull)
        [void]$liveProtectedReleases.Add($liveAssetsRelease)
        $liveKeepTasks = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        [void]$liveKeepTasks.Add('Cohavero Weekly Maintenance Prune')

        if ($liveSel -and $liveSel.Record) {
          if ($liveSel.Record.RecoveryController) {
            $rcCtrl = Join-Path ([IO.Path]::GetFullPath([string]$liveSel.Record.RecoveryController)) 'controller.json'
            if (Test-Path -LiteralPath $rcCtrl) {
              $ctrl = Get-Content -LiteralPath $rcCtrl -Raw -Encoding utf8 | ConvertFrom-Json
              if ($ctrl.sourceScripts) {
                $ss = [IO.Path]::GetFullPath([string]$ctrl.sourceScripts).TrimEnd('\')
                [void]$liveProtectedReleases.Add($ss)
                [void]$liveProtectedReleases.Add((Split-Path $ss -Parent).TrimEnd('\'))
              }
            }
          }
          foreach ($prop in @($liveSel.Record.Tasks.PSObject.Properties)) {
            if ($prop.Value -and $prop.Value.Name) { [void]$liveKeepTasks.Add([string]$prop.Value.Name) }
          }
          foreach ($anc in @($liveSel.Record.Anchors)) {
            if ($anc -and $anc.Name) { [void]$liveKeepTasks.Add([string]$anc.Name) }
          }
        }

        foreach ($c in $releaseCandidates) {
          try {
            if (-not $releasesRootConfirmed -or -not $releasesRoot -or -not (Test-StrictDirectChild $releasesRoot $c.Path)) {
              throw "Refusing to remove out-of-scope release path"
            }
            $cNorm = [IO.Path]::GetFullPath($c.Path).TrimEnd('\')
            if ($liveProtectedReleases.Contains($cNorm) -or (Test-PathProtected $cNorm)) { continue }
            if (-not (Test-ConfirmedReleaseDirectory $cNorm)) { continue }
            $liveItem = Get-Item -LiteralPath $cNorm -Force -ErrorAction SilentlyContinue
            if (-not $liveItem -or ($liveItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
            if ($liveItem.Name -like 'web-only-*') {
              $wRecheck = Get-SafeSubtreeStats $cNorm
              if (-not $wRecheck.WalkComplete -or $wRecheck.HasBuildingMarker -or $wRecheck.MaxLastWriteTimeUtc -ge $webOnlyMinAgeUtc) {
                continue
              }
            }
            Remove-LiteralDirectoryTree $releasesRoot $cNorm
            $removedCount++
            $removedFiles += $c.Files
            $removedMB += $c.MB
          } catch {
            $errors += "$($c.Path): $($_.Exception.Message)"
          }
        }

        # Only prune tasks if active generation did not change under lock
        $sameActiveGen = (
          (-not $activeGenSel -and -not $liveSel) -or
          ($activeGenSel -and $liveSel -and $activeGenSel.Sha256 -ceq $liveSel.Sha256)
        )
        if ($sameActiveGen) {
          foreach ($t in $taskCandidates) {
            try {
              if ($t.TaskPath -cne '\') { continue }
              if ($liveKeepTasks.Contains([string]$t.TaskName)) { continue }
              $expectedRef = $obsoleteTaskRefsByName[[string]$t.TaskName]
              if (-not $expectedRef) { continue }
              if ($usingTaskFixture) {
                if ($t.OwnerMismatch -eq $true) { continue }
                if (-not $expectedRef.Sha256 -or -not $t.Sha256 -or ($t.Sha256 -cne [string]$expectedRef.Sha256)) { continue }
                $removedTaskRecords.Add([pscustomobject]@{ TaskPath = $t.TaskPath; TaskName = $t.TaskName })
              } else {
                # Re-verify owner, XML SHA-256, and live non-Running state directly via Scheduler COM/reference check
                $liveCom = $null
                try { $liveCom = (Get-WorkspaceScheduleFolder).GetTask("\$($t.TaskName)") } catch { continue }
                if (-not $liveCom -or $liveCom.State -eq 4) { continue }
                if (-not $expectedRef.Sha256) { continue }
                $refCheck = Get-WorkspaceTaskReference ([string]$t.TaskName) ([string]$expectedRef.Role)
                if (-not $refCheck.Exists -or $refCheck.Sha256 -cne [string]$expectedRef.Sha256) { continue }
                Unregister-ScheduledTask -TaskName $t.TaskName -TaskPath '\' -Confirm:$false -ErrorAction Stop
              }
              $removedTasks++
            } catch {
              $errors += "Task $($t.TaskName): $($_.Exception.Message)"
            }
          }
        }
      } finally {
        $genLease.Dispose()
      }
    }
  }
  if ($usingTaskFixture -and $env:AW_TEST_PRUNE_REMOVED_TASKS_JSON) {
    ConvertTo-Json -InputObject @($removedTaskRecords) -Depth 3 | Set-Content -LiteralPath $env:AW_TEST_PRUNE_REMOVED_TASKS_JSON -Encoding utf8
  }
}

# F. Backup retention policy (daily + weekly via scripts/backup.py --prune-only)
if (-not $SkipBackupRetention -and $cfg.backupRoot) {
  $backupPy = Join-Path $PSScriptRoot 'backup.py'
  if (Test-Path -LiteralPath $backupPy) {
    try {
      $bArgs = @('-B', '-X', 'utf8', $backupPy, '--config', $Config, '--prune-only')
      if (-not $Apply) { $bArgs += '--dry-run' }
      $bOut = & $python @bArgs 2>&1
      if ($LASTEXITCODE -eq 0 -and $bOut) {
        $backupRetentionResult = ($bOut | Select-Object -Last 1) | ConvertFrom-Json
      } else {
        $errors += "Backup retention exit $LASTEXITCODE`: $($bOut -join ' ')"
      }
    } catch {
      $errors += "Backup retention: $($_.Exception.Message)"
    }
  }
}

# G. Codex session hygiene (Part A: archive >$KeepWorkDays tails, Part B: compress idle >$KeepWorkDays active .jsonl -> .jsonl.zst)
# G164-R2-01: Refuse --apply unless cfg.userRoot is explicitly configured (absolute, reparse-free) so tests/misconfigs
# can NEVER accidentally fall back to os.path.expanduser('~') and touch the host user's real Codex profiles!
if (-not $SkipCodexHygiene) {
  $hygienePy = Join-Path $PSScriptRoot 'codex-session-hygiene.py'
  if (Test-Path -LiteralPath $hygienePy) {
    $explicitUserRoot = if ($cfg.PSObject.Properties['userRoot'] -and -not [string]::IsNullOrWhiteSpace([string]$cfg.userRoot)) {
      [string]$cfg.userRoot
    } else { '' }
    if ($Apply -and (-not $explicitUserRoot -or -not [IO.Path]::IsPathRooted($explicitUserRoot))) {
      $errors += "Codex hygiene refused under -Apply: explicit absolute userRoot is required in config.json"
    } else {
      try {
        if ($explicitUserRoot) { Assert-NoReparseInChain $explicitUserRoot 'userRoot' }
        $hArgs = @('-B', '-X', 'utf8', $hygienePy, '--config', $Config, '--keep-days', [string]$effectiveDays)
        if ($Apply) { $hArgs += '--apply' } else { $hArgs += '--dry-run' }
        $hOut = & $python @hArgs 2>&1
        if ($LASTEXITCODE -eq 0 -and $hOut) {
          $codexHygieneResult = ($hOut | Select-Object -Last 1) | ConvertFrom-Json
        } else {
          $errors += "Codex hygiene exit $LASTEXITCODE`: $($hOut -join ' ')"
        }
      } catch {
        $errors += "Codex hygiene: $($_.Exception.Message)"
      }
    }
  }
}

$byCategory = $candidates | Group-Object Category | ForEach-Object {
  [ordered]@{
    Category = $_.Name
    Items = $_.Count
    Files = ($_.Group | Measure-Object Files -Sum).Sum
    MB = [math]::Round((($_.Group | Measure-Object MB -Sum).Sum), 2)
  }
}

$freeAfterBytes = (Get-PSDrive -Name $driveRoot -ErrorAction SilentlyContinue).Free
$reclaimedDriveGB = if ($null -ne $freeBeforeBytes -and $null -ne $freeAfterBytes) {
  $val = [math]::Round(($freeAfterBytes - $freeBeforeBytes) / 1GB, 2)
  if ($val -eq 0) { 0.0 } else { $val }
} else { 0.0 }
$candidateFilesSum = if ($candidates.Count -gt 0) { [int64](($candidates | Measure-Object Files -Sum).Sum) } else { 0L }
$candidateMbSum = if ($candidates.Count -gt 0) { [math]::Round((($candidates | Measure-Object MB -Sum).Sum), 2) } else { 0.0 }

$sw.Stop()
[ordered]@{
  Mode = if ($Apply) { 'Applied' } else { 'DryRun' }
  ApplyManagedCleanup = [bool]$ApplyManagedCleanup
  InstallLockSkipped = $installLockSkipped
  QuickCheck = $scanJson.quickCheck
  CandidateItems = $candidates.Count
  CandidateFiles = $candidateFilesSum
  CandidateMB = $candidateMbSum
  CandidateGB = [math]::Round($candidateMbSum / 1024, 2)
  ByCategory = @($byCategory)
  ManagedSkipped = @($managedSkipped)
  WorkReviewCount = $workReviewItems.Count
  WorkReviewItems = @($workReviewItems)
  RemovedItems = $removedCount
  RemovedFiles = $removedFiles
  RemovedGB = [math]::Round($removedMB / 1024, 2)
  CandidateTasks = $taskCandidates.Count
  RemovedTasks = $removedTasks
  BackupRetention = $backupRetentionResult
  CodexHygiene = $codexHygieneResult
  ManagedCleanup = $managedCleanupResult
  DriveFreeBeforeGB = [math]::Round($freeBeforeBytes / 1GB, 2)
  DriveFreeAfterGB = [math]::Round($freeAfterBytes / 1GB, 2)
  ReclaimedDriveGB = $reclaimedDriveGB
  Errors = $errors
  ElapsedSeconds = [math]::Round($sw.Elapsed.TotalSeconds, 2)
} | ConvertTo-Json -Depth 5
