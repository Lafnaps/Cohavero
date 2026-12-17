import type {Store} from './store.ts';
import type {WorkspaceMail, Work} from './workspace-mail.ts';
import type {Conversation, Message} from './types.ts';
import {eligibilityDecision, workEligibility, type LaneEligibility, type LaneEligibilityCode} from './lane-availability.ts';
import {EN_HOLD_APPLICATION_UNKNOWN, isApplicationOrEffectUnknownHold} from './system-facts.ts';
import {progressGuardPresentation} from './continuation-notice.ts';
import {externalPredicateDetail} from './task-disposition.ts';
import {matchesStrictExecutionBinding} from './workflow/execution-identity.ts';

export type IncomingAdmission =
  | {allowed: false; reason: string; code: LaneEligibilityCode}
  | {allowed: true; stopRevision?: string};

export type IncomingAdmissionContext = {
  accountSelection?: boolean;
  blocker?: string;
  inputId?: string;
  stopRevision?: string | null;
};

/** Shared control-only veto. A waiting task is not an unknown execution.
 * Removing lane Stop grants no Work resume; delivery keeps its own exact proof. */
export function laneResumeBlocker(
  c: Conversation,
  messages: readonly Pick<Message, 'id' | 'role' | 'status' | 'completionPending' | 'workId'>[],
  works: readonly Work[],
  revision: string | null,
  context: {busy: boolean; callback?: string; effectHold?: 'APPLICATION_WAIT' | 'APPLICATION_UNKNOWN'},
): LaneEligibility | null {
  const deny = (code: LaneEligibilityCode, detail?: string, w?: Work) => {
    const value = eligibilityDecision(code, revision, detail);
    return w ? workEligibility(value, w, c) : value;
  };
  if (context.effectHold) return deny(context.effectHold);
  if (context.callback)
    return deny(
      context.callback === 'unknown' ? 'RESULT_UNKNOWN' : 'BUSY',
      context.callback === 'unknown'
        ? 'Reply delivery outcome to the worker is unknown; the agent must verify the saved result.'
        : 'Worker is still waiting for reply delivery to finish.',
    );
  if (c.networkRecovery || c.status === 'reconciling') return deny('RESULT_UNKNOWN');
  const uncertain = works.find((w) => w.origin !== 'chat' && w.conversationId === c.id && w.status === 'uncertain');
  if (uncertain) return deny('RESULT_UNKNOWN', 'The agent must verify the saved result of this work.', uncertain);
  if (context.busy || c.status === 'running' || c.currentExecution?.phase === 'running') return deny('BUSY');
  const pending = messages.find(
    (m) =>
      m.role !== 'assistant' &&
      (['sending', 'accepted', 'steering', 'steered', 'steer_uncertain'].includes(m.status) ||
        m.completionPending === true),
  );
  if (pending || c.executionBinding?.pendingInputId)
    return deny(
      'RESULT_UNKNOWN',
      undefined,
      pending?.workId ? works.find((w) => w.id === pending.workId && w.conversationId === c.id) : undefined,
    );
  const guarded = works.find(
    (w) =>
      w.id === c.activeTaskId &&
      w.origin === 'chat' &&
      w.conversationId === c.id &&
      !['completed', 'cancelled'].includes(w.status) &&
      typeof w.progressGuard?.blocked === 'string' &&
      !!w.progressGuard.blocked.trim(),
  );
  if (guarded)
    return deny(
      'TASK_BLOCKED',
      progressGuardPresentation(guarded.progressGuard!.blocked)?.detail ||
        'The agent must verify the saved progress guard reason for this task.',
      guarded,
    );
  return null;
}

/** Show only a producer predicate bound to the current persisted hold. */
export function boundTaskHoldDetail(store: Store, mail: WorkspaceMail, c: Conversation): string | undefined {
  try {
    const w = c.activeTaskId ? mail.get(c.activeTaskId) : undefined,
      h = w?.taskDisposition?.hold;
    const m = h?.inputId ? store.message(h.inputId) : undefined,
      e = c.currentExecution;
    if (
      !w ||
      w.origin !== 'chat' ||
      w.conversationId !== c.id ||
      !h ||
      w.reason !== h.reason ||
      c.error !== h.error ||
      w.messageId !== h.inputId ||
      !m ||
      m.taskId !== w.id ||
      m.conversationId !== c.id ||
      m.nativeTurnId !== h.turnId ||
      m.status !== 'completed' ||
      m.completionPending !== false ||
      e?.phase !== 'finished' ||
      e.startStatus !== 'known' ||
      e.conversationId !== c.id ||
      e.nativeSessionId !== c.nativeId ||
      e.inputId !== m.id ||
      e.turnId !== h.turnId
    )
      return;
    return externalPredicateDetail(h.reason);
  } catch {
    return;
  }
}

/** Shared resource admission for incoming colleague Work (no task parking). */
export function incomingLaneAdmission(store: Store, id: string, context: IncomingAdmissionContext): IncomingAdmission {
  const actual = store.get(id),
    c = context.accountSelection && actual.status === 'waiting_quota' ? {...actual, status: 'idle' as const} : actual,
    deny = (reason: string, code: LaneEligibilityCode = 'AVAILABILITY_UNKNOWN'): IncomingAdmission => ({
      allowed: false,
      reason,
      code,
    });
  if (context.blocker) return deny(context.blocker);
  if (c.released || c.status === 'paused_by_owner')
    return deny(
      'Lane is paused; the source of the previous pause requires verification',
      c.released ? 'SESSION_RELEASED' : 'LEGACY_PAUSE_UNKNOWN',
    );
  if (c.networkRecovery)
    return deny('Execution recovery has not completed yet', 'RESULT_UNKNOWN');
  const pending = store.pendingInputMetadata(id);
  if (pending.length) {
    const m = pending[0],
      e = c.currentExecution,
      b = c.executionBinding;
    const knownRunning =
      c.status === 'running' &&
      pending.length === 1 &&
      m.status === 'accepted' &&
      (m.completionPending == null || m.completionPending === false) &&
      !m.applicationWatchdog &&
      !m.updateResumeRequest &&
      m.conversationId === c.id &&
      e?.version === 1 &&
      e.phase === 'running' &&
      e.startStatus === 'known' &&
      !!e.startedAt &&
      Number.isFinite(Date.parse(e.startedAt)) &&
      e.conversationId === c.id &&
      !!c.nativeId &&
      e.nativeSessionId === c.nativeId &&
      e.inputId === m.id &&
      !!m.nativeTurnId &&
      e.turnId === m.nativeTurnId &&
      matchesStrictExecutionBinding(c, b) &&
      !b.pendingInputId;
    return knownRunning
      ? deny('Previous turn is still running; incoming work waits for it to finish', 'BUSY')
      : deny('Previous turn is still running or its result is unconfirmed', 'RESULT_UNKNOWN');
  }
  if (c.currentExecution?.phase === 'running' || c.executionBinding?.pendingInputId)
    return deny('Worker has not confirmed completion of the previous turn yet', 'BUSY');
  if (!context.inputId && store.hasQueuedMessage(id))
    return deny('Lane already has queued messages', 'BUSY');
  if (context.inputId && !store.hasQueuedMessage(id, context.inputId))
    return deny('Selected message is no longer queued');
  if (['idle', 'completed'].includes(c.status) || (context.inputId && c.status === 'queued'))
    return {allowed: true, ...(context.stopRevision ? {stopRevision: context.stopRevision} : {})};
  if (isApplicationOrEffectUnknownHold(c, store.db))
    return deny(c.error || EN_HOLD_APPLICATION_UNKNOWN, 'APPLICATION_UNKNOWN');
  return deny(
    c.error || 'Lane state does not allow incoming work yet: ' + c.status,
    c.error ? 'TASK_BLOCKED' : 'AVAILABILITY_UNKNOWN',
  );
}

/** Commit fresh admission and delivery atomically inside one Store transaction. */
export function admitIncomingDelivery<T>(
  store: Store,
  _mail: WorkspaceMail,
  _id: string,
  admission: () => IncomingAdmission,
  deliver: () => T,
): T {
  return store.transaction(() => {
    const result = admission();
    if (!result.allowed) throw Error(result.reason);
    return deliver();
  });
}
