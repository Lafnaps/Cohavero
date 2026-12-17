import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Message} from '../types.ts';
import {projectStopKey, stopRevision, type OwnerStopRecord} from '../lane-availability.ts';
import {parseWorkRow} from '../workflow/work-row.ts';

export interface AutoDispatchReceipt {
  version: 1;
  workId: string;
  conversationId: string;
  inputId: string;
  expectedStopRevision: string;
  policyUpdatedAt: number;
  autoDispatchSince: number;
  cutoffWorkRowId: number;
  requestHash: string;
  admittedAt: string;
  ownerConversationId?: string;
  ownerInputId?: string;
  ownerTaskId?: string;
}

export function autoDispatchRequestHash(
  workId: string,
  conversationId: string,
  meta: {
    expectedStopRevision: string;
    policyUpdatedAt: number;
    autoDispatchSince: number;
    cutoffWorkRowId: number;
    ownerConversationId?: string;
    ownerInputId?: string;
    ownerTaskId?: string;
  },
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        1,
        'auto_dispatch',
        workId,
        conversationId,
        meta.expectedStopRevision,
        meta.policyUpdatedAt,
        meta.autoDispatchSince,
        meta.cutoffWorkRowId,
        meta.ownerConversationId || null,
        meta.ownerInputId || null,
        meta.ownerTaskId || null,
      ]),
    )
    .digest('hex');
}

export function isValidAutoDispatchMeta(meta: unknown): meta is {
  enabled: true;
  since: number;
  cutoffWorkRowId: number;
  updatedAt?: number;
} {
  const m = meta as any;
  return (
    !!m &&
    m.enabled === true &&
    Number.isSafeInteger(m.since) &&
    Number.isSafeInteger(m.cutoffWorkRowId) &&
    m.cutoffWorkRowId >= 0
  );
}

/** Receipts are read from SQLite journals and current Stop / global autoDispatch state. */
export function autoAdmittedInput(db: DatabaseSync, m: Message): boolean {
  if (
    !m?.workId ||
    m.purpose !== 'workspace_work' ||
    m.role !== 'system' ||
    !m.sender ||
    !['queued', 'sending'].includes(m.status)
  )
    return false;
  try {
    const metaRow = db.prepare("SELECT data FROM dispatcher_meta WHERE id='auto_dispatch'").get() as
      | {data: string}
      | undefined;
    const meta = metaRow ? JSON.parse(metaRow.data) : null;
    if (!isValidAutoDispatchMeta(meta)) return false;
    const row = db.prepare('SELECT rowid, status, data FROM workspace_work WHERE id=?').get(m.workId) as
      | {rowid: number; status: string; data: string}
      | undefined;
    const w = row && parseWorkRow(row);
    const workRowId = row?.rowid;
    const r: AutoDispatchReceipt | undefined = w?.autoDispatch;
    if (
      !w ||
      !Number.isSafeInteger(workRowId) ||
      workRowId! <= 0 ||
      w.origin === 'chat' ||
      w.kind !== 'task' ||
      !['dispatched', 'running'].includes(w.status) ||
      w.messageId !== m.id ||
      w.conversationId !== m.conversationId ||
      !r ||
      r.version !== 1 ||
      r.workId !== w.id ||
      r.conversationId !== m.conversationId ||
      r.inputId !== m.id ||
      !Number.isSafeInteger(r.autoDispatchSince) ||
      !Number.isSafeInteger(r.cutoffWorkRowId) ||
      r.cutoffWorkRowId < 0 ||
      workRowId! <= meta.cutoffWorkRowId ||
      workRowId! <= r.cutoffWorkRowId ||
      r.cutoffWorkRowId < meta.cutoffWorkRowId ||
      r.autoDispatchSince < meta.since ||
      r.requestHash !== autoDispatchRequestHash(w.id, m.conversationId, r)
    )
      return false;
    const attempt = db.prepare('SELECT data FROM workspace_attempts WHERE id=? AND work_id=?').get(m.id, w.id) as any;
    const a = attempt && JSON.parse(attempt.data);
    if (!a || a.id !== m.id || a.conversationId !== m.conversationId || !['queued', 'running'].includes(a.status))
      return false;
    const convRow = db.prepare('SELECT data FROM conversations WHERE id=?').get(m.conversationId) as
      | {data: string}
      | undefined;
    const conv = convRow ? JSON.parse(convRow.data) : null;
    if (!conv || conv.released || conv.ownerStop?.stopped || conv.status === 'paused_by_owner') return false;
    const projectId = conv.project || 'personal:' + conv.id;
    let projectStop: OwnerStopRecord | null = null;
    const pStopRow = db.prepare('SELECT data FROM dispatcher_meta WHERE id=?').get(projectStopKey(projectId)) as
      | {data: string}
      | undefined;
    if (pStopRow) {
      try {
        projectStop = JSON.parse(pStopRow.data);
      } catch {
        return false;
      }
    }
    if (projectStop?.stopped) return false;
    const currentStopRev = stopRevision({
      laneId: conv.id,
      projectId,
      lane: conv.ownerStop ?? null,
      project: projectStop,
      laneControl: 'open',
      projectControl: 'open',
    });
    if (!currentStopRev || currentStopRev !== r.expectedStopRevision) return false;
    return true;
  } catch {
    return false;
  }
}
