import type { WorkerPoolConfig } from './config.ts';
import type { Engine } from './types.ts';
import { containsSensitiveText } from './worker-context-input.ts';
import {
  DEFAULT_WORKER_IDLE_TIMEOUT_SECONDS,
  DEFAULT_WORKER_TIMEOUT_SECONDS,
  DEFAULT_WORKER_TOOL_IDLE_TIMEOUT_SECONDS,
  MAX_WORKER_IDLE_TIMEOUT_SECONDS,
  MAX_WORKER_TIMEOUT_SECONDS,
  MAX_WORKER_TOOL_IDLE_TIMEOUT_SECONDS,
  MIN_WORKER_IDLE_TIMEOUT_SECONDS,
  MIN_WORKER_TIMEOUT_SECONDS,
  MIN_WORKER_TOOL_IDLE_TIMEOUT_SECONDS,
  isWslDistro,
  parseWorktreeLinkDirs,
} from './worker-pool-schema.ts';

export type WorkerRole = 'code' | 'audit' | 'arch';
export const WORKER_ROLES = ['code', 'audit', 'arch'] as const;
export const DEFAULT_AUDIT_ROLE_IDLE_TIMEOUT_SECONDS = 600;

export interface WorkerDefaultsLayer {
  engine?: Engine | 'auto';
  profile?: string;
  model?: string;
  effort?: string;
  wslDistro?: string;
  linkIgnoredDirs?: string[];
  checkWhitespace?: boolean;
  timeoutSeconds?: number;
  idleTimeoutSeconds?: number;
  toolIdleTimeoutSeconds?: number;
  env?: Record<string, string>;
}

export interface WorkerRoleDefaultsMap {
  code?: WorkerDefaultsLayer;
  audit?: WorkerDefaultsLayer;
  arch?: WorkerDefaultsLayer;
}

export interface WorkerScopedDefaultsConfig extends WorkerDefaultsLayer {
  roleDefaults?: WorkerRoleDefaultsMap;
}

export type WorkerConfigSource = 'builtin' | 'platform' | 'project' | 'role' | 'batch' | 'task';

export interface ResolvedWorkerConfigSnapshot {
  role: WorkerRole | null;
  engine: Engine | 'auto';
  profile: string;
  model: string;
  effort: string;
  wslDistro: string | null;
  linkIgnoredDirs: string[];
  checkWhitespace: boolean;
  timeoutSeconds: number;
  idleTimeoutSeconds: number;
  toolIdleTimeoutSeconds: number;
  envKeys: string[];
  sources: Record<string, WorkerConfigSource>;
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const MAX_ENV_KEYS = 32;
const FORBIDDEN_ENV_KEYS = new Set([
  'AW_TASK_PROXY_TOKEN', 'CODEX_HOME', 'CODEX_SQLITE_HOME', 'CLAUDE_CONFIG_DIR',
  'GEMINI_CLI_HOME', 'ANTIGRAVITY_CLI_HOME', 'TEMP', 'TMP', 'TMPDIR', 'HOME',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PATH', 'WSLENV', 'PYTHONDONTWRITEBYTECODE',
  'PYTHONPYCACHEPREFIX', 'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'OPENSSL_CONF',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY', 'GIT_SSH_COMMAND', 'GIT_ASKPASS',
  'SSH_ASKPASS', 'GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE',
]);
const FORBIDDEN_ENV_PREFIXES = ['COHAVERO_', 'CLAUDE_CODE_', 'DYLD_', 'SSL_CERT_', 'GIT_CONFIG_'];

function invalid(message: string): never {
  throw Object.assign(new Error(message), { status: 400, code: 'WORKER_REQUEST_INVALID' });
}

function asRecord(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)) {
    invalid(label + ' must be an object');
  }
  for (const key of FORBIDDEN_OBJECT_KEYS) {
    if (Object.hasOwn(raw, key)) invalid(label + ' contains a forbidden object key');
  }
  return raw as Record<string, unknown>;
}

export function validateWorkerRole(raw: unknown, label = 'role'): WorkerRole | undefined {
  if (raw === undefined) return undefined;
  const role = WORKER_ROLES.find(candidate => candidate === raw);
  if (!role) invalid(label + ' must be code, audit, or arch');
  return role;
}

export function isForbiddenWorkerEnvKey(key: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) || containsSensitiveText(key)) return true;
  const upper = key.toUpperCase();
  return FORBIDDEN_OBJECT_KEYS.has(key.toLowerCase()) || FORBIDDEN_ENV_KEYS.has(upper) ||
    FORBIDDEN_ENV_PREFIXES.some(prefix => upper.startsWith(prefix));
}

export function validateWorkerEnvMap(raw: unknown, label = 'env'): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  const map = asRecord(raw, label);
  if (Object.keys(map).length > MAX_ENV_KEYS) invalid(`${label} must contain at most ${MAX_ENV_KEYS} entries`);
  const seen = new Set<string>();
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(map)) {
    if (isForbiddenWorkerEnvKey(key)) invalid(label + ' contains an invalid or forbidden environment key');
    const upper = key.toUpperCase();
    if (seen.has(upper)) invalid(label + ' contains duplicate environment keys ignoring case');
    seen.add(upper);
    if (typeof value !== 'string' || value.length > 512 || CONTROL_CHARS.test(value) ||
        containsSensitiveText(value) || containsSensitiveText(`${key}=${value}`)) {
      invalid(label + ' contains an invalid or sensitive environment value');
    }
    result[key] = value;
  }
  return result;
}

type ValidationOptions = { strictUnknownKeys?: boolean };
const DEFAULT_FIELDS: ReadonlySet<string> = new Set<keyof WorkerDefaultsLayer>([
  'engine', 'profile', 'model', 'effort', 'wslDistro', 'linkIgnoredDirs', 'checkWhitespace',
  'timeoutSeconds', 'idleTimeoutSeconds', 'toolIdleTimeoutSeconds', 'env',
]);

export function validateWorkerDefaultsLayer(
  raw: unknown, label: string, options: ValidationOptions = {},
): WorkerDefaultsLayer {
  const input = asRecord(raw, label);
  if (options.strictUnknownKeys !== false) {
    for (const key of Object.keys(input)) {
      if (!DEFAULT_FIELDS.has(key)) invalid(`Unknown field in ${label}: ${key}`);
    }
  }

  const result: WorkerDefaultsLayer = {};
  const { engine, wslDistro, checkWhitespace } = input;
  if (engine !== undefined) {
    if (engine !== 'auto' && engine !== 'codex' && engine !== 'claude' && engine !== 'gemini') {
      invalid(label + '.engine must be auto, codex, claude, or gemini');
    }
    result.engine = engine;
  }
  for (const [field, max] of [['profile', 64], ['model', 128], ['effort', 64]] as const) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value.trim() || value.trim().length > max ||
        CONTROL_CHARS.test(value) || containsSensitiveText(value)) {
      invalid(`${label}.${field} must be a non-empty string of at most ${max} characters`);
    }
    result[field] = value.trim();
  }
  if (result.profile && FORBIDDEN_OBJECT_KEYS.has(result.profile)) invalid(label + '.profile is invalid');
  if (result.effort) {
    result.effort = result.effort.toLowerCase();
    if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(result.effort)) {
      invalid(label + '.effort must be low, medium, high, xhigh, or max');
    }
  }
  if (wslDistro !== undefined) {
    if (!isWslDistro(wslDistro)) invalid(label + '.wslDistro is invalid');
    result.wslDistro = wslDistro;
  }
  if (input.linkIgnoredDirs !== undefined) result.linkIgnoredDirs = parseWorktreeLinkDirs(input.linkIgnoredDirs);
  if (checkWhitespace !== undefined) {
    if (typeof checkWhitespace !== 'boolean') invalid(label + '.checkWhitespace must be boolean');
    result.checkWhitespace = checkWhitespace;
  }
  for (const [field, min, max] of [
    ['timeoutSeconds', MIN_WORKER_TIMEOUT_SECONDS, MAX_WORKER_TIMEOUT_SECONDS],
    ['idleTimeoutSeconds', MIN_WORKER_IDLE_TIMEOUT_SECONDS, MAX_WORKER_IDLE_TIMEOUT_SECONDS],
    ['toolIdleTimeoutSeconds', MIN_WORKER_TOOL_IDLE_TIMEOUT_SECONDS, MAX_WORKER_TOOL_IDLE_TIMEOUT_SECONDS],
  ] as const) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      invalid(`${label}.${field} must be an integer between ${min} and ${max}`);
    }
    result[field] = value;
  }
  if (input.env !== undefined) result.env = validateWorkerEnvMap(input.env, label + '.env');
  return result;
}

export function validateWorkerScopedDefaults(
  raw: unknown, label: string, options: ValidationOptions = {},
): WorkerScopedDefaultsConfig {
  const { roleDefaults, ...layer } = asRecord(raw, label);
  const result: WorkerScopedDefaultsConfig = validateWorkerDefaultsLayer(layer, label, options);
  if (roleDefaults !== undefined) {
    const roles = asRecord(roleDefaults, label + '.roleDefaults');
    result.roleDefaults = {};
    for (const [key, value] of Object.entries(roles)) {
      const role = validateWorkerRole(key, label + '.roleDefaults key');
      if (role) result.roleDefaults[role] = validateWorkerDefaultsLayer(value, `${label}.roleDefaults.${role}`, options);
    }
  }
  return result;
}

export function validateProjectDefaultsMap(
  raw: unknown, options: ValidationOptions = {},
): Record<string, WorkerScopedDefaultsConfig> {
  const label = 'workerPool.projectDefaults';
  const projects = asRecord(raw, label);
  if (Object.keys(projects).length > 64) invalid(label + ' must contain at most 64 projects');
  const result: Record<string, WorkerScopedDefaultsConfig> = {};
  for (const [key, value] of Object.entries(projects)) {
    const id = key.trim();
    if (!id || id.length > 128 || CONTROL_CHARS.test(key) || FORBIDDEN_OBJECT_KEYS.has(id) || Object.hasOwn(result, id)) {
      invalid(label + ' must contain valid, distinct project IDs');
    }
    result[id] = validateWorkerScopedDefaults(value, `${label}[${id}]`, options);
  }
  return result;
}

type BatchDefaults = Pick<WorkerDefaultsLayer, 'wslDistro' | 'linkIgnoredDirs' | 'checkWhitespace' | 'env'>;
type ResolvedFields = Required<Omit<WorkerDefaultsLayer, 'env' | 'wslDistro'>> & { wslDistro?: string };

// Resolve preferences only. The resulting request still goes through workspace, host
// allowlist and scheduler checks, using the original pool policy.
export function resolveInheritedWorkerConfig(params: {
  poolCfg?: WorkerPoolConfig;
  projectId?: string | null;
  batch?: BatchDefaults & { role?: WorkerRole };
  task: WorkerDefaultsLayer & { role?: WorkerRole; workspace: 'worktree' | 'read_only' };
}): ResolvedFields & {
  role: WorkerRole | null;
  env: Record<string, string>;
  snapshot: ResolvedWorkerConfigSnapshot;
} {
  const { poolCfg, projectId, batch, task } = params;
  const batchRole = validateWorkerRole(batch?.role, 'batch.role');
  const taskRole = validateWorkerRole(task.role, 'task.role');
  const role = taskRole ?? batchRole ?? null;
  const platform = poolCfg?.defaults;
  const projects = poolCfg?.projectDefaults;
  const project = projects && projectId && Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
  const idle = poolCfg?.idleTimeoutSeconds ?? DEFAULT_WORKER_IDLE_TIMEOUT_SECONDS;
  const fields: ResolvedFields = {
    engine: 'auto',
    profile: 'auto',
    model: '',
    effort: '',
    linkIgnoredDirs: [],
    checkWhitespace: false,
    timeoutSeconds: poolCfg?.defaultTimeoutSeconds ?? DEFAULT_WORKER_TIMEOUT_SECONDS,
    idleTimeoutSeconds: role === 'audit' || role === 'arch' ? Math.max(DEFAULT_AUDIT_ROLE_IDLE_TIMEOUT_SECONDS, idle) : idle,
    toolIdleTimeoutSeconds: poolCfg?.toolIdleTimeoutSeconds ?? DEFAULT_WORKER_TOOL_IDLE_TIMEOUT_SECONDS,
  };
  const sources: Record<string, WorkerConfigSource> = { role: taskRole ? 'task' : batchRole ? 'batch' : 'builtin' };
  for (const key of DEFAULT_FIELDS) sources[key] = 'builtin';
  const environment = new Map<string, { key: string; value: string; source: WorkerConfigSource }>();
  const layers: [WorkerConfigSource, WorkerDefaultsLayer | undefined][] = [
    ['platform', platform],
    ['role', role ? platform?.roleDefaults?.[role] : undefined],
    ['project', project],
    ['role', role ? project?.roleDefaults?.[role] : undefined],
    ['batch', batch && {
      wslDistro: batch.wslDistro, linkIgnoredDirs: batch.linkIgnoredDirs,
      checkWhitespace: batch.checkWhitespace, env: batch.env,
    }],
    ['task', task],
  ];

  for (const [source, layer] of layers) {
    if (!layer) continue;
    // Keep only known preference fields, even when passed a full worker request.
    const { env, ...overrides } = validateWorkerDefaultsLayer(layer, source, { strictUnknownKeys: false });
    for (const [key, value] of Object.entries(env ?? {})) {
      environment.set(key.toUpperCase(), { key, value, source });
      sources.env = source;
    }

    if (task.workspace === 'read_only') {
      delete overrides.checkWhitespace;
      if (source !== 'task') delete overrides.linkIgnoredDirs;
    }
    // WSL supersedes links from this or earlier default layers. Leave explicit
    // batch/task conflicts intact for request validation.
    if (overrides.wslDistro && batch?.linkIgnoredDirs === undefined && task.linkIgnoredDirs === undefined) {
      delete overrides.linkIgnoredDirs;
      fields.linkIgnoredDirs = [];
      sources.linkIgnoredDirs = 'builtin';
    }
    Object.assign(fields, overrides);
    for (const key of Object.keys(overrides)) sources[key] = source;
  }

  if (environment.size > MAX_ENV_KEYS) invalid(`Resolved env must contain at most ${MAX_ENV_KEYS} entries`);
  const env: Record<string, string> = {};
  for (const { key, value, source } of environment.values()) {
    env[key] = value;
    sources[`env.${key}`] = source;
  }
  fields.idleTimeoutSeconds = Math.min(fields.timeoutSeconds, fields.idleTimeoutSeconds);
  fields.toolIdleTimeoutSeconds = Math.min(
    fields.timeoutSeconds, Math.max(fields.idleTimeoutSeconds, fields.toolIdleTimeoutSeconds),
  );

  const snapshot: ResolvedWorkerConfigSnapshot = {
    role,
    ...fields,
    wslDistro: fields.wslDistro ?? null,
    linkIgnoredDirs: [...fields.linkIgnoredDirs],
    envKeys: Object.keys(env).sort(),
    sources,
  };
  return { role, ...fields, env, snapshot };
}
