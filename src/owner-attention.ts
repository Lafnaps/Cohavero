import type {DatabaseSync} from 'node:sqlite';
import type {Store} from './store.ts';
import type {Conversation, ChatAttention, Message, SettingsIdentity, WaitFor, WaitReportBinding} from './types.ts';
import type {Work} from './workspace-mail.ts';
import {settingsIdentity, sameSettingsIdentity} from './execution-settings.ts';
import {isLaneEffectivelyStopped} from './owner-stop-store.ts';
import {waitingLanes} from './waiting-lanes.ts';
import {parseWorkRow, type RawWorkRow} from './workflow/work-row.ts';

const ACTIVE_PARENT_WAIT_STATUSES = new Set(['waiting_children', 'running']);

/**
 * Shared fail-closed predicate verifying that a `waiting_owner` work currently holds a
 * valid, uncommitted-drift-free `waitFor === 'owner'` gate on its conversation (exact
 * equivalence with OwnerAttention.verifiedReport). Used by both
 * `isChildWaitOwnedByActiveParent` and `WorkspaceMail.resume(..., {rearmParent: true})`
 * so profile/engine/turn drift never falsely suppresses a child or clears a parent gate.
 */
export function hasVerifiedOwnerDecisionGate(
  work: Pick<Work, 'id' | 'status' | 'origin' | 'conversationId' | 'messageId' | 'report'>,
  conv: Conversation,
  currentInput: Pick<Message, 'id' | 'status' | 'completionPending' | 'nativeTurnId' | 'workId' | 'taskId'> | undefined,
): boolean {
  if (work.status !== 'waiting_owner' || !work.conversationId || work.conversationId !== conv.id || !work.messageId) {
    return false;
  }
  if (work.origin === 'chat' && conv.activeTaskId !== work.id) return false;
  if (!currentInput || currentInput.id !== work.messageId) return false;
  const inputMatches =
    work.origin === 'chat'
      ? !currentInput.workId && currentInput.taskId === work.id
      : currentInput.workId === work.id;
  if (!inputMatches) return false;
  const g = conv.ownerAttentionReport;
  const r = work.report;
  const identity = settingsIdentity(conv);
  const curExec = conv.currentExecution;
  return Boolean(
    g?.settingsIdentity &&
      sameSettingsIdentity(identity, g.settingsIdentity) &&
      g.turnId &&
      (!curExec ||
        (curExec.turnId === g.turnId &&
          curExec.nativeSessionId === conv.nativeId &&
          curExec.phase === 'finished')) &&
      currentInput.status === 'completed' &&
      !currentInput.completionPending &&
      currentInput.nativeTurnId === g.turnId &&
      g.taskId === work.id &&
      g.inputId === work.messageId &&
      g.waitFor === 'owner' &&
      r?.status === 'waiting_owner' &&
      r.waitFor === 'owner' &&
      r.messageId === work.messageId &&
      r.turnId === g.turnId &&
      r.settingsIdentity &&
      sameSettingsIdentity(identity, r.settingsIdentity),
  );
}

/**
 * Single shared predicate (used across OwnerAttention, WorkspaceSummary, UnreadTracker,
 * and LaneView) deciding whether a delegated child's waiting_owner state is actively
 * represented/owned by its parent task's current execution input (matching waitingLanes /
 * laneDelegation 1-to-1).
 * Also treats an active parent in `waiting_owner` as owning the child ONLY when the parent
 * itself exposes a verified `waitFor === 'owner'` gate (same active input, committed
 * `ownerAttentionReport`, not paused/stopped/external), preventing duplicate "Waiting for you"
 * (`Decisions 2`) when the parent escalated the child's wait to the owner.
 * Returns false as soon as the parent is cancelled, completed, uncertain, missing, paused,
 * stopped, waiting on `external`, no longer the activeTaskId of its owning chat, or
 * superseded by a newer direct chat input (115-P1-01 + 115-V2-P1-02).
 */
export function isChildWaitOwnedByActiveParent(
  db: Pick<DatabaseSync, 'prepare'>,
  work: {origin?: string | null; parent?: string | null; status?: string | null},
  visited: Set<string> = new Set(),
): boolean {
  if (work.origin === 'chat' || !work.parent || work.status !== 'waiting_owner') return false;
  if (visited.has(work.parent)) return false;
  visited.add(work.parent);
  const parentRow = db
    .prepare(
      `SELECT id, status, data
       FROM workspace_work WHERE id=?`,
    )
    .get(work.parent) as {id: string; status: string; data: string} | undefined;
  if (!parentRow) return false;
  const isParentWaitingOwner = parentRow.status === 'waiting_owner';
  if (!ACTIVE_PARENT_WAIT_STATUSES.has(parentRow.status) && !isParentWaitingOwner) return false;
  let parentWork: Work | undefined;
  try {
    parentWork = parseWorkRow(parentRow);
  } catch {
    return false;
  }
  if (!parentWork?.conversationId || !parentWork.messageId) return false;
  let parentConvRow: {data: string} | undefined;
  try {
    parentConvRow = db
      .prepare('SELECT data FROM conversations WHERE id=?')
      .get(parentWork.conversationId) as {data: string} | undefined;
  } catch {
    return false;
  }
  let parentConv: Conversation | undefined;
  try {
    parentConv = parentConvRow ? (JSON.parse(parentConvRow.data) as Conversation) : undefined;
  } catch {
    return false;
  }
  if (!parentConv || isLaneEffectivelyStopped(db, parentConv)) return false;
  if (parentWork.origin === 'chat' && parentConv.activeTaskId !== work.parent) return false;

  // Match src/waiting-lanes.ts currentInput() 1-to-1: a newer standalone owner question in the
  // parent chat detaches waitingLanes/laneDelegation from the old parent work, so the child must
  // immediately re-surface its own owner gate (115-V2-P1-02).
  let currentInputRow: {id: string; data: string} | undefined;
  try {
    currentInputRow = db
      .prepare(
        `SELECT id, data
         FROM message_journal
         WHERE conversation_id=?
           AND json_extract(data,'$.role') IN ('user','system')
           AND coalesce(json_extract(data,'$.purpose'),'')<>'workspace_result'
           AND json_extract(data,'$.status') IN ('sending','accepted','completed','interrupted','failed')
         ORDER BY CASE WHEN json_extract(data,'$.status') IN ('sending','accepted') THEN 0 ELSE 1 END, rowid DESC
         LIMIT 1`,
      )
      .get(parentWork.conversationId) as {id: string; data: string} | undefined;
  } catch {
    return false;
  }
  if (!currentInputRow || currentInputRow.id !== parentWork.messageId) return false;
  let currentInput: Message | undefined;
  try {
    currentInput = JSON.parse(currentInputRow.data) as Message;
  } catch {
    return false;
  }
  const inputMatches =
    parentWork.origin === 'chat'
      ? !currentInput.workId && currentInput.taskId === work.parent
      : currentInput.workId === work.parent;
  if (!inputMatches) return false;

  if (isParentWaitingOwner) {
    // Fail-closed: only treat a waiting_owner parent as representing the child if the parent
    // itself passes the exact verifiedReport(parentConv) fence with waitFor='owner'
    // (never waitFor='external', never mismatched engine/profile/nativeSessionId, never unverified).
    if (!hasVerifiedOwnerDecisionGate(parentWork, parentConv, currentInput)) return false;
  }
  return true;
}

export function validateWaitFor(data: any) {
  if (data.waitFor !== undefined && (data.status !== 'waiting_owner' || !['owner', 'external'].includes(data.waitFor)))
    throw Object.assign(Error('waitFor: owner/external is only allowed when status is waiting_owner'), {status: 400});
}
export function waitReportBinding(c: Conversation, m: Message, data: any): WaitReportBinding {
  return {waitFor: data.waitFor, settingsIdentity: settingsIdentity(c), turnId: m.nativeTurnId};
}
export type AttentionRequest = {
  conversationId: string; nativeSessionId?: string | null; turnId?: string | null;
  identity?: SettingsIdentity;
};
/** No text heuristics or persisted insights. Reports become gates only at final. */
export class OwnerAttention {
  private revisions = new Map<string, number>();
  constructor(private store: Store) {}

  private senderLabel(fromId: string): string {
    const row = this.store.db
      .prepare("SELECT json_extract(data,'$.entity') AS entity FROM workspace_entities WHERE id=?")
      .get(fromId) as {entity?: string | null} | undefined;
    const entity = typeof row?.entity === 'string' ? row.entity.trim() : '';
    if (entity) return entity;
    if (fromId.includes('/')) return fromId.split('/').pop()!.trim();
    return '';
  }

  private formatWorkReason(w: Work): string | undefined {
    const raw = String(w.report?.summary || w.reason || '').replace(/\s+/g, ' ').trim();
    if (!raw) return undefined;
    let full = raw;
    if (w.origin !== 'chat' && w.from && w.from !== 'owner' && !w.from.startsWith('chat:')) {
      const sender = this.senderLabel(w.from);
      if (sender) full = `From ${sender}: ${raw}`;
    }
    return full.length > 512 ? full.slice(0, 511) + '…' : full;
  }

  private verifiedReport(c: Conversation): {w: Work; waitFor?: WaitFor} | undefined {
    const current = c.currentExecution, identity = settingsIdentity(c);
    const g = c.ownerAttentionReport;
    if (!g?.settingsIdentity || !sameSettingsIdentity(identity, g.settingsIdentity) || !g.turnId ||
        (current && !(current.turnId === g.turnId && current.nativeSessionId === c.nativeId && current.phase === 'finished')))
      return undefined;
    const m = this.store.message(g.inputId), active = this.store.activeInput(c.id);
    const row = this.store.db.prepare('SELECT status, data FROM workspace_work WHERE id=?').get(g.taskId) as RawWorkRow | undefined;
    const w: Work | undefined = row && parseWorkRow(row), r = w?.report;
    if (m?.status === 'completed' && !m.completionPending && m.nativeTurnId === g.turnId &&
        (!active || active.id === m.id) && w?.status === 'waiting_owner' && w.conversationId === c.id &&
        (w.origin !== 'chat' || c.activeTaskId === w.id) && w.messageId === m.id &&
        r?.messageId === m.id && r.turnId === g.turnId && r.status === 'waiting_owner' && r.waitFor === g.waitFor &&
        r.settingsIdentity && sameSettingsIdentity(identity, r.settingsIdentity)) {
      return {w, waitFor: g.waitFor};
    }
    return undefined;
  }

  /** Verifies the committed report fence for a waiting_owner work (used by parent waitingLanes). */
  verifiedReportWaitFor(c: Conversation, workId?: string): WaitFor | undefined {
    const verified = this.verifiedReport(c);
    if (!verified || (workId && verified.w.id !== workId)) return undefined;
    return verified.waitFor;
  }

  commit(w: Work, m: Message, status: string) {
    const r = w.report, c = this.store.get(m.conversationId), actual = this.store.message(m.id);
    if (status !== 'completed' || actual?.status !== 'completed' || w.status !== 'waiting_owner' ||
        !r || r.status !== 'waiting_owner' || r.messageId !== m.id || w.messageId !== m.id ||
        !r.turnId || r.turnId !== actual.nativeTurnId || !r.settingsIdentity || !sameSettingsIdentity(settingsIdentity(c), r.settingsIdentity)) return;
    this.store.update(c.id, {ownerAttentionReport: {taskId: w.id, inputId: m.id,
      turnId: r.turnId, settingsIdentity: r.settingsIdentity, waitFor: r.waitFor}});
  }
  project(c: Conversation, requests: Iterable<AttentionRequest>): ChatAttention {
    const items=[...requests];
    if(this.store.readInputs.active && this.store.get(c.id)===c)return this.store.readInputs.once(
      'attention:'+JSON.stringify([c.id,items.map(r=>[r.conversationId,r.nativeSessionId,r.turnId,r.identity])]),()=>this.projectNow(c,items));
    return this.projectNow(c,items);
  }
  private projectNow(c:Conversation,requests:Iterable<AttentionRequest>):ChatAttention {
    const at = Math.max(Date.now(), (this.revisions.get(c.id) || 0) + 1);
    this.revisions.set(c.id, at);
    const current = c.currentExecution, identity = settingsIdentity(c);
    const count = [...requests].filter(r => r.conversationId === c.id && r.nativeSessionId === c.nativeId &&
      !!r.nativeSessionId && !!r.identity && sameSettingsIdentity(identity, r.identity) &&
      (!r.turnId || !current || current.nativeSessionId === c.nativeId && current.turnId === r.turnId && current.phase === 'running')).length;
    const value: ChatAttention = {version: 1, conversationId: c.id, nativeSessionId: c.nativeId,
      revision: new Date(at).toISOString(), ownerAction: 'none', waitKind: null, source: 'runtime_state', pendingQuestionCount: count};
    if (count) return {...value, ownerAction: 'required', waitKind: 'owner_question', source: 'live_request'};
    if (c.status === 'paused_by_owner') return value;
    const verified = this.verifiedReport(c);
    if (verified) {
      // Delegated child works escalate blockers to their active parent task via notifyBlockedChildren;
      // do not duplicate a yellow "waiting_owner" gate on the child lane while the parent actively represents it.
      if (isChildWaitOwnedByActiveParent(this.store.db, verified.w)) return value;
      const reason = this.formatWorkReason(verified.w);
      return {
        ...value,
        ownerAction: verified.waitFor === 'owner' ? 'required' : verified.waitFor === 'external' ? 'none' : 'unknown',
        waitKind: verified.waitFor === 'owner' ? 'owner_decision' : verified.waitFor === 'external' ? 'external' : 'unknown',
        source: 'task_report',
        ...(reason ? {reason} : {}),
      };
    }
    const kind = {waiting_children: 'children', waiting_quota: 'quota', retry_wait: 'retry'} as const;
    if (c.status in kind) {
      const waitingFor = c.status === 'waiting_children' ? waitingLanes(this.store, c) : undefined;
      return {...value, waitKind: kind[c.status as keyof typeof kind], ...(waitingFor ? {waitingFor} : {})};
    }
    // The last incoming work can be waiting after its native chat turn completed.
    // Legacy work contributes only a typed wait/unknown, never an invented owner gate.
    if (c.status === 'completed' || c.status === 'idle') {
      const waitingFor = waitingLanes(this.store, c);
      if (waitingFor) return {...value, waitKind: 'children', waitingFor};
      const row = this.store.db.prepare(`SELECT id, json_extract(data,'$.workId') AS workId,
        json_extract(data,'$.taskId') AS taskId FROM message_journal WHERE conversation_id=?
        AND json_extract(data,'$.role') IN ('user','system')
        AND json_extract(data,'$.status') IN ('completed','interrupted','failed') ORDER BY rowid DESC LIMIT 1`).get(c.id) as
        {id: string; workId: string | null; taskId: string | null} | undefined;
      const taskId = row?.workId || (row?.taskId === c.activeTaskId ? row?.taskId : undefined);
      if (taskId) {
        const task = this.store.db.prepare('SELECT status, data FROM workspace_work WHERE id=?').get(taskId) as RawWorkRow | undefined;
        const w: Work | undefined = task && parseWorkRow(task);
        if (w?.conversationId === c.id && w.messageId === row?.id) {
          if (
            w.origin === 'chat' &&
            (w.taskDisposition?.outcome?.kind === 'paused_guard' || w.report?.status === 'continue')
          ) {
            return value;
          }
          if (isChildWaitOwnedByActiveParent(this.store.db, w)) return value;
          if (w.status === 'waiting_owner' || w.status === 'uncertain') return {...value, ownerAction: 'unknown', waitKind: 'unknown', source: null};
          if (w.status === 'waiting_children') return {...value, waitKind: 'children'};
        }
      }
    }
    if (c.status === 'running') {
      const waitingFor = waitingLanes(this.store, c);
      if (waitingFor) return {...value, waitingFor};
    }
    if (c.status === 'waiting_owner' && !c.error && c.activeTaskId) {
      const task = this.store.db.prepare('SELECT status, data FROM workspace_work WHERE id=?').get(c.activeTaskId) as RawWorkRow | undefined;
      const w: Work | undefined = task && parseWorkRow(task);
      // Legacy pre-SEQ109 paused continue chats (no ownerAttentionReport, no error) are honest
      // single_step pauses projected via laneView.taskWait, not unknown/false owner decisions.
      if (w?.origin === 'chat' && w.conversationId === c.id && w.report?.status === 'continue') {
        return value;
      }
    }
    if (['waiting_owner', 'failed', 'reconciling'].includes(c.status))
      return {...value, ownerAction: 'unknown', waitKind: 'unknown', source: null};
    return value;
  }
}
