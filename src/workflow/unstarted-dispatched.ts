import type {CommandRejectCode} from '../command-errors.ts';
import type {Store} from '../store.ts';
import type {Conversation} from '../types.ts';
import type {Work} from '../workspace-mail.ts';

export type DispatchedCancelCheck =
  | {ok: true; conversationId: string; messageId: string}
  | {
      ok: false;
      code: Extract<
        CommandRejectCode,
        'BUSY' | 'NEEDS_RECOVERY' | 'INCOMING_WORK_CHANGED' | 'INCOMING_WORK_UNCONFIRMED'
      >;
      error: string;
      status: number;
    };

/**
 * Verify that a `dispatched` work item is strictly unstarted:
 * - non-chat incoming work in `dispatched` state with bound `conversationId` and `messageId`,
 * - target lane is neither `running` nor `reconciling` and has no active non-queued inputs,
 * - linked message is a `queued` `system` `workspace_work` input for this exact work/chat with
 *   no native turn identity, completion pending flag, or execution binding,
 * - a matching `workspace_attempts` receipt exists for `(messageId, workId, conversationId)` in
 *   `queued` state with no started/finished/native turn markers.
 *
 * Shared by `pendingInputs` projection, MCP `cancel_work`, `cancelWorkInTransaction`, and
 * `cancelWorkTree(cancelQueuedChildren)`.
 */
export function checkUnstartedDispatchedWork(
  store: Store,
  w: Work,
): DispatchedCancelCheck {
  if (w.origin === 'chat' || w.status !== 'dispatched') {
    return {
      ok: false,
      code: 'INCOMING_WORK_CHANGED',
      status: 409,
      error: 'Cancellation is only available before the next work turn is dispatched',
    };
  }
  if (!w.conversationId || !w.messageId) {
    return {
      ok: false,
      code: 'INCOMING_WORK_UNCONFIRMED',
      status: 409,
      error: 'Delivery binding is unconfirmed; cancelling dispatched work is unavailable.',
    };
  }
  let c: Conversation;
  try {
    c = store.get(w.conversationId);
  } catch {
    return {
      ok: false,
      code: 'INCOMING_WORK_UNCONFIRMED',
      status: 409,
      error: 'Target conversation is unavailable; cancelling dispatched work is unavailable.',
    };
  }
  if (c.status === 'reconciling') {
    return {
      ok: false,
      code: 'NEEDS_RECOVERY',
      status: 409,
      error: 'Reconcile history after the disconnect first; cancelling work is unavailable.',
    };
  }
  if (c.status === 'running') {
    return {
      ok: false,
      code: 'BUSY',
      status: 409,
      error: 'Task is still running; stop the worker in chat first',
    };
  }
  if (store.pendingInputMetadata(c.id, false).length > 0) {
    return {
      ok: false,
      code: 'BUSY',
      status: 409,
      error: 'Previous turn is still active; stop the worker in chat first',
    };
  }
  const m = store.message(w.messageId);
  if (
    !m ||
    m.conversationId !== w.conversationId ||
    m.workId !== w.id ||
    m.role !== 'system' ||
    m.purpose !== 'workspace_work'
  ) {
    return {
      ok: false,
      code: 'INCOMING_WORK_UNCONFIRMED',
      status: 409,
      error: 'Delivery record is unconfirmed; cancelling dispatched work is unavailable.',
    };
  }
  if (
    m.status !== 'queued' ||
    !!m.nativeTurnId ||
    !!m.turnIdentity ||
    m.completionPending === true ||
    c.executionBinding?.pendingInputId === m.id ||
    c.currentExecution?.inputId === m.id
  ) {
    return {
      ok: false,
      code: 'INCOMING_WORK_CHANGED',
      status: 409,
      error: 'Delivery has already started; stop the worker first',
    };
  }
  const attemptRow = store.db
    .prepare('SELECT work_id, data FROM workspace_attempts WHERE id=?')
    .get(m.id) as {work_id: string; data: string} | undefined;
  if (!attemptRow) {
    return {
      ok: false,
      code: 'INCOMING_WORK_UNCONFIRMED',
      status: 409,
      error: 'Delivery attempt receipt is missing; cancelling dispatched work is unavailable.',
    };
  }
  if (attemptRow.work_id !== w.id) {
    return {
      ok: false,
      code: 'INCOMING_WORK_UNCONFIRMED',
      status: 409,
      error: 'Delivery attempt receipt belongs to another work; cancelling dispatched work is unavailable.',
    };
  }
  let attemptData: any;
  try {
    attemptData = JSON.parse(attemptRow.data);
  } catch {
    return {
      ok: false,
      code: 'INCOMING_WORK_UNCONFIRMED',
      status: 409,
      error: 'Delivery attempt record is damaged; cancelling dispatched work is unavailable.',
    };
  }
  if (
    !attemptData ||
    typeof attemptData !== 'object' ||
    attemptData.id !== m.id ||
    attemptData.workId !== w.id ||
    attemptData.conversationId !== w.conversationId
  ) {
    return {
      ok: false,
      code: 'INCOMING_WORK_UNCONFIRMED',
      status: 409,
      error: 'Delivery attempt receipt identity is mismatched; cancelling dispatched work is unavailable.',
    };
  }
  if (
    attemptData.status !== 'queued' ||
    attemptData.startedAt != null ||
    attemptData.finishedAt != null ||
    attemptData.nativeTurnId != null
  ) {
    return {
      ok: false,
      code: 'INCOMING_WORK_CHANGED',
      status: 409,
      error: 'Delivery has already started; stop the worker first',
    };
  }
  return {ok: true, conversationId: w.conversationId, messageId: w.messageId};
}
