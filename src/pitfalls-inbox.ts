import {createHash, randomUUID} from 'node:crypto';
import type {DatabaseSync, SQLOutputValue} from 'node:sqlite';
import {MAX_AUDIT_FINDINGS, redactAuditSecrets} from './sidecar-audit-schema.ts';
import {containsSensitiveText} from './worker-context-input.ts';

// OD-617: this inbox only records moderation decisions. A KB reference is
// metadata for a manual promotion and is never resolved on the filesystem.
export const PITFALL_STATUSES = ['pending', 'promoted', 'dismissed'] as const;
export type PitfallStatus = (typeof PITFALL_STATUSES)[number];
export type PitfallSourceKind = 'worker' | 'audit';
export const MAX_PITFALL_TEXT_CHARS = 240;

export interface PitfallInboxRecord {
  id: string;
  fingerprint: string;
  projectId: string;
  conversationId: string;
  taskId: string | null;
  sourceKind: PitfallSourceKind;
  sourceId: string;
  sourceLabel: string;
  text: string;
  occurrencesCount: number;
  status: PitfallStatus;
  kbTargetRef: string | null;
  createdAt: string;
  lastSeenAt: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
}

export interface PitfallsInboxCounts {
  pending: number;
  promoted: number;
  dismissed: number;
  total: number;
}

export interface PitfallsInboxListResult {
  items: PitfallInboxRecord[];
  counts: PitfallsInboxCounts;
  // Older API responses consumed by the UI may omit this field.
  nextCursor?: string | null;
}

export function installPitfallsInboxSchema(db: DatabaseSync): void {
  inSavepoint(db, () => {
    const migrated = db.prepare(`
      SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'
        AND name IN ('pitfalls_inbox_legacy_audits', 'pitfalls_inbox_audit_runs')
    `).get()!.n === 2;
    createInboxTables(db);
    if (!migrated) migrateLegacyPitfalls(db);
  });
}

function createInboxTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pitfalls_inbox (
      id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      project_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      task_id TEXT,
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_label TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      occurrences_count INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      kb_target_ref TEXT,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      reviewed_at TEXT,
      reviewed_by TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pitfalls_inbox_proj_fp
      ON pitfalls_inbox(project_id, fingerprint);
    CREATE INDEX IF NOT EXISTS idx_pitfalls_inbox_status_seen
      ON pitfalls_inbox(status, project_id, last_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_pitfalls_inbox_audit_source
      ON pitfalls_inbox(project_id, source_id) WHERE source_kind = 'audit';

    -- The inbox keeps only the latest source, so it cannot tell us which
    -- earlier worker reports have already contributed to occurrence counts.
    CREATE TABLE IF NOT EXISTS pitfalls_inbox_worker_runs (
      project_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      PRIMARY KEY (project_id, source_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS pitfalls_inbox_audit_runs (
      project_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      PRIMARY KEY (project_id, source_id)
    ) WITHOUT ROWID;
  `);
}

// Snapshot the evidence before a merge can replace the audit source with a worker.
// The table also marks the one-time migration across restarts and bounded backfills.
function migrateLegacyPitfalls(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pitfalls_inbox_legacy_audits (
      project_id TEXT NOT NULL, source_id TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      PRIMARY KEY (project_id, source_id)
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO pitfalls_inbox_legacy_audits
      SELECT p.project_id, p.source_id, max(p.created_at), max(p.last_seen_at) FROM pitfalls_inbox p
      WHERE p.source_kind = 'audit' AND NOT EXISTS (
        SELECT 1 FROM pitfalls_inbox_audit_runs a WHERE a.project_id = p.project_id AND a.source_id = p.source_id
      ) GROUP BY p.project_id, p.source_id;
  `);
  const find = db.prepare('SELECT * FROM pitfalls_inbox WHERE project_id = ? AND fingerprint = ?');
  const rename = db.prepare('UPDATE pitfalls_inbox SET fingerprint = ?, text = ? WHERE id = ?');
  const merge = db.prepare(`
    UPDATE pitfalls_inbox SET occurrences_count = occurrences_count + ?, created_at = min(created_at, ?),
      last_seen_at = ?, conversation_id = ?, task_id = ?, source_kind = ?, source_id = ?, source_label = ?,
      status = ?, kb_target_ref = ?, reviewed_at = ?, reviewed_by = ?
    WHERE id = ?
  `);
  const remove = db.prepare('DELETE FROM pitfalls_inbox WHERE id = ?');
  const priority = {pending: 0, dismissed: 1, promoted: 2};
  for (const row of db.prepare('SELECT * FROM pitfalls_inbox ORDER BY id').all()) {
    const item = toRecord(row);
    const fingerprint = computePitfallFingerprint(item.projectId, item.text);
    if (fingerprint === item.fingerprint) continue;
    const collision = find.get(item.projectId, fingerprint);
    if (!collision) {
      rename.run(fingerprint, item.text.trimStart().replace(SEVERITY_PREFIX, ''), item.id);
      continue;
    }
    const existing = toRecord(collision);
    const latest = item.lastSeenAt > existing.lastSeenAt ? item : existing;
    const preferItem = priority[item.status] > priority[existing.status] ||
      (item.status === existing.status && (item.reviewedAt ?? '') > (existing.reviewedAt ?? ''));
    const review = preferItem ? item : existing;
    merge.run(item.occurrencesCount, item.createdAt,
      latest.lastSeenAt, latest.conversationId, latest.taskId, latest.sourceKind, latest.sourceId, latest.sourceLabel,
      review.status, review.kbTargetRef, review.reviewedAt, review.reviewedBy, existing.id);
    remove.run(item.id);
  }
}

const hostPath = /(?:[a-z]:[\\/]|\\\\|~[\\/]|\/(?:home|Users|root)\/|%USERPROFILE%)/i;

function screenedText(raw: unknown, limit: number): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/[\x00-\x08\x0e-\x1f\x7f-\x9f]/g, '').trim().replace(/\s+/g, ' ');
  if (!text || containsSensitiveText(text) || hostPath.test(text)) return null;
  return redactAuditSecrets(text).slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd() || null;
}

export function sanitizePitfallText(raw: string): string | null {
  const text = screenedText(raw, MAX_PITFALL_TEXT_CHARS);
  // Keep short, two-word instructions such as "Avoid X" while rejecting fragments.
  return text && (text.length >= 8 || (text.length >= 7 && /\p{L}\s+\p{L}/u.test(text))) ? text : null;
}

const SEVERITY_PREFIX = /^\[P[0-2]\]\s*/i;

export function computePitfallFingerprint(projectId: string, text: string): string {
  const normalized = text.trim().replace(SEVERITY_PREFIX, '').toLowerCase()
    .replace(/\s+/g, ' ').replace(/[.!;]+$/, '').trimEnd();
  return createHash('sha256').update(projectId).update('\0').update(normalized).digest('hex');
}

export function validateKbTargetRef(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  if (
    typeof raw !== 'string' || raw.length > 256 ||
    !/^(?:KB\/|@shared\/[A-Za-z0-9._-]+\/)?[A-Za-z0-9._/-]+\.md$/.test(raw) ||
    raw.split('/').some(part => !part || part === '..' || part.toLowerCase() === 'private') ||
    containsSensitiveText(raw)
  ) {
    throw Object.assign(new Error('Invalid KB target reference'), {status: 400, code: 'PITFALL_INVALID_KB_REF'});
  }
  return raw;
}

function toRecord(row: Record<string, SQLOutputValue>): PitfallInboxRecord {
  return {
    id: String(row.id),
    fingerprint: String(row.fingerprint),
    projectId: String(row.project_id),
    conversationId: String(row.conversation_id),
    taskId: row.task_id as string | null,
    sourceKind: row.source_kind as PitfallSourceKind,
    sourceId: String(row.source_id),
    sourceLabel: String(row.source_label),
    text: String(row.text),
    occurrencesCount: Number(row.occurrences_count),
    status: row.status as PitfallStatus,
    kbTargetRef: row.kb_target_ref as string | null,
    createdAt: String(row.created_at),
    lastSeenAt: String(row.last_seen_at),
    reviewedAt: row.reviewed_at as string | null,
    reviewedBy: row.reviewed_by as string | null,
  };
}

function inSavepoint<T>(db: DatabaseSync, run: () => T): T {
  db.exec('SAVEPOINT pitfalls_inbox_write');
  try {
    const result = run();
    db.exec('RELEASE pitfalls_inbox_write');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK TO pitfalls_inbox_write; RELEASE pitfalls_inbox_write');
    throw error;
  }
}

interface IngestParams {
  projectId: string;
  conversationId: string;
  taskId: string | null;
  sourceKind: PitfallSourceKind;
  sourceId: string;
  sourceLabel?: string;
  pitfalls: readonly string[];
  nowIso?: string;
}

const MAX_BATCH_SIZE = 10;

function prepareIngest(db: DatabaseSync) {
  // Historical occurrences count too, but cannot replace more recent source
  // details. Keep the original text, creation time and review decision.
  const upsert = db.prepare(`
    INSERT INTO pitfalls_inbox (
      id, fingerprint, project_id, conversation_id, task_id, source_kind, source_id,
      source_label, text, created_at, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, fingerprint) DO UPDATE SET
      occurrences_count = occurrences_count + 1,
      last_seen_at = max(last_seen_at, excluded.last_seen_at),
      conversation_id = iif(excluded.last_seen_at >= last_seen_at, excluded.conversation_id, conversation_id),
      task_id = iif(excluded.last_seen_at >= last_seen_at, excluded.task_id, task_id),
      source_kind = iif(excluded.last_seen_at >= last_seen_at, excluded.source_kind, source_kind),
      source_id = iif(excluded.last_seen_at >= last_seen_at, excluded.source_id, source_id),
      source_label = iif(excluded.last_seen_at >= last_seen_at, excluded.source_label, source_label)
    RETURNING *
  `);
  const markWorker = db.prepare(`
    INSERT INTO pitfalls_inbox_worker_runs (project_id, source_id) VALUES (?, ?)
    ON CONFLICT DO NOTHING
  `);

  return (params: IngestParams) => {
    const now = params.nowIso ?? new Date().toISOString();
    const label = screenedText(params.sourceLabel, 120) ?? '';
    const items = new Map<string, PitfallInboxRecord>();
    let inserted = 0;
    let deduplicated = 0;
    let skipped = Math.max(0, params.pitfalls.length - MAX_BATCH_SIZE);
    for (const raw of params.pitfalls.slice(0, MAX_BATCH_SIZE)) {
      const text = params.sourceKind === 'audit' ? screenedText(raw, MAX_PITFALL_TEXT_CHARS) : sanitizePitfallText(raw);
      if (!text) {
        skipped++;
        continue;
      }
      const fingerprint = computePitfallFingerprint(params.projectId, text);
      const row = upsert.get(
        randomUUID(), fingerprint, params.projectId, params.conversationId, params.taskId,
        params.sourceKind, params.sourceId, label, text, now, now,
      )!;
      const item = toRecord(row);
      if (item.occurrencesCount === 1) inserted++;
      else deduplicated++;
      items.set(fingerprint, item);
    }
    if (params.sourceKind === 'worker' && params.pitfalls.length) {
      markWorker.run(params.projectId, params.sourceId);
    }
    return {inserted, deduplicated, skipped, items: [...items.values()]};
  };
}

export function ingestPitfalls(db: DatabaseSync, params: IngestParams) {
  const ingest = prepareIngest(db);
  return inSavepoint(db, () => ingest(params));
}

interface AuditIngestParams extends Omit<IngestParams, 'sourceKind' | 'pitfalls'> {
  findings: readonly {severity: string; title: string}[];
}

function prepareLegacyAuditFilter(db: DatabaseSync) {
  const knownSource = db.prepare(`
    SELECT 1 FROM pitfalls_inbox_legacy_audits WHERE project_id = ? AND source_id = ?
    UNION ALL
    SELECT 1 FROM pitfalls_inbox WHERE project_id = ? AND source_id = ? AND source_kind = 'audit'
  `);
  const history = db.prepare(`
    SELECT max(created_at) AS cutoff, max(last_seen_at) AS latest
    FROM pitfalls_inbox_legacy_audits WHERE project_id = ?
  `);
  const windows = new Map<string, Record<string, SQLOutputValue>>();
  const present = db.prepare('SELECT created_at, last_seen_at FROM pitfalls_inbox WHERE project_id = ? AND fingerprint = ?');
  return ({projectId, sourceId, nowIso}: Omit<AuditIngestParams, 'findings'>, eligible: AuditIngestParams['findings']) => {
    if (!eligible.length) return eligible;
    const known = knownSource.get(projectId, sourceId, projectId, sourceId);
    if (!windows.has(projectId)) windows.set(projectId, history.get(projectId)!);
    const {cutoff, latest} = windows.get(projectId)!;
    if (!known && (!nowIso || !latest || nowIso > String(latest))) return eligible;

    // 1369894 capped the filtered list before grouping by severity, and included
    // the prefix in the 240 character limit. A newer source can hide an older run.
    const imported = eligible.slice(0, MAX_BATCH_SIZE).map(({severity, title}) => {
      const text = screenedText(title, MAX_PITFALL_TEXT_CHARS);
      if (!text) return true;
      let row = present.get(projectId, computePitfallFingerprint(projectId, text));
      if (!row) {
        const old = screenedText(`[${severity}] ${title}`, MAX_PITFALL_TEXT_CHARS);
        if (old) row = present.get(projectId, computePitfallFingerprint(projectId, old));
      }
      if (!row) return false;
      // Repeated occurrences can extend past the last creation without adding a row.
      return !!known || (!!nowIso && (nowIso <= String(cutoff) ||
        (String(row.created_at) <= nowIso && nowIso <= String(row.last_seen_at))));
    });
    if (!known && !imported.every(Boolean)) return eligible;
    return eligible.filter((_, index) => !imported[index]);
  };
}

function prepareAuditIngest(db: DatabaseSync, reconcileLegacy = false) {
  const ingest = prepareIngest(db);
  const filterLegacy = reconcileLegacy ? prepareLegacyAuditFilter(db) : null;
  const claim = db.prepare(`
    INSERT INTO pitfalls_inbox_audit_runs (project_id, source_id) VALUES (?, ?)
    ON CONFLICT DO NOTHING
  `);
  return ({findings, ...source}: AuditIngestParams) => {
    const totals = {inserted: 0, deduplicated: 0};
    // The marker and every chunk share the caller's savepoint.
    if (!claim.run(source.projectId, source.sourceId).changes) return totals;
    const eligible = findings.filter(f => (f?.severity === 'P0' || f?.severity === 'P1') &&
      typeof f.title === 'string').slice(0, MAX_AUDIT_FINDINGS);
    const remaining = filterLegacy ? filterLegacy(source, eligible) : eligible;
    const nowIso = source.nowIso ?? new Date().toISOString();
    for (const severity of ['P1', 'P0']) {
      const titles = remaining.filter(f => f.severity === severity).map(f => f.title);
      for (let i = 0; i < titles.length; i += MAX_BATCH_SIZE) {
        const result = ingest({
          ...source, sourceKind: 'audit', sourceLabel: `${source.sourceLabel ?? 'Audit'} (${severity})`,
          pitfalls: titles.slice(i, i + MAX_BATCH_SIZE), nowIso,
        });
        totals.inserted += result.inserted;
        totals.deduplicated += result.deduplicated;
      }
    }
    return totals;
  };
}

export function ingestAuditFindingsPitfalls(db: DatabaseSync, params: AuditIngestParams) {
  const ingest = prepareAuditIngest(db);
  return inSavepoint(db, () => ingest(params));
}

export function backfillPitfallsFromAuditRuns(db: DatabaseSync, limit?: number) {
  const totals = {scanned: 0, inserted: 0, deduplicated: 0, hasMore: false};
  const columns = new Set(db.prepare("SELECT name FROM pragma_table_info('audit_runs')").all().map(row => row.name));
  if (!columns.has('verdict_json') || !columns.has('status')) return totals;
  const optional = (name: string) => columns.has(name) ? 'r.' + name : 'NULL';
  const maxRuns = limit == null ? -1 : Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(limit))) || 0;
  const reports = db.prepare(`
    SELECT r.id, r.project_id, r.conversation_id, ${optional('task_id')} AS task_id,
           ${optional('round_number')} AS round_number, ${optional('model_label')} AS model_label,
           coalesce(${optional('finished_at')}, ${optional('started_at')}) AS seen_at, r.verdict_json
    FROM audit_runs r
    WHERE r.status = 'completed'
      AND NOT EXISTS (
        SELECT 1 FROM pitfalls_inbox_audit_runs a
        WHERE a.project_id = r.project_id AND a.source_id = r.id
      )
      AND CASE WHEN json_valid(r.verdict_json) THEN json_array_length(r.verdict_json, '$.findings') > 0 END
    ORDER BY seen_at, r.rowid
    LIMIT ?
  `);
  const ingest = prepareAuditIngest(db, true);
  return inSavepoint(db, () => {
    // Probe one extra eligible row without claiming it for this batch.
    for (const row of reports.iterate(maxRuns < 0 ? -1 : maxRuns + 1)) {
      if (totals.scanned === maxRuns) {
        totals.hasMore = true;
        break;
      }
      totals.scanned++;
      const result = ingest({
        projectId: String(row.project_id), conversationId: String(row.conversation_id),
        taskId: row.task_id as string | null, sourceId: String(row.id),
        sourceLabel: row.model_label ? `Audit R${row.round_number ?? 1} · ${row.model_label}` : 'Audit',
        findings: JSON.parse(String(row.verdict_json)).findings,
        nowIso: row.seen_at == null ? undefined : String(row.seen_at),
      });
      totals.inserted += result.inserted;
      totals.deduplicated += result.deduplicated;
    }
    return totals;
  });
}

function decodePitfallCursor(cursor: string): {lastSeenAt: string; id: string} {
  const invalid = Object.assign(new Error('Invalid pitfall cursor'), {status: 400, code: 'PITFALL_INVALID_CURSOR'});
  if (typeof cursor !== 'string' || cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid;
  const bytes = Buffer.from(cursor, 'base64url');
  if (bytes.toString('base64url') !== cursor) throw invalid;
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  } catch {
    throw invalid;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 ||
      typeof value.lastSeenAt !== 'string' || typeof value.id !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(value.lastSeenAt) ||
      !Number.isFinite(Date.parse(value.lastSeenAt)) ||
      new Date(value.lastSeenAt).toISOString().slice(0, 10) !== value.lastSeenAt.slice(0, 10) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value.id)) throw invalid;
  return value;
}

export function listPitfallsInbox(db: DatabaseSync, filter: {
  projectId?: string | null;
  status?: PitfallStatus | 'all';
  taskId?: string | null;
  limit?: number;
  cursor?: string | null;
} = {}): Required<PitfallsInboxListResult> {
  const cursor = filter.cursor == null ? null : decodePitfallCursor(filter.cursor);
  const counts: PitfallsInboxCounts = {pending: 0, promoted: 0, dismissed: 0, total: 0};
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pitfalls_inbox'").get()) {
    return {items: [], counts, nextCursor: null};
  }
  const conditions: string[] = [];
  const values: string[] = [];
  if (filter.projectId != null) {
    conditions.push('project_id = ?');
    values.push(filter.projectId);
  }
  // Only the project filter applies to counts, including on an empty page.
  const where = () => conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  const grouped = db.prepare(`
    SELECT status, count(*) AS n FROM pitfalls_inbox
    ${where()}
    GROUP BY status
  `).all(...values);
  for (const row of grouped) {
    counts[row.status as PitfallStatus] = Number(row.n);
    counts.total += Number(row.n);
  }

  if (filter.status != null && filter.status !== 'all') {
    conditions.push('status = ?');
    values.push(filter.status);
  }
  if (filter.taskId != null) {
    conditions.push('task_id = ?');
    values.push(filter.taskId);
  }
  if (cursor) {
    conditions.push('(last_seen_at < ? OR (last_seen_at = ? AND id < ?))');
    values.push(cursor.lastSeenAt, cursor.lastSeenAt, cursor.id);
  }
  const limit = Math.min(200, Math.max(1, Math.trunc(filter.limit ?? 50))) || 50;
  const rows = db.prepare(`
    SELECT * FROM pitfalls_inbox
    ${where()}
    ORDER BY last_seen_at DESC, id DESC
    LIMIT ?
  `).all(...values, limit + 1);
  const items = rows.slice(0, limit).map(toRecord);
  const last = items.at(-1);
  const nextCursor = rows.length > limit && last
    ? Buffer.from(JSON.stringify({lastSeenAt: last.lastSeenAt, id: last.id})).toString('base64url')
    : null;
  return {items, counts, nextCursor};
}

export function resolvePitfallInboxItem(db: DatabaseSync, params: {
  id: string;
  status: PitfallStatus;
  kbTargetRef?: string | null;
  reviewedBy?: string | null;
  nowIso?: string;
}): PitfallInboxRecord {
  if (!PITFALL_STATUSES.includes(params.status)) {
    throw Object.assign(new Error('Invalid pitfall status'), {status: 400, code: 'PITFALL_INVALID_STATUS'});
  }
  const kbTargetRef = validateKbTargetRef(params.kbTargetRef);
  const pending = params.status === 'pending';
  const row = db.prepare(`
    UPDATE pitfalls_inbox SET status = ?, kb_target_ref = ?, reviewed_at = ?, reviewed_by = ?
    WHERE id = ? RETURNING *
  `).get(
    params.status,
    params.status === 'promoted' ? kbTargetRef : null,
    pending ? null : params.nowIso ?? new Date().toISOString(),
    pending ? null : screenedText(params.reviewedBy, 120),
    params.id,
  );
  if (!row) {
    throw Object.assign(new Error('Pitfall not found'), {status: 404, code: 'PITFALL_NOT_FOUND'});
  }
  return toRecord(row);
}

export function backfillPitfallsFromWorkerRuns(db: DatabaseSync, limit?: number) {
  const totals = {scanned: 0, inserted: 0, deduplicated: 0};
  const columns = new Set(db.prepare("SELECT name FROM pragma_table_info('worker_runs')").all().map(row => row.name));
  if (!columns.has('learned_pitfalls_json')) return totals;

  const optional = (name: string) => columns.has(name) ? 'r.' + name : 'NULL';
  const maxRuns = limit == null ? -1 : Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(limit))) || 0;
  const reports = db.prepare(`
    SELECT r.id, r.project_id, r.conversation_id, ${optional('task_id')} AS task_id,
           ${optional('label')} AS label, r.learned_pitfalls_json,
           coalesce(${optional('finished_at')}, ${optional('created_at')}) AS seen_at
    FROM worker_runs r
    WHERE CASE WHEN json_valid(r.learned_pitfalls_json) THEN json_array_length(r.learned_pitfalls_json) > 0 END
      AND NOT EXISTS (
        SELECT 1 FROM pitfalls_inbox_worker_runs w
        WHERE w.project_id = r.project_id AND w.source_id = r.id
      )
    ORDER BY seen_at, r.rowid
    LIMIT ?
  `);
  const ingest = prepareIngest(db);
  return inSavepoint(db, () => {
    for (const row of reports.iterate(maxRuns)) {
      totals.scanned++;
      const result = ingest({
        projectId: String(row.project_id),
        conversationId: String(row.conversation_id),
        taskId: row.task_id as string | null,
        sourceKind: 'worker',
        sourceId: String(row.id),
        sourceLabel: String(row.label ?? ''),
        pitfalls: JSON.parse(String(row.learned_pitfalls_json)),
        nowIso: row.seen_at == null ? undefined : String(row.seen_at),
      });
      totals.inserted += result.inserted;
      totals.deduplicated += result.deduplicated;
    }
    return totals;
  });
}
