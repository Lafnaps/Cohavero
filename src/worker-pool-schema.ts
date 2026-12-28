import {containsSensitiveText, normalizeWorkerContext, type WorkerContextInput} from './worker-context-input.ts';
import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Engine} from './types.ts';
import {redactAuditSecrets} from './sidecar-audit-schema.ts';
import type {HostWhitespaceCheckResult} from './worker-pool-git.ts';
import {summarizeChecksBundleForCard, type ValidatedChecksBundleV1} from './checks-v1.ts';
import {
  validateWorkerEnvMap,
  validateWorkerRole,
  type ResolvedWorkerConfigSnapshot,
  type WorkerRole,
} from './worker-pool-defaults.ts';

export const DEFAULT_WSL_CODEX_PATH = '/usr/local/bin/codex';

function invalidLinks(message: string): never {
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

export function assertLinksAllowed(dirs?: string[], allowed: string[] = [], platform = process.platform) {
  for (const dir of dirs ?? []) {
    if (!allowed.some(a => platform === 'win32' ? a.toLowerCase() === dir.toLowerCase() : a === dir))
      invalidLinks('Worktree link directory is not allowed by the host');
  }
}

export function isWslDistro(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value);
}

function parseDistro(value: unknown): string | undefined {
  if (value === undefined || isWslDistro(value)) return value;
  throw Object.assign(new Error('Invalid wslDistro name'), {status: 400, code: 'WORKER_REQUEST_INVALID'});
}

export type WorkerRunStatus =
  | 'queued'
  | 'running'
  | 'stopping'
  | 'completed'
  | 'scope_violation'
  | 'verify_failed'
  | 'failed'
  | 'cancelled'
  | 'timeout';

export type WorkerBatchStatus =
  | 'running'
  | 'stopping'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled';

export type WorkerWorkspaceMode = 'worktree' | 'read_only';
export type WorkerWakeMode = 'all' | 'each';
export type WorkerWakeState = 'none' | 'pending' | 'delivered' | 'skipped';
export type WorkerTelemetryPhase = 'starting' | 'thinking' | 'tool' | 'responding';
export type WorkerTimeoutKind = 'idle' | 'tool_idle' | 'wall_clock';

export interface WorkerLiveTelemetry {
  phase: WorkerTelemetryPhase;
  lastActivityAt: string;
  activitySeq: number;
  steps: number;
  toolCalls: number;
  openTools: number;
  lastTool: string | null;
  tokens: number | null;
}

interface WorkerRequestDefaults {
  role?: WorkerRole;
  env?: Record<string, string>;
  checkWhitespace?: boolean;
}

export interface StartWorkerItemRequest extends WorkerContextInput, WorkerRequestDefaults {
  linkIgnoredDirs?: string[];
  wslDistro?: string;
  verifyTimeoutSeconds?: number;
  label?: string;
  goal: string;
  prompt?: string;
  engine?: Engine | 'auto';
  profile?: string;
  model?: string;
  effort?: string;
  workspace?: WorkerWorkspaceMode;
  workdir?: string;
  baseRef?: string;
  allowedPaths?: string[];
  verifyCommand?: string;
  timeoutSeconds?: number;
  idleTimeoutSeconds?: number;
  toolIdleTimeoutSeconds?: number;
}

export interface StartWorkersBatchRequest extends WorkerRequestDefaults {
  linkIgnoredDirs?: string[];
  wslDistro?: string;
  key?: string;
  wakeOn?: WorkerWakeMode;
  workdir?: string;
  baseRef?: string;
  workers: StartWorkerItemRequest[];
}

export interface WorkerVerifyResult {
  command: string;
  exitCode: number | null;
  exitSignal: string | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface WorkerRevisionVerification {
  requestedRef: string;
  resolvedSha: string;
  actualSha: string | null;
  verified: boolean;
}

export type WorkerChecksCardSummary = ReturnType<typeof summarizeChecksBundleForCard>;

export interface WorkerRunRecord {
  role?: WorkerRole | null;
  revision?: WorkerRevisionVerification | null;
  resolvedConfig?: ResolvedWorkerConfigSnapshot | null;
  whitespaceCheck?: HostWhitespaceCheckResult | null;
  checksReport?: ValidatedChecksBundleV1 | null;
  id: string;
  batchId: string;
  conversationId: string;
  projectId: string;
  taskId: string | null;
  label: string;
  workspaceMode: WorkerWorkspaceMode;
  baseWorkdir: string;
  worktreePath: string | null;
  branchName: string | null;
  baseRef: string | null;
  commitSha: string | null;
  engine: Engine | null;
  profile: string | null;
  model: string | null;
  effort: string;
  status: WorkerRunStatus;
  allowedPaths: string[];
  changedFiles: string[];
  scopeViolations: string[];
  diffStat: string;
  verifyCommand: string | null;
  verifyResult: WorkerVerifyResult | null;
  summary: string;
  learnedPitfalls?: string[];
  errorMessage: string | null;
  transcriptAttachmentId: string | null;
  request: StartWorkerItemRequest;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface WorkerBatchRecord {
  id: string;
  conversationId: string;
  projectId: string;
  taskId: string | null;
  ownerInputId: string | null;
  intentKey: string;
  requestHash: string;
  wakeOn: WorkerWakeMode;
  status: WorkerBatchStatus;
  stopRevision: string | null;
  cardMessageId: string | null;
  wakeState: WorkerWakeState;
  notifiedWorkerIds: string[];
  totalCount: number;
  completedCount: number;
  failedCount: number;
  createdAt: string;
  finishedAt: string | null;
}

export interface WorkerCardItemSummary {
  role?: WorkerRole | null;
  revision?: WorkerRevisionVerification | null;
  resolvedConfig?: Pick<ResolvedWorkerConfigSnapshot,
    'role' | 'wslDistro' | 'checkWhitespace' | 'timeoutSeconds' | 'idleTimeoutSeconds' | 'toolIdleTimeoutSeconds' | 'envKeys'> | null;
  whitespaceOk?: boolean | null;
  checksSummary?: WorkerChecksCardSummary | null;
  telemetry?: WorkerLiveTelemetry | null;
  workerId: string;
  label: string;
  workspace: WorkerWorkspaceMode;
  status: WorkerRunStatus;
  engine: Engine | null;
  profile: string | null;
  model: string | null;
  branch: string | null;
  commitSha: string | null;
  changedFilesCount: number;
  scopeViolationsCount: number;
  verifyOk: boolean | null;
  summary: string;
  errorMessage: string | null;
  transcriptAttachmentId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface WorkerBatchCardSummary {
  version: 1;
  batchId: string;
  wakeOn: WorkerWakeMode;
  status: WorkerBatchStatus;
  total: number;
  completed: number;
  running: number;
  queued: number;
  failed: number;
  cancelled: number;
  workers: WorkerCardItemSummary[];
  createdAt: string;
  finishedAt: string | null;
}

export interface ActiveWorkerPoolSummary {
  batchId: string;
  cardMessageId?: string | null;
  status: 'running' | 'stopping';
  total: number;
  completed: number;
  running: number;
  queued: number;
  failed: number;
  startedAt: string;
}

export interface ActiveWorker extends Pick<WorkerCardItemSummary,
  'workerId' | 'label' | 'workspace' | 'status' | 'engine' | 'profile' | 'model' | 'errorMessage' | 'startedAt' | 'finishedAt' | 'telemetry' | 'role' | 'revision' | 'resolvedConfig' | 'whitespaceOk' | 'checksSummary'> {
  effort: string;
  wslDistro: string | null;
  createdAt: string;
}

export interface ActiveWorkerBatch {
  batchId: string;
  cardMessageId: string | null;
  conversationId: string;
  chatTitle: string;
  projectId: string;
  projectName: string;
  entity: string;
  status: ActiveWorkerPoolSummary['status'];
  wakeOn: WorkerWakeMode;
  createdAt: string;
  counts: Omit<ReturnType<typeof deriveBatchStatus>, 'status'>;
  workers: ActiveWorker[];
}

export interface ActiveWorkersSnapshot {
  runtime: {
    activeGlobalCount: number;
    queuedCount: number;
    pendingFinalizationsCount: number;
    maxConcurrentGlobal: number;
    activeAudits: number;
    shuttingDown: boolean;
  };
  batches: ActiveWorkerBatch[];
}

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

export const TERMINAL_WORKER_STATUSES: ReadonlySet<WorkerRunStatus> = new Set([
  'completed',
  'scope_violation',
  'verify_failed',
  'failed',
  'cancelled',
  'timeout',
]);

export function isTerminalWorkerStatus(status: WorkerRunStatus): boolean {
  return TERMINAL_WORKER_STATUSES.has(status);
}

export function redactWorkerSecrets(text: string): string {
  return redactAuditSecrets(text);
}

export function parseWorkerReport(raw: string) {
  const learnedPitfalls: string[] = [];
  const summary: string[] = [];
  const transcript: string[] = [];
  let inPitfalls = false;
  let sectionStart = 0;
  for (const line of raw.split(/(?<=\n)/)) {
    if (line.startsWith('#')) {
      inPitfalls = /^##[ \t]+Learned Pitfalls[ \t]*(?:\r?\n)?$/i.test(line);
      sectionStart = learnedPitfalls.length;
    }
    if (!inPitfalls) {
      summary.push(line);
      transcript.push(line);
      continue;
    }
    if (learnedPitfalls.length === 3) continue;
    const bullet = /^\s*[-*+]\s+(.+)/.exec(line)?.[1]?.trim();
    if (!bullet || containsSensitiveText(bullet) || /(?:[a-z]:[\\/]|\\\\|~[\\/]|\/(?:home|Users|root)\/|%USERPROFILE%)/i.test(bullet)) continue;
    const clean = redactWorkerSecrets(bullet).slice(0, 240).replace(/[\uD800-\uDBFF]$/, '').trim();
    if (!clean) continue;
    if (sectionStart === learnedPitfalls.length) transcript.push('## Learned Pitfalls\n');
    learnedPitfalls.push(clean);
    transcript.push('- ' + clean + '\n');
  }
  return {
    summary: redactWorkerSecrets(summary.join('').trim()).slice(0, MAX_WORKER_SUMMARY_CHARS),
    learnedPitfalls,
    transcript: transcript.join(''),
  };
}

export function installWorkerPoolSchema(db: DatabaseSync): void {
  const hasBatches = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_batches'")
    .get();
  if (!hasBatches) {
    db.exec(`CREATE TABLE IF NOT EXISTS worker_batches(
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT,
      owner_input_id TEXT,
      intent_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      wake_on TEXT NOT NULL DEFAULT 'all',
      status TEXT NOT NULL,
      stop_revision TEXT,
      card_message_id TEXT,
      wake_state TEXT NOT NULL DEFAULT 'none',
      notified_worker_ids_json TEXT NOT NULL DEFAULT '[]',
      total_count INTEGER NOT NULL DEFAULT 0,
      completed_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );`);
  }
  const hasRuns = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_runs'")
    .get();
  if (!hasRuns) {
    db.exec(`CREATE TABLE IF NOT EXISTS worker_runs(
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT,
      label TEXT NOT NULL,
      workspace_mode TEXT NOT NULL,
      base_workdir TEXT NOT NULL,
      worktree_path TEXT,
      branch_name TEXT,
      base_ref TEXT,
      commit_sha TEXT,
      engine TEXT,
      profile TEXT,
      model TEXT,
      effort TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      allowed_paths_json TEXT NOT NULL DEFAULT '[]',
      changed_files_json TEXT NOT NULL DEFAULT '[]',
      scope_violations_json TEXT NOT NULL DEFAULT '[]',
      diff_stat TEXT NOT NULL DEFAULT '',
      verify_command TEXT,
      verify_result_json TEXT,
      summary TEXT NOT NULL DEFAULT '',
      error_message TEXT,
      transcript_attachment_id TEXT,
      request_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );`);
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_batches_conv_key
      ON worker_batches(conversation_id, intent_key);
    CREATE INDEX IF NOT EXISTS idx_worker_batches_conv_created
      ON worker_batches(conversation_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_worker_batches_wake
      ON worker_batches(wake_state, status);
    CREATE INDEX IF NOT EXISTS idx_worker_batches_active ON worker_batches(conversation_id, id)
      WHERE status IN ('running', 'stopping');
    CREATE INDEX IF NOT EXISTS idx_worker_runs_active ON worker_runs(conversation_id, batch_id)
      WHERE status IN ('running', 'queued', 'stopping');
    CREATE INDEX IF NOT EXISTS idx_worker_runs_batch
      ON worker_runs(batch_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_worker_runs_conv
      ON worker_runs(conversation_id, created_at DESC);
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('worker_runs') WHERE name = 'learned_pitfalls_json'").get()) {
    db.exec("ALTER TABLE worker_runs ADD COLUMN learned_pitfalls_json TEXT NOT NULL DEFAULT '[]'");
  }
  for (const column of ['revision_json', 'resolved_config_json', 'whitespace_check_json', 'checks_report_json']) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('worker_runs') WHERE name = ?").get(column)) {
      db.exec(`ALTER TABLE worker_runs ADD COLUMN ${column} TEXT`);
    }
  }
}

export interface NormalizedWorkerItemRequest extends WorkerContextInput, WorkerRequestDefaults {
  baseRefExplicit: boolean;
  linkIgnoredDirsExplicit: boolean;
  wslDistroExplicit: boolean;
  engineExplicit: boolean;
  profileExplicit: boolean;
  modelExplicit: boolean;
  effortExplicit: boolean;
  idleTimeoutSecondsExplicit: boolean;
  linkIgnoredDirs?: string[];
  wslDistro?: string;
  verifyTimeoutSeconds?: number;
  label: string;
  goal: string;
  prompt: string;
  engine: Engine | 'auto';
  profile: string;
  model: string;
  effort: string;
  workspace: WorkerWorkspaceMode;
  workdir: string;
  baseRef: string;
  allowedPaths: string[];
  verifyCommand: string | null;
  timeoutSeconds: number;
  timeoutSecondsExplicit: boolean;
  idleTimeoutSeconds?: number;
  toolIdleTimeoutSeconds?: number;
}

export interface NormalizedWorkersBatchRequest extends WorkerRequestDefaults {
  baseRefExplicit: boolean;
  linkIgnoredDirsExplicit: boolean;
  linkIgnoredDirs?: string[];
  wslDistro?: string;
  intentKey: string;
  requestHash: string;
  wakeOn: WorkerWakeMode;
  workdir: string;
  baseRef: string;
  workers: NormalizedWorkerItemRequest[];
}

// Defaults also uses the schema constants. Only invoke its validators at request time.
function normalizeRequestDefaults(raw: WorkerRequestDefaults, label: string): WorkerRequestDefaults {
  const role = validateWorkerRole(raw.role, label + '.role');
  const env = validateWorkerEnvMap(raw.env, label + '.env');
  const {checkWhitespace} = raw;
  if (checkWhitespace !== undefined && typeof checkWhitespace !== 'boolean') {
    throw Object.assign(new Error(label + '.checkWhitespace must be boolean'), {status: 400, code: 'WORKER_REQUEST_INVALID'});
  }
  return {
    ...(role !== undefined && {role}),
    // Key order in an environment map has no effect on a retry.
    ...(env !== undefined && {env: Object.fromEntries(Object.keys(env).sort().map(key => [key, env[key]]))}),
    ...(checkWhitespace !== undefined && {checkWhitespace}),
  };
}

function sanitizeLabel(raw: unknown, index: number): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const cleaned = s.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64);
  return cleaned || `worker-${index + 1}`;
}

function validateAllowedPathPattern(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('allowedPaths entries must be strings'), {status: 400, code: 'WORKER_REQUEST_INVALID'});
  }
  const normalized = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || normalized.length > 260 || /[\x00-\x1f\x7f]/.test(normalized)) {
    throw Object.assign(new Error(`Invalid allowedPaths entry: ${JSON.stringify(raw)}`), {
      status: 400,
      code: 'WORKER_REQUEST_INVALID',
    });
  }
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw Object.assign(new Error(`allowedPaths must be repository-relative, got: ${normalized}`), {
      status: 400,
      code: 'WORKER_REQUEST_INVALID',
    });
  }
  if (normalized.split('/').some((seg) => seg === '..')) {
    throw Object.assign(new Error(`allowedPaths cannot contain parent traversal '..': ${normalized}`), {
      status: 400,
      code: 'WORKER_REQUEST_INVALID',
    });
  }
  return normalized;
}

export function validateBaseRefFormat(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return 'HEAD';
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('baseRef must be a string'), {status: 400, code: 'WORKER_REQUEST_INVALID'});
  }
  const ref = raw.trim();
  if (!ref) return 'HEAD';
  if (ref.length > 160 || ref.startsWith('-') || !/^[A-Za-z0-9._/@^{}~-]+$/.test(ref) || ref.includes('..')) {
    throw Object.assign(new Error(`Invalid git baseRef: ${ref}`), {status: 400, code: 'WORKER_REQUEST_INVALID'});
  }
  return ref;
}

export function normalizeStartWorkersRequest(
  raw: StartWorkersBatchRequest,
  defaultTimeoutSeconds = DEFAULT_WORKER_TIMEOUT_SECONDS,
): NormalizedWorkersBatchRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('Request body must be an object'), {status: 400, code: 'WORKER_REQUEST_INVALID'});
  }
  if (!Array.isArray(raw.workers) || raw.workers.length < 1 || raw.workers.length > MAX_WORKERS_PER_BATCH) {
    throw Object.assign(
      new Error(`workers must be an array of 1 to ${MAX_WORKERS_PER_BATCH} items`),
      {status: 400, code: 'WORKER_REQUEST_INVALID'},
    );
  }
  const batchDefaults = normalizeRequestDefaults(raw, 'batch');
  const batchLinks = parseWorktreeLinkDirs(raw.linkIgnoredDirs);
  const batchDistro = parseDistro(raw.wslDistro);
  const wakeOn: WorkerWakeMode = raw.wakeOn === undefined ? 'all' : raw.wakeOn;
  if (wakeOn !== 'all' && wakeOn !== 'each') {
    throw Object.assign(new Error('wakeOn must be "all" or "each"'), {status: 400, code: 'WORKER_REQUEST_INVALID'});
  }
  const batchWorkdir = typeof raw.workdir === 'string' ? raw.workdir.trim() : '';
  const batchBaseRef = validateBaseRefFormat(raw.baseRef);

  const workers: NormalizedWorkerItemRequest[] = raw.workers.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error(`workers[${idx}] must be an object`), {status: 400, code: 'WORKER_REQUEST_INVALID'});
    }
    const goal = typeof item.goal === 'string' ? item.goal.trim() : '';
    if (!goal || goal.length > MAX_WORKER_GOAL_CHARS) {
      throw Object.assign(
        new Error(`workers[${idx}].goal is required and must be <= ${MAX_WORKER_GOAL_CHARS} characters`),
        {status: 400, code: 'WORKER_REQUEST_INVALID'},
      );
    }
    const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : '';
    if (prompt.length > MAX_WORKER_PROMPT_CHARS) {
      throw Object.assign(
        new Error(`workers[${idx}].prompt must be <= ${MAX_WORKER_PROMPT_CHARS} characters`),
        {status: 400, code: 'WORKER_REQUEST_INVALID'},
      );
    }
    const engine = item.engine === undefined ? 'auto' : item.engine;
    if (!['auto', 'codex', 'gemini', 'claude'].includes(engine)) {
      throw Object.assign(new Error(`workers[${idx}].engine must be auto, codex, gemini, or claude`), {
        status: 400,
        code: 'WORKER_REQUEST_INVALID',
      });
    }
    const wslDistro = parseDistro(item.wslDistro) ?? batchDistro;
    if (wslDistro && engine !== 'auto' && engine !== 'codex') {
      throw Object.assign(new Error('WSL workers require Codex'), {status: 400, code: 'WORKER_REQUEST_INVALID'});
    }
    const profile = typeof item.profile === 'string' && item.profile.trim() ? item.profile.trim() : 'auto';
    if (profile.length > 64 || /[\x00-\x1f\x7f]/.test(profile)) {
      throw Object.assign(new Error(`workers[${idx}].profile is invalid`), {
        status: 400,
        code: 'WORKER_REQUEST_INVALID',
      });
    }
    const model = typeof item.model === 'string' ? item.model.trim().slice(0, 128) : '';
    const effort = typeof item.effort === 'string' ? item.effort.trim().toLowerCase() : '';
    if (effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
      throw Object.assign(new Error(`workers[${idx}].effort must be low, medium, high, xhigh, or max`), {
        status: 400,
        code: 'WORKER_REQUEST_INVALID',
      });
    }
    const workspace: WorkerWorkspaceMode = item.workspace === undefined ? 'worktree' : item.workspace;
    if (workspace !== 'worktree' && workspace !== 'read_only') {
      throw Object.assign(new Error(`workers[${idx}].workspace must be "worktree" or "read_only"`), {
        status: 400,
        code: 'WORKER_REQUEST_INVALID',
      });
    }
    const linkIgnoredDirs = item.linkIgnoredDirs === undefined ? batchLinks : parseWorktreeLinkDirs(item.linkIgnoredDirs);
    if (linkIgnoredDirs.length && workspace !== 'worktree') invalidLinks('linkIgnoredDirs requires a worktree');
    if (linkIgnoredDirs.length && wslDistro) invalidLinks('linkIgnoredDirs cannot be combined with wslDistro');
    const workdir = typeof item.workdir === 'string' && item.workdir.trim() ? item.workdir.trim() : batchWorkdir;
    const baseRef = item.baseRef !== undefined ? validateBaseRefFormat(item.baseRef) : batchBaseRef;

    let allowedPaths: string[] = [];
    if (item.allowedPaths !== undefined) {
      if (!Array.isArray(item.allowedPaths) || item.allowedPaths.length > MAX_WORKER_ALLOWED_PATHS) {
        throw Object.assign(
          new Error(`workers[${idx}].allowedPaths must be an array of up to ${MAX_WORKER_ALLOWED_PATHS} entries`),
          {status: 400, code: 'WORKER_REQUEST_INVALID'},
        );
      }
      if (workspace === 'worktree' && item.allowedPaths.length === 0) {
        throw Object.assign(
          new Error(
            `workers[${idx}].allowedPaths cannot be empty for workspace="worktree"; specify allowed paths or ["**"] for full repository access`,
          ),
          {status: 400, code: 'WORKER_REQUEST_INVALID'},
        );
      }
      allowedPaths = Array.from(new Set(item.allowedPaths.map(validateAllowedPathPattern)));
    }

    let verifyCommand: string | null = null;
    if (item.verifyCommand !== undefined && item.verifyCommand !== null) {
      if (typeof item.verifyCommand !== 'string') {
        throw Object.assign(new Error(`workers[${idx}].verifyCommand must be a string`), {
          status: 400,
          code: 'WORKER_REQUEST_INVALID',
        });
      }
      const trimmed = item.verifyCommand.trim();
      if (trimmed.length > MAX_WORKER_VERIFY_CMD_CHARS || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmed)) {
        throw Object.assign(new Error(`workers[${idx}].verifyCommand is invalid or too long`), {
          status: 400,
          code: 'WORKER_REQUEST_INVALID',
        });
      }
      if (trimmed) {
        if (workspace !== 'worktree') {
          throw Object.assign(
            new Error(`workers[${idx}].verifyCommand is only permitted with workspace="worktree"`),
            {status: 400, code: 'WORKER_REQUEST_INVALID'},
          );
        }
        verifyCommand = trimmed;
      }
    }

    const verifyTimeout = item.verifyTimeoutSeconds;
    if (verifyTimeout !== undefined &&
        (!verifyCommand || !Number.isSafeInteger(verifyTimeout) || verifyTimeout < 30 || verifyTimeout > 900)) {
      throw Object.assign(new Error('verifyTimeoutSeconds requires a worktree verifyCommand and an integer from 30 to 900'),
        {status: 400, code: 'WORKER_REQUEST_INVALID'});
    }

    const idleTimeout = item.idleTimeoutSeconds;
    if (idleTimeout !== undefined && (!Number.isSafeInteger(idleTimeout) ||
        idleTimeout < MIN_WORKER_IDLE_TIMEOUT_SECONDS || idleTimeout > MAX_WORKER_IDLE_TIMEOUT_SECONDS)) {
      const range = `${MIN_WORKER_IDLE_TIMEOUT_SECONDS} and ${MAX_WORKER_IDLE_TIMEOUT_SECONDS}`;
      throw Object.assign(new Error(`workers[${idx}].idleTimeoutSeconds must be an integer between ${range}`), {
        status: 400, code: 'WORKER_REQUEST_INVALID',
      });
    }

    const toolIdleTimeout = item.toolIdleTimeoutSeconds;
    if (toolIdleTimeout !== undefined && (!Number.isSafeInteger(toolIdleTimeout) ||
        toolIdleTimeout < MIN_WORKER_TOOL_IDLE_TIMEOUT_SECONDS || toolIdleTimeout > MAX_WORKER_TOOL_IDLE_TIMEOUT_SECONDS)) {
      const range = `${MIN_WORKER_TOOL_IDLE_TIMEOUT_SECONDS} and ${MAX_WORKER_TOOL_IDLE_TIMEOUT_SECONDS}`;
      throw Object.assign(new Error(`workers[${idx}].toolIdleTimeoutSeconds must be an integer between ${range}`), {
        status: 400, code: 'WORKER_REQUEST_INVALID',
      });
    }

    let timeoutSeconds = defaultTimeoutSeconds;
    let timeoutSecondsExplicit = false;
    if (item.timeoutSeconds !== undefined) {
      if (
        typeof item.timeoutSeconds !== 'number' ||
        !Number.isSafeInteger(item.timeoutSeconds) ||
        item.timeoutSeconds < MIN_WORKER_TIMEOUT_SECONDS ||
        item.timeoutSeconds > MAX_WORKER_TIMEOUT_SECONDS
      ) {
        throw Object.assign(
          new Error(
            `workers[${idx}].timeoutSeconds must be an integer between ${MIN_WORKER_TIMEOUT_SECONDS} and ${MAX_WORKER_TIMEOUT_SECONDS}`,
          ),
          {status: 400, code: 'WORKER_REQUEST_INVALID'},
        );
      }
      timeoutSeconds = item.timeoutSeconds;
      timeoutSecondsExplicit = true;
    }

    return {
      ...normalizeWorkerContext(item),
      ...normalizeRequestDefaults(item, `workers[${idx}]`),
      baseRefExplicit: item.baseRef !== undefined || raw.baseRef !== undefined,
      linkIgnoredDirsExplicit: item.linkIgnoredDirs !== undefined,
      wslDistroExplicit: item.wslDistro !== undefined,
      engineExplicit: item.engine !== undefined,
      profileExplicit: item.profile !== undefined,
      modelExplicit: item.model !== undefined,
      effortExplicit: item.effort !== undefined,
      idleTimeoutSecondsExplicit: idleTimeout !== undefined,
      label: sanitizeLabel(item.label, idx),
      goal,
      prompt,
      engine,
      profile,
      model,
      effort,
      workspace,
      workdir,
      baseRef,
      allowedPaths,
      verifyCommand,
      ...((linkIgnoredDirs.length || item.linkIgnoredDirs !== undefined) && {linkIgnoredDirs}),
      ...(wslDistro && {wslDistro}),
      ...(verifyTimeout !== undefined && {verifyTimeoutSeconds: verifyTimeout}),
      ...(idleTimeout !== undefined && {idleTimeoutSeconds: idleTimeout}),
      ...(toolIdleTimeout !== undefined && {toolIdleTimeoutSeconds: toolIdleTimeout}),
      timeoutSeconds,
      timeoutSecondsExplicit,
    };
  });

  if (typeof raw.key !== 'string' || !/^[\w.:-]{3,128}$/.test(raw.key.trim())) {
    throw Object.assign(
      new Error('A stable idempotency key (3-128 characters matching [A-Za-z0-9_.:-]) is required'),
      {status: 400, code: 'WORKER_REQUEST_INVALID'},
    );
  }
  const intentKey = raw.key.trim();

  // Stable v2 idempotency hash: depends only on caller-supplied semantics (null when timeoutSeconds
  // was omitted), so live changes to workerPool.defaultTimeoutSeconds never break idempotent retries.
  const hashPayload = {
    v: 2,
    wakeOn,
    workdir: batchWorkdir,
    baseRef: batchBaseRef,
    ...(raw.baseRef !== undefined && batchBaseRef === 'HEAD' && {baseRefExplicit: true}),
    ...(raw.linkIgnoredDirs !== undefined && !batchLinks.length && {linkIgnoredDirsExplicit: true}),
    ...batchDefaults,
    workers: workers.map((w) => ({
      label: w.label,
      goal: w.goal,
      prompt: w.prompt,
      engine: w.engine,
      ...(w.engineExplicit && w.engine === 'auto' && {engineExplicit: true}),
      profile: w.profile,
      ...(w.profileExplicit && w.profile === 'auto' && {profileExplicit: true}),
      model: w.model,
      effort: w.effort,
      workspace: w.workspace,
      workdir: w.workdir,
      baseRef: w.baseRef,
      ...(w.baseRefExplicit && w.baseRef === 'HEAD' && {baseRefExplicit: true}),
      allowedPaths: w.allowedPaths,
      verifyCommand: w.verifyCommand,
      ...(w.linkIgnoredDirs?.length && {linkIgnoredDirs: w.linkIgnoredDirs}),
      ...(w.linkIgnoredDirsExplicit && !w.linkIgnoredDirs?.length && {linkIgnoredDirsExplicit: true}),
      wslDistro: w.wslDistro,
      verifyTimeoutSeconds: w.verifyTimeoutSeconds,
      idleTimeoutSeconds: w.idleTimeoutSeconds,
      ...normalizeWorkerContext(w),
      timeoutSeconds: w.timeoutSecondsExplicit ? w.timeoutSeconds : null,
      ...(w.role !== undefined && {role: w.role}),
      ...(w.env !== undefined && {env: w.env}),
      ...(w.checkWhitespace !== undefined && {checkWhitespace: w.checkWhitespace}),
      ...(w.toolIdleTimeoutSeconds !== undefined && {toolIdleTimeoutSeconds: w.toolIdleTimeoutSeconds}),
    })),
  };
  const requestHash = createHash('sha256').update(JSON.stringify(hashPayload), 'utf8').digest('hex');

  return {
    intentKey,
    requestHash,
    ...batchDefaults,
    baseRefExplicit: raw.baseRef !== undefined,
    linkIgnoredDirsExplicit: raw.linkIgnoredDirs !== undefined,
    ...(raw.linkIgnoredDirs !== undefined && {linkIgnoredDirs: batchLinks}),
    ...(batchDistro && {wslDistro: batchDistro}),
    wakeOn,
    workdir: batchWorkdir,
    baseRef: batchBaseRef,
    workers,
  };
}

/**
 * Legacy v1 request hash computation for backward compatibility with pre-existing worker_batches rows
 * created before v2 stable timeout hashing.
 */
export function computeLegacyWorkerBatchHash(
  normalized: NormalizedWorkersBatchRequest,
  storedTimeouts: readonly number[],
): string | null {
  const hasDefaults = (w: NormalizedWorkersBatchRequest | NormalizedWorkerItemRequest) =>
    w.role !== undefined || w.env !== undefined || w.checkWhitespace !== undefined ||
    (w.baseRefExplicit && w.baseRef === 'HEAD') || w.linkIgnoredDirsExplicit;
  if (hasDefaults(normalized) || normalized.workers.some(w => hasDefaults(w) ||
      (w.engineExplicit && w.engine === 'auto') || (w.profileExplicit && w.profile === 'auto') || w.linkIgnoredDirs?.length || w.wslDistro ||
      w.verifyTimeoutSeconds !== undefined || w.idleTimeoutSeconds !== undefined || w.toolIdleTimeoutSeconds !== undefined)) return null;
  if (storedTimeouts.length !== normalized.workers.length) return null;
  const legacyWorkers = normalized.workers.map((w, idx) => ({
    label: w.label,
    goal: w.goal,
    prompt: w.prompt,
    engine: w.engine,
    profile: w.profile,
    model: w.model,
    effort: w.effort,
    workspace: w.workspace,
    workdir: w.workdir,
    baseRef: w.baseRef,
    allowedPaths: w.allowedPaths,
    verifyCommand: w.verifyCommand,
    ...normalizeWorkerContext(w),
    timeoutSeconds: w.timeoutSecondsExplicit ? w.timeoutSeconds : storedTimeouts[idx],
  }));
  const legacyPayload = {
    wakeOn: normalized.wakeOn,
    workdir: normalized.workdir,
    baseRef: normalized.baseRef,
    workers: legacyWorkers,
  };
  return createHash('sha256').update(JSON.stringify(legacyPayload), 'utf8').digest('hex');
}

export function deriveBatchStatus(workers: readonly Pick<WorkerRunRecord, 'status'>[]): {
  status: WorkerBatchStatus;
  total: number;
  completed: number;
  running: number;
  queued: number;
  failed: number;
  cancelled: number;
} {
  let completed = 0;
  let running = 0;
  let queued = 0;
  let stopping = 0;
  let failed = 0;
  let cancelled = 0;

  for (const w of workers) {
    if (w.status === 'completed') completed++;
    else if (w.status === 'running') running++;
    else if (w.status === 'queued') queued++;
    else if (w.status === 'stopping') stopping++;
    else if (w.status === 'cancelled') cancelled++;
    else failed++;
  }

  const total = workers.length;
  let status: WorkerBatchStatus;
  if (running > 0 || queued > 0) {
    status = stopping > 0 && running === 0 && queued === 0 ? 'stopping' : 'running';
  } else if (stopping > 0) {
    status = 'stopping';
  } else if (completed === total) {
    status = 'completed';
  } else if (cancelled === total) {
    status = 'cancelled';
  } else if (completed > 0) {
    status = 'partial';
  } else {
    status = 'failed';
  }

  return {status, total, completed, running: running + stopping, queued, failed, cancelled};
}

export function buildWorkerBatchCardSummary(
  batch: WorkerBatchRecord,
  workers: readonly WorkerRunRecord[],
): WorkerBatchCardSummary {
  const counts = deriveBatchStatus(workers);
  return {
    version: 1,
    batchId: batch.id,
    wakeOn: batch.wakeOn,
    status: batch.status,
    total: counts.total,
    completed: counts.completed,
    running: counts.running,
    queued: counts.queued,
    failed: counts.failed,
    cancelled: counts.cancelled,
    workers: workers.map((w) => ({
      workerId: w.id,
      role: w.role ?? null,
      revision: w.revision ?? null,
      resolvedConfig: w.resolvedConfig ? {
        role: w.resolvedConfig.role,
        wslDistro: w.resolvedConfig.wslDistro,
        checkWhitespace: w.resolvedConfig.checkWhitespace,
        timeoutSeconds: w.resolvedConfig.timeoutSeconds,
        idleTimeoutSeconds: w.resolvedConfig.idleTimeoutSeconds,
        toolIdleTimeoutSeconds: w.resolvedConfig.toolIdleTimeoutSeconds,
        envKeys: w.resolvedConfig.envKeys,
      } : null,
      whitespaceOk: w.whitespaceCheck?.ok ?? null,
      checksSummary: w.checksReport ? summarizeChecksBundleForCard(w.checksReport) : null,
      label: w.label,
      workspace: w.workspaceMode,
      status: w.status,
      engine: w.engine,
      profile: w.profile,
      model: w.model,
      branch: w.branchName,
      commitSha: w.commitSha,
      changedFilesCount: w.changedFiles.length,
      scopeViolationsCount: w.scopeViolations.length,
      verifyOk: w.verifyResult
        ? w.verifyResult.exitCode === 0 &&
          !w.verifyResult.timedOut &&
          !w.verifyResult.aborted &&
          (!w.checksReport ||
            (w.checksReport.schemaError === null &&
              !w.checksReport.hasFailure &&
              w.checksReport.revisionMismatches.length === 0))
        : null,
      summary: w.summary.slice(0, 400),
      errorMessage: w.errorMessage,
      transcriptAttachmentId: w.transcriptAttachmentId,
      startedAt: w.startedAt,
      finishedAt: w.finishedAt,
    })),
    createdAt: batch.createdAt,
    finishedAt: batch.finishedAt,
  };
}
