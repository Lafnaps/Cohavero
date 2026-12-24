import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import type {Config} from './config.ts';
import {
  assertNoReparseInChain,
  durableStorageIndexPath,
  loadValidatedStoragePaths,
  resolveLaneStorageProfile,
  validateDurableStorageIndex,
  resolveEffectiveEphemeralRoot,
  type DurableStorageIndex,
  type StorageAllocationRecord,
  type StoragePathsLoadResult,
} from './storage-routing.ts';

export type VaultFindingSeverity = 'info' | 'warn';
export type VaultFindingCategory =
  | 'suspect_extension'
  | 'large_non_doc'
  | 'advisory_large_doc'
  | 'raw_json'
  | 'extensionless';

export interface VaultHygieneFinding {
  relPath: string;
  ext: string;
  bytes: number;
  category: VaultFindingCategory;
  severity: VaultFindingSeverity;
}

export interface VaultProjectAggregate {
  bytes: number;
  files: number;
  warningsCount: number;
  topWarnings: VaultHygieneFinding[];
}

export interface VaultHygieneSummary {
  vaultRoot: string;
  scannedFiles: number;
  scannedDirs: number;
  scannedBytes: number;
  reparseSkipped: number;
  errors: number;
  truncated: boolean;
  warningsCount: number;
  infoCount: number;
  byCategory: Record<VaultFindingCategory, {count: number; bytes: number}>;
  topWarnings: VaultHygieneFinding[];
  topInfo: VaultHygieneFinding[];
  byProject?: Record<string, VaultProjectAggregate>;
}

export interface ZoneMetadataSummary {
  path: string;
  exists: boolean;
  files: number;
  dirs: number;
  bytes: number;
  reparseSkipped: number;
  errors: number;
  truncated: boolean;
}

export interface AttributedPathEntry {
  path: string;
  bytes: number;
  author: 'confirmed_allocation' | 'unknown';
  allocationId?: string;
  owner?: string;
  dataClass?: string;
  state?: string;
}

export interface HygieneDriftReport {
  version: 1;
  mode: 'observe_only_no_delete';
  capturedAtUtc: string;
  host: string;
  truncated: boolean;
  visitedObjects: number;
  storage: StoragePathsLoadResult;
  ephemeralScratch?: ReturnType<typeof resolveEffectiveEphemeralRoot>;
  zones: {
    userTemp: ZoneMetadataSummary;
    cTemp: ZoneMetadataSummary;
    workManagedMetaDirs: number;
    workUnmarkedDirs: number;
    cacheActiveRuns: number;
    cacheClosedRuns: number;
    cacheUncertainRuns: number;
    unconfirmedOrUnknownCount: number;
  };
  vaultGuard: VaultHygieneSummary | null;
  allocationsSummary: {
    ledgerEntries: number;
    activeRunTemps: number;
    closedRunTemps: number;
    uncertainRunTemps: number;
    openTaskWorks: number;
    closedTaskWorks: number;
    recentPaths: AttributedPathEntry[];
  };
  unattributedCacheSample: AttributedPathEntry[];
  elapsedMs: number;
}

interface UnifiedWalkBudget {
  maxVisited: number;
  visited: number;
  deadlineMs: number;
  truncated: boolean;
  opsSinceYield: number;
}

const SUSPECT_EXTENSIONS = new Set([
  '.zip', '.7z', '.zst', '.tar', '.gz', '.exe', '.msi', '.iso',
  '.sqlite', '.db', '.bin', '.dmp', '.log', '.tmp', '.bak', '.old',
]);

const LEGITIMATE_DOC_EXTENSIONS = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif', '.docx', '.xlsx', '.pptx',
]);

const SKIP_VAULT_DIRS = new Set(['.obsidian', '.trash', '.git']);

const ALLOWED_EXTENSIONLESS_NAMES = new Set([
  'license', 'makefile', 'dockerfile', '.gitignore', '.gitkeep', 'readme',
]);

const MAX_DRIFT_LOG_LINES = 50;
const MAX_DRIFT_LOG_BYTES = 2 * 1024 * 1024;
const LARGE_FILE_BYTES = 2 * 1024 * 1024;
const YIELD_EVERY_OPS = 64;
const DEFAULT_PERIODIC_DRIFT_MS = 6 * 60 * 60 * 1000;

const inFlightDriftByKey = new Map<string, Promise<HygieneDriftReport>>();

function normKey(p: string): string {
  const full = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function budgetExhausted(budget: UnifiedWalkBudget): boolean {
  if (budget.visited >= budget.maxVisited || Date.now() >= budget.deadlineMs) {
    budget.truncated = true;
    return true;
  }
  return false;
}

async function tickBudget(budget: UnifiedWalkBudget): Promise<boolean> {
  budget.visited++;
  budget.opsSinceYield++;
  if (budget.opsSinceYield >= YIELD_EVERY_OPS) {
    budget.opsSinceYield = 0;
    await yieldEventLoop();
  }
  return !budgetExhausted(budget);
}

function isAllowedVaultJson(relPath: string, fileName: string): boolean {
  const lowName = fileName.toLowerCase();
  if (lowName === 'project.json' || lowName === 'policy.json' || lowName === 'workspace-meta.json') {
    return true;
  }
  const normalizedRel = relPath.replace(/\\/g, '/').toLowerCase();
  return (
    normalizedRel.includes('/.cohavero/') ||
    normalizedRel.includes('/_harness/') ||
    normalizedRel.startsWith('_harness/')
  );
}

/**
 * G164-18 & G164-19: Async cooperatively-yielding bounded metadata scan (never follows reparse/junctions).
 */
export async function scanZoneMetadataBoundedAsync(
  targetPath: string,
  budget: UnifiedWalkBudget,
  options: {maxDepth?: number} = {},
): Promise<ZoneMetadataSummary> {
  const maxDepth = options.maxDepth ?? 4;
  const full = path.resolve(targetPath);

  try {
    assertNoReparseInChain(full);
  } catch {
    return {path: full, exists: true, files: 0, dirs: 0, bytes: 0, reparseSkipped: 1, errors: 1, truncated: false};
  }

  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(full);
  } catch {
    return {path: full, exists: false, files: 0, dirs: 0, bytes: 0, reparseSkipped: 0, errors: 0, truncated: false};
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      path: full,
      exists: true,
      files: rootStat.isFile() ? 1 : 0,
      dirs: 0,
      bytes: rootStat.isFile() ? rootStat.size : 0,
      reparseSkipped: rootStat.isSymbolicLink() ? 1 : 0,
      errors: 0,
      truncated: false,
    };
  }

  let files = 0;
  let dirs = 0;
  let bytes = 0;
  let reparseSkipped = 0;
  let errors = 0;
  let truncated = false;

  const stack: Array<{dir: string; depth: number}> = [{dir: full, depth: 0}];
  while (stack.length > 0) {
    if (budgetExhausted(budget)) {
      truncated = true;
      break;
    }
    const cur = stack.pop()!;
    let dirHandle: fs.Dir;
    try {
      dirHandle = await fs.promises.opendir(cur.dir);
    } catch {
      errors++;
      continue;
    }
    try {
      for await (const entry of dirHandle) {
        if (!(await tickBudget(budget))) {
          truncated = true;
          break;
        }
        const entryPath = path.join(cur.dir, entry.name);
        try {
          const st = await fs.promises.lstat(entryPath);
          if (st.isSymbolicLink()) {
            reparseSkipped++;
            continue;
          }
          if (st.isDirectory()) {
            dirs++;
            if (cur.depth < maxDepth) {
              stack.push({dir: entryPath, depth: cur.depth + 1});
            }
          } else if (st.isFile()) {
            files++;
            bytes += st.size;
          }
        } catch {
          errors++;
        }
      }
    } catch {
      errors++;
    }
  }

  return {path: full, exists: true, files, dirs, bytes, reparseSkipped, errors, truncated};
}

/**
 * G164-18 & G164-19: Async advisory-only Vault hygiene scanner (vaultGuard).
 * Validates root + ancestor chain against reparse/junctions BEFORE scanning,
 * yields cooperatively to the event loop, counts both files and dirs against unified budget,
 * and never reads file contents.
 */
export async function scanVaultHygieneAsync(
  vaultRoot: string,
  options: {
    maxDepth?: number;
    maxEntries?: number;
    timeoutMs?: number;
    topLimit?: number;
    budget?: UnifiedWalkBudget;
    rootIsProjectsDir?: boolean;
  } = {},
): Promise<VaultHygieneSummary> {
  const maxDepth = options.maxDepth ?? 8;
  const topLimit = options.topLimit ?? 25;
  const root = path.resolve(vaultRoot);
  const budget: UnifiedWalkBudget = options.budget ?? {
    maxVisited: options.maxEntries ?? 40_000,
    visited: 0,
    deadlineMs: Date.now() + (options.timeoutMs ?? 5_000),
    truncated: false,
    opsSinceYield: 0,
  };

  const byCategory: Record<VaultFindingCategory, {count: number; bytes: number}> = {
    suspect_extension: {count: 0, bytes: 0},
    large_non_doc: {count: 0, bytes: 0},
    advisory_large_doc: {count: 0, bytes: 0},
    raw_json: {count: 0, bytes: 0},
    extensionless: {count: 0, bytes: 0},
  };

  let scannedFiles = 0;
  let scannedDirs = 0;
  let scannedBytes = 0;
  let reparseSkipped = 0;
  let errors = 0;
  let truncated = false;
  const warnings: VaultHygieneFinding[] = [];
  const infos: VaultHygieneFinding[] = [];
  const byProjectMap = new Map<string, VaultProjectAggregate>();
  const projectKeyForRelPath = (relPath: string): string | null => {
    const segs = relPath.split(/[\\/]+/).filter(Boolean);
    if (segs.length === 0) return null;
    if (segs[0].toLowerCase() === 'projects' && segs.length >= 2) {
      return segs[1];
    }
    if (options.rootIsProjectsDir && segs.length >= 1 && !segs[0].startsWith('_')) {
      return segs[0];
    }
    return null;
  };
  const ensureProjectAgg = (dirName: string): VaultProjectAggregate => {
    let agg = byProjectMap.get(dirName);
    if (!agg) {
      agg = {bytes: 0, files: 0, warningsCount: 0, topWarnings: []};
      byProjectMap.set(dirName, agg);
    }
    return agg;
  };

  // G164-18: Verify vaultRoot AND every ancestor has NO reparse/junction BEFORE traversal!
  try {
    assertNoReparseInChain(root);
  } catch {
    return {
      vaultRoot: root,
      scannedFiles: 0,
      scannedDirs: 0,
      scannedBytes: 0,
      reparseSkipped: 1,
      errors: 1,
      truncated: false,
      warningsCount: 0,
      infoCount: 0,
      byCategory,
      topWarnings: [],
      topInfo: [],
      byProject: {},
    };
  }

  let rootStat: fs.Stats | null = null;
  try {
    rootStat = await fs.promises.lstat(root);
  } catch {
    rootStat = null;
  }

  if (rootStat && !rootStat.isSymbolicLink() && rootStat.isDirectory()) {
    const stack: Array<{dir: string; depth: number}> = [{dir: root, depth: 0}];
    while (stack.length > 0) {
      if (budgetExhausted(budget)) {
        truncated = true;
        break;
      }
      const cur = stack.pop()!;
      let dirHandle: fs.Dir;
      try {
        dirHandle = await fs.promises.opendir(cur.dir);
      } catch {
        errors++;
        continue;
      }
      try {
        for await (const entry of dirHandle) {
          if (!(await tickBudget(budget))) {
            truncated = true;
            break;
          }
          const full = path.join(cur.dir, entry.name);
          try {
            const st = await fs.promises.lstat(full);
            if (st.isSymbolicLink()) {
              reparseSkipped++;
              continue;
            }
            if (st.isDirectory()) {
              scannedDirs++;
              if (!SKIP_VAULT_DIRS.has(entry.name.toLowerCase()) && cur.depth < maxDepth) {
                stack.push({dir: full, depth: cur.depth + 1});
              }
              continue;
            }
            if (!st.isFile()) continue;
            scannedFiles++;
            scannedBytes += st.size;

            const relPath = path.relative(root, full);
            const projDir = projectKeyForRelPath(relPath);
            const projAgg = projDir ? ensureProjectAgg(projDir) : null;
            if (projAgg) {
              projAgg.files++;
              projAgg.bytes += st.size;
            }
            const ext = path.extname(entry.name).toLowerCase();
            let finding: VaultHygieneFinding | null = null;

            if (SUSPECT_EXTENSIONS.has(ext)) {
              finding = {relPath, ext, bytes: st.size, category: 'suspect_extension', severity: 'warn'};
            } else if (ext === '.json' && !isAllowedVaultJson(relPath, entry.name)) {
              finding = {relPath, ext, bytes: st.size, category: 'raw_json', severity: 'warn'};
            } else if (ext === '' && !ALLOWED_EXTENSIONLESS_NAMES.has(entry.name.toLowerCase())) {
              finding = {relPath, ext, bytes: st.size, category: 'extensionless', severity: 'warn'};
            } else if (st.size >= LARGE_FILE_BYTES) {
              if (LEGITIMATE_DOC_EXTENSIONS.has(ext)) {
                finding = {relPath, ext, bytes: st.size, category: 'advisory_large_doc', severity: 'info'};
              } else {
                finding = {relPath, ext, bytes: st.size, category: 'large_non_doc', severity: 'warn'};
              }
            }

            if (finding) {
              byCategory[finding.category].count++;
              byCategory[finding.category].bytes += st.size;
              if (finding.severity === 'warn') {
                if (warnings.length < 2_000) warnings.push(finding);
                if (projAgg) {
                  projAgg.warningsCount++;
                  if (projAgg.topWarnings.length < 40) projAgg.topWarnings.push(finding);
                }
              } else {
                if (infos.length < 2_000) infos.push(finding);
              }
            }
          } catch {
            errors++;
          }
        }
      } catch {
        errors++;
      }
    }
  }

  warnings.sort((a, b) => b.bytes - a.bytes);
  infos.sort((a, b) => b.bytes - a.bytes);
  const byProject: Record<string, VaultProjectAggregate> = {};
  for (const [dirName, agg] of byProjectMap.entries()) {
    agg.topWarnings.sort((a, b) => b.bytes - a.bytes);
    byProject[dirName] = {
      bytes: agg.bytes,
      files: agg.files,
      warningsCount: agg.warningsCount,
      topWarnings: agg.topWarnings.slice(0, topLimit),
    };
  }

  return {
    vaultRoot: root,
    scannedFiles,
    scannedDirs,
    scannedBytes,
    reparseSkipped,
    errors,
    truncated,
    warningsCount:
      byCategory.suspect_extension.count +
      byCategory.large_non_doc.count +
      byCategory.raw_json.count +
      byCategory.extensionless.count,
    infoCount: byCategory.advisory_large_doc.count,
    byCategory,
    topWarnings: warnings.slice(0, topLimit),
    topInfo: infos.slice(0, topLimit),
    byProject,
  };
}

/**
 * G164-18 & G164-19: Metadata-only bounded inspection of Work & Cache roots.
 * Uses confirmed manager index records for run states (NEVER reads arbitrary workspace-meta.json on disk!),
 * checks every fixed component (_runs, meta) with lstat before traversing, and counts unconfirmed/broken items separately.
 */
async function summarizeStorageMetaCountsAsync(
  workRoot: string,
  cacheRoot: string,
  confirmedByPath: Map<string, StorageAllocationRecord>,
  budget: UnifiedWalkBudget,
): Promise<{
  workManagedMetaDirs: number;
  workUnmarkedDirs: number;
  cacheActiveRuns: number;
  cacheClosedRuns: number;
  cacheUncertainRuns: number;
  unconfirmedOrUnknownCount: number;
  unattributedCacheSample: AttributedPathEntry[];
}> {
  let workManagedMetaDirs = 0;
  let workUnmarkedDirs = 0;
  let cacheActiveRuns = 0;
  let cacheClosedRuns = 0;
  let cacheUncertainRuns = 0;
  let unconfirmedOrUnknownCount = 0;
  const unattributedCacheSample: AttributedPathEntry[] = [];

  // 1. Metadata-only bounded scan of Work/<project>/<task>
  try {
    assertNoReparseInChain(workRoot);
    const workDir = await fs.promises.opendir(workRoot);
    for await (const projEntry of workDir) {
      if (!(await tickBudget(budget))) break;
      const projPath = path.join(workRoot, projEntry.name);
      try {
        const pStat = await fs.promises.lstat(projPath);
        if (pStat.isSymbolicLink() || !pStat.isDirectory()) continue;
        const projDir = await fs.promises.opendir(projPath);
        for await (const taskEntry of projDir) {
          if (!(await tickBudget(budget))) break;
          const taskPath = path.join(projPath, taskEntry.name);
          try {
            const tStat = await fs.promises.lstat(taskPath);
            if (tStat.isSymbolicLink() || !tStat.isDirectory()) continue;
            const metaPath = path.join(taskPath, 'workspace-meta.json');
            let hasValidMetaFile = false;
            try {
              const mStat = await fs.promises.lstat(metaPath);
              hasValidMetaFile = mStat.isFile() && !mStat.isSymbolicLink();
            } catch {}
            if (hasValidMetaFile && confirmedByPath.has(normKey(taskPath))) {
              workManagedMetaDirs++;
            } else if (hasValidMetaFile) {
              unconfirmedOrUnknownCount++;
            } else {
              workUnmarkedDirs++;
            }
          } catch {}
        }
      } catch {}
    }
  } catch {}

  // 2. Metadata-only bounded scan of Cache/<project>/_runs and top-level unmanaged entries
  try {
    assertNoReparseInChain(cacheRoot);
    const cacheDir = await fs.promises.opendir(cacheRoot);
    for await (const projEntry of cacheDir) {
      if (!(await tickBudget(budget))) break;
      const projPath = path.join(cacheRoot, projEntry.name);
      try {
        const pStat = await fs.promises.lstat(projPath);
        if (pStat.isSymbolicLink() || !pStat.isDirectory()) continue;

        // Check _runs via lstat BEFORE traversing (G164-18)
        const runsRoot = path.join(projPath, '_runs');
        let runsStat: fs.Stats | null = null;
        try {
          runsStat = await fs.promises.lstat(runsRoot);
        } catch {}
        if (runsStat?.isSymbolicLink()) {
          unconfirmedOrUnknownCount++;
        } else if (runsStat?.isDirectory()) {
          const runsHandle = await fs.promises.opendir(runsRoot);
          for await (const laneEntry of runsHandle) {
            if (!(await tickBudget(budget))) break;
            const lanePath = path.join(runsRoot, laneEntry.name);
            try {
              const lStat = await fs.promises.lstat(lanePath);
              if (lStat.isSymbolicLink()) {
                unconfirmedOrUnknownCount++;
                continue;
              }
              if (!lStat.isDirectory()) continue;
              const laneHandle = await fs.promises.opendir(lanePath);
              for await (const runEntry of laneHandle) {
                if (!(await tickBudget(budget))) break;
                const runPath = path.join(lanePath, runEntry.name);
                try {
                  const rStat = await fs.promises.lstat(runPath);
                  if (rStat.isSymbolicLink() || !rStat.isDirectory()) {
                    unconfirmedOrUnknownCount++;
                    continue;
                  }
                  const metaPath = path.join(runPath, 'workspace-meta.json');
                  let metaStat: fs.Stats | null = null;
                  try {
                    metaStat = await fs.promises.lstat(metaPath);
                  } catch {}
                  // G164-18: Never read arbitrary file content; use confirmed manager index + metadata-only check
                  const confirmed = confirmedByPath.get(normKey(runPath));
                  if (!confirmed || !metaStat || metaStat.isSymbolicLink() || !metaStat.isFile()) {
                    unconfirmedOrUnknownCount++;
                  } else if (confirmed.state === 'active') {
                    cacheActiveRuns++;
                  } else if (confirmed.state === 'uncertain_reconcile') {
                    cacheUncertainRuns++;
                  } else {
                    cacheClosedRuns++;
                  }
                } catch {
                  unconfirmedOrUnknownCount++;
                }
              }
            } catch {
              unconfirmedOrUnknownCount++;
            }
          }
        }

        // Sample unmanaged top-level entries without ever inventing author attribution
        if (unattributedCacheSample.length < 20) {
          const projHandle = await fs.promises.opendir(projPath);
          for await (const child of projHandle) {
            if (unattributedCacheSample.length >= 20 || !(await tickBudget(budget))) break;
            if (child.name.startsWith('_')) continue;
            const full = path.join(projPath, child.name);
            if (!confirmedByPath.has(normKey(full))) {
              let sz = 0;
              try {
                const st = await fs.promises.lstat(full);
                if (!st.isSymbolicLink() && st.isFile()) sz = st.size;
              } catch {}
              unattributedCacheSample.push({path: full, bytes: sz, author: 'unknown'});
            }
          }
        }
      } catch {}
    }
  } catch {}

  return {
    workManagedMetaDirs,
    workUnmarkedDirs,
    cacheActiveRuns,
    cacheClosedRuns,
    cacheUncertainRuns,
    unconfirmedOrUnknownCount,
    unattributedCacheSample,
  };
}

function appendBoundedDriftLog(cfg: Pick<Config, 'runtime'>, report: HygieneDriftReport): void {
  try {
    const file = path.join(path.resolve(cfg.runtime), 'hygiene-drift.jsonl');
    assertNoReparseInChain(file);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const compactRecord = {
      capturedAtUtc: report.capturedAtUtc,
      host: report.host,
      truncated: report.truncated,
      visitedObjects: report.visitedObjects,
      storageOk: report.storage.ok,
      zones: report.zones,
      vaultWarnings: report.vaultGuard?.warningsCount ?? null,
      vaultInfo: report.vaultGuard?.infoCount ?? null,
      allocations: {
        ledgerEntries: report.allocationsSummary.ledgerEntries,
        activeRunTemps: report.allocationsSummary.activeRunTemps,
        closedRunTemps: report.allocationsSummary.closedRunTemps,
        uncertainRunTemps: report.allocationsSummary.uncertainRunTemps,
        openTaskWorks: report.allocationsSummary.openTaskWorks,
        closedTaskWorks: report.allocationsSummary.closedTaskWorks,
      },
      elapsedMs: report.elapsedMs,
    };
    const existing = fs.existsSync(file)
      ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
      : [];
    existing.push(JSON.stringify(compactRecord));
    let trimmed = existing.slice(-MAX_DRIFT_LOG_LINES);
    while (trimmed.length > 1 && Buffer.byteLength(trimmed.join('\n') + '\n') > MAX_DRIFT_LOG_BYTES) {
      trimmed = trimmed.slice(1);
    }
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, trimmed.join('\n') + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch {}
}

/**
 * G164-R2-15: Async, bounded, cooperatively-yielding storage-index.json reader so large index histories
 * never block the HTTP event loop or delay Stop processing.
 */
async function readDurableStorageIndexAsync(
  cfg: Pick<Config, 'runtime'>,
  budget: UnifiedWalkBudget,
): Promise<{records: StorageAllocationRecord[]; corrupt: boolean}> {
  const file = durableStorageIndexPath(cfg);
  try {
    assertNoReparseInChain(file);
  } catch {
    return {records: [], corrupt: true};
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(file);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return {records: [], corrupt: false};
    return {records: [], corrupt: true};
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return {records: [], corrupt: true};
  // Safety bound on single index read (16 MiB)
  if (stat.size > 16 * 1024 * 1024) {
    budget.truncated = true;
    return {records: [], corrupt: true};
  }
  await yieldEventLoop();
  let raw: string;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch {
    return {records: [], corrupt: true};
  }
  await yieldEventLoop();
  let index: DurableStorageIndex;
  try {
    index = validateDurableStorageIndex(JSON.parse(raw), file);
  } catch {
    return {records: [], corrupt: true};
  }
  const all = Object.values(index.allocations);
  const out: StorageAllocationRecord[] = [];
  for (const rec of all) {
    if (!(await tickBudget(budget))) {
      break;
    }
    out.push(rec);
  }
  return {records: out, corrupt: false};
}

/**
 * G164-19 & G164-R2-15: Non-blocking async drift report with single unified budget & single-flight deduplication.
 * Safe to invoke from HTTP GET without blocking Stop or concurrent requests.
 */
export async function collectHygieneDriftReportAsync(
  cfg: Config,
  options: {
    hostNameOverride?: string;
    allowCustomRoots?: boolean;
    includeVaultScan?: boolean;
    persistLog?: boolean;
    userTempDir?: string;
    cTempDir?: string;
    maxVisited?: number;
    timeoutMs?: number;
  } = {},
): Promise<HygieneDriftReport> {
  const dedupKey = `${path.resolve(cfg.runtime)}|v=${options.includeVaultScan !== false ? 1 : 0}|p=${options.persistLog ? 1 : 0}|h=${options.hostNameOverride || ''}`;
  const existing = inFlightDriftByKey.get(dedupKey);
  if (existing) return existing;

  const task = (async () => {
    const start = Date.now();
    const budget: UnifiedWalkBudget = {
      maxVisited: options.maxVisited ?? 50_000,
      visited: 0,
      deadlineMs: start + (options.timeoutMs ?? 6_000),
      truncated: false,
      opsSinceYield: 0,
    };

    const storage = loadValidatedStoragePaths(cfg, {
      hostNameOverride: options.hostNameOverride,
      allowCustomRoots: options.allowCustomRoots,
    });

    const {records: latestRecords, corrupt: indexCorrupt} = await readDurableStorageIndexAsync(cfg, budget);
    const confirmedByPath = new Map<string, StorageAllocationRecord>();
    let activeRunTemps = 0;
    let closedRunTemps = 0;
    let uncertainRunTemps = 0;
    let openTaskWorks = 0;
    let closedTaskWorks = 0;
    for (const rec of latestRecords) {
      confirmedByPath.set(normKey(rec.path), rec);
      if (rec.dataClass === 'cache_run_temp') {
        if (rec.state === 'active') activeRunTemps++;
        else if (rec.state === 'uncertain_reconcile') uncertainRunTemps++;
        else if (rec.state === 'closed' || rec.state === 'closed_error') closedRunTemps++;
      } else if (rec.dataClass === 'task_work') {
        if (rec.state === 'open') openTaskWorks++;
        else if (rec.state === 'closed') closedTaskWorks++;
      }
      budget.opsSinceYield++;
      if (budget.opsSinceYield >= YIELD_EVERY_OPS) {
        budget.opsSinceYield = 0;
        await yieldEventLoop();
      }
    }

    const userTempPath =
      options.userTempDir ||
      (process.platform === 'win32' && process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, 'Temp')
        : os.tmpdir());
    const cTempPath =
      options.cTempDir || (process.platform === 'win32' ? 'C:\\Temp' : path.join(os.tmpdir(), 'nonexistent-c-temp'));

    const userTemp = await scanZoneMetadataBoundedAsync(userTempPath, budget, {maxDepth: 3});
    const cTemp = await scanZoneMetadataBoundedAsync(cTempPath, budget, {maxDepth: 3});

    const metaCounts = storage.ok
      ? await summarizeStorageMetaCountsAsync(storage.paths.work, storage.paths.cache, confirmedByPath, budget)
      : {
          workManagedMetaDirs: 0,
          workUnmarkedDirs: 0,
          cacheActiveRuns: 0,
          cacheClosedRuns: 0,
          cacheUncertainRuns: 0,
          unconfirmedOrUnknownCount: 0,
          unattributedCacheSample: [],
        };

    const vaultGuard =
      options.includeVaultScan !== false && storage.ok
        ? await scanVaultHygieneAsync(storage.paths.knowledge, {budget})
        : null;

    const recentPaths: AttributedPathEntry[] = latestRecords.slice(-20).map((r) => ({
      path: r.path,
      bytes: 0,
      author: 'confirmed_allocation',
      allocationId: r.allocationId,
      owner: `${r.projectKey}/${r.laneKey}`,
      dataClass: r.dataClass,
      state: r.state,
    }));

    const report: HygieneDriftReport = {
      version: 1,
      mode: 'observe_only_no_delete',
      capturedAtUtc: new Date().toISOString(),
      host: (options.hostNameOverride || os.hostname()).trim().toUpperCase(),
      truncated: budget.truncated,
      visitedObjects: budget.visited,
      storage,
      ephemeralScratch: storage.ok ? resolveEffectiveEphemeralRoot(storage.paths, {ensureDir: false}) : undefined,
      zones: {
        userTemp,
        cTemp,
        workManagedMetaDirs: metaCounts.workManagedMetaDirs,
        workUnmarkedDirs: metaCounts.workUnmarkedDirs,
        cacheActiveRuns: metaCounts.cacheActiveRuns,
        cacheClosedRuns: metaCounts.cacheClosedRuns,
        cacheUncertainRuns: metaCounts.cacheUncertainRuns,
        unconfirmedOrUnknownCount: metaCounts.unconfirmedOrUnknownCount + (indexCorrupt ? 1 : 0),
      },
      vaultGuard,
      allocationsSummary: {
        ledgerEntries: latestRecords.length,
        activeRunTemps,
        closedRunTemps,
        uncertainRunTemps,
        openTaskWorks,
        closedTaskWorks,
        recentPaths,
      },
      unattributedCacheSample: metaCounts.unattributedCacheSample,
      elapsedMs: Date.now() - start,
    };

    if (options.persistLog === true) {
      appendBoundedDriftLog(cfg, report);
    }
    return report;
  })();

  inFlightDriftByKey.set(dedupKey, task);
  try {
    return await task;
  } finally {
    if (inFlightDriftByKey.get(dedupKey) === task) {
      inFlightDriftByKey.delete(dedupKey);
    }
  }
}

/**
 * G164-20: Periodic observe-only drift snapshot recorder (kept strictly separate from read-only GET).
 * Never deletes user files; appends bounded summary to <cfg.runtime>/hygiene-drift.jsonl.
 */
export function startHygieneDriftObserver(
  cfg: Config,
  options: {intervalMs?: number; isShuttingDown?: () => boolean; allowCustomRoots?: boolean} = {},
): {stop(): void; triggerNow(): Promise<HygieneDriftReport | null>} {
  let stopped = false;
  const triggerNow = async (): Promise<HygieneDriftReport | null> => {
    if (stopped || options.isShuttingDown?.()) return null;
    try {
      return await collectHygieneDriftReportAsync(cfg, {
        includeVaultScan: true,
        persistLog: true,
        allowCustomRoots: options.allowCustomRoots,
      });
    } catch {
      return null;
    }
  };
  let timer: ReturnType<typeof setInterval> | null = null;
  if (!cfg.testMode) {
    const intervalMs = Math.max(60_000, options.intervalMs ?? DEFAULT_PERIODIC_DRIFT_MS);
    timer = setInterval(() => {
      void triggerNow();
    }, intervalMs);
    timer.unref?.();
  }
  return {
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    triggerNow,
  };
}

export function summarizeEntityStorageProfiles(
  entries: Array<string | {entity: string; id?: string; project?: string}>,
  policy?: import('./storage-routing.ts').StoragePolicyDocument | null,
) {
  const profiles = entries.map((entry) =>
    typeof entry === 'string'
      ? resolveLaneStorageProfile(entry, {policy})
      : resolveLaneStorageProfile(entry.entity, {
          entityId: entry.id,
          projectId: entry.project,
          policy,
        }),
  );
  return {
    total: profiles.length,
    system: profiles.filter((p) => p.tier === 'system').map((p) => p.entity),
    standardScoped: profiles.filter((p) => p.tier === 'standard_scoped').map((p) => p.entity),
    standardCount: profiles.filter((p) => p.tier === 'standard').length,
    allowPermanentCount: profiles.filter((p) => p.allowPermanentScheduledTasks).length,
  };
}
