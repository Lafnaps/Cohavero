import type {Work, WorkState} from '../workspace-mail.ts';

export const WORK_STATUS_VALUES = new Set<WorkState>([
  'queued',
  'dispatched',
  'running',
  'waiting_children',
  'waiting_owner',
  'completed',
  'cancelled',
  'uncertain',
]);

export interface RawWorkRow {
  status: string;
  data: string;
}

/**
 * Serialize a `Work` record for `workspace_work.data` WITHOUT duplicating `status`.
 * The SQL column `workspace_work.status` is the single authoritative source of truth.
 */
export function serializeWorkData(w: Work): string {
  const {status: _status, ...rest} = w;
  return JSON.stringify(rest);
}

/**
 * Deserialize a `workspace_work` row so `Work.status` ALWAYS comes from the
 * authoritative SQL column `workspace_work.status`, never from legacy JSON `$.status`.
 */
export function parseWorkRow(row: RawWorkRow): Work {
  const parsed = JSON.parse(row.data);
  parsed.status = row.status as WorkState;
  return parsed as Work;
}

export function parseWorkRows(rows: readonly RawWorkRow[]): Work[] {
  return rows.map(parseWorkRow);
}
