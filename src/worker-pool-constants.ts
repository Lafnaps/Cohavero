export const DEFAULT_WSL_CODEX_PATH = '/usr/local/bin/codex';

export const MAX_WORKERS_PER_BATCH = 12;
export const DEFAULT_WORKER_POOL_MAX_CONCURRENT_GLOBAL = 12;
export const DEFAULT_WORKER_TIMEOUT_SECONDS = 900;
export const MIN_WORKER_TIMEOUT_SECONDS = 60;
export const MAX_WORKER_TIMEOUT_SECONDS = 3600;
export const DEFAULT_WORKER_IDLE_TIMEOUT_SECONDS = 240;
export const MIN_WORKER_IDLE_TIMEOUT_SECONDS = 30;
export const MAX_WORKER_IDLE_TIMEOUT_SECONDS = 1800;
export const DEFAULT_WORKER_TOOL_IDLE_TIMEOUT_SECONDS = 480;
export const MIN_WORKER_TOOL_IDLE_TIMEOUT_SECONDS = 60;
export const MAX_WORKER_TOOL_IDLE_TIMEOUT_SECONDS = 1800;
export const DEFAULT_SPAWN_JITTER_MIN_MS = 1000;
export const DEFAULT_SPAWN_JITTER_MAX_MS = 3000;
export const MAX_WORKER_ALLOWED_PATHS = 64;
export const MAX_WORKER_GOAL_CHARS = 4000;
export const MAX_WORKER_PROMPT_CHARS = 32000;
export const MAX_WORKER_VERIFY_CMD_CHARS = 1000;
export const MAX_WORKER_TRANSCRIPT_BYTES = 256 * 1024;
export const MAX_WORKER_SUMMARY_CHARS = 2400;

export const WORKER_SERVICE_TIERS = ['default', 'fast', 'ultrafast'] as const;
export type WorkerServiceTier = (typeof WORKER_SERVICE_TIERS)[number];

export function normalizeWorkerServiceTier(raw: unknown, label = 'serviceTier'): WorkerServiceTier | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string' && !/[\x00-\x1f\x7f]/.test(raw)) {
    const value = raw.trim().toLowerCase();
    const tier = WORKER_SERVICE_TIERS.find(candidate => candidate === value);
    if (tier) return tier;
  }
  throw Object.assign(new Error(`${label} must be default, fast, or ultrafast`), {
    status: 400, code: 'WORKER_REQUEST_INVALID',
  });
}

export function effectiveCodexServiceTier(
  engine: string, local: boolean | undefined, ...candidates: ReadonlyArray<string | null | undefined>
): 'fast' | 'ultrafast' | '' {
  if (engine !== 'codex' || local) return '';
  // An explicit default suppresses lower-priority profile preferences.
  const tier = candidates.find(value => typeof value === 'string' && value.trim())?.trim().toLowerCase();
  return tier === 'fast' || tier === 'ultrafast' ? tier : '';
}

export function invalidLinks(message: string): never {
  throw Object.assign(new Error(message), {status: 400, code: 'WORKER_REQUEST_INVALID'});
}

export function validateWorktreeLinkDirName(name: unknown): string {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(name) || name.endsWith('.') ||
      /^(?:\.git|\.hg|\.svn|\.env|\.ssh|\.cohavero)$/i.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    invalidLinks('Expected a safe, single directory name for a worktree link');
  }
  return name;
}

export function parseWorktreeLinkDirs(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 8) invalidLinks('Expected at most 8 worktree link directories');
  const dirs = Array.from(raw, validateWorktreeLinkDirName);
  if (new Set(dirs.map(d => d.toLowerCase())).size !== dirs.length) invalidLinks('Duplicate worktree link directory');
  return dirs;
}

export function isWslDistro(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value);
}
