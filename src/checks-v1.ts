import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {redactAuditSecrets} from './sidecar-audit-schema.ts';
import {assertNoReparseInChain} from './storage-routing.ts';
import {containsSensitiveText} from './worker-context-input.ts';

// Producers own their tools, thresholds and verdicts. The host only reads metrics.json.
export const CHECKS_V1_ENV_VAR = 'COHAVERO_REPORT_PATH';
export const CHECKS_V1_SCHEMA_VERSION = 1;
export const CHECKS_V1_MAX_BYTES = 256 * 1024;
export const CHECKS_V1_MAX_CHECKS = 16;
export const CHECKS_V1_MAX_METRICS = 64;
export const CHECKS_V1_MAX_ARTIFACTS = 16;
export const CHECKS_V1_MAX_SUMMARY_CHARS = 2000;
export const CHECK_STATUSES_V1 = ['pass', 'warn', 'fail', 'error', 'skipped', 'inconclusive'] as const;
export const METRIC_STATUSES_V1 = ['pass', 'warn', 'fail', 'info'] as const;

export type CheckStatusV1 = (typeof CHECK_STATUSES_V1)[number];
export type MetricStatusV1 = (typeof METRIC_STATUSES_V1)[number];

export interface CheckMetricV1 {
  name: string;
  value: number | null;
  unit?: string;
  baseline?: number | null;
  delta?: number | null;
  status?: MetricStatusV1;
}

export interface CheckArtifactRefV1 {
  label: string;
  path: string;
}

export interface CheckReportV1 {
  schemaVersion: 1;
  checkId: string;
  baseSha: string | null;
  headSha: string;
  status: CheckStatusV1;
  durationMs: number;
  metrics: CheckMetricV1[];
  artifactRefs?: CheckArtifactRefV1[];
  summary: string;
  generatedAt?: string;
}

export interface ValidatedChecksBundleV1 {
  version: 1;
  checks: CheckReportV1[];
  revisionVerified: boolean;
  revisionMismatches: string[];
  schemaError: string | null;
  hasFailure: boolean;
}

export interface StoredTaskCheckReport {
  id: string;
  conversationId: string;
  projectId: string;
  taskId: string | null;
  workerId: string | null;
  batchId: string | null;
  checkId: string;
  baseSha: string | null;
  headSha: string;
  expectedHeadSha: string | null;
  revisionVerified: boolean;
  verifyOk?: boolean;
  status: CheckStatusV1;
  durationMs: number;
  metrics: CheckMetricV1[];
  artifactRefs: CheckArtifactRefV1[];
  summary: string;
  generatedAt: string | null;
  createdAt: string;
}

export interface TaskCheckReportsSummary {
  total: number;
  passed: number;
  shown: number;
  truncated: boolean;
}

interface ExpectedRevision {
  expectedHeadSha?: string | null;
  expectedBaseSha?: string | null;
}

const TOO_LARGE = 'Report exceeds the byte limit';
const SHA = /^[a-f0-9]{40}$/i;
// Bound drive letters and UNC shares so URL schemes and relative paths remain valid.
const HOST_PATH = /(?:^|[\s"'(=:,\[{/\\])[a-z]:[\\/]|\\\\|(?:^|[^:])\/\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+|~[\\/]|%USERPROFILE%|(?:^|[\s"'(=:,\[{])\/(?:mnt|tmp|var|etc|opt|usr|proc|sys|dev|run|srv|bin|sbin|lib|lib64|home|Users|root|private|Volumes)(?:\/|$)/i;
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/;
const REPORT_KEYS = [
  'schemaVersion', 'checkId', 'baseSha', 'headSha', 'status', 'durationMs', 'metrics',
  'artifactRefs', 'summary', 'generatedAt',
];

function invalid(schemaError: string): ValidatedChecksBundleV1 {
  return {version: 1, checks: [], revisionVerified: false, revisionMismatches: [], schemaError, hasFailure: true};
}

// Only fixed validation messages may leave the parser. JSON and OS errors can include input.
class SchemaError extends Error {}

function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new SchemaError(message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Every object has a closed set of keys, excluding __proto__, constructor and prototype.
function onlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

export function isSafeCheckText(text: string): boolean {
  return !HOST_PATH.test(text) && !containsSensitiveText(text);
}

function isText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !!value.trim() &&
    !CONTROL_CHARS.test(value) && isSafeCheckText(value);
}

function isSha(value: unknown): value is string {
  return typeof value === 'string' && SHA.test(value);
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value) ||
      !Number.isFinite(Date.parse(value))) return false;
  // Date.parse rolls some impossible days into the following month.
  const date = value.slice(0, 10);
  return new Date(date).toISOString().slice(0, 10) === date;
}

function isStatus<T extends string>(value: unknown, options: readonly T[]): value is T {
  return options.some(option => option === value);
}

function isMetricNumber(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function parseMetric(input: unknown): CheckMetricV1 {
  requireValid(isObject(input) && onlyKeys(input, ['name', 'value', 'unit', 'baseline', 'delta', 'status']),
    'Invalid metric object');
  const {name, value, unit, baseline, delta, status} = input;
  requireValid(isText(name, 128), 'Invalid metric name');
  requireValid(isMetricNumber(value), 'Invalid metric value');
  requireValid(unit === undefined || isText(unit, 32), 'Invalid metric unit');
  requireValid(baseline === undefined || isMetricNumber(baseline), 'Invalid metric baseline');
  requireValid(delta === undefined || isMetricNumber(delta), 'Invalid metric delta');
  requireValid(status === undefined || isStatus(status, METRIC_STATUSES_V1), 'Invalid metric status');
  return {
    name, value,
    ...(unit !== undefined && {unit}),
    ...(baseline !== undefined && {baseline}),
    ...(delta !== undefined && {delta}),
    ...(status !== undefined && {status}),
  };
}

function parseArtifact(input: unknown): CheckArtifactRefV1 {
  requireValid(typeof input === 'string' || (isObject(input) && onlyKeys(input, ['label', 'path'])),
    'Invalid artifact reference');
  const raw = typeof input === 'string' ? input : input.path;
  requireValid(isText(raw, 512), 'Invalid artifact path');
  const relative = raw.replaceAll('\\', '/');
  const canonical = path.posix.normalize(relative);
  requireValid(!relative.startsWith('/') && !relative.split('/').includes('..') &&
    !/^(?:[a-z]:|private(?:\/|$))/i.test(canonical) && isSafeCheckText(relative),
    'Unsafe artifact path');
  const label = typeof input === 'string' ? path.posix.basename(relative) : input.label;
  requireValid(isText(label, 128), 'Invalid artifact label');
  return {label, path: relative};
}

function parseReport(input: unknown): CheckReportV1 {
  requireValid(isObject(input) && onlyKeys(input, REPORT_KEYS), 'Invalid check object');
  const {schemaVersion = CHECKS_V1_SCHEMA_VERSION, checkId, baseSha, headSha, status,
    durationMs, metrics, artifactRefs, summary, generatedAt} = input;
  requireValid(schemaVersion === CHECKS_V1_SCHEMA_VERSION, 'Invalid check schemaVersion');
  requireValid(typeof checkId === 'string' && /^[A-Za-z0-9._:/-]{1,128}$/.test(checkId) &&
    !checkId.startsWith('/') && isSafeCheckText(checkId), 'Invalid checkId');
  requireValid(baseSha === null || isSha(baseSha), 'Invalid baseSha');
  requireValid(isSha(headSha), 'Invalid headSha');
  requireValid(isStatus(status, CHECK_STATUSES_V1), 'Invalid check status');
  requireValid(typeof durationMs === 'number' && Number.isSafeInteger(durationMs) &&
    durationMs >= 0 && durationMs <= 86400000, 'Invalid durationMs');
  requireValid(Array.isArray(metrics) && metrics.length <= CHECKS_V1_MAX_METRICS, 'Invalid metrics array');
  requireValid(artifactRefs === undefined ||
    (Array.isArray(artifactRefs) && artifactRefs.length <= CHECKS_V1_MAX_ARTIFACTS), 'Invalid artifactRefs array');
  requireValid(typeof summary === 'string' && summary.length <= CHECKS_V1_MAX_SUMMARY_CHARS, 'Invalid summary');
  requireValid(isSafeCheckText(summary), 'Sensitive summary');
  requireValid(generatedAt === undefined || isIsoDate(generatedAt), 'Invalid generatedAt');
  return {
    schemaVersion, checkId, baseSha: baseSha?.toLowerCase() ?? null, headSha: headSha.toLowerCase(),
    status, durationMs, metrics: metrics.map(parseMetric),
    ...(artifactRefs !== undefined && {artifactRefs: artifactRefs.map(parseArtifact)}),
    summary: redactAuditSecrets(summary),
    ...(generatedAt !== undefined && {generatedAt}),
  };
}

function parseReports(root: unknown): CheckReportV1[] {
  requireValid(isObject(root) && root.schemaVersion === CHECKS_V1_SCHEMA_VERSION, 'Expected schemaVersion 1');
  if (!Object.hasOwn(root, 'checks')) return [parseReport(root)];
  requireValid(onlyKeys(root, ['schemaVersion', 'checks']), 'Invalid checks envelope');
  const {checks} = root;
  requireValid(Array.isArray(checks) && checks.length >= 1 && checks.length <= CHECKS_V1_MAX_CHECKS,
    'Invalid checks array');
  const reports = checks.map(parseReport);
  requireValid(new Set(reports.map(c => c.checkId)).size === reports.length, 'Duplicate checkId');
  return reports;
}

export function parseChecksV1Payload(raw: string | Buffer, options: ExpectedRevision = {}): ValidatedChecksBundleV1 {
  try {
    if (Buffer.byteLength(raw) > CHECKS_V1_MAX_BYTES) return invalid(TOO_LARGE);
    const json = typeof raw === 'string' ? raw : new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(raw);
    const checks = parseReports(JSON.parse(json));
    const expectedHead = isSha(options.expectedHeadSha) ? options.expectedHeadSha.toLowerCase() : null;
    const expectedBase = options.expectedBaseSha?.toLowerCase();
    const revisionMismatches = expectedHead === null ? [] : checks
      .filter(c => c.headSha !== expectedHead ||
        (expectedBase !== undefined && c.baseSha !== null && c.baseSha !== expectedBase))
      .map(c => c.checkId);
    return {
      version: 1, checks,
      revisionVerified: expectedHead !== null && revisionMismatches.length === 0,
      revisionMismatches,
      schemaError: null,
      hasFailure: checks.some(c => c.status === 'fail' || c.status === 'error'),
    };
  } catch (error) {
    return invalid(error instanceof SchemaError ? error.message : 'Invalid report JSON');
  }
}

function isRegularReportFile(file: fs.BigIntStats) {
  return file.isFile() && file.nlink === 1n;
}

export function readChecksV1ReportFile(
  filePath: string,
  options?: ExpectedRevision,
): ValidatedChecksBundleV1 | null {
  try {
    assertNoReparseInChain(path.dirname(filePath));
    const file = fs.lstatSync(filePath, {bigint: true});
    if (file.isSymbolicLink()) return invalid('Report is a symbolic link');
    if (!isRegularReportFile(file)) return invalid('Expected a regular report file without hard links');
    if (file.size > CHECKS_V1_MAX_BYTES) return invalid(TOO_LARGE);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(filePath, flags);
    try {
      // Check the opened file too, including on platforms without O_NOFOLLOW.
      const opened = fs.fstatSync(fd, {bigint: true});
      if (!isRegularReportFile(opened) || opened.dev !== file.dev || opened.ino !== file.ino) {
        return invalid('Unsafe report file');
      }
      const bytes = Buffer.allocUnsafe(CHECKS_V1_MAX_BYTES + 1);
      let total = 0;
      while (total < bytes.length) {
        const n = fs.readSync(fd, bytes, total, bytes.length - total, null);
        if (!n) break;
        total += n;
      }
      if (total > CHECKS_V1_MAX_BYTES) return invalid(TOO_LARGE);
      if (BigInt(total) !== opened.size) return invalid('Report size changed while reading');
      return parseChecksV1Payload(bytes.subarray(0, total), options);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : invalid('Cannot read report file');
  }
}

export function installChecksV1Schema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_check_reports (
      id TEXT PRIMARY KEY NOT NULL,
      conversation_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT,
      worker_id TEXT,
      batch_id TEXT,
      check_id TEXT NOT NULL,
      base_sha TEXT,
      head_sha TEXT NOT NULL,
      expected_head_sha TEXT,
      revision_verified INTEGER NOT NULL CHECK (revision_verified IN (0, 1)),
      verify_ok INTEGER NOT NULL DEFAULT 1 CHECK (verify_ok IN (0, 1)),
      status TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      metrics_json TEXT NOT NULL,
      artifact_refs_json TEXT NOT NULL,
      summary TEXT NOT NULL,
      generated_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_check_reports_conv_task
      ON task_check_reports(conversation_id, task_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_task_check_reports_worker
      ON task_check_reports(worker_id);
    CREATE INDEX IF NOT EXISTS idx_task_check_reports_project
      ON task_check_reports(project_id, created_at DESC);
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('task_check_reports') WHERE name = 'verify_ok'").get()) {
    db.exec('SAVEPOINT checks_verify_migration');
    try {
      db.exec('ALTER TABLE task_check_reports ADD COLUMN verify_ok INTEGER NOT NULL DEFAULT 1 CHECK (verify_ok IN (0, 1))');
      const hasResults = db.prepare(`
        SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worker_runs'
          AND (SELECT count(*) FROM pragma_table_info('worker_runs') WHERE name IN ('id', 'verify_result_json')) = 2
      `).get();
      // Only direct reports inherit the default. A worker needs a confirmed successful command.
      db.exec(hasResults ? `
        UPDATE task_check_reports SET verify_ok = EXISTS (
          SELECT 1 FROM worker_runs w WHERE w.id = task_check_reports.worker_id
            AND CASE WHEN json_valid(w.verify_result_json) THEN
              json_type(w.verify_result_json, '$.exitCode') IN ('integer', 'real')
              AND json_extract(w.verify_result_json, '$.exitCode') = 0
              AND coalesce(json_extract(w.verify_result_json, '$.timedOut'), 0) = 0
              AND coalesce(json_extract(w.verify_result_json, '$.aborted'), 0) = 0
            END
        ) WHERE worker_id IS NOT NULL
      ` : 'UPDATE task_check_reports SET verify_ok = 0 WHERE worker_id IS NOT NULL');
      db.exec('RELEASE checks_verify_migration');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK TO checks_verify_migration; RELEASE checks_verify_migration');
      throw error;
    }
  }
}

export function recordTaskCheckReports(db: DatabaseSync, params: {
  conversationId: string;
  projectId: string;
  taskId: string | null;
  workerId?: string | null;
  batchId?: string | null;
  expectedHeadSha?: string | null;
  verifyOk?: boolean;
  bundle: ValidatedChecksBundleV1;
  nowIso?: string;
}): StoredTaskCheckReport[] {
  const {conversationId, projectId, taskId, workerId = null, batchId = null, verifyOk = true, bundle} = params;
  if (bundle.schemaError !== null || !bundle.checks.length) return [];
  const createdAt = params.nowIso ?? new Date().toISOString();
  const expectedHeadSha = isSha(params.expectedHeadSha) ? params.expectedHeadSha.toLowerCase() : null;
  // An unbound bundle has neither a verified revision nor any mismatch IDs.
  const revisionChecked = bundle.revisionVerified || bundle.revisionMismatches.length > 0;
  const reports = bundle.checks.map(check => {
    const {schemaVersion, artifactRefs = [], generatedAt = null, ...fields} = check;
    const revisionVerified = revisionChecked && !bundle.revisionMismatches.includes(check.checkId) &&
      (params.expectedHeadSha == null || check.headSha === expectedHeadSha);
    return {
      id: randomUUID(), conversationId, projectId, taskId, workerId, batchId, ...fields,
      expectedHeadSha, revisionVerified, verifyOk, artifactRefs, generatedAt, createdAt,
    };
  });

  // One bounded INSERT keeps the entire bundle atomic even inside a caller's transaction.
  const values = reports.map(r => [
    r.id, r.conversationId, r.projectId, r.taskId, r.workerId, r.batchId, r.checkId,
    r.baseSha, r.headSha, r.expectedHeadSha, Number(r.revisionVerified), Number(r.verifyOk), r.status, r.durationMs,
    JSON.stringify(r.metrics), JSON.stringify(r.artifactRefs), r.summary, r.generatedAt, r.createdAt,
  ]);
  const placeholders = values.map(row => '(' + row.map(() => '?').join(',') + ')').join(',');
  db.prepare(`INSERT INTO task_check_reports (
    id, conversation_id, project_id, task_id, worker_id, batch_id, check_id,
    base_sha, head_sha, expected_head_sha, revision_verified, verify_ok, status, duration_ms,
    metrics_json, artifact_refs_json, summary, generated_at, created_at
  ) VALUES ${placeholders}`).run(...values.flat());
  return reports;
}

type CheckRow = Omit<StoredTaskCheckReport, 'revisionVerified' | 'verifyOk' | 'metrics' | 'artifactRefs'> & {
  revisionVerified: number;
  verifyOk: number;
  metrics: string;
  artifactRefs: string;
};

const CHECK_COLUMNS = `
  id, conversation_id AS conversationId, project_id AS projectId, task_id AS taskId,
  worker_id AS workerId, batch_id AS batchId, check_id AS checkId, base_sha AS baseSha,
  head_sha AS headSha, expected_head_sha AS expectedHeadSha, revision_verified AS revisionVerified,
  verify_ok AS verifyOk, status, duration_ms AS durationMs, metrics_json AS metrics,
  artifact_refs_json AS artifactRefs, summary, generated_at AS generatedAt, created_at AS createdAt`;

function storedReport(row: CheckRow): StoredTaskCheckReport {
  return {
    ...row,
    revisionVerified: row.revisionVerified === 1,
    verifyOk: row.verifyOk !== 0,
    metrics: JSON.parse(row.metrics),
    artifactRefs: JSON.parse(row.artifactRefs),
  };
}

export function listTaskCheckReports(db: DatabaseSync, filter: {
  conversationId: string;
  taskId?: string | null;
  workerId?: string | null;
  limit?: number;
}): StoredTaskCheckReport[] {
  const where = ['conversation_id = ?'];
  const args: (string | null)[] = [filter.conversationId];
  if (filter.taskId !== undefined) {
    where.push('task_id IS ?');
    args.push(filter.taskId);
  }
  if (filter.workerId !== undefined) {
    where.push('worker_id IS ?');
    args.push(filter.workerId);
  }
  const {limit = 100} = filter;
  const rows = db.prepare(`
    SELECT ${CHECK_COLUMNS}
    FROM task_check_reports WHERE ${where.join(' AND ')}
    ORDER BY created_at DESC, rowid ASC LIMIT ?
  `).all(...args, Number.isSafeInteger(limit) ? Math.max(0, limit) : 100) as CheckRow[];
  return rows.map(storedReport);
}

export function listTaskCheckReportsForTasks(db: DatabaseSync, filter: {
  conversationId: string;
  taskIds: readonly string[];
  limitPerTask?: number;
}): Map<string, StoredTaskCheckReport[]> {
  const grouped = new Map<string, StoredTaskCheckReport[]>();
  const {conversationId, taskIds, limitPerTask = 50} = filter;
  if (!taskIds.length) return grouped;
  const limit = Number.isSafeInteger(limitPerTask) ? Math.max(0, limitPerTask) : 50;
  if (taskIds.length === 1) {
    const reports = listTaskCheckReports(db, {conversationId, taskId: taskIds[0], limit});
    if (reports.length) grouped.set(taskIds[0], reports);
    return grouped;
  }
  const query = db.prepare(`
    WITH ranked AS (
      SELECT rowid AS reportId, ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY created_at DESC, rowid ASC) AS rn
      FROM task_check_reports
      WHERE conversation_id = ? AND task_id IN (SELECT value FROM json_each(?))
    )
    SELECT ${CHECK_COLUMNS} FROM ranked JOIN task_check_reports r ON r.rowid = ranked.reportId
    WHERE rn <= ? ORDER BY task_id, rn
  `);
  for (const row of query.iterate(conversationId, JSON.stringify(taskIds), limit)) {
    const report = storedReport(row as CheckRow);
    const taskId = report.taskId!;
    const reports = grouped.get(taskId);
    if (reports) reports.push(report);
    else grouped.set(taskId, [report]);
  }
  return grouped;
}

export function listTaskCheckReportsSummaryForTasks(db: DatabaseSync, filter: {
  conversationId: string;
  taskIds: readonly string[];
  shownByTask: ReadonlyMap<string, readonly StoredTaskCheckReport[]>;
}): Map<string, TaskCheckReportsSummary> {
  const summaries = new Map<string, TaskCheckReportsSummary>();
  const {conversationId, taskIds, shownByTask} = filter;
  if (!taskIds.length) return summaries;
  const query = db.prepare(`
    SELECT task_id, count(*) AS total,
      sum(CASE WHEN status = 'pass' AND revision_verified = 1 AND verify_ok = 1 THEN 1 ELSE 0 END) AS passed
    FROM task_check_reports
    WHERE conversation_id = ? AND task_id IN (SELECT value FROM json_each(?))
    GROUP BY task_id
  `);
  for (const row of query.iterate(conversationId, JSON.stringify(taskIds))) {
    const taskId = String(row.task_id);
    const total = Number(row.total);
    const shown = shownByTask.get(taskId)?.length ?? 0;
    summaries.set(taskId, {total, passed: Number(row.passed), shown, truncated: total > shown});
  }
  return summaries;
}

export function summarizeChecksBundleForCard(bundle: Pick<ValidatedChecksBundleV1, 'checks' | 'revisionVerified' | 'schemaError'>) {
  const {checks, revisionVerified, schemaError} = bundle;
  return {
    total: checks.length,
    passed: checks.filter(c => c.status === 'pass').length,
    warned: checks.filter(c => c.status === 'warn').length,
    failed: checks.filter(c => c.status === 'fail' || c.status === 'error').length,
    skipped: checks.filter(c => c.status === 'skipped' || c.status === 'inconclusive').length,
    revisionVerified,
    schemaError,
  };
}
