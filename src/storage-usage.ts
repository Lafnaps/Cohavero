import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {Config} from './config.ts';
import type {Conversation, EntitySpec} from './types.ts';
import {
  assertNoReparseInChain,
  compactProjectCacheSegment,
  isValidSingleStorageSegment,
  isWithinStorageRoot,
  loadValidatedStoragePaths,
  readDurableStorageIndex,
  resolveProjectStorageIdentity,
  type StorageAllocationRecord,
  type StorageWatchZoneSpec,
  type ValidatedStoragePaths,
} from './storage-routing.ts';
import {
  QUARANTINE_DIR_NAME,
  evaluateAllocationCandidate,
  listQuarantinedItems,
  resolveEffectiveQuarantinePolicy,
  type QuarantineBarriers,
  type QuarantineStatusSummary,
} from './storage-quarantine.ts';
import {scanVaultHygieneAsync, type VaultHygieneFinding, type VaultHygieneSummary} from './hygiene-audit.ts';

const execFileAsync = promisify(execFile);

const SIZE_CACHE_FILE = 'storage-size-cache.json';
const USAGE_SNAPSHOT_FILE = 'storage-usage-snapshot.json';
const OUT_OF_BOUNDS_LOG = 'out-of-bounds-writes.jsonl';
const MAX_OOB_LINES = 1_000;
const MAX_OOB_BYTES = 1024 * 1024;
const YIELD_EVERY_OPS = 64;
const USAGE_CACHE_TTL_MS = 60_000;
const CLOSED_DIR_CACHE_TTL_MS = 6 * 3_600_000;
const MUTABLE_DIR_CACHE_TTL_MS = 15 * 60_000;
const DEFAULT_USAGE_TIMEOUT_MS = 8_500;
const WINDOWS_SYSTEM_ROOT_FILES = new Set([
  'pagefile.sys',
  'hiberfil.sys',
  'swapfile.sys',
  'dumpstack.log',
  'dumpstack.log.tmp',
  'bootmgr',
  'bootnxt',
  'ntldr',
  'io.sys',
  'msdos.sys',
  'config.sys',
  'autoexec.bat',
  'desktop.ini',
  'thumbs.db',
]);

export interface OutOfBoundsWriteRecord {
  id: string;
  recordedAtUtc: string;
  projectId: string;
  projectKey: string;
  entityId: string;
  laneKey: string;
  conversationId: string;
  taskId: string | null;
  workId: string | null;
  engine: string;
  toolName: string;
  path: string;
}

export interface OutOfBoundsWriteView extends OutOfBoundsWriteRecord {
  exists: boolean;
  bytes: number;
  attribution: 'confirmed_tool_call';
}

export interface PathUsageEntry {
  name: string;
  path: string;
  isDir: boolean;
  bytes: number;
  files: number;
  dirs: number;
  mtimeUtc: string | null;
  truncated: boolean;
  attribution: 'managed_folder' | 'unmarked_in_project_root' | 'unknown';
}

export interface ManagedAllocationUsage {
  allocationId: string;
  dataClass: 'cache_run_temp' | 'cache_task_scratch' | 'task_work';
  projectId: string;
  projectKey: string;
  laneKey: string;
  entityId: string;
  conversationId: string;
  taskKey: string | null;
  workId: string | null;
  runId: string;
  path: string;
  state: StorageAllocationRecord['state'];
  retention: 'keep' | '30d' | 'ephemeral' | null;
  createdAtUtc: string;
  closedAtUtc: string | null;
  reviewAfterUtc: string | null;
  reviewDue: boolean;
  maxActivityUtc: string | null;
  ageDays: number | null;
  bytes: number;
  files: number;
  dirs: number;
  exists: boolean;
  truncated: boolean;
  eligibleForQuarantine: boolean;
  quarantineBlockedReason?: string;
  attribution: 'managed_allocation';
}

export interface ProjectStorageUsage {
  projectKey: string;
  projectId: string | null;
  displayName: string;
  totalBytes: number;
  managedCacheBytes: number;
  reclaimableCacheBytes: number;
  legacyCacheBytes: number;
  managedWorkBytes: number;
  unmarkedWorkBytes: number;
  archivesBytes: number;
  runtimeBytes: number;
  vaultBytes: number;
  managedCache: {
    bytes: number;
    files: number;
    activeCount: number;
    closedCount: number;
    quarantineEligibleCount: number;
    quarantineEligibleBytes: number;
    items: ManagedAllocationUsage[];
  };
  legacyCache: {
    bytes: number;
    files: number;
    dirs: number;
    items: PathUsageEntry[];
  };
  managedWork: {
    bytes: number;
    files: number;
    openCount: number;
    closedCount: number;
    reviewDueCount: number;
    items: ManagedAllocationUsage[];
  };
  unmarkedWork: {
    bytes: number;
    files: number;
    dirs: number;
    items: PathUsageEntry[];
  };
  archives: {bytes: number; files: number; dirs: number; truncated: boolean};
  runtime: {bytes: number; files: number; dirs: number; truncated: boolean};
  vault: {
    bytes: number;
    files: number;
    warningsCount: number;
    topWarnings: VaultHygieneFinding[];
  };
  outOfBoundsWrites: OutOfBoundsWriteView[];
}

export interface SharedZoneItem {
  name: string;
  path: string;
  isDir: boolean;
  bytes: number;
  files: number;
  mtimeUtc: string;
  originHint: 'browser_download' | 'local_write' | 'unknown';
  attribution: 'heuristic_name_match' | 'unknown';
  probableProjectKey?: string;
}

export interface SharedZoneUsage {
  id: string;
  label: string;
  kind: 'downloads' | 'temp' | 'drive_root' | 'custom';
  path: string;
  exists: boolean;
  totalItems: number;
  totalBytes: number;
  recent7dCount: number;
  probableMatchCount: number;
  reparseSkipped: number;
  truncated: boolean;
  items: SharedZoneItem[];
}

export interface StorageUsageSnapshot {
  version: 1;
  capturedAtUtc: string;
  host: string;
  storageOk: boolean;
  storageMode: 'strict' | 'portable';
  storageWarning: string | null;
  roots: {
    root: string;
    work: string;
    cache: string;
    runtime: string;
    archives: string;
    knowledge: string;
  } | null;
  summary: {
    projectCount: number;
    totalManagedCacheBytes: number;
    totalReclaimableCacheBytes: number;
    totalReclaimableCacheCount: number;
    totalLegacyCacheBytes: number;
    totalManagedWorkBytes: number;
    totalUnmarkedWorkBytes: number;
    totalUnmarkedWorkCount: number;
    totalArchivesBytes: number;
    totalRuntimeBytes: number;
    totalVaultBytes: number;
    totalVaultWarnings: number;
    totalOutOfBoundsWrites: number;
    totalSharedZoneBytes: number;
    totalSharedZoneMatches: number;
    totalUnmatchedCacheDirs: number;
  };
  projects: ProjectStorageUsage[];
  sharedZones: SharedZoneUsage[];
  unmatchedCacheDirs: PathUsageEntry[];
  quarantine: QuarantineStatusSummary;
  elapsedMs: number;
  truncated: boolean;
}

interface SizeCacheEntry {
  mtimeMs: number;
  files: number;
  dirs: number;
  bytes: number;
  maxActivityMs: number;
  complete: boolean;
  reparseSkipped: number;
  sampledAtUtc: string;
}

interface SizeCacheFile {
  version: 1;
  entries: Record<string, SizeCacheEntry>;
}

interface WalkBudget {
  maxVisited: number;
  visited: number;
  deadlineMs: number;
  truncated: boolean;
  opsSinceYield: number;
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

const diskCacheGenerationByRuntime = new Map<string, number>();

function runtimeCacheKey(cfg: Pick<Config, 'runtime'>): string {
  return normPath(cfg.runtime);
}

export function bumpStorageDiskCacheGeneration(cfg: Pick<Config, 'runtime'>): number {
  const k = runtimeCacheKey(cfg);
  const next = (diskCacheGenerationByRuntime.get(k) ?? 0) + 1;
  diskCacheGenerationByRuntime.set(k, next);
  return next;
}

function getStorageDiskCacheGeneration(cfg: Pick<Config, 'runtime'>): number {
  return diskCacheGenerationByRuntime.get(runtimeCacheKey(cfg)) ?? 0;
}

function stateFilePath(cfg: Pick<Config, 'runtime'>, name: string): string {
  return path.join(cfg.runtime, 'state', name);
}

function loadSizeCache(cfg: Pick<Config, 'runtime'>): SizeCacheFile {
  const file = stateFilePath(cfg, SIZE_CACHE_FILE);
  try {
    if (!fs.existsSync(file)) return {version: 1, entries: {}};
    assertNoReparseInChain(file);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      return parsed as SizeCacheFile;
    }
  } catch {}
  return {version: 1, entries: {}};
}

function saveSizeCache(cfg: Pick<Config, 'runtime'>, cache: SizeCacheFile): void {
  try {
    const keys = Object.keys(cache.entries);
    if (keys.length > 4_000) {
      const sorted = keys
        .map((k) => [k, cache.entries[k]] as const)
        .sort((a, b) => (a[1].sampledAtUtc || '').localeCompare(b[1].sampledAtUtc || ''));
      for (const [oldKey] of sorted.slice(0, keys.length - 3_000)) {
        delete cache.entries[oldKey];
      }
    }
    const file = stateFilePath(cfg, SIZE_CACHE_FILE);
    assertNoReparseInChain(file);
    atomicWriteJson(file, cache);
  } catch {}
}

export function invalidateSizeCachePaths(
  cfg: Pick<Config, 'runtime'>,
  paths: readonly string[],
): void {
  bumpStorageDiskCacheGeneration(cfg);
  if (!paths.length) return;
  try {
    const cache = loadSizeCache(cfg);
    let dirty = false;
    for (const p of paths) {
      if (!p) continue;
      const k = normPath(p);
      if (Object.hasOwn(cache.entries, k)) {
        delete cache.entries[k];
        dirty = true;
      }
      const parentKey = normPath(path.dirname(path.resolve(p)));
      if (Object.hasOwn(cache.entries, parentKey)) {
        delete cache.entries[parentKey];
        dirty = true;
      }
    }
    if (dirty) saveSizeCache(cfg, cache);
  } catch {}
}

async function measurePathBounded(
  targetPath: string,
  budget: WalkBudget,
  sizeCache: SizeCacheFile,
  options: {
    readCache?: boolean;
    writeCache?: boolean;
    maxCacheAgeMs?: number;
    maxDepth?: number;
    maxLocalEntries?: number;
  } = {},
): Promise<{
  exists: boolean;
  isDir: boolean;
  files: number;
  dirs: number;
  bytes: number;
  mtimeMs: number;
  maxActivityMs: number;
  reparseSkipped: number;
  complete: boolean;
}> {
  const full = path.resolve(targetPath);
  const key = normPath(full);
  try {
    assertNoReparseInChain(full);
  } catch {
    return {
      exists: true,
      isDir: false,
      files: 0,
      dirs: 0,
      bytes: 0,
      mtimeMs: 0,
      maxActivityMs: 0,
      reparseSkipped: 1,
      complete: false,
    };
  }
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(full);
  } catch {
    return {
      exists: false,
      isDir: false,
      files: 0,
      dirs: 0,
      bytes: 0,
      mtimeMs: 0,
      maxActivityMs: 0,
      reparseSkipped: 0,
      complete: true,
    };
  }
  if (rootStat.isSymbolicLink()) {
    return {
      exists: true,
      isDir: false,
      files: 0,
      dirs: 0,
      bytes: 0,
      mtimeMs: rootStat.mtimeMs,
      maxActivityMs: rootStat.mtimeMs,
      reparseSkipped: 1,
      complete: false,
    };
  }
  if (!rootStat.isDirectory()) {
    return {
      exists: true,
      isDir: false,
      files: rootStat.isFile() ? 1 : 0,
      dirs: 0,
      bytes: rootStat.isFile() ? rootStat.size : 0,
      mtimeMs: rootStat.mtimeMs,
      maxActivityMs: rootStat.mtimeMs,
      reparseSkipped: 0,
      complete: true,
    };
  }

  // O(1) cache hit with bounded freshness; deep scans set readCache=false, writeCache=true to refresh stale entries.
  const effectiveMaxAgeMs = options.maxCacheAgeMs ?? CLOSED_DIR_CACHE_TTL_MS;
  if (options.readCache) {
    const cached = sizeCache.entries[key];
    const sampledMs = cached?.sampledAtUtc ? Date.parse(cached.sampledAtUtc) : NaN;
    const cacheAgeOk = Number.isFinite(sampledMs) && Date.now() - sampledMs <= effectiveMaxAgeMs;
    if (cached && cached.complete && cacheAgeOk && Math.abs(cached.mtimeMs - rootStat.mtimeMs) < 1) {
      return {
        exists: true,
        isDir: true,
        files: cached.files,
        dirs: cached.dirs,
        bytes: cached.bytes,
        mtimeMs: rootStat.mtimeMs,
        maxActivityMs: cached.maxActivityMs,
        reparseSkipped: cached.reparseSkipped,
        complete: true,
      };
    }
  }

  const maxDepth = options.maxDepth ?? 16;
  const maxLocalEntries = options.maxLocalEntries ?? 600_000;
  let files = 0;
  let dirs = 0;
  let bytes = 0;
  let maxActivityMs = rootStat.mtimeMs;
  let reparseSkipped = 0;
  let complete = true;
  let localVisited = 0;

  const stack: Array<{dir: string; depth: number}> = [{dir: full, depth: 0}];
  while (stack.length > 0) {
    if (budget.visited >= budget.maxVisited || Date.now() >= budget.deadlineMs || localVisited >= maxLocalEntries) {
      complete = false;
      budget.truncated = true;
      break;
    }
    const cur = stack.pop()!;
    let dh: fs.Dir;
    try {
      dh = await fs.promises.opendir(cur.dir);
    } catch {
      complete = false;
      continue;
    }
    try {
      for await (const entry of dh) {
        budget.visited++;
        localVisited++;
        budget.opsSinceYield++;
        if (budget.opsSinceYield >= YIELD_EVERY_OPS) {
          budget.opsSinceYield = 0;
          await yieldLoop();
        }
        if (budget.visited >= budget.maxVisited || Date.now() >= budget.deadlineMs || localVisited >= maxLocalEntries) {
          complete = false;
          budget.truncated = true;
          break;
        }
        const entryPath = path.join(cur.dir, entry.name);
        try {
          const st = await fs.promises.lstat(entryPath);
          if (st.isSymbolicLink()) {
            reparseSkipped++;
            continue;
          }
          if (st.mtimeMs > maxActivityMs) maxActivityMs = st.mtimeMs;
          if (st.isDirectory()) {
            dirs++;
            if (cur.depth < maxDepth) {
              stack.push({dir: entryPath, depth: cur.depth + 1});
            } else {
              complete = false;
            }
          } else if (st.isFile()) {
            files++;
            bytes += st.size;
          }
        } catch {
          complete = false;
        }
      }
    } catch {
      complete = false;
    }
  }

  if (options.writeCache && complete && reparseSkipped === 0) {
    sizeCache.entries[key] = {
      mtimeMs: rootStat.mtimeMs,
      files,
      dirs,
      bytes,
      maxActivityMs,
      complete: true,
      reparseSkipped,
      sampledAtUtc: new Date().toISOString(),
    };
  } else if (options.writeCache && (!complete || reparseSkipped > 0) && Object.hasOwn(sizeCache.entries, key)) {
    delete sizeCache.entries[key];
  }

  return {
    exists: true,
    isDir: true,
    files,
    dirs,
    bytes,
    mtimeMs: rootStat.mtimeMs,
    maxActivityMs,
    reparseSkipped,
    complete,
  };
}

// --- Out-of-bounds write telemetry (Layer 2A) ---

const recentOobDedupe = new Map<string, number>();

export function readOutOfBoundsWrites(cfg: Pick<Config, 'runtime'>): OutOfBoundsWriteRecord[] {
  const file = stateFilePath(cfg, OUT_OF_BOUNDS_LOG);
  if (!fs.existsSync(file)) return [];
  try {
    assertNoReparseInChain(file);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    const out: OutOfBoundsWriteRecord[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && typeof parsed.path === 'string' && typeof parsed.projectKey === 'string') {
          out.push(parsed as OutOfBoundsWriteRecord);
        }
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

export function recordOutOfBoundsWrite(
  cfg: Pick<Config, 'runtime'>,
  record: Omit<OutOfBoundsWriteRecord, 'id' | 'recordedAtUtc'>,
): OutOfBoundsWriteRecord | null {
  try {
    const dedupeKey = `${record.conversationId}|${record.taskId || ''}|${normPath(record.path)}`;
    const now = Date.now();
    const last = recentOobDedupe.get(dedupeKey);
    if (last && now - last < 10_000) return null;
    recentOobDedupe.set(dedupeKey, now);
    if (recentOobDedupe.size > 500) {
      for (const [k, t] of recentOobDedupe) {
        if (now - t > 60_000) recentOobDedupe.delete(k);
      }
    }

    const full: OutOfBoundsWriteRecord = {
      id: `oob-${randomBytes(5).toString('hex')}`,
      recordedAtUtc: new Date(now).toISOString(),
      ...record,
    };
    const file = stateFilePath(cfg, OUT_OF_BOUNDS_LOG);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    assertNoReparseInChain(file);
    const line = JSON.stringify(full) + '\n';
    let needCompact = false;
    try {
      const st = fs.statSync(file);
      if (st.size + Buffer.byteLength(line) > MAX_OOB_BYTES) needCompact = true;
    } catch {}
    if (needCompact) {
      const existing = fs.existsSync(file)
        ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
        : [];
      const trimmed = existing.slice(-(MAX_OOB_LINES - 1));
      trimmed.push(JSON.stringify(full));
      const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, trimmed.join('\n') + '\n', 'utf8');
      fs.renameSync(tmp, file);
    } else {
      fs.appendFileSync(file, line, 'utf8');
    }
    return full;
  } catch {
    return null;
  }
}

interface PendingToolWrite {
  toolName: string;
  filePaths: string[];
  taskId: string | null;
  workId: string | null;
  createdAtMs: number;
}

const pendingToolWritesByConv = new Map<string, Map<string, PendingToolWrite>>();

export function clearPendingToolWrites(conversationId: string): void {
  pendingToolWritesByConv.delete(conversationId);
}

function getPendingToolMap(conversationId: string): Map<string, PendingToolWrite> {
  let m = pendingToolWritesByConv.get(conversationId);
  if (!m) {
    m = new Map();
    pendingToolWritesByConv.set(conversationId, m);
  }
  if (m.size > 200) {
    const cutoff = Date.now() - 30 * 60_000;
    for (const [k, v] of m) {
      if (v.createdAtMs < cutoff) m.delete(k);
    }
    while (m.size > 200) {
      const oldest = m.keys().next().value;
      if (oldest === undefined) break;
      m.delete(oldest);
    }
  }
  return m;
}

const GEMINI_WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

const CLAUDE_WRITE_TOOLS = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'write_file',
  'edit_file',
]);

function normalizeCandidateWritePath(raw: unknown, cwd: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '/dev/null' || /^nul$/i.test(trimmed)) return null;
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : cwd ? path.resolve(cwd, trimmed) : '';
  if (!resolved || !path.isAbsolute(resolved)) return null;
  return resolved;
}

export function extractWrittenPathsFromToolEvent(
  engine: string,
  method: string,
  payload: any,
  cwd: string,
): Array<{toolName: string; filePath: string}> {
  const results: Array<{toolName: string; filePath: string}> = [];
  const pushIfPath = (toolName: string, raw: unknown) => {
    const resolved = normalizeCandidateWritePath(raw, cwd);
    if (resolved) results.push({toolName, filePath: resolved});
  };

  if (method === 'gemini/tool') {
    const p = payload?.payload && typeof payload.payload === 'object' ? payload.payload : payload || {};
    const status = typeof p?.status === 'string' ? p.status.trim().toLowerCase() : '';
    if (status !== 'completed') return results;
    const name = String(p?.name || '').trim();
    if (GEMINI_WRITE_TOOLS.has(name)) {
      const args = p?.args || p?.rawInput || {};
      pushIfPath(name, args.Path ?? args.TargetFile ?? args.file_path ?? args.path);
    }
    return results;
  }

  if (method === 'item/completed') {
    const item = payload?.item;
    if (!item || typeof item !== 'object') return results;
    if (item.type === 'fileChange') {
      const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
      if (status !== 'completed') return results;
      if (Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          pushIfPath('fileChange', ch?.path ?? ch?.filePath);
        }
      } else {
        pushIfPath('fileChange', item.path ?? item.filePath);
      }
      return results;
    }
    if (item.type === 'toolCall') {
      const name = String(item.name || '').trim();
      if (CLAUDE_WRITE_TOOLS.has(name)) {
        const input = item.input || {};
        pushIfPath(name, input.file_path ?? input.notebook_path ?? input.path ?? input.Path);
      }
      return results;
    }
  }
  void engine;
  return results;
}

/**
 * Lightweight, non-throwing hook for manager-turn-engine.ts:
 * correlates tool invocations with their completion status across Codex, Claude, and Gemini,
 * and records ONLY confirmed successful writes landing outside the lane's allowed project roots.
 */
export function observeToolFileWrites(
  cfg: Config,
  conversation: Pick<Conversation, 'id' | 'engine' | 'project' | 'entity' | 'entityId' | 'cwd' | 'activeTaskId'>,
  method: string,
  payload: any,
  options: {
    spec?: Pick<EntitySpec, 'id' | 'project' | 'entity' | 'charter'>;
    taskId?: string | null;
    workId?: string | null;
    activeRunPaths?: readonly string[];
    hostNameOverride?: string;
    allowCustomRoots?: boolean;
  } = {},
): OutOfBoundsWriteRecord[] {
  const cwd = conversation.cwd || '';
  const pendingMap = getPendingToolMap(conversation.id);
  let confirmedWrites: Array<{toolName: string; filePath: string; taskId?: string | null; workId?: string | null}> = [];

  if (method === 'gemini/tool') {
    // Always inspect the raw ACP tool payload status; src/gemini.ts synthesizes wrapper status='completed'
    // on statusless progress updates for still-open tools (G176-R2-16).
    const p = payload?.payload && typeof payload.payload === 'object' ? payload.payload : payload || {};
    const updateKind = String(p?.sessionUpdate || '');
    const status = typeof p?.status === 'string' ? p.status.trim().toLowerCase() : '';
    const callId = String(p?.toolCallId ?? p?.callId ?? p?.id ?? payload?.title ?? '').trim();
    const name = String(p?.name || '').trim();
    const args = p?.args || p?.rawInput || {};
    const extractedPath = GEMINI_WRITE_TOOLS.has(name)
      ? normalizeCandidateWritePath(args.Path ?? args.TargetFile ?? args.file_path ?? args.path, cwd)
      : null;

    if (updateKind === 'tool_call') {
      if (callId && extractedPath) {
        pendingMap.set(`gemini:${callId}`, {
          toolName: name,
          filePaths: [extractedPath],
          taskId: options.taskId ?? conversation.activeTaskId ?? null,
          workId: options.workId ?? null,
          createdAtMs: Date.now(),
        });
      }
      return [];
    }

    if (updateKind === 'tool_call_update') {
      const pendingKey = callId ? `gemini:${callId}` : '';
      const stashed = pendingKey ? pendingMap.get(pendingKey) : undefined;
      if (status === 'failed' || status === 'error' || status === 'cancelled') {
        if (pendingKey) pendingMap.delete(pendingKey);
        return [];
      }
      if (status !== 'completed') {
        if (pendingKey && extractedPath) {
          if (stashed) {
            if (!stashed.filePaths.includes(extractedPath)) stashed.filePaths.push(extractedPath);
          } else {
            pendingMap.set(pendingKey, {
              toolName: name,
              filePaths: [extractedPath],
              taskId: options.taskId ?? conversation.activeTaskId ?? null,
              workId: options.workId ?? null,
              createdAtMs: Date.now(),
            });
          }
        }
        return [];
      }
      if (pendingKey) pendingMap.delete(pendingKey);
      if (extractedPath) {
        confirmedWrites.push({
          toolName: name,
          filePath: extractedPath,
          taskId: options.taskId ?? stashed?.taskId ?? conversation.activeTaskId ?? null,
          workId: options.workId ?? stashed?.workId ?? null,
        });
      } else if (stashed) {
        for (const fp of stashed.filePaths) {
          confirmedWrites.push({
            toolName: stashed.toolName,
            filePath: fp,
            taskId: stashed.taskId,
            workId: stashed.workId,
          });
        }
      }
    } else {
      return [];
    }
  } else if (method === 'item/completed') {
    const item = payload?.item;
    if (!item || typeof item !== 'object') return [];
    if (item.type === 'fileChange') {
      const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
      if (status !== 'completed') return [];
      const extracted = extractWrittenPathsFromToolEvent(conversation.engine, method, payload, cwd);
      confirmedWrites = extracted.map((e) => ({
        ...e,
        taskId: options.taskId ?? conversation.activeTaskId ?? null,
        workId: options.workId ?? null,
      }));
    } else if (item.type === 'toolCall') {
      const name = String(item.name || '').trim();
      const toolId = String(item.id || '').trim();
      if (toolId && CLAUDE_WRITE_TOOLS.has(name)) {
        const input = item.input || {};
        const fp = normalizeCandidateWritePath(
          input.file_path ?? input.notebook_path ?? input.path ?? input.Path,
          cwd,
        );
        if (fp) {
          pendingMap.set(`claude:${toolId}`, {
            toolName: name,
            filePaths: [fp],
            taskId: options.taskId ?? conversation.activeTaskId ?? null,
            workId: options.workId ?? null,
            createdAtMs: Date.now(),
          });
        }
      }
      return [];
    } else if (item.type === 'toolResult') {
      const toolId = String(item.id || '').trim();
      const pendingKey = toolId ? `claude:${toolId}` : '';
      const stashed = pendingKey ? pendingMap.get(pendingKey) : undefined;
      if (pendingKey) pendingMap.delete(pendingKey);
      if (!stashed) return [];
      if (item.isError === true || item.is_error === true) return [];
      for (const fp of stashed.filePaths) {
        confirmedWrites.push({
          toolName: stashed.toolName,
          filePath: fp,
          taskId: stashed.taskId,
          workId: stashed.workId,
        });
      }
    } else {
      return [];
    }
  } else {
    return [];
  }

  if (!confirmedWrites.length) return [];

  const loaded = loadValidatedStoragePaths(cfg, {
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
    minFreeBytes: 0,
  });
  if (!loaded.ok) return [];
  const storage = loaded.paths;

  let proj: {projectId: string; projectKey: string; vaultDir: string | null};
  try {
    proj = resolveProjectStorageIdentity(cfg, conversation.project, options.spec, {
      canonicalProjectKeys: storage.policy?.canonicalProjectKeys,
      readOnly: true,
    });
  } catch {
    return [];
  }

  const allowedRoots: string[] = [];
  if (conversation.cwd && path.isAbsolute(conversation.cwd)) allowedRoots.push(path.resolve(conversation.cwd));
  allowedRoots.push(path.join(storage.work, proj.projectKey));
  if (storage.ephemeralScratch) {
    allowedRoots.push(path.join(storage.ephemeralScratch, proj.projectKey));
    allowedRoots.push(path.join(storage.ephemeralScratch, compactProjectCacheSegment(proj.projectKey)));
  }
  allowedRoots.push(path.join(storage.cache, proj.projectKey));
  allowedRoots.push(path.join(storage.cache, compactProjectCacheSegment(proj.projectKey)));
  allowedRoots.push(path.join(storage.archives, proj.projectKey));
  allowedRoots.push(path.join(storage.runtime, proj.projectKey));
  if (proj.vaultDir) {
    const absVaultDir = path.isAbsolute(proj.vaultDir)
      ? path.resolve(proj.vaultDir)
      : path.join(storage.knowledge, 'Projects', proj.vaultDir);
    allowedRoots.push(absVaultDir);
  }
  if (options.activeRunPaths) {
    for (const p of options.activeRunPaths) {
      if (p && path.isAbsolute(p)) allowedRoots.push(path.resolve(p));
    }
  }

  const entityId = options.spec?.id || conversation.entityId || conversation.id;
  const laneKey = options.spec?.entity || conversation.entity || 'chat';
  const recorded: OutOfBoundsWriteRecord[] = [];

  for (const cand of confirmedWrites) {
    const resolved = path.resolve(cand.filePath);
    const inAllowedRoot = allowedRoots.some((root) => isWithinStorageRoot(root, resolved));
    if (inAllowedRoot) continue;
    // Allow only canonical cross-project Inbox.md at the project root inside Vault/projects (G176-R2-19).
    if (isCanonicalCrossProjectInboxPath(cfg, storage, resolved)) {
      continue;
    }
    const rec = recordOutOfBoundsWrite(cfg, {
      projectId: proj.projectId,
      projectKey: proj.projectKey,
      entityId,
      laneKey,
      conversationId: conversation.id,
      taskId: cand.taskId ?? options.taskId ?? conversation.activeTaskId ?? null,
      workId: cand.workId ?? options.workId ?? null,
      engine: conversation.engine,
      toolName: cand.toolName,
      path: resolved,
    });
    if (rec) recorded.push(rec);
  }
  return recorded;
}

function isCanonicalCrossProjectInboxPath(
  cfg: Pick<Config, 'projects'>,
  storage: Pick<ValidatedStoragePaths, 'mode' | 'knowledge'>,
  resolvedPath: string,
): boolean {
  if (!storage.knowledge || !isWithinStorageRoot(storage.knowledge, resolvedPath)) {
    return false;
  }
  const rel = path.relative(path.resolve(storage.knowledge), path.resolve(resolvedPath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const segs = rel.split(/[\\/]+/).filter(Boolean);
  const rootIsProjectsDir =
    storage.mode === 'portable' ||
    (Boolean(cfg.projects) && normPath(storage.knowledge) === normPath(cfg.projects));
  if (rootIsProjectsDir) {
    return (
      segs.length === 2 &&
      isValidSingleStorageSegment(segs[0]) &&
      segs[1].toLowerCase() === 'inbox.md'
    );
  }
  return (
    segs.length === 3 &&
    segs[0].toLowerCase() === 'projects' &&
    isValidSingleStorageSegment(segs[1]) &&
    segs[2].toLowerCase() === 'inbox.md'
  );
}

// --- Shared Host Watchlist Zones (Layer 2B: Downloads + Temp + Drive Roots) ---

let cachedDownloadsDir: string | null | undefined;
let downloadsDirPromise: Promise<string | null> | null = null;

export async function resolveSystemDownloadsDirAsync(timeoutMs = 2000): Promise<string | null> {
  if (cachedDownloadsDir !== undefined) return cachedDownloadsDir;
  const cappedMs = Math.max(1, Math.min(2000, Math.floor(timeoutMs)));
  if (process.platform === 'win32' && cappedMs < 50) {
    return null;
  }
  const runProbe = async (): Promise<string | null> => {
    if (process.platform === 'win32') {
      try {
        const {stdout} = await execFileAsync(
          'reg.exe',
          [
            'query',
            'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders',
            '/v',
            '{374DE290-123F-4565-9164-39C4925E467B}',
          ],
          {encoding: 'utf8', timeout: cappedMs, windowsHide: true},
        );
        const match = /REG_(?:EXPAND_)?SZ\s+(.+)$/im.exec(String(stdout || ''));
        if (match && match[1]) {
          const expanded = match[1]
            .trim()
            .replace(/%([^%]+)%/g, (_, envName) => process.env[envName] || `%${envName}%`);
          if (path.isAbsolute(expanded)) {
            cachedDownloadsDir = path.resolve(expanded);
            return cachedDownloadsDir;
          }
        }
      } catch {
        if (cappedMs < 2000) return null;
      }
    }
    const home = os.homedir();
    const fallback = home ? path.join(home, 'Downloads') : null;
    if (cappedMs >= 2000) cachedDownloadsDir = fallback;
    return fallback;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), cappedMs);
    timer.unref();
  });
  const shared = downloadsDirPromise ?? (downloadsDirPromise = runProbe().finally(() => {
    downloadsDirPromise = null;
  }));
  try {
    return await Promise.race([shared, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resolveRealUserTempDir(): string {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'Temp');
  }
  return os.tmpdir();
}

async function buildWatchZonesAsync(
  cfg: Pick<Config, 'testMode'>,
  storage: ValidatedStoragePaths,
  explicitZones: StorageWatchZoneSpec[] | undefined,
  deadlineMs: number,
  budget: WalkBudget,
  resolveDownloadsOverride?: (timeoutMs: number) => Promise<string | null>,
): Promise<StorageWatchZoneSpec[]> {
  if (Date.now() >= deadlineMs) {
    budget.truncated = true;
    return [];
  }
  const configured = explicitZones ?? storage.policy?.watchZones?.[storage.hostName.toUpperCase()];
  if (configured && configured.length > 0 && !resolveDownloadsOverride) return configured;
  if (cfg.testMode && !resolveDownloadsOverride) return [];

  const zones: StorageWatchZoneSpec[] = [];
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs > 0) {
    let probeTimedOut = false;
    const downloads = await (resolveDownloadsOverride
      ? Promise.race([
          resolveDownloadsOverride(remainingMs),
          new Promise<null>((resolve) => {
            const t = setTimeout(() => {
              probeTimedOut = true;
              resolve(null);
            }, remainingMs);
            t.unref();
          }),
        ])
      : resolveSystemDownloadsDirAsync(remainingMs));
    if (probeTimedOut || Date.now() >= deadlineMs) {
      budget.truncated = true;
    } else if (downloads) {
      zones.push({id: 'downloads', label: 'Downloads', path: downloads, kind: 'downloads', maxDepth: 1});
    }
  } else {
    budget.truncated = true;
  }
  const userTemp = resolveRealUserTempDir();
  if (userTemp && !isWithinStorageRoot(storage.cache, userTemp)) {
    zones.push({id: 'user_temp', label: 'User Temp', path: userTemp, kind: 'temp', maxDepth: 1});
  }
  if (storage.mode === 'strict') {
    const seenRoots = new Set<string>();
    for (const p of [storage.root, storage.knowledge]) {
      const rootVol = path.parse(path.resolve(p)).root;
      if (!rootVol) continue;
      const k = rootVol.toLowerCase();
      if (seenRoots.has(k)) continue;
      seenRoots.add(k);
      zones.push({
        id: `root_${k.replace(/[^a-z0-9]/g, '')}`,
        label: `Drive root (${rootVol})`,
        path: rootVol,
        kind: 'drive_root',
        maxDepth: 0,
      });
    }
  }
  return zones;
}

async function detectWindowsZoneOrigin(filePath: string): Promise<'browser_download' | 'local_write' | 'unknown'> {
  if (process.platform !== 'win32') return 'unknown';
  try {
    const content = await fs.promises.readFile(`${filePath}:Zone.Identifier`, 'utf8');
    if (/^\s*ZoneId\s*=\s*[34]\b/im.test(content)) {
      return 'browser_download';
    }
    return 'local_write';
  } catch (err: any) {
    if (err?.code === 'ENOENT') return 'local_write';
    return 'unknown';
  }
}

function matchProbableProjectKey(name: string, knownProjectKeys: readonly string[]): string | undefined {
  const lowName = name.toLowerCase();
  for (const key of knownProjectKeys) {
    if (key.length < 4) continue;
    const escaped = key.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i');
    if (re.test(lowName)) return key;
  }
  return undefined;
}

async function scanSharedWatchZone(
  zone: StorageWatchZoneSpec,
  knownProjectKeys: readonly string[],
  budget: WalkBudget,
  sizeCache: SizeCacheFile,
  now: number,
): Promise<SharedZoneUsage> {
  const full = path.resolve(zone.path);
  const empty: SharedZoneUsage = {
    id: zone.id,
    label: zone.label,
    kind: zone.kind,
    path: full,
    exists: false,
    totalItems: 0,
    totalBytes: 0,
    recent7dCount: 0,
    probableMatchCount: 0,
    reparseSkipped: 0,
    truncated: false,
    items: [],
  };

  try {
    if (zone.kind !== 'drive_root') assertNoReparseInChain(full);
  } catch {
    return {...empty, exists: true, reparseSkipped: 1};
  }

  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(full);
  } catch {
    return empty;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {...empty, exists: true, reparseSkipped: rootStat.isSymbolicLink() ? 1 : 0};
  }

  let totalItems = 0;
  let totalBytes = 0;
  let recent7dCount = 0;
  let probableMatchCount = 0;
  let reparseSkipped = 0;
  let truncated = false;
  const items: SharedZoneItem[] = [];
  const sevenDaysMs = 7 * 86_400_000;

  let dh: fs.Dir;
  try {
    dh = await fs.promises.opendir(full);
  } catch {
    return {...empty, exists: true};
  }

  try {
    for await (const dirent of dh) {
      budget.visited++;
      budget.opsSinceYield++;
      if (budget.opsSinceYield >= YIELD_EVERY_OPS) {
        budget.opsSinceYield = 0;
        await yieldLoop();
      }
      if (budget.visited >= budget.maxVisited || Date.now() >= budget.deadlineMs) {
        truncated = true;
        budget.truncated = true;
        break;
      }

      const name = dirent.name;
      if (zone.kind === 'drive_root') {
        if (name.startsWith('$') || WINDOWS_SYSTEM_ROOT_FILES.has(name.toLowerCase())) continue;
      }

      const entryPath = path.join(full, name);
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(entryPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        reparseSkipped++;
        continue;
      }
      // For drive roots, report only stray top-level files (never walk whole drive subdirectories).
      if (zone.kind === 'drive_root' && !st.isFile()) continue;

      let bytes = 0;
      let files = 0;
      const isDir = st.isDirectory();
      if (st.isFile()) {
        bytes = st.size;
        files = 1;
      } else if (isDir && (zone.maxDepth ?? 1) >= 1) {
        const sub = await measurePathBounded(entryPath, budget, sizeCache, {
          readCache: false,
          writeCache: false,
          maxDepth: zone.maxDepth ?? 1,
          maxLocalEntries: 5_000,
        });
        bytes = sub.bytes;
        files = sub.files;
        reparseSkipped += sub.reparseSkipped;
        if (!sub.complete) truncated = true;
      }

      totalItems++;
      totalBytes += bytes;
      if (now - st.mtimeMs <= sevenDaysMs) recent7dCount++;

      const probableProjectKey = matchProbableProjectKey(name, knownProjectKeys);
      if (probableProjectKey) probableMatchCount++;

      const originHint: SharedZoneItem['originHint'] =
        !isDir && zone.kind === 'downloads'
          ? await detectWindowsZoneOrigin(entryPath)
          : !isDir
            ? 'local_write'
            : 'unknown';

      items.push({
        name,
        path: entryPath,
        isDir,
        bytes,
        files,
        mtimeUtc: new Date(st.mtimeMs).toISOString(),
        originHint,
        attribution: probableProjectKey ? 'heuristic_name_match' : 'unknown',
        ...(probableProjectKey ? {probableProjectKey} : {}),
      });
    }
  } catch {
    truncated = true;
  }

  // Prioritize probable project matches first, then newest / largest items (capped at 60 rows per zone).
  items.sort((a, b) => {
    const aMatch = a.probableProjectKey ? 1 : 0;
    const bMatch = b.probableProjectKey ? 1 : 0;
    if (aMatch !== bMatch) return bMatch - aMatch;
    if (b.mtimeUtc !== a.mtimeUtc) return b.mtimeUtc.localeCompare(a.mtimeUtc);
    return b.bytes - a.bytes;
  });

  return {
    id: zone.id,
    label: zone.label,
    kind: zone.kind,
    path: full,
    exists: true,
    totalItems,
    totalBytes,
    recent7dCount,
    probableMatchCount,
    reparseSkipped,
    truncated,
    items: items.slice(0, 60),
  };
}

// --- Main Collector (Layer 1 + Layer 2 + Quarantine Status) ---

export interface CollectStorageUsageOptions {
  now?: number;
  includeVaultScan?: boolean;
  forceDeepRescan?: boolean;
  persistSnapshot?: boolean;
  hostNameOverride?: string;
  allowCustomRoots?: boolean;
  watchZonesOverride?: StorageWatchZoneSpec[];
  catalogProjects?: ReadonlyArray<{id: string; name: string; dir?: string}>;
  barriers?: QuarantineBarriers;
  timeoutMs?: number;
  maxVisited?: number;
  /** Internal deterministic hooks for concurrency and deadline regression tests. */
  _testHooks?: {
    afterMeasureBeforePersist?: () => Promise<void> | void;
    resolveDownloadsDir?: (timeoutMs: number) => Promise<string | null>;
  };
}

export async function collectStorageUsageSnapshot(
  cfg: Config,
  options: CollectStorageUsageOptions = {},
): Promise<StorageUsageSnapshot> {
  const startedAt = Date.now();
  const absoluteDeadlineMs = startedAt + Math.max(1, options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS);
  const now = options.now ?? Date.now();
  if (options.forceDeepRescan) {
    bumpStorageDiskCacheGeneration(cfg);
  }
  const startDiskGen = getStorageDiskCacheGeneration(cfg);

  const loaded = loadValidatedStoragePaths(cfg, {
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
    minFreeBytes: 0,
  });

  if (!loaded.ok) {
    return {
      version: 1,
      capturedAtUtc: new Date(now).toISOString(),
      host: options.hostNameOverride || os.hostname().toUpperCase(),
      storageOk: false,
      storageMode: loaded.mode,
      storageWarning: loaded.warning || loaded.reason,
      roots: null,
      summary: {
        projectCount: 0,
        totalManagedCacheBytes: 0,
        totalReclaimableCacheBytes: 0,
        totalReclaimableCacheCount: 0,
        totalLegacyCacheBytes: 0,
        totalManagedWorkBytes: 0,
        totalUnmarkedWorkBytes: 0,
        totalUnmarkedWorkCount: 0,
        totalArchivesBytes: 0,
        totalRuntimeBytes: 0,
        totalVaultBytes: 0,
        totalVaultWarnings: 0,
        totalOutOfBoundsWrites: 0,
        totalSharedZoneBytes: 0,
        totalSharedZoneMatches: 0,
        totalUnmatchedCacheDirs: 0,
      },
      projects: [],
      sharedZones: [],
      unmatchedCacheDirs: [],
      quarantine: listQuarantinedItems(cfg, {
        now,
        hostNameOverride: options.hostNameOverride,
        allowCustomRoots: options.allowCustomRoots,
      }),
      elapsedMs: Date.now() - startedAt,
      truncated: false,
    };
  }

  const storage = loaded.paths;
  const sizeCache = loadSizeCache(cfg);
  const budget: WalkBudget = {
    maxVisited: options.maxVisited ?? 900_000,
    visited: 0,
    deadlineMs: absoluteDeadlineMs,
    truncated: Date.now() >= absoluteDeadlineMs,
    opsSinceYield: 0,
  };

  const index = readDurableStorageIndex(cfg);
  const barriers = options.barriers ?? {};
  const {minClosedAgeDays} = resolveEffectiveQuarantinePolicy(storage);
  const minClosedAgeMs = minClosedAgeDays * 86_400_000;
  const quarantine = listQuarantinedItems(cfg, {
    now,
    hostNameOverride: options.hostNameOverride,
    allowCustomRoots: options.allowCustomRoots,
  });
  let simulatedQuarantineBytes = quarantine.usedBytes;

  // Build project registry keyed by case-insensitive projectKey.
  const projectsByKey = new Map<string, ProjectStorageUsage>();
  const projectKeyById = new Map<string, string>();
  const vaultDirByKey = new Map<string, string>();
  const projectKeysByVaultFolder = new Map<string, Set<string>>();

  const ensureProject = (projectKey: string, projectId: string | null = null, displayName?: string): ProjectStorageUsage => {
    const low = projectKey.toLowerCase();
    let existing = projectsByKey.get(low);
    if (!existing) {
      existing = {
        projectKey,
        projectId,
        displayName: displayName || projectKey,
        totalBytes: 0,
        managedCacheBytes: 0,
        reclaimableCacheBytes: 0,
        legacyCacheBytes: 0,
        managedWorkBytes: 0,
        unmarkedWorkBytes: 0,
        archivesBytes: 0,
        runtimeBytes: 0,
        vaultBytes: 0,
        managedCache: {
          bytes: 0,
          files: 0,
          activeCount: 0,
          closedCount: 0,
          quarantineEligibleCount: 0,
          quarantineEligibleBytes: 0,
          items: [],
        },
        legacyCache: {bytes: 0, files: 0, dirs: 0, items: []},
        managedWork: {bytes: 0, files: 0, openCount: 0, closedCount: 0, reviewDueCount: 0, items: []},
        unmarkedWork: {bytes: 0, files: 0, dirs: 0, items: []},
        archives: {bytes: 0, files: 0, dirs: 0, truncated: false},
        runtime: {bytes: 0, files: 0, dirs: 0, truncated: false},
        vault: {bytes: 0, files: 0, warningsCount: 0, topWarnings: []},
        outOfBoundsWrites: [],
      };
      projectsByKey.set(low, existing);
    } else {
      if (!existing.projectId && projectId) existing.projectId = projectId;
      if (displayName && existing.displayName === existing.projectKey) existing.displayName = displayName;
    }
    if (projectId) projectKeyById.set(projectId.toLowerCase(), existing.projectKey);
    return existing;
  };

  for (const [pid, pkey] of Object.entries(storage.policy?.canonicalProjectKeys || {})) {
    ensureProject(pkey, pid);
  }
  for (const [pid, pkey] of Object.entries(index.projectKeyByProjectId || {})) {
    ensureProject(pkey, pid);
  }
  for (const cp of options.catalogProjects || []) {
    const pidLow = cp.id.toLowerCase();
    const mappedKey =
      storage.policy?.canonicalProjectKeys?.[pidLow] ||
      index.projectKeyByProjectId?.[pidLow] ||
      cp.dir ||
      cp.name;
    if (mappedKey) {
      ensureProject(mappedKey, cp.id, cp.name);
      if (cp.dir) {
        const keyLow = mappedKey.toLowerCase();
        const dirLow = cp.dir.toLowerCase();
        vaultDirByKey.set(keyLow, cp.dir);
        let mappedSet = projectKeysByVaultFolder.get(dirLow);
        if (!mappedSet) {
          mappedSet = new Set();
          projectKeysByVaultFolder.set(dirLow, mappedSet);
        }
        mappedSet.add(keyLow);
      }
    }
  }
  for (const rec of Object.values(index.allocations)) {
    ensureProject(rec.projectKey, rec.projectId);
  }

  // Discover projects present in Work / Archives / Runtime directories asynchronously under shared budget.
  const safeListSubdirsAsync = async (root: string): Promise<string[]> => {
    if (Date.now() >= budget.deadlineMs) {
      budget.truncated = true;
      return [];
    }
    try {
      assertNoReparseInChain(root);
      const dirents = await fs.promises.readdir(root, {withFileTypes: true});
      const out: string[] = [];
      for (const d of dirents) {
        budget.visited++;
        budget.opsSinceYield++;
        if (budget.opsSinceYield >= YIELD_EVERY_OPS) {
          budget.opsSinceYield = 0;
          await yieldLoop();
        }
        if (Date.now() >= budget.deadlineMs || budget.visited >= budget.maxVisited) {
          budget.truncated = true;
          break;
        }
        if (d.isDirectory() && !d.isSymbolicLink()) out.push(d.name);
      }
      return out;
    } catch {
      return [];
    }
  };

  for (const dirName of [
    ...(await safeListSubdirsAsync(storage.work)),
    ...(await safeListSubdirsAsync(storage.archives)),
    ...(await safeListSubdirsAsync(storage.runtime)),
  ]) {
    if (dirName.startsWith('_')) continue;
    ensureProject(dirName);
  }

  const compactBucketToProjectKey = new Map<string, string>();
  for (const proj of projectsByKey.values()) {
    compactBucketToProjectKey.set(compactProjectCacheSegment(proj.projectKey).toLowerCase(), proj.projectKey);
  }

  const unmatchedCacheDirs: PathUsageEntry[] = [];
  for (const dirName of await safeListSubdirsAsync(storage.cache)) {
    if (Date.now() >= budget.deadlineMs) {
      budget.truncated = true;
      break;
    }
    if (dirName === QUARANTINE_DIR_NAME || dirName.startsWith('_')) continue;
    const low = dirName.toLowerCase();
    if (!projectsByKey.has(low) && !compactBucketToProjectKey.has(low)) {
      const full = path.join(storage.cache, dirName);
      const measured = await measurePathBounded(full, budget, sizeCache, {
        readCache: !options.forceDeepRescan,
        writeCache: true,
        maxCacheAgeMs: MUTABLE_DIR_CACHE_TTL_MS,
        maxDepth: 6,
      });
      unmatchedCacheDirs.push({
        name: dirName,
        path: full,
        isDir: true,
        bytes: measured.bytes,
        files: measured.files,
        dirs: measured.dirs,
        mtimeUtc: measured.mtimeMs ? new Date(measured.mtimeMs).toISOString() : null,
        truncated: !measured.complete,
        attribution: 'unknown',
      });
    }
  }

  // 1. Measure managed allocations from storage-index.json in deterministic quarantine order
  const managedWorkPathSet = new Set<string>();
  const allocs = Object.values(index.allocations)
    .filter(
      (r) =>
        r.host === storage.hostName &&
        r.state !== 'quarantined' &&
        r.state !== 'rollback_recovery' &&
        r.state !== 'purged',
    )
    .sort((a, b) => (a.closedAtUtc || a.createdAtUtc).localeCompare(b.closedAtUtc || b.createdAtUtc));

  for (const rec of allocs) {
    if (Date.now() >= budget.deadlineMs) {
      budget.truncated = true;
      break;
    }
    const proj = ensureProject(rec.projectKey, rec.projectId);
    const isClosed = rec.state === 'closed' || rec.state === 'closed_error';

    if (rec.dataClass === 'task_work') {
      const measured = await measurePathBounded(rec.path, budget, sizeCache, {
        readCache: isClosed && !options.forceDeepRescan,
        writeCache: isClosed,
        maxCacheAgeMs: CLOSED_DIR_CACHE_TTL_MS,
        maxDepth: 16,
      });
      managedWorkPathSet.add(normPath(rec.path));
      const reviewMs = rec.reviewAfterUtc ? Date.parse(rec.reviewAfterUtc) : NaN;
      const reviewDue = Number.isFinite(reviewMs) && reviewMs <= now;
      const item: ManagedAllocationUsage = {
        allocationId: rec.allocationId,
        dataClass: 'task_work',
        projectId: rec.projectId,
        projectKey: rec.projectKey,
        laneKey: rec.laneKey,
        entityId: rec.entityId,
        conversationId: rec.conversationId,
        taskKey: rec.taskKey ?? null,
        workId: rec.workId ?? null,
        runId: rec.runId,
        path: rec.path,
        state: rec.state,
        retention: rec.retention ?? '30d',
        createdAtUtc: rec.createdAtUtc,
        closedAtUtc: rec.closedAtUtc ?? null,
        reviewAfterUtc: rec.reviewAfterUtc ?? null,
        reviewDue,
        maxActivityUtc: measured.maxActivityMs ? new Date(measured.maxActivityMs).toISOString() : null,
        ageDays: rec.closedAtUtc
          ? Math.round((Math.max(0, now - Date.parse(rec.closedAtUtc)) / 86_400_000) * 100) / 100
          : null,
        bytes: measured.bytes,
        files: measured.files,
        dirs: measured.dirs,
        exists: measured.exists,
        truncated: !measured.complete,
        eligibleForQuarantine: false,
        quarantineBlockedReason: 'work_preserved_by_policy',
        attribution: 'managed_allocation',
      };
      proj.managedWork.items.push(item);
      proj.managedWork.bytes += measured.bytes;
      proj.managedWork.files += measured.files;
      if (isClosed) proj.managedWork.closedCount++;
      else proj.managedWork.openCount++;
      if (reviewDue) proj.managedWork.reviewDueCount++;
      continue;
    }

    // Managed cache (_runs / _scratch): share the authoritative quarantine evaluator & budget simulation
    // so eligibility, nested activity detection, deep trees, and barriers match planManagedCacheQuarantine (G176-R2-13).
    const {candidate, inspection} = await evaluateAllocationCandidate(
      rec,
      storage,
      now,
      minClosedAgeMs,
      barriers,
      {deadlineMs: budget.deadlineMs},
    );
    if (inspection?.timedOut) {
      budget.truncated = true;
    }

    let bytes = candidate.bytes;
    let files = candidate.files;
    let dirs = candidate.dirs;
    let exists = candidate.blockedReason !== 'path_missing';
    let truncated = inspection ? !inspection.walkComplete : false;
    let maxActivityUtc = candidate.maxActivityUtc;
    let ageDays = candidate.ageDays;

    if (!inspection && exists && Date.now() < budget.deadlineMs) {
      const measured = await measurePathBounded(rec.path, budget, sizeCache, {
        readCache: isClosed && !options.forceDeepRescan,
        writeCache: isClosed,
        maxCacheAgeMs: CLOSED_DIR_CACHE_TTL_MS,
        maxDepth: 16,
      });
      bytes = measured.bytes;
      files = measured.files;
      dirs = measured.dirs;
      exists = measured.exists;
      truncated = !measured.complete;
      maxActivityUtc = measured.maxActivityMs ? new Date(measured.maxActivityMs).toISOString() : null;
      const closedAtMs = rec.closedAtUtc ? Date.parse(rec.closedAtUtc) : NaN;
      const latestMs = Number.isFinite(closedAtMs)
        ? Math.max(closedAtMs, measured.maxActivityMs || 0)
        : measured.maxActivityMs || 0;
      ageDays =
        Number.isFinite(closedAtMs) && latestMs > 0
          ? Math.round((Math.max(0, now - latestMs) / 86_400_000) * 100) / 100
          : null;
    }

    let eligibleForQuarantine = candidate.eligible;
    let quarantineBlockedReason = candidate.blockedReason;
    if (eligibleForQuarantine) {
      if (simulatedQuarantineBytes + bytes > quarantine.maxQuarantineBytes) {
        eligibleForQuarantine = false;
        quarantineBlockedReason = 'quarantine_budget_exceeded';
      } else {
        simulatedQuarantineBytes += bytes;
      }
    }

    const item: ManagedAllocationUsage = {
      allocationId: rec.allocationId,
      dataClass: rec.dataClass,
      projectId: rec.projectId,
      projectKey: rec.projectKey,
      laneKey: rec.laneKey,
      entityId: rec.entityId,
      conversationId: rec.conversationId,
      taskKey: rec.taskKey ?? null,
      workId: rec.workId ?? null,
      runId: rec.runId,
      path: rec.path,
      state: rec.state,
      retention: rec.retention ?? 'ephemeral',
      createdAtUtc: rec.createdAtUtc,
      closedAtUtc: rec.closedAtUtc ?? null,
      reviewAfterUtc: rec.reviewAfterUtc ?? null,
      reviewDue: false,
      maxActivityUtc,
      ageDays,
      bytes,
      files,
      dirs,
      exists,
      truncated,
      eligibleForQuarantine,
      ...(quarantineBlockedReason ? {quarantineBlockedReason} : {}),
      attribution: 'managed_allocation',
    };
    proj.managedCache.items.push(item);
    proj.managedCache.bytes += bytes;
    proj.managedCache.files += files;
    if (isClosed) proj.managedCache.closedCount++;
    else proj.managedCache.activeCount++;
    if (eligibleForQuarantine) {
      proj.managedCache.quarantineEligibleCount++;
      proj.managedCache.quarantineEligibleBytes += bytes;
    }
  }

  // 2. Scan per-project Legacy Cache, Unmarked Work, Archives, and Runtime under shared deadline
  for (const proj of projectsByKey.values()) {
    if (Date.now() >= budget.deadlineMs) {
      budget.truncated = true;
      break;
    }
    const projCacheDir = path.join(storage.cache, proj.projectKey);
    if (fs.existsSync(projCacheDir)) {
      try {
        assertNoReparseInChain(projCacheDir);
        const entries = await fs.promises.readdir(projCacheDir, {withFileTypes: true});
        for (const ent of entries) {
          if (Date.now() >= budget.deadlineMs) {
            budget.truncated = true;
            break;
          }
          if (ent.name === '_runs' || ent.name === '_scratch' || ent.name === QUARANTINE_DIR_NAME) continue;
          const full = path.join(projCacheDir, ent.name);
          const measured = await measurePathBounded(full, budget, sizeCache, {
            readCache: !options.forceDeepRescan,
            writeCache: true,
            maxCacheAgeMs: MUTABLE_DIR_CACHE_TTL_MS,
            maxDepth: 8,
            maxLocalEntries: 50_000,
          });
          proj.legacyCache.bytes += measured.bytes;
          proj.legacyCache.files += measured.files;
          proj.legacyCache.dirs += measured.dirs + (measured.isDir ? 1 : 0);
          proj.legacyCache.items.push({
            name: ent.name,
            path: full,
            isDir: measured.isDir,
            bytes: measured.bytes,
            files: measured.files,
            dirs: measured.dirs,
            mtimeUtc: measured.mtimeMs ? new Date(measured.mtimeMs).toISOString() : null,
            truncated: !measured.complete,
            attribution: 'unmarked_in_project_root',
          });
        }
      } catch {}
    }

    const projWorkDir = path.join(storage.work, proj.projectKey);
    if (Date.now() < budget.deadlineMs && fs.existsSync(projWorkDir)) {
      try {
        assertNoReparseInChain(projWorkDir);
        const entries = await fs.promises.readdir(projWorkDir, {withFileTypes: true});
        for (const ent of entries) {
          if (Date.now() >= budget.deadlineMs) {
            budget.truncated = true;
            break;
          }
          const full = path.join(projWorkDir, ent.name);
          if (managedWorkPathSet.has(normPath(full))) continue;
          const measured = await measurePathBounded(full, budget, sizeCache, {
            readCache: !options.forceDeepRescan,
            writeCache: true,
            maxCacheAgeMs: MUTABLE_DIR_CACHE_TTL_MS,
            maxDepth: 8,
            maxLocalEntries: 50_000,
          });
          proj.unmarkedWork.bytes += measured.bytes;
          proj.unmarkedWork.files += measured.files;
          proj.unmarkedWork.dirs += measured.dirs + (measured.isDir ? 1 : 0);
          proj.unmarkedWork.items.push({
            name: ent.name,
            path: full,
            isDir: measured.isDir,
            bytes: measured.bytes,
            files: measured.files,
            dirs: measured.dirs,
            mtimeUtc: measured.mtimeMs ? new Date(measured.mtimeMs).toISOString() : null,
            truncated: !measured.complete,
            attribution: 'unmarked_in_project_root',
          });
        }
      } catch {}
    }

    const archDir = path.join(storage.archives, proj.projectKey);
    if (Date.now() < budget.deadlineMs && fs.existsSync(archDir)) {
      const m = await measurePathBounded(archDir, budget, sizeCache, {
        readCache: !options.forceDeepRescan,
        writeCache: true,
        maxCacheAgeMs: MUTABLE_DIR_CACHE_TTL_MS,
        maxDepth: 6,
        maxLocalEntries: 50_000,
      });
      proj.archives = {bytes: m.bytes, files: m.files, dirs: m.dirs, truncated: !m.complete};
    }
    const rtDir = path.join(storage.runtime, proj.projectKey);
    if (Date.now() < budget.deadlineMs && fs.existsSync(rtDir)) {
      const m = await measurePathBounded(rtDir, budget, sizeCache, {
        readCache: false,
        writeCache: false,
        maxDepth: 6,
        maxLocalEntries: 50_000,
      });
      proj.runtime = {bytes: m.bytes, files: m.files, dirs: m.dirs, truncated: !m.complete};
    }
  }

  // 3. Optional Vault hygiene scan sliced per project (strict Vault root AND portable cfg.projects root!)
  let vaultSummary: VaultHygieneSummary | null = null;
  if (options.includeVaultScan !== false && storage.knowledge && fs.existsSync(storage.knowledge)) {
    const remainingVaultMs = budget.deadlineMs - Date.now();
    if (remainingVaultMs < 25) {
      budget.truncated = true;
    } else {
      const rootIsProjectsDir =
        storage.mode === 'portable' ||
        (Boolean(cfg.projects) && normPath(storage.knowledge) === normPath(cfg.projects));
      vaultSummary = await scanVaultHygieneAsync(storage.knowledge, {
        maxDepth: 8,
        maxEntries: 40_000,
        timeoutMs: Math.min(2_500, remainingVaultMs),
        topLimit: 50,
        rootIsProjectsDir,
      });
      if (vaultSummary.truncated) budget.truncated = true;
      for (const [folder, agg] of Object.entries(vaultSummary.byProject || {})) {
        const folderLow = folder.toLowerCase();
        let targetProj: ProjectStorageUsage | undefined;
        // Prioritize explicit catalog folder-to-project mapping; treat ambiguous folders as unattributed (G176-R2-18).
        const mappedKeys = projectKeysByVaultFolder.get(folderLow);
        if (mappedKeys) {
          if (mappedKeys.size === 1) {
            const [onlyKey] = mappedKeys;
            targetProj = projectsByKey.get(onlyKey);
          }
        } else {
          const inferred = projectsByKey.get(folderLow);
          if (inferred) {
            const explicitDir = vaultDirByKey.get(folderLow);
            if (!explicitDir || explicitDir.toLowerCase() === folderLow) {
              targetProj = inferred;
            }
          }
        }
        if (targetProj) {
          targetProj.vault.bytes += agg.bytes;
          targetProj.vault.files += agg.files;
          targetProj.vault.warningsCount += agg.warningsCount;
          for (const w of agg.topWarnings) {
            if (targetProj.vault.topWarnings.length < 15) {
              targetProj.vault.topWarnings.push(w);
            }
          }
        }
      }
    }
  }

  // 4. Out-of-bounds confirmed tool writes with async live file stat under shared deadline
  const oobRecords = readOutOfBoundsWrites(cfg);
  for (const rec of oobRecords) {
    const proj = ensureProject(rec.projectKey, rec.projectId);
    let exists = false;
    let bytes = 0;
    if (Date.now() < budget.deadlineMs) {
      try {
        const st = await fs.promises.lstat(rec.path);
        exists = true;
        if (st.isFile()) bytes = st.size;
      } catch {}
    }
    proj.outOfBoundsWrites.push({
      ...rec,
      exists,
      bytes,
      attribution: 'confirmed_tool_call',
    });
  }

  // 5. Finalize per-project totals & sort (including Vault bytes)
  const projects: ProjectStorageUsage[] = [];
  for (const proj of projectsByKey.values()) {
    proj.managedCache.items.sort((a, b) => b.bytes - a.bytes);
    proj.legacyCache.items.sort((a, b) => b.bytes - a.bytes);
    proj.managedWork.items.sort((a, b) => b.bytes - a.bytes);
    proj.unmarkedWork.items.sort((a, b) => b.bytes - a.bytes);
    proj.outOfBoundsWrites.sort((a, b) => b.recordedAtUtc.localeCompare(a.recordedAtUtc));

    proj.managedCacheBytes = proj.managedCache.bytes;
    proj.reclaimableCacheBytes = proj.managedCache.quarantineEligibleBytes;
    proj.legacyCacheBytes = proj.legacyCache.bytes;
    proj.managedWorkBytes = proj.managedWork.bytes;
    proj.unmarkedWorkBytes = proj.unmarkedWork.bytes;
    proj.archivesBytes = proj.archives.bytes;
    proj.runtimeBytes = proj.runtime.bytes;
    proj.vaultBytes = proj.vault.bytes;
    proj.totalBytes =
      proj.managedCacheBytes +
      proj.legacyCacheBytes +
      proj.managedWorkBytes +
      proj.unmarkedWorkBytes +
      proj.archivesBytes +
      proj.runtimeBytes +
      proj.vaultBytes;

    // Include project if it has any storage footprint, alerts, or belongs to known catalog.
    if (
      proj.totalBytes > 0 ||
      proj.managedCache.items.length > 0 ||
      proj.managedWork.items.length > 0 ||
      proj.unmarkedWork.items.length > 0 ||
      proj.outOfBoundsWrites.length > 0 ||
      proj.vault.warningsCount > 0 ||
      proj.projectId
    ) {
      projects.push(proj);
    }
  }
  projects.sort((a, b) => b.totalBytes - a.totalBytes || a.projectKey.localeCompare(b.projectKey));
  unmatchedCacheDirs.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));

  // 6. Layer 2B: Shared Watchlist Zones (Downloads / Temp / Drive roots) under shared deadline
  const knownKeys = projects.map((p) => p.projectKey);
  const sharedZones: SharedZoneUsage[] = [];
  if (Date.now() >= budget.deadlineMs) {
    budget.truncated = true;
  } else {
    const watchZones = await buildWatchZonesAsync(
      cfg,
      storage,
      options.watchZonesOverride,
      budget.deadlineMs,
      budget,
      options._testHooks?.resolveDownloadsDir,
    );
    for (const zone of watchZones) {
      if (Date.now() >= budget.deadlineMs) {
        budget.truncated = true;
        break;
      }
      sharedZones.push(await scanSharedWatchZone(zone, knownKeys, budget, sizeCache, now));
    }
  }

  if (options._testHooks?.afterMeasureBeforePersist) {
    await options._testHooks.afterMeasureBeforePersist();
  }

  // Fence persistent cache & snapshot publication against concurrent deep scans or invalidations (G176-R2-15).
  const canPersistDisk = getStorageDiskCacheGeneration(cfg) === startDiskGen;
  if (canPersistDisk) {
    saveSizeCache(cfg, sizeCache);
  }

  const snapshot: StorageUsageSnapshot = {
    version: 1,
    capturedAtUtc: new Date(now).toISOString(),
    host: storage.hostName,
    storageOk: true,
    storageMode: storage.mode,
    storageWarning: null,
    roots: {
      root: storage.root,
      work: storage.work,
      cache: storage.cache,
      runtime: storage.runtime,
      archives: storage.archives,
      knowledge: storage.knowledge,
    },
    summary: {
      projectCount: projects.length,
      totalManagedCacheBytes: projects.reduce((s, p) => s + p.managedCacheBytes, 0),
      totalReclaimableCacheBytes: projects.reduce((s, p) => s + p.reclaimableCacheBytes, 0),
      totalReclaimableCacheCount: projects.reduce((s, p) => s + p.managedCache.quarantineEligibleCount, 0),
      totalLegacyCacheBytes: projects.reduce((s, p) => s + p.legacyCacheBytes, 0),
      totalManagedWorkBytes: projects.reduce((s, p) => s + p.managedWorkBytes, 0),
      totalUnmarkedWorkBytes: projects.reduce((s, p) => s + p.unmarkedWorkBytes, 0),
      totalUnmarkedWorkCount: projects.reduce((s, p) => s + p.unmarkedWork.items.length, 0),
      totalArchivesBytes: projects.reduce((s, p) => s + p.archivesBytes, 0),
      totalRuntimeBytes: projects.reduce((s, p) => s + p.runtimeBytes, 0),
      totalVaultBytes: vaultSummary?.scannedBytes ?? 0,
      totalVaultWarnings: vaultSummary?.warningsCount ?? 0,
      totalOutOfBoundsWrites: projects.reduce((s, p) => s + p.outOfBoundsWrites.length, 0),
      totalSharedZoneBytes: sharedZones.reduce((s, z) => s + z.totalBytes, 0),
      totalSharedZoneMatches: sharedZones.reduce((s, z) => s + z.probableMatchCount, 0),
      totalUnmatchedCacheDirs: unmatchedCacheDirs.length,
    },
    projects,
    sharedZones,
    unmatchedCacheDirs,
    quarantine,
    elapsedMs: Date.now() - startedAt,
    truncated: budget.truncated,
  };

  if (options.persistSnapshot !== false && canPersistDisk) {
    try {
      const snapFile = stateFilePath(cfg, USAGE_SNAPSHOT_FILE);
      assertNoReparseInChain(snapFile);
      atomicWriteJson(snapFile, snapshot);
    } catch {}
  }

  return snapshot;
}

// --- In-memory TTL + in-flight deduplication cache for GET /api/storage/usage ---

interface UsageCacheBucket {
  generation: number;
  entries: Map<string, {at: number; snapshot: StorageUsageSnapshot}>;
  inflight: Map<string, {generation: number; promise: Promise<StorageUsageSnapshot>}>;
}

const usageCacheByState = new WeakMap<object, UsageCacheBucket>();

function getUsageBucket(keyObj: object): UsageCacheBucket {
  let b = usageCacheByState.get(keyObj);
  if (!b) {
    b = {generation: 0, entries: new Map(), inflight: new Map()};
    usageCacheByState.set(keyObj, b);
  }
  return b;
}

export function invalidateStorageUsageCache(keyObj: object, cfg?: Pick<Config, 'runtime'>): void {
  if (cfg) bumpStorageDiskCacheGeneration(cfg);
  const b = usageCacheByState.get(keyObj);
  if (b) {
    b.generation++;
    b.entries.clear();
    b.inflight.clear();
  }
}

export async function readCachedStorageUsageSnapshot(
  keyObj: object,
  cacheKey: string,
  loader: () => Promise<StorageUsageSnapshot>,
  options: {ttlMs?: number; forceRefresh?: boolean; now?: number} = {},
): Promise<{snapshot: StorageUsageSnapshot; hit: boolean}> {
  const ttlMs = options.ttlMs ?? USAGE_CACHE_TTL_MS;
  const now = options.now ?? Date.now();
  const bucket = getUsageBucket(keyObj);

  if (!options.forceRefresh) {
    const cached = bucket.entries.get(cacheKey);
    if (cached && now >= cached.at && now - cached.at < ttlMs) {
      return {snapshot: cached.snapshot, hit: true};
    }
    const existing = bucket.inflight.get(cacheKey);
    if (existing && existing.generation === bucket.generation) {
      return {snapshot: await existing.promise, hit: true};
    }
  } else {
    bucket.generation++;
    bucket.inflight.delete(cacheKey);
  }

  const startGeneration = bucket.generation;
  const promise = loader();
  bucket.inflight.set(cacheKey, {generation: startGeneration, promise});
  try {
    const snapshot = await promise;
    if (bucket.generation === startGeneration) {
      bucket.entries.set(cacheKey, {at: options.now ?? Date.now(), snapshot});
    }
    return {snapshot, hit: false};
  } finally {
    const cur = bucket.inflight.get(cacheKey);
    if (cur && cur.promise === promise) {
      bucket.inflight.delete(cacheKey);
    }
  }
}
