import {CommandRejectedError, type CommandRejectCode} from './command-errors.ts';
import type {BlockingIncomingWorkOverrideActions} from './lane-view.ts';
import type {Conversation} from './types.ts';

export type LaneGuardAction =
  | 'resume_incoming_work'
  | 'cancel_incoming_work'
  | 'cancel_and_send';

export interface LaneActionSnapshot {
  /** External unmanaged terminal session owns the lane. */
  externalActive?: boolean;
  /** Charter/current-session mismatch error (`assertCurrentEntity` / discovery error). */
  historicalError?: string;
  /** True when the lane is running, changing, pumping, starting, finishing, recovering, or has live requests. */
  busy: boolean;
  /** Current persisted conversation status. */
  conversationStatus: Conversation['status'];
  /** Effective stop state across lane Stop, project Stop, paused_by_owner, and released (`isLaneEffectivelyStopped`). */
  stopped: boolean;
  /** True when the lane itself is paused/stopped by owner (`paused_by_owner` or `ownerStop.stopped`). */
  lanePaused?: boolean;
  /** Number of blocking incoming colleague works (`waiting_owner` / `uncertain`) currently on this lane. */
  blockingIncomingCount?: number;
}

export type LaneActionGuardDecision =
  | {allowed: true}
  | {
      allowed: false;
      code: CommandRejectCode;
      reason: string;
      httpStatus: number;
      notAccepted: true;
    };

function deny(code: CommandRejectCode, reason: string, httpStatus = 409): LaneActionGuardDecision {
  return {allowed: false, code, reason, httpStatus, notAccepted: true};
}

/**
 * Single pure guard shared by UI projection (`manager-session-projection.ts`), HTTP routes
 * (`manager-workspace-routes.ts`, `manager-chat-routes.ts`), and transactional checks.
 * Eliminates drift between projected `overrideActions` and server-side enforcement.
 */
export function evaluateLaneAction(
  action: LaneGuardAction,
  snapshot: LaneActionSnapshot,
): LaneActionGuardDecision {
  if (snapshot.externalActive) {
    return deny(
      'EXTERNAL_SESSION_ACTIVE',
      'Session is open in an external terminal; work actions are unavailable.',
      409,
    );
  }
  if (snapshot.historicalError) {
    return deny('HISTORICAL_CONVERSATION', snapshot.historicalError, 409);
  }
  if (action === 'cancel_and_send' && snapshot.stopped) {
    return deny(
      'STOPPED',
      'Lane or project is stopped by owner; preempting work is unavailable.',
      409,
    );
  }
  if (snapshot.busy || snapshot.conversationStatus === 'running') {
    return deny(
      'BUSY',
      'Lane is currently busy; stop the active turn in chat first.',
      409,
    );
  }
  if (snapshot.conversationStatus === 'reconciling') {
    return deny(
      'NEEDS_RECOVERY',
      action === 'resume_incoming_work'
        ? 'Reconcile history after the disconnect first; resuming work is unavailable.'
        : action === 'cancel_incoming_work'
          ? 'Reconcile history after the disconnect first; cancelling work is unavailable.'
          : 'Reconcile history after the disconnect first; preempting work is unavailable.',
      409,
    );
  }
  if (action === 'resume_incoming_work') {
    const isLanePaused = snapshot.lanePaused ?? snapshot.conversationStatus === 'paused_by_owner';
    if (isLanePaused) {
      return deny(
        'STOPPED',
        'Lane paused by owner; automatic continuation cancelled',
        409,
      );
    }
    return {allowed: true};
  }
  if (action === 'cancel_and_send' && (snapshot.blockingIncomingCount ?? 0) > 1) {
    return deny(
      'INCOMING_WORK_UNCONFIRMED',
      'Multiple waiting or unconfirmed works exist on this lane; check the Tasks panel.',
      409,
    );
  }
  return {allowed: true};
}

export function assertLaneActionAllowed(action: LaneGuardAction, snapshot: LaneActionSnapshot): void {
  const decision = evaluateLaneAction(action, snapshot);
  if (!decision.allowed) {
    throw new CommandRejectedError(decision.code, decision.reason, decision.httpStatus);
  }
}

export function projectBlockingOverrideActions(
  snapshot: LaneActionSnapshot,
): BlockingIncomingWorkOverrideActions {
  const resume = evaluateLaneAction('resume_incoming_work', snapshot);
  const cancel = evaluateLaneAction('cancel_incoming_work', snapshot);
  const cancelAndSend = evaluateLaneAction('cancel_and_send', snapshot);
  return {
    canResume: resume.allowed,
    canCancel: cancel.allowed,
    canCancelAndSend: cancelAndSend.allowed,
    ...(!resume.allowed ? {resumeReason: resume.reason} : {}),
    ...(!cancel.allowed ? {cancelReason: cancel.reason} : {}),
    ...(!cancelAndSend.allowed ? {cancelAndSendReason: cancelAndSend.reason} : {}),
  };
}
