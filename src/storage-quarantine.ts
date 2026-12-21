import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import type {Config} from './config.ts';
import {
  assertNoReparseInChain,
  compactProjectCacheSegment,
  isValidSingleStorageSegment,
  isWithinStorageRoot,
  loadValidatedStoragePaths,
  mutateDurableStorageIndex,
  readDurableStorageIndexStrict,
  type StorageAllocationRecord,
  type ValidatedStoragePaths,
} from './storage-routing.ts';

export const DEFAULT_MIN_CLOSED_AGE_DAYS = 7;
export const DEFAULT_QUARANTINE_TTL_DAYS = 14;
export const DEFAULT_MAX_QUARANTINE_BYTES = 100 * 1024 * 1024 * 1024; // 100 GiB
export const QUARANTINE_DIR_NAME = '_quarantine';

const FULL_HASH_MAX_FILES = 2_000;
const FULL_HASH_MAX_BYTES = 256 * 1024 * 1024;
const SAMPLE_HASH_MAX_FILES = 64;
const SAMPLE_HASH_MAX_BYTES = 64 * 1024 * 1024;
const MAX_QUARANTINE_WALK_ENTRIES = 1_000_000;
const YIELD_EVERY_OPS = 64;
const MAX_JOURNAL_LINES = 2_000;
const MAX_JOURNAL_BYTES = 2 * 1024 * 1024;
const STALE_LOCK_MS = 10_000;

export interface QuarantineFileHash {
  relPath: string;
  bytes: number;
  sha256: string;
}

export interface QuarantineManifestEntry {
  version: 1;
  quarantineId: string;
  allocationId: string;
  host: string;
  projectId: string;
  projectKey: string;
  laneKey: string;
  entityId: string;
  conversationId: string;
  runId: string;
  dataClass: 'cache_run_temp' | 'cache_task_scratch';
  originalPath: string;
  originalState: 'closed' | 'closed_error';
  originalClosedAtUtc: string;
  quarantinedPath: string;
  quarantinedAtUtc: string;
  expiresAtUtc: string;
  files: number;
  dirs: number;
  bytes: number;
  maxActivityUtc: string;
  verificationMode: 'full_sha256' | 'sampled_sha256_plus_tree';
  treeSha256: string;
  fileHashes: QuarantineFileHash[];
}

export interface QuarantineIndexFile {
  version: 1;
  updatedAtUtc: string;
  items: Record<string, QuarantineManifestEntry>;
}

export interface QuarantineCandidate {
  allocationId: string;
  projectId: string;
  projectKey: string;
  laneKey: string;
  entityId: string;
  conversationId: string;
  runId: string;
  dataClass: 'cache_run_temp' | 'cache_task_scratch';
  path: string;
  state: StorageAllocationRecord['state'];
  createdAtUtc: string;
  closedAtUtc: string | null;
  maxActivityUtc: string | null;
  ageDays: number | null;
  files: number;
  dirs: number;
  bytes: number;
  eligible: boolean;
  blockedReason?: string;
}

export interface QuarantineBarriers {
  activeRunIds?: ReadonlySet<string>;
  activePaths?: ReadonlySet<string>;
  activeWorkIds?: ReadonlySet<string>;
  activeConversationIds?: ReadonlySet<string>;
  shouldStop?: () => boolean;
}

export interface QuarantinePolicyOptions {
  now?: number;
  minClosedAgeDays?: number;
  quarantineTtlDays?: number;
  maxQuarantineBytes?: number;
  hostNameOverride?: string;
  allowCustomRoots?: boolean;
  projectKey?: string;
  allocationIds?: readonly string[];
  barriers?: QuarantineBarriers;
}

export interface QuarantinePlanResult {
  ok: true;
  mode: 'dry_run';
  host: string;
  quarantineRoot: string;
  minClosedAgeDays: number;
  quarantineTtlDays: number;
  maxQuarantineBytes: number;
  currentQuarantineBytes: number;
  currentQuarantineCount: number;
  budgetRemainingBytes: number;
  eligibleCount: number;
  eligibleBytes: number;
  blockedCount: number;
  candidates: QuarantineCandidate[];
  stoppedEarly: boolean;
}

export interface QuarantineApplyResult {
  ok: true;
  host: string;
  quarantineRoot: string;
  quarantined: Array<{
    quarantineId: string;
    allocationId: string;
    projectKey: string;
    laneKey: string;
    originalPath: string;
    quarantinedPath: string;
    files: number;
    bytes: number;
    expiresAtUtc: string;
    verificationMode: QuarantineManifestEntry['verificationMode'];
    treeSha256: string;
  }>;
  skipped: Array<{allocationId: string; path: string; reason: string}>;
  errors: Array<{allocationId: string; path: string; error: string}>;
  stoppedEarly: boolean;
  totalQuarantinedBytes: number;
  currentQuarantineBytes: number;
  maxQuarantineBytes: number;
}

export interface QuarantineRestoreResult {
  ok: true;
  quarantineId: string;
  allocationId: string;
  projectKey: string;
  restoredPath: string;
  files: number;
  bytes: number;
  verifiedFileHashes: number;
  treeSha256: string;
  restoredAtUtc: string;
}

export interface QuarantinePurgeResult {
  ok: true;
  purged: Array<{
    quarantineId: string;
    allocationId: string;
    projectKey: string;
    bytes: number;
    files: number;
    purgedAtUtc: string;
  }>;
  skipped: Array<{quarantineId: string; reason: string}>;
  errors: Array<{quarantineId: string; error: string}>;
  stoppedEarly: boolean;
  freedBytes: number;
}

export interface QuarantineListItem {
  quarantineId: string;
  allocationId: string;
  projectId: string;
  projectKey: string;
  laneKey: string;
  conversationId: string;
  runId: string;
  dataClass: 'cache_run_temp' | 'cache_task_scratch';
  originalPath: string;
  quarantinedPath: string;
  quarantinedAtUtc: string;
  expiresAtUtc: string;
  expired: boolean;
  files: number;
  bytes: number;
  verificationMode: QuarantineManifestEntry['verificationMode'];
  treeSha256: string;
  payloadExists: boolean;
}

export interface QuarantineStatusSummary {
  quarantineRoot: string;
  minClosedAgeDays: number;
  quarantineTtlDays: number;
  maxQuarantineBytes: number;
  usedBytes: number;
  itemCount: number;
  expiredCount: number;
  expiredBytes: number;
  items: QuarantineListItem[];
}

function normPath(p: string): string {
  const full = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function yieldLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function atomicWriteJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function quarantineLockPath(cfg: Pick<Config, 'runtime'>): string {
  return path.join(cfg.runtime, 'state', 'storage-quarantine.lock');
}

function quarantineJournalPath(cfg: Pick<Config, 'runtime'>): string {
  return path.join(cfg.runtime, 'state', 'quarantine-journal.jsonl');
}

export function quarantineRootForStorage(storage: Pick<ValidatedStoragePaths, 'cache'>): string {
  return path.join(storage.cache, QUARANTINE_DIR_NAME);
}

function quarantineIndexPath(quarantineRoot: string): string {
  return path.join(quarantineRoot, 'quarantine-index.json');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err?.code === 'ESRCH') return false;
    return true;
  }
}

function queryLiveProcessStartMs(pid: number): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() }`,
        ],
        {encoding: 'utf8', timeout: 2500, windowsHide: true},
      ).trim();
      const ms = Number(out);
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Fail-closed check for whether a recorded child process may still be alive.
 * Dead PID (ESRCH) -> false. Live PID with matching start time OR unverifiable identity -> true.
 */
export function isRecordedChildPossiblyAlive(
  rec: Pick<StorageAllocationRecord, 'childPid' | 'childIdentityStatus' | 'childStartUtc'>,
): boolean {
  const pid = rec.childPid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  if (!isPidAlive(pid)) return false;
  if (rec.childIdentityStatus !== 'observed' || !rec.childStartUtc) {
    return true;
  }
  const expectedMs = Date.parse(rec.childStartUtc);
  if (!Number.isFinite(expectedMs)) return true;
  const liveStartMs = queryLiveProcessStartMs(pid);
  if (liveStartMs === null) {
    // Cannot disprove PID match -> fail closed.
    return true;
  }
  // Same process if OS start time is within 10 seconds of recorded start time.
  return Math.abs(liveStartMs - expectedMs) <= 10_000;
}

async function withQuarantineLock<T>(
  cfg: Pick<Config, 'runtime'>,
  fn: () => Promise<T>,
): Promise<T> {
  const lockFile = quarantineLockPath(cfg);
  fs.mkdirSync(path.dirname(lockFile), {recursive: true});
  assertNoReparseInChain(lockFile);
  const token = randomBytes(8).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    createdAtUtc: new Date().toISOString(),
  });

  const tryAcquire = (): boolean => {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeSync(fd, payload, 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      return false;
    }
  };

  let acquired = tryAcquire();
  if (!acquired) {
    // Recover stale lock ONLY if lock is older than STALE_LOCK_MS and owning PID is confirmed dead.
    try {
      const st = fs.lstatSync(lockFile);
      if (!st.isSymbolicLink() && Date.now() - st.mtimeMs >= STALE_LOCK_MS) {
        const raw = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        const ownerPid = Number(raw?.pid);
        if (Number.isSafeInteger(ownerPid) && ownerPid > 0 && !isPidAlive(ownerPid)) {
          fs.unlinkSync(lockFile);
          acquired = tryAcquire();
        }
      }
    } catch {}
  }

  if (!acquired) {
    throw Object.assign(new Error('Another storage quarantine operation is already running.'), {
      status: 409,
      code: 'QUARANTINE_BUSY',
    });
  }

  try {
    return await fn();
  } finally {
    try {
      const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      if (cur?.token === token) fs.unlinkSync(lockFile);
    } catch {}
  }
}

function appendQuarantineJournal(cfg: Pick<Config, 'runtime'>, entry: Record<string, unknown>): void {
  try {
    const file = quarantineJournalPath(cfg);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    assertNoReparseInChain(file);
    const line = JSON.stringify(entry) + '\n';
    let needCompact = false;
    try {
      const st = fs.statSync(file);
      if (st.size + Buffer.byteLength(line) > MAX_JOURNAL_BYTES) needCompact = true;
    } catch {}
    if (needCompact) {
      const existing = fs.existsSync(file)
        ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
        : [];
      const trimmed = existing.slice(-(MAX_JOURNAL_LINES - 1));
      trimmed.push(JSON.stringify(entry));
      const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, trimmed.join('\n') + '\n', 'utf8');
      fs.renameSync(tmp, file);
    } else {
      fs.appendFileSync(file, line, 'utf8');
    }
  } catch {}
}

function readQuarantineIndex(quarantineRoot: string): QuarantineIndexFile {
  const empty: QuarantineIndexFile = {version: 1, updatedAtUtc: new Date().toISOString(), items: {}};
  const file = quarantineIndexPath(quarantineRoot);
  if (!fs.existsSync(file)) return empty;
  assertNoReparseInChain(file);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !parsed.items || typeof parsed.items !== 'object') {
    throw Object.assign(new Error(`Corrupt quarantine index: ${file}`), {
      status: 500,
      code: 'QUARANTINE_INDEX_CORRUPT',
    });
  }
  return parsed as QuarantineIndexFile;
}

function saveQuarantineIndex(quarantineRoot: string, index: QuarantineIndexFile): void {
  fs.mkdirSync(quarantineRoot, {recursive: true});
  assertNoReparseInChain(quarantineRoot);
  index.updatedAtUtc = new Date().toISOString();
  atomicWriteJson(quarantineIndexPath(quarantineRoot), index);
}

/**
 * Strictly verify that candidatePath is a managed leaf inside <cacheRoot>/<projectKey>/(_runs|_scratch)/...
 * Never allows the project root, _runs/_scratch container itself, Work, Archives, or any outside path.
 */
export function isStrictManagedCacheLeaf(
  cacheRoot: string,
  projectKey: string,
  dataClass: StorageAllocationRecord['dataClass'],
  candidatePath: string,
): boolean {
  if (dataClass !== 'cache_run_temp' && dataClass !== 'cache_task_scratch') return false;
  if (!isValidSingleStorageSegment(projectKey)) return false;
  const container = dataClass === 'cache_run_temp' ? '_runs' : '_scratch';
  const resolvedCandidate = path.resolve(candidatePath);
  const allowedProjectBuckets = [projectKey, compactProjectCacheSegment(projectKey)];
  for (const bucket of allowedProjectBuckets) {
    const expectedBase = path.resolve(cacheRoot, bucket, container);
    if (!isWithinStorageRoot(expectedBase, resolvedCandidate)) continue;
    const rel = path.relative(expectedBase, resolvedCandidate);
    if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const segments = rel.split(path.sep).filter(Boolean);
    if (segments.length >= 1 && segments.length <= 2 && segments.every((seg) => isValidSingleStorageSegment(seg))) {
      return true;
    }
  }
  return false;
}

function verifyManagedMetaFile(
  rec: StorageAllocationRecord,
  storage: ValidatedStoragePaths,
): {ok: true} | {ok: false; reason: string} {
  const metaPath = path.join(rec.path, 'workspace-meta.json');
  try {
    assertNoReparseInChain(metaPath);
    const st = fs.lstatSync(metaPath);
    if (st.isSymbolicLink() || !st.isFile()) return {ok: false, reason: 'meta_not_regular_file'};
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) {
      return {ok: false, reason: 'meta_invalid_schema'};
    }
    if (
      raw.allocationId !== rec.allocationId ||
      raw.host !== storage.hostName ||
      raw.projectId !== rec.projectId ||
      raw.projectKey !== rec.projectKey ||
      raw.dataClass !== rec.dataClass ||
      raw.state !== rec.state ||
      (raw.closedAtUtc ?? null) !== (rec.closedAtUtc ?? null)
    ) {
      return {ok: false, reason: 'meta_field_mismatch'};
    }
    return {ok: true};
  } catch {
    return {ok: false, reason: 'meta_missing_or_unreadable'};
  }
}

interface SubtreeInspection {
  walkComplete: boolean;
  hasReparsePoint: boolean;
  files: number;
  dirs: number;
  bytes: number;
  maxActivityMs: number;
  treeSha256: string;
  entries: Array<{relPath: string; fullPath: string; bytes: number}>;
}

async function inspectSubtreeForQuarantine(rootPath: string): Promise<SubtreeInspection> {
  const fullRoot = path.resolve(rootPath);
  assertNoReparseInChain(fullRoot);
  const rootStat = await fs.promises.lstat(fullRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      walkComplete: false,
      hasReparsePoint: rootStat.isSymbolicLink(),
      files: 0,
      dirs: 0,
      bytes: 0,
      maxActivityMs: rootStat.mtimeMs,
      treeSha256: '',
      entries: [],
    };
  }

  let files = 0;
  let dirs = 0;
  let bytes = 0;
  let maxActivityMs = rootStat.mtimeMs;
  let hasReparsePoint = false;
  let walkComplete = true;
  let visited = 0;
  let opsSinceYield = 0;
  const entries: Array<{relPath: string; fullPath: string; bytes: number}> = [];

  const stack: string[] = [fullRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let dh: fs.Dir;
    try {
      dh = await fs.promises.opendir(dir);
    } catch {
      walkComplete = false;
      break;
    }
    try {
      for await (const dirent of dh) {
        visited++;
        opsSinceYield++;
        if (visited > MAX_QUARANTINE_WALK_ENTRIES) {
          walkComplete = false;
          break;
        }
        if (opsSinceYield >= YIELD_EVERY_OPS) {
          opsSinceYield = 0;
          await yieldLoop();
        }
        const entryPath = path.join(dir, dirent.name);
        let st: fs.Stats;
        try {
          st = await fs.promises.lstat(entryPath);
        } catch {
          walkComplete = false;
          break;
        }
        if (st.isSymbolicLink()) {
          hasReparsePoint = true;
          walkComplete = false;
          break;
        }
        if (st.mtimeMs > maxActivityMs) maxActivityMs = st.mtimeMs;
        if (st.isDirectory()) {
          dirs++;
          stack.push(entryPath);
        } else if (st.isFile()) {
          files++;
          bytes += st.size;
          const relPath = path.relative(fullRoot, entryPath).split(path.sep).join('/');
          entries.push({relPath, fullPath: entryPath, bytes: st.size});
        } else {
          // Special device / FIFO / socket -> fail closed.
          walkComplete = false;
          break;
        }
      }
    } catch {
      walkComplete = false;
    }
    if (!walkComplete || hasReparsePoint) break;
  }

  entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const treeHash = createHash('sha256');
  for (const e of entries) {
    treeHash.update(`${e.relPath}\0${e.bytes}\n`);
  }

  return {
    walkComplete,
    hasReparsePoint,
    files,
    dirs,
    bytes,
    maxActivityMs,
    treeSha256: treeHash.digest('hex'),
    entries,
  };
}

async function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => h.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('hex')));
  });
}

async function computeFileHashes(
  inspection: SubtreeInspection,
): Promise<{verificationMode: QuarantineManifestEntry['verificationMode']; fileHashes: QuarantineFileHash[]}> {
  const fullMode =
    inspection.files <= FULL_HASH_MAX_FILES && inspection.bytes <= FULL_HASH_MAX_BYTES;
  const selected: Array<{relPath: string; fullPath: string; bytes: number}> = [];
  if (fullMode) {
    selected.push(...inspection.entries);
  } else {
    // Always hash workspace-meta.json plus representative boundary files within cap.
    const picked = new Set<string>();
    const addIfRoom = (
      item: {relPath: string; fullPath: string; bytes: number} | undefined,
      budget: {bytes: number},
    ) => {
      if (!item || picked.has(item.relPath)) return;
      if (selected.length >= SAMPLE_HASH_MAX_FILES) return;
      if (budget.bytes + item.bytes > SAMPLE_HASH_MAX_BYTES && selected.length > 0) return;
      picked.add(item.relPath);
      selected.push(item);
      budget.bytes += item.bytes;
    };
    const budget = {bytes: 0};
    addIfRoom(
      inspection.entries.find((e) => e.relPath === 'workspace-meta.json'),
      budget,
    );
    for (const item of inspection.entries.slice(0, 20)) addIfRoom(item, budget);
    for (const item of inspection.entries.slice(-20)) addIfRoom(item, budget);
    const bySize = [...inspection.entries].sort((a, b) => b.bytes - a.bytes);
    for (const item of bySize.slice(0, 24)) addIfRoom(item, budget);
  }

  const fileHashes: QuarantineFileHash[] = [];
  for (const item of selected) {
    const sha256 = await hashFileSha256(item.fullPath);
    fileHashes.push({relPath: item.relPath, bytes: item.bytes, sha256});
  }
  return {
    verificationMode: fullMode ? 'full_sha256' : 'sampled_sha256_plus_tree',
    fileHashes,
  };
}

function resolveEffectivePolicy(storage: ValidatedStoragePaths, options: QuarantinePolicyOptions) {
  const p = storage.policy?.quarantine;
  const minClosedAgeDays = Math.max(
    1,
    Math.floor(options.minClosedAgeDays ?? p?.minClosedAgeDays ?? DEFAULT_MIN_CLOSED_AGE_DAYS),
  );
  const quarantineTtlDays = Math.max(
    1,
    Math.floor(options.quarantineTtlDays ?? p?.quarantineTtlDays ?? DEFAULT_QUARANTINE_TTL_DAYS),
  );
  const maxQuarantineBytes = Math.max(
    1,
    Math.floor(options.maxQuarantineBytes ?? p?.maxQuarantineBytes ?? DEFAULT_MAX_QUARANTINE_BYTES),
  );
  return {minClosedAgeDays, quarantineTtlDays, maxQuarantineBytes};
}

function samePhysicalVolume(a: string, b: string): boolean {
  const ra = path.parse(path.resolve(a)).root.toLowerCase();
  const rb = path.parse(path.resolve(b)).root.toLowerCase();
  return ra.length > 0 && ra === rb;
}

async function evaluateAllocationCandidate(
  rec: StorageAllocationRecord,
  storage: ValidatedStoragePaths,
  now: number,
  minClosedAgeMs: number,
  barriers: QuarantineBarriers,
): Promise<{candidate: QuarantineCandidate; inspection: SubtreeInspection | null}> {
  const baseCandidate: QuarantineCandidate = {
    allocationId: rec.allocationId,
    projectId: rec.projectId,
    projectKey: rec.projectKey,
    laneKey: rec.laneKey,
    entityId: rec.entityId,
    conversationId: rec.conversationId,
    runId: rec.runId,
    dataClass: rec.dataClass as 'cache_run_temp' | 'cache_task_scratch',
    path: rec.path,
    state: rec.state,
    createdAtUtc: rec.createdAtUtc,
    closedAtUtc: rec.closedAtUtc ?? null,
    maxActivityUtc: null,
    ageDays: null,
    files: 0,
    dirs: 0,
    bytes: 0,
    eligible: false,
  };

  if (rec.dataClass !== 'cache_run_temp' && rec.dataClass !== 'cache_task_scratch') {
    return {candidate: {...baseCandidate, blockedReason: 'non_cache_data_class'}, inspection: null};
  }
  if (rec.host !== storage.hostName) {
    return {candidate: {...baseCandidate, blockedReason: 'foreign_host'}, inspection: null};
  }
  if (rec.state !== 'closed' && rec.state !== 'closed_error') {
    return {candidate: {...baseCandidate, blockedReason: `state_${rec.state}`}, inspection: null};
  }
  if (!isStrictManagedCacheLeaf(storage.cache, rec.projectKey, rec.dataClass, rec.path)) {
    return {candidate: {...baseCandidate, blockedReason: 'path_outside_managed_cache'}, inspection: null};
  }
  if (barriers.activeRunIds?.has(rec.runId) || barriers.activePaths?.has(normPath(rec.path))) {
    return {candidate: {...baseCandidate, blockedReason: 'active_lane_run'}, inspection: null};
  }
  if (
    (rec.workId && barriers.activeWorkIds?.has(rec.workId)) ||
    (rec.taskKey && barriers.activeWorkIds?.has(rec.taskKey))
  ) {
    return {candidate: {...baseCandidate, blockedReason: 'active_work'}, inspection: null};
  }
  if (rec.conversationId && barriers.activeConversationIds?.has(rec.conversationId)) {
    return {candidate: {...baseCandidate, blockedReason: 'active_conversation'}, inspection: null};
  }
  if (!fs.existsSync(rec.path)) {
    return {candidate: {...baseCandidate, blockedReason: 'path_missing'}, inspection: null};
  }
  try {
    assertNoReparseInChain(rec.path);
  } catch {
    return {candidate: {...baseCandidate, blockedReason: 'reparse_in_chain'}, inspection: null};
  }
  const metaCheck = verifyManagedMetaFile(rec, storage);
  if (!metaCheck.ok) {
    return {candidate: {...baseCandidate, blockedReason: metaCheck.reason}, inspection: null};
  }
  const closedAtMs = rec.closedAtUtc ? Date.parse(rec.closedAtUtc) : NaN;
  if (!Number.isFinite(closedAtMs)) {
    return {candidate: {...baseCandidate, blockedReason: 'missing_closed_timestamp'}, inspection: null};
  }
  if (isRecordedChildPossiblyAlive(rec)) {
    return {candidate: {...baseCandidate, blockedReason: 'live_child_process'}, inspection: null};
  }

  const inspection = await inspectSubtreeForQuarantine(rec.path);
  const effectiveLatestMs = Math.max(closedAtMs, inspection.maxActivityMs);
  const ageMs = now - effectiveLatestMs;
  const ageDays = Math.round((Math.max(0, ageMs) / 86_400_000) * 100) / 100;
  const populated: QuarantineCandidate = {
    ...baseCandidate,
    maxActivityUtc: new Date(inspection.maxActivityMs).toISOString(),
    ageDays,
    files: inspection.files,
    dirs: inspection.dirs,
    bytes: inspection.bytes,
  };

  if (inspection.hasReparsePoint) {
    return {candidate: {...populated, blockedReason: 'reparse_inside_target'}, inspection};
  }
  if (!inspection.walkComplete) {
    return {candidate: {...populated, blockedReason: 'incomplete_walk'}, inspection};
  }
  if (now - closedAtMs < minClosedAgeMs) {
    return {candidate: {...populated, blockedReason: 'closed_too_recently'}, inspection};
  }
  if (now - inspection.maxActivityMs < minClosedAgeMs) {
    return {candidate: {...populated, blockedReason: 'recent_file_activity'}, inspection};
  }

  return {candidate: {...populated, eligible: true}, inspection};
}

export async function planManagedCacheQuarantine(
  cfg: Config,
  options: QuarantinePolicyOptions = {},
): Promise<QuarantinePlanResult> {
  const loaded = loadValidatedStoragePaths(cfg, {
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
  });
  if (!loaded.ok) {
    throw Object.assign(new Error(loaded.warning || `Storage policy unavailable (${loaded.reason})`), {
      status: 409,
      code: 'STORAGE_POLICY_UNAVAILABLE',
    });
  }
  const storage = loaded.paths;
  const now = options.now ?? Date.now();
  const {minClosedAgeDays, quarantineTtlDays, maxQuarantineBytes} = resolveEffectivePolicy(storage, options);
  const minClosedAgeMs = minClosedAgeDays * 86_400_000;
  const quarantineRoot = quarantineRootForStorage(storage);
  const qIndex = readQuarantineIndex(quarantineRoot);
  let currentQuarantineBytes = 0;
  for (const item of Object.values(qIndex.items)) {
    currentQuarantineBytes += Math.max(0, Number(item.bytes) || 0);
  }

  const index = readDurableStorageIndexStrict(cfg);
  const filterIds = options.allocationIds ? new Set(options.allocationIds) : null;
  const barriers = options.barriers ?? {};
  const candidates: QuarantineCandidate[] = [];
  let stoppedEarly = false;

  const allocs = Object.values(index.allocations)
    .filter((rec) => rec.dataClass === 'cache_run_temp' || rec.dataClass === 'cache_task_scratch')
    .filter((rec) => rec.state !== 'quarantined' && rec.state !== 'purged')
    .filter((rec) => !options.projectKey || rec.projectKey.toLowerCase() === options.projectKey.toLowerCase())
    .filter((rec) => !filterIds || filterIds.has(rec.allocationId))
    .sort((a, b) => (a.closedAtUtc || a.createdAtUtc).localeCompare(b.closedAtUtc || b.createdAtUtc));

  for (const rec of allocs) {
    if (barriers.shouldStop?.()) {
      stoppedEarly = true;
      break;
    }
    const {candidate} = await evaluateAllocationCandidate(rec, storage, now, minClosedAgeMs, barriers);
    candidates.push(candidate);
  }

  const eligible = candidates.filter((c) => c.eligible);
  return {
    ok: true,
    mode: 'dry_run',
    host: storage.hostName,
    quarantineRoot,
    minClosedAgeDays,
    quarantineTtlDays,
    maxQuarantineBytes,
    currentQuarantineBytes,
    currentQuarantineCount: Object.keys(qIndex.items).length,
    budgetRemainingBytes: Math.max(0, maxQuarantineBytes - currentQuarantineBytes),
    eligibleCount: eligible.length,
    eligibleBytes: eligible.reduce((s, c) => s + c.bytes, 0),
    blockedCount: candidates.length - eligible.length,
    candidates,
    stoppedEarly,
  };
}

export async function executeManagedCacheQuarantine(
  cfg: Config,
  options: QuarantinePolicyOptions = {},
): Promise<QuarantineApplyResult> {
  const loaded = loadValidatedStoragePaths(cfg, {
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
  });
  if (!loaded.ok) {
    throw Object.assign(new Error(loaded.warning || `Storage policy unavailable (${loaded.reason})`), {
      status: 409,
      code: 'STORAGE_POLICY_UNAVAILABLE',
    });
  }
  const storage = loaded.paths;
  const now = options.now ?? Date.now();
  const {minClosedAgeDays, quarantineTtlDays, maxQuarantineBytes} = resolveEffectivePolicy(storage, options);
  const minClosedAgeMs = minClosedAgeDays * 86_400_000;
  const quarantineRoot = quarantineRootForStorage(storage);
  const barriers = options.barriers ?? {};

  return withQuarantineLock(cfg, async () => {
    fs.mkdirSync(quarantineRoot, {recursive: true});
    assertNoReparseInChain(quarantineRoot);

    const qIndex = readQuarantineIndex(quarantineRoot);
    let currentQuarantineBytes = Object.values(qIndex.items).reduce(
      (s, it) => s + Math.max(0, Number(it.bytes) || 0),
      0,
    );

    const index = readDurableStorageIndexStrict(cfg);
    const filterIds = options.allocationIds ? new Set(options.allocationIds) : null;
    const allocs = Object.values(index.allocations)
      .filter((rec) => rec.dataClass === 'cache_run_temp' || rec.dataClass === 'cache_task_scratch')
      .filter((rec) => rec.state !== 'quarantined' && rec.state !== 'purged')
      .filter((rec) => !options.projectKey || rec.projectKey.toLowerCase() === options.projectKey.toLowerCase())
      .filter((rec) => !filterIds || filterIds.has(rec.allocationId))
      .sort((a, b) => (a.closedAtUtc || a.createdAtUtc).localeCompare(b.closedAtUtc || b.createdAtUtc));

    const quarantined: QuarantineApplyResult['quarantined'] = [];
    const skipped: QuarantineApplyResult['skipped'] = [];
    const errors: QuarantineApplyResult['errors'] = [];
    let stoppedEarly = false;
    let totalQuarantinedBytes = 0;

    for (const initialRec of allocs) {
      if (barriers.shouldStop?.()) {
        stoppedEarly = true;
        break;
      }
      // Re-read fresh record under lock right before quarantine.
      const freshIndex = readDurableStorageIndexStrict(cfg);
      const rec = freshIndex.allocations[initialRec.allocationId];
      if (!rec) {
        skipped.push({allocationId: initialRec.allocationId, path: initialRec.path, reason: 'record_removed'});
        continue;
      }
      if (!samePhysicalVolume(rec.path, quarantineRoot)) {
        skipped.push({allocationId: rec.allocationId, path: rec.path, reason: 'cross_volume_refused'});
        continue;
      }

      const firstPass = await evaluateAllocationCandidate(rec, storage, now, minClosedAgeMs, barriers);
      if (!firstPass.candidate.eligible || !firstPass.inspection) {
        skipped.push({
          allocationId: rec.allocationId,
          path: rec.path,
          reason: firstPass.candidate.blockedReason || 'ineligible',
        });
        continue;
      }

      if (currentQuarantineBytes + firstPass.inspection.bytes > maxQuarantineBytes) {
        skipped.push({
          allocationId: rec.allocationId,
          path: rec.path,
          reason: 'quarantine_budget_exceeded',
        });
        continue;
      }

      try {
        const {verificationMode, fileHashes} = await computeFileHashes(firstPass.inspection);

        // Re-verify immediately before rename that nothing mutated while hashing.
        if (barriers.shouldStop?.()) {
          stoppedEarly = true;
          break;
        }
        const recheckIndex = readDurableStorageIndexStrict(cfg);
        const recheckRec = recheckIndex.allocations[rec.allocationId];
        if (!recheckRec || recheckRec.state !== rec.state || recheckRec.path !== rec.path) {
          skipped.push({allocationId: rec.allocationId, path: rec.path, reason: 'index_changed_during_recheck'});
          continue;
        }
        const recheck = await inspectSubtreeForQuarantine(rec.path);
        if (
          !recheck.walkComplete ||
          recheck.hasReparsePoint ||
          recheck.files !== firstPass.inspection.files ||
          recheck.bytes !== firstPass.inspection.bytes ||
          recheck.treeSha256 !== firstPass.inspection.treeSha256 ||
          now - recheck.maxActivityMs < minClosedAgeMs
        ) {
          skipped.push({allocationId: rec.allocationId, path: rec.path, reason: 'target_changed_during_recheck'});
          continue;
        }

        const dateTag = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
        const quarantineId = `q-${dateTag}-${rec.projectKey}-${rec.allocationId}-${randomBytes(3).toString('hex')}`;
        const entryDir = path.join(quarantineRoot, quarantineId);
        const payloadPath = path.join(entryDir, 'payload');
        const quarantinedAtUtc = new Date(now).toISOString();
        const expiresAtUtc = new Date(now + quarantineTtlDays * 86_400_000).toISOString();

        fs.mkdirSync(entryDir, {mode: 0o700});
        let moved = false;
        try {
          fs.renameSync(rec.path, payloadPath);
          moved = true;

          const manifest: QuarantineManifestEntry = {
            version: 1,
            quarantineId,
            allocationId: rec.allocationId,
            host: storage.hostName,
            projectId: rec.projectId,
            projectKey: rec.projectKey,
            laneKey: rec.laneKey,
            entityId: rec.entityId,
            conversationId: rec.conversationId,
            runId: rec.runId,
            dataClass: rec.dataClass as 'cache_run_temp' | 'cache_task_scratch',
            originalPath: rec.path,
            originalState: rec.state as 'closed' | 'closed_error',
            originalClosedAtUtc: rec.closedAtUtc!,
            quarantinedPath: payloadPath,
            quarantinedAtUtc,
            expiresAtUtc,
            files: recheck.files,
            dirs: recheck.dirs,
            bytes: recheck.bytes,
            maxActivityUtc: new Date(recheck.maxActivityMs).toISOString(),
            verificationMode,
            treeSha256: recheck.treeSha256,
            fileHashes,
          };

          atomicWriteJson(path.join(entryDir, 'quarantine-manifest.json'), manifest);
          qIndex.items[quarantineId] = manifest;
          saveQuarantineIndex(quarantineRoot, qIndex);

          mutateDurableStorageIndex(cfg, (idx) => {
            const target = idx.allocations[rec.allocationId];
            if (target) {
              target.state = 'quarantined';
              target.quarantineId = quarantineId;
              target.quarantinedAtUtc = quarantinedAtUtc;
            }
          });

          appendQuarantineJournal(cfg, {
            event: 'quarantined',
            atUtc: quarantinedAtUtc,
            quarantineId,
            allocationId: rec.allocationId,
            projectKey: rec.projectKey,
            laneKey: rec.laneKey,
            originalPath: rec.path,
            files: recheck.files,
            bytes: recheck.bytes,
            expiresAtUtc,
            treeSha256: recheck.treeSha256,
          });

          currentQuarantineBytes += recheck.bytes;
          totalQuarantinedBytes += recheck.bytes;
          quarantined.push({
            quarantineId,
            allocationId: rec.allocationId,
            projectKey: rec.projectKey,
            laneKey: rec.laneKey,
            originalPath: rec.path,
            quarantinedPath: payloadPath,
            files: recheck.files,
            bytes: recheck.bytes,
            expiresAtUtc,
            verificationMode,
            treeSha256: recheck.treeSha256,
          });
        } catch (err: any) {
          if (moved && !fs.existsSync(rec.path) && fs.existsSync(payloadPath)) {
            try {
              fs.renameSync(payloadPath, rec.path);
            } catch {}
          }
          try {
            fs.rmSync(entryDir, {recursive: true, force: true});
          } catch {}
          errors.push({
            allocationId: rec.allocationId,
            path: rec.path,
            error: String(err?.message || err),
          });
        }
      } catch (err: any) {
        errors.push({
          allocationId: rec.allocationId,
          path: rec.path,
          error: String(err?.message || err),
        });
      }
    }

    return {
      ok: true,
      host: storage.hostName,
      quarantineRoot,
      quarantined,
      skipped,
      errors,
      stoppedEarly,
      totalQuarantinedBytes,
      currentQuarantineBytes,
      maxQuarantineBytes,
    };
  });
}

export function listQuarantinedItems(
  cfg: Config,
  options: {now?: number; hostNameOverride?: string; allowCustomRoots?: boolean} = {},
): QuarantineStatusSummary {
  const loaded = loadValidatedStoragePaths(cfg, {
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
  });
  if (!loaded.ok) {
    return {
      quarantineRoot: '',
      minClosedAgeDays: DEFAULT_MIN_CLOSED_AGE_DAYS,
      quarantineTtlDays: DEFAULT_QUARANTINE_TTL_DAYS,
      maxQuarantineBytes: DEFAULT_MAX_QUARANTINE_BYTES,
      usedBytes: 0,
      itemCount: 0,
      expiredCount: 0,
      expiredBytes: 0,
      items: [],
    };
  }
  const storage = loaded.paths;
  const now = options.now ?? Date.now();
  const {minClosedAgeDays, quarantineTtlDays, maxQuarantineBytes} = resolveEffectivePolicy(storage, options);
  const quarantineRoot = quarantineRootForStorage(storage);
  let qIndex: QuarantineIndexFile;
  try {
    qIndex = readQuarantineIndex(quarantineRoot);
  } catch {
    qIndex = {version: 1, updatedAtUtc: new Date(now).toISOString(), items: {}};
  }

  const items: QuarantineListItem[] = [];
  let usedBytes = 0;
  let expiredCount = 0;
  let expiredBytes = 0;

  for (const m of Object.values(qIndex.items)) {
    const expMs = Date.parse(m.expiresAtUtc);
    const expired = Number.isFinite(expMs) && expMs <= now;
    const payloadExists = fs.existsSync(m.quarantinedPath);
    const b = Math.max(0, Number(m.bytes) || 0);
    usedBytes += b;
    if (expired) {
      expiredCount++;
      expiredBytes += b;
    }
    items.push({
      quarantineId: m.quarantineId,
      allocationId: m.allocationId,
      projectId: m.projectId,
      projectKey: m.projectKey,
      laneKey: m.laneKey,
      conversationId: m.conversationId,
      runId: m.runId,
      dataClass: m.dataClass,
      originalPath: m.originalPath,
      quarantinedPath: m.quarantinedPath,
      quarantinedAtUtc: m.quarantinedAtUtc,
      expiresAtUtc: m.expiresAtUtc,
      expired,
      files: m.files,
      bytes: b,
      verificationMode: m.verificationMode,
      treeSha256: m.treeSha256,
      payloadExists,
    });
  }
  items.sort((a, b) => b.quarantinedAtUtc.localeCompare(a.quarantinedAtUtc));

  return {
    quarantineRoot,
    minClosedAgeDays,
    quarantineTtlDays,
    maxQuarantineBytes,
    usedBytes,
    itemCount: items.length,
    expiredCount,
    expiredBytes,
    items,
  };
}

export async function restoreQuarantinedItem(
  cfg: Config,
  quarantineId: string,
  options: {now?: number; hostNameOverride?: string; allowCustomRoots?: boolean} = {},
): Promise<QuarantineRestoreResult> {
  if (typeof quarantineId !== 'string' || !/^[a-zA-Z0-9._-]{4,120}$/.test(quarantineId)) {
    throw Object.assign(new Error('Invalid quarantineId'), {status: 400, code: 'INVALID_QUARANTINE_ID'});
  }
  const loaded = loadValidatedStoragePaths(cfg, {
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
  });
  if (!loaded.ok) {
    throw Object.assign(new Error(loaded.warning || 'Storage policy unavailable'), {
      status: 409,
      code: 'STORAGE_POLICY_UNAVAILABLE',
    });
  }
  const storage = loaded.paths;
  const quarantineRoot = quarantineRootForStorage(storage);

  return withQuarantineLock(cfg, async () => {
    assertNoReparseInChain(quarantineRoot);
    const entryDir = path.join(quarantineRoot, quarantineId);
    if (!isWithinStorageRoot(quarantineRoot, entryDir)) {
      throw Object.assign(new Error('Quarantine path escapes root'), {status: 400, code: 'INVALID_QUARANTINE_ID'});
    }
    const manifestPath = path.join(entryDir, 'quarantine-manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw Object.assign(new Error(`Quarantine item not found: ${quarantineId}`), {
        status: 404,
        code: 'QUARANTINE_NOT_FOUND',
      });
    }
    assertNoReparseInChain(manifestPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as QuarantineManifestEntry;
    if (
      !manifest ||
      manifest.version !== 1 ||
      manifest.quarantineId !== quarantineId ||
      manifest.host !== storage.hostName
    ) {
      throw Object.assign(new Error('Quarantine manifest host or ID mismatch'), {
        status: 409,
        code: 'QUARANTINE_MANIFEST_INVALID',
      });
    }
    const expectedPayload = path.join(entryDir, 'payload');
    if (normPath(manifest.quarantinedPath) !== normPath(expectedPayload) || !fs.existsSync(expectedPayload)) {
      throw Object.assign(new Error('Quarantined payload directory is missing'), {
        status: 409,
        code: 'QUARANTINE_PAYLOAD_MISSING',
      });
    }
    if (!isStrictManagedCacheLeaf(storage.cache, manifest.projectKey, manifest.dataClass, manifest.originalPath)) {
      throw Object.assign(new Error('Manifest restore target is outside managed cache boundaries'), {
        status: 409,
        code: 'QUARANTINE_RESTORE_OUTSIDE_SCOPE',
      });
    }
    if (fs.existsSync(manifest.originalPath)) {
      throw Object.assign(new Error(`Restore target already exists: ${manifest.originalPath}`), {
        status: 409,
        code: 'QUARANTINE_RESTORE_EXISTS',
      });
    }
    const parentDir = path.dirname(manifest.originalPath);
    fs.mkdirSync(parentDir, {recursive: true});
    assertNoReparseInChain(parentDir);

    // Full integrity verification BEFORE restoring!
    const inspection = await inspectSubtreeForQuarantine(expectedPayload);
    if (!inspection.walkComplete || inspection.hasReparsePoint) {
      throw Object.assign(new Error('Quarantined payload failed safety walk or contains reparse points'), {
        status: 409,
        code: 'QUARANTINE_INTEGRITY_FAILED',
      });
    }
    if (
      inspection.files !== manifest.files ||
      inspection.bytes !== manifest.bytes ||
      inspection.treeSha256 !== manifest.treeSha256
    ) {
      throw Object.assign(new Error('Quarantined payload tree digest mismatch; restore aborted'), {
        status: 409,
        code: 'QUARANTINE_SHA_MISMATCH',
      });
    }
    const entryByRel = new Map(inspection.entries.map((e) => [e.relPath, e]));
    for (const expectedHash of manifest.fileHashes) {
      const actual = entryByRel.get(expectedHash.relPath);
      if (!actual || actual.bytes !== expectedHash.bytes) {
        throw Object.assign(new Error(`Quarantined file missing or size changed: ${expectedHash.relPath}`), {
          status: 409,
          code: 'QUARANTINE_SHA_MISMATCH',
        });
      }
      const actualSha = await hashFileSha256(actual.fullPath);
      if (actualSha !== expectedHash.sha256) {
        throw Object.assign(new Error(`Quarantined file SHA-256 mismatch: ${expectedHash.relPath}`), {
          status: 409,
          code: 'QUARANTINE_SHA_MISMATCH',
        });
      }
    }

    fs.renameSync(expectedPayload, manifest.originalPath);
    const restoredAtUtc = new Date(options.now ?? Date.now()).toISOString();

    mutateDurableStorageIndex(cfg, (idx) => {
      const rec = idx.allocations[manifest.allocationId];
      if (rec) {
        rec.state = manifest.originalState;
        rec.quarantineId = null;
        rec.quarantinedAtUtc = null;
      }
    });

    const qIndex = readQuarantineIndex(quarantineRoot);
    delete qIndex.items[quarantineId];
    saveQuarantineIndex(quarantineRoot, qIndex);

    try {
      fs.unlinkSync(manifestPath);
      fs.rmdirSync(entryDir);
    } catch {}

    appendQuarantineJournal(cfg, {
      event: 'restored',
      atUtc: restoredAtUtc,
      quarantineId,
      allocationId: manifest.allocationId,
      projectKey: manifest.projectKey,
      restoredPath: manifest.originalPath,
      files: manifest.files,
      bytes: manifest.bytes,
      verifiedFileHashes: manifest.fileHashes.length,
      treeSha256: manifest.treeSha256,
    });

    return {
      ok: true,
      quarantineId,
      allocationId: manifest.allocationId,
      projectKey: manifest.projectKey,
      restoredPath: manifest.originalPath,
      files: manifest.files,
      bytes: manifest.bytes,
      verifiedFileHashes: manifest.fileHashes.length,
      treeSha256: manifest.treeSha256,
      restoredAtUtc,
    };
  });
}

async function safeDeleteDirectoryNoReparse(rootBound: string, targetDir: string): Promise<void> {
  const fullTarget = path.resolve(targetDir);
  if (!isWithinStorageRoot(rootBound, fullTarget) || normPath(fullTarget) === normPath(rootBound)) {
    throw new Error(`Refusing to delete path outside quarantine root: ${fullTarget}`);
  }
  assertNoReparseInChain(fullTarget);
  const check = await inspectSubtreeForQuarantine(fullTarget);
  if (check.hasReparsePoint || !check.walkComplete) {
    throw new Error(`Refusing to delete directory with reparse points or incomplete walk: ${fullTarget}`);
  }
  if (process.platform === 'win32') {
    for (const entry of check.entries) {
      try {
        await fs.promises.chmod(entry.fullPath, 0o666);
      } catch {}
    }
  }
  await fs.promises.rm(fullTarget, {recursive: true, force: false, maxRetries: 3, retryDelay: 100});
}

export async function purgeExpiredQuarantine(
  cfg: Config,
  options: {
    now?: number;
    hostNameOverride?: string;
    allowCustomRoots?: boolean;
    quarantineIds?: readonly string[];
    expiredOnly?: boolean;
    shouldStop?: () => boolean;
  } = {},
): Promise<QuarantinePurgeResult> {
  const loaded = loadValidatedStoragePaths(cfg, {
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
  });
  if (!loaded.ok) {
    throw Object.assign(new Error(loaded.warning || 'Storage policy unavailable'), {
      status: 409,
      code: 'STORAGE_POLICY_UNAVAILABLE',
    });
  }
  const storage = loaded.paths;
  const now = options.now ?? Date.now();
  const expiredOnly = options.expiredOnly !== false;
  const quarantineRoot = quarantineRootForStorage(storage);

  return withQuarantineLock(cfg, async () => {
    if (!fs.existsSync(quarantineRoot)) {
      return {ok: true, purged: [], skipped: [], errors: [], stoppedEarly: false, freedBytes: 0};
    }
    assertNoReparseInChain(quarantineRoot);
    const qIndex = readQuarantineIndex(quarantineRoot);
    const filterIds = options.quarantineIds ? new Set(options.quarantineIds) : null;

    const purged: QuarantinePurgeResult['purged'] = [];
    const skipped: QuarantinePurgeResult['skipped'] = [];
    const errors: QuarantinePurgeResult['errors'] = [];
    let stoppedEarly = false;
    let freedBytes = 0;

    for (const [qid, manifest] of Object.entries(qIndex.items)) {
      if (filterIds && !filterIds.has(qid)) continue;
      if (options.shouldStop?.()) {
        stoppedEarly = true;
        break;
      }
      const expMs = Date.parse(manifest.expiresAtUtc);
      if (expiredOnly && (!Number.isFinite(expMs) || expMs > now)) {
        skipped.push({quarantineId: qid, reason: 'not_expired'});
        continue;
      }
      const entryDir = path.join(quarantineRoot, qid);
      try {
        if (fs.existsSync(entryDir)) {
          await safeDeleteDirectoryNoReparse(quarantineRoot, entryDir);
        }
        const purgedAtUtc = new Date(now).toISOString();
        delete qIndex.items[qid];
        saveQuarantineIndex(quarantineRoot, qIndex);

        mutateDurableStorageIndex(cfg, (idx) => {
          const rec = idx.allocations[manifest.allocationId];
          if (rec) {
            rec.state = 'purged';
            rec.purgedAtUtc = purgedAtUtc;
          }
        });

        appendQuarantineJournal(cfg, {
          event: 'purged',
          atUtc: purgedAtUtc,
          quarantineId: qid,
          allocationId: manifest.allocationId,
          projectKey: manifest.projectKey,
          files: manifest.files,
          bytes: manifest.bytes,
        });

        freedBytes += Math.max(0, Number(manifest.bytes) || 0);
        purged.push({
          quarantineId: qid,
          allocationId: manifest.allocationId,
          projectKey: manifest.projectKey,
          bytes: manifest.bytes,
          files: manifest.files,
          purgedAtUtc,
        });
      } catch (err: any) {
        errors.push({quarantineId: qid, error: String(err?.message || err)});
      }
    }

    return {ok: true, purged, skipped, errors, stoppedEarly, freedBytes};
  });
}
