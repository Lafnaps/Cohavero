/**
 * Live worker pool & sidecar audit concurrency settings service.
 * Persists updates atomically to config.json (UTF-8 without BOM, exclusive config.json.lock,
 * SHA-256 CAS, transition guard) and hot-applies them into the running manager without restart.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  getLoadedConfigFile,
  validateAuditMaxConcurrentGlobal,
  validateWorkerPoolConfig,
  type Config,
  type WorkerPoolConfig,
  type WorkerPoolProfileConfig,
} from './config.ts';
import type { Engine, Profile } from './types.ts';
import type { SidecarAuditService } from './sidecar-audit.ts';
import { assertNoReparseInChain } from './storage-routing.ts';
import type { WorkerPoolService } from './worker-pool.ts';
import {
  DEFAULT_SPAWN_JITTER_MAX_MS,
  DEFAULT_SPAWN_JITTER_MIN_MS,
  DEFAULT_WORKER_POOL_MAX_CONCURRENT_GLOBAL,
  DEFAULT_WORKER_TIMEOUT_SECONDS,
} from './worker-pool-schema.ts';

export interface DiscoveredWorkerProfile {
  id: string;
  engine: Engine;
  hasLogin: boolean;
  local: boolean;
  label: string | null;
  model: string;
  effort: string;
}

export interface NormalizedWorkerPoolSettings {
  enabled: boolean;
  maxConcurrentGlobal: number;
  defaultTimeoutSeconds: number;
  spawnJitterMinMs: number;
  spawnJitterMaxMs: number;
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

export interface WorkerPoolSettingsSnapshot {
  workerPool: NormalizedWorkerPoolSettings;
  auditMaxConcurrentGlobal: number;
  configSha256: string;
  configFileName: string | null;
  writable: boolean;
  writableReason: string | null;
  persistedToFile: boolean;
  diskDiffersFromLive: boolean;
  diskSettings: {
    workerPool: NormalizedWorkerPoolSettings;
    auditMaxConcurrentGlobal: number;
  } | null;
  discoveredProfiles: DiscoveredWorkerProfile[];
  runtime: WorkerPoolRuntimeStats;
}

export interface WorkerPoolSettingsDeps {
  cfg: Config;
  allProfiles: () => Profile[];
  workerPool?: WorkerPoolService;
  sidecarAudit?: SidecarAuditService;
  notify?: (id: string, list?: boolean, catalog?: boolean) => void;
  shuttingDown?: () => boolean;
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

function normalizeEffectiveWorkerPool(raw: WorkerPoolConfig | undefined): NormalizedWorkerPoolSettings {
  const profiles: Record<string, WorkerPoolProfileConfig> = {};
  if (raw?.profiles) {
    for (const key of Object.keys(raw.profiles).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
      const p = raw.profiles[key];
      profiles[key] = {
        enabled: Boolean(p.enabled),
        engine: p.engine,
        maxConcurrent: p.maxConcurrent,
        weight: p.weight,
        ...(p.model ? { model: p.model } : {}),
        ...(p.effort ? { effort: p.effort } : {}),
      };
    }
  }
  const disallowedProfiles = Array.from(
    new Set((raw?.disallowedProfiles || []).map((x) => x.trim()).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

  return {
    enabled: Boolean(raw?.enabled),
    maxConcurrentGlobal: raw?.maxConcurrentGlobal ?? DEFAULT_WORKER_POOL_MAX_CONCURRENT_GLOBAL,
    defaultTimeoutSeconds: raw?.defaultTimeoutSeconds ?? DEFAULT_WORKER_TIMEOUT_SECONDS,
    spawnJitterMinMs: raw?.spawnJitterMinMs ?? DEFAULT_SPAWN_JITTER_MIN_MS,
    spawnJitterMaxMs: raw?.spawnJitterMaxMs ?? DEFAULT_SPAWN_JITTER_MAX_MS,
    profiles,
    disallowedProfiles,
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

async function acquireExclusiveConfigLock(configFile: string): Promise<{ release: () => void }> {
  const target = path.resolve(configFile);
  const lockPath = `${target}.lock`;
  let fd: number | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      break;
    } catch (err: any) {
      if (err?.code === 'EEXIST' || err?.code === 'EPERM' || err?.code === 'EBUSY') {
        if (attempt < 5) {
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        throw Object.assign(
          new Error('config.json is currently locked by another update. Retry in a moment.'),
          { status: 409, code: 'CONFIG_LOCK_BUSY', notAccepted: true },
        );
      }
      throw err;
    }
  }
  if (fd === null) {
    throw Object.assign(
      new Error('Could not acquire config.json lock.'),
      { status: 409, code: 'CONFIG_LOCK_BUSY', notAccepted: true },
    );
  }
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        fs.closeSync(fd!);
      } catch {}
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    },
  };
}

async function writeAtomicUtf8NoBom(targetFile: string, content: string): Promise<void> {
  const target = path.resolve(targetFile);
  const tempPath = `${target}.${randomUUID().replace(/-/g, '')}.next`;
  const bytes = Buffer.from(content, 'utf8');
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

    let lastRenameErr: unknown = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tempPath, target);
        ownedTemp = false;
        lastRenameErr = null;
        break;
      } catch (err: any) {
        lastRenameErr = err;
        if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 3) {
          await new Promise((r) => setTimeout(r, 35 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    if (lastRenameErr) throw lastRenameErr;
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
          writable = true;
          persistedToFile = true;
          const diskWp = parsed.workerPool !== undefined
            ? normalizeEffectiveWorkerPool(validateWorkerPoolConfig(parsed.workerPool))
            : normalizeEffectiveWorkerPool(undefined);
          const diskAuditMax = parsed.auditMaxConcurrentGlobal !== undefined
            ? validateAuditMaxConcurrentGlobal(parsed.auditMaxConcurrentGlobal)
            : DEFAULT_AUDIT_MAX_CONCURRENT_GLOBAL;
          const liveDigest = canonicalSettingsDigest(effectiveWorkerPool, effectiveAuditMax);
          const diskDigest = canonicalSettingsDigest(diskWp, diskAuditMax);
          if (liveDigest !== diskDigest) {
            diskDiffersFromLive = true;
            diskSettings = {
              workerPool: diskWp,
              auditMaxConcurrentGlobal: diskAuditMax,
            };
          }
        }
      } catch (err: any) {
        writable = false;
        writableReason = `Could not read config.json: ${String(err?.message || err)}`;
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
    discoveredProfiles = deps
      .allProfiles()
      .map((p) => ({
        id: p.id,
        engine: p.engine,
        hasLogin: Boolean(p.hasLogin),
        local: Boolean(p.local),
        label: p.label ?? null,
        model: p.model || '',
        effort: p.effort || '',
      }))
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
    workerPool: effectiveWorkerPool,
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
    throw Object.assign(new Error('Manager is shutting down; settings cannot be modified.'), {
      status: 503,
      code: 'MANAGER_SHUTTING_DOWN',
      notAccepted: true,
    });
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
  try {
    validatedWorkerPool = validateWorkerPoolConfig(req.workerPool, {
      strictUnknownKeys: true,
      rejectOverlap: true,
    });
    validatedAuditMax = validateAuditMaxConcurrentGlobal(req.auditMaxConcurrentGlobal);
  } catch (err: any) {
    throw Object.assign(new Error(String(err?.message || err)), {
      status: 400,
      code: 'WORKER_POOL_SETTINGS_INVALID',
      notAccepted: true,
    });
  }

  const normalizedWorkerPool = normalizeEffectiveWorkerPool(validatedWorkerPool);
  const configFile = getLoadedConfigFile(deps.cfg);
  const lockKey = configFile ? path.resolve(configFile).toLowerCase() : '__inmem__';

  return serializeForPath(lockKey, async () => {
    if (deps.shuttingDown?.()) {
      throw Object.assign(new Error('Manager is shutting down; settings cannot be modified.'), {
        status: 503,
        code: 'MANAGER_SHUTTING_DOWN',
        notAccepted: true,
      });
    }

    let persisted = false;

    if (configFile) {
      const preCheck = checkRegularConfigFile(configFile);
      if (!preCheck.ok) {
        throw Object.assign(new Error(preCheck.reason), {
          status: preCheck.status,
          code: preCheck.code,
          notAccepted: true,
        });
      }

      const lock = await acquireExclusiveConfigLock(configFile);
      try {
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
        } catch (err: any) {
          throw Object.assign(
            new Error(`config.json on disk is not valid JSON: ${String(err?.message || err)}`),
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

        liveObj.auditMaxConcurrentGlobal = validatedAuditMax;
        liveObj.workerPool = normalizedWorkerPool;

        await writeAtomicUtf8NoBom(configFile, `${JSON.stringify(liveObj, null, 2)}\n`);
        persisted = true;
      } finally {
        lock.release();
      }
    } else if (deps.cfg.testMode) {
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
      persisted = false;
    } else {
      throw Object.assign(new Error('Active config.json path is unavailable; cannot persist settings.'), {
        status: 503,
        code: 'CONFIG_FILE_UNAVAILABLE',
        notAccepted: true,
      });
    }

    // Hot-apply into the running manager ONLY AFTER atomic persistence succeeds!
    deps.cfg.workerPool = structuredClone(normalizedWorkerPool);
    deps.cfg.auditMaxConcurrentGlobal = validatedAuditMax;
    deps.sidecarAudit?.setMaxConcurrentGlobal(validatedAuditMax);
    deps.workerPool?.applyConfigChanged();
    try {
      deps.notify?.('', false, true);
    } catch {}

    return {
      ok: true,
      appliedLive: true,
      persisted,
      restartRequired: false,
      settings: readWorkerPoolSettingsSnapshot(deps),
    };
  });
}
