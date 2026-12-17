import type {DatabaseSync} from 'node:sqlite';
import {isChildWaitOwnedByActiveParent} from './owner-attention.ts';

type SummaryEntity = {id: string; project: string; entity: string};
type SummaryWork = {
  to: string; status: string; origin?: string; parent?: string | null; suppressedChildWait?: boolean; updatedAt?: number;
  reason?: string; report?: {summary?: string}; title?: string; text?: string;
};
export type WorkSummary = {
  pending: number; openTasks: number; attention: boolean;
  workStatus?: string; reason: string; task: string;
};
export type WorkspaceSummary = Record<string, WorkSummary>;
export type WorkspaceSummaryResponse = {version: 1; error: string; summary: WorkspaceSummary | null};

/** Same current-work projection used by the sidebar before transport compaction.
 * Queue counts are not evidence of execution; owner tasks are not incoming mail.
 */
export function summarizeWork(data: any): WorkspaceSummary {
  const grouped = new Map<string, {value: WorkSummary; latest: SummaryWork}>();
  for (const work of data.work || []) {
    if (work.status === 'completed' || work.status === 'cancelled') continue;
    let group = grouped.get(work.to);
    if (!group) {
      group = {value: {pending: 0, openTasks: 0, attention: false, reason: '', task: ''}, latest: work};
      grouped.set(work.to, group);
    }
    group.value.openTasks++;
    if (work.origin !== 'chat' && work.status === 'queued') group.value.pending++;
    if (work.status === 'uncertain' || (work.status === 'waiting_owner' && !work.suppressedChildWait)) group.value.attention = true;
    // list() is in rowid order. Preserve its stable first-row precedence on ties.
    if (Number(work.updatedAt || 0) > Number(group.latest.updatedAt || 0)) group.latest = work;
  }
  const result: WorkspaceSummary = {};
  for (const entity of data.entities || []) {
    const group = grouped.get(entity.id), latest = group?.latest;
    result[entity.project + '/' + entity.entity] = {
      pending: group?.value.pending || 0,
      openTasks: group?.value.openTasks || 0,
      attention: group?.value.attention || false,
      workStatus: latest?.status,
      // A current scheduler refusal overrides an earlier optimistic report.
      reason: latest?.reason || latest?.report?.summary || '',
      task: latest?.title || latest?.text || '',
    };
  }
  return result;
}

type SummarySource = {
  registryError: string;
  directory(): SummaryEntity[];
  store: {db: Pick<DatabaseSync, 'prepare'>};
};

/** Read only active rows and the few scalar fields needed for the projection.
 * Unlike list(), this never materializes archived Work JSON, attachments,
 * plans, stages, checks or child trees. No cache/TTL and no journal writes.
 */
export function readWorkspaceSummary(source: SummarySource, entityId?: string): WorkspaceSummaryResponse {
  if (source.registryError) return {version: 1, error: source.registryError, summary: null};
  const select = `SELECT target AS "to", status,
    json_extract(data, '$.origin') AS origin,
    json_extract(data, '$.parent') AS parent,
    json_extract(data, '$.updatedAt') AS updatedAt,
    COALESCE(NULLIF(json_extract(data, '$.reason'), ''), json_extract(data, '$.report.summary'), '') AS reason,
    COALESCE(NULLIF(json_extract(data, '$.title'), ''), json_extract(data, '$.text'), '') AS title
    FROM workspace_work WHERE status NOT IN ('completed', 'cancelled')`;
  // Keep the existing entity filter's source-or-target meaning.
  // Unary +rowid preserves exact rowid ascending order while letting SQLite use workspace_work_active_status
  // immediately without requiring sqlite_stat1 / ANALYZE.
  const rawRows = (entityId
    ? source.store.db.prepare(select + ' AND (target=? OR source=?) ORDER BY +rowid').all(entityId, entityId)
    : source.store.db.prepare(select + ' ORDER BY +rowid').all()) as unknown as SummaryWork[];
  const rows = rawRows.map((row) =>
    row.status === 'waiting_owner' && row.parent
      ? {...row, suppressedChildWait: isChildWaitOwnedByActiveParent(source.store.db, row)}
      : row,
  );
  return {version: 1, error: '', summary: summarizeWork({entities: source.directory(), work: rows})};
}

/** Invalid/old-server responses remain unavailable; never replace a known wait
 * with an empty/idle projection merely because the read failed.
 */
export function checkedWorkspaceSummary(data: unknown): WorkspaceSummary {
  const value = data as WorkspaceSummaryResponse | undefined;
  if (value?.error) throw new Error(value.error);
  if (value?.version !== 1 || !value.summary || typeof value.summary !== 'object' || Array.isArray(value.summary))
    throw new Error('Invalid work summary response');
  for (const row of Object.values(value.summary)) {
    if (!row || !Number.isSafeInteger(row.pending) || row.pending < 0 ||
        !Number.isSafeInteger(row.openTasks) || row.openTasks < row.pending ||
        typeof row.attention !== 'boolean' || typeof row.reason !== 'string' || typeof row.task !== 'string' ||
        row.workStatus !== undefined && typeof row.workStatus !== 'string')
      throw new Error('Invalid work summary response');
  }
  return value.summary;
}
