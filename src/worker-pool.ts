import fs from 'node:fs';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createHash, randomUUID} from 'node:crypto';
import type {ChildProcess} from 'node:child_process';
import type {Config} from './config.ts';
import type {Store} from './store.ts';
import {dataLimits} from './data-limits.ts';
import {receiveAttachment} from './attachment-storage.ts';
import {contentDatabasePath} from './storage-objects.ts';
import {sqliteStorageWritesEnabled} from './content-storage.ts';
import type {WorkspaceMail} from './workspace-mail.ts';
import type {OwnerTasks} from './owner-tasks.ts';
import type {Capacity} from './capacity.ts';
import type {Conversation, Engine, Profile} from './types.ts';
import {registerDrainChild, type DrainChild, type DrainMember} from './service-lifecycle.ts';
import {isLaneEffectivelyStopped, isProjectStoppedInDb} from './owner-stop-store.ts';
import {resolveAuditWorkdir} from './sidecar-audit-context.ts';
import {computeFallbackStopRevision} from './sidecar-audit-stop-guard.ts';
import {latestOwnerInstructionId, type SelfContinueReceipt} from './manual-self-continue.ts';
import {SYSTEM_SENDER_WORKERS} from './system-facts.ts';
import {
  buildWorkerBatchCardSummary,
  DEFAULT_WORKER_TIMEOUT_SECONDS,
  deriveBatchStatus,
  installWorkerPoolSchema,
  isTerminalWorkerStatus,
  MAX_WORKER_SUMMARY_CHARS,
  MAX_WORKER_TRANSCRIPT_BYTES,
  normalizeStartWorkersRequest,
  redactWorkerSecrets,
  type ActiveWorkerPoolSummary,
  type NormalizedWorkerItemRequest,
  type StartWorkerItemRequest,
  type StartWorkersBatchRequest,
  type WorkerBatchCardSummary,
  type WorkerBatchRecord,
  type WorkerBatchStatus,
  type WorkerRunRecord,
  type WorkerRunStatus,
  type WorkerVerifyResult,
  type WorkerWakeMode,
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
  createWorkerWorktree,
  inspectWorktreeChanges,
  killWorkerProcessTree,
  pruneGitWorktrees,
  removeWorkerWorktree,
  resolveGitBaseCommit,
  resolveGitRepoRoot,
  runWorkerVerifyCommand,
} from './worker-pool-git.ts';
import {
  buildIsolatedWorkerEnv,
  createDefaultWorkerExecutor,
  resolveWorkerPoolScratchBase,
  type WorkerEngineExecutor,
} from './worker-pool-exec.ts';

export interface WorkerPoolDeps {
  cfg: Config;
  store: Store;
  workspaceMail: WorkspaceMail;
  ownerTasks: OwnerTasks;
  capacity?: Capacity;
  allProfiles: () => Profile[];
  isLaneStopped: (c: Conversation) => boolean;
  isProjectStopped: (c: Pick<Conversation, 'id' | 'project'>) => boolean;
  stopRevision?: (c: Conversation) => string | null;
  notify: (id: string, list?: boolean, catalog?: boolean) => void;
  event: (id: string, type: string, title: string, value?: any) => void;
  triggerPump: (conversationId: string) => void;
  execWorker?: WorkerEngineExecutor;
  verifyRunner?: typeof runWorkerVerifyCommand;
  timeoutMs?: number;
}

interface ActiveWorkerRuntime {
  workerId: string;
  batchId: string;
  conversationId: string;
  profileId: string;
  repoRoot: string | null;
  worktreePath: string | null;
  branchName: string | null;
  baseSha: string | null;
  scratchRoot: string;
  controller: AbortController;
  child: ChildProcess | null;
  drainChild: DrainChild | null;
  cancelReason: string | null;
  promise: Promise<void>;
}

interface QueuedWorkerItem {
  workerId: string;
  batchId: string;
  conversationId: string;
  repoRoot: string | null;
  baseSha: string | null;
  normalized: NormalizedWorkerItemRequest;
}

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
  let verifyResult: WorkerVerifyResult | null = null;
  if (row.verify_result_json) {
    try {
      verifyResult = JSON.parse(row.verify_result_json);
    } catch {}
  }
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
    verifyResult,
    summary: String(row.summary || ''),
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

function buildWorkerPrompt(item: NormalizedWorkerItemRequest, workspaceMode: WorkerWorkspaceMode): string {
  const lines = [
    `You are an ephemeral Cohavero development worker (label: ${item.label}).`,
    `Mode: ${workspaceMode === 'worktree' ? 'isolated git worktree (workspace-write)' : 'read-only analysis'}.`,
    '',
    'Goal:',
    item.goal,
  ];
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
  );
  return lines.join('\n');
}

function serializePublicWorker(w: WorkerRunRecord) {
  return {
    workerId: w.id,
    batchId: w.batchId,
    label: w.label,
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
    errorMessage: w.errorMessage,
    transcriptAttachmentId: w.transcriptAttachmentId,
    createdAt: w.createdAt,
    startedAt: w.startedAt,
    finishedAt: w.finishedAt,
  };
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
      ...(w.branchName ? [`  branch: ${w.branchName}${w.commitSha ? ` (${w.commitSha.slice(0, 12)})` : ''}`] : []),
      ...(w.changedFiles.length ? [`  changedFiles (${w.changedFiles.length}): ${w.changedFiles.slice(0, 20).join(', ')}`] : []),
      ...(w.scopeViolations.length ? [`  scopeViolations: ${w.scopeViolations.join(', ')}`] : []),
      ...(w.verifyResult
        ? [
            `  verify: exitCode=${w.verifyResult.exitCode ?? 'null'}${w.verifyResult.timedOut ? ' (timeout)' : ''} (${w.verifyResult.durationMs}ms)`,
          ]
        : []),
      ...(w.diffStat ? [`  diffStat: ${w.diffStat.replace(/\s+/g, ' ').slice(0, 400)}`] : []),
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
  private readonly jitterGate = new ProfileSpawnJitterGate();
  private readonly execWorker: WorkerEngineExecutor;
  private readonly verifyRunner: typeof runWorkerVerifyCommand;
  private readonly explicitTimeoutMs?: number;
  private shuttingDown = false;

  constructor(private readonly deps: WorkerPoolDeps) {
    installWorkerPoolSchema(deps.store.db);
    this.execWorker = deps.execWorker ?? createDefaultWorkerExecutor(deps.cfg);
    this.verifyRunner = deps.verifyRunner ?? runWorkerVerifyCommand;
    this.explicitTimeoutMs = deps.timeoutMs;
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

  hasActiveWorkers(): boolean {
    return this.active.size > 0 || this.queue.length > 0;
  }

  hasActiveForConversation(conversationId: string, taskId?: string): boolean {
    for (const run of this.active.values()) {
      if (run.conversationId !== conversationId) continue;
      if (!taskId) return true;
      const b = this.getBatch(run.batchId, conversationId);
      if (b?.taskId === taskId) return true;
    }
    for (const q of this.queue) {
      if (q.conversationId !== conversationId) continue;
      if (!taskId) return true;
      const b = this.getBatch(q.batchId, conversationId);
      if (b?.taskId === taskId) return true;
    }
    return false;
  }

  activeSummaryForConversation(conversationId: string): ActiveWorkerPoolSummary | null {
    const activeBatchIds = new Set<string>();
    for (const run of this.active.values()) {
      if (run.conversationId === conversationId) activeBatchIds.add(run.batchId);
    }
    for (const q of this.queue) {
      if (q.conversationId === conversationId) activeBatchIds.add(q.batchId);
    }
    if (activeBatchIds.size === 0) return null;

    let latest: ActiveWorkerPoolSummary | null = null;
    for (const batchId of activeBatchIds) {
      const batch = this.getBatch(batchId, conversationId);
      if (!batch) continue;
      const workers = this.listWorkersForBatch(batchId);
      const counts = deriveBatchStatus(workers);
      const summary: ActiveWorkerPoolSummary = {
        batchId: batch.id,
        status: batch.status === 'stopping' ? 'stopping' : 'running',
        total: counts.total,
        completed: counts.completed,
        running: counts.running,
        queued: counts.queued,
        failed: counts.failed,
        startedAt: batch.createdAt,
      };
      if (!latest || summary.startedAt >= latest.startedAt) {
        latest = summary;
      }
    }
    return latest;
  }

  activeFingerprint(): string {
    if (this.active.size === 0 && this.queue.length === 0) return 'wp0';
    const runningParts = Array.from(this.active.values())
      .map((r) => `${r.batchId}:${r.workerId}:${r.cancelReason ? 's' : 'r'}`)
      .sort();
    const queuedParts = this.queue.map((q) => `${q.batchId}:${q.workerId}:q`).sort();
    return `wp:${runningParts.join(',')}|${queuedParts.join(',')}`;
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

  listBatchesForConversation(conversationId: string, limit = 20): Array<{batch: WorkerBatchRecord; workers: WorkerRunRecord[]}> {
    const rows = this.deps.store.db
      .prepare('SELECT * FROM worker_batches WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(conversationId, Math.max(1, Math.min(100, limit)));
    return rows.map((r) => {
      const batch = rowToBatch(r);
      return {batch, workers: this.listWorkersForBatch(batch.id)};
    });
  }

  async startBatch(params: {
    conversationId: string;
    request: StartWorkersBatchRequest;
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

    const chat = this.deps.store.get(params.conversationId);
    const projectStopped =
      this.deps.isProjectStopped(chat) ||
      isProjectStoppedInDb(this.deps.store.db, chat.project || `personal:${chat.id}`);
    const laneStopped =
      this.deps.isLaneStopped(chat) ||
      isLaneEffectivelyStopped(this.deps.store.db, chat) ||
      Boolean(chat.ownerStop?.stopped) ||
      chat.status === 'paused_by_owner';

    if (laneStopped || projectStopped) {
      throw Object.assign(new Error('Cannot start workers while the chat or project is stopped by owner.'), {
        status: 409,
        code: 'STOPPED',
      });
    }

    const activeTask = this.deps.ownerTasks.current(chat.id);
    if (!activeTask || ['completed', 'cancelled'].includes(activeTask.status) || activeTask.id !== chat.activeTaskId) {
      throw Object.assign(
        new Error('start_workers requires an active owner task in this chat.'),
        {status: 409, code: 'NO_ACTIVE_TASK'},
      );
    }

    // Check explicit idempotency key BEFORE validating workdirs or allocating resources
    if (normalized.intentKey) {
      const existingRow = this.deps.store.db
        .prepare('SELECT * FROM worker_batches WHERE conversation_id = ? AND intent_key = ?')
        .get(chat.id, normalized.intentKey);
      if (existingRow) {
        const existing = rowToBatch(existingRow);
        if (existing.requestHash !== normalized.requestHash) {
          throw Object.assign(
            new Error(`Worker batch key "${normalized.intentKey}" already exists with a different payload.`),
            {status: 409, code: 'WORKER_BATCH_CONFLICT'},
          );
        }
        return {batch: existing, workers: this.listWorkersForBatch(existing.id), duplicate: true};
      }
    }

    const stopRevisionBeforeAsync = this.getStopRevision(chat);
    const allProfiles = this.deps.allProfiles();
    const sameProjectCwds = this.deps.store
      .conversations()
      .filter((c) => c.project && c.project === chat.project && c.cwd)
      .map((c) => c.cwd);

    // Validate EVERY worker upfront (profile allowlist + scoped workdir + git repo/baseRef for worktree mode)
    const preparedWorkers: Array<{
      normalized: NormalizedWorkerItemRequest;
      effectiveWorkdir: string;
      repoRoot: string | null;
      baseSha: string | null;
    }> = [];

    for (const item of normalized.workers) {
      const elig = validateWorkerPoolRequestEligibility({
        cfg: this.deps.cfg,
        allProfiles,
        requestedEngine: item.engine,
        requestedProfile: item.profile,
      });
      if (!elig.ok) {
        throw Object.assign(new Error(elig.reason), {status: elig.status, code: elig.code});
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
      let baseSha: string | null = null;
      if (item.workspace === 'worktree') {
        repoRoot = await resolveGitRepoRoot(effectiveWorkdir);
        baseSha = await resolveGitBaseCommit(repoRoot, item.baseRef);
      }

      preparedWorkers.push({normalized: item, effectiveWorkdir, repoRoot, baseSha});
    }

    // Re-check Stop and stopRevision after async git resolution (prevents Stop->Resume ABA race)
    const freshChat = this.deps.store.get(chat.id);
    const stopRevision = this.getStopRevision(freshChat);
    if (
      this.shuttingDown ||
      this.deps.isLaneStopped(freshChat) ||
      this.deps.isProjectStopped(freshChat) ||
      freshChat.status === 'paused_by_owner' ||
      (stopRevisionBeforeAsync !== null && stopRevision !== stopRevisionBeforeAsync)
    ) {
      throw Object.assign(new Error('Chat or project was stopped before worker batch could start.'), {
        status: 409,
        code: 'STOPPED',
      });
    }

    const batchId = randomUUID();
    const intentKey = normalized.intentKey || `auto-${batchId}`;
    const ownerInputId = latestOwnerInstructionId(this.deps.store, freshChat.id, activeTask.id);
    const createdAt = new Date().toISOString();
    const projectId = freshChat.project || `personal:${freshChat.id}`;
    const cardMessageId = randomUUID();

    const workerRecords: WorkerRunRecord[] = preparedWorkers.map((pw) => {
      const workerId = randomUUID();
      const shortId = workerId.slice(0, 8);
      return {
        id: workerId,
        batchId,
        conversationId: freshChat.id,
        projectId,
        taskId: activeTask.id,
        label: pw.normalized.label,
        workspaceMode: pw.normalized.workspace,
        baseWorkdir: pw.effectiveWorkdir,
        worktreePath: null,
        branchName: pw.normalized.workspace === 'worktree' ? `worker/${shortId}` : null,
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
      taskId: activeTask.id,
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

    // Atomic SQLite persistence (with unique-key duplicate race guard)
    try {
      this.deps.store.transaction(() => {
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
            request_json, created_at, started_at, finished_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
          );
        }

        this.deps.store.reply(freshChat.id, cardMessageId, cardFallbackText(card), 'completed', {
          role: 'system',
          sender: SYSTEM_SENDER_WORKERS,
          taskId: activeTask.id,
          workerBatch: card,
        });
      });
    } catch (err: any) {
      if (normalized.intentKey && /UNIQUE constraint failed/i.test(String(err?.message || err))) {
        const dup = this.deps.store.db
          .prepare('SELECT * FROM worker_batches WHERE conversation_id = ? AND intent_key = ?')
          .get(freshChat.id, normalized.intentKey);
        if (dup) {
          const existing = rowToBatch(dup);
          if (existing.requestHash !== normalized.requestHash) {
            throw Object.assign(
              new Error(`Worker batch key "${normalized.intentKey}" already exists with a different payload.`),
              {status: 409, code: 'WORKER_BATCH_CONFLICT'},
            );
          }
          return {batch: existing, workers: this.listWorkersForBatch(existing.id), duplicate: true};
        }
      }
      throw err;
    }

    for (let i = 0; i < workerRecords.length; i++) {
      this.queue.push({
        workerId: workerRecords[i].id,
        batchId,
        conversationId: freshChat.id,
        repoRoot: preparedWorkers[i].repoRoot,
        baseSha: preparedWorkers[i].baseSha,
        normalized: preparedWorkers[i].normalized,
      });
    }

    this.deps.event(freshChat.id, 'workers', `Started worker batch (${workerRecords.length} workers)`, {
      batchId,
      wakeOn: normalized.wakeOn,
      count: workerRecords.length,
    });
    this.drainQueue();
    this.deps.notify(freshChat.id, true);

    return {
      batch: this.getBatch(batchId, freshChat.id) ?? batchRecord,
      workers: this.listWorkersForBatch(batchId),
      duplicate: false,
    };
  }

  private drainQueue(): void {
    if (this.shuttingDown || this.queue.length === 0) return;

    const allProfiles = this.deps.allProfiles();
    let idx = 0;
    while (idx < this.queue.length) {
      if (this.shuttingDown) break;
      const item = this.queue[idx];
      const outcome = selectWorkerTarget({
        cfg: this.deps.cfg,
        allProfiles,
        capacity: this.deps.capacity,
        activeByProfile: this.activeByProfile,
        activeGlobalCount: this.active.size,
        requestedEngine: item.normalized.engine,
        requestedProfile: item.normalized.profile,
        requestedModel: item.normalized.model,
        requestedEffort: item.normalized.effort,
      });

      if (outcome.kind === 'busy') {
        idx++;
        continue;
      }

      // Remove item from queue either for launch or failure
      this.queue.splice(idx, 1);

      if (outcome.kind === 'unavailable') {
        this.finalizeQueuedFailure(item, outcome.reason);
        continue;
      }

      this.launchWorker(item, outcome.target);
    }
  }

  private finalizeQueuedFailure(item: QueuedWorkerItem, reason: string): void {
    const now = new Date().toISOString();
    const safeErr = redactWorkerSecrets(reason).slice(0, 600);
    this.deps.store.db
      .prepare('UPDATE worker_runs SET status = ?, error_message = ?, finished_at = ? WHERE id = ? AND status = ?')
      .run('failed', safeErr, now, item.workerId, 'queued');
    this.syncBatchAndCard(item.batchId);
    const updated = this.getWorker(item.workerId);
    if (updated) this.maybeWakeParent(item.batchId, updated);
    this.deps.notify(item.conversationId, true);
  }

  private launchWorker(item: QueuedWorkerItem, target: ResolvedWorkerTarget): void {
    const scratchBase = resolveWorkerPoolScratchBase(this.deps.cfg);
    const scratchRoot = path.join(scratchBase, item.batchId.slice(0, 12), item.workerId.slice(0, 12));
    const startedAt = new Date().toISOString();

    const prevCount = this.activeByProfile.get(target.profileId) || 0;
    this.activeByProfile.set(target.profileId, prevCount + 1);

    this.deps.store.db
      .prepare(
        `UPDATE worker_runs
         SET status = 'running', engine = ?, profile = ?, model = ?, effort = ?, started_at = ?
         WHERE id = ?`,
      )
      .run(target.engine, target.profileId, target.model, target.effort, startedAt, item.workerId);
    this.syncBatchAndCard(item.batchId);
    this.deps.notify(item.conversationId, true);

    const controller = new AbortController();
    const rec = this.getWorker(item.workerId);
    const runtime: ActiveWorkerRuntime = {
      workerId: item.workerId,
      batchId: item.batchId,
      conversationId: item.conversationId,
      profileId: target.profileId,
      repoRoot: item.repoRoot,
      worktreePath: null,
      branchName: rec?.branchName ?? null,
      baseSha: item.baseSha,
      scratchRoot,
      controller,
      child: null,
      drainChild: null,
      cancelReason: null,
      promise: Promise.resolve(),
    };

    this.active.set(item.workerId, runtime);
    runtime.promise = this.executeWorker(runtime, item, target).catch(() => {});
  }

  private async executeWorker(
    runtime: ActiveWorkerRuntime,
    item: QueuedWorkerItem,
    target: ResolvedWorkerTarget,
  ): Promise<void> {
    const poolCfg = getWorkerPoolConfig(this.deps.cfg);
    const {minMs, maxMs} = poolCfg ? getSpawnJitterRange(poolCfg) : {minMs: 0, maxMs: 0};

    let finalStatus: WorkerRunStatus = 'failed';
    let summary = '';
    let errorMessage: string | null = null;
    let changedFiles: string[] = [];
    let scopeViolations: string[] = [];
    let diffStat = '';
    let commitSha: string | null = null;
    let keepBranch = false;
    let verifyResult: WorkerVerifyResult | null = null;
    let rawOutput = '';
    let rawStdout = '';
    let rawStderr = '';
    let exitCode: number | null = null;
    let exitSignal: string | null = null;

    const bindChild = (child: ChildProcess | null) => {
      runtime.child = child;
      runtime.drainChild = child
        ? registerDrainChild(child, this.deps.cfg.python)
        : null;
    };

    try {
      await this.jitterGate.waitIfNeeded(target.profileId, minMs, maxMs, runtime.controller.signal);

      if (runtime.controller.signal.aborted || runtime.cancelReason || this.shuttingDown) {
        finalStatus = 'cancelled';
        errorMessage = runtime.cancelReason || 'Cancelled';
        return;
      }

      fs.mkdirSync(runtime.scratchRoot, {recursive: true});

      let execCwd = item.normalized.workdir || this.getWorker(item.workerId)?.baseWorkdir || '';
      if (item.normalized.workspace === 'worktree') {
        if (!runtime.repoRoot || !runtime.baseSha || !runtime.branchName) {
          throw new Error('Missing Git repository context for worktree worker.');
        }
        const scratchBase = resolveWorkerPoolScratchBase(this.deps.cfg);
        const wtPath = path.join(runtime.scratchRoot, 'wt');
        const created = await createWorkerWorktree({
          repoRoot: runtime.repoRoot,
          worktreeRootBase: scratchBase,
          worktreePath: wtPath,
          branchName: runtime.branchName,
          baseSha: runtime.baseSha,
        });
        runtime.worktreePath = created.worktreePath;
        execCwd = created.worktreePath;
        this.deps.store.db
          .prepare('UPDATE worker_runs SET worktree_path = ? WHERE id = ?')
          .run(created.worktreePath, runtime.workerId);
      }

      if (runtime.controller.signal.aborted || runtime.cancelReason || this.shuttingDown) {
        finalStatus = 'cancelled';
        errorMessage = runtime.cancelReason || 'Cancelled';
        return;
      }

      const timeoutMs = this.explicitTimeoutMs ?? item.normalized.timeoutSeconds * 1000;
      const prompt = buildWorkerPrompt(item.normalized, item.normalized.workspace);
      const execRes = await this.execWorker({
        batchId: runtime.batchId,
        workerId: runtime.workerId,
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
        signal: runtime.controller.signal,
        onChild: bindChild,
      });

      rawOutput = execRes.rawOutput;
      rawStdout = execRes.stdout;
      rawStderr = execRes.stderr;
      exitCode = execRes.exitCode;
      exitSignal = execRes.exitSignal;
      summary = redactWorkerSecrets(rawOutput.trim()).slice(0, MAX_WORKER_SUMMARY_CHARS);

      if (execRes.aborted || runtime.controller.signal.aborted || runtime.cancelReason || this.shuttingDown) {
        finalStatus = 'cancelled';
        errorMessage = runtime.cancelReason || 'Cancelled';
        return;
      }
      if (execRes.timedOut) {
        finalStatus = 'timeout';
        errorMessage = `Worker timed out after ${Math.round(timeoutMs / 1000)}s.`;
        return;
      }
      if (execRes.exitCode !== 0) {
        finalStatus = 'failed';
        errorMessage = redactWorkerSecrets(
          rawStderr.trim().slice(-500) || `Worker process exited with code ${execRes.exitCode ?? 'null'}.`,
        );
        return;
      }

      if (item.normalized.workspace === 'worktree' && runtime.worktreePath && runtime.baseSha) {
        const inspection = await inspectWorktreeChanges({
          worktreePath: runtime.worktreePath,
          baseSha: runtime.baseSha,
          allowedPaths: item.normalized.allowedPaths,
        });
        changedFiles = inspection.changedFiles;
        scopeViolations = inspection.scopeViolations;
        diffStat = inspection.diffStat;

        if (scopeViolations.length > 0) {
          finalStatus = 'scope_violation';
          errorMessage = `Worker modified files outside allowedPaths: ${scopeViolations.join(', ')}`;
          keepBranch = false;
          return;
        }

        if (item.normalized.verifyCommand) {
          const verifyTemp = path.join(runtime.scratchRoot, 'verify-tmp');
          fs.mkdirSync(verifyTemp, {recursive: true});
          const verifyEnv = buildIsolatedWorkerEnv({
            engine: target.engine,
            profilePath: target.profile.path,
            tempDir: verifyTemp,
          });
          verifyResult = await this.verifyRunner({
            cfg: this.deps.cfg,
            command: item.normalized.verifyCommand,
            cwd: runtime.worktreePath,
            env: verifyEnv,
            timeoutMs: Math.min(timeoutMs, 300_000),
            signal: runtime.controller.signal,
            onChild: bindChild,
          });

          if (verifyResult.aborted || runtime.controller.signal.aborted || runtime.cancelReason || this.shuttingDown) {
            finalStatus = 'cancelled';
            errorMessage = runtime.cancelReason || 'Cancelled during verification';
            keepBranch = false;
            return;
          }

          // Re-inspect after verifyCommand in case verification wrote stray untracked files outside allowedPaths
          const postVerify = await inspectWorktreeChanges({
            worktreePath: runtime.worktreePath,
            baseSha: runtime.baseSha,
            allowedPaths: item.normalized.allowedPaths,
          });
          changedFiles = postVerify.changedFiles;
          diffStat = postVerify.diffStat;
          if (postVerify.scopeViolations.length > 0) {
            scopeViolations = postVerify.scopeViolations;
            finalStatus = 'scope_violation';
            errorMessage = `Verification produced files outside allowedPaths: ${scopeViolations.join(', ')}`;
            keepBranch = false;
            return;
          }
        }

        // Commit verified in-scope changes onto the worker branch when there are changes
        if (changedFiles.length > 0) {
          const committed = await commitVerifiedWorktreeChanges({
            worktreePath: runtime.worktreePath,
            label: item.normalized.label,
            goal: item.normalized.goal,
            baseSha: runtime.baseSha,
          });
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
      }

      finalStatus = 'completed';
    } catch (err: any) {
      if (runtime.controller.signal.aborted || runtime.cancelReason || this.shuttingDown) {
        finalStatus = 'cancelled';
        errorMessage = runtime.cancelReason || 'Cancelled';
      } else {
        finalStatus = 'failed';
        errorMessage = redactWorkerSecrets(String(err?.message || err || 'Worker execution failed')).slice(0, 600);
      }
      keepBranch = false;
    } finally {
      bindChild(null);

      // Remove temporary worktree directory (and delete rejected/empty branches)
      if (runtime.repoRoot && (runtime.worktreePath || (!keepBranch && runtime.branchName))) {
        await removeWorkerWorktree({
          repoRoot: runtime.repoRoot,
          worktreePath: runtime.worktreePath,
          branchName: runtime.branchName,
          deleteBranch: !keepBranch,
        });
      }

      // Clean up per-worker scratch dir (tmp + sqlite + empty parent)
      try {
        if (fs.existsSync(runtime.scratchRoot)) {
          fs.rmSync(runtime.scratchRoot, {recursive: true, force: true});
        }
      } catch {}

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
            `Branch: ${keepBranch ? runtime.branchName || '(none)' : '(discarded)'}`,
            `Commit: ${commitSha || '(none)'}`,
            `Status: ${finalStatus}`,
            `Exit code: ${exitCode === null ? 'n/a' : exitCode}${exitSignal ? ` (signal=${exitSignal})` : ''}`,
            `Goal: ${item.normalized.goal}`,
            ...(errorMessage ? [`Error: ${errorMessage}`] : []),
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

      const finishedAt = new Date().toISOString();
      const effectiveBranch = keepBranch ? runtime.branchName : null;

      try {
        this.deps.store.db
          .prepare(
            `UPDATE worker_runs
             SET status = ?, worktree_path = NULL, branch_name = ?, commit_sha = ?,
                 changed_files_json = ?, scope_violations_json = ?, diff_stat = ?,
                 verify_result_json = ?, summary = ?, error_message = ?,
                 transcript_attachment_id = ?, finished_at = ?
             WHERE id = ?`,
          )
          .run(
            finalStatus,
            effectiveBranch,
            commitSha,
            JSON.stringify(changedFiles),
            JSON.stringify(scopeViolations),
            diffStat,
            verifyResult ? JSON.stringify(verifyResult) : null,
            summary,
            errorMessage,
            transcriptAttachmentId,
            finishedAt,
            runtime.workerId,
          );
      } catch {}

      // Release profile & global concurrency slots BEFORE draining queue
      this.active.delete(runtime.workerId);
      const curCount = this.activeByProfile.get(runtime.profileId) || 0;
      if (curCount <= 1) this.activeByProfile.delete(runtime.profileId);
      else this.activeByProfile.set(runtime.profileId, curCount - 1);

      this.syncBatchAndCard(runtime.batchId);

      const finalRecord = this.getWorker(runtime.workerId);
      if (finalRecord && !this.shuttingDown) {
        this.maybeWakeParent(runtime.batchId, finalRecord);
      }

      this.drainQueue();
      this.deps.notify(runtime.conversationId, true);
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
      this.deliverWake(batch, workers, justFinishedWorker);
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
      const projectStopped =
        this.deps.isProjectStopped(chat) ||
        isProjectStoppedInDb(this.deps.store.db, chat.project || `personal:${chat.id}`);
      const laneStopped =
        this.deps.isLaneStopped(chat) ||
        isLaneEffectivelyStopped(this.deps.store.db, chat) ||
        Boolean(chat.ownerStop?.stopped) ||
        chat.status === 'paused_by_owner';

      const skipWake = (): false => {
        this.deps.store.transaction(() => {
          this.deps.store.db
            .prepare("UPDATE worker_batches SET wake_state = 'skipped' WHERE id = ?")
            .run(batch.id);
          this.revokeQueuedWorkerResumeMessages(batch.conversationId, batch.id);
        });
        return false;
      };

      if (laneStopped || projectStopped) return skipWake();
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
      if (!taskStillOpen) return skipWake();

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
          if (['waiting_children', 'waiting_owner', 'completed'].includes(cur.status)) {
            this.deps.store.update(batch.conversationId, {status: 'idle', error: null});
          }
        }
        if (singleWorker) {
          const nextNotified = Array.from(new Set([...batch.notifiedWorkerIds, singleWorker.id]));
          const allDone = workers.every((w) => isTerminalWorkerStatus(w.status));
          this.deps.store.db
            .prepare(
              `UPDATE worker_batches
               SET notified_worker_ids_json = ?, wake_state = ?
               WHERE id = ?`,
            )
            .run(JSON.stringify(nextNotified), allDone ? 'delivered' : 'pending', batch.id);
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
      return false;
    }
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
      targetWorkerIds.add(w.id);
      targetBatchId = w.batchId;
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

    const cancelledNow: string[] = [];
    const waitPromises: Promise<void>[] = [];
    const now = new Date().toISOString();

    // 1. Remove queued items immediately
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (targetWorkerIds.has(this.queue[i].workerId)) {
        const q = this.queue.splice(i, 1)[0];
        this.deps.store.db
          .prepare("UPDATE worker_runs SET status = 'cancelled', error_message = ?, finished_at = ? WHERE id = ? AND status = 'queued'")
          .run(reason, now, q.workerId);
        cancelledNow.push(q.workerId);
      }
    }

    // 2. Abort running items synchronously
    for (const wid of targetWorkerIds) {
      const run = this.active.get(wid);
      if (!run) continue;
      run.cancelReason = reason;
      this.deps.store.db
        .prepare("UPDATE worker_runs SET status = 'stopping' WHERE id = ? AND status = 'running'")
        .run(wid);
      run.controller.abort();
      killWorkerProcessTree(run.child);
      cancelledNow.push(wid);
      waitPromises.push(run.promise);
    }

    if (targetBatchId) {
      if (!params.workerId) {
        this.deps.store.db
          .prepare("UPDATE worker_batches SET wake_state = 'skipped' WHERE id = ?")
          .run(targetBatchId);
        this.revokeQueuedWorkerResumeMessages(params.conversationId, targetBatchId);
      }
      this.syncBatchAndCard(targetBatchId);
      this.deps.notify(params.conversationId, true);
    }

    if (waitPromises.length > 0) {
      await Promise.race([
        Promise.allSettled(waitPromises),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
    }

    if (targetBatchId) {
      this.syncBatchAndCard(targetBatchId);
      if (params.workerId) {
        const wAfter = this.getWorker(params.workerId, params.conversationId);
        if (wAfter) this.maybeWakeParent(targetBatchId, wAfter);
      }
      this.deps.notify(params.conversationId, true);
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
    const now = new Date().toISOString();

    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i].conversationId === conversationId) {
        const q = this.queue.splice(i, 1)[0];
        affectedBatches.add(q.batchId);
        this.deps.store.db
          .prepare("UPDATE worker_runs SET status = 'cancelled', error_message = ?, finished_at = ? WHERE id = ? AND status = 'queued'")
          .run(reason, now, q.workerId);
      }
    }

    for (const run of this.active.values()) {
      if (run.conversationId !== conversationId) continue;
      affectedBatches.add(run.batchId);
      run.cancelReason = reason;
      this.deps.store.db
        .prepare("UPDATE worker_runs SET status = 'stopping' WHERE id = ? AND status = 'running'")
        .run(run.workerId);
      run.controller.abort();
      killWorkerProcessTree(run.child);
      waitPromises.push(run.promise);
    }

    for (const batchId of affectedBatches) {
      this.deps.store.db
        .prepare("UPDATE worker_batches SET wake_state = 'skipped' WHERE id = ?")
        .run(batchId);
      this.revokeQueuedWorkerResumeMessages(conversationId, batchId);
      this.syncBatchAndCard(batchId);
    }
    if (affectedBatches.size > 0) {
      this.deps.notify(conversationId, true);
    }

    return (async () => {
      if (waitPromises.length > 0) {
        await Promise.race([
          Promise.allSettled(waitPromises),
          new Promise((r) => setTimeout(r, 4000)),
        ]);
      }
      for (const batchId of affectedBatches) {
        this.syncBatchAndCard(batchId);
      }
      if (affectedBatches.size > 0) {
        this.deps.notify(conversationId, true);
      }
    })();
  }

  /**
   * Startup reconciliation: marks any non-terminal persisted workers from a previous crashed
   * manager process as `cancelled` without auto-replay, cleans up leftover worktrees, and updates cards.
   */
  reconcileStaleOnStartup(): void {
    const staleRuns = this.deps.store.db
      .prepare("SELECT * FROM worker_runs WHERE status IN ('queued', 'running', 'stopping')")
      .all()
      .map(rowToWorker);

    const affectedBatches = new Set<string>();
    const pruneDirs = new Set<string>();
    const now = new Date().toISOString();

    for (const run of staleRuns) {
      affectedBatches.add(run.batchId);
      if (run.worktreePath && fs.existsSync(run.worktreePath)) {
        try {
          fs.rmSync(run.worktreePath, {recursive: true, force: true});
          if (run.baseWorkdir) pruneDirs.add(run.baseWorkdir);
        } catch {}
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
    }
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

  tickRecovery(): void {
    if (this.shuttingDown) return;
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
      killWorkerProcessTree(run.child);
      waitPromises.push(run.promise);
    }

    if (waitPromises.length > 0) {
      await Promise.race([
        Promise.allSettled(waitPromises),
        new Promise((r) => setTimeout(r, 8000)),
      ]);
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
