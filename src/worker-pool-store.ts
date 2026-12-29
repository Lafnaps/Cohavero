import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {isSafeCheckText, summarizeChecksBundleForCard, type ValidatedChecksBundleV1} from './checks-v1.ts';
import {assertNoReparseInChain, isWithinStorageRoot} from './storage-routing.ts';
import type {Engine} from './types.ts';
import type {ResolvedWorkerConfigSnapshot} from './worker-pool-defaults.ts';
import type {HostWhitespaceCheckResult} from './worker-pool-git.ts';
import {
  deriveBatchStatus, redactWorkerSecrets,
  type NormalizedWorkerItemRequest, type StartWorkerItemRequest, type WorkerBatchCardSummary,
  type WorkerBatchRecord, type WorkerBatchStatus, type WorkerRevisionVerification, type WorkerRunRecord,
  type WorkerRunStatus, type WorkerVerifyResult, type WorkerWakeState, type WorkerWorkspaceMode,
} from './worker-pool-schema.ts';

export function deterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 32).split('');
  hex[12] = '4';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

// Preserve nullable SQLite TEXT values and treat missing columns as NULL.
function nullableText(value: unknown): string | null {
  return (value ?? null) as string | null;
}

export function rowToBatch(row: Record<string, unknown>): WorkerBatchRecord {
  let notifiedWorkerIds: string[] = [];
  try {
    const parsed: unknown = JSON.parse((row.notified_worker_ids_json || '[]') as string);
    if (Array.isArray(parsed)) notifiedWorkerIds = parsed.map(String);
  } catch {}
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    projectId: String(row.project_id),
    taskId: nullableText(row.task_id),
    ownerInputId: nullableText(row.owner_input_id),
    intentKey: String(row.intent_key),
    requestHash: String(row.request_hash),
    wakeOn: row.wake_on === 'each' ? 'each' : 'all',
    status: row.status as WorkerBatchStatus,
    stopRevision: nullableText(row.stop_revision),
    cardMessageId: nullableText(row.card_message_id),
    wakeState: (row.wake_state || 'none') as WorkerWakeState,
    notifiedWorkerIds,
    totalCount: Number(row.total_count || 0),
    completedCount: Number(row.completed_count || 0),
    failedCount: Number(row.failed_count || 0),
    createdAt: String(row.created_at),
    finishedAt: nullableText(row.finished_at),
  };
}

export function rowToWorker(row: Record<string, unknown>): WorkerRunRecord {
  const parseArr = (raw: unknown): string[] => {
    try {
      const p: unknown = JSON.parse(String(raw || '[]'));
      return Array.isArray(p) ? p.map(String) : [];
    } catch {
      return [];
    }
  };
  const parseResult = <T>(raw: unknown): T | null => {
    try {
      return raw ? JSON.parse(raw as string) as T : null;
    } catch {
      return null;
    }
  };
  const resolvedConfig = parseResult<ResolvedWorkerConfigSnapshot>(row.resolved_config_json);
  let request: StartWorkerItemRequest = {goal: ''};
  try {
    request = JSON.parse(row.request_json as string);
  } catch {}
  return {
    id: String(row.id),
    batchId: String(row.batch_id),
    conversationId: String(row.conversation_id),
    projectId: String(row.project_id),
    taskId: nullableText(row.task_id),
    label: String(row.label),
    workspaceMode: row.workspace_mode === 'read_only' ? 'read_only' : 'worktree',
    baseWorkdir: String(row.base_workdir),
    worktreePath: nullableText(row.worktree_path),
    branchName: nullableText(row.branch_name),
    baseRef: nullableText(row.base_ref),
    commitSha: nullableText(row.commit_sha),
    engine: (row.engine ?? null) as Engine | null,
    profile: nullableText(row.profile),
    model: nullableText(row.model),
    effort: String(row.effort || ''),
    status: row.status as WorkerRunStatus,
    allowedPaths: parseArr(row.allowed_paths_json),
    changedFiles: parseArr(row.changed_files_json),
    scopeViolations: parseArr(row.scope_violations_json),
    diffStat: String(row.diff_stat || ''),
    verifyCommand: nullableText(row.verify_command),
    verifyResult: parseResult<WorkerVerifyResult>(row.verify_result_json),
    checksReport: parseResult<ValidatedChecksBundleV1>(row.checks_report_json),
    role: resolvedConfig?.role ?? null,
    resolvedConfig,
    revision: parseResult<WorkerRevisionVerification>(row.revision_json),
    whitespaceCheck: parseResult<HostWhitespaceCheckResult>(row.whitespace_check_json),
    summary: String(row.summary || ''),
    learnedPitfalls: JSON.parse(String(row.learned_pitfalls_json || '[]')),
    errorMessage: nullableText(row.error_message),
    transcriptAttachmentId: nullableText(row.transcript_attachment_id),
    request,
    createdAt: String(row.created_at),
    startedAt: nullableText(row.started_at),
    finishedAt: nullableText(row.finished_at),
  };
}

export function cardFallbackText(card: WorkerBatchCardSummary): string {
  return `Worker batch (${card.completed}/${card.total} completed, status=${card.status})`;
}

export function readOnlyCheckoutCwd(worktreePath: string | null, subdir: string, resolvedSha: string): string {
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
export function workerOutputRedactor(env: Record<string, string>): (text: string) => string {
  const values = [...new Set(Object.values(env).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!values.length) return (text: string) => text;
  const pattern = new RegExp(values.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  return (text: string) => text.replace(pattern, '[REDACTED]');
}

// Scrub producer text before either SQLite projection. Never substitute into
// serialized JSON, where a short environment value could change a SHA or verdict.
export function redactCheckDiagnostics(bundle: ValidatedChecksBundleV1, redactEnv: (value: string) => string): ValidatedChecksBundleV1 {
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

export function buildWorkerPrompt(item: NormalizedWorkerItemRequest, workspaceMode: WorkerWorkspaceMode): string {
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

export function serializePublicWorker(w: WorkerRunRecord) {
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

export function checksSummaryLine(report: ValidatedChecksBundleV1): string {
  if (report.schemaError !== null) return 'checks: schema error: ' + report.schemaError;
  const {passed, warned, failed, skipped, revisionVerified} = summarizeChecksBundleForCard(report);
  return `checks: ${passed} passed, ${warned} warned, ${failed} failed, ${skipped} skipped (revisionVerified=${revisionVerified})`;
}

export function buildWakeText(batch: WorkerBatchRecord, workers: readonly WorkerRunRecord[], singleWorker?: WorkerRunRecord): string {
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
