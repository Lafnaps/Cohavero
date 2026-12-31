/**
 * Live worker pool & sidecar audit concurrency settings service.
 * Persists updates atomically to config.json (UTF-8 without BOM, shared withConfigLock,
 * SHA-256 CAS, transition guard) and hot-applies them into the running manager without restart.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  getLoadedConfigFile,
  validateAuditMaxConcurrentGlobal,
  validateStartupConfigObject,
  validateWorkerPoolConfig,
  withConfigLock,
  type Config,
  type WorkerPoolConfig,
  type WorkerPoolProfileConfig,
} from './config.ts';
import { profileCanAttempt } from './gemini-profiles.ts';
import type { Capacity } from './capacity.ts';
import type { Store } from './store.ts';
import type { Engine, Profile } from './types.ts';
import type { SidecarAuditService } from './sidecar-audit.ts';
import { assertNoReparseInChain } from './storage-routing.ts';
import type { WorkerPoolService } from './worker-pool.ts';
import type { WorkerDefaultsLayer, WorkerRole, WorkerScopedDefaultsConfig } from './worker-pool-defaults.ts';
import { inspectWorkerPoolProfileQuotas, type ProfileQuotaSchedulingSummary } from './worker-pool-scheduler.ts';
import {
  DEFAULT_WSL_CODEX_PATH,
  DEFAULT_SPAWN_JITTER_MAX_MS,
  DEFAULT_SPAWN_JITTER_MIN_MS,
  DEFAULT_WORKER_IDLE_TIMEOUT_SECONDS,
  DEFAULT_WORKER_POOL_MAX_CONCURRENT_GLOBAL,
  DEFAULT_WORKER_TIMEOUT_SECONDS,
  DEFAULT_WORKER_TOOL_IDLE_TIMEOUT_SECONDS,
} from './worker-pool-schema.ts';

export type ProfileAuthStatus = 'authenticated' | 'unauthenticated' | 'unknown';

export interface DiscoveredWorkerProfile {
  id: string;
  engine: Engine;
  hasLogin: boolean;
  authStatus: ProfileAuthStatus;
  canAttempt: boolean;
  local: boolean;
  label: string | null;
  model: string;
  effort: string;
  quota?: ProfileQuotaSchedulingSummary | null;
}

export interface NormalizedWorkerPoolSettings {
  enabled: boolean;
  useEphemeralScratch: boolean;
  allowedWorktreeLinkDirs?: string[];
  allowedWslDistros?: string[];
  wslCodexPath?: string;
  maxConcurrentGlobal: number;
  defaultTimeoutSeconds: number;
  idleTimeoutSeconds: number;
  toolIdleTimeoutSeconds: number;
  spawnJitterMinMs: number;
  spawnJitterMaxMs: number;
  defaults?: WorkerPoolConfig['defaults'];
  projectDefaults?: WorkerPoolConfig['projectDefaults'];
  profiles: Record<string, WorkerPoolProfileConfig>;
  disallowedProfiles: string[];
}

export interface WorkerPoolRuntimeStats {
  activeGlobalCount: number;
  queuedCount: number;
  pendingFinalizationsCount: number;
  activeByProfile: Record<string, number>;
  activeAudits: number;
  auditMaxConcurrentGlobal: number;
  shuttingDown: boolean;
}

type PublicWorkerDefaultsLayer = Omit<WorkerDefaultsLayer, 'env'> & { env?: never; envKeys?: string[] };
type PublicWorkerScopedDefaults = PublicWorkerDefaultsLayer & {
  roleDefaults?: Partial<Record<WorkerRole, PublicWorkerDefaultsLayer>>;
};
export type PublicWorkerPoolConfig = Omit<NormalizedWorkerPoolSettings, 'defaults' | 'projectDefaults'> & {
  defaults?: PublicWorkerScopedDefaults;
  projectDefaults?: Record<string, PublicWorkerScopedDefaults>;
};

export interface WorkerPoolSettingsSnapshot {
  workerPool: PublicWorkerPoolConfig;
  auditMaxConcurrentGlobal: number;
  configSha256: string;
  configFileName: string | null;
  writable: boolean;
  writableReason: string | null;
  persistedToFile: boolean;
  diskDiffersFromLive: boolean;
  diskSettings: {
    workerPool: PublicWorkerPoolConfig;
    auditMaxConcurrentGlobal: number;
  } | null;
  discoveredProfiles: DiscoveredWorkerProfile[];
  runtime: WorkerPoolRuntimeStats;
}

export interface WorkerPoolSettingsDeps {
  cfg: Config;
  allProfiles: () => Profile[];
  capacity?: Capacity;
  store?: Pick<Store, 'profileState'>;
  workerPool?: WorkerPoolService;
  sidecarAudit?: SidecarAuditService;
  notify?: (id: string, list?: boolean, catalog?: boolean) => void;
  shuttingDown?: () => boolean;
  renameFn?: typeof fs.renameSync;
  retryDelayMs?: number;
}

export interface WorkerPoolSettingsUpdateRequest {
  expectedConfigSha256: string;
  workerPool: WorkerPoolConfig;
  auditMaxConcurrentGlobal: number;
}

export interface WorkerPoolSettingsUpdateResult {
  ok: true;
  appliedLive: true;
  persisted: boolean;
  restartRequired: false;
  warnings?: string[];
  settings: WorkerPoolSettingsSnapshot;
}

const DEFAULT_AUDIT_MAX_CONCURRENT_GLOBAL = 4;
const configWriteChains = new Map<string, Promise<unknown>>();

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function makeShutdownError(): Error {
  return Object.assign(new Error('Manager is shutting down; settings cannot be modified.'), {
    status: 503,
    code: 'MANAGER_SHUTTING_DOWN',
    notAccepted: true,
  });
}

/**
 * Normalizes effective worker pool settings while strictly preserving configured profile
 * insertion order (used by worker-pool-scheduler as final tie-break order) and disallowed order.
 */
function normalizeEffectiveWorkerPool(raw: WorkerPoolConfig | undefined): NormalizedWorkerPoolSettings {
  const profiles: Record<string, WorkerPoolProfileConfig> = {};
  if (raw?.profiles) {
    for (const key of Object.keys(raw.profiles)) {
      const p = raw.profiles[key];
      profiles[key] = {
        enabled: Boolean(p.enabled),
        engine: p.engine,
        maxConcurrent: p.maxConcurrent,
        weight: p.weight,
        ...(p.model ? { model: p.model } : {}),
        ...(p.effort ? { effort: p.effort } : {}),
        ...(p.serviceTier ? { serviceTier: p.serviceTier } : {}),
      };
    }
  }
  const seenDisallowed = new Set<string>();
  const disallowedProfiles: string[] = [];
  for (const item of raw?.disallowedProfiles || []) {
    const trimmed = item.trim();
    if (!trimmed || seenDisallowed.has(trimmed)) continue;
    seenDisallowed.add(trimmed);
    disallowedProfiles.push(trimmed);
  }

  const idleTimeoutSeconds = raw?.idleTimeoutSeconds ?? DEFAULT_WORKER_IDLE_TIMEOUT_SECONDS;
  return {
    enabled: Boolean(raw?.enabled),
    useEphemeralScratch: raw?.useEphemeralScratch ?? true,
    allowedWorktreeLinkDirs: [...(raw?.allowedWorktreeLinkDirs ?? [])],
    allowedWslDistros: [...(raw?.allowedWslDistros ?? [])],
    wslCodexPath: raw?.wslCodexPath ?? DEFAULT_WSL_CODEX_PATH,
    maxConcurrentGlobal: raw?.maxConcurrentGlobal ?? DEFAULT_WORKER_POOL_MAX_CONCURRENT_GLOBAL,
    defaultTimeoutSeconds: raw?.defaultTimeoutSeconds ?? DEFAULT_WORKER_TIMEOUT_SECONDS,
    idleTimeoutSeconds,
    toolIdleTimeoutSeconds: raw?.toolIdleTimeoutSeconds ?? Math.max(idleTimeoutSeconds, DEFAULT_WORKER_TOOL_IDLE_TIMEOUT_SECONDS),
    spawnJitterMinMs: raw?.spawnJitterMinMs ?? DEFAULT_SPAWN_JITTER_MIN_MS,
    spawnJitterMaxMs: raw?.spawnJitterMaxMs ?? DEFAULT_SPAWN_JITTER_MAX_MS,
    ...(raw?.defaults !== undefined && { defaults: structuredClone(raw.defaults) }),
    ...(raw?.projectDefaults !== undefined && { projectDefaults: structuredClone(raw.projectDefaults) }),
    profiles,
    disallowedProfiles,
  };
}

// Only redact responses. Persistence and change detection need the complete environment maps.
function redactWorkerPoolDefaultsForApi(pool: NormalizedWorkerPoolSettings): PublicWorkerPoolConfig {
  function publicLayer({ env, ...fields }: WorkerDefaultsLayer): PublicWorkerDefaultsLayer {
    return env === undefined ? fields : { ...fields, envKeys: Object.keys(env).sort() };
  }

  function publicScope({ roleDefaults, ...layer }: WorkerScopedDefaultsConfig): PublicWorkerScopedDefaults {
    const result: PublicWorkerScopedDefaults = publicLayer(layer);
    if (roleDefaults) {
      result.roleDefaults = Object.fromEntries(
        Object.entries(roleDefaults).map(([role, values]) => [role, publicLayer(values)]),
      );
    }
    return result;
  }

  const { defaults, projectDefaults, ...fields } = pool;
  return {
    ...fields,
    ...(defaults && { defaults: publicScope(defaults) }),
    ...(projectDefaults && {
      projectDefaults: Object.fromEntries(Object.entries(projectDefaults).map(([id, scope]) => [id, publicScope(scope)])),
    }),
  };
}

function canonicalSettingsDigest(workerPool: NormalizedWorkerPoolSettings, auditMaxConcurrentGlobal: number): string {
  return sha256Hex(JSON.stringify({ workerPool, auditMaxConcurrentGlobal }));
}

function hasActiveConfigTransition(configFile: string): string | null {
  const target = path.resolve(configFile);
  if (fs.existsSync(`${target}.transition-in-progress.json`)) {
    return 'A configuration handover or rollback transition is currently in progress. Retry after it finishes.';
  }
  if (!fs.existsSync(target)) {
    const dir = path.dirname(target);
    const base = path.basename(target).toLowerCase();
    try {
      if (fs.existsSync(dir)) {
        const prefixHandover = `${base}.handover-capture-`;
        const prefixRollback = `${base}.rollback-capture-`;
        for (const name of fs.readdirSync(dir)) {
          const low = name.toLowerCase();
          if ((low.startsWith(prefixHandover) || low.startsWith(prefixRollback)) && !low.endsWith('.staged')) {
            return 'An interrupted handover or rollback capture exists beside config.json. Complete recovery before editing settings.';
          }
        }
      }
    } catch {}
  }
  return null;
}

function checkRegularConfigFile(configFile: string): { ok: true } | { ok: false; code: string; status: number; reason: string } {
  const target = path.resolve(configFile);
  const transition = hasActiveConfigTransition(target);
  if (transition) {
    return { ok: false, code: 'CONFIG_TRANSITION_IN_PROGRESS', status: 409, reason: transition };
  }
  try {
    assertNoReparseInChain(target);
  } catch {
    return {
      ok: false,
      code: 'CONFIG_FILE_UNSAFE',
      status: 409,
      reason: 'Configuration path contains a symbolic link or reparse point.',
    };
  }
  const dir = path.dirname(target);
  try {
    const dirStat = fs.lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return { ok: false, code: 'CONFIG_FILE_UNSAFE', status: 409, reason: 'Configuration directory is unavailable or is a symbolic link.' };
    }
  } catch {
    return { ok: false, code: 'CONFIG_MISSING', status: 409, reason: 'Configuration directory does not exist.' };
  }
  if (!fs.existsSync(target)) {
    return { ok: false, code: 'CONFIG_MISSING', status: 409, reason: 'config.json does not exist on disk.' };
  }
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { ok: false, code: 'CONFIG_FILE_UNSAFE', status: 409, reason: 'config.json must be a regular file, not a symbolic link or directory.' };
    }
  } catch {
    return { ok: false, code: 'CONFIG_MISSING', status: 409, reason: 'config.json could not be inspected.' };
  }
  return { ok: true };
}

function serializeForPath<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = configWriteChains.get(key) ?? Promise.resolve();
  const next = prev.then(fn);
  const tail = next
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      if (configWriteChains.get(key) === tail) {
        configWriteChains.delete(key);
      }
    });
  configWriteChains.set(key, tail);
  return next;
}

function writeTempUtf8NoBomSync(targetFile: string, content: string): string {
  const target = path.resolve(targetFile);
  const tempPath = `${target}.${process.pid}.${randomUUID().replace(/-/g, '').slice(0, 12)}.next`;
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new Error('Unexpected UTF-8 BOM while saving config.json');
  }
  let ownedTemp = false;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, 'wx');
    ownedTemp = true;
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error('Short write while saving config.json');
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    ownedTemp = false;
    return tempPath;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    if (ownedTemp) {
      try {
        fs.unlinkSync(tempPath);
      } catch {}
    }
  }
}

export function readWorkerPoolSettingsSnapshot(deps: WorkerPoolSettingsDeps): WorkerPoolSettingsSnapshot {
  const effectiveWorkerPool = normalizeEffectiveWorkerPool(deps.cfg.workerPool);
  const effectiveAuditMax =
    deps.sidecarAudit?.getMaxConcurrentGlobal() ??
    deps.cfg.auditMaxConcurrentGlobal ??
    DEFAULT_AUDIT_MAX_CONCURRENT_GLOBAL;

  const configFile = getLoadedConfigFile(deps.cfg);
  let configSha256 = `inmem:${canonicalSettingsDigest(effectiveWorkerPool, effectiveAuditMax)}`;
  let writable = false;
  let writableReason: string | null = null;
  let persistedToFile = false;
  let diskDiffersFromLive = false;
  let diskSettings: WorkerPoolSettingsSnapshot['diskSettings'] = null;

  if (configFile) {
    const check = checkRegularConfigFile(configFile);
    if (!check.ok) {
      writable = false;
      writableReason = check.reason;
    } else {
      try {
        const rawBytes = fs.readFileSync(configFile);
        configSha256 = sha256Hex(rawBytes);
        const parsed = JSON.parse(stripUtf8Bom(rawBytes.toString('utf8')));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          writable = false;
          writableReason = 'config.json root must be a JSON object.';
        } else {
          // R2-05: Validate the complete startup configuration on disk (side-effect-free)
          validateStartupConfigObject(parsed, configFile);
          const diskWp = parsed.workerPool !== undefined
            ? normalizeEffectiveWorkerPool(
                validateWorkerPoolConfig(parsed.workerPool, {
                  strictUnknownKeys: true,
                  rejectOverlap: true,
                }),
              )
            : normalizeEffectiveWorkerPool(undefined);
          const diskAuditMax = parsed.auditMaxConcurrentGlobal !== undefined
            ? validateAuditMaxConcurrentGlobal(parsed.auditMaxConcurrentGlobal)
            : DEFAULT_AUDIT_MAX_CONCURRENT_GLOBAL;
          writable = true;
          persistedToFile = true;
          const liveDigest = canonicalSettingsDigest(effectiveWorkerPool, effectiveAuditMax);
          const diskDigest = canonicalSettingsDigest(diskWp, diskAuditMax);
          if (liveDigest !== diskDigest) {
            diskDiffersFromLive = true;
            diskSettings = {
              workerPool: redactWorkerPoolDefaultsForApi(diskWp),
              auditMaxConcurrentGlobal: diskAuditMax,
            };
          }
        }
      } catch (err: any) {
        writable = false;
        // JSON syntax errors can include a snippet of the file, including environment values.
        writableReason = err instanceof SyntaxError ? 'config.json is not valid JSON.' :
          `Could not read config.json: ${String(err?.message || err)}`;
      }
    }
  } else if (deps.cfg.testMode) {
    writable = true;
    persistedToFile = false;
  } else {
    writable = false;
    writableReason = 'Active config.json path is unavailable; live editing is disabled.';
  }

  let discoveredProfiles: DiscoveredWorkerProfile[] = [];
  try {
    const allProfiles = deps.allProfiles();
    const quotas = deps.capacity
      ? inspectWorkerPoolProfileQuotas({ cfg: deps.cfg, allProfiles, capacity: deps.capacity, store: deps.store })
      : undefined;
    discoveredProfiles = allProfiles
      .map((p) => {
        const authStatus: ProfileAuthStatus =
          p.authStatus === 'unknown'
            ? 'unknown'
            : p.hasLogin
              ? 'authenticated'
              : 'unauthenticated';
        return {
          id: p.id,
          engine: p.engine,
          hasLogin: Boolean(p.hasLogin),
          authStatus,
          canAttempt: profileCanAttempt(p),
          local: Boolean(p.local),
          label: p.label ?? null,
          model: p.model || '',
          effort: p.effort || '',
          ...(quotas ? { quota: quotas[p.id] } : {}),
        };
      })
      .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
  } catch {
    discoveredProfiles = [];
  }

  const wpStats = deps.workerPool?.getRuntimeStats() ?? {
    activeGlobalCount: 0,
    queuedCount: 0,
    pendingFinalizationsCount: 0,
    activeByProfile: {},
    shuttingDown: false,
  };

  return {
    workerPool: redactWorkerPoolDefaultsForApi(effectiveWorkerPool),
    auditMaxConcurrentGlobal: effectiveAuditMax,
    configSha256,
    configFileName: configFile ? path.basename(configFile) : null,
    writable,
    writableReason,
    persistedToFile,
    diskDiffersFromLive,
    diskSettings,
    discoveredProfiles,
    runtime: {
      ...wpStats,
      activeAudits: deps.sidecarAudit?.activeGlobalCount() ?? 0,
      auditMaxConcurrentGlobal: effectiveAuditMax,
    },
  };
}

export async function applyWorkerPoolSettingsUpdate(
  deps: WorkerPoolSettingsDeps,
  payload: unknown,
): Promise<WorkerPoolSettingsUpdateResult> {
  if (deps.shuttingDown?.()) {
    throw makeShutdownError();
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Object.assign(new Error('Request body must be a JSON object.'), {
      status: 400,
      code: 'WORKER_POOL_SETTINGS_INVALID',
      notAccepted: true,
    });
  }
  const req = payload as Record<string, unknown>;
  for (const key of Object.keys(req)) {
    if (!['expectedConfigSha256', 'workerPool', 'auditMaxConcurrentGlobal'].includes(key)) {
      throw Object.assign(new Error(`Unknown field in worker pool settings request: ${key}`), {
        status: 400,
        code: 'WORKER_POOL_SETTINGS_INVALID',
        notAccepted: true,
      });
    }
  }

  const expectedSha = typeof req.expectedConfigSha256 === 'string' ? req.expectedConfigSha256.trim() : '';
  if (!expectedSha) {
    throw Object.assign(new Error('expectedConfigSha256 is required to prevent overwriting concurrent config changes.'), {
      status: 400,
      code: 'CONFIG_CAS_REQUIRED',
      notAccepted: true,
    });
  }

  let validatedWorkerPool: WorkerPoolConfig;
  let validatedAuditMax: number;
  let normalizedWorkerPool: NormalizedWorkerPoolSettings;
  try {
    validatedWorkerPool = validateWorkerPoolConfig(req.workerPool, {
      strictUnknownKeys: true,
      rejectOverlap: true,
    });
    validatedAuditMax = validateAuditMaxConcurrentGlobal(req.auditMaxConcurrentGlobal);
    normalizedWorkerPool = normalizeEffectiveWorkerPool(validatedWorkerPool);
    // Validate the complete materialized configuration (with defaults applied) before persisting or hot-applying.
    validateWorkerPoolConfig(normalizedWorkerPool, {
      strictUnknownKeys: true,
      rejectOverlap: true,
    });
  } catch (err: any) {
    throw Object.assign(new Error(String(err?.message || err)), {
      status: 400,
      code: 'WORKER_POOL_SETTINGS_INVALID',
      notAccepted: true,
    });
  }

  // Tools edits only visible fields. Merge against the CAS-checked source,
  // including an empty allowlist or a removed workerPool section on disk.
  function preserveHostSettings(current: WorkerPoolConfig | undefined) {
    const requested = req.workerPool as WorkerPoolConfig;
    const source = normalizeEffectiveWorkerPool(current);
    // A settings client cannot grant new links to directories on the host.
    normalizedWorkerPool.allowedWorktreeLinkDirs = source.allowedWorktreeLinkDirs;
    if (requested.allowedWslDistros === undefined) normalizedWorkerPool.allowedWslDistros = source.allowedWslDistros;
    if (requested.wslCodexPath === undefined) normalizedWorkerPool.wslCodexPath = source.wslCodexPath;
    if (requested.defaults === undefined && source.defaults !== undefined) normalizedWorkerPool.defaults = source.defaults;
    if (requested.projectDefaults === undefined && source.projectDefaults !== undefined) {
      normalizedWorkerPool.projectDefaults = source.projectDefaults;
    }
  }

  const configFile = getLoadedConfigFile(deps.cfg);
  const lockKey = configFile ? path.resolve(configFile).toLowerCase() : '__inmem__';

  return serializeForPath(lockKey, async () => {
    if (deps.shuttingDown?.()) {
      throw makeShutdownError();
    }

    let persisted = false;

    if (configFile) {
      const renameFn = typeof deps.renameFn === 'function' ? deps.renameFn : fs.renameSync;
      const maxLockAttempts = 6;
      const maxRenameAttempts = 4;
      let lockAttempt = 0;
      let renameAttempt = 0;
      let committed = false;

      while (!committed) {
        if (deps.shuttingDown?.()) {
          throw makeShutdownError();
        }

        const preCheck = checkRegularConfigFile(configFile);
        if (!preCheck.ok) {
          throw Object.assign(new Error(preCheck.reason), {
            status: preCheck.status,
            code: preCheck.code,
            notAccepted: true,
          });
        }

        let retryReason: 'lock_busy' | 'rename_busy' | null = null;
        let retryErr: unknown = null;

        try {
          withConfigLock(configFile, () => {
            if (deps.shuttingDown?.()) {
              throw makeShutdownError();
            }

            const insideCheck = checkRegularConfigFile(configFile);
            if (!insideCheck.ok) {
              throw Object.assign(new Error(insideCheck.reason), {
                status: insideCheck.status,
                code: insideCheck.code,
                notAccepted: true,
              });
            }

            const liveBytes = fs.readFileSync(configFile);
            const liveSha = sha256Hex(liveBytes);
            if (liveSha !== expectedSha.toLowerCase()) {
              const fresh = readWorkerPoolSettingsSnapshot(deps);
              throw Object.assign(
                new Error('config.json changed on disk since this dialog was loaded. Reload the latest settings before saving.'),
                {
                  status: 409,
                  code: 'CONFIG_CAS_CONFLICT',
                  notAccepted: true,
                  settings: fresh,
                },
              );
            }

            let liveObj: any;
            try {
              liveObj = JSON.parse(stripUtf8Bom(liveBytes.toString('utf8')));
            } catch {
              throw Object.assign(
                new Error('config.json on disk is not valid JSON.'),
                {
                  status: 409,
                  code: 'CONFIG_FILE_UNSAFE',
                  notAccepted: true,
                },
              );
            }
            if (!liveObj || typeof liveObj !== 'object' || Array.isArray(liveObj)) {
              throw Object.assign(new Error('config.json root must be a JSON object.'), {
                status: 409,
                code: 'CONFIG_FILE_UNSAFE',
                notAccepted: true,
              });
            }

            // R2-05: Validate the complete existing disk config and proposed merged config
            // against full readConfig startup validation before publishing.
            try {
              validateStartupConfigObject(liveObj, configFile);
            } catch (err: any) {
              throw Object.assign(
                new Error(
                  `Existing config.json failed startup validation and cannot be overwritten automatically: ${String(err?.message || err)}`,
                ),
                {
                  status: 409,
                  code: 'CONFIG_FILE_UNSAFE',
                  notAccepted: true,
                },
              );
            }

            // Use the startup parser's field order and normalized values for the
            // live digest, including defaults edited directly in config.json.
            preserveHostSettings(liveObj.workerPool === undefined ? undefined : validateWorkerPoolConfig(liveObj.workerPool));
            liveObj.auditMaxConcurrentGlobal = validatedAuditMax;
            liveObj.workerPool = normalizedWorkerPool;

            try {
              validateStartupConfigObject(liveObj, configFile);
            } catch (err: any) {
              throw Object.assign(
                new Error(
                  `Proposed config.json failed startup validation: ${String(err?.message || err)}`,
                ),
                {
                  status: 409,
                  code: 'CONFIG_FILE_UNSAFE',
                  notAccepted: true,
                },
              );
            }

            if (deps.shuttingDown?.()) {
              throw makeShutdownError();
            }

            const tempPath = writeTempUtf8NoBomSync(configFile, `${JSON.stringify(liveObj, null, 2)}\n`);
            try {
              renameFn(tempPath, path.resolve(configFile));
            } catch (err: any) {
              try {
                fs.unlinkSync(tempPath);
              } catch {}
              if (err?.code === 'EPERM' || err?.code === 'EBUSY') {
                retryReason = 'rename_busy';
                retryErr = err;
                return;
              }
              throw err;
            }

            // Synchronous in-memory commit in the same uninterrupted section as disk publication.
            deps.cfg.workerPool = structuredClone(normalizedWorkerPool);
            deps.cfg.auditMaxConcurrentGlobal = validatedAuditMax;
            deps.sidecarAudit?.setMaxConcurrentGlobal(validatedAuditMax);
            persisted = true;
            committed = true;
          });
        } catch (err: any) {
          if (err?.code === 'CONFIG_LOCK_BUSY') {
            const isForeign = /foreign/i.test(String(err?.message || ''));
            if (!isForeign && lockAttempt + 1 < maxLockAttempts) {
              retryReason = 'lock_busy';
              retryErr = err;
            } else {
              throw Object.assign(err, {
                status: 409,
                code: 'CONFIG_LOCK_BUSY',
                notAccepted: true,
              });
            }
          } else {
            throw err;
          }
        }

        if (committed) break;

        if (retryReason === 'lock_busy') {
          lockAttempt++;
          const delay = deps.retryDelayMs !== undefined ? deps.retryDelayMs : 50;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        if (retryReason === 'rename_busy') {
          renameAttempt++;
          if (renameAttempt >= maxRenameAttempts) {
            throw retryErr;
          }
          const delay = deps.retryDelayMs !== undefined ? deps.retryDelayMs : 35 * renameAttempt;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
      }
    } else if (deps.cfg.testMode) {
      if (deps.shuttingDown?.()) {
        throw makeShutdownError();
      }
      const curWp = normalizeEffectiveWorkerPool(deps.cfg.workerPool);
      const curAuditMax =
        deps.sidecarAudit?.getMaxConcurrentGlobal() ??
        deps.cfg.auditMaxConcurrentGlobal ??
        DEFAULT_AUDIT_MAX_CONCURRENT_GLOBAL;
      const curSha = `inmem:${canonicalSettingsDigest(curWp, curAuditMax)}`;
      if (expectedSha !== curSha) {
        const fresh = readWorkerPoolSettingsSnapshot(deps);
        throw Object.assign(
          new Error('Worker pool settings changed since this dialog was loaded. Reload the latest settings before saving.'),
          {
            status: 409,
            code: 'CONFIG_CAS_CONFLICT',
            notAccepted: true,
            settings: fresh,
          },
        );
      }
      preserveHostSettings(deps.cfg.workerPool);
      deps.cfg.workerPool = structuredClone(normalizedWorkerPool);
      deps.cfg.auditMaxConcurrentGlobal = validatedAuditMax;
      deps.sidecarAudit?.setMaxConcurrentGlobal(validatedAuditMax);
      persisted = false;
    } else {
      throw Object.assign(new Error('Active config.json path is unavailable; cannot persist settings.'), {
        status: 503,
        code: 'CONFIG_FILE_UNAVAILABLE',
        notAccepted: true,
      });
    }

    const warnings: string[] = [];
    if (!deps.shuttingDown?.()) {
      try {
        const drain = deps.workerPool?.applyConfigChanged();
        if (drain?.warning) {
          warnings.push(drain.warning);
        }
      } catch (err: any) {
        warnings.push(String(err?.message || err));
      }
    }
    try {
      deps.notify?.('', false, true);
    } catch {}

    return {
      ok: true,
      appliedLive: true,
      persisted,
      restartRequired: false,
      ...(warnings.length > 0 ? { warnings } : {}),
      settings: readWorkerPoolSettingsSnapshot(deps),
    };
  });
}
