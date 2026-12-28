import {assertWslAllowed} from './worker-pool-wsl.ts';
import {
  installChecksV1Schema, isSafeCheckText, parseChecksV1Payload, readChecksV1ReportFile, recordTaskCheckReports,
  summarizeChecksBundleForCard, type ValidatedChecksBundleV1,
} from './checks-v1.ts';
import {
  backfillPitfallsFromAuditRuns, backfillPitfallsFromWorkerRuns, ingestPitfalls, installPitfallsInboxSchema,
} from './pitfalls-inbox.ts';
import {resolveInheritedWorkerConfig, type ResolvedWorkerConfigSnapshot} from './worker-pool-defaults.ts';
import {workerScratchBases, trackChildScratch} from './ephemeral-scratch.ts';
import {collectWorkerContext} from './worker-context-delivery.ts';
import fs from 'node:fs';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createHash, randomUUID} from 'node:crypto';
import {execFile, type ChildProcess} from 'node:child_process';
import {promisify} from 'node:util';
import {applyNonInteractiveGitEnv, type Config} from './config.ts';
import type {Store} from './store.ts';
import {dataLimits} from './data-limits.ts';
import {receiveAttachment} from './attachment-storage.ts';
import {contentDatabasePath} from './storage-objects.ts';
import {sqliteStorageWritesEnabled} from './content-storage.ts';
import type {WorkspaceMail} from './workspace-mail.ts';
import type {OwnerTasks} from './owner-tasks.ts';
import type {Capacity} from './capacity.ts';
import type {Conversation, Engine, Message, Profile} from './types.ts';
import {registerDrainChild, type DrainChild, type DrainMember} from './service-lifecycle.ts';
import {WINDOWS_TASKKILL_TIMEOUT_MS, WINDOWS_TREE_KILL_TIMEOUT_MS} from './process-lifecycle.ts';
import {isLaneEffectivelyStopped, isProjectStoppedInDb} from './owner-stop-store.ts';
import {resolveAuditWorkdir} from './sidecar-audit-context.ts';
import {computeFallbackStopRevision} from './sidecar-audit-stop-guard.ts';
import {
  latestOwnerInstructionId,
  validateManualSelfContinue,
  type SelfContinueReceipt,
} from './manual-self-continue.ts';
import {isApplicationOrEffectUnknownHold, SYSTEM_SENDER_WORKERS} from './system-facts.ts';
import {activeConversationSummaries, activeWorkerBatches} from './worker-pool-active.ts';
import {assertNoReparseInChain, isWithinStorageRoot} from './storage-routing.ts';
import {
  buildWorkerBatchCardSummary,
  DEFAULT_WORKER_TIMEOUT_SECONDS,
  deriveBatchStatus,
  installWorkerPoolSchema,
  isTerminalWorkerStatus,
  computeLegacyWorkerBatchHash,
  MAX_WORKER_TRANSCRIPT_BYTES,
  assertLinksAllowed,
  normalizeStartWorkersRequest,
  redactWorkerSecrets,
  parseWorkerReport,
  type ActiveWorkerPoolSummary,
  type NormalizedWorkerItemRequest,
  type NormalizedWorkersBatchRequest,
  type StartWorkerItemRequest,
  type StartWorkersBatchRequest,
  type WorkerBatchCardSummary,
  type WorkerBatchRecord,
  type WorkerBatchStatus,
  type WorkerLiveTelemetry,
  type WorkerRevisionVerification,
  type WorkerRunRecord,
  type WorkerRunStatus,
  type WorkerVerifyResult,
  type WorkerWakeState,
  type WorkerWorkspaceMode,
} from './worker-pool-schema.ts';
import {
  getSpawnJitterRange,
  getWorkerPoolConfig,
  ProfileSpawnJitterGate,
  selectWorkerTarget,
  validateWorkerPoolRequestEligibility,
  type ResolvedWorkerTarget,
} from './worker-pool-scheduler.ts';
import {
  commitVerifiedWorktreeChanges,
  createReadOnlyDetachedWorktree,
  createWorkerWorktree,
  inspectWorktreeChanges,
  killWorkerProcessTree,
  pruneGitWorktrees,
  removeWorkerWorktree,
  resolveGitBaseCommit,
  resolveGitRepoRoot,
  runHostWhitespaceCheck,
  runWorkerVerifyCommand,
  verifyReadOnlyWorktreeIntegrity,
  type HostWhitespaceCheckResult,
  type RemoveWorkerWorktreeResult,
} from './worker-pool-git.ts';
import {
  attachWorktreeIgnoredDirLinks,
  detachWorktreeIgnoredDirLinks,
  verifyWorktreeIgnoredDirLinks,
  type WorktreeLinks,
} from './worker-pool-links.ts';
import {
  buildIsolatedWorkerEnv,
  createDefaultWorkerExecutor,
  resolveWorkerPoolScratchBase,
  type WorkerEngineExecInput,
  type WorkerEngineExecutor,
} from './worker-pool-exec.ts';

export interface WorkerCallerTurnContext {
  inputId: string;
  nativeTurnId: string;
  taskId: string;
  agentRef?: unknown;
  getCurrentAgent?: () => unknown;
  isLaneChanging?: () => boolean;
}

export interface WorkerPoolDeps {
  cfg: Config;
  store: Store;
  workspaceMail: WorkspaceMail;
  ownerTasks: OwnerTasks;
  capacity?: Capacity;
  allProfiles: () => Profile[];
  isLaneStopped: (c: Conversation) => boolean;
  isProjectStopped: (c: Pick<Conversation, 'id' | 'project'>) => boolean;
  hasPendingRequests?: (conversationId: string) => boolean;
  hasOtherActiveChildren?: (conversationId: string, taskId?: string) => boolean;
  stopRevision?: (c: Conversation) => string | null;
  notify: (id: string, list?: boolean, catalog?: boolean) => void;
  notifyTelemetry?: (conversationId: string) => void;
  event: (id: string, type: string, title: string, value?: any) => void;
  triggerPump: (conversationId: string) => void;
  platform?: NodeJS.Platform;
  execWorker?: WorkerEngineExecutor;
  verifyRunner?: typeof runWorkerVerifyCommand;
  resolveGitRepoRoot?: typeof resolveGitRepoRoot;
  createReadOnlyWorktree?: typeof createReadOnlyDetachedWorktree;
  verifyReadOnlyIntegrity?: typeof verifyReadOnlyWorktreeIntegrity;
  hostWhitespaceCheck?: typeof runHostWhitespaceCheck;
  createWorktree?: typeof createWorkerWorktree;
  removeWorktree?: typeof removeWorkerWorktree;
  timeoutMs?: number;
  cancelAwaitTimeoutMs?: number;
}

interface ActiveWorkerRuntime {
  readOnlyCheckout?: ReturnType<typeof createReadOnlyDetachedWorktree>;
  telemetry: WorkerLiveTelemetry | null;
  lastTelemetryNotifyAt: number;
  workerId: string;
  batchId: string;
  conversationId: string;
  profileId: string;
  repoRoot: string | null;
  worktreePath: string | null;
  branchName: string | null;
  branchCreatedByRun: boolean;
  ownedBranchShas: string[];
  baseSha: string | null;
  scratchRoot: string;
  wsl: boolean;
  controller: AbortController;
  child: ChildProcess | null;
  drainChild: DrainChild | null;
  cancelReason: string | null;
  promise: Promise<void>;
}

interface PreparedWorkerItem {
  baseWorkdir: string;
  readOnlySubdir: string;
  repoRoot: string | null;
  baseSha: string | null;
  revision: WorkerRevisionVerification | null;
  resolvedConfig: ResolvedWorkerConfigSnapshot;
  resolvedEnv: Record<string, string>;
  normalized: Omit<NormalizedWorkerItemRequest, 'env'>;
  contextEngines?: ReadonlySet<Engine>;
}

interface QueuedWorkerItem extends PreparedWorkerItem {
  projectId: string;
  workerId: string;
  batchId: string;
  conversationId: string;
  taskId: string;
  stopRevision: string | null;
  branchName: string | null;
}

interface PendingWorkerFinalization {
  projectId: string;
  label: string;
  workerId: string;
  batchId: string;
  conversationId: string;
  taskId: string | null;
  repoRoot: string | null;
  branchName: string | null;
  ownedBranchToCleanup: string | null;
  branchCreatedByRun: boolean;
  ownedBranchShas: string[];
  status: WorkerRunStatus;
  effectiveBranch: string | null;
  commitSha: string | null;
  changedFiles: string[];
  scopeViolations: string[];
  diffStat: string;
  verifyResult: WorkerVerifyResult | null;
  checksReport: ValidatedChecksBundleV1 | null;
  checksExpectedHeadSha: string | null;
  revision: WorkerRevisionVerification | null;
  whitespaceCheck: HostWhitespaceCheckResult | null;
  summary: string;
  learnedPitfalls: string[];
  errorMessage: string | null;
  transcriptAttachmentId: string | null;
  finishedAt: string;
  attempts: number;
  exhaustedLogged: boolean;
}

const MAX_FINALIZATION_RECOVERY_ATTEMPTS = 20;
const TELEMETRY_NOTIFY_INTERVAL_MS = 2500;

function deterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 32).split('');
  hex[12] = '4';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

function rowToBatch(row: any): WorkerBatchRecord {
  let notifiedWorkerIds: string[] = [];
  try {
    const parsed = JSON.parse(row.notified_worker_ids_json || '[]');
    if (Array.isArray(parsed)) notifiedWorkerIds = parsed.map(String);
  } catch {}
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    projectId: String(row.project_id),
    taskId: row.task_id ?? null,
    ownerInputId: row.owner_input_id ?? null,
    intentKey: String(row.intent_key),
    requestHash: String(row.request_hash),
    wakeOn: row.wake_on === 'each' ? 'each' : 'all',
    status: row.status as WorkerBatchStatus,
    stopRevision: row.stop_revision ?? null,
    cardMessageId: row.card_message_id ?? null,
    wakeState: (row.wake_state || 'none') as WorkerWakeState,
    notifiedWorkerIds,
    totalCount: Number(row.total_count || 0),
    completedCount: Number(row.completed_count || 0),
    failedCount: Number(row.failed_count || 0),
    createdAt: String(row.created_at),
    finishedAt: row.finished_at ?? null,
  };
}

function rowToWorker(row: any): WorkerRunRecord {
  const parseArr = (raw: unknown): string[] => {
    try {
      const p = JSON.parse(String(raw || '[]'));
      return Array.isArray(p) ? p.map(String) : [];
    } catch {
      return [];
    }
  };
  const parseResult = <T>(raw: string | null): T | null => {
    try {
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };
  const resolvedConfig = parseResult<ResolvedWorkerConfigSnapshot>(row.resolved_config_json);
  let request: StartWorkerItemRequest = {goal: ''};
  try {
    request = JSON.parse(row.request_json);
  } catch {}
  return {
    id: String(row.id),
    batchId: String(row.batch_id),
    conversationId: String(row.conversation_id),
    projectId: String(row.project_id),
    taskId: row.task_id ?? null,
    label: String(row.label),
    workspaceMode: row.workspace_mode === 'read_only' ? 'read_only' : 'worktree',
    baseWorkdir: String(row.base_workdir),
    worktreePath: row.worktree_path ?? null,
    branchName: row.branch_name ?? null,
    baseRef: row.base_ref ?? null,
    commitSha: row.commit_sha ?? null,
    engine: (row.engine ?? null) as Engine | null,
    profile: row.profile ?? null,
    model: row.model ?? null,
    effort: String(row.effort || ''),
    status: row.status as WorkerRunStatus,
    allowedPaths: parseArr(row.allowed_paths_json),
    changedFiles: parseArr(row.changed_files_json),
    scopeViolations: parseArr(row.scope_violations_json),
    diffStat: String(row.diff_stat || ''),
    verifyCommand: row.verify_command ?? null,
    verifyResult: parseResult<WorkerVerifyResult>(row.verify_result_json),
    checksReport: parseResult<ValidatedChecksBundleV1>(row.checks_report_json),
    role: resolvedConfig?.role ?? null,
    resolvedConfig,
    revision: parseResult<WorkerRevisionVerification>(row.revision_json),
    whitespaceCheck: parseResult<HostWhitespaceCheckResult>(row.whitespace_check_json),
    summary: String(row.summary || ''),
    learnedPitfalls: JSON.parse(String(row.learned_pitfalls_json || '[]')),
    errorMessage: row.error_message ?? null,
    transcriptAttachmentId: row.transcript_attachment_id ?? null,
    request,
    createdAt: String(row.created_at),
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
  };
}

function cardFallbackText(card: WorkerBatchCardSummary): string {
  return `Worker batch (${card.completed}/${card.total} completed, status=${card.status})`;
}

// The original repo-root resolver also reports WORKER_GIT_REPO_REQUIRED for
// execution failures and bare repos. Only an explicit Git negative is safe.
async function confirmNonGitWorkdir(cwd: string) {
  try {
    await promisify(execFile)('git', ['rev-parse', '--git-dir'], {
      cwd, windowsHide: true, timeout: 10_000, encoding: 'utf8',
      env: applyNonInteractiveGitEnv({...process.env, LC_ALL: 'C'}),
    });
  } catch (error: any) {
    const diagnostic = error?.stderr?.trim();
    if (error?.code === 128 && !error.killed && (
      diagnostic === 'fatal: not a git repository (or any of the parent directories): .git' ||
      /^fatal: not a git repository \(or any parent up to mount point .+\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/.test(diagnostic)
    )) return;
  }
  throw Object.assign(new Error('Could not confirm a non-Git working directory.'),
    {status: 500, code: 'WORKER_GIT_DETECTION_FAILED'});
}

function readOnlyCheckoutCwd(worktreePath: string | null, subdir: string, resolvedSha: string): string {
  try {
    if (worktreePath) {
      const root = fs.realpathSync(worktreePath);
      const targetCwd = subdir ? path.resolve(worktreePath, subdir) : worktreePath;
      if (isWithinStorageRoot(root, targetCwd)) {
        assertNoReparseInChain(targetCwd);
        if (fs.lstatSync(targetCwd).isDirectory() && isWithinStorageRoot(root, fs.realpathSync(targetCwd))) return targetCwd;
      }
    }
  } catch { /* Never pass filesystem diagnostics with host paths to the worker record. */ }
  throw new Error(`Requested read-only working directory does not exist at revision ${resolvedSha}.`);
}

// Workers and verification tools can echo their environment in otherwise ordinary diagnostics.
function workerOutputRedactor(env: Record<string, string>) {
  const values = [...new Set(Object.values(env).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!values.length) return (text: string) => text;
  const pattern = new RegExp(values.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  return (text: string) => text.replace(pattern, '[REDACTED]');
}

// Scrub producer text before either SQLite projection. Never substitute into
// serialized JSON, where a short environment value could change a SHA or verdict.
function redactCheckDiagnostics(bundle: ValidatedChecksBundleV1, redactEnv: (value: string) => string): ValidatedChecksBundleV1 {
  const exposed = (value: string) => redactEnv(value) !== value;
  if (bundle.schemaError) {
    bundle.schemaError = isSafeCheckText(bundle.schemaError) ? redactEnv(bundle.schemaError) : 'Cannot read report file';
  }
  for (const check of bundle.checks) {
    // Rewriting identifiers can merge checks or invalidate revisionMismatches.
    if (exposed(check.checkId) || check.metrics.some(m => exposed(m.name) || (m.unit && exposed(m.unit))) ||
        check.artifactRefs?.some(ref => exposed(ref.label) || exposed(ref.path))) {
      return {
        version: 1, checks: [], revisionVerified: false, revisionMismatches: [],
        schemaError: 'Report exposed protected environment value', hasFailure: true,
      };
    }
    check.summary = redactEnv(check.summary);
  }
  return bundle;
}

function buildWorkerPrompt(item: NormalizedWorkerItemRequest, workspaceMode: WorkerWorkspaceMode): string {
  const lines = [
    `You are an ephemeral Cohavero development worker (label: ${item.label}).`,
    `Mode: ${workspaceMode === 'worktree' ? 'isolated git worktree (workspace-write)' : 'read-only analysis'}.`,
    '',
    'Goal:',
    item.goal,
  ];
  if (item.linkIgnoredDirs?.length) {
    lines.push(`Linked dependencies are read-only: ${item.linkIgnoredDirs.join(', ')}. Do not install packages, change their contents or replace these links.`);
  }
  if (item.wslDistro) lines.push('Run Linux commands in WSL. Put temporary build products in $TMPDIR.');
  if (item.prompt) {
    lines.push('', 'Additional instructions:', item.prompt);
  }
  if (item.allowedPaths.length > 0) {
    lines.push(
      '',
      'Strict allowedPaths policy (server-enforced fail-closed after completion):',
      'You may ONLY create, edit, or delete files matching these repository-relative patterns:',
      ...item.allowedPaths.map((p) => `- ${p}`),
      'Any change outside allowedPaths will reject the entire worker result.',
    );
  }
  if (item.verifyCommand) {
    lines.push(
      '',
      `Post-run verification command (will be executed automatically by the server): ${item.verifyCommand}`,
    );
  }
  lines.push(
    '',
    'Rules:',
    '- Work strictly inside your current working directory. Do not leave unrelated temp files in the repository.',
    '- Do not push to git remotes, do not run long background daemons, and do not modify files outside your assigned scope.',
    '- End with a concise plain-text summary of what you changed and checked.',
    '- Optionally append ## Learned Pitfalls with up to 3 short bullets.',
    '- Never include credentials, tokens or personal paths. Do not write to the Vault.',
  );
  return lines.join('\n');
}

function serializePublicWorker(w: WorkerRunRecord) {
  return {
    workerId: w.id,
    batchId: w.batchId,
    label: w.label,
    role: w.role ?? null,
    revision: w.revision ?? null,
    resolvedConfig: w.resolvedConfig ?? null,
    whitespaceCheck: w.whitespaceCheck ?? null,
    workspace: w.workspaceMode,
    status: w.status,
    engine: w.engine,
    profile: w.profile,
    model: w.model,
    effort: w.effort,
    branch: w.branchName,
    baseRef: w.baseRef,
    commitSha: w.commitSha,
    diffStat: w.diffStat,
    changedFiles: w.changedFiles,
    scopeViolations: w.scopeViolations,
    verifyCommand: w.verifyCommand,
    checksReport: w.checksReport ?? null,
    verifyResult: w.verifyResult
      ? {
          command: w.verifyResult.command,
          exitCode: w.verifyResult.exitCode,
          timedOut: w.verifyResult.timedOut,
          aborted: w.verifyResult.aborted,
          durationMs: w.verifyResult.durationMs,
          stdout: w.verifyResult.stdout.slice(0, 4000),
          stderr: w.verifyResult.stderr.slice(0, 4000),
        }
      : null,
    summary: w.summary,
    ...(w.learnedPitfalls?.length ? {learnedPitfalls: w.learnedPitfalls} : {}),
    errorMessage: w.errorMessage,
    transcriptAttachmentId: w.transcriptAttachmentId,
    createdAt: w.createdAt,
    startedAt: w.startedAt,
    finishedAt: w.finishedAt,
  };
}

function checksSummaryLine(report: ValidatedChecksBundleV1) {
  if (report.schemaError !== null) return 'checks: schema error: ' + report.schemaError;
  const {passed, warned, failed, skipped, revisionVerified} = summarizeChecksBundleForCard(report);
  return `checks: ${passed} passed, ${warned} warned, ${failed} failed, ${skipped} skipped (revisionVerified=${revisionVerified})`;
}

function buildWakeText(batch: WorkerBatchRecord, workers: readonly WorkerRunRecord[], singleWorker?: WorkerRunRecord): string {
  const counts = deriveBatchStatus(workers);
  const header = singleWorker
    ? `Worker "${singleWorker.label}" finished in batch ${batch.id} (${counts.completed}/${counts.total} completed, batch status=${batch.status}).`
    : `Worker batch ${batch.id} finished (${counts.completed}/${counts.total} completed, ${counts.failed} failed, ${counts.cancelled} cancelled, status=${batch.status}).`;

  const targets = singleWorker ? [singleWorker] : workers;
  const lines: string[] = [header, ''];
  for (const w of targets) {
    const profilePart = [w.engine, w.profile, w.model].filter(Boolean).join('/');
    lines.push(
      `- [${w.status}] ${w.label} (workerId=${w.id}${profilePart ? `, ${profilePart}` : ''})`,
      ...(w.role ? [`  role: ${w.role}`] : []),
      ...(w.revision ? [`  revision: ${w.revision.requestedRef} -> ${w.revision.resolvedSha} (verified=${w.revision.verified})`] : []),
      ...(w.whitespaceCheck ? [`  host whitespace: ${w.whitespaceCheck.ok ? 'passed' : 'failed'} (${w.whitespaceCheck.durationMs}ms)`] : []),
      ...(w.branchName ? [`  branch: ${w.branchName}${w.commitSha ? ` (${w.commitSha.slice(0, 12)})` : ''}`] : []),
      ...(w.changedFiles.length ? [`  changedFiles (${w.changedFiles.length}): ${w.changedFiles.slice(0, 20).join(', ')}`] : []),
      ...(w.scopeViolations.length ? [`  scopeViolations: ${w.scopeViolations.join(', ')}`] : []),
      ...(w.verifyResult
        ? [
            `  verify: exitCode=${w.verifyResult.exitCode ?? 'null'}${w.verifyResult.timedOut ? ' (timeout)' : ''} (${w.verifyResult.durationMs}ms)`,
          ]
        : []),
      ...(w.checksReport ? ['  ' + checksSummaryLine(w.checksReport)] : []),
      ...(w.diffStat ? [`  diffStat: ${w.diffStat.replace(/\s+/g, ' ').slice(0, 400)}`] : []),
      ...(w.learnedPitfalls ?? []).slice(0, 3).map(p => '  pitfall: ' + redactWorkerSecrets(p).slice(0, 180)),
      ...(w.summary ? [`  summary: ${w.summary.slice(0, 600)}`] : []),
      ...(w.errorMessage ? [`  error: ${w.errorMessage}`] : []),
      ...(w.transcriptAttachmentId ? [`  transcriptAttachmentId: ${w.transcriptAttachmentId}`] : []),
    );
  }

  lines.push(
    '',
    'Structured JSON:',
    '```json',
    JSON.stringify(
      {
        batchId: batch.id,
        status: batch.status,
        wakeOn: batch.wakeOn,
        counts: {
          total: counts.total,
          completed: counts.completed,
          running: counts.running,
          queued: counts.queued,
          failed: counts.failed,
          cancelled: counts.cancelled,
        },
        workers: targets.map(serializePublicWorker),
      },
      null,
      2,
    ),
    '```',
  );
  return redactWorkerSecrets(lines.join('\n'));
}

export class WorkerPoolService {
  private readonly active = new Map<string, ActiveWorkerRuntime>();
  private readonly activeByProfile = new Map<string, number>();
  private readonly queue: QueuedWorkerItem[] = [];
  private readonly pendingFinalizations = new Map<string, PendingWorkerFinalization>();
  private readonly explicitCancelReasons = new Map<string, {mode: 'batch' | 'worker'; reason: string}>();
  private readonly jitterGate = new ProfileSpawnJitterGate();
  private readonly execWorker: WorkerEngineExecutor;
  private readonly verifyRunner: typeof runWorkerVerifyCommand;
  private readonly createWorktreeFn: typeof createWorkerWorktree;
  private readonly removeWorktreeFn: typeof removeWorkerWorktree;
  private readonly explicitTimeoutMs?: number;
  private readonly cancelAwaitTimeoutMs: number;
  private shuttingDown = false;

  constructor(private readonly deps: WorkerPoolDeps) {
    installWorkerPoolSchema(deps.store.db);
    installChecksV1Schema(deps.store.db);
    installPitfallsInboxSchema(deps.store.db);
    this.execWorker = deps.execWorker ?? createDefaultWorkerExecutor(deps.cfg);
    this.verifyRunner = deps.verifyRunner ?? runWorkerVerifyCommand;
    this.createWorktreeFn = deps.createWorktree ?? createWorkerWorktree;
    this.removeWorktreeFn = deps.removeWorktree ?? removeWorkerWorktree;
    this.explicitTimeoutMs = deps.timeoutMs;
    this.cancelAwaitTimeoutMs = deps.cancelAwaitTimeoutMs ?? 4000;
  }

  private getStopRevision(c: Conversation): string | null {
    if (this.deps.stopRevision) {
      try {
        return this.deps.stopRevision(c);
      } catch {
        return null;
      }
    }
    return computeFallbackStopRevision(this.deps.store, c);
  }

  private isConversationStopped(chat: Conversation): boolean {
    const projectStopped =
      this.deps.isProjectStopped(chat) ||
      isProjectStoppedInDb(this.deps.store.db, chat.project || `personal:${chat.id}`);
    const laneStopped =
      this.deps.isLaneStopped(chat) ||
      isLaneEffectivelyStopped(this.deps.store.db, chat) ||
      Boolean(chat.ownerStop?.stopped) ||
      chat.status === 'paused_by_owner';
    return laneStopped || projectStopped;
  }

  private verifyCallerTurnMatches(conversationId: string, callerTurn: WorkerCallerTurnContext): void {
    const chat = this.deps.store.get(conversationId);
    if (chat.status !== 'running' || callerTurn.isLaneChanging?.()) {
      throw Object.assign(
        new Error('Caller chat is no longer running before worker batch was committed'),
        {status: 409, code: 'STALE_CALLER_TURN'},
      );
    }
    const activeInput = this.deps.store.activeInput(conversationId);
    if (
      !activeInput ||
      activeInput.workId ||
      activeInput.id !== callerTurn.inputId ||
      !['sending', 'accepted'].includes(activeInput.status) ||
      activeInput.nativeTurnId !== callerTurn.nativeTurnId ||
      activeInput.taskId !== callerTurn.taskId
    ) {
      throw Object.assign(
        new Error('Caller task turn changed before worker batch was committed'),
        {status: 409, code: 'STALE_CALLER_TURN'},
      );
    }
    if (callerTurn.getCurrentAgent) {
      const curAgent = callerTurn.getCurrentAgent();
      if (!curAgent || (curAgent as any).closed || (callerTurn.agentRef && curAgent !== callerTurn.agentRef)) {
        throw Object.assign(
          new Error('Caller agent instance is unavailable or changed before worker batch was committed'),
          {status: 409, code: 'STALE_CALLER_TURN'},
        );
      }
    } else if (callerTurn.agentRef && (callerTurn.agentRef as any).closed) {
      throw Object.assign(
        new Error('Caller agent instance closed before worker batch was committed'),
        {status: 409, code: 'STALE_CALLER_TURN'},
      );
    }
  }

  private isWorkerItemTaskOrStopStale(
    item: Pick<QueuedWorkerItem, 'conversationId' | 'taskId' | 'stopRevision'>,
  ): boolean {
    const chat = this.deps.store.get(item.conversationId);
    const curStopRev = this.getStopRevision(chat);
    const activeTask = this.deps.ownerTasks.current(item.conversationId);
    return (
      this.isConversationStopped(chat) ||
      (item.stopRevision !== null && (!curStopRev || curStopRev !== item.stopRevision)) ||
      chat.activeTaskId !== item.taskId ||
      !activeTask ||
      activeTask.id !== item.taskId ||
      ['completed', 'cancelled'].includes(activeTask.status)
    );
  }

  private recordBranchCleanupResult(
    conversationId: string,
    workerId: string,
    batchId: string,
    result: RemoveWorkerWorktreeResult | void,
  ): void {
    if (!result || !result.branchMismatch) return;
    try {
      this.deps.event(
        conversationId,
        'workers',
        'Skipped worker branch deletion due to SHA mismatch',
        {
          workerId,
          batchId,
          branchName: result.branchMismatch.branchName,
          currentSha: result.branchMismatch.currentSha,
        },
      );
    } catch {}
  }

  /**
   * True whenever live worker processes, queued launches, or uncommitted terminal states exist
   * (used by `/internal/shutdown` busy check; distinct from `hasActiveForConversation`).
   */
  hasActiveWorkers(): boolean {
    return this.active.size > 0 || this.queue.length > 0 || this.pendingFinalizations.size > 0;
  }

  /**
   * True whenever a task still has active workers, pending finalizations, durable undelivered
   * `wake_state='pending'` obligations, or an unconsumed admissible `worker_resume` message in the
   * queue (P1-01: prevents fast waves from racing with `report_task(waiting_children)`).
   */
  hasActiveForConversation(conversationId: string, taskId?: string): boolean {
    for (const run of this.active.values()) {
      if (run.conversationId !== conversationId) continue;
      if (!taskId) return true;
      const b = this.getBatch(run.batchId, conversationId);
      if (b?.taskId === taskId) return true;
    }
    for (const q of this.queue) {
      if (q.conversationId !== conversationId) continue;
      if (!taskId || q.taskId === taskId) return true;
    }
    for (const pf of this.pendingFinalizations.values()) {
      if (pf.conversationId !== conversationId) continue;
      if (!taskId || pf.taskId === taskId) return true;
    }
    // Count durable undelivered wake obligations (wake_state = 'pending')
    try {
      const pendingWakeRow = taskId
        ? this.deps.store.db
            .prepare(
              "SELECT 1 FROM worker_batches WHERE conversation_id = ? AND task_id = ? AND wake_state = 'pending' LIMIT 1",
            )
            .get(conversationId, taskId)
        : this.deps.store.db
            .prepare(
              "SELECT 1 FROM worker_batches WHERE conversation_id = ? AND task_id IS NOT NULL AND wake_state = 'pending' LIMIT 1",
            )
            .get(conversationId);
      if (pendingWakeRow) return true;
    } catch {}
    // Count already-queued, unconsumed, admissible worker_resume wakes for this task (P1-01)
    try {
      const queued = this.deps.store.queuedMessages(conversationId);
      for (const m of queued) {
        if (m.selfContinue?.kind !== 'worker_resume') continue;
        if (!m.selfContinue.taskId) continue;
        if (taskId && m.selfContinue.taskId !== taskId) continue;
        if (validateManualSelfContinue(this.deps.store, this.deps.workspaceMail, m, this.deps.isProjectStopped)) {
          return true;
        }
      }
    } catch {}
    return false;
  }

  activeSummaryForConversation(conversationId: string): ActiveWorkerPoolSummary | null {
    return activeConversationSummaries(this.deps.store.db, conversationId).get(conversationId) ?? null;
  }

  activeSummaries() {
    return activeConversationSummaries(this.deps.store.db);
  }

  activeBatches(projects: ReadonlyMap<string, string>) {
    const telemetry = new Map<string, WorkerLiveTelemetry>();
    for (const [id, run] of this.active) {
      if (run.telemetry) telemetry.set(id, run.telemetry);
    }
    return activeWorkerBatches(this.deps.store.db, projects, telemetry);
  }

  overlayLiveTelemetryOnMessages(messages: readonly Message[]): Message[] {
    if (this.active.size === 0) return messages as Message[];
    return messages.map(message => {
      const batch = message.workerBatch;
      if (!batch || (batch.status !== 'running' && batch.status !== 'stopping')) return message;
      const workers = batch.workers.map(worker =>
        worker.status === 'running' || worker.status === 'stopping'
          ? {...worker, telemetry: this.active.get(worker.workerId)?.telemetry ?? null}
          : worker);
      return {...message, workerBatch: {...batch, workers}};
    });
  }

  activeFingerprint(): string {
    if (this.active.size === 0 && this.queue.length === 0 && this.pendingFinalizations.size === 0) return 'wp0';
    const runningParts = Array.from(this.active.values())
      .map((r) => `${r.batchId}:${r.workerId}:${r.cancelReason ? 's' : 'r'}`)
      .sort();
    const queuedParts = this.queue.map((q) => `${q.batchId}:${q.workerId}:q`).sort();
    const finParts = Array.from(this.pendingFinalizations.keys()).sort();
    return `wp:${runningParts.join(',')}|${queuedParts.join(',')}|${finParts.join(',')}`;
  }

  getRuntimeStats(): {
    activeGlobalCount: number;
    queuedCount: number;
    pendingFinalizationsCount: number;
    activeByProfile: Record<string, number>;
    shuttingDown: boolean;
  } {
    const activeByProfile: Record<string, number> = {};
    for (const [profileId, count] of this.activeByProfile.entries()) {
      if (count > 0) activeByProfile[profileId] = count;
    }
    return {
      activeGlobalCount: this.active.size,
      queuedCount: this.queue.length,
      pendingFinalizationsCount: this.pendingFinalizations.size,
      activeByProfile,
      shuttingDown: this.shuttingDown,
    };
  }

  /**
   * Applies live workerPool configuration changes immediately without restarting the manager.
   * Already-running workers finish naturally; queued workers immediately launch if capacity or
   * allowlist opened up, or fail cleanly if the pool or target profile was disabled.
   * Never throws on transient profile discovery failures so committed settings are accurately reported.
   */
  applyConfigChanged(): {drained: boolean; warning: string | null} {
    if (this.shuttingDown) return {drained: false, warning: null};
    if (this.queue.length === 0) return {drained: true, warning: null};
    try {
      return this.drainQueue();
    } catch (err: any) {
      return {
        drained: false,
        warning: redactWorkerSecrets(String(err?.message || err)).slice(0, 300),
      };
    }
  }

  drainMembers(): DrainMember[] {
    const members: DrainMember[] = [];
    for (const run of this.active.values()) {
      const child = run.child;
      if (!child || child.exitCode !== null || child.signalCode !== null) continue;
      if (!run.drainChild || run.drainChild.child !== child) {
        throw Error('Native drain registration is not confirmed for worker pool process');
      }
      members.push({
        kind: 'worker_pool',
        id: run.workerId,
        owner: run,
        registration: run.drainChild,
      });
    }
    return members;
  }

  getBatch(batchId: string, conversationId?: string): WorkerBatchRecord | null {
    const row = conversationId
      ? this.deps.store.db
          .prepare('SELECT * FROM worker_batches WHERE id = ? AND conversation_id = ?')
          .get(batchId, conversationId)
      : this.deps.store.db.prepare('SELECT * FROM worker_batches WHERE id = ?').get(batchId);
    return row ? rowToBatch(row) : null;
  }

  getWorker(workerId: string, conversationId?: string): WorkerRunRecord | null {
    const row = conversationId
      ? this.deps.store.db
          .prepare('SELECT * FROM worker_runs WHERE id = ? AND conversation_id = ?')
          .get(workerId, conversationId)
      : this.deps.store.db.prepare('SELECT * FROM worker_runs WHERE id = ?').get(workerId);
    return row ? rowToWorker(row) : null;
  }

  listWorkersForBatch(batchId: string): WorkerRunRecord[] {
    const rows = this.deps.store.db
      .prepare('SELECT * FROM worker_runs WHERE batch_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(batchId);
    return rows.map(rowToWorker);
  }

  listBatchesForConversation(
    conversationId: string,
    limit = 20,
  ): Array<{batch: WorkerBatchRecord; workers: WorkerRunRecord[]}> {
    const rows = this.deps.store.db
      .prepare('SELECT * FROM worker_batches WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(conversationId, Math.max(1, Math.min(100, limit)));
    return rows.map((r) => {
      const batch = rowToBatch(r);
      return {batch, workers: this.listWorkersForBatch(batch.id)};
    });
  }

  private assertDuplicateBatchMatches(
    existing: WorkerBatchRecord,
    expectedTaskId: string,
    normalized: NormalizedWorkersBatchRequest,
  ): void {
    // P1-05: A key from an earlier task must NEVER return a duplicate for a newer task in the same chat.
    if (existing.taskId !== expectedTaskId) {
      throw Object.assign(
        new Error(
          `Worker batch key "${normalized.intentKey}" already belongs to a different task (${existing.taskId || 'none'}). Use a new key for this task.`,
        ),
        {status: 409, code: 'WORKER_BATCH_KEY_TASK_MISMATCH'},
      );
    }
    if (existing.requestHash === normalized.requestHash) {
      return;
    }
    // Backward compatibility for pre-v2 batches stored before stable omitted-timeout hashing
    const existingWorkers = this.listWorkersForBatch(existing.id);
    const storedTimeouts = existingWorkers.map((w) => Number(w.request?.timeoutSeconds));
    if (storedTimeouts.length === normalized.workers.length && storedTimeouts.every((n) => Number.isSafeInteger(n) && n > 0)) {
      const legacyHash = computeLegacyWorkerBatchHash(normalized, storedTimeouts);
      if (legacyHash && existing.requestHash === legacyHash) {
        return;
      }
    }
    throw Object.assign(
      new Error(`Worker batch key "${normalized.intentKey}" already exists with a different payload.`),
      {status: 409, code: 'WORKER_BATCH_CONFLICT'},
    );
  }

  async startBatch(params: {
    conversationId: string;
    request: StartWorkersBatchRequest;
    callerTurn?: WorkerCallerTurnContext;
  }): Promise<{batch: WorkerBatchRecord; workers: WorkerRunRecord[]; duplicate: boolean}> {
    if (this.shuttingDown) {
      throw Object.assign(new Error('Manager is shutting down; cannot start workers.'), {
        status: 503,
        code: 'MANAGER_SHUTTING_DOWN',
      });
    }

    const poolCfg = getWorkerPoolConfig(this.deps.cfg);
    if (!poolCfg) {
      throw Object.assign(new Error('Worker pool is disabled in config.json (workerPool.enabled is false or missing).'), {
        status: 409,
        code: 'WORKER_POOL_DISABLED',
      });
    }

    // Fail closed if strict storage routing is broken
    resolveWorkerPoolScratchBase(this.deps.cfg);

    const normalized = normalizeStartWorkersRequest(
      params.request,
      poolCfg.defaultTimeoutSeconds ?? DEFAULT_WORKER_TIMEOUT_SECONDS,
    );

    const checkWsl = (distro: string) => assertWslAllowed(poolCfg, distro, this.deps.platform);
    assertLinksAllowed(normalized.linkIgnoredDirs, poolCfg.allowedWorktreeLinkDirs, this.deps.platform);
    if (normalized.wslDistro) checkWsl(normalized.wslDistro);
    for (const worker of normalized.workers) {
      assertLinksAllowed(worker.linkIgnoredDirs, poolCfg.allowedWorktreeLinkDirs, this.deps.platform);
      if (worker.wslDistro) checkWsl(worker.wslDistro);
    }

    const chat = this.deps.store.get(params.conversationId);
    if (this.isConversationStopped(chat)) {
      throw Object.assign(new Error('Cannot start workers while the chat or project is stopped by owner.'), {
        status: 409,
        code: 'STOPPED',
      });
    }

    const activeTask = this.deps.ownerTasks.current(chat.id);
    if (!activeTask || ['completed', 'cancelled'].includes(activeTask.status) || activeTask.id !== chat.activeTaskId) {
      throw Object.assign(new Error('start_workers requires an active owner task in this chat.'), {
        status: 409,
        code: 'NO_ACTIVE_TASK',
      });
    }
    if (params.callerTurn) {
      if (params.callerTurn.taskId !== activeTask.id) {
        throw Object.assign(new Error('Caller task changed before worker batch started'), {
          status: 409,
          code: 'STALE_CALLER_TURN',
        });
      }
      this.verifyCallerTurnMatches(chat.id, params.callerTurn);
    }

    const initialTaskId = activeTask.id;

    // P1-05: Check explicit idempotency key with taskId + payload verification BEFORE workdir/git prep
    const existingRow = this.deps.store.db
      .prepare('SELECT * FROM worker_batches WHERE conversation_id = ? AND intent_key = ?')
      .get(chat.id, normalized.intentKey);
    if (existingRow) {
      const existing = rowToBatch(existingRow);
      this.assertDuplicateBatchMatches(existing, initialTaskId, normalized);
      return {batch: existing, workers: this.listWorkersForBatch(existing.id), duplicate: true};
    }

    const stopRevisionBeforeAsync = this.getStopRevision(chat);
    const projectId = chat.project || `personal:${chat.id}`;
    const allProfiles = this.deps.allProfiles();
    const sameProjectCwds = this.deps.store
      .conversations()
      .filter((c) => c.project && c.project === chat.project && c.cwd)
      .map((c) => c.cwd);

    // Validate the effective settings for the entire batch before reserving its key.
    const preparedWorkers: PreparedWorkerItem[] = [];

    for (const item of normalized.workers) {
      const {env, ...request} = item;
      const {snapshot, env: resolvedEnv, role, ...effective} = resolveInheritedWorkerConfig({
        poolCfg,
        projectId,
        batch: {
          role: normalized.role,
          wslDistro: normalized.wslDistro,
          linkIgnoredDirs: normalized.linkIgnoredDirsExplicit ? normalized.linkIgnoredDirs : undefined,
          checkWhitespace: normalized.checkWhitespace,
          env: normalized.env,
        },
        task: {
          workspace: item.workspace,
          role: item.role,
          engine: item.engineExplicit ? item.engine : undefined,
          profile: item.profileExplicit ? item.profile : undefined,
          model: item.modelExplicit ? item.model : undefined,
          effort: item.effortExplicit ? item.effort : undefined,
          wslDistro: item.wslDistroExplicit ? item.wslDistro : undefined,
          linkIgnoredDirs: item.linkIgnoredDirsExplicit ? item.linkIgnoredDirs : undefined,
          checkWhitespace: item.checkWhitespace,
          timeoutSeconds: item.timeoutSecondsExplicit ? item.timeoutSeconds : undefined,
          idleTimeoutSeconds: item.idleTimeoutSecondsExplicit ? item.idleTimeoutSeconds : undefined,
          toolIdleTimeoutSeconds: item.toolIdleTimeoutSeconds,
          env,
        },
      });
      if (effective.linkIgnoredDirs.length && item.workspace !== 'worktree') {
        throw Object.assign(new Error('linkIgnoredDirs requires a worktree'), {status: 400, code: 'WORKER_REQUEST_INVALID'});
      }
      if (effective.linkIgnoredDirs.length && effective.wslDistro) {
        throw Object.assign(new Error('linkIgnoredDirs cannot be combined with wslDistro'), {status: 400, code: 'WORKER_REQUEST_INVALID'});
      }
      assertLinksAllowed(effective.linkIgnoredDirs, poolCfg.allowedWorktreeLinkDirs, this.deps.platform);
      if (effective.wslDistro) {
        checkWsl(effective.wslDistro);
        if (effective.engine !== 'auto' && effective.engine !== 'codex') {
          throw Object.assign(new Error('WSL workers require Codex'), {status: 400, code: 'WORKER_REQUEST_INVALID'});
        }
      }
      const elig = validateWorkerPoolRequestEligibility({
        cfg: this.deps.cfg,
        allProfiles,
        requestedEngine: effective.wslDistro ? 'codex' : effective.engine,
        requestedProfile: effective.profile,
      });
      if (!elig.ok) {
        throw Object.assign(new Error(elig.reason), {status: elig.status, code: elig.code});
      }

      // Do not commit a key or create a checkout before at least one usable
      // engine accepts the full selection. Re-read it at execution time too.
      let contextEngines: Set<Engine> | undefined;
      if (item.kbRefs || item.skills) {
        contextEngines = new Set<Engine>();
        let rejection: unknown;
        for (const engine of elig.engines) {
          try {
            collectWorkerContext(this.deps.cfg, chat, engine, request);
            contextEngines.add(engine);
          } catch (error: any) {
            if (error?.code !== 'INVALID_WORKER_CONTEXT') throw error;
            rejection ??= error;
          }
        }
        if (!contextEngines.size) throw rejection;
      }
      const effectiveWorkdir = resolveAuditWorkdir({
        requestedWorkdir: item.workdir || undefined,
        parentCwd: chat.cwd,
        parentProject: chat.project,
        parentEntity: chat.entity,
        parentProfile: chat.profile,
        parentEngine: chat.engine,
        cfg: this.deps.cfg,
        sameProjectCwds,
      });

      let repoRoot: string | null = null;
      const resolveRepo = this.deps.resolveGitRepoRoot ?? resolveGitRepoRoot;
      try {
        repoRoot = await resolveRepo(effectiveWorkdir);
        if (!repoRoot) throw Object.assign(new Error('Missing Git repository root.'), {code: 'WORKER_GIT_DETECTION_FAILED'});
      } catch (error: any) {
        if (item.workspace !== 'read_only' || item.baseRefExplicit || error?.code !== 'WORKER_GIT_REPO_REQUIRED') throw error;
        if (resolveRepo === resolveGitRepoRoot) await confirmNonGitWorkdir(effectiveWorkdir);
      }
      // Once Git is detected, even an implicit HEAD must resolve to a commit.
      const baseSha = repoRoot ? await resolveGitBaseCommit(repoRoot, item.baseRef) : null;
      let readOnlySubdir = '';
      if (repoRoot && item.workspace === 'read_only') {
        try {
          readOnlySubdir = path.relative(repoRoot, fs.realpathSync(effectiveWorkdir));
          if (readOnlySubdir.startsWith('..') || path.isAbsolute(readOnlySubdir)) throw new Error();
        } catch {
          throw Object.assign(new Error('Invalid read-only working directory for this repository.'),
            {status: 400, code: 'WORKER_REQUEST_INVALID'});
        }
      }
      preparedWorkers.push({
        normalized: {...request, ...effective, role: role ?? undefined},
        baseWorkdir: effectiveWorkdir, readOnlySubdir, repoRoot, baseSha, contextEngines,
        resolvedConfig: snapshot, resolvedEnv,
        revision: item.workspace === 'read_only' && baseSha
          ? {requestedRef: item.baseRef, resolvedSha: baseSha, actualSha: null, verified: false}
          : null,
      });
    }

    const batchId = randomUUID();
    const intentKey = normalized.intentKey;
    const createdAt = new Date().toISOString();
    const cardMessageId = randomUUID();

    // P1-03 & P1-05: Atomically re-verify Stop, stopRevision, activeTask, and callerTurn inside the
    // SQLite transaction immediately before inserting the batch and worker rows.
    let committedBatch: WorkerBatchRecord | null = null;
    let committedWorkers: WorkerRunRecord[] = [];
    let duplicateBatch: WorkerBatchRecord | null = null;

    const verifyFreshAndBuild = (): {
      freshChat: Conversation;
      stopRevision: string | null;
      batchRecord: WorkerBatchRecord;
      workerRecords: WorkerRunRecord[];
      card: WorkerBatchCardSummary;
    } => {
      const freshChat = this.deps.store.get(chat.id);
      const stopRevision = this.getStopRevision(freshChat);
      if (
        this.shuttingDown ||
        this.isConversationStopped(freshChat) ||
        (stopRevisionBeforeAsync !== null && stopRevision !== stopRevisionBeforeAsync)
      ) {
        throw Object.assign(new Error('Chat or project was stopped before worker batch could start.'), {
          status: 409,
          code: 'STOPPED',
        });
      }
      const freshTask = this.deps.ownerTasks.current(freshChat.id);
      if (
        !freshTask ||
        freshTask.id !== initialTaskId ||
        freshChat.activeTaskId !== initialTaskId ||
        ['completed', 'cancelled'].includes(freshTask.status)
      ) {
        throw Object.assign(
          new Error('Active task changed before worker batch could be committed.'),
          {status: 409, code: 'STALE_CALLER_TURN'},
        );
      }
      if (params.callerTurn) {
        this.verifyCallerTurnMatches(freshChat.id, params.callerTurn);
      }

      const ownerInputId = latestOwnerInstructionId(this.deps.store, freshChat.id, initialTaskId);
      if ((freshChat.project || `personal:${freshChat.id}`) !== projectId) {
        throw Object.assign(new Error('Project changed before worker batch could be committed.'), {
          status: 409, code: 'STALE_CALLER_TURN',
        });
      }
      const workerRecords: WorkerRunRecord[] = preparedWorkers.map((pw) => {
        const workerId = randomUUID();
        // P1-07: Longer 16-hex-char identifier reduces branch collision risk to negligible levels.
        const branchSlug = workerId.replace(/-/g, '').slice(0, 16);
        return {
          id: workerId,
          batchId,
          conversationId: freshChat.id,
          projectId,
          taskId: initialTaskId,
          label: pw.normalized.label,
          workspaceMode: pw.normalized.workspace,
          baseWorkdir: pw.baseWorkdir,
          role: pw.resolvedConfig.role,
          resolvedConfig: pw.resolvedConfig,
          revision: pw.revision,
          whitespaceCheck: null,
          worktreePath: null,
          branchName: pw.normalized.workspace === 'worktree' ? `worker/${branchSlug}` : null,
          baseRef: pw.baseSha || pw.normalized.baseRef,
          commitSha: null,
          engine: null,
          profile: null,
          model: null,
          effort: pw.normalized.effort,
          status: 'queued',
          allowedPaths: pw.normalized.allowedPaths,
          changedFiles: [],
          scopeViolations: [],
          diffStat: '',
          verifyCommand: pw.normalized.verifyCommand,
          verifyResult: null,
          summary: '',
          errorMessage: null,
          transcriptAttachmentId: null,
          request: {
            label: pw.normalized.label,
            goal: pw.normalized.goal,
            ...(pw.normalized.role && {role: pw.normalized.role}),
            ...(pw.normalized.skills ? {skills: pw.normalized.skills} : {}),
            ...(pw.normalized.kbRefs ? {kbRefs: pw.normalized.kbRefs} : {}),
            ...(pw.normalized.prompt ? {prompt: pw.normalized.prompt} : {}),
            engine: pw.normalized.engine,
            profile: pw.normalized.profile,
            ...(pw.normalized.model ? {model: pw.normalized.model} : {}),
            ...(pw.normalized.effort ? {effort: pw.normalized.effort} : {}),
            workspace: pw.normalized.workspace,
            ...(pw.normalized.workdir ? {workdir: pw.normalized.workdir} : {}),
            baseRef: pw.normalized.baseRef,
            ...(pw.normalized.allowedPaths.length ? {allowedPaths: pw.normalized.allowedPaths} : {}),
            ...(pw.normalized.verifyCommand ? {verifyCommand: pw.normalized.verifyCommand} : {}),
            ...(pw.normalized.linkIgnoredDirs?.length && {linkIgnoredDirs: pw.normalized.linkIgnoredDirs}),
            ...(pw.normalized.wslDistro && {wslDistro: pw.normalized.wslDistro}),
            ...(pw.normalized.verifyTimeoutSeconds && {verifyTimeoutSeconds: pw.normalized.verifyTimeoutSeconds}),
            checkWhitespace: pw.normalized.checkWhitespace,
            idleTimeoutSeconds: pw.normalized.idleTimeoutSeconds,
            toolIdleTimeoutSeconds: pw.normalized.toolIdleTimeoutSeconds,
            timeoutSeconds: pw.normalized.timeoutSeconds,
          },
          createdAt,
          startedAt: null,
          finishedAt: null,
        };
      });

      const batchRecord: WorkerBatchRecord = {
        id: batchId,
        conversationId: freshChat.id,
        projectId,
        taskId: initialTaskId,
        ownerInputId,
        intentKey,
        requestHash: normalized.requestHash,
        wakeOn: normalized.wakeOn,
        status: 'running',
        stopRevision,
        cardMessageId,
        wakeState: 'none',
        notifiedWorkerIds: [],
        totalCount: workerRecords.length,
        completedCount: 0,
        failedCount: 0,
        createdAt,
        finishedAt: null,
      };
      const card = buildWorkerBatchCardSummary(batchRecord, workerRecords);
      return {freshChat, stopRevision, batchRecord, workerRecords, card};
    };

    try {
      this.deps.store.transaction(() => {
        const dupInTx = this.deps.store.db
          .prepare('SELECT * FROM worker_batches WHERE conversation_id = ? AND intent_key = ?')
          .get(chat.id, intentKey);
        if (dupInTx) {
          const existing = rowToBatch(dupInTx);
          this.assertDuplicateBatchMatches(existing, initialTaskId, normalized);
          duplicateBatch = existing;
          return;
        }

        const {freshChat, batchRecord, workerRecords, card} = verifyFreshAndBuild();

        this.deps.store.db
          .prepare(
            `INSERT INTO worker_batches(
              id, conversation_id, project_id, task_id, owner_input_id, intent_key, request_hash,
              wake_on, status, stop_revision, card_message_id, wake_state, notified_worker_ids_json,
              total_count, completed_count, failed_count, created_at, finished_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            batchRecord.id,
            batchRecord.conversationId,
            batchRecord.projectId,
            batchRecord.taskId,
            batchRecord.ownerInputId,
            batchRecord.intentKey,
            batchRecord.requestHash,
            batchRecord.wakeOn,
            batchRecord.status,
            batchRecord.stopRevision,
            batchRecord.cardMessageId,
            batchRecord.wakeState,
            '[]',
            batchRecord.totalCount,
            0,
            0,
            batchRecord.createdAt,
            null,
          );

        const insertRun = this.deps.store.db.prepare(
          `INSERT INTO worker_runs(
            id, batch_id, conversation_id, project_id, task_id, label, workspace_mode,
            base_workdir, worktree_path, branch_name, base_ref, commit_sha,
            engine, profile, model, effort, status,
            allowed_paths_json, changed_files_json, scope_violations_json, diff_stat,
            verify_command, verify_result_json, summary, error_message, transcript_attachment_id,
            request_json, created_at, started_at, finished_at, resolved_config_json, revision_json
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        );

        for (const w of workerRecords) {
          insertRun.run(
            w.id,
            w.batchId,
            w.conversationId,
            w.projectId,
            w.taskId,
            w.label,
            w.workspaceMode,
            w.baseWorkdir,
            w.worktreePath,
            w.branchName,
            w.baseRef,
            w.commitSha,
            w.engine,
            w.profile,
            w.model,
            w.effort,
            w.status,
            JSON.stringify(w.allowedPaths),
            '[]',
            '[]',
            '',
            w.verifyCommand,
            null,
            '',
            null,
            null,
            JSON.stringify(w.request),
            w.createdAt,
            null,
            null,
            JSON.stringify(w.resolvedConfig),
            w.revision ? JSON.stringify(w.revision) : null,
          );
        }

        this.deps.store.reply(freshChat.id, cardMessageId, cardFallbackText(card), 'completed', {
          role: 'system',
          sender: SYSTEM_SENDER_WORKERS,
          taskId: initialTaskId,
          workerBatch: card,
        });

        committedBatch = batchRecord;
        committedWorkers = workerRecords;
      });
    } catch (err: any) {
      if (/UNIQUE constraint failed/i.test(String(err?.message || err))) {
        const dup = this.deps.store.db
          .prepare('SELECT * FROM worker_batches WHERE conversation_id = ? AND intent_key = ?')
          .get(chat.id, intentKey);
        if (dup) {
          const existing = rowToBatch(dup);
          this.assertDuplicateBatchMatches(existing, initialTaskId, normalized);
          return {batch: existing, workers: this.listWorkersForBatch(existing.id), duplicate: true};
        }
      }
      throw err;
    }

    if (duplicateBatch) {
      const existing = duplicateBatch as WorkerBatchRecord;
      return {batch: existing, workers: this.listWorkersForBatch(existing.id), duplicate: true};
    }

    const batchRecord = committedBatch!;
    for (let i = 0; i < committedWorkers.length; i++) {
      this.queue.push({
        ...preparedWorkers[i],
        projectId: batchRecord.projectId,
        workerId: committedWorkers[i].id,
        batchId: batchRecord.id,
        conversationId: chat.id,
        taskId: initialTaskId,
        stopRevision: batchRecord.stopRevision,
        branchName: committedWorkers[i].branchName,
      });
    }

    this.deps.event(chat.id, 'workers', `Started worker batch (${committedWorkers.length} workers)`, {
      batchId: batchRecord.id,
      wakeOn: normalized.wakeOn,
      count: committedWorkers.length,
    });
    this.drainQueue();
    this.deps.notify(chat.id, true);

    // Keep the existing read-only launch boundary: immediately dispatched readers
    // have a working directory when startBatch returns. Never wait for queued
    // workers, spawn jitter, or execution. Checkout errors finalize in executeWorker.
    const checkouts = committedWorkers.map(w => this.active.get(w.id)?.readOnlyCheckout).filter(Boolean);
    if (checkouts.length) await Promise.allSettled(checkouts);

    return {
      batch: this.getBatch(batchRecord.id, chat.id) ?? batchRecord,
      workers: this.listWorkersForBatch(batchRecord.id),
      duplicate: false,
    };
  }

  private drainQueue(): {drained: boolean; warning: string | null} {
    if (this.shuttingDown || this.queue.length === 0) return {drained: true, warning: null};

    let allProfiles: Profile[];
    try {
      allProfiles = this.deps.allProfiles();
    } catch (err: any) {
      // Transient profile discovery failure: retain queued jobs for tickRecovery (F10).
      return {
        drained: false,
        warning: redactWorkerSecrets(String(err?.message || err)).slice(0, 300),
      };
    }
    let idx = 0;
    while (idx < this.queue.length) {
      if (this.shuttingDown) break;
      const item = this.queue[idx];

      // F2 (P1-03): Before dispatching a queued worker, verify the parent task is still active and not stopped.
      try {
        if (this.isWorkerItemTaskOrStopStale(item)) {
          this.queue.splice(idx, 1);
          this.cancelQueuedItemStale(item, 'Cancelled before launch: parent task changed or lane stopped');
          continue;
        }
      } catch {
        // Transient DB read failure: keep item in queue and retry on next tickRecovery (P1-09)
        idx++;
        continue;
      }

      const outcome = selectWorkerTarget({
        cfg: this.deps.cfg,
        allProfiles,
        capacity: this.deps.capacity,
        store: this.deps.store,
        activeByProfile: this.activeByProfile,
        activeGlobalCount: this.active.size,
        requestedEngine: item.normalized.wslDistro ? 'codex' : item.normalized.engine,
        requestedProfile: item.normalized.profile,
        requestedModel: item.normalized.model,
        requestedEffort: item.normalized.effort,
        contextEngines: item.contextEngines,
      });

      if (outcome.kind === 'busy') {
        idx++;
        continue;
      }

      if (outcome.kind === 'unavailable') {
        const recorded = this.finalizeQueuedFailure(item, outcome.reason);
        if (recorded) {
          this.queue.splice(idx, 1);
        } else {
          // Transient DB write failure: keep item in queue for next tickRecovery (P1-09)
          idx++;
        }
        continue;
      }

      // P1-09: Persist queued->running transition FIRST before popping queue or reserving profile slot.
      const launched = this.launchWorker(item, outcome.target);
      if (launched) {
        this.queue.splice(idx, 1);
      } else {
        idx++;
      }
    }
    return {drained: true, warning: null};
  }

  private cancelQueuedItemStale(item: QueuedWorkerItem, reason: string): void {
    const now = new Date().toISOString();
    try {
      this.deps.store.db
        .prepare("UPDATE worker_runs SET status = 'cancelled', error_message = ?, finished_at = ? WHERE id = ? AND status = 'queued'")
        .run(reason, now, item.workerId);
      this.deps.store.db
        .prepare("UPDATE worker_batches SET wake_state = 'skipped' WHERE id = ?")
        .run(item.batchId);
      this.syncBatchAndCard(item.batchId);
      this.deps.notify(item.conversationId, true);
    } catch {}
  }

  private finalizeQueuedFailure(item: QueuedWorkerItem, reason: string): boolean {
    const now = new Date().toISOString();
    const safeErr = redactWorkerSecrets(reason).slice(0, 600);
    let updatedBatch: WorkerBatchRecord | null = null;
    let allWorkers: WorkerRunRecord[] = [];
    let nextWakeState: WorkerWakeState = 'none';
    let allTerminal = false;
    try {
      this.deps.store.transaction(() => {
        const info = this.deps.store.db
          .prepare('UPDATE worker_runs SET status = ?, error_message = ?, finished_at = ? WHERE id = ? AND status = ?')
          .run('failed', safeErr, now, item.workerId, 'queued');
        if (Number(info?.changes ?? 0) === 0) return;

        const batch = this.getBatch(item.batchId);
        if (!batch) return;
        allWorkers = this.listWorkersForBatch(item.batchId);
        const counts = deriveBatchStatus(allWorkers);
        allTerminal = counts.running === 0 && counts.queued === 0;
        const finishedAt = allTerminal ? batch.finishedAt || now : null;
        nextWakeState = batch.wakeState;
        const cancelIntent = this.explicitCancelReasons.get(item.batchId);
        if (this.shuttingDown || cancelIntent?.mode === 'batch' || batch.wakeState === 'skipped') {
          nextWakeState = 'skipped';
        } else if (batch.wakeOn === 'each') {
          if (!batch.notifiedWorkerIds.includes(item.workerId)) {
            nextWakeState = 'pending';
          }
        } else if (allTerminal && batch.wakeState !== 'delivered') {
          nextWakeState = counts.status === 'cancelled' ? 'skipped' : 'pending';
        }

        this.deps.store.db
          .prepare(
            `UPDATE worker_batches
             SET status = ?, completed_count = ?, failed_count = ?, finished_at = ?, wake_state = ?
             WHERE id = ?`,
          )
          .run(counts.status, counts.completed, counts.failed, finishedAt, nextWakeState, item.batchId);
        if (nextWakeState === 'skipped') {
          this.revokeQueuedWorkerResumeMessages(item.conversationId, item.batchId);
        }
        updatedBatch = {
          ...batch,
          status: counts.status,
          completedCount: counts.completed,
          failedCount: counts.failed,
          finishedAt,
          wakeState: nextWakeState,
        };
      });

      if (updatedBatch) {
        const batchAfter = updatedBatch as WorkerBatchRecord;
        this.patchBatchCardBestEffort(batchAfter, allWorkers);
        if (!this.shuttingDown && batchAfter.wakeState === 'pending') {
          const updated = allWorkers.find((w) => w.id === item.workerId);
          if (batchAfter.wakeOn === 'each' && updated) {
            this.deliverWake(batchAfter, allWorkers, updated);
          } else if (allTerminal) {
            this.deliverWake(batchAfter, allWorkers);
          }
        }
      }
      try {
        this.deps.notify(item.conversationId, true);
      } catch {}
      return true;
    } catch {
      return false;
    }
  }

  private launchWorker(item: QueuedWorkerItem, target: ResolvedWorkerTarget): boolean {
    let scratchBase: string;
    try {
      scratchBase = resolveWorkerPoolScratchBase(this.deps.cfg);
    } catch (err: any) {
      this.finalizeQueuedFailure(item, String(err?.message || err || 'Strict storage policy failed'));
      return true;
    }

    const scratchRoot = path.join(scratchBase, item.batchId.slice(0, 12), item.workerId.slice(0, 12));
    const startedAt = new Date().toISOString();

    // F5 (P1-09): Single atomic queued->running UPDATE with zero follow-up DB read;
    // branchName & baseWorkdir are already carried on QueuedWorkerItem so a read error
    // after UPDATE can never strand a worker in 'running' with 0 executions.
    try {
      const info = this.deps.store.db
        .prepare(
          `UPDATE worker_runs
           SET status = 'running', engine = ?, profile = ?, model = ?, effort = ?, started_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(target.engine, target.profileId, target.model, target.effort, startedAt, item.workerId);
      if (Number(info?.changes ?? 0) === 0) {
        return true; // Already cancelled or transitioned elsewhere; drop from queue without slot leak
      }
    } catch {
      // Transient SQLite write failure: keep item in queue and reserve 0 slots!
      return false;
    }

    const prevCount = this.activeByProfile.get(target.profileId) || 0;
    this.activeByProfile.set(target.profileId, prevCount + 1);

    try {
      this.syncBatchAndCard(item.batchId);
      this.deps.notify(item.conversationId, true);
    } catch {}

    const controller = new AbortController();
    const runtime: ActiveWorkerRuntime = {
      telemetry: null,
      lastTelemetryNotifyAt: 0,
      workerId: item.workerId,
      batchId: item.batchId,
      conversationId: item.conversationId,
      profileId: target.profileId,
      repoRoot: item.repoRoot,
      worktreePath: null,
      branchName: item.branchName,
      branchCreatedByRun: false,
      ownedBranchShas: [],
      baseSha: item.baseSha,
      scratchRoot,
      wsl: Boolean(item.normalized.wslDistro),
      controller,
      child: null,
      drainChild: null,
      cancelReason: null,
      promise: Promise.resolve(),
    };

    this.active.set(item.workerId, runtime);
    runtime.promise = this.executeWorker(runtime, item, target).catch(() => {});
    return true;
  }

  private async execWithTelemetry(
    runtime: ActiveWorkerRuntime,
    input: Omit<WorkerEngineExecInput, 'onTelemetry'>,
    redactEnv: (text: string) => string,
  ) {
    let telemetryTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const stopTelemetry = () => {
      closed = true;
      clearTimeout(telemetryTimer);
    };
    const notifyTelemetry = () => {
      clearTimeout(telemetryTimer);
      telemetryTimer = undefined;
      runtime.lastTelemetryNotifyAt = Date.now();
      try {
        if (this.deps.notifyTelemetry) this.deps.notifyTelemetry(runtime.conversationId);
        else this.deps.notify(runtime.conversationId, false);
      } catch { /* A disconnected listener must not interrupt the worker stream. */ }
    };
    const safeTelemetry = (data: WorkerLiveTelemetry) =>
      data.lastTool ? {...data, lastTool: redactEnv(data.lastTool)} : data;
    const onTelemetry = (data: WorkerLiveTelemetry) => {
      if (closed) return;
      const telemetry = safeTelemetry(data);
      const previous = runtime.telemetry;
      runtime.telemetry = telemetry;
      const elapsed = Date.now() - runtime.lastTelemetryNotifyAt;
      if (!previous || previous.phase !== telemetry.phase || previous.lastTool !== telemetry.lastTool ||
          previous.openTools !== telemetry.openTools || elapsed >= TELEMETRY_NOTIFY_INTERVAL_MS) {
        notifyTelemetry();
      } else if (telemetryTimer === undefined) {
        // Listeners read the latest runtime snapshot, even if the stream goes quiet.
        telemetryTimer = setTimeout(notifyTelemetry, Math.max(1, TELEMETRY_NOTIFY_INTERVAL_MS - elapsed));
        telemetryTimer.unref?.();
      }
    };

    input.signal.addEventListener('abort', stopTelemetry, {once: true});
    try {
      const output = await this.execWorker({...input, onTelemetry});
      if (output.telemetry) runtime.telemetry = safeTelemetry(output.telemetry);
      return output;
    } finally {
      stopTelemetry();
      input.signal.removeEventListener('abort', stopTelemetry);
    }
  }

  private async executeWorker(
    runtime: ActiveWorkerRuntime,
    item: QueuedWorkerItem,
    target: ResolvedWorkerTarget,
  ): Promise<void> {
    const poolCfg = getWorkerPoolConfig(this.deps.cfg);
    const {minMs, maxMs} = poolCfg ? getSpawnJitterRange(poolCfg) : {minMs: 0, maxMs: 0};
    const redactEnv = workerOutputRedactor(item.resolvedEnv);
    let revision = item.revision;
    let whitespaceCheck: HostWhitespaceCheckResult | null = null;

    let finalStatus: WorkerRunStatus = 'failed';
    let summary = '';
    let learnedPitfalls: string[] = [];
    let closeScratch: (() => void) | undefined;
    let errorMessage: string | null = null;
    let changedFiles: string[] = [];
    let scopeViolations: string[] = [];
    let diffStat = '';
    let commitSha: string | null = null;
    let keepBranch = false;
    let attached: WorktreeLinks | undefined;
    const detachLinks = () => {
      if (!attached) return;
      detachWorktreeIgnoredDirLinks(attached);
      attached = undefined;
    };
    const linksIntact = () => {
      if (!attached) return true;
      const result = verifyWorktreeIgnoredDirLinks(attached);
      if (result.ok) return true;
      scopeViolations = result.tampered;
      finalStatus = 'scope_violation';
      errorMessage = `Worker dependency links changed: ${scopeViolations.join(', ')}`;
      keepBranch = false;
      return false;
    };
    let verifyResult: WorkerVerifyResult | null = null;
    let checksReport: ValidatedChecksBundleV1 | null = null;
    let checksExpectedHeadSha: string | null = null;
    let rawOutput = '';
    let rawStdout = '';
    let rawStderr = '';
    let activityLog = '';
    let exitCode: number | null = null;
    let exitSignal: string | null = null;

    const isCancelled = (): boolean =>
      runtime.controller.signal.aborted || Boolean(runtime.cancelReason) || this.shuttingDown;

    const markCancelled = (fallback = 'Cancelled'): void => {
      finalStatus = 'cancelled';
      errorMessage = runtime.cancelReason || fallback;
      keepBranch = false;
      commitSha = null;
    };

    const bindChild = (child: ChildProcess | null) => {
      runtime.child = child;
      runtime.drainChild = child ? registerDrainChild(child, this.deps.cfg.python) : null;
    };

    try {
      if (isCancelled()) {
        markCancelled();
        return;
      }

      // F2 (P1-03): Re-verify task & Stop revision before creating worktree.
      if (this.isWorkerItemTaskOrStopStale(item)) {
        runtime.cancelReason = 'Cancelled before execution: parent task changed or lane stopped';
        markCancelled(runtime.cancelReason);
        return;
      }

      if (item.normalized.wslDistro) {
        assertWslAllowed(this.deps.cfg.workerPool, item.normalized.wslDistro, this.deps.platform);
      }
      assertNoReparseInChain(runtime.scratchRoot);
      fs.mkdirSync(runtime.scratchRoot, {recursive: true});
      assertNoReparseInChain(runtime.scratchRoot);

      closeScratch = trackChildScratch(this.deps.cfg, this.deps.store.get(item.conversationId),
        runtime.scratchRoot, runtime.workerId, 'worker-pool');
      // Prepare git worktree BEFORE spawn jitter so jitter regulates actual provider CLI launches (P2-01).
      const scratchBase = path.dirname(path.dirname(runtime.scratchRoot));
      if (item.normalized.workspace === 'worktree') {
        if (!runtime.repoRoot || !runtime.baseSha || !runtime.branchName) {
          throw new Error('Missing Git repository context for worktree worker.');
        }
        const wtPath = path.join(runtime.scratchRoot, 'wt');
        const created = await this.createWorktreeFn({
          repoRoot: runtime.repoRoot,
          worktreeRootBase: scratchBase,
          worktreePath: wtPath,
          branchName: runtime.branchName,
          baseSha: runtime.baseSha,
        });
        // P1-07: Only mark branch ownership AFTER createWorkerWorktree succeeds!
        runtime.branchCreatedByRun = true;
        runtime.ownedBranchShas.push(created.baseSha);
        runtime.worktreePath = created.worktreePath;
      } else if (runtime.repoRoot && runtime.baseSha) {
        const createDetached = this.deps.createReadOnlyWorktree ?? createReadOnlyDetachedWorktree;
        runtime.readOnlyCheckout = createDetached({
          repoRoot: runtime.repoRoot,
          worktreeRootBase: scratchBase,
          worktreePath: path.join(runtime.scratchRoot, 'ro-wt'),
          baseSha: runtime.baseSha,
        });
        runtime.worktreePath = (await runtime.readOnlyCheckout).worktreePath;
      }
      if (runtime.worktreePath && runtime.repoRoot) {
        try {
          this.deps.store.db
            .prepare('UPDATE worker_runs SET worktree_path = ? WHERE id = ?')
            .run(runtime.worktreePath, runtime.workerId);
        } catch (error) {
          if (item.normalized.linkIgnoredDirs?.length) throw error;
        }
        if (item.normalized.linkIgnoredDirs?.length) {
          assertLinksAllowed(item.normalized.linkIgnoredDirs, this.deps.cfg.workerPool?.allowedWorktreeLinkDirs, this.deps.platform);
          attached = await attachWorktreeIgnoredDirLinks({
            repoRoot: runtime.repoRoot, worktreePath: runtime.worktreePath, scratchRoot: runtime.scratchRoot, dirs: item.normalized.linkIgnoredDirs,
          });
        }
      }

      if (isCancelled() || this.isWorkerItemTaskOrStopStale(item)) {
        if (!runtime.cancelReason) {
          runtime.cancelReason = 'Cancelled before execution: parent task changed or lane stopped';
        }
        markCancelled(runtime.cancelReason);
        return;
      }

      // P2-01: Per-profile start jitter runs immediately before launching the provider CLI process.
      await this.jitterGate.waitIfNeeded(target.profileId, minMs, maxMs, runtime.controller.signal);

      // F2 (P1-03): Final task & Stop revision check immediately before launching the executor.
      if (isCancelled() || this.isWorkerItemTaskOrStopStale(item)) {
        if (!runtime.cancelReason) {
          runtime.cancelReason = 'Cancelled before execution: parent task changed or lane stopped';
        }
        markCancelled(runtime.cancelReason);
        return;
      }

      const timeoutMs = this.explicitTimeoutMs ?? item.resolvedConfig.timeoutSeconds * 1000;
      const idleTimeoutMs = Math.min(timeoutMs, item.resolvedConfig.idleTimeoutSeconds * 1000);
      const toolIdleTimeoutMs = Math.min(timeoutMs, item.resolvedConfig.toolIdleTimeoutSeconds * 1000);
      const prompt = buildWorkerPrompt(item.normalized, item.normalized.workspace) +
        collectWorkerContext(this.deps.cfg, this.deps.store.get(item.conversationId), target.engine, item.normalized, runtime.scratchRoot);
      const execCwd = revision
        ? readOnlyCheckoutCwd(runtime.worktreePath, item.readOnlySubdir, revision.resolvedSha)
        : runtime.worktreePath ?? item.baseWorkdir;
      const execRes = await this.execWithTelemetry(runtime, {
        batchId: runtime.batchId,
        workerId: runtime.workerId,
        extraEnv: item.resolvedEnv,
        linkIgnoredDirs: item.normalized.linkIgnoredDirs,
        wslDistro: item.normalized.wslDistro,
        label: item.normalized.label,
        engine: target.engine,
        profile: target.profile,
        model: target.model,
        effort: target.effort,
        workspaceMode: item.normalized.workspace,
        cwd: execCwd,
        scratchRoot: runtime.scratchRoot,
        prompt,
        timeoutMs,
        idleTimeoutMs,
        toolIdleTimeoutMs,
        signal: runtime.controller.signal,
        onChild: bindChild,
      }, redactEnv);

      rawOutput = redactEnv(execRes.rawOutput);
      rawStdout = execRes.streaming ? '' : redactEnv(execRes.stdout);
      rawStderr = redactEnv(execRes.stderr);
      activityLog = redactEnv(execRes.activityLog ?? '');
      exitCode = execRes.exitCode;
      exitSignal = execRes.exitSignal;
      const report = parseWorkerReport(rawOutput);
      summary = report.summary;
      learnedPitfalls = report.learnedPitfalls;
      // Do not reintroduce rejected bullets from stdout if the filtered block was the entire report.
      if (rawOutput.trim()) rawStdout = '';
      rawOutput = report.transcript;

      if (execRes.aborted || isCancelled()) {
        markCancelled();
        return;
      }
      if (!linksIntact()) return;
      if (execRes.timedOut) {
        finalStatus = 'timeout';
        const t = runtime.telemetry;
        const detail = t ? `, phase=${t.phase}, steps=${t.steps}, tools=${t.toolCalls}${t.lastTool ? ', last tool=' + t.lastTool : ''}` : '';
        if (execRes.timeoutKind === 'idle') {
          errorMessage = `Worker stalled (no activity for ${idleTimeoutMs / 1000}s${detail}).`;
        } else if (execRes.timeoutKind === 'tool_idle') {
          errorMessage = `Worker stalled during tool execution (no activity for ${toolIdleTimeoutMs / 1000}s${detail}).`;
        } else {
          errorMessage = `Worker timed out after ${Math.round(timeoutMs / 1000)}s${detail}.`;
        }
        return;
      }
      if (execRes.exitCode !== 0) {
        finalStatus = 'failed';
        errorMessage = redactWorkerSecrets(
          rawStderr.trim().slice(-500) || `Worker process exited with code ${execRes.exitCode ?? 'null'}.`,
        );
        return;
      }

      if (revision) {
        if (!runtime.worktreePath) throw new Error('Missing detached read-only worktree.');
        const verifyIntegrity = this.deps.verifyReadOnlyIntegrity ?? verifyReadOnlyWorktreeIntegrity;
        const integrity = await verifyIntegrity({worktreePath: runtime.worktreePath, expectedSha: revision.resolvedSha});
        revision = {...revision, actualSha: integrity.actualSha, verified: integrity.ok};
        if (!integrity.ok) {
          finalStatus = 'failed';
          errorMessage = !integrity.shaMatches
            ? `Read-only worktree SHA mismatch: expected ${revision.resolvedSha}, got ${integrity.actualSha}.`
            : `Unexpected read-only worktree mutations: ${integrity.mutatedFiles.map(redactEnv).join(', ')}`;
          return;
        }
      }

      if (item.normalized.workspace === 'worktree' && runtime.worktreePath && runtime.baseSha) {
        const inspection = await inspectWorktreeChanges({
          verifiedLinks: attached?.links.map(link => link.relPath),
          worktreePath: runtime.worktreePath,
          baseSha: runtime.baseSha,
          allowedPaths: item.normalized.allowedPaths,
        });

        // P1-06: Re-check cancellation immediately after async inspection before verify/commit!
        if (isCancelled()) {
          markCancelled();
          return;
        }

        changedFiles = inspection.changedFiles;
        scopeViolations = inspection.scopeViolations;
        diffStat = inspection.diffStat;
        if (inspection.headSha && inspection.headSha !== runtime.baseSha) {
          runtime.ownedBranchShas.push(inspection.headSha);
        }

        if (scopeViolations.length > 0) {
          finalStatus = 'scope_violation';
          errorMessage = `Worker modified files outside allowedPaths: ${scopeViolations.map(redactEnv).join(', ')}`;
          keepBranch = false;
          return;
        }

        if (!linksIntact()) return;
        if (!item.normalized.verifyCommand) {
          detachLinks();
        } else {
          let verifyEnv: NodeJS.ProcessEnv = {};
          if (!runtime.wsl) {
            const tempDir = path.join(runtime.scratchRoot, 'verify-tmp');
            fs.mkdirSync(tempDir, {recursive: true});
            verifyEnv = buildIsolatedWorkerEnv({
              engine: target.engine, profilePath: target.profile.path, tempDir, linkIgnoredDirs: item.normalized.linkIgnoredDirs,
            });
          }
          const reportPath = runtime.wsl ? undefined : path.join(runtime.scratchRoot, 'verify-report.json');
          const {checksReportRaw, checksReportReadError, ...cleanVerify} = await this.verifyRunner({
            cfg: this.deps.cfg,
            workerId: runtime.workerId,
            reportPath,
            wslDistro: item.normalized.wslDistro,
            command: item.normalized.verifyCommand,
            cwd: runtime.worktreePath,
            env: verifyEnv,
            extraEnv: item.resolvedEnv,
            timeoutMs: Math.min(timeoutMs, (item.normalized.verifyTimeoutSeconds ?? 300) * 1000),
            signal: runtime.controller.signal,
            onChild: bindChild,
          });
          verifyResult = {...cleanVerify, stdout: redactEnv(cleanVerify.stdout), stderr: redactEnv(cleanVerify.stderr)};

          if (!linksIntact()) return;
          detachLinks();
          if (verifyResult.aborted || isCancelled()) {
            markCancelled('Cancelled during verification');
            return;
          }

          // Re-inspect after verifyCommand in case verification wrote stray untracked files outside allowedPaths
          const postVerify = await inspectWorktreeChanges({
            worktreePath: runtime.worktreePath,
            baseSha: runtime.baseSha,
            allowedPaths: item.normalized.allowedPaths,
          });

          // P1-06: Re-check cancellation immediately after post-verify inspection BEFORE commit!
          if (isCancelled()) {
            markCancelled('Cancelled after verification');
            return;
          }

          checksExpectedHeadSha = postVerify.headSha || runtime.baseSha;
          const expected = {expectedHeadSha: checksExpectedHeadSha, expectedBaseSha: runtime.baseSha};
          if (runtime.wsl || checksReportRaw !== undefined || checksReportReadError !== undefined) {
            if (checksReportReadError) {
              checksReport = {
                version: 1, checks: [], revisionVerified: false, revisionMismatches: [],
                schemaError: checksReportReadError, hasFailure: true,
              };
            } else if (typeof checksReportRaw === 'string') {
              checksReport = parseChecksV1Payload(checksReportRaw, expected);
            }
          } else if (reportPath) {
            checksReport = readChecksV1ReportFile(reportPath, expected);
          }
          if (reportPath) {
            try { fs.unlinkSync(reportPath); } catch { /* Missing or left for scratch cleanup. */ }
          }
          if (checksReport) checksReport = redactCheckDiagnostics(checksReport, redactEnv);

          changedFiles = postVerify.changedFiles;
          diffStat = postVerify.diffStat;
          if (postVerify.headSha && postVerify.headSha !== runtime.baseSha) {
            runtime.ownedBranchShas.push(postVerify.headSha);
          }
          if (postVerify.scopeViolations.length > 0) {
            scopeViolations = postVerify.scopeViolations;
            finalStatus = 'scope_violation';
            errorMessage = `Verification produced files outside allowedPaths: ${scopeViolations.map(redactEnv).join(', ')}`;
            keepBranch = false;
            return;
          }
        }

        if (item.resolvedConfig.checkWhitespace) {
          const checkWhitespace = this.deps.hostWhitespaceCheck ?? runHostWhitespaceCheck;
          const result = await checkWhitespace({worktreePath: runtime.worktreePath, baseSha: runtime.baseSha});
          whitespaceCheck = {...result, output: redactEnv(result.output)};
        }

        // P1-06: Final cancellation check immediately before creating the git commit
        if (isCancelled()) {
          markCancelled();
          return;
        }

        // Commit verified in-scope changes onto the worker branch when there are changes
        if (changedFiles.length > 0) {
          const committed = await commitVerifiedWorktreeChanges({
            worktreePath: runtime.worktreePath,
            label: item.normalized.label,
            goal: item.normalized.goal,
            baseSha: runtime.baseSha,
          });
          runtime.ownedBranchShas.push(committed.commitSha);
          // P1-06: If cancel arrived while git commit was executing, discard branch & mark cancelled!
          if (isCancelled()) {
            markCancelled();
            return;
          }
          commitSha = committed.commitSha;
          if (committed.diffStat) diffStat = committed.diffStat;
          keepBranch = true;
        } else {
          commitSha = runtime.baseSha;
          keepBranch = false;
        }

        if (verifyResult && (verifyResult.timedOut || verifyResult.exitCode !== 0)) {
          finalStatus = 'verify_failed';
          errorMessage = verifyResult.timedOut
            ? `verifyCommand timed out after ${Math.round(verifyResult.durationMs / 1000)}s.`
            : `verifyCommand exited with code ${verifyResult.exitCode ?? 'null'}.`;
          return;
        }
        if (checksReport && checksReport.schemaError !== null) {
          finalStatus = 'verify_failed';
          errorMessage = 'Checks v1 report schema error: ' + checksReport.schemaError;
          return;
        }
        if (checksReport && (!checksReport.revisionVerified || checksReport.revisionMismatches.length > 0)) {
          finalStatus = 'verify_failed';
          errorMessage = 'Checks v1 report revision mismatch: ' + (checksReport.revisionMismatches.join(', ') || 'unverified');
          return;
        }
        if (checksReport?.hasFailure) {
          finalStatus = 'verify_failed';
          errorMessage = 'Checks v1 report failed: ' + checksReport.checks
            .filter(c => c.status === 'fail' || c.status === 'error').map(c => c.checkId).join(', ');
          return;
        }
        if (whitespaceCheck && !whitespaceCheck.ok) {
          finalStatus = 'verify_failed';
          errorMessage = `Host whitespace/CRLF check failed: ${whitespaceCheck.output || 'No diagnostics returned.'}`.slice(0, 600);
          return;
        }
      }

      if (isCancelled()) {
        markCancelled();
        return;
      }

      finalStatus = 'completed';
    } catch (err: any) {
      if (isCancelled()) {
        markCancelled();
      } else {
        finalStatus = 'failed';
        errorMessage = redactWorkerSecrets(redactEnv(String(err?.message || err || 'Worker execution failed'))).slice(0, 600);
        keepBranch = false;
      }
    } finally {
      bindChild(null);

      // P1-06: Cancellation ALWAYS takes priority before publishing/committing terminal status
      if (isCancelled()) {
        markCancelled();
      }

      let safeToRemove = true;
      try {
        if (attached) detachLinks();
        else if (runtime.worktreePath && item.normalized.linkIgnoredDirs?.length)
          detachWorktreeIgnoredDirLinks(runtime.scratchRoot);
      } catch {
        // Leave the checkout and recovery manifest together if unlinking fails.
        safeToRemove = false;
        if (!isCancelled()) {
          finalStatus = 'failed';
          errorMessage = 'Could not detach worker dependencies. Checkout retained for recovery.';
        }
        keepBranch = false;
      }

      // P1-07 & F6: Only pass deleteBranch=true when THIS run confirmed creating the branch,
      // and track whether we already deleted it so late Stop/cancel during cleanup or transcript
      // publication can still delete the owned branch using expectedBranchShas!
      let branchAlreadyDeleted = false;
      const keepBranchBeforeCleanup = !isCancelled() && keepBranch;
      if (
        safeToRemove && runtime.repoRoot &&
        (runtime.worktreePath || (!keepBranchBeforeCleanup && runtime.branchCreatedByRun && runtime.branchName))
      ) {
        const shouldDeleteNow = !keepBranchBeforeCleanup && runtime.branchCreatedByRun;
        const rmRes = await this.removeWorktreeFn({
          repoRoot: runtime.repoRoot,
          worktreePath: runtime.worktreePath,
          branchName: runtime.branchCreatedByRun ? runtime.branchName : null,
          deleteBranch: shouldDeleteNow,
          expectedBranchShas: runtime.ownedBranchShas,
        });
        this.recordBranchCleanupResult(runtime.conversationId, runtime.workerId, runtime.batchId, rmRes);
        if (shouldDeleteNow) {
          branchAlreadyDeleted = true;
        }
      }

      // F6: If Stop/cancel arrived while removeWorktreeFn was running with deleteBranch=false, delete owned branch now!
      if (isCancelled()) {
        markCancelled();
        if (!branchAlreadyDeleted && runtime.repoRoot && runtime.branchCreatedByRun && runtime.branchName) {
          const rmLate = await this.removeWorktreeFn({
            repoRoot: runtime.repoRoot,
            worktreePath: null,
            branchName: runtime.branchName,
            deleteBranch: true,
            expectedBranchShas: runtime.ownedBranchShas,
          });
          this.recordBranchCleanupResult(runtime.conversationId, runtime.workerId, runtime.batchId, rmLate);
          branchAlreadyDeleted = true;
        }
      }

      // Clean up per-worker scratch dir (tmp + sqlite + empty parent)
      try {
        assertNoReparseInChain(runtime.scratchRoot);
        if (safeToRemove && fs.existsSync(runtime.scratchRoot)) {
          fs.rmSync(runtime.scratchRoot, {recursive: true, force: true});
          // Remove the batch folder only when the last sibling is gone.
          fs.rmdirSync(path.dirname(runtime.scratchRoot));
        }
      } catch {}

      closeScratch?.();
      changedFiles = changedFiles.map(redactEnv);
      scopeViolations = scopeViolations.map(redactEnv);
      diffStat = redactEnv(diffStat);
      // Publish full transcript attachment (secrets redacted, bounded)
      let transcriptAttachmentId: string | null = null;
      try {
        const transcript = redactWorkerSecrets(
          [
            `=== Cohavero Ephemeral Worker Transcript ===`,
            `Batch ID: ${runtime.batchId}`,
            `Worker ID: ${runtime.workerId} (${item.normalized.label})`,
            `Engine / Profile / Model: ${target.engine} / ${target.profileId} / ${target.model} (effort=${target.effort || 'default'})`,
            `Workspace: ${item.normalized.workspace}`,
            `Role: ${item.resolvedConfig.role ?? '(none)'}`,
            `Resolved config: ${JSON.stringify(item.resolvedConfig)}`,
            ...(revision ? [`Revision: ${JSON.stringify(revision)}`] : []),
            ...(whitespaceCheck ? [`Host whitespace/CRLF check: ${JSON.stringify(whitespaceCheck)}`] : []),
            `Branch: ${keepBranch ? runtime.branchName || '(none)' : '(discarded)'}`,
            `Commit: ${commitSha || '(none)'}`,
            `Status: ${finalStatus}`,
            `Exit code: ${exitCode === null ? 'n/a' : exitCode}${exitSignal ? ` (signal=${exitSignal})` : ''}`,
            `Goal: ${item.normalized.goal}`,
            ...(errorMessage ? [`Error: ${errorMessage}`] : []),
            ...(checksReport ? [checksSummaryLine(checksReport), 'checksReport: ' + JSON.stringify(checksReport)] : []),
            ...(activityLog || runtime.telemetry ? [
              '', '--- TELEMETRY & ACTIVITY LOG ---',
              ...(runtime.telemetry ? [JSON.stringify(runtime.telemetry)] : []),
              activityLog,
            ] : []),
            ...(changedFiles.length ? [`Changed files: ${changedFiles.join(', ')}`] : []),
            ...(scopeViolations.length ? [`Scope violations: ${scopeViolations.join(', ')}`] : []),
            ...(diffStat ? ['', '--- DIFF STAT ---', diffStat] : []),
            ...(verifyResult
              ? [
                  '',
                  '--- VERIFY COMMAND ---',
                  `Command: ${verifyResult.command}`,
                  `Exit: ${verifyResult.exitCode ?? 'null'} (timedOut=${verifyResult.timedOut}, durationMs=${verifyResult.durationMs})`,
                  ...(verifyResult.stdout.trim() ? ['[stdout]', verifyResult.stdout] : []),
                  ...(verifyResult.stderr.trim() ? ['[stderr]', verifyResult.stderr] : []),
                ]
              : []),
            '',
            '--- WORKER OUTPUT ---',
            rawOutput.trim() || rawStdout.trim() || '(empty)',
            ...(rawStderr.trim() ? ['', '--- STDERR ---', rawStderr] : []),
          ].join('\n'),
        );
        const buf = Buffer.from(transcript, 'utf8').subarray(0, MAX_WORKER_TRANSCRIPT_BYTES);
        const fileName = `worker-${item.normalized.label.replace(/[^A-Za-z0-9._-]+/g, '-')}-${runtime.workerId.slice(0, 8)}.txt`;
        const limit = Math.min(dataLimits(this.deps.cfg).attachmentBytes, MAX_WORKER_TRANSCRIPT_BYTES + 1024);
        const contentDb = sqliteStorageWritesEnabled()
          ? contentDatabasePath(this.deps.store.db, this.deps.cfg.work)
          : undefined;
        const att = await receiveAttachment(
          this.deps.store,
          this.deps.cfg.work,
          fileName,
          'text/plain; charset=utf-8',
          limit,
          Readable.from([buf]),
          this.deps.cfg.attachmentsPath,
          contentDb,
          {
            commit: (file, bindContentStore) => {
              this.deps.store.transaction(() => {
                bindContentStore();
                this.deps.store.addAttachment(file);
              });
            },
          },
        );
        transcriptAttachmentId = att.id;
      } catch {}

      // F6: If Stop/cancel arrived while publishing the transcript, delete the owned branch now!
      if (isCancelled()) {
        markCancelled();
        if (!branchAlreadyDeleted && runtime.repoRoot && runtime.branchCreatedByRun && runtime.branchName) {
          const rmAfterTranscript = await this.removeWorktreeFn({
            repoRoot: runtime.repoRoot,
            worktreePath: null,
            branchName: runtime.branchName,
            deleteBranch: true,
            expectedBranchShas: runtime.ownedBranchShas,
          });
          this.recordBranchCleanupResult(runtime.conversationId, runtime.workerId, runtime.batchId, rmAfterTranscript);
          branchAlreadyDeleted = true;
        }
      }

      const pendingFin: PendingWorkerFinalization = {
        projectId: item.projectId,
        label: item.normalized.label,
        workerId: runtime.workerId,
        batchId: runtime.batchId,
        conversationId: runtime.conversationId,
        taskId: item.taskId,
        repoRoot: runtime.repoRoot,
        branchName: runtime.branchName,
        ownedBranchToCleanup:
          !branchAlreadyDeleted && runtime.branchCreatedByRun && runtime.branchName ? runtime.branchName : null,
        branchCreatedByRun: runtime.branchCreatedByRun,
        ownedBranchShas: [...runtime.ownedBranchShas],
        status: isCancelled() ? 'cancelled' : finalStatus,
        effectiveBranch: !isCancelled() && keepBranch ? runtime.branchName : null,
        commitSha: isCancelled() ? null : commitSha,
        changedFiles,
        scopeViolations,
        diffStat,
        verifyResult,
        checksReport,
        checksExpectedHeadSha,
        revision,
        whitespaceCheck,
        summary, learnedPitfalls,
        errorMessage: isCancelled() ? runtime.cancelReason || 'Cancelled' : errorMessage,
        transcriptAttachmentId,
        finishedAt: new Date().toISOString(),
        attempts: 0,
        exhaustedLogged: false,
      };

      // Release profile & global concurrency slots BEFORE persisting/draining
      this.active.delete(runtime.workerId);
      const curCount = this.activeByProfile.get(runtime.profileId) || 0;
      if (curCount <= 1) this.activeByProfile.delete(runtime.profileId);
      else this.activeByProfile.set(runtime.profileId, curCount - 1);

      // P1-09: Persist computed terminal result, or queue in pendingFinalizations for tickRecovery retry!
      const persisted = this.commitWorkerFinalization(pendingFin);
      if (!persisted) {
        this.pendingFinalizations.set(pendingFin.workerId, pendingFin);
      }

      this.drainQueue();
      try {
        this.deps.notify(runtime.conversationId, true);
      } catch {}
    }
  }

  private patchBatchCardBestEffort(batch: WorkerBatchRecord, workers: readonly WorkerRunRecord[]): void {
    if (!batch.cardMessageId) return;
    const card = buildWorkerBatchCardSummary(batch, workers);
    try {
      this.deps.store.patchMessage(batch.cardMessageId, {
        text: cardFallbackText(card),
        workerBatch: card,
      });
    } catch {}
  }

  /**
   * Atomically persists a worker's terminal outcome together with its batch aggregate and
   * durable wake_state obligation in a single SQLite transaction (F1, F4, F5, F6).
   */
  private commitWorkerFinalization(pf: PendingWorkerFinalization): boolean {
    try {
      let alreadyTerminal = false;
      let committedAsCancelled = false;
      let updatedBatch: WorkerBatchRecord | null = null;
      let allWorkers: WorkerRunRecord[] = [];
      let allTerminal = false;
      let nextWakeState: WorkerWakeState = 'none';

      this.deps.store.transaction(() => {
        const curRow = this.deps.store.db
          .prepare('SELECT status FROM worker_runs WHERE id = ?')
          .get(pf.workerId) as {status?: string} | undefined;
        if (!curRow) {
          alreadyTerminal = true;
          return;
        }
        // F4: Never overwrite a terminal outcome that already committed to SQLite.
        if (isTerminalWorkerStatus(curRow.status as WorkerRunStatus)) {
          alreadyTerminal = true;
          return;
        }

        const dbStopping = curRow.status === 'stopping';
        const effectiveStatus: WorkerRunStatus =
          pf.status === 'cancelled' || dbStopping || this.shuttingDown ? 'cancelled' : pf.status;
        committedAsCancelled = effectiveStatus === 'cancelled';

        this.deps.store.db
          .prepare(
            `UPDATE worker_runs
             SET status = ?, worktree_path = NULL, branch_name = ?, commit_sha = ?,
                 changed_files_json = ?, scope_violations_json = ?, diff_stat = ?,
                 verify_result_json = ?, checks_report_json = ?, summary = ?, learned_pitfalls_json = ?, error_message = ?,
                 revision_json = ?, whitespace_check_json = ?,
                 transcript_attachment_id = ?, finished_at = ?
             WHERE id = ?`,
          )
          .run(
            effectiveStatus,
            committedAsCancelled ? null : pf.effectiveBranch,
            committedAsCancelled ? null : pf.commitSha,
            JSON.stringify(pf.changedFiles),
            JSON.stringify(pf.scopeViolations),
            pf.diffStat,
            pf.verifyResult ? JSON.stringify(pf.verifyResult) : null,
            pf.checksReport ? JSON.stringify(pf.checksReport) : null,
            pf.summary, JSON.stringify(pf.learnedPitfalls),
            committedAsCancelled ? pf.errorMessage || 'Cancelled' : pf.errorMessage,
            pf.revision ? JSON.stringify(pf.revision) : null,
            pf.whitespaceCheck ? JSON.stringify(pf.whitespaceCheck) : null,
            pf.transcriptAttachmentId,
            pf.finishedAt,
            pf.workerId,
          );

        if (!committedAsCancelled) {
          if (pf.checksReport && pf.checksReport.schemaError === null && pf.checksReport.checks.length) {
            recordTaskCheckReports(this.deps.store.db, {
              conversationId: pf.conversationId, projectId: pf.projectId, taskId: pf.taskId,
              workerId: pf.workerId, batchId: pf.batchId, expectedHeadSha: pf.checksExpectedHeadSha,
              verifyOk: Boolean(pf.verifyResult && pf.verifyResult.exitCode === 0 &&
                !pf.verifyResult.timedOut && !pf.verifyResult.aborted),
              bundle: pf.checksReport, nowIso: pf.finishedAt,
            });
          }
          if (pf.learnedPitfalls.length) {
            ingestPitfalls(this.deps.store.db, {
              projectId: pf.projectId, conversationId: pf.conversationId, taskId: pf.taskId,
              sourceKind: 'worker', sourceId: pf.workerId, sourceLabel: pf.label,
              pitfalls: pf.learnedPitfalls, nowIso: pf.finishedAt,
            });
          }
        }

        const batch = this.getBatch(pf.batchId);
        if (!batch) return;
        allWorkers = this.listWorkersForBatch(pf.batchId);
        const counts = deriveBatchStatus(allWorkers);
        allTerminal = counts.running === 0 && counts.queued === 0;
        const finishedAt = allTerminal ? batch.finishedAt || pf.finishedAt : null;

        let chatStopped = false;
        try {
          chatStopped = this.isConversationStopped(this.deps.store.get(pf.conversationId));
        } catch {}
        const cancelIntent = this.explicitCancelReasons.get(pf.batchId);

        // F5 (P1-09): Persist wake_state='pending' (or 'skipped') atomically inside the SAME
        // transaction as the terminal worker_runs write so no intermediate crash/error can ever
        // strand a completed worker with wake_state='none'!
        nextWakeState = batch.wakeState;
        if (
          this.shuttingDown ||
          chatStopped ||
          cancelIntent?.mode === 'batch' ||
          batch.wakeState === 'skipped'
        ) {
          nextWakeState = 'skipped';
        } else if (batch.wakeOn === 'each') {
          if (!(effectiveStatus === 'cancelled' && counts.status === 'cancelled') && !batch.notifiedWorkerIds.includes(pf.workerId)) {
            nextWakeState = 'pending';
          } else if (allTerminal && counts.status === 'cancelled') {
            nextWakeState = 'skipped';
          }
        } else if (allTerminal && batch.wakeState !== 'delivered') {
          nextWakeState = counts.status === 'cancelled' ? 'skipped' : 'pending';
        }

        this.deps.store.db
          .prepare(
            `UPDATE worker_batches
             SET status = ?, completed_count = ?, failed_count = ?, finished_at = ?, wake_state = ?
             WHERE id = ?`,
          )
          .run(counts.status, counts.completed, counts.failed, finishedAt, nextWakeState, pf.batchId);

        if (nextWakeState === 'skipped') {
          this.revokeQueuedWorkerResumeMessages(pf.conversationId, pf.batchId);
        }

        updatedBatch = {
          ...batch,
          status: counts.status,
          completedCount: counts.completed,
          failedCount: counts.failed,
          finishedAt,
          wakeState: nextWakeState,
        };
      });

      // Remove from pendingFinalizations IMMEDIATELY after TX commit so hasActiveForConversation
      // reflects the committed state before releaseStrandedWaitingChildrenIfNeeded checks it.
      this.pendingFinalizations.delete(pf.workerId);

      if (alreadyTerminal) {
        return true;
      }

      // F6: If late cancel or Stop overrode a branch we had kept, delete our owned branch using
      // the preserved ownedBranchToCleanup identity (never nullified by effectiveBranch = null!).
      if (committedAsCancelled && pf.ownedBranchToCleanup && pf.branchCreatedByRun && pf.repoRoot) {
        const branchToDelete = pf.ownedBranchToCleanup;
        pf.ownedBranchToCleanup = null;
        void this.removeWorktreeFn({
          repoRoot: pf.repoRoot,
          worktreePath: null,
          branchName: branchToDelete,
          deleteBranch: true,
          expectedBranchShas: pf.ownedBranchShas,
        })
          .then((res) => this.recordBranchCleanupResult(pf.conversationId, pf.workerId, pf.batchId, res))
          .catch(() => {});
      }

      if (updatedBatch) {
        const batchAfter = updatedBatch as WorkerBatchRecord;
        this.patchBatchCardBestEffort(batchAfter, allWorkers);

        // F1 (P1-01): When the last worker of an explicitly-cancelled batch reaches terminal state
        // (including late completion after cancelWorker's await timeout, or partial/failed batch cancel),
        // release a stranded waiting_children parent into explicit manual waiting_owner.
        if (allTerminal && !this.shuttingDown) {
          const cancelIntent = this.explicitCancelReasons.get(pf.batchId);
          if (cancelIntent) {
            this.explicitCancelReasons.delete(pf.batchId);
            if (cancelIntent.mode === 'batch' || batchAfter.status === 'cancelled') {
              this.releaseStrandedWaitingChildrenIfNeeded(
                pf.conversationId,
                batchAfter.taskId,
                cancelIntent.reason,
                batchAfter.status,
              );
            }
          }
        }

        if (!this.shuttingDown && batchAfter.wakeState === 'pending') {
          const finalRecord = allWorkers.find((w) => w.id === pf.workerId);
          if (batchAfter.wakeOn === 'each' && finalRecord && isTerminalWorkerStatus(finalRecord.status)) {
            this.deliverWake(batchAfter, allWorkers, finalRecord);
          } else if (allTerminal) {
            this.deliverWake(batchAfter, allWorkers);
          }
        }
      }

      return true;
    } catch {
      return false;
    }
  }

  private syncBatchAndCard(batchId: string): WorkerBatchRecord | null {
    const batch = this.getBatch(batchId);
    if (!batch) return null;
    const workers = this.listWorkersForBatch(batchId);
    const counts = deriveBatchStatus(workers);
    const allTerminal = counts.running === 0 && counts.queued === 0;
    const finishedAt = allTerminal ? batch.finishedAt || new Date().toISOString() : null;

    this.deps.store.db
      .prepare(
        `UPDATE worker_batches
         SET status = ?, completed_count = ?, failed_count = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(counts.status, counts.completed, counts.failed, finishedAt, batchId);

    const updatedBatch: WorkerBatchRecord = {
      ...batch,
      status: counts.status,
      completedCount: counts.completed,
      failedCount: counts.failed,
      finishedAt,
    };

    if (batch.cardMessageId) {
      const card = buildWorkerBatchCardSummary(updatedBatch, workers);
      try {
        this.deps.store.patchMessage(batch.cardMessageId, {
          text: cardFallbackText(card),
          workerBatch: card,
        });
      } catch {}
    }

    return updatedBatch;
  }

  private maybeWakeParent(batchId: string, justFinishedWorker?: WorkerRunRecord): void {
    const batch = this.getBatch(batchId);
    if (!batch || !batch.taskId) return;
    if (batch.wakeState === 'skipped') return;

    const workers = this.listWorkersForBatch(batchId);
    const counts = deriveBatchStatus(workers);
    const allDone = counts.running === 0 && counts.queued === 0;

    if (batch.wakeOn === 'each' && justFinishedWorker && isTerminalWorkerStatus(justFinishedWorker.status)) {
      if (justFinishedWorker.status === 'cancelled' && batch.status === 'cancelled') return;
      if (batch.notifiedWorkerIds.includes(justFinishedWorker.id)) return;
      // P1-09: Mark wake_state='pending' durably BEFORE enqueueing so transient enqueue failure retries cleanly!
      try {
        this.deps.store.db
          .prepare("UPDATE worker_batches SET wake_state = 'pending' WHERE id = ? AND wake_state IN ('none', 'delivered')")
          .run(batch.id);
      } catch {}
      const freshBatch = this.getBatch(batchId);
      if (freshBatch && freshBatch.wakeState === 'pending') {
        this.deliverWake(freshBatch, workers, justFinishedWorker);
      }
      return;
    }

    if (batch.wakeOn === 'all' && allDone && batch.wakeState !== 'delivered') {
      if (batch.status === 'cancelled') {
        this.deps.store.db
          .prepare("UPDATE worker_batches SET wake_state = 'skipped' WHERE id = ?")
          .run(batch.id);
        return;
      }
      this.deps.store.db
        .prepare("UPDATE worker_batches SET wake_state = 'pending' WHERE id = ? AND wake_state = 'none'")
        .run(batch.id);
      const freshBatch = this.getBatch(batchId);
      if (freshBatch && freshBatch.wakeState === 'pending') {
        this.deliverWake(freshBatch, workers);
      }
    }
  }

  private deliverWake(
    batch: WorkerBatchRecord,
    workers: readonly WorkerRunRecord[],
    singleWorker?: WorkerRunRecord,
  ): boolean {
    try {
      if (!batch.taskId) return false;
      const chat = this.deps.store.get(batch.conversationId);
      const currentStopRev = this.getStopRevision(chat);

      const skipWake = (eventTitle?: string): false => {
        this.deps.store.transaction(() => {
          this.deps.store.db
            .prepare("UPDATE worker_batches SET wake_state = 'skipped' WHERE id = ?")
            .run(batch.id);
          this.revokeQueuedWorkerResumeMessages(batch.conversationId, batch.id);
        });
        if (eventTitle) {
          this.deps.event(batch.conversationId, 'workers', eventTitle, {
            batchId: batch.id,
            taskId: batch.taskId,
          });
          this.deps.notify(batch.conversationId, true);
        }
        return false;
      };

      if (this.isConversationStopped(chat)) return skipWake();
      if (batch.stopRevision !== null && (!currentStopRev || currentStopRev !== batch.stopRevision)) {
        return skipWake();
      }
      if (
        this.deps.workspaceMail
          .blockingIncomingWorks(batch.conversationId)
          .some(
            (w) =>
              w.origin !== 'chat' &&
              w.conversationId === batch.conversationId &&
              ['uncertain', 'waiting_owner'].includes(w.status),
          )
      ) {
        return skipWake();
      }

      const activeTask = this.deps.ownerTasks.current(batch.conversationId);
      const taskStillOpen =
        batch.taskId === (chat.activeTaskId || '') &&
        Boolean(activeTask && activeTask.id === batch.taskId && !['completed', 'cancelled'].includes(activeTask.status));
      if (!taskStillOpen || !activeTask) return skipWake();

      // P1-02: NEVER override explicit waiting_owner, open owner requests, reconciling, or UNKNOWN holds!
      // Preserve the owner wait and keep the finished results visible on the batch card.
      if (
        ['waiting_owner', 'reconciling', 'paused_by_owner'].includes(chat.status) ||
        ['waiting_owner', 'uncertain'].includes(activeTask.status) ||
        isApplicationOrEffectUnknownHold(chat, this.deps.store.db) ||
        Boolean(this.deps.hasPendingRequests?.(chat.id))
      ) {
        return skipWake(
          'Worker batch finished while lane requires owner input or reconciliation; result preserved on card',
        );
      }

      const seed = singleWorker
        ? `worker-resume:${batch.id}:${singleWorker.id}`
        : `worker-resume:${batch.id}:all`;
      const resumeId = deterministicUuid(seed);
      const latestOwner = latestOwnerInstructionId(this.deps.store, batch.conversationId, batch.taskId);
      const receipt: SelfContinueReceipt = {
        version: 1,
        kind: 'worker_resume',
        batchId: batch.id,
        ...(singleWorker ? {workerId: singleWorker.id} : {}),
        taskId: batch.taskId,
        ownerInputId: batch.ownerInputId || latestOwner || '',
        resumeId,
        createdAt: new Date().toISOString(),
      };
      const text = buildWakeText(batch, workers, singleWorker);
      const attachments = (singleWorker ? [singleWorker] : workers)
        .map((w) => w.transcriptAttachmentId)
        .filter((a): a is string => Boolean(a));

      let shouldPump = false;
      this.deps.store.transaction(() => {
        const already = this.deps.store.message(resumeId);
        if (!already) {
          this.deps.store.enqueue(batch.conversationId, resumeId, text, attachments, {
            role: 'system',
            sender: SYSTEM_SENDER_WORKERS,
            deliveryMode: 'after_step',
            taskId: batch.taskId!,
          });
          this.deps.store.patchMessage(resumeId, {selfContinue: receipt});
          shouldPump = true;
        } else if (already.status === 'queued') {
          shouldPump = true;
        }
        if (shouldPump) {
          const cur = this.deps.store.get(batch.conversationId);
          // P1-02: Only wake from waiting_children or completed; NEVER clear waiting_owner/reconciling/UNKNOWN!
          if (
            ['waiting_children', 'completed'].includes(cur.status) &&
            !isApplicationOrEffectUnknownHold(cur, this.deps.store.db)
          ) {
            this.deps.store.update(batch.conversationId, {status: 'idle', error: null});
          }
        }
        if (singleWorker) {
          const nextNotified = Array.from(new Set([...batch.notifiedWorkerIds, singleWorker.id]));
          const allDone = workers.every((w) => isTerminalWorkerStatus(w.status));
          const allNotified = workers.every((w) => !isTerminalWorkerStatus(w.status) || nextNotified.includes(w.id));
          this.deps.store.db
            .prepare(
              `UPDATE worker_batches
               SET notified_worker_ids_json = ?, wake_state = ?
               WHERE id = ?`,
            )
            .run(JSON.stringify(nextNotified), allDone && allNotified ? 'delivered' : 'pending', batch.id);
        } else {
          this.deps.store.db
            .prepare("UPDATE worker_batches SET wake_state = 'delivered' WHERE id = ?")
            .run(batch.id);
        }
      });

      if (shouldPump) {
        this.deps.triggerPump(batch.conversationId);
        this.deps.notify(batch.conversationId, true);
      }
      return shouldPump;
    } catch {
      // Leave wake_state = 'pending' so tickRecovery retries delivery with the exact same deterministic resumeId (P1-09)
      return false;
    }
  }

  /**
   * F1 (P1-01): When an explicit cancel (NOT owner Stop / project pause) finishes the last remaining
   * worker while batch wake delivery is suppressed, release a stranded `waiting_children` parent
   * into explicit manual `waiting_owner` (never auto-launching a turn, never clearing active sibling
   * children such as mail or sidecar audits).
   */
  private releaseStrandedWaitingChildrenIfNeeded(
    conversationId: string,
    taskId: string | null,
    reason: string,
    batchStatus: WorkerBatchStatus = 'cancelled',
  ): void {
    if (!taskId || this.shuttingDown) return;
    try {
      const chat = this.deps.store.get(conversationId);
      if (this.isConversationStopped(chat)) return;
      if (chat.status !== 'waiting_children' || chat.activeTaskId !== taskId) return;

      const activeTask = this.deps.ownerTasks.current(conversationId);
      if (!activeTask || activeTask.id !== taskId || activeTask.status !== 'waiting_children') return;

      const openMailChildren = this.deps.workspaceMail
        .children(taskId)
        .some((c) => !['completed', 'cancelled'].includes(c.status));
      const otherActiveChildren = Boolean(this.deps.hasOtherActiveChildren?.(conversationId, taskId));
      if (openMailChildren || otherActiveChildren || this.hasActiveForConversation(conversationId, taskId)) return;

      const notice =
        batchStatus === 'cancelled'
          ? `All workers in the batch were cancelled (${reason}). Send a message or click Continue to proceed.`
          : `Worker batch was cancelled (${reason}); finished results remain on the batch card. Send a message or click Continue to proceed.`;
      this.deps.store.transaction(() => {
        const w = structuredClone(activeTask);
        w.status = 'waiting_owner';
        w.reason = notice;
        w.updatedAt = Date.now();
        this.deps.workspaceMail.save(w);
        this.deps.store.update(conversationId, {status: 'waiting_owner', error: notice});
      });
      this.deps.event(conversationId, 'workers', 'Released waiting_children after explicit worker cancellation', {
        taskId,
        reason,
        batchStatus,
      });
      this.deps.notify(conversationId, true);
    } catch {}
  }

  private revokeQueuedWorkerResumeMessages(conversationId: string, batchId?: string): void {
    try {
      const queued = this.deps.store.queuedMessages(conversationId);
      for (const m of queued) {
        if (m.selfContinue?.kind !== 'worker_resume') continue;
        if (batchId && m.selfContinue.batchId !== batchId) continue;
        this.deps.store.patchMessage(m.id, {status: 'cancelled'});
      }
    } catch {}
  }

  /**
   * Atomically revokes all pending/queued worker wakes inside the owner Stop or project pause transaction.
   */
  revokeDurableWakesInTx(conversationId: string): void {
    this.deps.store.db
      .prepare(
        "UPDATE worker_batches SET wake_state = 'skipped' WHERE conversation_id = ? AND wake_state IN ('none', 'pending')",
      )
      .run(conversationId);
    this.revokeQueuedWorkerResumeMessages(conversationId);
  }

  async cancelWorker(params: {
    conversationId: string;
    workerId?: string;
    batchId?: string;
    reason?: string;
  }): Promise<{cancelledWorkerIds: string[]; batch?: WorkerBatchRecord | null; workers?: WorkerRunRecord[]}> {
    const reason = (params.reason || 'Cancelled').trim().slice(0, 240);
    const targetWorkerIds = new Set<string>();
    let targetBatchId: string | null = params.batchId || null;

    if (params.workerId) {
      const w = this.getWorker(params.workerId, params.conversationId);
      if (!w) throw Object.assign(new Error('Worker not found in this chat'), {status: 404, code: 'WORKER_NOT_FOUND'});
      // P2-03: When both batchId and workerId are provided, require exact batch ownership!
      if (params.batchId && w.batchId !== params.batchId) {
        throw Object.assign(
          new Error(`Worker "${params.workerId}" does not belong to batch "${params.batchId}"`),
          {status: 404, code: 'WORKER_BATCH_MISMATCH'},
        );
      }
      targetBatchId = w.batchId;
      // F4: Never target or overwrite a worker whose terminal outcome is already committed in DB.
      if (!isTerminalWorkerStatus(w.status)) {
        targetWorkerIds.add(w.id);
      }
    } else if (params.batchId) {
      const b = this.getBatch(params.batchId, params.conversationId);
      if (!b) throw Object.assign(new Error('Worker batch not found in this chat'), {status: 404, code: 'WORKER_BATCH_NOT_FOUND'});
      for (const w of this.listWorkersForBatch(b.id)) {
        if (!isTerminalWorkerStatus(w.status)) targetWorkerIds.add(w.id);
      }
    } else {
      throw Object.assign(new Error('Specify workerId or batchId to cancel.'), {
        status: 400,
        code: 'WORKER_REQUEST_INVALID',
      });
    }

    // F1: Repeating cancel on an already finished batch/worker must NOT alter wake_state or revoke queued wakes.
    if (targetWorkerIds.size === 0) {
      return {
        cancelledWorkerIds: [],
        batch: targetBatchId ? this.getBatch(targetBatchId, params.conversationId) : null,
        workers: targetBatchId ? this.listWorkersForBatch(targetBatchId) : undefined,
      };
    }

    const cancelledNow: string[] = [];
    const waitPromises: Promise<void>[] = [];
    const pendingCancelledToCommit: PendingWorkerFinalization[] = [];
    const now = new Date().toISOString();

    // 1. Remove queued items immediately
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (targetWorkerIds.has(this.queue[i].workerId)) {
        const q = this.queue.splice(i, 1)[0];
        try {
          this.deps.store.db
            .prepare("UPDATE worker_runs SET status = 'cancelled', error_message = ?, finished_at = ? WHERE id = ? AND status = 'queued'")
            .run(reason, now, q.workerId);
        } catch {}
        cancelledNow.push(q.workerId);
      }
    }

    // 2. Abort running items synchronously
    for (const wid of targetWorkerIds) {
      const run = this.active.get(wid);
      if (!run) continue;
      run.cancelReason = reason;
      try {
        this.deps.store.db
          .prepare("UPDATE worker_runs SET status = 'stopping' WHERE id = ? AND status = 'running'")
          .run(wid);
      } catch {}
      run.controller.abort();
      if (!run.wsl) killWorkerProcessTree(run.child);
      cancelledNow.push(wid);
      waitPromises.push(run.promise);
    }

    // 3. F4 & F6: Cancel deferred uncommitted finalizations before they can commit a stale success,
    // while preserving ownedBranchToCleanup so the run's git branch is still deleted safely!
    for (const wid of targetWorkerIds) {
      const pf = this.pendingFinalizations.get(wid);
      if (!pf) continue;
      pf.status = 'cancelled';
      pf.effectiveBranch = null;
      pf.commitSha = null;
      pf.errorMessage = reason;
      cancelledNow.push(wid);
      pendingCancelledToCommit.push(pf);
    }

    if (cancelledNow.length === 0) {
      return {
        cancelledWorkerIds: [],
        batch: targetBatchId ? this.getBatch(targetBatchId, params.conversationId) : null,
        workers: targetBatchId ? this.listWorkersForBatch(targetBatchId) : undefined,
      };
    }

    if (targetBatchId) {
      const existingIntent = this.explicitCancelReasons.get(targetBatchId);
      if (!params.workerId) {
        this.explicitCancelReasons.set(targetBatchId, {mode: 'batch', reason});
        try {
          this.deps.store.db
            .prepare("UPDATE worker_batches SET wake_state = 'skipped' WHERE id = ?")
            .run(targetBatchId);
          this.revokeQueuedWorkerResumeMessages(params.conversationId, targetBatchId);
        } catch {}
      } else if (existingIntent?.mode !== 'batch') {
        this.explicitCancelReasons.set(targetBatchId, {mode: 'worker', reason});
      }

      // Attempt immediate persistence of any cancelled pendingFinalizations; if DB is still
      // failing transiently they stay in pendingFinalizations with status='cancelled' for tickRecovery.
      for (const pf of pendingCancelledToCommit) {
        this.commitWorkerFinalization(pf);
      }

      try {
        this.syncBatchAndCard(targetBatchId);
        this.deps.notify(params.conversationId, true);
      } catch {}
    }

    if (waitPromises.length > 0) {
      await Promise.race([
        Promise.allSettled(waitPromises),
        new Promise((r) => setTimeout(r, this.cancelAwaitTimeoutMs)),
      ]);
    }

    if (targetBatchId) {
      try {
        const updatedBatch = this.syncBatchAndCard(targetBatchId);
        const workersAfter = this.listWorkersForBatch(targetBatchId);
        const countsAfter = deriveBatchStatus(workersAfter);
        const hasDeferredForBatch = Array.from(this.pendingFinalizations.values()).some(
          (pf) => pf.batchId === targetBatchId,
        );
        const allTerminalNow = countsAfter.running === 0 && countsAfter.queued === 0 && !hasDeferredForBatch;

        if (updatedBatch && allTerminalNow) {
          const cancelIntent = this.explicitCancelReasons.get(targetBatchId);
          if (cancelIntent) {
            this.explicitCancelReasons.delete(targetBatchId);
            if (cancelIntent.mode === 'batch' || updatedBatch.status === 'cancelled') {
              this.deps.store.db
                .prepare("UPDATE worker_batches SET wake_state = 'skipped' WHERE id = ?")
                .run(targetBatchId);
              this.revokeQueuedWorkerResumeMessages(params.conversationId, targetBatchId);
              this.releaseStrandedWaitingChildrenIfNeeded(
                params.conversationId,
                updatedBatch.taskId,
                cancelIntent.reason,
                updatedBatch.status,
              );
            } else if (params.workerId) {
              const wAfter = this.getWorker(params.workerId, params.conversationId);
              if (wAfter) this.maybeWakeParent(targetBatchId, wAfter);
            }
          }
        }
        this.deps.notify(params.conversationId, true);
      } catch {}
    }

    return {
      cancelledWorkerIds: Array.from(new Set(cancelledNow)),
      batch: targetBatchId ? this.getBatch(targetBatchId, params.conversationId) : null,
      workers: targetBatchId ? this.listWorkersForBatch(targetBatchId) : undefined,
    };
  }

  /**
   * Snapshots and aborts all queued/active workers for a conversation synchronously before awaiting
   * child process termination (used by owner Stop and project pause).
   */
  cancelForConversation(conversationId: string, reason = 'Stopped by owner'): Promise<void> {
    const affectedBatches = new Set<string>();
    const waitPromises: Promise<void>[] = [];
    const pendingToCommit: PendingWorkerFinalization[] = [];
    const now = new Date().toISOString();

    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i].conversationId === conversationId) {
        const q = this.queue.splice(i, 1)[0];
        affectedBatches.add(q.batchId);
        try {
          this.deps.store.db
            .prepare("UPDATE worker_runs SET status = 'cancelled', error_message = ?, finished_at = ? WHERE id = ? AND status = 'queued'")
            .run(reason, now, q.workerId);
        } catch {}
      }
    }

    for (const run of this.active.values()) {
      if (run.conversationId !== conversationId) continue;
      affectedBatches.add(run.batchId);
      run.cancelReason = reason;
      try {
        this.deps.store.db
          .prepare("UPDATE worker_runs SET status = 'stopping' WHERE id = ? AND status = 'running'")
          .run(run.workerId);
      } catch {}
      run.controller.abort();
      if (!run.wsl) killWorkerProcessTree(run.child);
      waitPromises.push(run.promise);
    }

    for (const pf of this.pendingFinalizations.values()) {
      if (pf.conversationId !== conversationId) continue;
      affectedBatches.add(pf.batchId);
      // F6: Preserve ownedBranchToCleanup so commitWorkerFinalization still deletes the owned branch!
      pf.status = 'cancelled';
      pf.effectiveBranch = null;
      pf.commitSha = null;
      pf.errorMessage = reason;
      pendingToCommit.push(pf);
    }

    for (const batchId of affectedBatches) {
      // Stop supersedes explicit cancel release logic: lane stays paused_by_owner.
      this.explicitCancelReasons.delete(batchId);
      try {
        this.deps.store.db
          .prepare("UPDATE worker_batches SET wake_state = 'skipped' WHERE id = ?")
          .run(batchId);
        this.revokeQueuedWorkerResumeMessages(conversationId, batchId);
        this.syncBatchAndCard(batchId);
      } catch {}
    }

    for (const pf of pendingToCommit) {
      this.commitWorkerFinalization(pf);
    }

    if (affectedBatches.size > 0) {
      try {
        this.deps.notify(conversationId, true);
      } catch {}
    }

    return (async () => {
      if (waitPromises.length > 0) {
        await Promise.race([
          Promise.allSettled(waitPromises),
          new Promise((r) => setTimeout(r, this.cancelAwaitTimeoutMs)),
        ]);
      }
      for (const batchId of affectedBatches) {
        try {
          this.syncBatchAndCard(batchId);
        } catch {}
      }
      if (affectedBatches.size > 0) {
        try {
          this.deps.notify(conversationId, true);
        } catch {}
      }
    })();
  }

  /**
   * Startup reconciliation (P1-08): marks any non-terminal persisted workers from a previous crashed
   * manager process as `cancelled` without auto-replay. Only removes stale worktree directories
   * verified to reside inside THIS instance's current scratch root with a real `.git` worktree link
   * (never touching an original host's worktree when booting a restored staging copy!).
   */
  reconcileStaleOnStartup(): void {
    const staleRuns = this.deps.store.db
      .prepare("SELECT * FROM worker_runs WHERE status IN ('queued', 'running', 'stopping')")
      .all()
      .map(rowToWorker);

    const roots: string[] = [];
    try {
      for (const base of workerScratchBases(this.deps.cfg)) {
        try {
          assertNoReparseInChain(base);
          roots.push(fs.realpathSync(base));
        } catch { /* Missing or unsafe volumes are never cleanup candidates. */ }
      }
    } catch { /* No approved roots. */ }

    const affectedBatches = new Set<string>();
    const pruneDirs = new Set<string>();
    const now = new Date().toISOString();

    for (const run of staleRuns) {
      affectedBatches.add(run.batchId);
      let cleanedPath = false;
      if (run.worktreePath) {
        const canClean = (() => {
          if (!roots.length) return false;
          try {
            if (!fs.existsSync(run.worktreePath!)) return false;
            assertNoReparseInChain(run.worktreePath!);
            const realTarget = fs.realpathSync(run.worktreePath!);
            if (!roots.some(root => isWithinStorageRoot(root, realTarget) && root !== realTarget)) {
              return false;
            }
            // Confirm it is an actual git worktree (regular `.git` pointer file) owned by this scratch root
            const gitMarker = path.join(realTarget, '.git');
            return fs.existsSync(gitMarker) && fs.lstatSync(gitMarker).isFile();
          } catch {
            return false;
          }
        })();

        if (canClean) {
          try {
            detachWorktreeIgnoredDirLinks(path.dirname(run.worktreePath));
            fs.rmSync(run.worktreePath, {recursive: true, force: true});
            cleanedPath = true;
            if (run.baseWorkdir) pruneDirs.add(run.baseWorkdir);
          } catch {}
        } else if (fs.existsSync(run.worktreePath)) {
          try {
            this.deps.event(
              run.conversationId,
              'workers',
              'Skipped stale worker worktree cleanup outside current instance scratch root',
              {workerId: run.id, batchId: run.batchId},
            );
          } catch {}
        }
      }

      this.deps.store.db
        .prepare(
          `UPDATE worker_runs
           SET status = 'cancelled', worktree_path = NULL,
               error_message = COALESCE(error_message, 'Interrupted by manager restart (no automatic replay)'),
               finished_at = COALESCE(finished_at, ?)
           WHERE id = ?`,
        )
        .run(now, run.id);

      if (cleanedPath && run.baseWorkdir) {
        pruneDirs.add(run.baseWorkdir);
      }
    }

    try {
      // The legacy backfill only checks the ledger, so exclude cancelled partial reports too.
      this.deps.store.db.exec(`
        INSERT OR IGNORE INTO pitfalls_inbox_worker_runs (project_id, source_id)
        SELECT project_id, id FROM worker_runs WHERE status = 'cancelled' AND learned_pitfalls_json <> '[]'
      `);
      backfillPitfallsFromWorkerRuns(this.deps.store.db, 500);
    } catch { /* Inbox recovery must not block worker reconciliation. */ }
    try {
      backfillPitfallsFromAuditRuns(this.deps.store.db, 500);
    } catch { /* The audit inbox can be retried independently on restart. */ }

    for (const dir of pruneDirs) {
      void pruneGitWorktrees(dir).catch(() => {});
    }

    const staleBatches = this.deps.store.db
      .prepare("SELECT id FROM worker_batches WHERE status IN ('running', 'stopping') OR wake_state = 'pending'")
      .all() as Array<{id: string}>;

    for (const b of staleBatches) {
      affectedBatches.add(b.id);
    }

    for (const batchId of affectedBatches) {
      this.deps.store.db
        .prepare("UPDATE worker_batches SET wake_state = 'skipped' WHERE id = ?")
        .run(batchId);
      this.syncBatchAndCard(batchId);
    }
  }

  /**
   * Periodic recovery tick (P1-09):
   * 1. Retries failed terminal DB finalizations without re-executing workers.
   * 2. Retries durable `wake_state='pending'` wake deliveries with deterministic `resumeId`.
   * 3. Drains any queued workers whose slots or transient DB locks cleared.
   */
  tickRecovery(): void {
    if (this.shuttingDown) return;

    // 1. Flush pending terminal finalizations (F5: NEVER drop uncommitted terminal workers after
    // MAX_FINALIZATION_RECOVERY_ATTEMPTS; log one diagnostic event and keep retrying until SQLite recovers!)
    for (const [wid, pf] of Array.from(this.pendingFinalizations.entries())) {
      pf.attempts++;
      const ok = this.commitWorkerFinalization(pf);
      if (ok) {
        this.pendingFinalizations.delete(wid);
        try {
          this.deps.notify(pf.conversationId, true);
        } catch {}
      } else if (pf.attempts >= MAX_FINALIZATION_RECOVERY_ATTEMPTS && !pf.exhaustedLogged) {
        pf.exhaustedLogged = true;
        try {
          this.deps.event(
            pf.conversationId,
            'workers',
            'Delayed persisting worker terminal result; continuing background retries',
            {workerId: pf.workerId, batchId: pf.batchId, status: pf.status, attempts: pf.attempts},
          );
        } catch {}
      }
    }

    // 2. Retry durable pending wakes (both wakeOn='all' and wakeOn='each')
    try {
      const pendingBatches = this.deps.store.db
        .prepare("SELECT * FROM worker_batches WHERE wake_state = 'pending'")
        .all()
        .map(rowToBatch);
      for (const batch of pendingBatches) {
        const workers = this.listWorkersForBatch(batch.id);
        if (batch.wakeOn === 'each') {
          const unnotified = workers.filter(
            (w) => isTerminalWorkerStatus(w.status) && !batch.notifiedWorkerIds.includes(w.id),
          );
          if (unnotified.length === 0) {
            if (workers.every((w) => isTerminalWorkerStatus(w.status))) {
              this.deps.store.db
                .prepare("UPDATE worker_batches SET wake_state = 'delivered' WHERE id = ? AND wake_state = 'pending'")
                .run(batch.id);
            }
          } else {
            for (const w of unnotified) {
              const refreshed = this.getBatch(batch.id);
              if (!refreshed || refreshed.wakeState !== 'pending') break;
              this.deliverWake(refreshed, workers, w);
            }
          }
        } else if (workers.every((w) => isTerminalWorkerStatus(w.status))) {
          this.deliverWake(batch, workers);
        }
      }
    } catch {}

    // 3. Drain queued workers
    if (this.queue.length > 0) {
      this.drainQueue();
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const now = new Date().toISOString();
    const affectedBatches = new Set<string>();

    while (this.queue.length > 0) {
      const q = this.queue.pop()!;
      affectedBatches.add(q.batchId);
      try {
        this.deps.store.db
          .prepare("UPDATE worker_runs SET status = 'cancelled', error_message = ?, finished_at = ? WHERE id = ? AND status = 'queued'")
          .run('Cancelled by manager shutdown', now, q.workerId);
      } catch {}
    }

    const waitPromises: Promise<void>[] = [];
    for (const run of this.active.values()) {
      affectedBatches.add(run.batchId);
      run.cancelReason = 'Cancelled by manager shutdown';
      run.controller.abort();
      if (!run.wsl) waitPromises.push(killWorkerProcessTree(run.child));
      waitPromises.push(run.promise);
    }

    if (waitPromises.length > 0) {
      const shutdownWaitMs = WINDOWS_TREE_KILL_TIMEOUT_MS + WINDOWS_TASKKILL_TIMEOUT_MS + 3_000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(waitPromises),
          new Promise<void>((r) => {
            timer = setTimeout(r, shutdownWaitMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    for (const batchId of affectedBatches) {
      try {
        this.deps.store.db
          .prepare("UPDATE worker_batches SET wake_state = 'skipped' WHERE id = ?")
          .run(batchId);
        this.syncBatchAndCard(batchId);
      } catch {}
    }
  }

  formatBatchView(batch: WorkerBatchRecord, workers: readonly WorkerRunRecord[]) {
    const counts = deriveBatchStatus(workers);
    return {
      batchId: batch.id,
      status: batch.status,
      wakeOn: batch.wakeOn,
      wakeState: batch.wakeState,
      counts,
      createdAt: batch.createdAt,
      finishedAt: batch.finishedAt,
      workers: workers.map(serializePublicWorker),
    };
  }
}
