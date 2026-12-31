import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {createHash, randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from 'node:url';
import {
  DEFAULT_WSL_CODEX_PATH,
  parseWorktreeLinkDirs,
  isWslDistro,
  DEFAULT_SPAWN_JITTER_MAX_MS,
  DEFAULT_SPAWN_JITTER_MIN_MS,
  MIN_WORKER_IDLE_TIMEOUT_SECONDS,
  MAX_WORKER_IDLE_TIMEOUT_SECONDS,
  MIN_WORKER_TOOL_IDLE_TIMEOUT_SECONDS,
  MAX_WORKER_TOOL_IDLE_TIMEOUT_SECONDS,
  DEFAULT_WORKER_IDLE_TIMEOUT_SECONDS,
  DEFAULT_WORKER_TOOL_IDLE_TIMEOUT_SECONDS,
  normalizeWorkerServiceTier,
  type WorkerServiceTier,
} from './worker-pool-constants.ts';
import {
  validateProjectDefaultsMap,
  validateWorkerScopedDefaults,
  type WorkerScopedDefaultsConfig,
} from './worker-pool-defaults.ts';
export interface BackupNativeSource {
  hostId: string;
  installationId: string;
  engine: "codex" | "claude";
  profile: string;
  root: string; // Explicit trusted UNC profile root, never taken from conversation.nativePath.
}
export type HistoryCatalogRetirement = {
  mode: 'retired';
  receiptId: string;
  verifiedSha256: string;
};
export type HistoryCatalogSetting = string | HistoryCatalogRetirement;
export interface WorkerPoolProfileConfig {
  enabled: boolean;
  engine: "codex" | "gemini" | "claude";
  maxConcurrent: number;
  weight: number;
  model?: string;
  effort?: string;
  serviceTier?: WorkerServiceTier;
}
export interface WorkerPoolConfig {
  useEphemeralScratch?: boolean;
  allowedWorktreeLinkDirs?: string[];
  allowedWslDistros?: string[];
  wslCodexPath?: string;
  enabled: boolean;
  maxConcurrentGlobal?: number;
  defaultTimeoutSeconds?: number;
  idleTimeoutSeconds?: number;
  toolIdleTimeoutSeconds?: number;
  spawnJitterMinMs?: number;
  spawnJitterMaxMs?: number;
  defaults?: WorkerScopedDefaultsConfig;
  projectDefaults?: Record<string, WorkerScopedDefaultsConfig>;
  profiles?: Record<string, WorkerPoolProfileConfig>;
  disallowedProfiles?: string[];
}
export interface Config {
  localHostId?: string; // Stable executor identity; pin explicitly before moving an existing installation.
  localHostLabel?: string;
  // Private allowlist for reading a previous installation's sealed negative receipts.
  // Omit on a new instance; no receipt may infer this authority from its own payload.
  legacyApplicationReceipts?: {ownerAccount:string;remoteProofFile:string};
  backupNativeSources?: BackupNativeSource[];
  taskProxyToken?: string;
  runtime: string;
  databasePath?: string; // Canonical SQLite; event-bodies remain beside this file.
  searchDatabasePath?: string; // Dedicated derived FTS5/ux_documents SQLite outside hot workspace.sqlite.
  historyCatalog?: HistoryCatalogSetting; // undefined = legacy default path; string = explicit path; {mode:'retired',...} = verified retirement.
  attachmentsPath?: string;
  logsPath?: string;
  work: string;
  cache: string;
  projects: string;
  kit: string;
  userRoot: string;
  node: string;
  codex: string;
  claude: string;
  gemini?: string; // Explicit existing agy executable; no download or fallback.
  geminiProfiles?: Array<{id: string; path: string; appDataDir: string; model: string; effort: string; addDirs?: string[]; sandbox?: boolean; mode?: 'manual'|'auto'}>;
  auditAllowedWorkdirs?: Record<string, string[]>;
  documentAllowedRoots?: string[];
  auditMaxConcurrentGlobal?: number;
  workerPool?: WorkerPoolConfig;
  powershell: string;
  python: string;
  managerPort: number;
  port: number;
  host: string;
  assets: string;
  testMode: boolean;
  tlsCert?: string;
  tlsKey?: string;
  trustProxy?: boolean;
  allowedHosts?: string[];
  engineInstallAllowedRoots?: string[];
  backupRoot?: string;
  archivesPath?: string;
  storagePathsFile?: string;
  storagePolicyFile?: string;
  storagePolicyMode?: 'strict' | 'portable';
  storagePolicySha256?: string;
  restorePendingEnvironmentConfirm?: boolean;
  ownerLanguage?: string;
  quotaStateFile?: string;
  dispatcherEnabled?: boolean;
  autoDispatchEnabled?: boolean; // Optional default enabling auto-dispatch for auto-mode lanes.
  eventBodyCompression?: boolean; // Explicit post-acceptance opt-in; dual readers are always available.
  sharedStorageWrites?: boolean; // Retired legacy key tolerated for existing config.json files.
  sqliteStorageWrites?: boolean; // Explicit activation; omitted keeps the reader-only installation policy.
  backupScheduleEnabled?: boolean;
  engineUpdatesEnabled?: boolean;
  engineUpdatesManaged?: boolean;
  engineAutoUpdate?: boolean;
  engineAutoUpdateIntervalMs?: number;
  modelCatalogPollIntervalMs?: number;
  engineRoot?: string;
  attachmentMaxMiB?: number;
  historyReadConcurrency?: number;
  codexRpcTimeoutMs?: number;
  geminiPromptAckTimeoutMs?: number;
  geminiPromptSilenceTimeoutMs?: number;
  geminiToolSilenceTimeoutMs?: number;
  geminiToolMaxDurationMs?: number;
  accountRpcTimeoutMs?: number;
  terminalRpcTimeoutMs?: number;
  webProxyHeaderTimeoutMs?: number;
  webProxyIdleTimeoutMs?: number;
  retiredTaskProxyMode?: string;
}
export function rpcTimeout(value:number|undefined,fallback:number) {
  if(value===undefined)return fallback;
  if(!Number.isSafeInteger(value)||value<1||value>2147483647)throw Error('RPC timeout must be an integer in milliseconds from 1 to 2147483647');
  return value;
}
export function workspaceDatabase(cfg: Pick<Config, "runtime" | "databasePath">) {
  return cfg.databasePath || path.join(cfg.runtime, "workspace.sqlite");
}
export function localHostIdentity(cfg: Pick<Config, 'localHostId' | 'localHostLabel'>) {
  const id = cfg.localHostId ?? os.hostname(), label = cfg.localHostLabel ?? os.hostname();
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id))
    throw Error('localHostId must be a stable host identifier');
  if (typeof label !== 'string' || !label.trim() || label.length > 240 || /[\x00-\x1f\x7f]/.test(label))
    throw Error('localHostLabel must be a non-empty display name');
  return {localHostId:id,localHostLabel:label};
}
export function ensureConfigDirs(cfg: Pick<Config, "runtime" | "work" | "cache" | "databasePath" | "attachmentsPath" | "logsPath">): void {
  for (const key of ["runtime", "work", "cache"] as const)
    fs.mkdirSync(cfg[key], { recursive: true });
  fs.mkdirSync(path.dirname(workspaceDatabase(cfg)), { recursive: true });
  for (const key of ["attachmentsPath", "logsPath"] as const)
    if (cfg[key]) fs.mkdirSync(cfg[key], { recursive: true });
}
const LOADED_CONFIG_FILE = Symbol('cohavero.loadedConfigFile');

export function resolveConfigFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.AW_CONFIG?.trim();
  if (explicit) return path.resolve(explicit);
  const root = env.AW_ROOT?.trim() ? path.resolve(env.AW_ROOT.trim()) : path.join(os.homedir(), '.cohavero');
  return path.join(root, 'config.json');
}

export function getLoadedConfigFile(cfg: Config | null | undefined): string | null {
  const val = cfg ? (cfg as any)[LOADED_CONFIG_FILE] : undefined;
  return typeof val === 'string' && val.trim() ? val : null;
}

export function normalizeValidatedLocalRoot(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || /^(?:\\\\|\/\/)/.test(trimmed) || !path.isAbsolute(trimmed)) return null;
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(trimmed)) return null;
  const resolved = path.resolve(trimmed);
  if (resolved.toLowerCase() === path.parse(resolved).root.toLowerCase()) return null;
  return resolved;
}

export function validateAuditMaxConcurrentGlobal(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 16) {
    throw Error('auditMaxConcurrentGlobal must be an integer between 1 and 16');
  }
  return value as number;
}

const WORKER_POOL_ALLOWED_KEYS = new Set([
  'enabled',
  'useEphemeralScratch',
  'allowedWorktreeLinkDirs',
  'allowedWslDistros',
  'wslCodexPath',
  'maxConcurrentGlobal',
  'defaultTimeoutSeconds',
  'idleTimeoutSeconds',
  'toolIdleTimeoutSeconds',
  'spawnJitterMinMs',
  'spawnJitterMaxMs',
  'defaults',
  'projectDefaults',
  'profiles',
  'disallowedProfiles',
]);

const WORKER_POOL_PROFILE_ALLOWED_KEYS = new Set([
  'enabled',
  'engine',
  'maxConcurrent',
  'weight',
  'model',
  'effort',
  'serviceTier',
]);

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function validateWorkerPoolConfig(
  raw: unknown,
  options: { strictUnknownKeys?: boolean; rejectOverlap?: boolean } = {},
): WorkerPoolConfig {
  const strictUnknownKeys = options.strictUnknownKeys ?? true;
  const rejectOverlap = options.rejectOverlap ?? true;
  const wp = raw as any;
  if (!wp || typeof wp !== 'object' || Array.isArray(wp)) {
    throw Error('workerPool must be an object');
  }
  if (strictUnknownKeys) {
    for (const key of Object.keys(wp)) {
      if (!WORKER_POOL_ALLOWED_KEYS.has(key)) {
        throw Error(`Unknown workerPool setting: ${key}`);
      }
    }
  }
  const distros = wp.allowedWslDistros === undefined ? [] : wp.allowedWslDistros;
  if (!Array.isArray(distros) || distros.length > 16 || ![...distros].every(isWslDistro) ||
      new Set(distros.map(name => name.toLowerCase())).size !== distros.length) {
    throw Error('workerPool.allowedWslDistros must list at most 16 distinct distribution names');
  }
  const binary = wp.wslCodexPath === undefined ? DEFAULT_WSL_CODEX_PATH : wp.wslCodexPath;
  if (typeof binary !== 'string' || !/^\/[A-Za-z0-9._/@+-]{1,256}$/.test(binary) ||
      binary.slice(1).split('/').some(part => !part || part === '..' || part === '.')) {
    throw Error('workerPool.wslCodexPath must be an absolute POSIX executable path');
  }
  if (wp.useEphemeralScratch !== undefined && typeof wp.useEphemeralScratch !== 'boolean') {
    throw Error('workerPool.useEphemeralScratch must be boolean');
  }
  if (typeof wp.enabled !== 'boolean') {
    throw Error('workerPool.enabled must be boolean');
  }
  if (
    wp.maxConcurrentGlobal !== undefined &&
    (!Number.isSafeInteger(wp.maxConcurrentGlobal) || wp.maxConcurrentGlobal < 1 || wp.maxConcurrentGlobal > 64)
  ) {
    throw Error('workerPool.maxConcurrentGlobal must be an integer between 1 and 64');
  }
  if (
    wp.defaultTimeoutSeconds !== undefined &&
    (!Number.isSafeInteger(wp.defaultTimeoutSeconds) || wp.defaultTimeoutSeconds < 60 || wp.defaultTimeoutSeconds > 3600)
  ) {
    throw Error('workerPool.defaultTimeoutSeconds must be an integer between 60 and 3600');
  }
  for (const [key, min, max] of [
    ['idleTimeoutSeconds', MIN_WORKER_IDLE_TIMEOUT_SECONDS, MAX_WORKER_IDLE_TIMEOUT_SECONDS],
    ['toolIdleTimeoutSeconds', MIN_WORKER_TOOL_IDLE_TIMEOUT_SECONDS, MAX_WORKER_TOOL_IDLE_TIMEOUT_SECONDS],
  ] as const) {
    const seconds = wp[key];
    if (seconds !== undefined && (!Number.isSafeInteger(seconds) || seconds < min || seconds > max)) {
      throw Error(`workerPool.${key} must be an integer between ${min} and ${max}`);
    }
  }
  const effectiveIdleTimeout = wp.idleTimeoutSeconds ?? DEFAULT_WORKER_IDLE_TIMEOUT_SECONDS;
  const effectiveToolIdleTimeout = wp.toolIdleTimeoutSeconds ?? Math.max(effectiveIdleTimeout, DEFAULT_WORKER_TOOL_IDLE_TIMEOUT_SECONDS);
  if (effectiveToolIdleTimeout < effectiveIdleTimeout) {
    throw Error('workerPool.toolIdleTimeoutSeconds cannot be less than workerPool.idleTimeoutSeconds');
  }
  if (
    wp.spawnJitterMinMs !== undefined &&
    (!Number.isSafeInteger(wp.spawnJitterMinMs) || wp.spawnJitterMinMs < 0 || wp.spawnJitterMinMs > 60_000)
  ) {
    throw Error('workerPool.spawnJitterMinMs must be an integer between 0 and 60000');
  }
  if (
    wp.spawnJitterMaxMs !== undefined &&
    (!Number.isSafeInteger(wp.spawnJitterMaxMs) || wp.spawnJitterMaxMs < 0 || wp.spawnJitterMaxMs > 60_000)
  ) {
    throw Error('workerPool.spawnJitterMaxMs must be an integer between 0 and 60000');
  }
  const effectiveJitterMin = wp.spawnJitterMinMs ?? DEFAULT_SPAWN_JITTER_MIN_MS;
  const effectiveJitterMax = wp.spawnJitterMaxMs ?? DEFAULT_SPAWN_JITTER_MAX_MS;
  if (effectiveJitterMin > effectiveJitterMax) {
    throw Error('workerPool.spawnJitterMinMs cannot exceed workerPool.spawnJitterMaxMs');
  }

  let normalizedDisallowed: string[] | undefined;
  if (wp.disallowedProfiles !== undefined) {
    if (!Array.isArray(wp.disallowedProfiles)) {
      throw Error('workerPool.disallowedProfiles must be an array of non-empty profile IDs');
    }
    const seenDisallowed = new Set<string>();
    normalizedDisallowed = [];
    for (const item of wp.disallowedProfiles) {
      if (typeof item !== 'string') {
        throw Error('workerPool.disallowedProfiles must be an array of non-empty profile IDs');
      }
      const trimmed = item.trim();
      if (!trimmed || trimmed.length > 128 || /[\x00-\x1f\x7f]/.test(trimmed) || FORBIDDEN_OBJECT_KEYS.has(trimmed)) {
        throw Error('workerPool.disallowedProfiles must contain valid non-empty profile IDs');
      }
      if (seenDisallowed.has(trimmed)) {
        throw Error(`Duplicate profile ID in workerPool.disallowedProfiles: ${trimmed}`);
      }
      seenDisallowed.add(trimmed);
      normalizedDisallowed.push(trimmed);
    }
  }

  let normalizedProfiles: Record<string, WorkerPoolProfileConfig> | undefined;
  if (wp.profiles !== undefined) {
    if (!wp.profiles || typeof wp.profiles !== 'object' || Array.isArray(wp.profiles)) {
      throw Error('workerPool.profiles must be an object keyed by profile ID');
    }
    normalizedProfiles = {};
    for (const [rawId, rawEntry] of Object.entries(wp.profiles)) {
      const profileId = rawId.trim();
      if (!profileId || profileId.length > 128 || /[\x00-\x1f\x7f]/.test(profileId) || FORBIDDEN_OBJECT_KEYS.has(profileId)) {
        throw Error('workerPool.profiles keys must be valid non-empty profile IDs');
      }
      if (Object.prototype.hasOwnProperty.call(normalizedProfiles, profileId)) {
        throw Error(`Duplicate workerPool profile ID: ${profileId}`);
      }
      const entry = rawEntry as any;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw Error(`workerPool.profiles[${profileId}] must be an object`);
      }
      if (strictUnknownKeys) {
        for (const k of Object.keys(entry)) {
          if (!WORKER_POOL_PROFILE_ALLOWED_KEYS.has(k)) {
            throw Error(`Unknown field in workerPool.profiles[${profileId}]: ${k}`);
          }
        }
      }
      if (typeof entry.enabled !== 'boolean') {
        throw Error(`workerPool.profiles[${profileId}].enabled must be boolean`);
      }
      if (!['codex', 'gemini', 'claude'].includes(entry.engine)) {
        throw Error(`workerPool.profiles[${profileId}].engine must be codex, gemini, or claude`);
      }
      if (!Number.isSafeInteger(entry.maxConcurrent) || entry.maxConcurrent < 1 || entry.maxConcurrent > 32) {
        throw Error(`workerPool.profiles[${profileId}].maxConcurrent must be an integer between 1 and 32`);
      }
      if (!Number.isSafeInteger(entry.weight) || entry.weight < 1 || entry.weight > 1000) {
        throw Error(`workerPool.profiles[${profileId}].weight must be an integer between 1 and 1000`);
      }
      let model: string | undefined;
      if (entry.model !== undefined) {
        if (typeof entry.model !== 'string' || !entry.model.trim() || entry.model.trim().length > 240 || /[\x00-\x1f\x7f]/.test(entry.model)) {
          throw Error(`workerPool.profiles[${profileId}].model must be a non-empty string`);
        }
        model = entry.model.trim();
      }
      let effort: string | undefined;
      if (entry.effort !== undefined) {
        if (typeof entry.effort !== 'string' || !entry.effort.trim() || entry.effort.trim().length > 64 || /[\x00-\x1f\x7f]/.test(entry.effort)) {
          throw Error(`workerPool.profiles[${profileId}].effort must be a non-empty string`);
        }
        effort = entry.effort.trim();
      }
      const serviceTier = normalizeWorkerServiceTier(entry.serviceTier, `workerPool.profiles[${profileId}].serviceTier`);
      if (serviceTier !== undefined && entry.engine !== 'codex') {
        throw Error(`workerPool.profiles[${profileId}].serviceTier is only supported for codex profiles`);
      }
      normalizedProfiles[profileId] = {
        enabled: entry.enabled,
        engine: entry.engine,
        maxConcurrent: entry.maxConcurrent,
        weight: entry.weight,
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(serviceTier !== undefined ? { serviceTier } : {}),
      };
    }
  }

  if (rejectOverlap && normalizedProfiles && normalizedDisallowed) {
    const disallowedSet = new Set(normalizedDisallowed);
    for (const [pid, entry] of Object.entries(normalizedProfiles)) {
      if (entry.enabled && disallowedSet.has(pid)) {
        throw Error(`Profile "${pid}" cannot be both enabled in workerPool.profiles and listed in disallowedProfiles`);
      }
    }
  }

  return {
    enabled: wp.enabled,
    useEphemeralScratch: wp.useEphemeralScratch ?? true,
    allowedWorktreeLinkDirs: parseWorktreeLinkDirs(wp.allowedWorktreeLinkDirs),
    allowedWslDistros: [...distros],
    wslCodexPath: binary,
    ...(wp.maxConcurrentGlobal !== undefined ? { maxConcurrentGlobal: wp.maxConcurrentGlobal } : {}),
    ...(wp.defaultTimeoutSeconds !== undefined ? { defaultTimeoutSeconds: wp.defaultTimeoutSeconds } : {}),
    ...(wp.idleTimeoutSeconds !== undefined && { idleTimeoutSeconds: wp.idleTimeoutSeconds }),
    ...(wp.toolIdleTimeoutSeconds !== undefined && { toolIdleTimeoutSeconds: wp.toolIdleTimeoutSeconds }),
    ...(wp.spawnJitterMinMs !== undefined ? { spawnJitterMinMs: wp.spawnJitterMinMs } : {}),
    ...(wp.spawnJitterMaxMs !== undefined ? { spawnJitterMaxMs: wp.spawnJitterMaxMs } : {}),
    ...(wp.defaults !== undefined && {
      defaults: validateWorkerScopedDefaults(wp.defaults, 'workerPool.defaults', { strictUnknownKeys }),
    }),
    ...(wp.projectDefaults !== undefined && {
      projectDefaults: validateProjectDefaultsMap(wp.projectDefaults, { strictUnknownKeys }),
    }),
    ...(normalizedProfiles !== undefined ? { profiles: normalizedProfiles } : {}),
    ...(normalizedDisallowed !== undefined ? { disallowedProfiles: normalizedDisallowed } : {}),
  };
}

function buildAndValidateConfig(
  saved: Record<string, unknown>,
  configFile: string,
  options: { createDirs?: boolean } = {},
): Config {
  const root = process.env.AW_ROOT?.trim()
    ? path.resolve(process.env.AW_ROOT.trim())
    : path.dirname(configFile);
  const cfg: Config = {
    runtime: path.join(root, 'state'),
    databasePath: path.join(root, 'data', 'workspace.sqlite'),
    logsPath: path.join(root, 'logs'),
    work: path.join(root, 'work'),
    cache: path.join(root, 'cache'),
    projects: path.join(root, 'vault'),
    kit: fileURLToPath(new URL('../scripts', import.meta.url)),
    userRoot: os.homedir(),
    node: process.execPath,
    codex:
      process.platform === "win32"
        ? path.join(os.homedir(), "AppData/Local/Programs/OpenAI/Codex/bin/codex.exe")
        : "codex",
    claude:
      process.platform === "win32"
        ? path.join(os.homedir(), ".local/bin/claude.exe")
        : "claude",
    powershell: 'pwsh',
    python: process.platform === "win32" ? 'python' : 'python3',
    managerPort: 47831,
    port: 47830,
    host: "127.0.0.1",
    assets: path.resolve("dist"),
    testMode: false,
    dispatcherEnabled: false,
    ...(saved as any),
  };
  const rawSavedTaskProxyMode =
    Object.prototype.hasOwnProperty.call(saved, 'taskProxyMode') &&
    saved.taskProxyMode !== undefined &&
    saved.taskProxyMode !== null &&
    saved.taskProxyMode !== ''
      ? saved.taskProxyMode
      : Object.prototype.hasOwnProperty.call(saved, 'retiredTaskProxyMode') &&
          saved.retiredTaskProxyMode !== undefined &&
          saved.retiredTaskProxyMode !== null &&
          saved.retiredTaskProxyMode !== ''
        ? saved.retiredTaskProxyMode
        : undefined;
  const savedTaskProxyMode =
    rawSavedTaskProxyMode !== undefined ? String(rawSavedTaskProxyMode) : undefined;
  delete (cfg as any).manualMode;
  delete (cfg as any).automaticIntervention;
  delete (cfg as any).workspaceIdleMinutes;
  delete (cfg as any).externalDelivery;
  delete (cfg as any).externalDeliveryArchive;
  delete (cfg as any).taskProxyMode;
  if (savedTaskProxyMode !== undefined) cfg.retiredTaskProxyMode = savedTaskProxyMode;
  else delete cfg.retiredTaskProxyMode;
  // A saved installation without databasePath already owns runtime/workspace.sqlite.
  // New portable defaults must not silently relocate its canonical database.
  if (saved.runtime && !Object.hasOwn(saved, 'databasePath')) delete cfg.databasePath;
  if (saved.runtime && !Object.hasOwn(saved, 'logsPath')) delete cfg.logsPath;
  Object.assign(cfg, localHostIdentity(cfg));
  if (cfg.testMode) { cfg.engineUpdatesEnabled = false; cfg.engineAutoUpdate = false; }
  if(cfg.engineAutoUpdate!==undefined&&typeof cfg.engineAutoUpdate!=='boolean')throw Error('engineAutoUpdate must be boolean');
  if(cfg.engineAutoUpdateIntervalMs!==undefined&&(!Number.isSafeInteger(cfg.engineAutoUpdateIntervalMs)||cfg.engineAutoUpdateIntervalMs<60_000||cfg.engineAutoUpdateIntervalMs>86_400_000))throw Error('engineAutoUpdateIntervalMs must be between 60000 and 86400000');
  if(cfg.modelCatalogPollIntervalMs!==undefined&&(!Number.isSafeInteger(cfg.modelCatalogPollIntervalMs)||cfg.modelCatalogPollIntervalMs<30_000||cfg.modelCatalogPollIntervalMs>86_400_000))throw Error('modelCatalogPollIntervalMs must be between 30000 and 86400000');
  if(cfg.sqliteStorageWrites!==undefined&&typeof cfg.sqliteStorageWrites!=='boolean')throw Error('sqliteStorageWrites must be boolean');
  if(cfg.trustProxy!==undefined&&typeof cfg.trustProxy!=='boolean')throw Error('trustProxy must be boolean');
  if(cfg.allowedHosts!==undefined&&(!Array.isArray(cfg.allowedHosts)||cfg.allowedHosts.some(h=>typeof h!=='string'||!h.trim())))throw Error('allowedHosts must be an array of non-empty host strings');
  if(cfg.engineInstallAllowedRoots!==undefined&&(!Array.isArray(cfg.engineInstallAllowedRoots)||cfg.engineInstallAllowedRoots.some(r=>typeof r!=='string'||!r.trim())))throw Error('engineInstallAllowedRoots must be an array of non-empty path strings');
  if (cfg.documentAllowedRoots !== undefined) {
    if (!Array.isArray(cfg.documentAllowedRoots)) {
      throw Error('documentAllowedRoots must be an array of non-empty absolute non-root local directory paths');
    }
    const normalizedRoots: string[] = [];
    for (const r of cfg.documentAllowedRoots) {
      const normalized = normalizeValidatedLocalRoot(r);
      if (!normalized) {
        throw Error('documentAllowedRoots must be an array of non-empty absolute non-root local directory paths');
      }
      normalizedRoots.push(normalized);
    }
    cfg.documentAllowedRoots = normalizedRoots;
  }
  if(cfg.historyCatalog!==undefined) {
    if(typeof cfg.historyCatalog==='string') {
      if(!cfg.historyCatalog.trim())throw Error('historyCatalog path must be non-empty');
    } else if(cfg.historyCatalog && typeof cfg.historyCatalog==='object' && (cfg.historyCatalog as any).mode==='retired') {
      const r = cfg.historyCatalog as HistoryCatalogRetirement;
      if(typeof r.receiptId!=='string' || !/^[\w.:-]{8,128}$/.test(r.receiptId) || typeof r.verifiedSha256!=='string' || !/^[a-f0-9]{64}$/.test(r.verifiedSha256)) {
        throw Error('historyCatalog retirement requires valid receiptId and verifiedSha256');
      }
    } else {
      throw Error('historyCatalog must be omitted, a non-empty path string, or {mode:"retired",receiptId,verifiedSha256}');
    }
  }
  if (cfg.storagePolicyMode !== undefined && cfg.storagePolicyMode !== 'strict' && cfg.storagePolicyMode !== 'portable') {
    throw Error('storagePolicyMode must be "strict" or "portable"');
  }
  if (cfg.storagePolicyFile !== undefined && (typeof cfg.storagePolicyFile !== 'string' || !cfg.storagePolicyFile.trim())) {
    throw Error('storagePolicyFile must be a non-empty path string');
  }
  if (cfg.storagePathsFile !== undefined && (typeof cfg.storagePathsFile !== 'string' || !cfg.storagePathsFile.trim())) {
    throw Error('storagePathsFile must be a non-empty path string');
  }
  if (cfg.storagePolicySha256 !== undefined && (typeof cfg.storagePolicySha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(cfg.storagePolicySha256))) {
    throw Error('storagePolicySha256 must be a 64-character hex digest');
  }
  if (cfg.storagePolicyMode === 'portable' && (cfg.storagePolicyFile || cfg.storagePathsFile)) {
    throw Error('Conflicting storage configuration: portable mode cannot be combined with storagePolicyFile or storagePathsFile');
  }
  if (cfg.restorePendingEnvironmentConfirm !== undefined && typeof cfg.restorePendingEnvironmentConfirm !== 'boolean') {
    throw Error('restorePendingEnvironmentConfirm must be boolean');
  }
  if (cfg.archivesPath !== undefined && (typeof cfg.archivesPath !== 'string' || !cfg.archivesPath.trim())) {
    throw Error('archivesPath must be a non-empty path string');
  }
  if (cfg.ownerLanguage !== undefined) {
    if (typeof cfg.ownerLanguage !== 'string' || !/^[A-Za-z0-9 _(),.-]{1,64}$/.test(cfg.ownerLanguage.trim())) {
      throw Error('ownerLanguage must be a plain language tag or name (1-64 ASCII characters)');
    }
    cfg.ownerLanguage = cfg.ownerLanguage.trim();
  }
  if (cfg.auditMaxConcurrentGlobal !== undefined) {
    cfg.auditMaxConcurrentGlobal = validateAuditMaxConcurrentGlobal(cfg.auditMaxConcurrentGlobal);
  }
  if (cfg.workerPool !== undefined) {
    cfg.workerPool = validateWorkerPoolConfig(cfg.workerPool);
  }
  if (options.createDirs !== false) ensureConfigDirs(cfg);
  Object.defineProperty(cfg, LOADED_CONFIG_FILE, {
    value: path.resolve(configFile),
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return cfg;
}

/**
 * Side-effect-free startup validation for a complete configuration object before publishing to config.json.
 */
export function validateStartupConfigObject(saved: unknown, configFile: string): void {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    throw Error('config.json root must be a JSON object');
  }
  buildAndValidateConfig(saved as Record<string, unknown>, configFile, { createDirs: false });
}

export function readConfig(options: { createDirs?: boolean } = {}): Config {
  const configFile = resolveConfigFilePath();
  const saved = fs.existsSync(configFile)
    ? JSON.parse(fs.readFileSync(configFile, "utf8"))
    : {};
  return buildAndValidateConfig(saved, configFile, options);
}
export const NON_INTERACTIVE_GIT_ENV = Object.freeze({
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
});

/**
 * Enforce non-interactive Git and Git Credential Manager defaults so child
 * processes never hang waiting for terminal prompts or open browser OAuth windows.
 * Removes case-insensitive variants before writing canonical keys.
 */
export function applyNonInteractiveGitEnv(
  env: NodeJS.ProcessEnv,
  options: { preserveExisting?: boolean } = {},
): NodeJS.ProcessEnv {
  for (const [canonical, fallback] of Object.entries(NON_INTERACTIVE_GIT_ENV)) {
    const lower = canonical.toLowerCase();
    const canonicalVal = env[canonical];
    let preserved: string | undefined =
      options.preserveExisting &&
      typeof canonicalVal === "string" &&
      canonicalVal.trim().length > 0
        ? canonicalVal
        : undefined;
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === lower) {
        const val = env[key];
        if (
          options.preserveExisting &&
          typeof val === "string" &&
          val.trim().length > 0 &&
          preserved === undefined
        ) {
          preserved = val;
        }
        if (key !== canonical) delete env[key];
      }
    }
    env[canonical] = preserved ?? fallback;
  }
  return env;
}

export function childEnv(
  cfg: Config,
  profilePath?: string,
  engine?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TEMP: cfg.cache,
    TMP: cfg.cache,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONIOENCODING: "utf-8",
  };
  if(cfg.sqliteStorageWrites!==undefined)env.COHAVERO_SQLITE_STORAGE_WRITE=cfg.sqliteStorageWrites?'1':'0';
  for (const key of Object.keys(env))
    if (
      /^(CLAUDECODE|CLAUDE_CODE_|CODEX_HOME$|CODEX_SQLITE_HOME$|RUN_KIT_CONTEXT$)/.test(
        key,
      )
    )
      delete env[key];
  if (engine === "codex") {
    env.CODEX_HOME = profilePath;
    env.CODEX_SQLITE_HOME = profilePath;
  }
  if (engine === "claude") {
    env.CLAUDE_CONFIG_DIR = profilePath;
    env.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE = "1";
  }
  if (cfg.engineUpdatesManaged) {
    env.DISABLE_AUTOUPDATER = "1";
    env.DISABLE_UPDATES = "1";
  }
  return applyNonInteractiveGitEnv(env);
}

/**
 * Specialized child environment exclusively for lane agent launches.
 * Leaves shared `childEnv` untouched for backup, quota, model-catalog, and sidecar workers.
 */
export function laneChildEnv(
  cfg: Config,
  profilePath?: string,
  engine?: string,
  laneEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const env = childEnv(cfg, profilePath, engine);
  if (laneEnv) {
    for (const [k, v] of Object.entries(laneEnv)) {
      if (typeof v === "string" && v.length > 0) {
        if (process.platform === "win32") {
          const lower = k.toLowerCase();
          for (const existing of Object.keys(env)) {
            if (existing !== k && existing.toLowerCase() === lower) {
              delete env[existing];
            }
          }
        }
        env[k] = v;
      }
    }
  }
  return env;
}

const activeConfigLocks = new Set<string>();
const CONFIG_SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');
const CONFIG_LOCK_APP_ID = 0x4348434c; // 'CHCL' - Cohavero Config Lock v1
const CONFIG_LOCK_TABLE = 'cohavero_config_lock_v1';
const CONFIG_LOCK_ROLE = 'cohavero-config-lock-v1';

function configSqliteOpenPath(file: string): string {
  return process.platform === 'win32' && !file.startsWith('\\\\?\\')
    ? (file.startsWith('\\\\') ? '\\\\?\\UNC\\' + file.slice(2) : '\\\\?\\' + file)
    : file;
}

function inspectConfigLockHeader(lockPath: string): 'missing' | 'owned' | 'busy' | 'foreign' {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(lockPath);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return 'missing';
    return 'busy';
  }
  if (!st.isFile() || st.size < 72) return 'foreign';
  let fd: number;
  try {
    fd = fs.openSync(lockPath, 'r');
  } catch (e: any) {
    if (e?.code === 'ENOENT') return 'missing';
    if (e?.code === 'EBUSY' || e?.code === 'EACCES' || e?.code === 'EPERM') return 'busy';
    return 'foreign';
  }
  try {
    const hdr = Buffer.alloc(72);
    const n = fs.readSync(fd, hdr, 0, 72, 0);
    if (n < 72 || !hdr.subarray(0, 16).equals(CONFIG_SQLITE_MAGIC)) return 'foreign';
    if (hdr[18] !== 1 || hdr[19] !== 1) return 'foreign';
    return hdr.readUInt32BE(68) === CONFIG_LOCK_APP_ID ? 'owned' : 'foreign';
  } catch {
    return 'busy';
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function buildInitializedConfigLockBytes(resolvedConfig: string): Buffer {
  const tplPath = path.join(os.tmpdir(), `cohavero-cfglock-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
  let tplDb: DatabaseSync | null = null;
  try {
    tplDb = new DatabaseSync(configSqliteOpenPath(tplPath));
    tplDb.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF; PRAGMA application_id=${CONFIG_LOCK_APP_ID};`);
    tplDb.exec(`CREATE TABLE ${CONFIG_LOCK_TABLE}(id INTEGER PRIMARY KEY CHECK(id=1), role TEXT NOT NULL, target_path TEXT NOT NULL, pid INTEGER NOT NULL, acquired_at TEXT NOT NULL) STRICT;`);
    tplDb.prepare(`INSERT INTO ${CONFIG_LOCK_TABLE}(id,role,target_path,pid,acquired_at) VALUES(1,?,?,?,?)`)
      .run(CONFIG_LOCK_ROLE, resolvedConfig, process.pid, new Date().toISOString());
    tplDb.close();
    tplDb = null;
    return fs.readFileSync(tplPath);
  } finally {
    if (tplDb) try { tplDb.close(); } catch {}
    try { fs.unlinkSync(tplPath); } catch {}
    try { fs.unlinkSync(tplPath + '-journal'); } catch {}
  }
}

function publishInitializedConfigLock(lockPath: string, resolvedConfig: string): boolean {
  const img = buildInitializedConfigLockBytes(resolvedConfig);
  const stageTmp = `${lockPath}.init-${process.pid}-${randomUUID().slice(0, 8)}`;
  const fd = fs.openSync(stageTmp, 'wx');
  let closed = false;
  try {
    fs.writeFileSync(fd, img);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    closed = true;
    try {
      fs.linkSync(stageTmp, lockPath);
      return true;
    } catch (e: any) {
      if (e?.code === 'EEXIST') return false;
      throw e;
    }
  } finally {
    if (!closed) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(stageTmp); } catch {}
  }
}

function normalizeLockTableSql(sql: string): string {
  return String(sql || '')
    .trim()
    .replace(/;+\s*$/, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),=])\s*/g, '$1')
    .toLowerCase();
}

const EXPECTED_CONFIG_LOCK_SQL = normalizeLockTableSql(
  `CREATE TABLE ${CONFIG_LOCK_TABLE}(id INTEGER PRIMARY KEY CHECK(id=1), role TEXT NOT NULL, target_path TEXT NOT NULL, pid INTEGER NOT NULL, acquired_at TEXT NOT NULL) STRICT`,
);

function verifyOwnedConfigLockInsideExclusive(db: DatabaseSync, resolvedConfig: string): boolean {
  const appIdRow = db.prepare('PRAGMA application_id').get() as { application_id?: number } | undefined;
  if (Number(appIdRow?.application_id) !== CONFIG_LOCK_APP_ID) return false;
  // Audit R12 P1-5: Literal 'sqlite_' prefix filter (NEVER SQL LIKE 'sqlite_%', where '_' is a single-char wildcard!).
  const objects = (
    db.prepare('SELECT type, name, sql FROM sqlite_master').all() as Array<{ type: string; name: string; sql?: string }>
  ).filter((o) => !String(o.name || '').toLowerCase().startsWith('sqlite_'));
  if (objects.length !== 1 || objects[0].type !== 'table' || objects[0].name !== CONFIG_LOCK_TABLE) return false;
  if (normalizeLockTableSql(String(objects[0].sql || '')) !== EXPECTED_CONFIG_LOCK_SQL) return false;
  const countRow = db.prepare(`SELECT count(*) AS cnt FROM ${CONFIG_LOCK_TABLE}`).get() as { cnt?: number } | undefined;
  if (Number(countRow?.cnt) !== 1) return false;
  const row = db
    .prepare(`SELECT id, role, target_path FROM ${CONFIG_LOCK_TABLE} WHERE id=1`)
    .get() as { id?: number; role?: string; target_path?: string } | undefined;
  if (!row || Number(row.id) !== 1 || row.role !== CONFIG_LOCK_ROLE) return false;
  return path.resolve(String(row.target_path || '')).toLowerCase() === resolvedConfig.toLowerCase();
}

/**
 * Audit R7 P1-2, R8 P1-1 & R8 P1-2: Shared OS-kernel-enforced exclusive lock for `config.json` mutations
 * (serialized across Node `updateConfigAtomically`, handover/rollback, AND PowerShell `Write-EntityJson` /
 * `Write-WorkspaceJson`). Published atomically via pre-initialized image (`APP_ID 0x4348434C`) + `linkSync`
 * so `config.json.lock` NEVER exists as a 0-byte uninitialized file on crash, and foreign files are never touched!
 */
export function withConfigLock<T>(configPath: string, fn: () => T): T {
  const resolved = path.resolve(configPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const lockPath = resolved + '.lock';
  const openPath = configSqliteOpenPath(lockPath);
  const key = lockPath.toLowerCase();
  if (activeConfigLocks.has(key)) {
    throw Object.assign(Error(`CONFIG_LOCK_BUSY: ${configPath} is currently locked by another config update`), {
      status: 409,
      code: 'CONFIG_LOCK_BUSY',
      lockPath,
    });
  }
  activeConfigLocks.add(key);
  let db: DatabaseSync | null = null;
  let owner: fs.BigIntStats | null = null;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const hdrState = inspectConfigLockHeader(lockPath);
      if (hdrState === 'foreign') {
        throw Object.assign(Error(`CONFIG_LOCK_BUSY: foreign lock file present at ${lockPath}`), {
          status: 409,
          code: 'CONFIG_LOCK_BUSY',
          lockPath,
        });
      }
      if (hdrState === 'busy') {
        throw Object.assign(Error(`CONFIG_LOCK_BUSY: ${configPath} is currently locked by another process`), {
          status: 409,
          code: 'CONFIG_LOCK_BUSY',
          lockPath,
        });
      }
      if (hdrState === 'missing') {
        publishInitializedConfigLock(lockPath, resolved);
        const afterHdr = inspectConfigLockHeader(lockPath);
        if (afterHdr === 'foreign') {
          throw Object.assign(Error(`CONFIG_LOCK_BUSY: foreign lock file present at ${lockPath}`), {
            status: 409,
            code: 'CONFIG_LOCK_BUSY',
            lockPath,
          });
        }
        if (afterHdr === 'busy') {
          throw Object.assign(Error(`CONFIG_LOCK_BUSY: ${configPath} is currently locked by another process`), {
            status: 409,
            code: 'CONFIG_LOCK_BUSY',
            lockPath,
          });
        }
        if (afterHdr === 'missing') continue;
      }
      let candidate: DatabaseSync | null = null;
      try {
        const beforeOpenStat = fs.lstatSync(lockPath, { bigint: true });
        candidate = new DatabaseSync(openPath);
        candidate.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=MEMORY; PRAGMA busy_timeout=0; PRAGMA synchronous=OFF;');
        candidate.exec('BEGIN EXCLUSIVE');
        if (!verifyOwnedConfigLockInsideExclusive(candidate, resolved)) {
          candidate.exec('ROLLBACK');
          candidate.close();
          candidate = null;
          throw Object.assign(Error(`CONFIG_LOCK_BUSY: foreign SQLite file present at ${lockPath}`), {
            status: 409,
            code: 'CONFIG_LOCK_BUSY',
            lockPath,
          });
        }
        candidate.prepare(`UPDATE ${CONFIG_LOCK_TABLE} SET pid=?, acquired_at=? WHERE id=1`).run(process.pid, new Date().toISOString());
        candidate.exec('COMMIT');
        let afterLockStat: fs.BigIntStats;
        try {
          afterLockStat = fs.lstatSync(lockPath, { bigint: true });
        } catch {
          candidate.close();
          candidate = null;
          continue;
        }
        if (afterLockStat.dev !== beforeOpenStat.dev || afterLockStat.ino !== beforeOpenStat.ino) {
          candidate.close();
          candidate = null;
          continue;
        }
        owner = afterLockStat;
        db = candidate;
        break;
      } catch (e: any) {
        if (candidate) {
          try { if (candidate.isTransaction) candidate.exec('ROLLBACK'); } catch {}
          try { candidate.close(); } catch {}
        }
        if (e?.status === 409 && e?.code === 'CONFIG_LOCK_BUSY') throw e;
        const msg = String(e?.message || '');
        if (/locked|busy|unable to open database file/i.test(msg)) {
          throw Object.assign(Error(`CONFIG_LOCK_BUSY: ${configPath} is currently locked by another process`), {
            status: 409,
            code: 'CONFIG_LOCK_BUSY',
            lockPath,
          });
        }
        if (e?.code === 'ENOENT' && attempt < 3) continue;
        throw e;
      }
    }
    if (!db || !owner) {
      throw Object.assign(Error(`CONFIG_LOCK_BUSY: ${configPath} could not acquire lock`), {
        status: 409,
        code: 'CONFIG_LOCK_BUSY',
        lockPath,
      });
    }
  } catch (e) {
    activeConfigLocks.delete(key);
    throw e;
  }
  try {
    return fn();
  } finally {
    // Release OS-enforced SQLite exclusive lock by closing the handle without unlinking
    // the shared lock pathname (prevents POSIX close-then-unlink exclusion races, while
    // Windows PowerShell TryReclaimDeadSqliteLock still cleanly reclaims the idle DB).
    try { if (db?.isTransaction) db.exec('ROLLBACK'); } catch {}
    try { db?.close(); } catch {}
    db = null;
    activeConfigLocks.delete(key);
  }
}

/**
 * Audit R9 P1-2 & R12 P1-3: Detect a genuine active/interrupted handover or rollback config transition
 * via the durable sentinel `${configPath}.transition-in-progress.json` (plus missing-config safety fallback
 * if `config.json` itself is absent beside a capture file). Late-appearing independent files with capture-like
 * names AFTER a completed transition (when the sentinel is removed and `config.json` exists) NEVER block editors!
 */
function findActiveConfigCaptureFiles(configPath: string): string[] {
  const resolved = path.resolve(configPath);
  const sentinelPath = `${resolved}.transition-in-progress.json`;
  if (fs.existsSync(sentinelPath)) {
    return [sentinelPath];
  }
  if (!fs.existsSync(resolved)) {
    const dir = path.dirname(resolved);
    const base = path.basename(resolved);
    if (!fs.existsSync(dir)) return [];
    const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const captureRe = new RegExp(`^${escapedBase}\\.(handover|rollback)-capture-(?!.*\\.staged$).+$`, 'i');
    return fs.readdirSync(dir).filter((name) => captureRe.test(name)).map((name) => path.join(dir, name)).sort();
  }
  return [];
}

/**
 * Audit R7 P1-2 & R9 P1-2: Supported atomic CAS-checked `config.json` publication path (UTF-8 without BOM),
 * serialized with handover and rollback via shared `withConfigLock`. Refuses with `CONFIG_TRANSITION_IN_PROGRESS`
 * if `config.json` is temporarily absent due to an interrupted handover/rollback capture!
 */
export function updateConfigAtomically<T extends Record<string, unknown> = Record<string, unknown>>(
  configPath: string,
  updater: (current: Record<string, unknown>, currentSha256: string) => T,
  options: { expectedSha256?: string; renameFn?: typeof fs.renameSync } = {},
): { sha256: string; config: T } {
  const renameFn = typeof options.renameFn === 'function' ? options.renameFn : fs.renameSync;
  return withConfigLock(configPath, () => {
    const captures = findActiveConfigCaptureFiles(configPath);
    if (captures.length > 0) {
      throw Object.assign(
        Error(`CONFIG_TRANSITION_IN_PROGRESS: interrupted handover/rollback capture exists for ${configPath} (${captures.map((p) => path.basename(p)).join(', ')}); resume transition before editing config.json`),
        { status: 409, code: 'CONFIG_TRANSITION_IN_PROGRESS', captures },
      );
    }
    const exists = fs.existsSync(configPath);
    const raw = exists ? fs.readFileSync(configPath) : Buffer.from('{}\n', 'utf8');
    const currentSha256 = createHash('sha256').update(raw).digest('hex');
    if (options.expectedSha256 && currentSha256 !== options.expectedSha256.toLowerCase()) {
      throw Object.assign(
        Error(`CONFIG_CAS_CONFLICT: expected ${options.expectedSha256}, actual ${currentSha256}`),
        { status: 409, code: 'CONFIG_CAS_CONFLICT', expectedSha256: options.expectedSha256, actualSha256: currentSha256 },
      );
    }
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const nextConfig = updater(parsed, currentSha256);
    const outBuf = Buffer.from(JSON.stringify(nextConfig, null, 2) + '\n', 'utf8');
    if (outBuf.length >= 3 && outBuf[0] === 0xef && outBuf[1] === 0xbb && outBuf[2] === 0xbf) {
      throw Error('Unexpected UTF-8 BOM in config.json');
    }
    const tmp = `${configPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeFileSync(fd, outBuf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      renameFn(tmp, configPath);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      throw e;
    }
    const finalSha = createHash('sha256').update(fs.readFileSync(configPath)).digest('hex');
    return { sha256: finalSha, config: nextConfig };
  });
}
