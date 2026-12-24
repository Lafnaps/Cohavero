import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {getLoadedConfigFile, resolveConfigFilePath, type Config} from './config.ts';
import type {Conversation, EntitySpec} from './types.ts';
import {
  listProjectManifestReads,
  loadProjectManifest,
  resolveProjectIdentity,
} from './harness-runtime/project-manifest.ts';

export type LaneStorageProfileTier = 'system' | 'standard_scoped' | 'standard';

export interface LaneStorageProfile {
  entity: string;
  tier: LaneStorageProfileTier;
  allowPermanentScheduledTasks: false;
  scopeNote: string;
}

export type StorageRoutingMode = 'strict' | 'portable';

export interface StoragePolicyEntityProfile {
  entityId?: string;
  projectId?: string;
  entityName?: string;
  tier: LaneStorageProfileTier;
  allowPermanentScheduledTasks: false;
  scopeNote: string;
}

export interface ApprovedHostStorageSpec {
  root: string;
  work: string;
  cache: string;
  ephemeralScratch?: string;
  runtime: string;
  archives: string;
  helper: string;
  backups?: string;
  requireSeparateArchivesVolume?: boolean;
}

export interface StorageWatchZoneSpec {
  id: string;
  label: string;
  path: string;
  kind: 'downloads' | 'temp' | 'drive_root' | 'custom';
  maxDepth?: number;
}

export interface StorageQuarantinePolicySpec {
  minClosedAgeDays?: number;
  quarantineTtlDays?: number;
  maxQuarantineBytes?: number;
}

export interface StoragePolicyDocument {
  version: 1;
  directive?: string;
  hosts: Record<string, ApprovedHostStorageSpec>;
  canonicalProjectKeys?: Record<string, string>;
  entityProfiles?: StoragePolicyEntityProfile[];
  watchZones?: Record<string, StorageWatchZoneSpec[]>;
  quarantine?: StorageQuarantinePolicySpec;
}

export interface StoragePolicyTrustRecord {
  version: 1;
  mode: 'strict';
  policyPath: string;
  policySha256: string;
  pathsPath?: string;
}

export interface ValidatedStoragePaths {
  version: 1;
  mode: StorageRoutingMode;
  directive: string | null;
  policySha256: string | null;
  policyVersion: number | null;
  hostName: string;
  configPath: string | null;
  root: string;
  work: string;
  cache: string;
  ephemeralScratch?: string;
  runtime: string;
  archives: string;
  knowledge: string;
  helper: string | null;
  archivesDelivery: string;
  policy: StoragePolicyDocument | null;
}

export type StoragePathsLoadResult =
  | {ok: true; mode: StorageRoutingMode; paths: ValidatedStoragePaths}
  | {
      ok: false;
      mode: StorageRoutingMode;
      strictFailed: boolean;
      reason: string;
      warning: string | null;
      configPath: string | null;
    };

export interface ProjectStorageIdentity {
  projectId: string;
  projectKey: string;
  vaultDir: string | null;
}

export type RunTempState = 'active' | 'closed' | 'closed_error' | 'uncertain_reconcile';

export interface LaneRunTempAllocation {
  allocationId: string;
  scratchAllocationId: string;
  runId: string;
  host: string;
  projectId: string;
  projectKey: string;
  entityId: string;
  laneKey: string;
  conversationId: string;
  runTempDir: string;
  runScratchDir: string;
  fallbackReason?: string;
  metaPath: string;
  scratchMetaPath: string;
  createdAtUtc: string;
  childPid: number | null;
  childIdentityStatus: 'observed' | 'unknown';
  childStartUtc: string | null;
  state: RunTempState;
  env: Record<string, string>;
  storage: ValidatedStoragePaths;
  vaultDir: string | null;
  profile: LaneStorageProfile;
}

export interface TaskWorkAllocation {
  allocationId: string;
  reused: boolean;
  host: string;
  projectId: string;
  projectKey: string;
  entityId: string;
  laneKey: string;
  taskKey: string;
  workDir: string;
  laneWorkDir: string;
  scratchDir: string;
  archivesDir: string;
  vaultDir: string | null;
  metaPath: string;
  retention: 'keep' | '30d' | 'ephemeral';
  reviewAfterUtc: string | null;
  createdAtUtc: string;
}

export interface ContributingWorkRecord {
  workId: string | null;
  entityId: string;
  laneKey: string;
  conversationId: string;
  laneWorkDir: string;
  joinedAtUtc: string;
}

export interface StorageAllocationRecord {
  version: 1;
  allocationId: string;
  dataClass: 'cache_run_temp' | 'cache_task_scratch' | 'task_work';
  host: string;
  projectId: string;
  projectKey: string;
  entityId: string;
  laneKey: string;
  conversationId: string;
  taskKey?: string | null;
  workId?: string | null;
  contributingWorks?: ContributingWorkRecord[];
  runId: string;
  path: string;
  createdAtUtc: string;
  closedAtUtc?: string | null;
  state:
    | 'active'
    | 'open'
    | 'closed'
    | 'closed_error'
    | 'uncertain_reconcile'
    | 'quarantined'
    | 'rollback_recovery'
    | 'purged';
  retention?: 'keep' | '30d' | 'ephemeral';
  reviewAfterUtc?: string | null;
  resultRefs?: string[];
  childPid?: number | null;
  childIdentityStatus?: 'observed' | 'unknown';
  childStartUtc?: string | null;
  quarantineId?: string | null;
  quarantinedAtUtc?: string | null;
  purgedAtUtc?: string | null;
  childScratch?: 'worker-pool' | 'sidecar-audit';
  scratchOwnerPid?: number;
  purgeReason?: 'ephemeral_volume_reset' | 'ephemeral_expired';
}

export interface DurableStorageIndex {
  version: 1;
  projectKeyByProjectId: Record<string, string>;
  allocations: Record<string, StorageAllocationRecord>;
}

export interface WorkspaceMetaFile {
  version: 1;
  allocationId: string;
  host: string;
  projectId: string;
  projectKey: string;
  entityId: string;
  laneKey: string;
  conversationId: string;
  taskId: string | null;
  workId: string | null;
  contributingWorks?: ContributingWorkRecord[];
  runId: string;
  owner: string;
  state:
    | 'active'
    | 'open'
    | 'closed'
    | 'closed_error'
    | 'uncertain_reconcile'
    | 'quarantined'
    | 'rollback_recovery'
    | 'purged';
  createdAtUtc: string;
  closedAtUtc: string | null;
  reviewAfterUtc: string | null;
  retention: 'keep' | '30d' | 'ephemeral';
  dataClass: 'cache_run_temp' | 'cache_task_scratch' | 'task_work';
  reproducibilityBasis: string;
  summary: string;
  resultRefs: string[];
  protection: 'managed_step1_no_delete' | 'work_preserved_default';
  childPid?: number | null;
  childIdentityStatus?: 'observed' | 'unknown';
  childStartUtc?: string | null;
}

const RESERVED_WINDOWS_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

const DEFAULT_MIN_FREE_BYTES = 256 * 1024 * 1024;
const MAX_TEMP_PATH_CHARS = 136;
const MAX_LEDGER_LINES = 2_000;
const MAX_LEDGER_BYTES = 2 * 1024 * 1024;
const DEFAULT_STANDARD_SCOPE_NOTE = 'standard project boundaries without permanent extensions';
const DEFAULT_SYSTEM_SCOPE_NOTE = 'host diagnostics within mandate without privilege escalation';

function shortHash(value: string, len = 6): string {
  return createHash('sha256').update(value).digest('hex').slice(0, len);
}

/** Deterministic compact Cache project bucket used by compactRunParent on long Windows paths. */
export function compactProjectCacheSegment(projectKey: string): string {
  return `p-${shortHash(projectKey, 8)}`;
}

/** Deterministic compact Cache lane bucket used by compactRunParent on long Windows paths. */
export function compactLaneCacheSegment(laneKey: string): string {
  return `l-${shortHash(laneKey, 8)}`;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function normPath(p: string): string {
  const full = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

export function isWithinStorageRoot(root: string, candidate: string): boolean {
  return isWithinRoot(root, candidate);
}

function isWithinRoot(root: string, candidate: string): boolean {
  const r = normPath(root);
  const c = normPath(candidate);
  return c === r || c.startsWith(r + path.sep);
}

function pathsOverlap(a: string, b: string): boolean {
  return isWithinRoot(a, b) || isWithinRoot(b, a);
}

function areDifferentPhysicalVolumes(rootPath: string, archivesPath: string): boolean {
  const rootVol = path.parse(rootPath).root.toLowerCase();
  const archVol = path.parse(archivesPath).root.toLowerCase();
  if (process.platform === 'win32' && (!archVol || archVol === rootVol)) {
    return false;
  }
  try {
    const stRoot = fs.statSync(rootPath);
    const stArch = fs.statSync(archivesPath);
    if (typeof stRoot.dev === 'number' && typeof stArch.dev === 'number' && stRoot.dev === stArch.dev) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

export function resolveLaneStorageProfile(
  entityName?: string | null,
  context?: {
    entityId?: string | null;
    projectId?: string | null;
    policy?: StoragePolicyDocument | null;
  },
): LaneStorageProfile {
  const clean = (entityName || '').trim() || 'unknown';
  const lowName = clean.toLowerCase();
  const lowEntityId = (context?.entityId || '').trim().toLowerCase();
  const lowProjectId = (context?.projectId || '').trim().toLowerCase();
  const rules = context?.policy?.entityProfiles || [];

  // 1. Exact entityId match (most specific; prevents privilege inheritance by colliding names)
  if (lowEntityId) {
    const byId = rules.find(
      (r) =>
        r.entityId &&
        r.entityId.trim().toLowerCase() === lowEntityId &&
        (!r.projectId || !lowProjectId || r.projectId.trim().toLowerCase() === lowProjectId),
    );
    if (byId) {
      return {
        entity: clean,
        tier: byId.tier,
        allowPermanentScheduledTasks: false,
        scopeNote: byId.scopeNote || (byId.tier === 'system' ? DEFAULT_SYSTEM_SCOPE_NOTE : DEFAULT_STANDARD_SCOPE_NOTE),
      };
    }
  }

  // 2. Exact projectId + entityName match (only for rules that do not pin a different entityId)
  if (lowProjectId) {
    const byProjectAndName = rules.find(
      (r) =>
        !r.entityId &&
        r.projectId &&
        r.projectId.trim().toLowerCase() === lowProjectId &&
        r.entityName &&
        r.entityName.trim().toLowerCase() === lowName,
    );
    if (byProjectAndName) {
      return {
        entity: clean,
        tier: byProjectAndName.tier,
        allowPermanentScheduledTasks: false,
        scopeNote:
          byProjectAndName.scopeNote ||
          (byProjectAndName.tier === 'system' ? DEFAULT_SYSTEM_SCOPE_NOTE : DEFAULT_STANDARD_SCOPE_NOTE),
      };
    }
  }

  // 3. Explicit entityName-only rule (only when neither entityId nor projectId is pinned)
  const byNameOnly = rules.find(
    (r) => !r.entityId && !r.projectId && r.entityName && r.entityName.trim().toLowerCase() === lowName,
  );
  if (byNameOnly) {
    return {
      entity: clean,
      tier: byNameOnly.tier,
      allowPermanentScheduledTasks: false,
      scopeNote:
        byNameOnly.scopeNote ||
        (byNameOnly.tier === 'system' ? DEFAULT_SYSTEM_SCOPE_NOTE : DEFAULT_STANDARD_SCOPE_NOTE),
    };
  }

  return {
    entity: clean,
    tier: 'standard',
    allowPermanentScheduledTasks: false,
    scopeNote: DEFAULT_STANDARD_SCOPE_NOTE,
  };
}

export function sanitizeStorageSegment(raw: string, fallbackId = 'item', maxLen = 36): string {
  const trimmed = (raw || '').trim();
  let cleaned = trimmed
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\s-]+/, '')
    .replace(/[.\s-]+$/, '');

  const altered = cleaned !== trimmed || cleaned.length === 0;
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = 'item';
  }
  const baseUpper = cleaned.split('.')[0].toUpperCase();
  const isReserved = RESERVED_WINDOWS_NAMES.has(baseUpper);
  if (isReserved) {
    cleaned = `x-${cleaned}`;
  }
  const suffixSeed = `${trimmed || fallbackId}|${fallbackId}`;
  if (cleaned.length > maxLen) {
    const h = shortHash(suffixSeed, 6);
    cleaned = `${cleaned.slice(0, Math.max(4, maxLen - 7)).replace(/[.\s-]+$/, '')}-${h}`;
  } else if (altered || isReserved) {
    const h = shortHash(suffixSeed, 6);
    const room = Math.max(4, maxLen - 7);
    cleaned = `${cleaned.slice(0, room).replace(/[.\s-]+$/, '')}-${h}`;
  }
  return cleaned;
}

export function assertNoReparseInChain(targetPath: string): void {
  let cur = path.resolve(targetPath);
  for (let i = 0; i < 64; i++) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Reparse point or symlink rejected in storage path: ${cur}`);
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function findNearestExistingDir(targetPath: string): string | null {
  let cur = path.resolve(targetPath);
  for (let i = 0; i < 64; i++) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return null;
      if (st.isDirectory()) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function checkFreeSpace(targetDir: string, minFreeBytes: number): {ok: boolean; freeBytes?: number; reason?: string} {
  const existing = findNearestExistingDir(targetDir);
  if (!existing) return {ok: false, reason: 'volume_unavailable'};
  try {
    const st = fs.statfsSync(existing);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(freeBytes) || freeBytes < minFreeBytes) {
      return {ok: false, freeBytes, reason: 'insufficient_space'};
    }
    return {ok: true, freeBytes};
  } catch {
    return {ok: false, reason: 'volume_unavailable'};
  }
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, {recursive: true});
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

/** G164-16: First-time metadata publication MUST fail closed (EEXIST) instead of overwriting. */
function createExclusiveJsonFile(filePath: string, data: unknown): void {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', {encoding: 'utf8', flag: 'wx'});
}

/** G164-16: Reserve leaf directory exclusively (non-recursive mkdir) with EEXIST retry. */
function createExclusiveDirectory(
  allowedRoot: string,
  parentDir: string,
  baseLeaf: string,
  maxAttempts = 8,
): {dirPath: string; leaf: string} {
  if (!isWithinRoot(allowedRoot, parentDir)) {
    throw new Error(`Storage parent escaped allowed root: ${parentDir}`);
  }
  assertNoReparseInChain(parentDir);
  fs.mkdirSync(parentDir, {recursive: true});
  assertNoReparseInChain(parentDir);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const leaf = attempt === 0 ? baseLeaf : `${baseLeaf}-${randomBytes(3).toString('hex')}`;
    const candidate = path.join(parentDir, leaf);
    if (!isWithinRoot(allowedRoot, candidate)) {
      throw new Error(`Storage candidate escaped allowed root: ${candidate}`);
    }
    try {
      fs.mkdirSync(candidate); // Non-recursive: atomic OS-level exclusivity (fails EEXIST if already present)
      assertNoReparseInChain(candidate);
      return {dirPath: candidate, leaf};
    } catch (err: any) {
      if (err?.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error(`Unable to exclusively allocate directory under ${parentDir} after ${maxAttempts} attempts`);
}

function verifyDirectoryWritable(dirPath: string): void {
  const probe = path.join(dirPath, `.probe-${randomBytes(4).toString('hex')}`);
  fs.writeFileSync(probe, 'ok', {encoding: 'utf8', flag: 'wx'});
  fs.unlinkSync(probe);
}

export function resolveEffectiveEphemeralRoot(
  storage: Pick<ValidatedStoragePaths, 'cache' | 'ephemeralScratch'>,
  options: {minFreeBytes?: number; ensureDir?: boolean} = {},
): {root: string; fallbackReason?: string} {
  const root = storage.ephemeralScratch;
  if (!root) return {root: storage.cache};
  let reason = 'volume_unavailable';
  try {
    if (!fs.statSync(path.parse(root).root).isDirectory()) throw Error();
    reason = 'unsafe_path';
    assertNoReparseInChain(root);
    reason = 'directory_unavailable';
    if (options.ensureDir !== false) fs.mkdirSync(root, {recursive: true});
    assertNoReparseInChain(root);
    const stat = fs.lstatSync(root, {throwIfNoEntry: false});
    if (stat && !stat.isDirectory()) throw Error();
    // Read-only previews can run before the first allocation on a fresh volume.
    const probe = !stat && options.ensureDir === false ? findNearestExistingDir(root) : root;
    if (!probe) throw Error();
    reason = 'insufficient_space';
    const stats = fs.statfsSync(probe);
    if (stats.bavail * stats.bsize < (options.minFreeBytes ?? 20 * 1024 ** 3)) throw Error();
    reason = 'not_writable';
    if (options.ensureDir !== false) verifyDirectoryWritable(root);
    else fs.accessSync(probe, fs.constants.W_OK);
    return {root};
  } catch {
    if (options.ensureDir !== false) console.warn(`Ephemeral scratch unavailable (${reason}). Using Cache.`);
    return {root: storage.cache, fallbackReason: reason};
  }
}

function withinScratch(storage: Pick<ValidatedStoragePaths, 'cache' | 'ephemeralScratch'>, file: string) {
  return isWithinRoot(storage.cache, file) || !!(storage.ephemeralScratch && isWithinRoot(storage.ephemeralScratch, file));
}

function discoverStorageTrustFile(cfg: Config, explicitTrustFile?: string): string | null {
  if (typeof explicitTrustFile === 'string' && explicitTrustFile.trim()) {
    return path.resolve(explicitTrustFile.trim());
  }
  if (cfg.testMode) return null;
  const loadedConfigFile = getLoadedConfigFile(cfg);
  const envConfigured = Boolean(process.env.AW_CONFIG?.trim() || process.env.AW_ROOT?.trim());
  const configFile = loadedConfigFile || (envConfigured ? resolveConfigFilePath() : null);
  if (!configFile) return null;
  const candidate = path.join(path.dirname(path.resolve(configFile)), 'storage-policy-trust.json');
  return fs.existsSync(candidate) ? candidate : null;
}

function loadTrustRecord(
  trustPath: string,
): {ok: true; trust: StoragePolicyTrustRecord} | {ok: false; reason: string; warning: string} {
  try {
    assertNoReparseInChain(trustPath);
  } catch (err: any) {
    return {ok: false, reason: 'reparse_in_trust_record', warning: String(err?.message || err)};
  }
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(trustPath, 'utf8'));
  } catch (err: any) {
    return {ok: false, reason: 'invalid_trust_record', warning: `Unable to read trust record ${trustPath}: ${String(err?.message || err)}`};
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    raw.version !== 1 ||
    raw.mode !== 'strict' ||
    typeof raw.policyPath !== 'string' ||
    !raw.policyPath.trim() ||
    !path.isAbsolute(raw.policyPath.trim()) ||
    typeof raw.policySha256 !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(raw.policySha256.trim())
  ) {
    return {ok: false, reason: 'invalid_trust_record', warning: `Invalid storage policy trust record schema in ${trustPath}`};
  }
  if (raw.pathsPath !== undefined && (typeof raw.pathsPath !== 'string' || !raw.pathsPath.trim() || !path.isAbsolute(raw.pathsPath.trim()))) {
    return {ok: false, reason: 'invalid_trust_record', warning: `Invalid pathsPath in trust record ${trustPath}`};
  }
  return {
    ok: true,
    trust: {
      version: 1,
      mode: 'strict',
      policyPath: path.resolve(raw.policyPath.trim()),
      policySha256: raw.policySha256.trim().toLowerCase(),
      ...(raw.pathsPath ? {pathsPath: path.resolve(raw.pathsPath.trim())} : {}),
    },
  };
}

export function isStrictStorageConfigured(cfg: Config, explicitTrustFile?: string): boolean {
  if (cfg.restorePendingEnvironmentConfirm === true) return true;
  if (discoverStorageTrustFile(cfg, explicitTrustFile)) return true;
  return (
    cfg.storagePolicyMode === 'strict' ||
    Boolean(cfg.storagePolicyFile?.trim()) ||
    Boolean(cfg.storagePathsFile?.trim())
  );
}

export function loadStoragePolicyDocument(
  policyPath: string,
  expectedSha256?: string | null,
  options: {requireSha256?: boolean} = {},
): {ok: true; policy: StoragePolicyDocument; sha256: string} | {ok: false; reason: string; warning: string} {
  try {
    assertNoReparseInChain(policyPath);
  } catch (err: any) {
    return {ok: false, reason: 'reparse_in_policy', warning: String(err?.message || err)};
  }
  const normalizedExpected = typeof expectedSha256 === 'string' ? expectedSha256.trim().toLowerCase() : '';
  if (options.requireSha256 && !/^[a-f0-9]{64}$/.test(normalizedExpected)) {
    return {
      ok: false,
      reason: 'strict_policy_sha_missing',
      warning: `Strict storage mode requires a trusted 64-hex SHA-256 digest for ${policyPath}`,
    };
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(policyPath);
  } catch (err: any) {
    return {ok: false, reason: 'policy_unavailable', warning: `Unable to read storage policy ${policyPath}: ${String(err?.message || err)}`};
  }
  const actualSha = sha256Hex(bytes);
  if (normalizedExpected && actualSha !== normalizedExpected) {
    return {
      ok: false,
      reason: 'policy_sha256_mismatch',
      warning: `Storage policy digest mismatch for ${policyPath}`,
    };
  }
  let raw: any;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (err: any) {
    return {ok: false, reason: 'invalid_policy_json', warning: `Invalid JSON in storage policy ${policyPath}: ${String(err?.message || err)}`};
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1 || !raw.hosts || typeof raw.hosts !== 'object' || Array.isArray(raw.hosts)) {
    return {ok: false, reason: 'invalid_policy_schema', warning: `Invalid storage policy schema in ${policyPath}`};
  }
  const hosts: Record<string, ApprovedHostStorageSpec> = {};
  for (const [hostKey, spec] of Object.entries(raw.hosts)) {
    const h = hostKey.trim().toUpperCase();
    const s = spec as any;
    if (
      !h ||
      !s ||
      typeof s !== 'object' ||
      Array.isArray(s) ||
      (s.ephemeralScratch !== undefined && (typeof s.ephemeralScratch !== 'string' || !path.isAbsolute(s.ephemeralScratch.trim()))) ||
      !['root', 'work', 'cache', 'runtime', 'archives', 'helper'].every(
        (k) => typeof s[k] === 'string' && s[k].trim().length > 0 && path.isAbsolute(s[k].trim()),
      )
    ) {
      return {ok: false, reason: 'invalid_policy_host_spec', warning: `Invalid host spec '${hostKey}' in storage policy`};
    }
    hosts[h] = {
      root: path.resolve(s.root.trim()),
      work: path.resolve(s.work.trim()),
      cache: path.resolve(s.cache.trim()),
      ...(s.ephemeralScratch ? {ephemeralScratch: path.resolve(s.ephemeralScratch.trim())} : {}),
      runtime: path.resolve(s.runtime.trim()),
      archives: path.resolve(s.archives.trim()),
      helper: path.resolve(s.helper.trim()),
      ...(typeof s.backups === 'string' && s.backups.trim() ? {backups: path.resolve(s.backups.trim())} : {}),
      ...(s.requireSeparateArchivesVolume === true ? {requireSeparateArchivesVolume: true} : {}),
    };
  }
  const canonicalProjectKeys: Record<string, string> = {};
  if (raw.canonicalProjectKeys !== undefined) {
    if (!raw.canonicalProjectKeys || typeof raw.canonicalProjectKeys !== 'object' || Array.isArray(raw.canonicalProjectKeys)) {
      return {ok: false, reason: 'invalid_policy_schema', warning: 'canonicalProjectKeys must be an object'};
    }
    for (const [pid, pkey] of Object.entries(raw.canonicalProjectKeys)) {
      if (typeof pid !== 'string' || !pid.trim() || !isValidSingleStorageSegment(pkey)) {
        return {ok: false, reason: 'invalid_policy_project_key', warning: `Invalid canonicalProjectKeys entry '${pid}'`};
      }
      canonicalProjectKeys[pid.trim().toLowerCase()] = pkey;
    }
  }
  const entityProfiles: StoragePolicyEntityProfile[] = [];
  if (raw.entityProfiles !== undefined) {
    if (!Array.isArray(raw.entityProfiles)) {
      return {ok: false, reason: 'invalid_policy_schema', warning: 'entityProfiles must be an array'};
    }
    for (const entry of raw.entityProfiles) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        !['system', 'standard_scoped', 'standard'].includes(entry.tier) ||
        entry.allowPermanentScheduledTasks !== false ||
        typeof entry.scopeNote !== 'string' ||
        !entry.scopeNote.trim() ||
        (!entry.entityId && !entry.entityName)
      ) {
        return {ok: false, reason: 'invalid_policy_entity_profile', warning: 'Invalid entityProfiles entry in storage policy'};
      }
      entityProfiles.push({
        ...(typeof entry.entityId === 'string' && entry.entityId.trim() ? {entityId: entry.entityId.trim()} : {}),
        ...(typeof entry.projectId === 'string' && entry.projectId.trim() ? {projectId: entry.projectId.trim()} : {}),
        ...(typeof entry.entityName === 'string' && entry.entityName.trim() ? {entityName: entry.entityName.trim()} : {}),
        tier: entry.tier,
        allowPermanentScheduledTasks: false,
        scopeNote: entry.scopeNote.trim(),
      });
    }
  }
  const watchZones: Record<string, StorageWatchZoneSpec[]> = {};
  if (raw.watchZones !== undefined) {
    if (!raw.watchZones || typeof raw.watchZones !== 'object' || Array.isArray(raw.watchZones)) {
      return {ok: false, reason: 'invalid_policy_schema', warning: 'watchZones must be an object'};
    }
    for (const [hostKey, zones] of Object.entries(raw.watchZones)) {
      const h = hostKey.trim().toUpperCase();
      if (!h || !Array.isArray(zones)) {
        return {ok: false, reason: 'invalid_policy_schema', warning: `Invalid watchZones host '${hostKey}'`};
      }
      const parsedZones: StorageWatchZoneSpec[] = [];
      for (const z of zones as any[]) {
        if (
          !z ||
          typeof z !== 'object' ||
          Array.isArray(z) ||
          typeof z.id !== 'string' ||
          !z.id.trim() ||
          typeof z.label !== 'string' ||
          !z.label.trim() ||
          typeof z.path !== 'string' ||
          !z.path.trim() ||
          !path.isAbsolute(z.path.trim()) ||
          !['downloads', 'temp', 'drive_root', 'custom'].includes(z.kind)
        ) {
          return {ok: false, reason: 'invalid_policy_watch_zone', warning: `Invalid watchZones entry for host '${hostKey}'`};
        }
        parsedZones.push({
          id: z.id.trim(),
          label: z.label.trim(),
          path: path.resolve(z.path.trim()),
          kind: z.kind,
          ...(typeof z.maxDepth === 'number' && Number.isInteger(z.maxDepth) && z.maxDepth >= 0 && z.maxDepth <= 4
            ? {maxDepth: z.maxDepth}
            : {}),
        });
      }
      watchZones[h] = parsedZones;
    }
  }
  let quarantine: StorageQuarantinePolicySpec | undefined;
  if (raw.quarantine !== undefined) {
    if (!raw.quarantine || typeof raw.quarantine !== 'object' || Array.isArray(raw.quarantine)) {
      return {ok: false, reason: 'invalid_policy_schema', warning: 'quarantine must be an object'};
    }
    const q = raw.quarantine as any;
    const minClosedAgeDays =
      typeof q.minClosedAgeDays === 'number' && Number.isFinite(q.minClosedAgeDays) && q.minClosedAgeDays >= 1 && q.minClosedAgeDays <= 365
        ? Math.floor(q.minClosedAgeDays)
        : undefined;
    const quarantineTtlDays =
      typeof q.quarantineTtlDays === 'number' && Number.isFinite(q.quarantineTtlDays) && q.quarantineTtlDays >= 1 && q.quarantineTtlDays <= 365
        ? Math.floor(q.quarantineTtlDays)
        : undefined;
    const maxQuarantineBytes =
      typeof q.maxQuarantineBytes === 'number' && Number.isFinite(q.maxQuarantineBytes) && q.maxQuarantineBytes >= 1024 * 1024
        ? Math.floor(q.maxQuarantineBytes)
        : undefined;
    quarantine = {
      ...(minClosedAgeDays !== undefined ? {minClosedAgeDays} : {}),
      ...(quarantineTtlDays !== undefined ? {quarantineTtlDays} : {}),
      ...(maxQuarantineBytes !== undefined ? {maxQuarantineBytes} : {}),
    };
  }
  const directive = typeof raw.directive === 'string' && raw.directive.trim() ? raw.directive.trim() : undefined;
  return {
    ok: true,
    sha256: actualSha,
    policy: {
      version: 1,
      ...(directive ? {directive} : {}),
      hosts,
      canonicalProjectKeys,
      entityProfiles,
      ...(Object.keys(watchZones).length > 0 ? {watchZones} : {}),
      ...(quarantine ? {quarantine} : {}),
    },
  };
}

export function discoverStoragePathsFile(cfg: Config, trust?: StoragePolicyTrustRecord | null): string | null {
  if (trust?.pathsPath) return path.resolve(trust.pathsPath);
  if (typeof cfg.storagePathsFile === 'string' && cfg.storagePathsFile.trim()) {
    return path.resolve(cfg.storagePathsFile.trim());
  }
  return null;
}

function loadPortableStoragePaths(
  cfg: Config,
  options: {hostNameOverride?: string; minFreeBytes?: number},
): StoragePathsLoadResult {
  const hostName = (options.hostNameOverride || cfg.localHostId || os.hostname()).trim().toUpperCase() || 'LOCAL';
  if (!cfg.work?.trim() || !cfg.cache?.trim() || !cfg.runtime?.trim() || !cfg.projects?.trim()) {
    return {
      ok: false,
      mode: 'portable',
      strictFailed: false,
      reason: 'portable_roots_missing',
      warning: 'Portable storage routing requires configured work, cache, runtime, and projects directories',
      configPath: null,
    };
  }
  const work = path.resolve(cfg.work.trim());
  const cache = path.resolve(cfg.cache.trim());
  const runtime = path.resolve(cfg.runtime.trim());
  const knowledge = path.resolve(cfg.projects.trim());
  const archives = path.resolve(
    cfg.archivesPath?.trim() || path.join(path.dirname(work), 'archives'),
  );
  const root = path.dirname(work);

  const distinctRoles = [
    ['work', work],
    ['cache', cache],
    ['runtime', runtime],
    ['knowledge', knowledge],
    ['archives', archives],
  ] as const;
  for (let i = 0; i < distinctRoles.length; i++) {
    for (let j = i + 1; j < distinctRoles.length; j++) {
      if (pathsOverlap(distinctRoles[i][1], distinctRoles[j][1])) {
        return {
          ok: false,
          mode: 'portable',
          strictFailed: false,
          reason: 'overlapping_storage_destinations',
          warning: `Portable storage paths ${distinctRoles[i][0]} and ${distinctRoles[j][0]} must not overlap`,
          configPath: null,
        };
      }
    }
  }

  for (const [label, target] of distinctRoles) {
    try {
      assertNoReparseInChain(target);
    } catch (err: any) {
      return {
        ok: false,
        mode: 'portable',
        strictFailed: false,
        reason: `reparse_in_${label}`,
        warning: String(err?.message || err),
        configPath: null,
      };
    }
  }

  const minFreeBytes = options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
  for (const [label, dir, requireSpace] of [
    ['cache', cache, true],
    ['work', work, true],
    ['runtime', runtime, false],
  ] as const) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dir);
    } catch {
      return {
        ok: false,
        mode: 'portable',
        strictFailed: false,
        reason: `${label}_root_unavailable`,
        warning: `Storage directory ${label} (${dir}) is unavailable`,
        configPath: null,
      };
    }
    if (!st.isDirectory()) {
      return {
        ok: false,
        mode: 'portable',
        strictFailed: false,
        reason: `${label}_not_directory`,
        warning: `Storage path ${label} (${dir}) is not a directory`,
        configPath: null,
      };
    }
    if (requireSpace && minFreeBytes > 0) {
      const space = checkFreeSpace(dir, minFreeBytes);
      if (!space.ok) {
        return {
          ok: false,
          mode: 'portable',
          strictFailed: false,
          reason: `${label}_${space.reason || 'unavailable'}`,
          warning: `Volume unavailable or insufficient free space in ${dir} (${space.reason})`,
          configPath: null,
        };
      }
    }
  }

  return {
    ok: true,
    mode: 'portable',
    paths: {
      version: 1,
      mode: 'portable',
      directive: null,
      policySha256: null,
      policyVersion: null,
      hostName,
      configPath: null,
      root,
      work,
      cache,
      runtime,
      archives,
      knowledge,
      helper: null,
      archivesDelivery: 'local',
      policy: null,
    },
  };
}

export function loadValidatedStoragePaths(
  cfg: Config,
  options: {
    hostNameOverride?: string;
    allowCustomRoots?: boolean;
    minFreeBytes?: number;
    trustFile?: string;
  } = {},
): StoragePathsLoadResult {
  const trustPath = discoverStorageTrustFile(cfg, options.trustFile);
  let trust: StoragePolicyTrustRecord | null = null;
  if (trustPath) {
    const loadedTrust = loadTrustRecord(trustPath);
    if (!loadedTrust.ok) {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: loadedTrust.reason,
        warning: loadedTrust.warning,
        configPath: trustPath,
      };
    }
    trust = loadedTrust.trust;
  }

  if (cfg.restorePendingEnvironmentConfirm === true) {
    return {
      ok: false,
      mode: 'strict',
      strictFailed: true,
      reason: 'restore_environment_unconfirmed',
      warning: 'Restored staging environment requires explicit storage policy rebinding and confirmation before managed operations',
      configPath: trustPath,
    };
  }

  const wantsStrict =
    Boolean(trust) ||
    cfg.storagePolicyMode === 'strict' ||
    Boolean(cfg.storagePolicyFile?.trim()) ||
    Boolean(cfg.storagePathsFile?.trim());

  if (cfg.storagePolicyMode === 'portable' && (trust || cfg.storagePolicyFile?.trim() || cfg.storagePathsFile?.trim())) {
    return {
      ok: false,
      mode: 'strict',
      strictFailed: true,
      reason: 'policy_mode_conflict',
      warning: 'Portable mode conflicts with strict storage policy trust or policy/paths configuration',
      configPath: trustPath || cfg.storagePolicyFile || cfg.storagePathsFile || null,
    };
  }

  if (!wantsStrict) {
    if (cfg.testMode && cfg.storagePolicyMode !== 'portable') {
      return {
        ok: false,
        mode: 'portable',
        strictFailed: false,
        reason: 'test_mode_disabled',
        warning: null,
        configPath: null,
      };
    }
    return loadPortableStoragePaths(cfg, options);
  }

  // Strict mode: never fall back to portable on missing, unreadable, or tampered policy/paths.
  const allowCustomRoots = options.allowCustomRoots ?? Boolean(cfg.testMode && cfg.storagePathsFile && !cfg.storagePolicyFile && !trust);
  const policyPath = trust?.policyPath || (cfg.storagePolicyFile?.trim() ? path.resolve(cfg.storagePolicyFile.trim()) : null);
  const expectedPolicySha = trust?.policySha256 || cfg.storagePolicySha256 || null;

  let loadedPolicy: StoragePolicyDocument | null = null;
  let policySha: string | null = null;
  if (!allowCustomRoots) {
    if (!policyPath) {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: 'strict_policy_missing',
        warning: 'Strict storage mode requires a configured storagePolicyFile',
        configPath: null,
      };
    }
    const pol = loadStoragePolicyDocument(policyPath, expectedPolicySha, {requireSha256: true});
    if (!pol.ok) {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: pol.reason,
        warning: pol.warning,
        configPath: policyPath,
      };
    }
    loadedPolicy = pol.policy;
    policySha = pol.sha256;
  } else if (policyPath) {
    const pol = loadStoragePolicyDocument(policyPath, expectedPolicySha, {requireSha256: !cfg.testMode});
    if (!pol.ok) {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: pol.reason,
        warning: pol.warning,
        configPath: policyPath,
      };
    }
    loadedPolicy = pol.policy;
    policySha = pol.sha256;
  }

  const configPath = discoverStoragePathsFile(cfg, trust);
  if (!configPath) {
    return {
      ok: false,
      mode: 'strict',
      strictFailed: true,
      reason: 'storage_paths_not_found',
      warning: 'Strict storage mode requires storagePathsFile (or trust pathsPath)',
      configPath: null,
    };
  }
  if (policyPath && normPath(policyPath) === normPath(configPath)) {
    return {
      ok: false,
      mode: 'strict',
      strictFailed: true,
      reason: 'policy_and_paths_must_differ',
      warning: 'storagePolicyFile and storagePathsFile must be separate files',
      configPath,
    };
  }

  try {
    assertNoReparseInChain(configPath);
  } catch (err: any) {
    return {ok: false, mode: 'strict', strictFailed: true, reason: 'reparse_in_config', warning: String(err?.message || err), configPath};
  }

  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err: any) {
    return {
      ok: false,
      mode: 'strict',
      strictFailed: true,
      reason: 'invalid_json',
      warning: `Failed to read ${configPath}: ${String(err?.message || err)}`,
      configPath,
    };
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {ok: false, mode: 'strict', strictFailed: true, reason: 'invalid_schema', warning: 'storage-paths.json must be a JSON object', configPath};
  }
  const declaredDirective = typeof raw.Directive === 'string' && raw.Directive.trim() ? raw.Directive.trim() : null;
  if (raw.Version !== 1 || (loadedPolicy?.directive && declaredDirective !== loadedPolicy.directive)) {
    return {
      ok: false,
      mode: 'strict',
      strictFailed: true,
      reason: 'unsupported_version_or_directive',
      warning: `Unexpected version/directive in storage-paths.json (Version=${String(raw.Version)}, Directive=${String(raw.Directive)})`,
      configPath,
    };
  }

  const localHost = (options.hostNameOverride || os.hostname()).trim().toUpperCase();
  const declaredHost = typeof raw.HostName === 'string' ? raw.HostName.trim().toUpperCase() : '';
  if (!declaredHost || declaredHost !== localHost) {
    return {
      ok: false,
      mode: 'strict',
      strictFailed: true,
      reason: 'host_mismatch',
      warning: `HostName in storage-paths.json (${declaredHost || 'empty'}) does not match current host (${localHost})`,
      configPath,
    };
  }

  const requiredFields = ['Root', 'Work', 'Cache', 'Runtime', 'Archives', 'Knowledge', 'Helper'] as const;
  for (const field of [...requiredFields, ...(raw.EphemeralScratch === undefined ? [] : ['EphemeralScratch'])]) {
    if (typeof raw[field] !== 'string' || !raw[field].trim() || !path.isAbsolute(raw[field].trim())) {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: `invalid_field_${field.toLowerCase()}`,
        warning: `Invalid path ${field} in storage-paths.json`,
        configPath,
      };
    }
  }

  const resolved: ValidatedStoragePaths = {
    version: 1,
    mode: 'strict',
    directive: loadedPolicy?.directive ?? declaredDirective,
    policySha256: policySha,
    policyVersion: loadedPolicy ? loadedPolicy.version : null,
    hostName: declaredHost,
    configPath,
    root: path.resolve(raw.Root.trim()),
    work: path.resolve(raw.Work.trim()),
    cache: path.resolve(raw.Cache.trim()),
    ...(raw.EphemeralScratch ? {ephemeralScratch: path.resolve(raw.EphemeralScratch.trim())} : {}),
    runtime: path.resolve(raw.Runtime.trim()),
    archives: path.resolve(raw.Archives.trim()),
    knowledge: path.resolve(raw.Knowledge.trim()),
    helper: path.resolve(raw.Helper.trim()),
    archivesDelivery: typeof raw.ArchivesDelivery === 'string' ? raw.ArchivesDelivery : 'unknown',
    policy: loadedPolicy,
  };

  // The host approves a separate directory. Availability is checked only when using it.
  const optionalRoot = resolved.ephemeralScratch;
  const approvedHost = loadedPolicy?.hosts[declaredHost];
  if (optionalRoot && (path.parse(optionalRoot).root === optionalRoot ||
      [resolved.root, resolved.work, resolved.cache, resolved.runtime, resolved.archives, resolved.knowledge,
        resolved.helper, approvedHost?.backups].some(p => p && pathsOverlap(p, optionalRoot)))) {
    return {ok: false, mode: 'strict', strictFailed: true, reason: 'ephemeral_role_overlap',
      warning: 'EphemeralScratch must be outside all permanent roles', configPath};
  }
  if (!allowCustomRoots && loadedPolicy) {
    const approved = loadedPolicy.hosts[declaredHost];
    if (!approved) {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: 'unregistered_host',
        warning: `Host ${declaredHost} is not registered in the trusted storage policy`,
        configPath,
      };
    }
    if ((optionalRoot && normPath(optionalRoot)) !== (approved.ephemeralScratch && normPath(approved.ephemeralScratch))) {
      return {ok: false, mode: 'strict', strictFailed: true, reason: 'ephemeral_policy_mismatch',
        warning: 'EphemeralScratch differs from the approved host policy', configPath};
    }
    const mismatches: string[] = [];
    if (normPath(resolved.root) !== normPath(approved.root)) mismatches.push('Root');
    if (normPath(resolved.work) !== normPath(approved.work)) mismatches.push('Work');
    if (normPath(resolved.cache) !== normPath(approved.cache)) mismatches.push('Cache');
    if (normPath(resolved.runtime) !== normPath(approved.runtime)) mismatches.push('Runtime');
    if (normPath(resolved.archives) !== normPath(approved.archives)) mismatches.push('Archives');
    if (normPath(resolved.helper!) !== normPath(approved.helper)) mismatches.push('Helper');
    if (mismatches.length > 0) {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: 'host_destination_mismatch',
        warning: `storage-paths.json destinations (${mismatches.join(', ')}) for ${declaredHost} do not match trusted storage policy`,
        configPath,
      };
    }
    if (approved.requireSeparateArchivesVolume && !areDifferentPhysicalVolumes(resolved.root, resolved.archives)) {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: 'archives_separate_volume_required',
        warning: `Host ${declaredHost} requires Archives (${resolved.archives}) on a separate physical volume from Root (${resolved.root})`,
        configPath,
      };
    }
    if (cfg.projects) {
      const expectedKnowledge = path.dirname(path.resolve(cfg.projects));
      const directProjects = path.resolve(cfg.projects);
      if (normPath(resolved.knowledge) !== normPath(expectedKnowledge) && normPath(resolved.knowledge) !== normPath(directProjects)) {
        return {
          ok: false,
          mode: 'strict',
          strictFailed: true,
          reason: 'knowledge_root_mismatch',
          warning: `Knowledge (${resolved.knowledge}) does not match active Vault (${expectedKnowledge})`,
          configPath,
        };
      }
    }
  }

  // Containment: Work, Cache, Runtime, Helper MUST be strictly inside Root
  for (const [label, sub] of [
    ['work', resolved.work],
    ['cache', resolved.cache],
    ['runtime', resolved.runtime],
    ['helper', resolved.helper!],
  ] as const) {
    if (!isWithinRoot(resolved.root, sub) || normPath(sub) === normPath(resolved.root)) {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: `root_containment_${label}`,
        warning: `Path ${label} (${sub}) escapes Root ${resolved.root}`,
        configPath,
      };
    }
  }

  const distinctRoles = [
    ['work', resolved.work],
    ['cache', resolved.cache],
    ['runtime', resolved.runtime],
    ['archives', resolved.archives],
    ['knowledge', resolved.knowledge],
    ['helper', resolved.helper!],
  ] as const;
  for (let i = 0; i < distinctRoles.length; i++) {
    for (let j = i + 1; j < distinctRoles.length; j++) {
      if (pathsOverlap(distinctRoles[i][1], distinctRoles[j][1])) {
        return {
          ok: false,
          mode: 'strict',
          strictFailed: true,
          reason: 'overlapping_storage_destinations',
          warning: `Destinations ${distinctRoles[i][0]} and ${distinctRoles[j][0]} overlap in storage-paths.json`,
          configPath,
        };
      }
    }
  }

  for (const [label, target] of [
    ['root', resolved.root],
    ['work', resolved.work],
    ['cache', resolved.cache],
    ['runtime', resolved.runtime],
    ['archives', resolved.archives],
    ['knowledge', resolved.knowledge],
    ['helper', resolved.helper!],
  ] as const) {
    try {
      assertNoReparseInChain(target);
    } catch (err: any) {
      return {ok: false, mode: 'strict', strictFailed: true, reason: `reparse_in_${label}`, warning: String(err?.message || err), configPath};
    }
  }

  const minFreeBytes = options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
  for (const [label, dir, requireSpace] of [
    ['cache', resolved.cache, true],
    ['work', resolved.work, true],
    ['runtime', resolved.runtime, false],
    ['archives', resolved.archives, false],
    ['knowledge', resolved.knowledge, false],
  ] as const) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dir);
    } catch {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: `${label}_root_unavailable`,
        warning: `Storage directory ${label} (${dir}) is unavailable on host ${declaredHost}`,
        configPath,
      };
    }
    if (!st.isDirectory()) {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: `${label}_not_directory`,
        warning: `Storage path ${label} (${dir}) is not a directory`,
        configPath,
      };
    }
    if (requireSpace && minFreeBytes > 0) {
      const space = checkFreeSpace(dir, minFreeBytes);
      if (!space.ok) {
        return {
          ok: false,
          mode: 'strict',
          strictFailed: true,
          reason: `${label}_${space.reason || 'unavailable'}`,
          warning: `Volume unavailable or insufficient free space in ${dir} (${space.reason})`,
          configPath,
        };
      }
    }
  }

  try {
    const hStat = fs.lstatSync(resolved.helper!);
    if (!hStat.isFile()) {
      return {
        ok: false,
        mode: 'strict',
        strictFailed: true,
        reason: 'helper_not_file',
        warning: `Helper (${resolved.helper}) is not a regular file`,
        configPath,
      };
    }
  } catch {
    return {
      ok: false,
      mode: 'strict',
      strictFailed: true,
      reason: 'helper_unavailable',
      warning: `Helper (${resolved.helper}) is unavailable`,
      configPath,
    };
  }

  return {ok: true, mode: 'strict', paths: resolved};
}

// --- Durable Storage Index (G164-15 & G164-17) ---

function durableIndexPath(cfg: Pick<Config, 'runtime'>): string {
  return path.join(path.resolve(cfg.runtime), 'storage-index.json');
}

function ledgerPath(cfg: Pick<Config, 'runtime'>): string {
  return path.join(path.resolve(cfg.runtime), 'storage-allocations.jsonl');
}

export function isValidSingleStorageSegment(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s || s !== raw || s.length > 64) return false;
  if (s === '.' || s === '..') return false;
  if (/[\\/:*?"<>|\x00-\x1f]/.test(s)) return false;
  if (s.endsWith('.') || s.endsWith(' ')) return false;
  const baseUpper = s.split('.')[0].toUpperCase();
  if (RESERVED_WINDOWS_NAMES.has(baseUpper)) return false;
  return true;
}

const VALID_DATA_CLASSES = new Set(['cache_run_temp', 'cache_task_scratch', 'task_work']);
const VALID_ALLOC_STATES = new Set([
  'active',
  'open',
  'closed',
  'closed_error',
  'uncertain_reconcile',
  'quarantined',
  'rollback_recovery',
  'purged',
]);

/**
 * G164-R2-05: Validate EVERY projectKey binding and EVERY allocation record inside storage-index.json.
 * Rejects path traversal, multi-segment keys, case-insensitive duplicates, mismatched allocationId,
 * or non-absolute paths so a corrupted index can NEVER expand publish roots or redirect metadata writes.
 */
export function validateDurableStorageIndex(
  parsed: unknown,
  fileLabel = 'storage-index.json',
  canonicalProjectKeys: Record<string, string> = {},
): DurableStorageIndex {
  const fail = (detail: string): never => {
    throw Object.assign(new Error(`Corrupt storage index (${detail}): ${fileLabel}`), {
      status: 500,
      code: 'STORAGE_INDEX_CORRUPT',
    });
  };
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as any).version !== 1 ||
    !(parsed as any).projectKeyByProjectId ||
    typeof (parsed as any).projectKeyByProjectId !== 'object' ||
    Array.isArray((parsed as any).projectKeyByProjectId) ||
    !(parsed as any).allocations ||
    typeof (parsed as any).allocations !== 'object' ||
    Array.isArray((parsed as any).allocations)
  ) {
    fail('invalid_root_schema');
  }
  const idx = parsed as DurableStorageIndex;
  const seenKeys = new Map<string, string>();
  for (const [canonPid, canonKey] of Object.entries(canonicalProjectKeys)) {
    seenKeys.set(canonKey.toLowerCase(), canonPid.toLowerCase());
  }
  for (const [pid, pkey] of Object.entries(idx.projectKeyByProjectId)) {
    const pidLow = pid.trim().toLowerCase();
    if (!pidLow || pidLow !== pid.toLowerCase()) fail(`invalid_project_id:${pid}`);
    if (!isValidSingleStorageSegment(pkey)) fail(`invalid_project_key:${pid}`);
    const keyLow = pkey.toLowerCase();
    const existingOwner = seenKeys.get(keyLow);
    if (existingOwner && existingOwner !== pidLow) {
      fail(`duplicate_project_key:${pkey}`);
    }
    seenKeys.set(keyLow, pidLow);
  }
  for (const [allocKey, rec] of Object.entries(idx.allocations)) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) fail(`invalid_allocation:${allocKey}`);
    if (rec.version !== 1 || typeof rec.allocationId !== 'string' || rec.allocationId !== allocKey || !allocKey.trim()) {
      fail(`mismatched_allocation_id:${allocKey}`);
    }
    if (!VALID_DATA_CLASSES.has(rec.dataClass)) fail(`invalid_data_class:${allocKey}`);
    if (!VALID_ALLOC_STATES.has(rec.state)) fail(`invalid_state:${allocKey}`);
    if (typeof rec.host !== 'string' || !rec.host.trim()) fail(`invalid_host:${allocKey}`);
    if (typeof rec.projectId !== 'string' || !rec.projectId.trim()) fail(`invalid_project_id:${allocKey}`);
    if (!isValidSingleStorageSegment(rec.projectKey)) fail(`invalid_alloc_project_key:${allocKey}`);
    if (!isValidSingleStorageSegment(rec.laneKey)) fail(`invalid_alloc_lane_key:${allocKey}`);
    if (typeof rec.entityId !== 'string' || !rec.entityId.trim()) fail(`invalid_entity_id:${allocKey}`);
    if (typeof rec.conversationId !== 'string' || !rec.conversationId.trim()) fail(`invalid_conversation_id:${allocKey}`);
    if (typeof rec.runId !== 'string' || !rec.runId.trim()) fail(`invalid_run_id:${allocKey}`);
    if (typeof rec.path !== 'string' || !rec.path.trim() || !path.isAbsolute(rec.path)) {
      fail(`invalid_path:${allocKey}`);
    }
    if (typeof rec.createdAtUtc !== 'string' || !rec.createdAtUtc.trim()) fail(`invalid_created_at:${allocKey}`);
  }
  return idx;
}

export function readDurableStorageIndexStrict(cfg: Pick<Config, 'runtime'>): DurableStorageIndex {
  const file = durableIndexPath(cfg);
  const empty: DurableStorageIndex = {version: 1, projectKeyByProjectId: {}, allocations: {}};
  if (!fs.existsSync(file)) return empty;
  assertNoReparseInChain(file);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return validateDurableStorageIndex(parsed, file);
}

export function readDurableStorageIndex(cfg: Pick<Config, 'runtime'>): DurableStorageIndex {
  try {
    return readDurableStorageIndexStrict(cfg);
  } catch {
    return {version: 1, projectKeyByProjectId: {}, allocations: {}};
  }
}

export function durableStorageIndexPath(cfg: Pick<Config, 'runtime'>): string {
  return durableIndexPath(cfg);
}

const STORAGE_INDEX_LOCK_TIMEOUT_MS = 5_000;
const STORAGE_INDEX_LOCK_STALE_MS = 10_000;
const storageIndexLockDepth = new Map<string, number>();
const storageIndexSleepBuf = new Int32Array(new SharedArrayBuffer(4));

function isPidAliveForIndexLock(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err?.code === 'ESRCH') return false;
    return true;
  }
}

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(storageIndexSleepBuf, 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

/**
 * Cross-process file lock serializing all read-modify-write mutations of storage-index.json
 * across manager allocations and quarantine operations (re-entrant within the same process).
 */
export function withDurableStorageIndexLock<T>(
  cfg: Pick<Config, 'runtime'>,
  fn: () => T,
  options: {timeoutMs?: number} = {},
): T {
  const indexFile = durableIndexPath(cfg);
  const lockPath = `${indexFile}.lock`;
  const lockKey = normPath(lockPath);
  const depth = storageIndexLockDepth.get(lockKey) ?? 0;
  if (depth > 0) {
    storageIndexLockDepth.set(lockKey, depth + 1);
    try {
      return fn();
    } finally {
      storageIndexLockDepth.set(lockKey, depth);
    }
  }

  fs.mkdirSync(path.dirname(lockPath), {recursive: true});
  assertNoReparseInChain(lockPath);
  const token = randomBytes(8).toString('hex');
  const payload = JSON.stringify({pid: process.pid, token, startedAtUtc: new Date().toISOString()}) + '\n';
  const deadline = Date.now() + (options.timeoutMs ?? STORAGE_INDEX_LOCK_TIMEOUT_MS);
  let acquired = false;

  const checkDeadline = () => {
    if (Date.now() >= deadline) {
      throw Object.assign(new Error('storage-index.json lock timed out; another storage operation is in progress'), {
        status: 409,
        code: 'STORAGE_INDEX_BUSY',
      });
    }
  };

  const inspectLockStale = (p: string): boolean => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) {
      throw Object.assign(new Error(`Refusing symlink storage-index lock: ${p}`), {
        status: 409,
        code: 'STORAGE_INDEX_LOCK_INVALID',
      });
    }
    if (!st.isFile()) return false;
    const ageMs = Date.now() - st.mtimeMs;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && Number.isSafeInteger(parsed.pid)) {
        return !isPidAliveForIndexLock(parsed.pid);
      }
      return ageMs > STORAGE_INDEX_LOCK_STALE_MS;
    } catch {
      return ageMs > STORAGE_INDEX_LOCK_STALE_MS;
    }
  };

  while (!acquired) {
    try {
      fs.writeFileSync(lockPath, payload, {flag: 'wx', encoding: 'utf8'});
      acquired = true;
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      checkDeadline();
      let stale = false;
      try {
        stale = inspectLockStale(lockPath);
      } catch (statErr: any) {
        if (statErr?.code === 'ENOENT') continue;
        if (statErr?.code === 'STORAGE_INDEX_LOCK_INVALID') throw statErr;
      }

      if (stale) {
        // Race-free serialized stale reclamation (G176-R2-10): acquire a dedicated reclaim mutex so only ONE
        // contender verifies staleness and unlinks the dead lock without ever touching a live owner's lock.
        const reclaimMutexPath = `${lockPath}.reclaim`;
        let gotReclaim = false;
        try {
          fs.writeFileSync(reclaimMutexPath, payload, {flag: 'wx', encoding: 'utf8'});
          gotReclaim = true;
        } catch (reclaimErr: any) {
          if (reclaimErr?.code === 'EEXIST') {
            try {
              const rst = fs.lstatSync(reclaimMutexPath);
              if (rst.isFile() && Date.now() - rst.mtimeMs > STORAGE_INDEX_LOCK_STALE_MS) {
                const rp = JSON.parse(fs.readFileSync(reclaimMutexPath, 'utf8'));
                if (!Number.isSafeInteger(rp?.pid) || !isPidAliveForIndexLock(rp.pid)) {
                  fs.unlinkSync(reclaimMutexPath);
                }
              }
            } catch {}
          }
        }
        if (gotReclaim) {
          try {
            if (fs.existsSync(lockPath) && inspectLockStale(lockPath)) {
              try {
                fs.unlinkSync(lockPath);
              } catch {}
            }
          } catch (innerErr: any) {
            if (innerErr?.code === 'STORAGE_INDEX_LOCK_INVALID') throw innerErr;
          } finally {
            try {
              const curR = JSON.parse(fs.readFileSync(reclaimMutexPath, 'utf8'));
              if (curR && curR.token === token) fs.unlinkSync(reclaimMutexPath);
            } catch {}
          }
        }
        checkDeadline();
        sleepSyncMs(15);
        continue;
      }

      checkDeadline();
      sleepSyncMs(15);
    }
  }

  storageIndexLockDepth.set(lockKey, 1);
  try {
    return fn();
  } finally {
    storageIndexLockDepth.delete(lockKey);
    // Ownership-safe release: unlink ONLY if lockPath still holds our unique token.
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (cur && cur.token === token) {
        fs.unlinkSync(lockPath);
      }
    } catch {}
  }
}

/**
 * Atomically read-modify-write durable storage-index.json under cross-process lock with full schema validation.
 */
export function mutateDurableStorageIndex<T>(
  cfg: Pick<Config, 'runtime'>,
  mutator: (index: DurableStorageIndex) => T,
  options?: {timeoutMs?: number},
): T {
  return withDurableStorageIndexLock(
    cfg,
    () => {
      const index = readDurableStorageIndexStrict(cfg);
      const result = mutator(index);
      validateDurableStorageIndex(index, durableIndexPath(cfg));
      saveDurableStorageIndex(cfg, index);
      return result;
    },
    options,
  );
}

/** G164-R2-11: Best-effort removal of a newly committed index record during rollback of a failed compound operation. */
function rollbackAllocationRecord(cfg: Pick<Config, 'runtime'>, allocationId: string): void {
  try {
    withDurableStorageIndexLock(cfg, () => {
      const idx = readDurableStorageIndexStrict(cfg);
      if (Object.hasOwn(idx.allocations, allocationId)) {
        delete idx.allocations[allocationId];
        saveDurableStorageIndex(cfg, idx);
      }
    });
  } catch {}
}

/** G164-17: Fail-closed index persistence (never silently swallow write errors!). */
function saveDurableStorageIndex(cfg: Pick<Config, 'runtime'>, index: DurableStorageIndex): void {
  const file = durableIndexPath(cfg);
  assertNoReparseInChain(file);
  atomicWriteJson(file, index);
}

export function readAllocationLedger(cfg: Pick<Config, 'runtime'>): StorageAllocationRecord[] {
  // Prefer durable index records (survives log rotation), merged with history
  const index = readDurableStorageIndex(cfg);
  const byId = new Map<string, StorageAllocationRecord>();
  const file = ledgerPath(cfg);
  if (fs.existsSync(file)) {
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object' && parsed.allocationId && parsed.path) {
            byId.set(parsed.allocationId, parsed as StorageAllocationRecord);
          }
        } catch {}
      }
    } catch {}
  }
  for (const rec of Object.values(index.allocations)) {
    byId.set(rec.allocationId, rec);
  }
  return [...byId.values()];
}

function appendAllocationHistory(cfg: Pick<Config, 'runtime'>, record: StorageAllocationRecord): void {
  const file = ledgerPath(cfg);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const line = JSON.stringify(record) + '\n';
  let needCompact = false;
  try {
    const st = fs.statSync(file);
    if (st.size + Buffer.byteLength(line) > MAX_LEDGER_BYTES) needCompact = true;
  } catch {}
  if (needCompact) {
    const rawLines = fs.existsSync(file)
      ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
      : [];
    const trimmed = rawLines.slice(-(MAX_LEDGER_LINES - 1));
    trimmed.push(JSON.stringify(record));
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, trimmed.join('\n') + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } else {
    fs.appendFileSync(file, line, 'utf8');
  }
}

/** G164-17: Commit allocation durably to BOTH storage-index.json (never rotated out while active/open) and bounded history. */
function commitAllocationRecord(cfg: Pick<Config, 'runtime'>, record: StorageAllocationRecord): void {
  withDurableStorageIndexLock(cfg, () => {
    const idx = readDurableStorageIndexStrict(cfg);
    idx.allocations[record.allocationId] = record;
    // Compact only old CLOSED cache run entries if index grows huge (>5000);
    // NEVER drop open/active, task_work, quarantined, rollback_recovery, or while quarantine lock is active (G176-R2-11).
    const keys = Object.keys(idx.allocations);
    const quarantineLockActive = fs.existsSync(path.join(cfg.runtime, 'state', 'storage-quarantine.lock'));
    if (keys.length > 5_000 && !quarantineLockActive) {
      const closable = keys
        .map((k) => idx.allocations[k])
        .filter((r) => r.dataClass !== 'task_work' && r.state === 'closed')
        .sort((a, b) => (a.closedAtUtc || a.createdAtUtc).localeCompare(b.closedAtUtc || b.createdAtUtc));
      for (const old of closable.slice(0, keys.length - 4_000)) {
        delete idx.allocations[old.allocationId];
      }
    }
    saveDurableStorageIndex(cfg, idx);
  });
  try {
    appendAllocationHistory(cfg, record);
  } catch {
    // History append failure does not invalidate already-committed durable index
  }
}

/**
 * G164-15: Stable projectId -> projectKey resolution surviving project renames and case-insensitive collisions.
 * Persists first verified binding in durable storage-index.json (unless readOnly=true).
 */
export function resolveProjectStorageIdentity(
  cfg: Pick<Config, 'projects' | 'runtime'>,
  projectIdOrName: string,
  spec?: Pick<EntitySpec, 'project' | 'charter'>,
  options: {readOnly?: boolean; canonicalProjectKeys?: Record<string, string>} = {},
): ProjectStorageIdentity {
  const rawProj = (spec?.project || projectIdOrName || '').trim();
  const projectsRoot = cfg.projects ? path.resolve(cfg.projects) : '';

  let resolvedProjectId = rawProj || 'unknown';
  let manifestName = '';
  let folderName = '';
  let vaultDir: string | null = null;

  const allReads = projectsRoot && fs.existsSync(projectsRoot) ? (() => {
    try {
      return listProjectManifestReads(projectsRoot);
    } catch {
      return [];
    }
  })() : [];

  if (spec?.charter && projectsRoot) {
    try {
      const candidateVault = path.dirname(path.dirname(path.resolve(spec.charter)));
      if (isWithinRoot(projectsRoot, candidateVault)) {
        const read = loadProjectManifest(candidateVault);
        vaultDir = candidateVault;
        folderName = path.basename(candidateVault);
        if (read.status === 'known') {
          resolvedProjectId = read.manifest.projectId;
          manifestName = read.manifest.name;
        }
      }
    } catch {}
  }

  if (!vaultDir && rawProj && allReads.length > 0) {
    const byId = resolveProjectIdentity(allReads, rawProj);
    if (byId.status === 'known') {
      const candidateVault = path.dirname(path.dirname(path.resolve(byId.sourcePath)));
      resolvedProjectId = byId.manifest.projectId;
      manifestName = byId.manifest.name;
      folderName = path.basename(candidateVault);
      vaultDir = isWithinRoot(projectsRoot, candidateVault) ? candidateVault : null;
    } else {
      const low = rawProj.toLowerCase();
      const matched = allReads.filter((r) => {
        if (r.status !== 'known') return false;
        const dir = path.dirname(path.dirname(path.resolve(r.sourcePath)));
        return r.manifest.name.toLowerCase() === low || path.basename(dir).toLowerCase() === low;
      });
      if (matched.length > 1) {
        throw Object.assign(new Error(`Ambiguous project name '${rawProj}' matches multiple projects`), {
          status: 409,
          code: 'AMBIGUOUS_PROJECT_IDENTITY',
        });
      }
      if (matched.length === 1 && matched[0].status === 'known') {
        const candidateVault = path.dirname(path.dirname(path.resolve(matched[0].sourcePath)));
        resolvedProjectId = matched[0].manifest.projectId;
        manifestName = matched[0].manifest.name;
        folderName = path.basename(candidateVault);
        vaultDir = isWithinRoot(projectsRoot, candidateVault) ? candidateVault : null;
      }
    }
  }

  const canonicalProjectKeys = options.canonicalProjectKeys || {};
  const pidKey = resolvedProjectId.toLowerCase();
  // 1. Canonical explicit map from trusted storage policy (if configured)
  if (Object.hasOwn(canonicalProjectKeys, pidKey)) {
    return {projectId: resolvedProjectId, projectKey: canonicalProjectKeys[pidKey], vaultDir};
  }

  // 2. Durable pinned key in storage-index.json (survives project rename!)
  // G164-R2-05: ALWAYS validate index strictly (even in readOnly mode) so a corrupt index NEVER expands publish roots!
  const index = cfg.runtime
    ? readDurableStorageIndexStrict(cfg)
    : {version: 1 as const, projectKeyByProjectId: {}, allocations: {}};
  const existingPinned = index.projectKeyByProjectId[pidKey];
  if (existingPinned) {
    if (!isValidSingleStorageSegment(existingPinned)) {
      throw Object.assign(new Error(`Invalid persisted projectKey for '${resolvedProjectId}'`), {
        status: 500,
        code: 'STORAGE_INDEX_CORRUPT',
      });
    }
    return {projectId: resolvedProjectId, projectKey: existingPinned, vaultDir};
  }

  // 3. Compute sanitized candidate and check case-insensitive collisions across BOTH index AND all project manifests
  const baseKey = sanitizeStorageSegment(manifestName || folderName || resolvedProjectId, resolvedProjectId, 28);
  const baseLow = baseKey.toLowerCase();

  let hasCollision = false;
  for (const [otherPid, otherKey] of Object.entries(index.projectKeyByProjectId)) {
    if (otherPid !== pidKey && otherKey.toLowerCase() === baseLow) {
      hasCollision = true;
      break;
    }
  }
  if (!hasCollision) {
    for (const [canonPid, canonKey] of Object.entries(canonicalProjectKeys)) {
      if (canonPid !== pidKey && canonKey.toLowerCase() === baseLow) {
        hasCollision = true;
        break;
      }
    }
  }
  if (!hasCollision && allReads.length > 0) {
    for (const r of allReads) {
      if (r.status !== 'known') continue;
      if (r.manifest.projectId.toLowerCase() === pidKey) continue;
      const otherDir = path.basename(path.dirname(path.dirname(path.resolve(r.sourcePath))));
      const otherCand = sanitizeStorageSegment(r.manifest.name || otherDir, r.manifest.projectId, 28);
      if (otherCand.toLowerCase() === baseLow) {
        hasCollision = true;
        break;
      }
    }
  }

  const finalKey = hasCollision
    ? `${baseKey.slice(0, 21).replace(/[.\s-]+$/, '')}-${shortHash(resolvedProjectId, 6)}`
    : baseKey;

  if (!options.readOnly && cfg.runtime && resolvedProjectId !== 'unknown') {
    const persistedKey = withDurableStorageIndexLock(cfg, () => {
      const latest = readDurableStorageIndexStrict(cfg);
      if (latest.projectKeyByProjectId[pidKey] && isValidSingleStorageSegment(latest.projectKeyByProjectId[pidKey])) {
        return latest.projectKeyByProjectId[pidKey];
      }
      latest.projectKeyByProjectId[pidKey] = finalKey;
      saveDurableStorageIndex(cfg, latest);
      return finalKey;
    });
    return {projectId: resolvedProjectId, projectKey: persistedKey, vaultDir};
  }

  return {projectId: resolvedProjectId, projectKey: finalKey, vaultDir};
}

function compactRunParent(
  cacheRoot: string,
  subBucket: '_runs' | '_scratch',
  projectKey: string,
  laneKey: string,
  leafLen = 18,
): string {
  let parent = path.join(cacheRoot, projectKey, subBucket, laneKey);
  if (parent.length + 1 + leafLen <= MAX_TEMP_PATH_CHARS) return parent;
  const pCompact = compactProjectCacheSegment(projectKey);
  const lCompact = compactLaneCacheSegment(laneKey);
  parent = path.join(cacheRoot, pCompact, subBucket, lCompact);
  return parent;
}

/**
 * G164-R2-10: Look up an existing confirmed active task Scratch for (host, projectId, entityId, taskKey, runId).
 */
export function findActiveTaskScratchAllocation(
  cfg: Pick<Config, 'runtime'>,
  storage: Pick<ValidatedStoragePaths, 'hostName' | 'cache' | 'ephemeralScratch'>,
  projectId: string,
  entityId: string,
  taskKey: string | null | undefined,
  runId?: string | null,
): StorageAllocationRecord | null {
  if (!taskKey) return null;
  let idx: DurableStorageIndex;
  try {
    idx = readDurableStorageIndexStrict(cfg);
  } catch {
    return null;
  }
  const pidLow = projectId.toLowerCase();
  const eidLow = entityId.toLowerCase();
  const candidates = Object.values(idx.allocations)
    .filter(
      (r) =>
        r.dataClass === 'cache_task_scratch' &&
        r.state === 'active' &&
        r.host === storage.hostName &&
        r.projectId.toLowerCase() === pidLow &&
        r.entityId.toLowerCase() === eidLow &&
        r.taskKey === taskKey &&
        (!runId || r.runId === runId) &&
        withinScratch(storage, r.path) &&
        fs.existsSync(r.path),
    )
    .sort((a, b) => b.createdAtUtc.localeCompare(a.createdAtUtc));

  for (const cand of candidates) {
    try {
      assertNoReparseInChain(cand.path);
      const metaPath = path.join(cand.path, 'workspace-meta.json');
      assertNoReparseInChain(metaPath);
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (
        meta &&
        meta.allocationId === cand.allocationId &&
        meta.state === 'active' &&
        typeof meta.projectId === 'string' &&
        meta.projectId.toLowerCase() === pidLow
      ) {
        return cand;
      }
    } catch {}
  }
  return null;
}

/**
 * G164-12 & G164-R2-11: Create, chain-verify, write-probe, and exclusively mark a task-scoped Scratch directory
 * with ownership-tracked rollback on failure (never unlinks foreign wx markers on EEXIST).
 */
export function allocateTaskScratchDir(
  cfg: Pick<Config, 'runtime'>,
  storage: ValidatedStoragePaths,
  proj: ProjectStorageIdentity,
  entityId: string,
  entityName: string,
  laneKey: string,
  conversationId: string,
  taskKey: string | null,
  runId: string,
  scratchRoot = resolveEffectiveEphemeralRoot(storage).root,
): {scratchDir: string; allocationId: string; metaPath: string} {
  const scratchParent = compactRunParent(scratchRoot, '_scratch', proj.projectKey, laneKey, 20);
  const taskTag = taskKey ? `${shortHash(taskKey, 6)}-${runId}` : runId;
  const {dirPath: scratchDir} = createExclusiveDirectory(scratchRoot, scratchParent, taskTag);
  const createdAtUtc = new Date().toISOString();
  const allocationId = `alloc-${randomBytes(6).toString('hex')}`;
  const metaPath = path.join(scratchDir, 'workspace-meta.json');
  let metaCreatedByUs = false;
  try {
    verifyDirectoryWritable(scratchDir);
    const meta: WorkspaceMetaFile = {
      version: 1,
      allocationId,
      host: storage.hostName,
      projectId: proj.projectId,
      projectKey: proj.projectKey,
      entityId,
      laneKey,
      conversationId,
      taskId: taskKey,
      workId: null,
      runId,
      owner: `${proj.projectKey}/${entityName}`,
      state: 'active',
      createdAtUtc,
      closedAtUtc: null,
      reviewAfterUtc: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      retention: 'ephemeral',
      dataClass: 'cache_task_scratch',
      reproducibilityBasis: 'task_scratch_reproducible',
      summary: `Per-task/run isolated Scratch for ${proj.projectKey}/${entityName}`,
      resultRefs: [],
      protection: 'managed_step1_no_delete',
    };
    createExclusiveJsonFile(metaPath, meta);
    metaCreatedByUs = true;
    commitAllocationRecord(cfg, {
      version: 1,
      allocationId,
      dataClass: 'cache_task_scratch',
      host: storage.hostName,
      projectId: proj.projectId,
      projectKey: proj.projectKey,
      entityId,
      laneKey,
      conversationId,
      taskKey,
      runId,
      path: scratchDir,
      createdAtUtc,
      closedAtUtc: null,
      state: 'active',
      retention: 'ephemeral',
      reviewAfterUtc: meta.reviewAfterUtc,
    });
    return {scratchDir, allocationId, metaPath};
  } catch (err) {
    if (metaCreatedByUs) {
      try {
        fs.unlinkSync(metaPath);
      } catch {}
    }
    try {
      fs.rmdirSync(scratchDir);
    } catch {}
    throw err;
  }
}

export function allocateLaneRunTemp(
  cfg: Config,
  conversation: Pick<Conversation, 'id' | 'project' | 'entity' | 'entityId' | 'cwd'>,
  spec?: Pick<EntitySpec, 'id' | 'project' | 'entity' | 'charter'>,
  options: {
    hostNameOverride?: string;
    allowCustomRoots?: boolean;
    minFreeBytes?: number;
    runIdOverride?: string;
    cacheRetry?: boolean;
  } = {},
): {ok: true; allocation: LaneRunTempAllocation} | {ok: false; strictFailed?: boolean; reason: string; warning: string | null} {
  const loaded = loadValidatedStoragePaths(cfg, options);
  if (!loaded.ok) {
    return {ok: false, strictFailed: loaded.strictFailed, reason: loaded.reason, warning: loaded.warning};
  }
  const storage = loaded.paths;
  let proj: ProjectStorageIdentity;
  try {
    proj = resolveProjectStorageIdentity(cfg, conversation.project, spec, {
      canonicalProjectKeys: storage.policy?.canonicalProjectKeys,
    });
  } catch (err: any) {
    return {
      ok: false,
      strictFailed: storage.mode === 'strict',
      reason: 'ambiguous_project_identity',
      warning: String(err?.message || err),
    };
  }

  const entityName = spec?.entity || conversation.entity || 'chat';
  const entityId = spec?.id || conversation.entityId || conversation.id;
  const laneKey = sanitizeStorageSegment(entityName, entityId, 24);
  const initialRunId = options.runIdOverride || randomBytes(4).toString('hex');
  const allocationId = `alloc-${randomBytes(6).toString('hex')}`;
  const projectWorkRoot = path.join(storage.work, proj.projectKey);
  const projectCacheRoot = path.join(storage.cache, proj.projectKey);
  const effective = options.cacheRetry
    ? {root: storage.cache, fallbackReason: 'allocation_failed'}
    : resolveEffectiveEphemeralRoot(storage, options);
  const retryCache = () => {
    console.warn('Ephemeral scratch allocation failed. Retrying in Cache.');
    return allocateLaneRunTemp(cfg, conversation, spec, {...options, cacheRetry: true});
  };
  const projectArchivesRoot = path.join(storage.archives, proj.projectKey);

  // G164-16: Exclusive non-recursive leaf allocation with EEXIST retry (handles forced runId collisions!)
  let runTempDir: string;
  let runId: string;
  try {
    const tempParent = compactRunParent(effective.root, '_runs', proj.projectKey, laneKey, 16);
    const created = createExclusiveDirectory(effective.root, tempParent, initialRunId);
    runTempDir = created.dirPath;
    runId = created.leaf;
    verifyDirectoryWritable(runTempDir);
  } catch (err: any) {
    if (effective.root !== storage.cache) return retryCache();
    return {
      ok: false,
      strictFailed: storage.mode === 'strict',
      reason: 'temp_dir_unwritable',
      warning: `Failed to allocate isolated TEMP directory: ${String(err?.message || err)}`,
    };
  }

  // G164-12: Also verify, create, and write-probe runScratchDir BEFORE exposing AI_LANE_SCRATCH!
  let scratch: {scratchDir: string; allocationId: string; metaPath: string};
  try {
    scratch = allocateTaskScratchDir(cfg, storage, proj, entityId, entityName, laneKey, conversation.id, null, runId, effective.root);
  } catch (err: any) {
    try {
      fs.rmdirSync(runTempDir);
    } catch {}
    if (effective.root !== storage.cache) return retryCache();
    return {
      ok: false,
      strictFailed: storage.mode === 'strict',
      reason: 'scratch_dir_unwritable',
      warning: `Failed to allocate isolated Scratch directory: ${String(err?.message || err)}`,
    };
  }

  const createdAtUtc = new Date().toISOString();
  const metaPath = path.join(runTempDir, 'workspace-meta.json');
  const meta: WorkspaceMetaFile = {
    version: 1,
    allocationId,
    host: storage.hostName,
    projectId: proj.projectId,
    projectKey: proj.projectKey,
    entityId,
    laneKey,
    conversationId: conversation.id,
    taskId: null,
    workId: null,
    runId,
    owner: `${proj.projectKey}/${entityName}`,
    state: 'active',
    createdAtUtc,
    closedAtUtc: null,
    reviewAfterUtc: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    retention: 'ephemeral',
    dataClass: 'cache_run_temp',
    reproducibilityBasis: 'lane_process_temp',
    summary: `Per-run isolated TEMP/TMP for ${proj.projectKey}/${entityName}`,
    resultRefs: [],
    protection: 'managed_step1_no_delete',
    // G164-11: Do NOT lie with manager's process.pid; record explicit unknown until actual child PID is observed
    childPid: null,
    childIdentityStatus: 'unknown',
    childStartUtc: null,
  };

  let tempMetaCreatedByUs = false;
  try {
    createExclusiveJsonFile(metaPath, meta);
    tempMetaCreatedByUs = true;
    commitAllocationRecord(cfg, {
      version: 1,
      allocationId,
      dataClass: 'cache_run_temp',
      host: storage.hostName,
      projectId: proj.projectId,
      projectKey: proj.projectKey,
      entityId,
      laneKey,
      conversationId: conversation.id,
      runId,
      path: runTempDir,
      createdAtUtc,
      closedAtUtc: null,
      state: 'active',
      retention: 'ephemeral',
      reviewAfterUtc: meta.reviewAfterUtc,
      childPid: null,
      childIdentityStatus: 'unknown',
      childStartUtc: null,
    });
  } catch (err: any) {
    // G164-R2-11: Roll back ONLY objects created by this call (never unlink foreign EEXIST wx marker)
    // AND clean up the paired Scratch allocation + directory committed earlier in this call!
    if (tempMetaCreatedByUs) {
      try {
        fs.unlinkSync(metaPath);
      } catch {}
    }
    try {
      fs.rmdirSync(runTempDir);
    } catch {}
    rollbackAllocationRecord(cfg, scratch.allocationId);
    try {
      fs.unlinkSync(scratch.metaPath);
    } catch {}
    try {
      fs.rmdirSync(scratch.scratchDir);
    } catch {}
    if (effective.root !== storage.cache) return retryCache();
    return {
      ok: false,
      strictFailed: storage.mode === 'strict',
      reason: 'index_write_failed',
      warning: `Failed to persist run metadata/index at ${metaPath}: ${String(err?.message || err)}`,
    };
  }

  const profile = resolveLaneStorageProfile(entityName, {
    entityId,
    projectId: proj.projectId,
    policy: storage.policy,
  });
  const env: Record<string, string> = {
    TEMP: runTempDir,
    TMP: runTempDir,
    AI_DATA_ROOT: storage.root,
    AI_PROJECT_KEY: proj.projectKey,
    AI_LANE_KEY: laneKey,
    AI_LANE_RUN_ID: runId,
    AI_LANE_RUN_TEMP: runTempDir,
    AI_LANE_SCRATCH: scratch.scratchDir,
    AI_EPHEMERAL_SCRATCH: effective.root,
    AI_PROJECT_WORK: projectWorkRoot,
    AI_PROJECT_CACHE: projectCacheRoot,
    AI_PROJECT_ARCHIVES: projectArchivesRoot,
    ...(proj.vaultDir ? {AI_PROJECT_VAULT: proj.vaultDir} : {}),
  };

  return {
    ok: true,
    allocation: {
      allocationId,
      scratchAllocationId: scratch.allocationId,
      runId,
      host: storage.hostName,
      projectId: proj.projectId,
      projectKey: proj.projectKey,
      entityId,
      laneKey,
      conversationId: conversation.id,
      runTempDir,
      runScratchDir: scratch.scratchDir,
      fallbackReason: effective.fallbackReason,
      metaPath,
      scratchMetaPath: scratch.metaPath,
      createdAtUtc,
      childPid: null,
      childIdentityStatus: 'unknown',
      childStartUtc: null,
      state: 'active',
      env,
      storage,
      vaultDir: proj.vaultDir,
      profile,
    },
  };
}

/** G164-11: Record actual observed child process identity (never manager's PID). */
export function updateLaneRunChildProcess(
  cfg: Pick<Config, 'runtime'>,
  allocation: LaneRunTempAllocation | null | undefined,
  childPid: number | null | undefined,
): void {
  if (!allocation) return;
  const observedPid = typeof childPid === 'number' && Number.isInteger(childPid) && childPid > 0 ? childPid : null;
  const startUtc = observedPid ? new Date().toISOString() : null;
  allocation.childPid = observedPid;
  allocation.childIdentityStatus = observedPid ? 'observed' : 'unknown';
  allocation.childStartUtc = startUtc;
  try {
    assertNoReparseInChain(allocation.metaPath);
    if (fs.existsSync(allocation.metaPath)) {
      const existing = JSON.parse(fs.readFileSync(allocation.metaPath, 'utf8'));
      if (existing && existing.allocationId === allocation.allocationId && existing.projectId === allocation.projectId) {
        existing.childPid = allocation.childPid;
        existing.childIdentityStatus = allocation.childIdentityStatus;
        existing.childStartUtc = allocation.childStartUtc;
        atomicWriteJson(allocation.metaPath, existing);
      }
    }
    withDurableStorageIndexLock(cfg, () => {
      const idx = readDurableStorageIndexStrict(cfg);
      const rec = idx.allocations[allocation.allocationId];
      if (rec) {
        rec.childPid = allocation.childPid;
        rec.childIdentityStatus = allocation.childIdentityStatus;
        rec.childStartUtc = allocation.childStartUtc;
        saveDurableStorageIndex(cfg, idx);
      }
    });
  } catch {}
}

/**
 * G164-11: Transition run temp & scratch metadata ONLY after confirmed process exit (or mark 'uncertain_reconcile').
 * Supports later transition from 'uncertain_reconcile' -> 'closed' once delayed exit confirms.
 */
export function closeLaneRunTemp(
  cfg: Pick<Config, 'runtime'>,
  allocation: LaneRunTempAllocation | null | undefined,
  state: 'closed' | 'closed_error' | 'uncertain_reconcile' = 'closed',
): void {
  if (!allocation) return;
  if (allocation.state === 'closed' || allocation.state === 'closed_error') return;
  allocation.state = state;
  const closedAtUtc = state === 'uncertain_reconcile' ? null : new Date().toISOString();

  const updateOne = (metaPath: string, allocId: string, dirPath: string, dataClass: 'cache_run_temp' | 'cache_task_scratch') => {
    try {
      assertNoReparseInChain(metaPath);
      if (fs.existsSync(metaPath)) {
        const existing = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (existing && existing.allocationId === allocId && existing.projectId === allocation.projectId) {
          existing.state = state;
          existing.closedAtUtc = closedAtUtc;
          atomicWriteJson(metaPath, existing);
        }
      }
    } catch {}
    try {
      commitAllocationRecord(cfg, {
        version: 1,
        allocationId: allocId,
        dataClass,
        host: allocation.host,
        projectId: allocation.projectId,
        projectKey: allocation.projectKey,
        entityId: allocation.entityId,
        laneKey: allocation.laneKey,
        conversationId: allocation.conversationId,
        runId: allocation.runId,
        path: dirPath,
        createdAtUtc: allocation.createdAtUtc,
        closedAtUtc,
        state,
        retention: 'ephemeral',
        childPid: allocation.childPid,
        childIdentityStatus: allocation.childIdentityStatus,
        childStartUtc: allocation.childStartUtc,
      });
    } catch {}
  };

  updateOne(allocation.metaPath, allocation.allocationId, allocation.runTempDir, 'cache_run_temp');
  updateOne(allocation.scratchMetaPath, allocation.scratchAllocationId, allocation.runScratchDir, 'cache_task_scratch');

  // G164-R2-10: Also close any task-specific Scratch directories allocated under this live run!
  try {
    withDurableStorageIndexLock(cfg, () => {
      const idx = readDurableStorageIndexStrict(cfg);
      let dirty = false;
      for (const rec of Object.values(idx.allocations)) {
        if (
          rec.dataClass === 'cache_task_scratch' &&
          rec.allocationId !== allocation.scratchAllocationId &&
          rec.host === allocation.host &&
          rec.runId === allocation.runId &&
          rec.conversationId === allocation.conversationId &&
          (rec.state === 'active' || rec.state === 'uncertain_reconcile') &&
          withinScratch(allocation.storage, rec.path)
        ) {
          const mp = path.join(rec.path, 'workspace-meta.json');
          try {
            assertNoReparseInChain(mp);
            if (fs.existsSync(mp)) {
              const existing = JSON.parse(fs.readFileSync(mp, 'utf8'));
              if (existing && existing.allocationId === rec.allocationId && existing.projectId === rec.projectId) {
                existing.state = state;
                existing.closedAtUtc = closedAtUtc;
                atomicWriteJson(mp, existing);
              }
            }
          } catch {}
          rec.state = state;
          rec.closedAtUtc = closedAtUtc;
          dirty = true;
        }
      }
      if (dirty) {
        saveDurableStorageIndex(cfg, idx);
      }
    });
  } catch {}
}

/**
 * G164-R2-05 & G164-R2-12: Look up ONLY confirmed OPEN task Work allocations physically contained within workRoot.
 * Closed/archived Work is excluded by default unless includeClosed=true.
 */
export function findOpenTaskWorkAllocation(
  cfg: Pick<Config, 'runtime'>,
  host: string,
  projectId: string,
  taskKey: string,
  workRoot?: string,
  options: {includeClosed?: boolean} = {},
): StorageAllocationRecord | null {
  let idx: DurableStorageIndex;
  try {
    idx = readDurableStorageIndexStrict(cfg);
  } catch {
    return null;
  }
  const pidLow = projectId.toLowerCase();
  const candidates = Object.values(idx.allocations)
    .filter(
      (r) =>
        r.dataClass === 'task_work' &&
        (options.includeClosed ? (r.state === 'open' || r.state === 'closed') : r.state === 'open') &&
        r.host === host &&
        r.projectId.toLowerCase() === pidLow &&
        r.taskKey === taskKey &&
        (!workRoot || isWithinRoot(workRoot, r.path)) &&
        fs.existsSync(r.path),
    )
    .sort((a, b) => b.createdAtUtc.localeCompare(a.createdAtUtc));

  for (const cand of candidates) {
    try {
      assertNoReparseInChain(cand.path);
      const metaPath = path.join(cand.path, 'workspace-meta.json');
      assertNoReparseInChain(metaPath);
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const metaStateOk = options.includeClosed
        ? meta.state === 'open' || meta.state === 'closed'
        : meta.state === 'open';
      if (
        meta &&
        meta.allocationId === cand.allocationId &&
        metaStateOk &&
        typeof meta.projectId === 'string' &&
        meta.projectId.toLowerCase() === pidLow
      ) {
        return cand;
      }
    } catch {}
  }
  return null;
}

export function allocateTaskWorkDir(
  cfg: Config,
  conversation: Pick<Conversation, 'id' | 'project' | 'entity' | 'entityId' | 'cwd' | 'activeTaskId'>,
  params: {
    topic: string;
    retention?: 'keep' | '30d' | 'ephemeral';
    summary?: string;
    reproducibilityBasis?: string;
    /** Shared root task key (for multi-lane same-project collaboration, G164-09). */
    sharedTaskKey?: string | null;
    taskId?: string | null;
    workId?: string | null;
    activeRun?: LaneRunTempAllocation | null;
    laneSubdir?: boolean;
  },
  spec?: Pick<EntitySpec, 'id' | 'project' | 'entity' | 'charter'>,
  options: {hostNameOverride?: string; allowCustomRoots?: boolean; minFreeBytes?: number} = {},
): TaskWorkAllocation {
  const loaded = loadValidatedStoragePaths(cfg, options);
  if (!loaded.ok) {
    throw Object.assign(new Error(loaded.warning || `Storage unavailable: ${loaded.reason}`), {
      status: 503,
      code: loaded.reason,
    });
  }
  const storage = loaded.paths;
  const proj = resolveProjectStorageIdentity(cfg, conversation.project, spec, {
    canonicalProjectKeys: storage.policy?.canonicalProjectKeys,
  });
  const entityName = spec?.entity || conversation.entity || 'chat';
  const entityId = spec?.id || conversation.entityId || conversation.id;
  const laneKey = sanitizeStorageSegment(entityName, entityId, 24);
  const retention =
    params.retention === 'keep' || params.retention === 'ephemeral' || params.retention === '30d'
      ? params.retention
      : '30d';

  const topicRaw = (params.topic || '').trim();
  if (!topicRaw) {
    throw Object.assign(new Error('Parameter "topic" is required to allocate a Work directory'), {status: 400});
  }
  // G164-09: Prefer explicit server-verified sharedTaskKey (root task across collaborating lanes of same project)
  const taskRef =
    (params.sharedTaskKey || params.taskId || params.workId || conversation.activeTaskId || '').trim() || null;
  const stableTaskKey = taskRef || `topic:${sanitizeStorageSegment(topicRaw, conversation.id, 32).toLowerCase()}`;

  // G164-12 & G164-R2-10: Reuse active task-scoped Scratch for same (task, lane, run), or allocate exclusively once!
  const runId = params.activeRun?.runId || randomBytes(4).toString('hex');
  const existingTaskScratch = findActiveTaskScratchAllocation(
    cfg,
    storage,
    proj.projectId,
    entityId,
    stableTaskKey,
    runId,
  );
  let taskScratch: {scratchDir: string; allocationId: string; metaPath: string};
  let createdFreshScratch = false;
  const freshScratch = (root: string) => {
    const allocated = allocateTaskScratchDir(cfg, storage, proj, entityId, entityName, laneKey,
      conversation.id, stableTaskKey, runId, root);
    createdFreshScratch = true;
    return allocated;
  };
  const root = existingTaskScratch
    ? (storage.ephemeralScratch && isWithinRoot(storage.ephemeralScratch, existingTaskScratch.path)
        ? storage.ephemeralScratch : storage.cache)
    : resolveEffectiveEphemeralRoot(storage, options).root;
  try {
    if (existingTaskScratch) {
      assertNoReparseInChain(existingTaskScratch.path);
      verifyDirectoryWritable(existingTaskScratch.path);
      taskScratch = {
        scratchDir: existingTaskScratch.path,
        allocationId: existingTaskScratch.allocationId,
        metaPath: path.join(existingTaskScratch.path, 'workspace-meta.json'),
      };
    } else {
      taskScratch = freshScratch(root);
    }
  } catch (error) {
    if (root === storage.cache) throw error;
    console.warn('Ephemeral task scratch allocation failed. Retrying in Cache.');
    taskScratch = freshScratch(storage.cache);
  }
  const rollbackFreshScratch = () => {
    if (!createdFreshScratch) return;
    rollbackAllocationRecord(cfg, taskScratch.allocationId);
    try {
      fs.unlinkSync(taskScratch.metaPath);
    } catch {}
    try {
      fs.rmdirSync(taskScratch.scratchDir);
    } catch {}
  };
  const archivesDir = path.join(storage.archives, proj.projectKey);

  // G164-15, G164-17, G164-R2-05, G164-R2-12: Look up ONLY confirmed OPEN Work inside storage.work!
  const existingTaskAlloc = findOpenTaskWorkAllocation(
    cfg,
    storage.hostName,
    proj.projectId,
    stableTaskKey,
    storage.work,
  );
  if (existingTaskAlloc) {
    try {
      const needLaneSubdir =
        Boolean(params.laneSubdir) || existingTaskAlloc.entityId.toLowerCase() !== entityId.toLowerCase();
      const laneWorkDir = needLaneSubdir ? path.join(existingTaskAlloc.path, laneKey) : existingTaskAlloc.path;
      if (!isWithinRoot(storage.work, laneWorkDir)) {
        throw Object.assign(new Error('Work directory path escaped the approved root'), {status: 403});
      }
      assertNoReparseInChain(laneWorkDir);
      fs.mkdirSync(laneWorkDir, {recursive: true});
      verifyDirectoryWritable(laneWorkDir);

      // G164-09: Record collaborating lane's own workId & laneWorkDir in verified Work metadata + durable index!
      const existingMetaPath = path.join(existingTaskAlloc.path, 'workspace-meta.json');
      if (params.workId || laneWorkDir !== existingTaskAlloc.path) {
        assertNoReparseInChain(existingMetaPath);
        const existingMeta = JSON.parse(fs.readFileSync(existingMetaPath, 'utf8')) as WorkspaceMetaFile;
        if (
          existingMeta &&
          existingMeta.allocationId === existingTaskAlloc.allocationId &&
          existingMeta.projectId.toLowerCase() === proj.projectId.toLowerCase()
        ) {
          const list = Array.isArray(existingMeta.contributingWorks) ? [...existingMeta.contributingWorks] : [];
          const entryKey = `${params.workId || ''}|${entityId.toLowerCase()}|${normPath(laneWorkDir)}`;
          const alreadyPresent = list.some(
            (w) => `${w.workId || ''}|${w.entityId.toLowerCase()}|${normPath(w.laneWorkDir)}` === entryKey,
          );
          if (!alreadyPresent) {
            list.push({
              workId: params.workId ?? null,
              entityId,
              laneKey,
              conversationId: conversation.id,
              laneWorkDir,
              joinedAtUtc: new Date().toISOString(),
            });
            existingMeta.contributingWorks = list;
            atomicWriteJson(existingMetaPath, existingMeta);
            withDurableStorageIndexLock(cfg, () => {
              const idx = readDurableStorageIndexStrict(cfg);
              if (idx.allocations[existingTaskAlloc.allocationId]) {
                idx.allocations[existingTaskAlloc.allocationId].contributingWorks = list;
                saveDurableStorageIndex(cfg, idx);
              }
            });
          }
        }
      }

      return {
        allocationId: existingTaskAlloc.allocationId,
        reused: true,
        host: storage.hostName,
        projectId: proj.projectId,
        projectKey: proj.projectKey,
        entityId,
        laneKey,
        taskKey: stableTaskKey,
        workDir: existingTaskAlloc.path,
        laneWorkDir,
        scratchDir: taskScratch.scratchDir,
        archivesDir,
        vaultDir: proj.vaultDir,
        metaPath: existingMetaPath,
        retention: existingTaskAlloc.retention || retention,
        reviewAfterUtc: existingTaskAlloc.reviewAfterUtc ?? null,
        createdAtUtc: existingTaskAlloc.createdAtUtc,
      };
    } catch (err) {
      rollbackFreshScratch();
      throw err;
    }
  }

  // G164-16 & G164-R2-11: Exclusive non-recursive directory creation + wx metadata creation with ownership-tracked rollback!
  const today = new Date().toISOString().slice(0, 10);
  const topicSlug = sanitizeStorageSegment(topicRaw, stableTaskKey, 36);
  const shortTaskSuffix = shortHash(stableTaskKey, 6);
  const baseFolderName = /^\d{4}-\d{2}-\d{2}-/.test(topicSlug)
    ? `${topicSlug}-${shortTaskSuffix}`
    : `${today}-${topicSlug}-${shortTaskSuffix}`;
  const projectWorkRoot = path.join(storage.work, proj.projectKey);
  const allocationId = `alloc-${randomBytes(6).toString('hex')}`;
  let workDir = '';
  let laneWorkDir = '';
  let workMetaCreatedByUs = false;
  let laneSubdirCreatedByUs = false;
  let metaPath = '';
  try {
    workDir = createExclusiveDirectory(storage.work, projectWorkRoot, baseFolderName).dirPath;
    laneWorkDir = params.laneSubdir ? path.join(workDir, laneKey) : workDir;
    if (laneWorkDir !== workDir) {
      assertNoReparseInChain(laneWorkDir);
      fs.mkdirSync(laneWorkDir);
      laneSubdirCreatedByUs = true;
    }

    const createdAtUtc = new Date().toISOString();
    const reviewAfterUtc =
      retention === 'keep'
        ? null
        : new Date(Date.now() + (retention === 'ephemeral' ? 7 : 30) * 86_400_000).toISOString();

    metaPath = path.join(workDir, 'workspace-meta.json');
    const meta: WorkspaceMetaFile = {
      version: 1,
      allocationId,
      host: storage.hostName,
      projectId: proj.projectId,
      projectKey: proj.projectKey,
      entityId,
      laneKey,
      conversationId: conversation.id,
      taskId: params.taskId ?? conversation.activeTaskId ?? null,
      workId: params.workId ?? null,
      runId,
      owner: `${proj.projectKey}/${entityName}`,
      state: 'open',
      createdAtUtc,
      closedAtUtc: null,
      reviewAfterUtc,
      retention,
      dataClass: 'task_work',
      reproducibilityBasis:
        (params.reproducibilityBasis || '').trim() ||
        (retention === 'ephemeral' ? 'declared_reproducible_review_only' : 'task_deliverable_preserved'),
      summary: (params.summary || topicRaw).trim().slice(0, 300),
      resultRefs: [],
      protection: 'work_preserved_default',
    };
    createExclusiveJsonFile(metaPath, meta);
    workMetaCreatedByUs = true;

    // G164-17: Durable commit fails closed if index cannot be persisted!
    commitAllocationRecord(cfg, {
      version: 1,
      allocationId,
      dataClass: 'task_work',
      host: storage.hostName,
      projectId: proj.projectId,
      projectKey: proj.projectKey,
      entityId,
      laneKey,
      conversationId: conversation.id,
      taskKey: stableTaskKey,
      workId: params.workId ?? null,
      runId,
      path: workDir,
      createdAtUtc,
      closedAtUtc: null,
      state: 'open',
      retention,
      reviewAfterUtc,
      resultRefs: [],
    });

    return {
      allocationId,
      reused: false,
      host: storage.hostName,
      projectId: proj.projectId,
      projectKey: proj.projectKey,
      entityId,
      laneKey,
      taskKey: stableTaskKey,
      workDir,
      laneWorkDir,
      scratchDir: taskScratch.scratchDir,
      archivesDir,
      vaultDir: proj.vaultDir,
      metaPath,
      retention,
      reviewAfterUtc,
      createdAtUtc,
    };
  } catch (err) {
    if (workMetaCreatedByUs && metaPath) {
      try {
        fs.unlinkSync(metaPath);
      } catch {}
    }
    if (laneSubdirCreatedByUs && laneWorkDir && laneWorkDir !== workDir) {
      try {
        fs.rmdirSync(laneWorkDir);
      } catch {}
    }
    if (workDir) {
      try {
        fs.rmdirSync(workDir);
      } catch {}
    }
    rollbackFreshScratch();
    throw err;
  }
}

/** G164-20: Record a confirmed published result reference onto open task Work metadata + durable index. */
export function recordWorkResultRef(
  cfg: Config,
  projectIdOrName: string,
  taskKey: string | null | undefined,
  resultRef: string,
  spec?: Pick<EntitySpec, 'project' | 'charter'>,
  options: {hostNameOverride?: string; allowCustomRoots?: boolean} = {},
): boolean {
  if (!taskKey || !resultRef) return false;
  const loaded = loadValidatedStoragePaths(cfg, options);
  if (!loaded.ok) return false;
  let proj: ProjectStorageIdentity;
  try {
    proj = resolveProjectStorageIdentity(cfg, projectIdOrName, spec, {readOnly: true});
  } catch {
    return false;
  }
  const existing = findOpenTaskWorkAllocation(
    cfg,
    loaded.paths.hostName,
    proj.projectId,
    taskKey,
    loaded.paths.work,
  );
  if (!existing || !isWithinRoot(loaded.paths.work, existing.path)) return false;
  const metaPath = path.join(existing.path, 'workspace-meta.json');
  try {
    assertNoReparseInChain(metaPath);
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as WorkspaceMetaFile;
    if (meta.allocationId !== existing.allocationId || meta.projectId.toLowerCase() !== proj.projectId.toLowerCase()) {
      return false;
    }
    const refs = Array.isArray(meta.resultRefs) ? [...meta.resultRefs] : [];
    if (!refs.includes(resultRef)) refs.push(resultRef);
    meta.resultRefs = refs;
    atomicWriteJson(metaPath, meta);
    withDurableStorageIndexLock(cfg, () => {
      const idx = readDurableStorageIndexStrict(cfg);
      if (idx.allocations[existing.allocationId]) {
        idx.allocations[existing.allocationId].resultRefs = refs;
        saveDurableStorageIndex(cfg, idx);
      }
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * G164-20, G164-R2-10, G164-R2-12, G164-R2-13: Finalize open task Work metadata ONLY on confirmed task completion.
 * Recalculates reviewAfterUtc strictly from closedAtUtc (null for keep, +7d ephemeral, +30d default),
 * and closes active task-specific Scratch records for the completed task. Never deletes files!
 */
export function finalizeTaskWorkDir(
  cfg: Config,
  projectIdOrName: string,
  taskKey: string | null | undefined,
  spec?: Pick<EntitySpec, 'project' | 'charter'>,
  options: {hostNameOverride?: string; allowCustomRoots?: boolean; nowMs?: number} = {},
): {finalized: boolean; workDir?: string; closedAtUtc?: string; reviewAfterUtc?: string | null; resultRefs?: string[]} {
  if (!taskKey) return {finalized: false};
  const loaded = loadValidatedStoragePaths(cfg, options);
  if (!loaded.ok) return {finalized: false};
  let proj: ProjectStorageIdentity;
  try {
    proj = resolveProjectStorageIdentity(cfg, projectIdOrName, spec, {readOnly: true});
  } catch {
    return {finalized: false};
  }
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const closedAtUtc = new Date(nowMs).toISOString();

  // Close any active task-specific Scratch allocations for this task even if no Work dir was created
  const closeTaskScratches = (idx: DurableStorageIndex): boolean => {
    let changed = false;
    const pidLow = proj.projectId.toLowerCase();
    for (const rec of Object.values(idx.allocations)) {
      if (
        rec.dataClass === 'cache_task_scratch' &&
        rec.state === 'active' &&
        rec.host === loaded.paths.hostName &&
        rec.projectId.toLowerCase() === pidLow &&
        rec.taskKey === taskKey &&
        withinScratch(loaded.paths, rec.path)
      ) {
        const mp = path.join(rec.path, 'workspace-meta.json');
        try {
          assertNoReparseInChain(mp);
          if (fs.existsSync(mp)) {
            const sm = JSON.parse(fs.readFileSync(mp, 'utf8'));
            if (sm && sm.allocationId === rec.allocationId && sm.projectId.toLowerCase() === pidLow) {
              sm.state = 'closed';
              sm.closedAtUtc = closedAtUtc;
              atomicWriteJson(mp, sm);
            }
          }
        } catch {}
        rec.state = 'closed';
        rec.closedAtUtc = closedAtUtc;
        changed = true;
      }
    }
    return changed;
  };

  const existing = findOpenTaskWorkAllocation(
    cfg,
    loaded.paths.hostName,
    proj.projectId,
    taskKey,
    loaded.paths.work,
  );
  if (!existing || !isWithinRoot(loaded.paths.work, existing.path)) {
    try {
      withDurableStorageIndexLock(cfg, () => {
        const idx = readDurableStorageIndexStrict(cfg);
        if (closeTaskScratches(idx)) saveDurableStorageIndex(cfg, idx);
      });
    } catch {}
    return {finalized: false};
  }
  const metaPath = path.join(existing.path, 'workspace-meta.json');
  try {
    assertNoReparseInChain(metaPath);
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as WorkspaceMetaFile;
    if (
      meta.allocationId !== existing.allocationId ||
      meta.projectId.toLowerCase() !== proj.projectId.toLowerCase() ||
      meta.state !== 'open'
    ) {
      return {finalized: false};
    }
    meta.state = 'closed';
    meta.closedAtUtc = closedAtUtc;
    // G164-R2-13: Always calculate reviewAfterUtc from closedAtUtc according to retention policy!
    meta.reviewAfterUtc =
      meta.retention === 'keep'
        ? null
        : new Date(nowMs + (meta.retention === 'ephemeral' ? 7 : 30) * 86_400_000).toISOString();
    atomicWriteJson(metaPath, meta);
    withDurableStorageIndexLock(cfg, () => {
      const idx = readDurableStorageIndexStrict(cfg);
      if (idx.allocations[existing.allocationId]) {
        idx.allocations[existing.allocationId].state = 'closed';
        idx.allocations[existing.allocationId].closedAtUtc = closedAtUtc;
        idx.allocations[existing.allocationId].reviewAfterUtc = meta.reviewAfterUtc;
      }
      closeTaskScratches(idx);
      saveDurableStorageIndex(cfg, idx);
    });
    return {
      finalized: true,
      workDir: existing.path,
      closedAtUtc,
      reviewAfterUtc: meta.reviewAfterUtc,
      resultRefs: meta.resultRefs,
    };
  } catch {
    return {finalized: false};
  }
}

/**
 * Deterministic, compact static storage context block injected via Harness v2.
 * Intentionally omits ephemeral runId & active temp status so appendHash stays stable across turns
 * and never triggers unnecessary idle agent respawns on Gemini/Codex.
 */
export function renderStorageContextBlock(
  cfg: Config,
  conversation: Pick<Conversation, 'project' | 'entity' | 'entityId' | 'cwd'>,
  spec?: Pick<EntitySpec, 'id' | 'project' | 'entity' | 'charter' | 'cwd'>,
  options: {hostNameOverride?: string; allowCustomRoots?: boolean; minFreeBytes?: number} = {},
): string {
  const loaded = loadValidatedStoragePaths(cfg, options);
  if (!loaded.ok) return '';
  const storage = loaded.paths;
  let proj: ProjectStorageIdentity;
  try {
    proj = resolveProjectStorageIdentity(cfg, conversation.project, spec, {
      readOnly: true,
      canonicalProjectKeys: storage.policy?.canonicalProjectKeys,
    });
  } catch {
    return '';
  }
  const entityName = spec?.entity || conversation.entity || 'chat';
  const entityId = spec?.id || conversation.entityId || 'lane';
  const laneKey = sanitizeStorageSegment(entityName, entityId, 24);
  const profile = resolveLaneStorageProfile(entityName, {
    entityId,
    projectId: proj.projectId,
    policy: storage.policy,
  });
  const workRoot = path.join(storage.work, proj.projectKey);
  // Only the dynamic turn note reports volume availability and the live fallback.
  const scratchRoot = path.join(storage.ephemeralScratch || storage.cache, proj.projectKey, '_scratch', laneKey);
  const archivesRoot = path.join(storage.archives, proj.projectKey);
  const codeDir = spec?.cwd || conversation.cwd || '';

  const tierLabel =
    profile.tier === 'system'
      ? 'system (mandate-scoped host diagnostics)'
      : profile.tier === 'standard_scoped'
        ? `standard + scoped exception (${profile.scopeNote})`
        : 'standard';

  const directiveAttr = storage.directive ? ` directive="${storage.directive}"` : '';
  const lines = [
    `<CohaveroStorage host="${storage.hostName}"${directiveAttr} mode="${storage.mode}" profile="${profile.tier}">`,
    `Storage profile: ${tierLabel}; permanent scheduled tasks (allowPermanent): false.`,
    ...(proj.vaultDir ? [`- Vault (markdown notes, no raw dumps or binaries): ${proj.vaultDir}`] : []),
    ...(codeDir ? [`- Code (cwd): ${codeDir}`] : []),
    `- Work (deliverables and non-reproducible artifacts; allocate on demand via agent_workspace.allocate_work_dir): ${workRoot}`,
    `- Scratch (reproducible temp files only; active run path and TEMP status are injected per turn): ${scratchRoot}`,
    `- Archives (verified packages): ${archivesRoot}`,
    `Rules: (1) do not leave artifacts in drive roots or Vault; (2) for owner-task waits (30s to 60m) use report_task(status='continue', resumeAfterSeconds=...), not OS scheduled tasks; (3) when closing a task, report result path, publication link, remaining temp objects, and review date.`,
    `</CohaveroStorage>`,
  ];
  return lines.join('\n');
}

/**
 * Dynamic per-turn storage routing note with actual AI_TASK_WORK (if allocated for this task),
 * actual Scratch directory, and honest TEMP status (isolated path or fallback warning).
 */
export function renderDynamicTurnStorageNote(
  cfg: Config,
  conversation: Pick<Conversation, 'id' | 'project' | 'entity' | 'entityId' | 'activeTaskId'>,
  params: {
    sharedTaskKey?: string | null;
    activeRun?: LaneRunTempAllocation | null;
    routingFallbackReason?: string | null;
  },
  spec?: Pick<EntitySpec, 'id' | 'project' | 'entity' | 'charter'>,
  options: {hostNameOverride?: string; allowCustomRoots?: boolean} = {},
): string {
  const loaded = loadValidatedStoragePaths(cfg, options);
  if (!loaded.ok) {
    if (loaded.reason === 'test_mode_disabled') return '';
    if (loaded.strictFailed) {
      return `[Turn storage context: strict storage policy verification failed (${loaded.reason}); execution blocked until policy is restored]`;
    }
    if (params.routingFallbackReason || loaded.warning) {
      return `[Turn storage context: managed routing unavailable (${params.routingFallbackReason || loaded.reason}); using standard shared Cache]`;
    }
    return '';
  }
  let proj: ProjectStorageIdentity;
  try {
    proj = resolveProjectStorageIdentity(cfg, conversation.project, spec, {
      readOnly: true,
      canonicalProjectKeys: loaded.paths.policy?.canonicalProjectKeys,
    });
  } catch {
    return '';
  }
  const taskKey = (params.sharedTaskKey || conversation.activeTaskId || '').trim() || null;
  const allocatedWork = taskKey
    ? findOpenTaskWorkAllocation(cfg, loaded.paths.hostName, proj.projectId, taskKey, loaded.paths.work)
    : null;
  const entityName = spec?.entity || conversation.entity || 'chat';
  const entityId = spec?.id || conversation.entityId || conversation.id;
  const laneKey = sanitizeStorageSegment(entityName, entityId, 24);
  const boundTaskScratch = taskKey
    ? findActiveTaskScratchAllocation(
        cfg,
        loaded.paths,
        proj.projectId,
        entityId,
        taskKey,
        params.activeRun?.runId ?? null,
      )
    : null;
  const effectiveScratchDir = boundTaskScratch?.path || params.activeRun?.runScratchDir || null;
  const workLine = allocatedWork
    ? `AI_TASK_WORK=${allocatedWork.path}${allocatedWork.entityId.toLowerCase() !== entityId.toLowerCase() ? ` (lane subdir: ${path.join(allocatedWork.path, laneKey)})` : ''}`
    : `AI_TASK_WORK=unallocated (call agent_workspace.allocate_work_dir when creating artifacts under ${path.join(loaded.paths.work, proj.projectKey)})`;
  const tempLine = params.activeRun
    ? `TEMP/TMP=${params.activeRun.runTempDir} (isolated, runId=${params.activeRun.runId}); AI_LANE_SCRATCH=${effectiveScratchDir}`
    : `TEMP/TMP=fallback shared Cache (${params.routingFallbackReason || 'not isolated'})${effectiveScratchDir ? `; AI_LANE_SCRATCH=${effectiveScratchDir}` : ''}`;
  const active = params.activeRun;
  const ephemeral = active?.env?.AI_EPHEMERAL_SCRATCH
    ? {root: active.env.AI_EPHEMERAL_SCRATCH, fallbackReason: active.fallbackReason}
    : resolveEffectiveEphemeralRoot(loaded.paths, {...options, ensureDir: false});
  const detail = `AI_EPHEMERAL_SCRATCH=${ephemeral.root}${ephemeral.fallbackReason ? ` (fallbackReason=${ephemeral.fallbackReason})` : ''}`;
  return `<CohaveroTurnStorage host="${loaded.paths.hostName}">${workLine}; ${tempLine}; ${detail}</CohaveroTurnStorage>`;
}

/**
 * G164-09: Resolve a server-confirmed shared Work task key across collaborating lanes of the SAME project.
 * Walks the verified parent/root chain; uses the highest ancestor whose conversation belongs to the same project,
 * while keeping cross-project delegations isolated under their own incoming workId.
 */
export function resolveSharedWorkTaskKey(params: {
  conversationProject: string;
  activeTaskId?: string | null;
  ownerTaskId?: string | null;
  incomingWork?: {
    id: string;
    root?: string | null;
    parent?: string | null;
    conversationId?: string | null;
  } | null;
  getWorkById?: (workId: string) => {
    id: string;
    root?: string | null;
    parent?: string | null;
    conversationId?: string | null;
    origin?: string;
    kind?: string;
  } | null;
  getConversationProject?: (conversationId: string) => string | null;
}): string | null {
  const targetProject = (params.conversationProject || '').trim().toLowerCase();
  const incoming = params.incomingWork;
  if (incoming?.id) {
    let sharedAncestor: string | null = null;
    let crossedProjectBoundary = false;
    let chainBroken = false;
    if (params.getWorkById && params.getConversationProject && targetProject) {
      const seen = new Set<string>([incoming.id]);
      let ancId: string | null | undefined = incoming.parent;
      for (let hop = 0; hop < 16 && ancId; hop++) {
        if (seen.has(ancId)) {
          chainBroken = true;
          break;
        }
        seen.add(ancId);
        let anc: ReturnType<NonNullable<typeof params.getWorkById>> = null;
        try {
          anc = params.getWorkById(ancId);
        } catch {
          chainBroken = true;
          break;
        }
        if (!anc) {
          chainBroken = true;
          break;
        }
        const ancProj = anc.conversationId
          ? (params.getConversationProject(anc.conversationId) || '').trim().toLowerCase()
          : '';
        if (!ancProj || ancProj !== targetProject) {
          crossedProjectBoundary = true;
          break;
        }
        sharedAncestor = anc.id;
        if (anc.origin === 'chat') break;
        ancId = anc.parent;
      }
      // G164-R2-14: NEVER bypass a detected cross-project boundary or broken parent chain via fallback incoming.root!
      if (
        !sharedAncestor &&
        !crossedProjectBoundary &&
        !chainBroken &&
        !incoming.parent &&
        incoming.root &&
        incoming.root !== incoming.id &&
        !seen.has(incoming.root)
      ) {
        try {
          const rootWork = params.getWorkById(incoming.root);
          const rootProj = rootWork?.conversationId
            ? (params.getConversationProject(rootWork.conversationId) || '').trim().toLowerCase()
            : '';
          if (rootWork && rootProj && rootProj === targetProject) {
            sharedAncestor = rootWork.id;
          }
        } catch {}
      }
    }
    return sharedAncestor || incoming.id;
  }
  return (params.ownerTaskId || params.activeTaskId || '').trim() || null;
}

export function resolveManagedPublishRoots(
  cfg: Config,
  projectIdOrName: string,
  spec?: Pick<EntitySpec, 'project' | 'charter'>,
  options: {hostNameOverride?: string; allowCustomRoots?: boolean; minFreeBytes?: number} = {},
): string[] {
  const loaded = loadValidatedStoragePaths(cfg, options);
  if (!loaded.ok) return [];
  try {
    const proj = resolveProjectStorageIdentity(cfg, projectIdOrName, spec, {
      readOnly: true,
      canonicalProjectKeys: loaded.paths.policy?.canonicalProjectKeys,
    });
    return [
      path.join(loaded.paths.work, proj.projectKey),
      path.join(loaded.paths.archives, proj.projectKey),
    ];
  } catch {
    return [];
  }
}
