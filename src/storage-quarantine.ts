import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {Config} from './config.ts';
import {
  assertNoReparseInChain,
  compactLaneCacheSegment,
  compactProjectCacheSegment,
  isValidSingleStorageSegment,
  isWithinStorageRoot,
  loadValidatedStoragePaths,
  mutateDurableStorageIndex,
  readDurableStorageIndexStrict,
  type StorageAllocationRecord,
  type ValidatedStoragePaths,
} from './storage-routing.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_MIN_CLOSED_AGE_DAYS = 7;
export const DEFAULT_QUARANTINE_TTL_DAYS = 14;
export const DEFAULT_MAX_QUARANTINE_BYTES = 100 * 1024 * 1024 * 1024; // 100 GiB
export const QUARANTINE_DIR_NAME = '_quarantine';

const FULL_PER_FILE_LIST_MAX = 2_000;
const MAX_QUARANTINE_WALK_ENTRIES = 1_000_000;
const YIELD_EVERY_OPS = 64;
const MAX_JOURNAL_LINES = 2_000;
const MAX_JOURNAL_BYTES = 2 * 1024 * 1024;
const STALE_LOCK_MS = 10_000;
const HEX_64_RE = /^[0-9a-f]{64}$/i;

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
  verificationMode: 'full_content_sha256' | 'full_sha256' | 'sampled_sha256_plus_tree';
  treeSha256: string;
  contentSha256?: string;
  fileHashes: QuarantineFileHash[];
  /** True when reverse-rename rollback failed; excludes entry from automatic expiry and purge until explicit recovery. */
  recoveryProtected?: boolean;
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
  /** Conversations stopped by owner (lane Stop, paused_by_owner, released, or project Stop). */
  stoppedConversationIds?: ReadonlySet<string>;
  /** Project IDs or keys stopped/paused by owner (case-insensitive check). */
  stoppedProjectIds?: ReadonlySet<string>;
  /** When true, authoritative barriers could not be loaded -> fail eligibility closed. */
  barriersUnavailable?: boolean;
  shouldStop?: () => boolean;
  /** Re-queries authoritative live activity & Stop barriers immediately before destructive effects. */
  refreshBarriers?: () => QuarantineBarriers;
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
  /** Internal fault-injection hooks for rollback/concurrency testing only. */
  _testHooks?: {
    afterHashingBeforeRecheck?: () => void | Promise<void>;
    afterRenameBeforePersist?: () => void;
    beforeReverseRename?: () => void;
  };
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
    contentSha256: string;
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
  contentSha256?: string;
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
  recoveryProtected: boolean;
  files: number;
  bytes: number;
  verificationMode: QuarantineManifestEntry['verificationMode'];
  treeSha256: string;
  contentSha256?: string;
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

interface PendingOpIntent {
  version: 1;
  kind: 'restore' | 'purge';
  startedAtUtc: string;
  host: string;
  quarantineId: string;
  allocationId: string;
  projectKey: string;
  originalPath: string;
  originalState?: 'closed' | 'closed_error';
  entryDir: string;
  payloadPath: string;
  files: number;
  bytes: number;
}

function normPath(p: string): string {
  const full = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function eqSegment(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function hasNormalizedPath(set: ReadonlySet<string> | undefined, candidate: string): boolean {
  if (!set || set.size === 0) return false;
  const target = normPath(candidate);
  if (set.has(target)) return true;
  for (const entry of set) {
    if (normPath(entry) === target) return true;
  }
  return false;
}

function hasCaseInsensitive(set: ReadonlySet<string> | undefined, value: string | null | undefined): boolean {
  if (!set || set.size === 0 || !value) return false;
  if (set.has(value)) return true;
  const low = value.toLowerCase();
  if (set.has(low)) return true;
  for (const entry of set) {
    if (entry.toLowerCase() === low) return true;
  }
  return false;
}

function validateOptionalProjectFilter(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('projectKey must be a non-empty valid storage segment'), {
      status: 400,
      code: 'INVALID_PROJECT_FILTER',
    });
  }
  const trimmed = raw.trim();
  if (!trimmed || !isValidSingleStorageSegment(trimmed)) {
    throw Object.assign(new Error(`Invalid projectKey filter: '${raw}'`), {
      status: 400,
      code: 'INVALID_PROJECT_FILTER',
    });
  }
  return trimmed;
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

function pendingOpIntentPath(cfg: Pick<Config, 'runtime'>): string {
  return path.join(cfg.runtime, 'state', 'storage-op-intent.json');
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

async function queryLiveProcessStartMsAsync(pid: number, timeoutMs = 2500): Promise<number | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (timeoutMs <= 50) return null;
  if (process.platform === 'win32') {
    try {
      const {stdout} = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() }`,
        ],
        {encoding: 'utf8', timeout: Math.min(2500, Math.max(100, Math.floor(timeoutMs))), windowsHide: true},
      );
      const ms = Number(String(stdout || '').trim());
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Non-blocking fail-closed check for whether a recorded child process may still be alive.
 * Dead PID (ESRCH) -> false. Live PID with matching start time OR unverifiable identity -> true.
 */
export async function isRecordedChildPossiblyAliveAsync(
  rec: Pick<StorageAllocationRecord, 'childPid' | 'childIdentityStatus' | 'childStartUtc'>,
  timeoutMs = 2500,
): Promise<boolean> {
  const pid = rec.childPid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  if (!isPidAlive(pid)) return false;
  if (rec.childIdentityStatus !== 'observed' || !rec.childStartUtc) {
    return true;
  }
  const expectedMs = Date.parse(rec.childStartUtc);
  if (!Number.isFinite(expectedMs)) return true;
  const liveStartMs = await queryLiveProcessStartMsAsync(pid, timeoutMs);
  if (liveStartMs === null) {
    return true;
  }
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
    try {
      const inspectQStale = (): boolean => {
        const st = fs.lstatSync(lockFile);
        if (st.isSymbolicLink() || !st.isFile()) return false;
        if (Date.now() - st.mtimeMs < STALE_LOCK_MS) return false;
        const raw = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        const ownerPid = Number(raw?.pid);
        return Number.isSafeInteger(ownerPid) && ownerPid > 0 && !isPidAlive(ownerPid);
      };
      if (inspectQStale()) {
        const reclaimMutexPath = `${lockFile}.reclaim`;
        let gotReclaim = false;
        try {
          fs.writeFileSync(reclaimMutexPath, payload, {flag: 'wx', encoding: 'utf8'});
          gotReclaim = true;
        } catch (reclaimErr: any) {
          if (reclaimErr?.code === 'EEXIST') {
            try {
              const rst = fs.lstatSync(reclaimMutexPath);
              if (rst.isFile() && Date.now() - rst.mtimeMs >= STALE_LOCK_MS) {
                const rp = JSON.parse(fs.readFileSync(reclaimMutexPath, 'utf8'));
                if (!Number.isSafeInteger(rp?.pid) || !isPidAlive(rp.pid)) {
                  fs.unlinkSync(reclaimMutexPath);
                }
              }
            } catch {}
          }
        }
        if (gotReclaim) {
          try {
            if (fs.existsSync(lockFile) && inspectQStale()) {
              try {
                fs.unlinkSync(lockFile);
              } catch {}
            }
          } finally {
            try {
              const curR = JSON.parse(fs.readFileSync(reclaimMutexPath, 'utf8'));
              if (curR && curR.token === token) fs.unlinkSync(reclaimMutexPath);
            } catch {}
          }
        }
        acquired = tryAcquire();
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

function writePendingOpIntent(cfg: Pick<Config, 'runtime'>, intent: PendingOpIntent): void {
  const file = pendingOpIntentPath(cfg);
  assertNoReparseInChain(file);
  atomicWriteJson(file, intent);
}

function clearPendingOpIntent(cfg: Pick<Config, 'runtime'>): void {
  const file = pendingOpIntentPath(cfg);
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {}
}

/**
 * Idempotent crash/persistence-failure recovery (G176-R2-07):
 * if a prior restore or purge completed its filesystem effect (move or delete) before failing to update
 * quarantine-index.json or storage-index.json, reconcile the bookkeeping cleanly before any new operation.
 */
function reconcilePendingOpIntentLocked(
  cfg: Pick<Config, 'runtime'>,
  quarantineRoot: string,
  storage: Pick<ValidatedStoragePaths, 'hostName'>,
): {reconciled: true; intent: PendingOpIntent} | {reconciled: false} {
  const file = pendingOpIntentPath(cfg);
  if (!fs.existsSync(file)) return {reconciled: false};
  assertNoReparseInChain(file);
  let intent: PendingOpIntent;
  try {
    intent = JSON.parse(fs.readFileSync(file, 'utf8')) as PendingOpIntent;
  } catch {
    throw Object.assign(new Error(`Corrupt pending storage operation intent file: ${file}`), {
      status: 500,
      code: 'STORAGE_INTENT_CORRUPT',
    });
  }
  if (!intent || intent.version !== 1 || intent.host !== storage.hostName) {
    throw Object.assign(new Error('Pending storage operation intent host/schema mismatch'), {
      status: 409,
      code: 'STORAGE_INTENT_MISMATCH',
    });
  }

  const nowIso = new Date().toISOString();
  if (intent.kind === 'restore') {
    const origExists = fs.existsSync(intent.originalPath);
    const payloadExists = fs.existsSync(intent.payloadPath);
    if (origExists && !payloadExists) {
      // Filesystem rename already succeeded -> finish bookkeeping idempotently!
      const restoredState = intent.originalState === 'closed_error' ? 'closed_error' : 'closed';
      mutateDurableStorageIndex(cfg, (idx) => {
        const rec = idx.allocations[intent.allocationId];
        if (rec && (rec.state === 'quarantined' || rec.state === 'rollback_recovery') && rec.quarantineId === intent.quarantineId) {
          rec.state = restoredState;
          rec.quarantineId = null;
          rec.quarantinedAtUtc = null;
        }
      });
      const qIndex = readQuarantineIndex(quarantineRoot);
      if (Object.hasOwn(qIndex.items, intent.quarantineId)) {
        delete qIndex.items[intent.quarantineId];
        saveQuarantineIndex(quarantineRoot, qIndex);
      }
      try {
        const mp = path.join(intent.entryDir, 'quarantine-manifest.json');
        if (fs.existsSync(mp)) fs.unlinkSync(mp);
        const rp = path.join(intent.entryDir, 'rollback-recovery.json');
        if (fs.existsSync(rp)) fs.unlinkSync(rp);
        if (fs.existsSync(intent.entryDir)) fs.rmdirSync(intent.entryDir);
      } catch {}
      appendQuarantineJournal(cfg, {
        event: 'restored_reconciled',
        atUtc: nowIso,
        quarantineId: intent.quarantineId,
        allocationId: intent.allocationId,
        projectKey: intent.projectKey,
        restoredPath: intent.originalPath,
      });
      clearPendingOpIntent(cfg);
      return {reconciled: true, intent};
    }
    if (!origExists && payloadExists) {
      // Rename never occurred -> safe to clear stale intent.
      clearPendingOpIntent(cfg);
      return {reconciled: false};
    }
    // Ambiguous state -> leave intent in place and fail closed for operator inspection.
    throw Object.assign(
      new Error(`Interrupted restore intent (${intent.quarantineId}) requires manual reconciliation`),
      {status: 409, code: 'STORAGE_INTENT_RECONCILE_REQUIRED'},
    );
  }

  if (intent.kind === 'purge') {
    const entryExists = fs.existsSync(intent.entryDir);
    if (!entryExists) {
      // Filesystem deletion already completed -> finish bookkeeping idempotently!
      const qIndex = readQuarantineIndex(quarantineRoot);
      if (Object.hasOwn(qIndex.items, intent.quarantineId)) {
        delete qIndex.items[intent.quarantineId];
        saveQuarantineIndex(quarantineRoot, qIndex);
      }
      mutateDurableStorageIndex(cfg, (idx) => {
        const rec = idx.allocations[intent.allocationId];
        if (rec && rec.state === 'quarantined' && rec.quarantineId === intent.quarantineId) {
          rec.state = 'purged';
          rec.purgedAtUtc = nowIso;
        }
      });
      appendQuarantineJournal(cfg, {
        event: 'purged_reconciled',
        atUtc: nowIso,
        quarantineId: intent.quarantineId,
        allocationId: intent.allocationId,
        projectKey: intent.projectKey,
        files: intent.files,
        bytes: intent.bytes,
      });
      clearPendingOpIntent(cfg);
      return {reconciled: true, intent};
    }
    if (fs.existsSync(intent.payloadPath)) {
      // Deletion did not finish -> safe to clear intent so entry can be re-evaluated cleanly.
      clearPendingOpIntent(cfg);
      return {reconciled: false};
    }
    throw Object.assign(
      new Error(`Interrupted purge intent (${intent.quarantineId}) left partial entry directory; reconcile manually`),
      {status: 409, code: 'STORAGE_INTENT_RECONCILE_REQUIRED'},
    );
  }
  return {reconciled: false};
}

function isValidQuarantineEntryId(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length >= 4 && raw.length <= 160 && isValidSingleStorageSegment(raw);
}

/**
 * Strictly verify that candidatePath matches the exact 2-segment allocator leaf layout:
 * - normal:  <cacheRoot>/<projectKey>/(_runs|_scratch)/<laneKey>/<leaf>
 * - compact: <cacheRoot>/p-<8hex>/(_runs|_scratch)/l-<8hex>/<leaf>
 * Never accepts project roots, _runs/_scratch containers, 1-segment lane containers, Work, or outside paths.
 */
export function isStrictManagedCacheLeaf(
  cacheRoot: string,
  projectKey: string,
  laneKey: string,
  dataClass: StorageAllocationRecord['dataClass'],
  candidatePath: string,
): boolean {
  if (dataClass !== 'cache_run_temp' && dataClass !== 'cache_task_scratch') return false;
  if (!isValidSingleStorageSegment(projectKey) || !isValidSingleStorageSegment(laneKey)) return false;
  const container = dataClass === 'cache_run_temp' ? '_runs' : '_scratch';
  const resolvedCandidate = path.resolve(candidatePath);
  const compactProj = compactProjectCacheSegment(projectKey);
  const compactLane = compactLaneCacheSegment(laneKey);

  const allowedLayouts: Array<[string, string]> = [
    [projectKey, laneKey],
    [compactProj, compactLane],
  ];

  for (const [projBucket, expectedLane] of allowedLayouts) {
    const expectedBase = path.resolve(cacheRoot, projBucket, container);
    if (!isWithinStorageRoot(expectedBase, resolvedCandidate)) continue;
    const rel = path.relative(expectedBase, resolvedCandidate);
    if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const segments = rel.split(path.sep).filter(Boolean);
    if (segments.length !== 2) continue;
    if (!eqSegment(segments[0], expectedLane)) continue;
    if (!isValidSingleStorageSegment(segments[1])) continue;
    return true;
  }
  return false;
}

/**
 * Verify complete identity & lifecycle parity between a durable storage-index record
 * and the on-disk workspace-meta.json inside the managed directory.
 */
export function verifyManagedMetaFile(
  rec: StorageAllocationRecord,
  storage: Pick<ValidatedStoragePaths, 'hostName'>,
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
    const pidMatch =
      typeof raw.projectId === 'string' &&
      raw.projectId.toLowerCase() === String(rec.projectId || '').toLowerCase();
    const taskMatch = (raw.taskId ?? null) === (rec.taskKey ?? null);
    const workMatch = (raw.workId ?? null) === (rec.workId ?? null);
    if (
      raw.allocationId !== rec.allocationId ||
      raw.host !== storage.hostName ||
      !pidMatch ||
      raw.projectKey !== rec.projectKey ||
      raw.entityId !== rec.entityId ||
      raw.laneKey !== rec.laneKey ||
      raw.conversationId !== rec.conversationId ||
      raw.runId !== rec.runId ||
      raw.dataClass !== rec.dataClass ||
      raw.state !== rec.state ||
      (raw.closedAtUtc ?? null) !== (rec.closedAtUtc ?? null) ||
      !taskMatch ||
      !workMatch
    ) {
      return {ok: false, reason: 'meta_field_mismatch'};
    }
    return {ok: true};
  } catch {
    return {ok: false, reason: 'meta_missing_or_unreadable'};
  }
}

function verifyPayloadMetaMatchesManifest(
  payloadPath: string,
  manifest: QuarantineManifestEntry,
): {ok: true} | {ok: false; reason: string} {
  const metaPath = path.join(payloadPath, 'workspace-meta.json');
  try {
    assertNoReparseInChain(metaPath);
    const st = fs.lstatSync(metaPath);
    if (st.isSymbolicLink() || !st.isFile()) return {ok: false, reason: 'payload_meta_not_regular_file'};
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (
      !raw ||
      typeof raw !== 'object' ||
      raw.version !== 1 ||
      raw.allocationId !== manifest.allocationId ||
      raw.host !== manifest.host ||
      String(raw.projectId || '').toLowerCase() !== String(manifest.projectId || '').toLowerCase() ||
      raw.projectKey !== manifest.projectKey ||
      raw.laneKey !== manifest.laneKey ||
      raw.entityId !== manifest.entityId ||
      raw.conversationId !== manifest.conversationId ||
      raw.runId !== manifest.runId ||
      raw.dataClass !== manifest.dataClass ||
      raw.state !== manifest.originalState ||
      (raw.closedAtUtc ?? null) !== (manifest.originalClosedAtUtc ?? null)
    ) {
      return {ok: false, reason: 'payload_meta_manifest_mismatch'};
    }
    return {ok: true};
  } catch {
    return {ok: false, reason: 'payload_meta_missing_or_unreadable'};
  }
}

function verifyDiskQuarantineManifest(
  entryDir: string,
  qid: string,
  storage: Pick<ValidatedStoragePaths, 'hostName' | 'cache'>,
): {ok: true; manifest: QuarantineManifestEntry; payloadPath: string} | {ok: false; status: number; code: string; reason: string} {
  const manifestPath = path.join(entryDir, 'quarantine-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return {ok: false, status: 404, code: 'QUARANTINE_NOT_FOUND', reason: `Quarantine manifest not found: ${qid}`};
  }
  try {
    assertNoReparseInChain(manifestPath);
  } catch (err: any) {
    return {ok: false, status: 409, code: 'QUARANTINE_MANIFEST_INVALID', reason: String(err?.message || err)};
  }
  let manifest: QuarantineManifestEntry;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as QuarantineManifestEntry;
  } catch {
    return {ok: false, status: 409, code: 'QUARANTINE_MANIFEST_INVALID', reason: 'Quarantine manifest JSON is unreadable'};
  }
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    manifest.version !== 1 ||
    manifest.quarantineId !== qid ||
    manifest.host !== storage.hostName ||
    (manifest.dataClass !== 'cache_run_temp' && manifest.dataClass !== 'cache_task_scratch') ||
    (manifest.originalState !== 'closed' && manifest.originalState !== 'closed_error') ||
    typeof manifest.allocationId !== 'string' ||
    !manifest.allocationId ||
    typeof manifest.projectKey !== 'string' ||
    typeof manifest.laneKey !== 'string' ||
    typeof manifest.originalPath !== 'string' ||
    typeof manifest.quarantinedAtUtc !== 'string' ||
    typeof manifest.expiresAtUtc !== 'string'
  ) {
    return {ok: false, status: 409, code: 'QUARANTINE_MANIFEST_INVALID', reason: 'Quarantine manifest ownership or schema mismatch'};
  }
  if (!isStrictManagedCacheLeaf(storage.cache, manifest.projectKey, manifest.laneKey, manifest.dataClass, manifest.originalPath)) {
    return {
      ok: false,
      status: 409,
      code: 'QUARANTINE_OUTSIDE_SCOPE',
      reason: 'Manifest original path is outside managed cache boundaries',
    };
  }
  const expectedPayload = path.join(entryDir, 'payload');
  if (normPath(manifest.quarantinedPath) !== normPath(expectedPayload) || !fs.existsSync(expectedPayload)) {
    return {ok: false, status: 409, code: 'QUARANTINE_PAYLOAD_MISSING', reason: 'Quarantined payload directory is missing'};
  }
  return {ok: true, manifest, payloadPath: expectedPayload};
}

export interface SubtreeInspection {
  walkComplete: boolean;
  stoppedEarly: boolean;
  timedOut: boolean;
  hasReparsePoint: boolean;
  files: number;
  dirs: number;
  bytes: number;
  maxActivityMs: number;
  treeSha256: string;
  entries: Array<{relPath: string; fullPath: string; bytes: number}>;
}

export async function inspectSubtreeForQuarantine(
  rootPath: string,
  shouldStop?: () => boolean,
  deadlineMs?: number,
): Promise<SubtreeInspection> {
  const fullRoot = path.resolve(rootPath);
  assertNoReparseInChain(fullRoot);
  const rootStat = await fs.promises.lstat(fullRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      walkComplete: false,
      stoppedEarly: false,
      timedOut: false,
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
  let stoppedEarly = false;
  let timedOut = false;
  let visited = 0;
  let opsSinceYield = 0;
  const entries: Array<{relPath: string; fullPath: string; bytes: number}> = [];

  const stack: string[] = [fullRoot];
  while (stack.length > 0) {
    if (shouldStop?.()) {
      stoppedEarly = true;
      walkComplete = false;
      break;
    }
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
      timedOut = true;
      walkComplete = false;
      break;
    }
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
          if (shouldStop?.()) {
            stoppedEarly = true;
            walkComplete = false;
            break;
          }
          if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
            timedOut = true;
            walkComplete = false;
            break;
          }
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
          walkComplete = false;
          break;
        }
      }
    } catch {
      walkComplete = false;
    }
    if (!walkComplete || hasReparsePoint || stoppedEarly || timedOut) break;
  }

  entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const treeHash = createHash('sha256');
  for (const e of entries) {
    treeHash.update(`${e.relPath}\0${e.bytes}\n`);
  }

  return {
    walkComplete,
    stoppedEarly,
    timedOut,
    hasReparsePoint,
    files,
    dirs,
    bytes,
    maxActivityMs,
    treeSha256: treeHash.digest('hex'),
    entries,
  };
}

async function hashFileSha256(filePath: string, shouldStop?: () => boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const rs = fs.createReadStream(filePath);
    let aborted = false;
    rs.on('data', (chunk) => {
      if (shouldStop?.()) {
        aborted = true;
        rs.destroy();
        reject(Object.assign(new Error('Operation cancelled by Stop/shutdown'), {status: 409, code: 'STOPPED'}));
        return;
      }
      h.update(chunk);
    });
    rs.on('error', (err) => {
      if (!aborted) reject(err);
    });
    rs.on('end', () => {
      if (!aborted) resolve(h.digest('hex'));
    });
  });
}

async function computeFullContentDigest(
  inspection: SubtreeInspection,
  shouldStop?: () => boolean,
): Promise<{
  verificationMode: 'full_content_sha256';
  contentSha256: string;
  fileHashes: QuarantineFileHash[];
  verifiedFileCount: number;
}> {
  const aggregate = createHash('sha256');
  const recordIndividual = inspection.entries.length <= FULL_PER_FILE_LIST_MAX;
  const fileHashes: QuarantineFileHash[] = [];
  let ops = 0;

  for (const item of inspection.entries) {
    if (shouldStop?.()) {
      throw Object.assign(new Error('Operation cancelled by Stop/shutdown'), {status: 409, code: 'STOPPED'});
    }
    const sha256 = await hashFileSha256(item.fullPath, shouldStop);
    aggregate.update(`${item.relPath}\0${item.bytes}\0${sha256}\n`);
    if (recordIndividual) {
      fileHashes.push({relPath: item.relPath, bytes: item.bytes, sha256});
    }
    ops++;
    if (ops % 32 === 0) await yieldLoop();
  }

  return {
    verificationMode: 'full_content_sha256',
    contentSha256: aggregate.digest('hex'),
    fileHashes,
    verifiedFileCount: inspection.entries.length,
  };
}

/**
 * Verify payload content integrity strictly according to manifest.verificationMode (G176-R2-06).
 * Refuses missing digests, partial/sampled legacy modes, or incomplete file hash coverage.
 */
async function verifyPayloadIntegrityStrict(
  manifest: QuarantineManifestEntry,
  inspection: SubtreeInspection,
  shouldStop?: () => boolean,
): Promise<{verifiedFileHashes: number}> {
  if (
    inspection.files !== manifest.files ||
    inspection.bytes !== manifest.bytes ||
    inspection.treeSha256 !== manifest.treeSha256
  ) {
    throw Object.assign(new Error('Quarantined payload tree digest mismatch'), {
      status: 409,
      code: 'QUARANTINE_SHA_MISMATCH',
    });
  }

  if (manifest.verificationMode === 'full_content_sha256') {
    if (typeof manifest.contentSha256 !== 'string' || !HEX_64_RE.test(manifest.contentSha256)) {
      throw Object.assign(new Error('Manifest missing valid full_content_sha256 digest'), {
        status: 409,
        code: 'QUARANTINE_INCOMPLETE_VERIFICATION',
      });
    }
    const digest = await computeFullContentDigest(inspection, shouldStop);
    if (digest.contentSha256.toLowerCase() !== manifest.contentSha256.toLowerCase()) {
      throw Object.assign(new Error('Quarantined payload full SHA-256 content mismatch'), {
        status: 409,
        code: 'QUARANTINE_SHA_MISMATCH',
      });
    }
    return {verifiedFileHashes: digest.verifiedFileCount};
  }

  if (manifest.verificationMode === 'full_sha256') {
    if (!Array.isArray(manifest.fileHashes) || manifest.fileHashes.length !== manifest.files) {
      throw Object.assign(new Error('Manifest full_sha256 coverage is incomplete'), {
        status: 409,
        code: 'QUARANTINE_INCOMPLETE_VERIFICATION',
      });
    }
    const entryByRel = new Map(inspection.entries.map((e) => [e.relPath, e]));
    let checked = 0;
    for (const expectedHash of manifest.fileHashes) {
      const actual = entryByRel.get(expectedHash.relPath);
      if (!actual || actual.bytes !== expectedHash.bytes) {
        throw Object.assign(new Error(`Quarantined file missing or size changed: ${expectedHash.relPath}`), {
          status: 409,
          code: 'QUARANTINE_SHA_MISMATCH',
        });
      }
      const actualSha = await hashFileSha256(actual.fullPath, shouldStop);
      if (actualSha.toLowerCase() !== String(expectedHash.sha256 || '').toLowerCase()) {
        throw Object.assign(new Error(`Quarantined file SHA-256 mismatch: ${expectedHash.relPath}`), {
          status: 409,
          code: 'QUARANTINE_SHA_MISMATCH',
        });
      }
      checked++;
    }
    return {verifiedFileHashes: checked};
  }

  // Legacy 'sampled_sha256_plus_tree' or unknown mode lacks full coverage -> refuse fail-closed.
  throw Object.assign(
    new Error(`Unsupported or incomplete verification mode '${String(manifest.verificationMode)}'; manual reconciliation required`),
    {status: 409, code: 'QUARANTINE_INCOMPLETE_VERIFICATION'},
  );
}

/**
 * Resolve effective quarantine limits while enforcing trusted policy protective bounds:
 * - minClosedAgeDays cannot be weakened below trusted policy minimum.
 * - quarantineTtlDays cannot be shortened below trusted policy minimum.
 * - maxQuarantineBytes cannot exceed trusted policy maximum.
 */
export function resolveEffectiveQuarantinePolicy(
  storage: Pick<ValidatedStoragePaths, 'policy'>,
  options: Pick<QuarantinePolicyOptions, 'minClosedAgeDays' | 'quarantineTtlDays' | 'maxQuarantineBytes'> = {},
): {minClosedAgeDays: number; quarantineTtlDays: number; maxQuarantineBytes: number} {
  const p = storage.policy?.quarantine;
  const policyMinAge = Math.max(1, Math.floor(p?.minClosedAgeDays ?? DEFAULT_MIN_CLOSED_AGE_DAYS));
  const policyTtl = Math.max(1, Math.floor(p?.quarantineTtlDays ?? DEFAULT_QUARANTINE_TTL_DAYS));
  const policyMaxBytes = Math.max(1, Math.floor(p?.maxQuarantineBytes ?? DEFAULT_MAX_QUARANTINE_BYTES));

  const reqMinAge =
    options.minClosedAgeDays !== undefined && Number.isFinite(options.minClosedAgeDays)
      ? Math.max(1, Math.floor(options.minClosedAgeDays))
      : policyMinAge;
  const reqTtl =
    options.quarantineTtlDays !== undefined && Number.isFinite(options.quarantineTtlDays)
      ? Math.max(1, Math.floor(options.quarantineTtlDays))
      : policyTtl;
  const reqMaxBytes =
    options.maxQuarantineBytes !== undefined && Number.isFinite(options.maxQuarantineBytes)
      ? Math.max(1, Math.floor(options.maxQuarantineBytes))
      : policyMaxBytes;

  return {
    minClosedAgeDays: Math.max(policyMinAge, reqMinAge),
    quarantineTtlDays: Math.max(policyTtl, reqTtl),
    maxQuarantineBytes: Math.min(policyMaxBytes, reqMaxBytes),
  };
}

function samePhysicalVolume(a: string, b: string): boolean {
  const ra = path.parse(path.resolve(a)).root.toLowerCase();
  const rb = path.parse(path.resolve(b)).root.toLowerCase();
  return ra.length > 0 && ra === rb;
}

export function isScopeStoppedByOwner(
  scope: {conversationId?: string | null; projectId?: string | null; projectKey?: string | null},
  barriers?: QuarantineBarriers,
): boolean {
  if (!barriers) return false;
  if (scope.conversationId && barriers.stoppedConversationIds?.has(scope.conversationId)) return true;
  if (hasCaseInsensitive(barriers.stoppedProjectIds, scope.projectId)) return true;
  if (hasCaseInsensitive(barriers.stoppedProjectIds, scope.projectKey)) return true;
  return false;
}

export function checkLiveBarriers(rec: StorageAllocationRecord, barriers: QuarantineBarriers): string | null {
  if (barriers.barriersUnavailable) {
    return 'barriers_unavailable';
  }
  if (isScopeStoppedByOwner(rec, barriers)) {
    return 'owner_stopped';
  }
  if (barriers.activeRunIds?.has(rec.runId) || hasNormalizedPath(barriers.activePaths, rec.path)) {
    return 'active_lane_run';
  }
  if (
    (rec.workId && barriers.activeWorkIds?.has(rec.workId)) ||
    (rec.taskKey && barriers.activeWorkIds?.has(rec.taskKey))
  ) {
    return 'active_work';
  }
  if (rec.conversationId && barriers.activeConversationIds?.has(rec.conversationId)) {
    return 'active_conversation';
  }
  return null;
}

export async function evaluateAllocationCandidate(
  rec: StorageAllocationRecord,
  storage: ValidatedStoragePaths,
  now: number,
  minClosedAgeMs: number,
  barriers: QuarantineBarriers,
  options: {deadlineMs?: number} = {},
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
  // A separate volume has its own lifecycle. Never attempt cross-device quarantine.
  if (storage.ephemeralScratch && isWithinStorageRoot(storage.ephemeralScratch, rec.path)) {
    return {candidate: {...baseCandidate, blockedReason: 'ephemeral_scratch'}, inspection: null};
  }
  if (!isStrictManagedCacheLeaf(storage.cache, rec.projectKey, rec.laneKey, rec.dataClass, rec.path)) {
    return {candidate: {...baseCandidate, blockedReason: 'path_outside_managed_cache'}, inspection: null};
  }
  const barrierReason = checkLiveBarriers(rec, barriers);
  if (barrierReason) {
    return {candidate: {...baseCandidate, blockedReason: barrierReason}, inspection: null};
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
  const pidBudgetMs =
    options.deadlineMs !== undefined ? Math.max(0, options.deadlineMs - Date.now()) : 2500;
  if (await isRecordedChildPossiblyAliveAsync(rec, pidBudgetMs)) {
    return {candidate: {...baseCandidate, blockedReason: 'live_child_process'}, inspection: null};
  }

  const inspection = await inspectSubtreeForQuarantine(rec.path, barriers.shouldStop, options.deadlineMs);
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

  if (inspection.stoppedEarly) {
    return {candidate: {...populated, blockedReason: 'stopped'}, inspection};
  }
  if (inspection.timedOut) {
    return {candidate: {...populated, blockedReason: 'incomplete_walk'}, inspection};
  }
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
  const projectFilter = validateOptionalProjectFilter(options.projectKey);
  const loaded = loadValidatedStoragePaths(cfg, {
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
    minFreeBytes: 0,
  });
  if (!loaded.ok) {
    throw Object.assign(new Error(loaded.warning || `Storage policy unavailable (${loaded.reason})`), {
      status: 409,
      code: 'STORAGE_POLICY_UNAVAILABLE',
    });
  }
  const storage = loaded.paths;
  const now = options.now ?? Date.now();
  const {minClosedAgeDays, quarantineTtlDays, maxQuarantineBytes} = resolveEffectiveQuarantinePolicy(storage, options);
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
  let simulatedUsedBytes = currentQuarantineBytes;

  const allocs = Object.values(index.allocations)
    .filter((rec) => rec.dataClass === 'cache_run_temp' || rec.dataClass === 'cache_task_scratch')
    .filter((rec) => rec.state !== 'quarantined' && rec.state !== 'rollback_recovery' && rec.state !== 'purged')
    .filter((rec) => !projectFilter || rec.projectKey.toLowerCase() === projectFilter.toLowerCase())
    .filter((rec) => !filterIds || filterIds.has(rec.allocationId))
    .sort((a, b) => (a.closedAtUtc || a.createdAtUtc).localeCompare(b.closedAtUtc || b.createdAtUtc));

  for (const rec of allocs) {
    if (barriers.shouldStop?.()) {
      stoppedEarly = true;
      break;
    }
    const {candidate} = await evaluateAllocationCandidate(rec, storage, now, minClosedAgeMs, barriers);
    if (candidate.blockedReason === 'stopped') {
      stoppedEarly = true;
      break;
    }
    if (candidate.eligible) {
      if (simulatedUsedBytes + candidate.bytes > maxQuarantineBytes) {
        candidates.push({...candidate, eligible: false, blockedReason: 'quarantine_budget_exceeded'});
      } else {
        simulatedUsedBytes += candidate.bytes;
        candidates.push(candidate);
      }
    } else {
      candidates.push(candidate);
    }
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
  const projectFilter = validateOptionalProjectFilter(options.projectKey);
  const loaded = loadValidatedStoragePaths(cfg, {
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
    minFreeBytes: 0,
  });
  if (!loaded.ok) {
    throw Object.assign(new Error(loaded.warning || `Storage policy unavailable (${loaded.reason})`), {
      status: 409,
      code: 'STORAGE_POLICY_UNAVAILABLE',
    });
  }
  const storage = loaded.paths;
  const now = options.now ?? Date.now();
  const {minClosedAgeDays, quarantineTtlDays, maxQuarantineBytes} = resolveEffectiveQuarantinePolicy(storage, options);
  const minClosedAgeMs = minClosedAgeDays * 86_400_000;
  const quarantineRoot = quarantineRootForStorage(storage);
  const initialBarriers = options.barriers ?? {};

  return withQuarantineLock(cfg, async () => {
    fs.mkdirSync(quarantineRoot, {recursive: true});
    assertNoReparseInChain(quarantineRoot);
    reconcilePendingOpIntentLocked(cfg, quarantineRoot, storage);

    const qIndex = readQuarantineIndex(quarantineRoot);
    let currentQuarantineBytes = Object.values(qIndex.items).reduce(
      (s, it) => s + Math.max(0, Number(it.bytes) || 0),
      0,
    );

    const index = readDurableStorageIndexStrict(cfg);
    const filterIds = options.allocationIds ? new Set(options.allocationIds) : null;
    const allocs = Object.values(index.allocations)
      .filter((rec) => rec.dataClass === 'cache_run_temp' || rec.dataClass === 'cache_task_scratch')
      .filter((rec) => rec.state !== 'quarantined' && rec.state !== 'rollback_recovery' && rec.state !== 'purged')
      .filter((rec) => !projectFilter || rec.projectKey.toLowerCase() === projectFilter.toLowerCase())
      .filter((rec) => !filterIds || filterIds.has(rec.allocationId))
      .sort((a, b) => (a.closedAtUtc || a.createdAtUtc).localeCompare(b.closedAtUtc || b.createdAtUtc));

    const quarantined: QuarantineApplyResult['quarantined'] = [];
    const skipped: QuarantineApplyResult['skipped'] = [];
    const errors: QuarantineApplyResult['errors'] = [];
    let stoppedEarly = false;
    let totalQuarantinedBytes = 0;

    for (const initialRec of allocs) {
      const liveBarriers0 = initialBarriers.refreshBarriers ? initialBarriers.refreshBarriers() : initialBarriers;
      const shouldStop = liveBarriers0.shouldStop ?? initialBarriers.shouldStop;
      if (shouldStop?.()) {
        stoppedEarly = true;
        break;
      }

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

      const firstPass = await evaluateAllocationCandidate(rec, storage, now, minClosedAgeMs, liveBarriers0);
      if (firstPass.candidate.blockedReason === 'stopped') {
        stoppedEarly = true;
        break;
      }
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
        const {verificationMode, contentSha256, fileHashes} = await computeFullContentDigest(
          firstPass.inspection,
          shouldStop,
        );

        if (options._testHooks?.afterHashingBeforeRecheck) {
          await options._testHooks.afterHashingBeforeRecheck();
        }

        // Refresh authoritative live barriers right after async hashing and before rename!
        const liveBarriers = initialBarriers.refreshBarriers ? initialBarriers.refreshBarriers() : initialBarriers;
        const stopNow = liveBarriers.shouldStop ?? initialBarriers.shouldStop;
        if (stopNow?.()) {
          stoppedEarly = true;
          break;
        }
        const recheckIndex = readDurableStorageIndexStrict(cfg);
        const recheckRec = recheckIndex.allocations[rec.allocationId];
        if (!recheckRec || recheckRec.state !== rec.state || recheckRec.path !== rec.path) {
          skipped.push({allocationId: rec.allocationId, path: rec.path, reason: 'index_changed_during_recheck'});
          continue;
        }
        const liveBarrierReason = checkLiveBarriers(recheckRec, liveBarriers);
        if (liveBarrierReason) {
          skipped.push({allocationId: rec.allocationId, path: rec.path, reason: liveBarrierReason});
          continue;
        }
        if (await isRecordedChildPossiblyAliveAsync(recheckRec)) {
          skipped.push({allocationId: rec.allocationId, path: rec.path, reason: 'live_child_process'});
          continue;
        }
        const metaRecheck = verifyManagedMetaFile(recheckRec, storage);
        if (!metaRecheck.ok) {
          skipped.push({allocationId: rec.allocationId, path: rec.path, reason: metaRecheck.reason});
          continue;
        }
        const recheck = await inspectSubtreeForQuarantine(rec.path, stopNow);
        if (recheck.stoppedEarly) {
          stoppedEarly = true;
          break;
        }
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

        // Final synchronous fence check immediately before irreversible rename.
        const finalBarriers = initialBarriers.refreshBarriers ? initialBarriers.refreshBarriers() : liveBarriers;
        if ((finalBarriers.shouldStop ?? stopNow)?.()) {
          stoppedEarly = true;
          break;
        }
        const finalBarrierReason = checkLiveBarriers(recheckRec, finalBarriers);
        if (finalBarrierReason) {
          skipped.push({allocationId: rec.allocationId, path: rec.path, reason: finalBarrierReason});
          continue;
        }

        const dateTag = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
        const quarantineId = `q-${dateTag}-${randomBytes(6).toString('hex')}`;
        const entryDir = path.join(quarantineRoot, quarantineId);
        const payloadPath = path.join(entryDir, 'payload');
        const quarantinedAtUtc = new Date(now).toISOString();
        const expiresAtUtc = new Date(now + quarantineTtlDays * 86_400_000).toISOString();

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
          contentSha256,
          fileHashes,
        };

        fs.mkdirSync(entryDir, {mode: 0o700});
        let moved = false;
        let savedToQIndex = false;
        let unresolvedRollback = false;
        try {
          fs.renameSync(rec.path, payloadPath);
          moved = true;

          if (options._testHooks?.afterRenameBeforePersist) {
            options._testHooks.afterRenameBeforePersist();
          }

          atomicWriteJson(path.join(entryDir, 'quarantine-manifest.json'), manifest);
          qIndex.items[quarantineId] = manifest;
          saveQuarantineIndex(quarantineRoot, qIndex);
          savedToQIndex = true;

          // G176-R2-11: Strict compare-and-set under durable index lock (never silently succeed if record vanished!).
          mutateDurableStorageIndex(cfg, (idx) => {
            const target = idx.allocations[rec.allocationId];
            if (
              !target ||
              target.state !== rec.state ||
              target.runId !== rec.runId ||
              normPath(target.path) !== normPath(rec.path)
            ) {
              throw Object.assign(
                new Error(`Durable allocation CAS failed during quarantine commit: ${rec.allocationId}`),
                {status: 409, code: 'DURABLE_ALLOCATION_CAS_FAILED'},
              );
            }
            target.state = 'quarantined';
            target.quarantineId = quarantineId;
            target.quarantinedAtUtc = quarantinedAtUtc;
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
            contentSha256,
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
            contentSha256,
          });
        } catch (err: any) {
          const persistErrMsg = String(err?.message || err);
          let reverseRenameError: string | null = null;
          if (moved && fs.existsSync(payloadPath)) {
            if (options._testHooks?.beforeReverseRename) {
              try {
                options._testHooks.beforeReverseRename();
              } catch {}
            }
            if (!fs.existsSync(rec.path)) {
              try {
                fs.renameSync(payloadPath, rec.path);
              } catch (revErr: any) {
                reverseRenameError = String(revErr?.message || revErr);
              }
            } else {
              reverseRenameError = 'original_path_occupied';
            }
          }

          const payloadStillInQuarantine = fs.existsSync(payloadPath);
          if (!payloadStillInQuarantine) {
            if (savedToQIndex) {
              delete qIndex.items[quarantineId];
              try {
                saveQuarantineIndex(quarantineRoot, qIndex);
              } catch {}
            }
            try {
              const mp = path.join(entryDir, 'quarantine-manifest.json');
              if (fs.existsSync(mp)) fs.unlinkSync(mp);
            } catch {}
            try {
              fs.rmdirSync(entryDir);
            } catch {}
            errors.push({
              allocationId: rec.allocationId,
              path: rec.path,
              error: persistErrMsg,
            });
          } else {
            // CRITICAL SAFETY (G176-R1-01, G176-R2-05, G176-R2-12):
            // 1. Preserve entryDir & payload untouched in protected rollback_recovery state (never auto-purged!).
            // 2. Charge retained bytes immediately against quarantine cap AND stop processing further candidates!
            unresolvedRollback = true;
            const protectedManifest: QuarantineManifestEntry = {
              ...manifest,
              recoveryProtected: true,
            };
            try {
              atomicWriteJson(path.join(entryDir, 'quarantine-manifest.json'), protectedManifest);
            } catch {}
            try {
              atomicWriteJson(path.join(entryDir, 'rollback-recovery.json'), {
                version: 1,
                recordedAtUtc: new Date().toISOString(),
                quarantineId,
                allocationId: rec.allocationId,
                originalPath: rec.path,
                payloadPath,
                persistError: persistErrMsg,
                reverseRenameError,
                recoverableViaRestore: true,
                excludedFromAutoPurge: true,
              });
            } catch {}
            try {
              qIndex.items[quarantineId] = protectedManifest;
              saveQuarantineIndex(quarantineRoot, qIndex);
            } catch {}
            try {
              mutateDurableStorageIndex(cfg, (idx) => {
                const target = idx.allocations[rec.allocationId];
                if (target) {
                  target.state = 'rollback_recovery';
                  target.quarantineId = quarantineId;
                  target.quarantinedAtUtc = quarantinedAtUtc;
                }
              });
            } catch {}
            currentQuarantineBytes += recheck.bytes;
            errors.push({
              allocationId: rec.allocationId,
              path: rec.path,
              error: `rollback_preserved_in_quarantine (${quarantineId}): ${persistErrMsg}${reverseRenameError ? `; reverse=${reverseRenameError}` : ''}`,
            });
          }
        }
        if (unresolvedRollback) {
          stoppedEarly = true;
          break;
        }
      } catch (err: any) {
        if (err?.code === 'STOPPED') {
          stoppedEarly = true;
          break;
        }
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
    minFreeBytes: 0,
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
  const {minClosedAgeDays, quarantineTtlDays, maxQuarantineBytes} = resolveEffectiveQuarantinePolicy(storage);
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
    const entryDir = path.dirname(m.quarantinedPath);
    const recoveryProtected =
      m.recoveryProtected === true || fs.existsSync(path.join(entryDir, 'rollback-recovery.json'));
    const expMs = Date.parse(m.expiresAtUtc);
    const qMs = Date.parse(m.quarantinedAtUtc);
    const policyFloorMs = Number.isFinite(qMs) ? qMs + quarantineTtlDays * 86_400_000 : NaN;
    const expired =
      !recoveryProtected &&
      Number.isFinite(expMs) &&
      Number.isFinite(policyFloorMs) &&
      expMs <= now &&
      policyFloorMs <= now;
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
      recoveryProtected,
      files: m.files,
      bytes: b,
      verificationMode: m.verificationMode,
      treeSha256: m.treeSha256,
      ...(m.contentSha256 ? {contentSha256: m.contentSha256} : {}),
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
  options: {
    now?: number;
    hostNameOverride?: string;
    allowCustomRoots?: boolean;
    shouldStop?: () => boolean;
    barriers?: QuarantineBarriers;
    _testHooks?: {
      afterRestoreRenameBeforeIndex?: () => void;
    };
  } = {},
): Promise<QuarantineRestoreResult> {
  if (!isValidQuarantineEntryId(quarantineId)) {
    throw Object.assign(new Error('Invalid quarantineId'), {status: 400, code: 'INVALID_QUARANTINE_ID'});
  }
  const checkStop = () => Boolean(options.shouldStop?.() || options.barriers?.shouldStop?.());
  if (checkStop()) {
    throw Object.assign(new Error('Restore blocked by active Stop or shutdown'), {status: 409, code: 'STOPPED'});
  }
  const loaded = loadValidatedStoragePaths(cfg, {
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
    minFreeBytes: 0,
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
    const reconciled = reconcilePendingOpIntentLocked(cfg, quarantineRoot, storage);
    if (
      reconciled.reconciled &&
      reconciled.intent.kind === 'restore' &&
      reconciled.intent.quarantineId === quarantineId
    ) {
      return {
        ok: true,
        quarantineId,
        allocationId: reconciled.intent.allocationId,
        projectKey: reconciled.intent.projectKey,
        restoredPath: reconciled.intent.originalPath,
        files: reconciled.intent.files,
        bytes: reconciled.intent.bytes,
        verifiedFileHashes: 0,
        treeSha256: '',
        restoredAtUtc: new Date(options.now ?? Date.now()).toISOString(),
      };
    }
    if (checkStop()) {
      throw Object.assign(new Error('Restore blocked by active Stop or shutdown'), {status: 409, code: 'STOPPED'});
    }
    assertNoReparseInChain(quarantineRoot);
    const entryDir = path.join(quarantineRoot, quarantineId);
    if (!isWithinStorageRoot(quarantineRoot, entryDir) || normPath(entryDir) === normPath(quarantineRoot)) {
      throw Object.assign(new Error('Quarantine path escapes root'), {status: 400, code: 'INVALID_QUARANTINE_ID'});
    }

    const qIndex = readQuarantineIndex(quarantineRoot);
    const indexEntry = qIndex.items[quarantineId];
    if (!indexEntry) {
      throw Object.assign(new Error(`Quarantine item not indexed: ${quarantineId}`), {
        status: 404,
        code: 'QUARANTINE_NOT_FOUND',
      });
    }

    const verified = verifyDiskQuarantineManifest(entryDir, quarantineId, storage);
    if (!verified.ok) {
      throw Object.assign(new Error(verified.reason), {status: verified.status, code: verified.code});
    }
    const {manifest, payloadPath: expectedPayload} = verified;

    // Cross-check quarantine index <-> disk manifest parity (G176-R2-06).
    if (
      indexEntry.allocationId !== manifest.allocationId ||
      indexEntry.projectKey !== manifest.projectKey ||
      indexEntry.dataClass !== manifest.dataClass ||
      normPath(indexEntry.originalPath) !== normPath(manifest.originalPath) ||
      indexEntry.quarantinedAtUtc !== manifest.quarantinedAtUtc ||
      indexEntry.expiresAtUtc !== manifest.expiresAtUtc
    ) {
      throw Object.assign(new Error('Quarantine index and disk manifest mismatch; restore refused'), {
        status: 409,
        code: 'QUARANTINE_INDEX_MANIFEST_MISMATCH',
      });
    }

    // Honor owner lane/project Stop controls (G176-R2-09).
    const liveBarriers0 = options.barriers?.refreshBarriers ? options.barriers.refreshBarriers() : options.barriers;
    if (liveBarriers0?.barriersUnavailable) {
      throw Object.assign(new Error('Authoritative barriers unavailable; restore refused'), {
        status: 503,
        code: 'BARRIERS_UNAVAILABLE',
      });
    }
    if (isScopeStoppedByOwner(manifest, liveBarriers0)) {
      throw Object.assign(new Error('Restore blocked because lane or project is stopped by owner'), {
        status: 409,
        code: 'STOPPED',
      });
    }

    // Validate durable storage-index ownership BEFORE moving any files (G176-R2-06).
    const durableIndex = readDurableStorageIndexStrict(cfg);
    const durableRec = durableIndex.allocations[manifest.allocationId];
    if (
      !durableRec ||
      (durableRec.state !== 'quarantined' && durableRec.state !== 'rollback_recovery') ||
      durableRec.quarantineId !== quarantineId ||
      durableRec.host !== storage.hostName ||
      durableRec.dataClass !== manifest.dataClass ||
      normPath(durableRec.path) !== normPath(manifest.originalPath)
    ) {
      throw Object.assign(new Error('Durable allocation does not match quarantine entry; restore refused'), {
        status: 409,
        code: 'QUARANTINE_DURABLE_MISMATCH',
      });
    }

    // Verify payload workspace-meta.json identity matches manifest.
    const metaCheck = verifyPayloadMetaMatchesManifest(expectedPayload, manifest);
    if (!metaCheck.ok) {
      throw Object.assign(new Error(`Quarantined payload metadata mismatch (${metaCheck.reason})`), {
        status: 409,
        code: 'QUARANTINE_META_MISMATCH',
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

    // Full integrity verification BEFORE restoring (with cooperative Stop checks).
    const inspection = await inspectSubtreeForQuarantine(expectedPayload, checkStop);
    if (inspection.stoppedEarly) {
      throw Object.assign(new Error('Restore cancelled by Stop or shutdown'), {status: 409, code: 'STOPPED'});
    }
    if (!inspection.walkComplete || inspection.hasReparsePoint) {
      throw Object.assign(new Error('Quarantined payload failed safety walk or contains reparse points'), {
        status: 409,
        code: 'QUARANTINE_INTEGRITY_FAILED',
      });
    }

    const {verifiedFileHashes} = await verifyPayloadIntegrityStrict(manifest, inspection, checkStop);

    // Final Stop / owner-Stop fence immediately before rename.
    const liveBarriersFinal = options.barriers?.refreshBarriers ? options.barriers.refreshBarriers() : liveBarriers0;
    if (checkStop() || liveBarriersFinal?.shouldStop?.() || isScopeStoppedByOwner(manifest, liveBarriersFinal)) {
      throw Object.assign(new Error('Restore cancelled by Stop or shutdown before move'), {status: 409, code: 'STOPPED'});
    }

    // Write durable intent BEFORE irreversible move so persistence failure is idempotently recoverable (G176-R2-07).
    writePendingOpIntent(cfg, {
      version: 1,
      kind: 'restore',
      startedAtUtc: new Date(options.now ?? Date.now()).toISOString(),
      host: storage.hostName,
      quarantineId,
      allocationId: manifest.allocationId,
      projectKey: manifest.projectKey,
      originalPath: manifest.originalPath,
      originalState: manifest.originalState,
      entryDir,
      payloadPath: expectedPayload,
      files: manifest.files,
      bytes: manifest.bytes,
    });

    fs.renameSync(expectedPayload, manifest.originalPath);
    if (options._testHooks?.afterRestoreRenameBeforeIndex) {
      options._testHooks.afterRestoreRenameBeforeIndex();
    }

    const restoredAtUtc = new Date(options.now ?? Date.now()).toISOString();

    mutateDurableStorageIndex(cfg, (idx) => {
      const rec = idx.allocations[manifest.allocationId];
      if (
        !rec ||
        (rec.state !== 'quarantined' && rec.state !== 'rollback_recovery') ||
        rec.quarantineId !== quarantineId ||
        normPath(rec.path) !== normPath(manifest.originalPath)
      ) {
        throw Object.assign(new Error('Durable allocation CAS failed after restore rename'), {
          status: 409,
          code: 'QUARANTINE_DURABLE_MISMATCH',
        });
      }
      rec.state = manifest.originalState;
      rec.quarantineId = null;
      rec.quarantinedAtUtc = null;
    });

    const freshQIndex = readQuarantineIndex(quarantineRoot);
    delete freshQIndex.items[quarantineId];
    saveQuarantineIndex(quarantineRoot, freshQIndex);

    clearPendingOpIntent(cfg);

    try {
      const manifestPath = path.join(entryDir, 'quarantine-manifest.json');
      if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
      const recoveryPath = path.join(entryDir, 'rollback-recovery.json');
      if (fs.existsSync(recoveryPath)) fs.unlinkSync(recoveryPath);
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
      verifiedFileHashes,
      treeSha256: manifest.treeSha256,
      ...(manifest.contentSha256 ? {contentSha256: manifest.contentSha256} : {}),
    });

    return {
      ok: true,
      quarantineId,
      allocationId: manifest.allocationId,
      projectKey: manifest.projectKey,
      restoredPath: manifest.originalPath,
      files: manifest.files,
      bytes: manifest.bytes,
      verifiedFileHashes,
      treeSha256: manifest.treeSha256,
      ...(manifest.contentSha256 ? {contentSha256: manifest.contentSha256} : {}),
      restoredAtUtc,
    };
  });
}

async function safeDeleteDirectoryNoReparse(
  rootBound: string,
  targetDir: string,
  shouldStop?: () => boolean,
): Promise<void> {
  const fullTarget = path.resolve(targetDir);
  if (!isWithinStorageRoot(rootBound, fullTarget) || normPath(fullTarget) === normPath(rootBound)) {
    throw new Error(`Refusing to delete path outside quarantine root: ${fullTarget}`);
  }
  assertNoReparseInChain(fullTarget);
  const check = await inspectSubtreeForQuarantine(fullTarget, shouldStop);
  if (check.stoppedEarly) {
    throw Object.assign(new Error('Purge cancelled by Stop or shutdown'), {status: 409, code: 'STOPPED'});
  }
  if (check.hasReparsePoint || !check.walkComplete) {
    throw new Error(`Refusing to delete directory with reparse points or incomplete walk: ${fullTarget}`);
  }
  if (process.platform === 'win32') {
    for (const entry of check.entries) {
      if (shouldStop?.()) {
        throw Object.assign(new Error('Purge cancelled by Stop or shutdown'), {status: 409, code: 'STOPPED'});
      }
      try {
        await fs.promises.chmod(entry.fullPath, 0o666);
      } catch {}
    }
  }
  if (shouldStop?.()) {
    throw Object.assign(new Error('Purge cancelled by Stop or shutdown'), {status: 409, code: 'STOPPED'});
  }
  await fs.promises.rm(fullTarget, {recursive: true, force: false, maxRetries: 3, retryDelay: 100});
}

export async function purgeExpiredQuarantine(
  cfg: Config,
  options: {
    now?: number;
    hostNameOverride?: string;
    allowCustomRoots?: boolean;
    projectKey?: string;
    quarantineIds?: readonly string[];
    expiredOnly?: boolean;
    shouldStop?: () => boolean;
    barriers?: QuarantineBarriers;
    _testHooks?: {
      afterPurgeDeleteBeforeIndex?: () => void;
    };
  } = {},
): Promise<QuarantinePurgeResult> {
  const projectFilter = validateOptionalProjectFilter(options.projectKey);
  const expiredOnly = options.expiredOnly !== false;
  if (!expiredOnly) {
    if (
      !Array.isArray(options.quarantineIds) ||
      options.quarantineIds.length === 0 ||
      options.quarantineIds.some((id) => !isValidQuarantineEntryId(id))
    ) {
      throw Object.assign(
        new Error('Early purge requires an explicit non-empty list of valid quarantineIds'),
        {status: 400, code: 'EARLY_PURGE_SELECTION_REQUIRED'},
      );
    }
  } else if (options.quarantineIds !== undefined) {
    if (
      !Array.isArray(options.quarantineIds) ||
      options.quarantineIds.length === 0 ||
      options.quarantineIds.some((id) => !isValidQuarantineEntryId(id))
    ) {
      throw Object.assign(new Error('quarantineIds must be a non-empty array of valid quarantine IDs'), {
        status: 400,
        code: 'INVALID_QUARANTINE_ID',
      });
    }
  }

  const loaded = loadValidatedStoragePaths(cfg, {
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
    minFreeBytes: 0,
  });
  if (!loaded.ok) {
    throw Object.assign(new Error(loaded.warning || 'Storage policy unavailable'), {
      status: 409,
      code: 'STORAGE_POLICY_UNAVAILABLE',
    });
  }
  const storage = loaded.paths;
  const now = options.now ?? Date.now();
  const {quarantineTtlDays} = resolveEffectiveQuarantinePolicy(storage);
  const policyRetentionFloorMs = quarantineTtlDays * 86_400_000;
  const quarantineRoot = quarantineRootForStorage(storage);

  return withQuarantineLock(cfg, async () => {
    reconcilePendingOpIntentLocked(cfg, quarantineRoot, storage);
    if (!fs.existsSync(quarantineRoot)) {
      return {ok: true, purged: [], skipped: [], errors: [], stoppedEarly: false, freedBytes: 0};
    }
    assertNoReparseInChain(quarantineRoot);
    const qIndex = readQuarantineIndex(quarantineRoot);
    const filterIds = options.quarantineIds ? new Set(options.quarantineIds) : null;
    const projectFilterLow = projectFilter ? projectFilter.toLowerCase() : null;

    const purged: QuarantinePurgeResult['purged'] = [];
    const skipped: QuarantinePurgeResult['skipped'] = [];
    const errors: QuarantinePurgeResult['errors'] = [];
    let stoppedEarly = false;
    let freedBytes = 0;

    const checkStopNow = () => Boolean(options.shouldStop?.() || options.barriers?.shouldStop?.());

    for (const [qid, indexEntry] of Object.entries(qIndex.items)) {
      if (filterIds && !filterIds.has(qid)) continue;
      if (projectFilterLow && String(indexEntry?.projectKey || '').toLowerCase() !== projectFilterLow) continue;
      if (checkStopNow()) {
        stoppedEarly = true;
        break;
      }

      if (!isValidQuarantineEntryId(qid)) {
        errors.push({quarantineId: qid, error: 'invalid_quarantine_id_in_index'});
        continue;
      }

      const entryDir = path.join(quarantineRoot, qid);
      if (!isWithinStorageRoot(quarantineRoot, entryDir) || normPath(entryDir) === normPath(quarantineRoot)) {
        errors.push({quarantineId: qid, error: 'quarantine_path_escapes_root'});
        continue;
      }
      if (!fs.existsSync(entryDir)) {
        errors.push({quarantineId: qid, error: 'quarantine_entry_missing_reconcile_required'});
        continue;
      }

      // G176-R2-05: Protected rollback-recovery entries MUST NEVER be purged automatically!
      if (
        indexEntry.recoveryProtected === true ||
        fs.existsSync(path.join(entryDir, 'rollback-recovery.json'))
      ) {
        skipped.push({quarantineId: qid, reason: 'rollback_recovery_protected'});
        continue;
      }

      // G176-R2-04: Reject unexpected sibling files/dirs inside entryDir BEFORE deletion.
      let entryChildren: fs.Dirent[];
      try {
        entryChildren = await fs.promises.readdir(entryDir, {withFileTypes: true});
      } catch {
        errors.push({quarantineId: qid, error: 'quarantine_entry_unreadable'});
        continue;
      }
      const unexpectedChildren = entryChildren.filter((d) => {
        if (d.name === 'payload' && d.isDirectory() && !d.isSymbolicLink()) return false;
        if (d.name === 'quarantine-manifest.json' && d.isFile() && !d.isSymbolicLink()) return false;
        return true;
      });
      if (unexpectedChildren.length > 0) {
        errors.push({
          quarantineId: qid,
          error: `quarantine_unexpected_entry_files: ${unexpectedChildren.map((c) => c.name).join(', ')}`,
        });
        continue;
      }

      // Verify on-disk manifest ownership, host, cache class, and exact payload path.
      const diskCheck = verifyDiskQuarantineManifest(entryDir, qid, storage);
      if (!diskCheck.ok) {
        errors.push({quarantineId: qid, error: `${diskCheck.code}: ${diskCheck.reason}`});
        continue;
      }
      const {manifest, payloadPath} = diskCheck;

      if (manifest.recoveryProtected === true) {
        skipped.push({quarantineId: qid, reason: 'rollback_recovery_protected'});
        continue;
      }

      // G176-R2-03: Compare identity AND quarantine/expiry timestamps across index & disk manifest!
      if (
        manifest.allocationId !== indexEntry.allocationId ||
        manifest.projectKey !== indexEntry.projectKey ||
        manifest.dataClass !== indexEntry.dataClass ||
        normPath(manifest.originalPath) !== normPath(indexEntry.originalPath)
      ) {
        errors.push({quarantineId: qid, error: 'quarantine_index_manifest_mismatch'});
        continue;
      }
      if (
        manifest.quarantinedAtUtc !== indexEntry.quarantinedAtUtc ||
        manifest.expiresAtUtc !== indexEntry.expiresAtUtc
      ) {
        errors.push({quarantineId: qid, error: 'quarantine_timestamp_mismatch'});
        continue;
      }
      if (projectFilterLow && manifest.projectKey.toLowerCase() !== projectFilterLow) {
        continue;
      }

      // G176-R2-09: Honor owner lane & project Stop controls!
      const liveBarriers = options.barriers?.refreshBarriers ? options.barriers.refreshBarriers() : options.barriers;
      if (liveBarriers?.barriersUnavailable) {
        errors.push({quarantineId: qid, error: 'barriers_unavailable'});
        continue;
      }
      if (isScopeStoppedByOwner(manifest, liveBarriers)) {
        skipped.push({quarantineId: qid, reason: 'owner_stopped'});
        continue;
      }

      // Verify durable storage-index record confirms quarantined ownership + exact quarantinedAtUtc!
      const durableIndex = readDurableStorageIndexStrict(cfg);
      const durableRec = durableIndex.allocations[manifest.allocationId];
      if (!durableRec) {
        errors.push({quarantineId: qid, error: 'quarantine_durable_allocation_mismatch'});
        continue;
      }
      if (durableRec.state === 'rollback_recovery') {
        skipped.push({quarantineId: qid, reason: 'rollback_recovery_protected'});
        continue;
      }
      if (
        durableRec.state !== 'quarantined' ||
        durableRec.quarantineId !== qid ||
        durableRec.host !== storage.hostName ||
        durableRec.dataClass !== manifest.dataClass ||
        normPath(durableRec.path) !== normPath(manifest.originalPath) ||
        (durableRec.quarantinedAtUtc ?? null) !== manifest.quarantinedAtUtc
      ) {
        errors.push({quarantineId: qid, error: 'quarantine_durable_allocation_mismatch'});
        continue;
      }

      // G176-R2-03: Validate timestamp ordering AND trusted policy retention floor!
      const qMs = Date.parse(manifest.quarantinedAtUtc);
      const expMs = Date.parse(manifest.expiresAtUtc);
      if (!Number.isFinite(qMs) || !Number.isFinite(expMs) || expMs <= qMs) {
        errors.push({quarantineId: qid, error: 'quarantine_invalid_timestamps'});
        continue;
      }
      if (expiredOnly && (now < expMs || now < qMs + policyRetentionFloorMs)) {
        skipped.push({quarantineId: qid, reason: 'not_expired'});
        continue;
      }

      // G176-R2-04: Verify actual payload contents against manifest BEFORE deleting & derive freedBytes from live verified payload!
      let liveInspection: SubtreeInspection;
      try {
        liveInspection = await inspectSubtreeForQuarantine(payloadPath, checkStopNow);
        if (liveInspection.stoppedEarly) {
          stoppedEarly = true;
          break;
        }
        if (!liveInspection.walkComplete || liveInspection.hasReparsePoint) {
          errors.push({quarantineId: qid, error: 'quarantine_payload_walk_failed'});
          continue;
        }
        await verifyPayloadIntegrityStrict(manifest, liveInspection, checkStopNow);
      } catch (verErr: any) {
        if (verErr?.code === 'STOPPED') {
          stoppedEarly = true;
          break;
        }
        errors.push({
          quarantineId: qid,
          error: `quarantine_payload_mismatch_reconcile_required: ${String(verErr?.message || verErr)}`,
        });
        continue;
      }

      // Re-check owner Stop & cancellation immediately before irreversible deletion.
      const finalBarriers = options.barriers?.refreshBarriers ? options.barriers.refreshBarriers() : liveBarriers;
      if (checkStopNow() || finalBarriers?.shouldStop?.()) {
        stoppedEarly = true;
        break;
      }
      if (isScopeStoppedByOwner(manifest, finalBarriers)) {
        skipped.push({quarantineId: qid, reason: 'owner_stopped'});
        continue;
      }

      try {
        // G176-R2-07: Persist durable purge intent BEFORE deleting directory so index write failure reconciles idempotently.
        writePendingOpIntent(cfg, {
          version: 1,
          kind: 'purge',
          startedAtUtc: new Date(now).toISOString(),
          host: storage.hostName,
          quarantineId: qid,
          allocationId: manifest.allocationId,
          projectKey: manifest.projectKey,
          originalPath: manifest.originalPath,
          entryDir,
          payloadPath,
          files: liveInspection.files,
          bytes: liveInspection.bytes,
        });

        await safeDeleteDirectoryNoReparse(quarantineRoot, entryDir, checkStopNow);

        if (options._testHooks?.afterPurgeDeleteBeforeIndex) {
          options._testHooks.afterPurgeDeleteBeforeIndex();
        }

        const purgedAtUtc = new Date(now).toISOString();
        delete qIndex.items[qid];
        saveQuarantineIndex(quarantineRoot, qIndex);

        mutateDurableStorageIndex(cfg, (idx) => {
          const rec = idx.allocations[manifest.allocationId];
          if (rec && rec.state === 'quarantined' && rec.quarantineId === qid) {
            rec.state = 'purged';
            rec.purgedAtUtc = purgedAtUtc;
          }
        });

        clearPendingOpIntent(cfg);

        appendQuarantineJournal(cfg, {
          event: 'purged',
          atUtc: purgedAtUtc,
          quarantineId: qid,
          allocationId: manifest.allocationId,
          projectKey: manifest.projectKey,
          files: liveInspection.files,
          bytes: liveInspection.bytes,
        });

        freedBytes += liveInspection.bytes;
        purged.push({
          quarantineId: qid,
          allocationId: manifest.allocationId,
          projectKey: manifest.projectKey,
          bytes: liveInspection.bytes,
          files: liveInspection.files,
          purgedAtUtc,
        });
      } catch (err: any) {
        if (err?.code === 'STOPPED') {
          clearPendingOpIntent(cfg);
          stoppedEarly = true;
          break;
        }
        errors.push({quarantineId: qid, error: String(err?.message || err)});
      }
    }

    return {ok: true, purged, skipped, errors, stoppedEarly, freedBytes};
  });
}
