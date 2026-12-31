import type {DatabaseSync} from 'node:sqlite';
import {CHECK_STATUSES_V1, CHECKS_V1_MAX_CHECKS, isSafeCheckText, summarizeChecksBundleForCard} from './checks-v1.ts';
import {containsSensitiveText} from './worker-context-input.ts';
import {isForbiddenWorkerEnvKey, WORKER_ROLES} from './worker-pool-defaults.ts';
import {
  deriveBatchStatus, isWslDistro, redactWorkerSecrets, WORKER_SERVICE_TIERS,
  type ActiveWorker, type ActiveWorkerBatch, type ActiveWorkerPoolSummary, type WorkerLiveTelemetry,
  type WorkerRevisionVerification,
} from './worker-pool-schema.ts';

// Both views use the same partial indexes, including runs awaiting a final batch update.
// The list view only reads IDs, timestamps and states, never the serialized worker request.
function activeRows(view: 'chat' | 'list' | 'monitor') {
  const scoped = view === 'chat';
  const details = view === 'monitor';
  const filter = scoped ? 'AND conversation_id = ?' : '';
  // Without an explicit index SQLite can prefer a merge over the complete
  // historical ID indexes for this UNION, even when both active sets are empty.
  return `WITH active(id) AS (
    SELECT id FROM worker_batches INDEXED BY idx_worker_batches_active WHERE status IN ('running', 'stopping') ${filter}
    UNION
    SELECT batch_id FROM worker_runs INDEXED BY idx_worker_runs_active WHERE status IN ('running', 'queued', 'stopping') ${filter}
  )
  SELECT b.id AS batchId, b.conversation_id AS conversationId, b.card_message_id AS cardMessageId, b.status AS batchStatus, b.created_at AS createdAt, w.status
    ${!details ? '' : `, b.project_id AS projectId, b.wake_on AS wakeOn,
      json_extract(c.data,'$.title') AS chatTitle, json_extract(c.data,'$.entity') AS entity,
      w.id AS workerId, w.label, w.workspace_mode AS workspace, w.engine, w.profile, w.model, w.effort,
      w.resolved_config_json, w.revision_json, w.whitespace_check_json, w.checks_report_json,
      w.created_at AS workerCreated, w.started_at AS startedAt, w.finished_at AS finishedAt,
      w.error_message IS NOT NULL AS hasError,
      CASE WHEN json_valid(w.request_json) THEN json_extract(w.request_json,'$.wslDistro') END AS wslDistro`}
  FROM active JOIN worker_batches b ON b.id = active.id
  LEFT JOIN worker_runs w ON w.batch_id = b.id
  ${!details ? '' : 'LEFT JOIN conversations c ON c.id = b.conversation_id'}
  ORDER BY b.created_at DESC, b.rowid DESC, w.created_at, w.rowid`;
}

type StateRow = {conversationId: string; batchId: string; cardMessageId: string | null; batchStatus: string; createdAt: string; status: ActiveWorker['status'] | null};
type BatchRow = StateRow & ActiveWorker & Pick<ActiveWorkerBatch,
  'conversationId' | 'projectId' | 'wakeOn' | 'chatTitle' | 'entity'> & {
    workerCreated: string; hasError: number; resolved_config_json: string | null; revision_json: string | null;
    whitespace_check_json: string | null; checks_report_json: string | null;
  };

// Build the whole conversation list in one indexed read, including when idle.
export function activeConversationSummaries(db: DatabaseSync, id?: string) {
  const rows = db.prepare(activeRows(id === undefined ? 'list' : 'chat')).all(...(id === undefined ? [] : [id, id])) as unknown as StateRow[];
  const byChat = new Map<string, StateRow[]>();
  for (const row of rows) {
    const group = byChat.get(row.conversationId);
    if (group) group.push(row);
    else byChat.set(row.conversationId, [row]);
  }
  const summaries = new Map<string, ActiveWorkerPoolSummary>();
  for (const [chat, group] of byChat) summaries.set(chat, summarize(group));
  return summaries;
}

function summarize(rows: StateRow[]): ActiveWorkerPoolSummary {
  const counts = deriveBatchStatus(rows.flatMap(r => r.status ? [{status: r.status}] : []));
  const states = new Map<string, boolean>();
  for (const row of rows) {
    if (row.batchStatus === 'stopping') states.set(row.batchId, true);
    else if (row.status === 'running' || row.status === 'queued') states.set(row.batchId, false);
    else if (row.status === 'stopping' && !states.has(row.batchId)) states.set(row.batchId, true);
  }
  return {
    // The chip jumps to the latest batch, but accounts for every active batch.
    batchId: rows[0].batchId, cardMessageId: rows[0].cardMessageId, startedAt: rows[0].createdAt,
    status: rows.every(r => states.get(r.batchId)) ? 'stopping' : 'running',
    total: counts.total, completed: counts.completed, failed: counts.failed,
    running: counts.running, queued: counts.queued,
  };
}

function displayText(value: string | null) {
  if (typeof value !== 'string' || !value) return '';
  const safe = redactWorkerSecrets(value);
  return containsSensitiveText(safe) ? '[redacted]' : safe;
}

function monitorFields(raw: string | null): Record<string, unknown> {
  try {
    const value = raw && JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Older or damaged rows may have no usable metadata. */ }
  return {};
}

function monitorConfig(fields: Record<string, unknown>, role: ActiveWorker['role']): ActiveWorker['resolvedConfig'] {
  const serviceTier = WORKER_SERVICE_TIERS.find(tier => tier === fields.serviceTier);
  const {wslDistro, checkWhitespace, timeoutSeconds, idleTimeoutSeconds, toolIdleTimeoutSeconds, envKeys} = fields;
  const isTimeout = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (typeof checkWhitespace !== 'boolean' || !isTimeout(timeoutSeconds) ||
      !isTimeout(idleTimeoutSeconds) || !isTimeout(toolIdleTimeoutSeconds)) return null;
  return {
    role: role ?? null, wslDistro: isWslDistro(wslDistro) ? displayText(wslDistro) : null,
    ...(serviceTier ? {serviceTier} : {}),
    checkWhitespace, timeoutSeconds, idleTimeoutSeconds, toolIdleTimeoutSeconds,
    envKeys: Array.isArray(envKeys)
      ? envKeys.filter(key => typeof key === 'string' && !isForbiddenWorkerEnvKey(key)).map(displayText)
      : [],
  };
}

function monitorChecks(raw: string | null): ActiveWorker['checksSummary'] {
  const {checks, revisionVerified, schemaError} = monitorFields(raw);
  if (!Array.isArray(checks) || checks.length > CHECKS_V1_MAX_CHECKS ||
      !checks.every(check => CHECK_STATUSES_V1.includes(check?.status)) ||
      typeof revisionVerified !== 'boolean' || !(schemaError === null || typeof schemaError === 'string')) return null;
  return summarizeChecksBundleForCard({
    checks, revisionVerified,
    schemaError: schemaError === null ? null : isSafeCheckText(schemaError) ? displayText(schemaError) : '[redacted]',
  });
}

function monitorRevision(raw: string | null): WorkerRevisionVerification | null {
  const {requestedRef, resolvedSha, actualSha, verified} = monitorFields(raw);
  const isSha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
  if (typeof requestedRef !== 'string' || !isSha(resolvedSha) ||
      !(actualSha === null || isSha(actualSha)) || typeof verified !== 'boolean') return null;
  return {requestedRef: displayText(requestedRef), resolvedSha, actualSha, verified};
}

export function activeWorkerBatches(db: DatabaseSync, projects: ReadonlyMap<string, string>,
    liveTelemetry?: ReadonlyMap<string, WorkerLiveTelemetry>) {
  const rows = db.prepare(activeRows('monitor')).all() as unknown as BatchRow[];
  const batches = new Map<string, ActiveWorkerBatch>();
  for (const row of rows) {
    let batch = batches.get(row.batchId);
    if (!batch) {
      batch = {
        batchId: row.batchId, cardMessageId: row.cardMessageId, conversationId: row.conversationId, projectId: row.projectId,
        projectName: displayText(projects.get(row.projectId) ?? ''), chatTitle: displayText(row.chatTitle),
        entity: displayText(row.entity), wakeOn: row.wakeOn, createdAt: row.createdAt,
        status: row.batchStatus === 'stopping' ? 'stopping' : 'running',
        counts: {total: 0, running: 0, queued: 0, completed: 0, failed: 0, cancelled: 0}, workers: [],
      };
      batches.set(row.batchId, batch);
    }
    if (!row.workerId) continue;
    const config = monitorFields(row.resolved_config_json);
    const role = WORKER_ROLES.find(candidate => candidate === config.role) ?? null;
    const ws = monitorFields(row.whitespace_check_json);
    batch.workers.push({
      workerId: row.workerId, label: displayText(row.label), status: row.status,
      role,
      resolvedConfig: monitorConfig(config, role),
      whitespaceOk: typeof ws.ok === 'boolean' ? ws.ok : null,
      checksSummary: monitorChecks(row.checks_report_json),
      revision: monitorRevision(row.revision_json),
      workspace: row.workspace, engine: row.engine, profile: displayText(row.profile) || null,
      model: displayText(row.model) || null, effort: displayText(row.effort),
      wslDistro: isWslDistro(row.wslDistro) ? displayText(row.wslDistro) : null,
      createdAt: row.workerCreated, startedAt: row.startedAt, finishedAt: row.finishedAt,
      telemetry: liveTelemetry?.get(row.workerId) ?? null,
      // Process diagnostics can quote arbitrary prompt and transcript text. Keep them in the chat.
      errorMessage: row.hasError ? 'See worker details in the chat.' : null,
    });
  }
  for (const batch of batches.values()) {
    const {status, ...counts} = deriveBatchStatus(batch.workers);
    if (status === 'stopping') batch.status = 'stopping';
    batch.counts = counts;
  }
  return [...batches.values()];
}
