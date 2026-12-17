import type {DatabaseSync} from 'node:sqlite';
import type {Conversation, Message} from './types.ts';
import type {MessageMetadata, Store} from './store.ts';
import type {Work} from './workspace-mail.ts';
import type {OwnerReconcileConfirmView} from './lane-view.ts';
import {hasStreamingDraftsTable} from './harness-workflow/canonical-store.ts';
import {
  EN_GENERIC_RESTART_ERROR,
  EN_RECOVERY_AUTO_RETRY_STOPPED_TITLE,
  eventFactFingerprint,
  hasSystemFactsTable,
  isApplicationOrEffectUnknownHold,
  isGenericRestartChatError,
} from './system-facts.ts';

export type {OwnerReconcileConfirmView};

export interface OwnerReconcileConfirmEvaluation {
  allowed: boolean;
  messageIds: string[];
  detail?: string;
  reconcileAttempted: boolean;
  denyReason?: string;
  /** True when the chat is in a reconcile/waiting state with non-incoming stuck inputs (even before reconcile has run). */
  applicable: boolean;
}

const CONFIRMABLE_CONVERSATION_STATUSES = new Set(['reconciling', 'waiting_owner', 'failed']);
const UNSETTLED_NON_ASSISTANT_STATUSES = new Set([
  'sending',
  'accepted',
  'steering',
  'steered',
  'steer_uncertain',
]);
const STOP_DENY_CODES = new Set([
  'OWNER_LANE_STOP',
  'OWNER_PROJECT_STOP',
  'LEGACY_PAUSE_UNKNOWN',
  'LEGACY_PROJECT_PAUSE_UNKNOWN',
  'AVAILABILITY_UNKNOWN',
]);

function parseTimeMs(value: string | undefined | null): number {
  if (!value || typeof value !== 'string') return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

function readLatestRecoveryStopEvent(
  db: DatabaseSync,
  conversationId: string,
): {createdAt: string; reason: string; messageIds: string[]} | null {
  const hasFacts = hasSystemFactsTable(db);
  const rows = (
    hasFacts
      ? db
          .prepare(
            `SELECT e.seq, e.type, e.title, e.created_at, e.body, sfc.source_fingerprint AS fact_fp
             FROM events e
             LEFT JOIN system_fact_classifications sfc
               ON sfc.scope='operational' AND sfc.object_type='event'
              AND sfc.object_id=CAST(e.seq AS TEXT) AND sfc.version_or_seq=CAST(e.seq AS TEXT)
              AND sfc.fact_kind='event_kind' AND sfc.code='recovery_auto_retry_stopped'
             WHERE e.conversation_id=? AND e.type='recovery'
               AND (
                 json_extract(e.body,'$.code')='RECOVERY_AUTO_RETRY_STOPPED'
                 OR e.title=?
                 OR sfc.code='recovery_auto_retry_stopped'
               )
             ORDER BY e.seq DESC LIMIT 8`,
          )
          .all(conversationId, EN_RECOVERY_AUTO_RETRY_STOPPED_TITLE)
      : db
          .prepare(
            `SELECT seq, type, title, created_at, body, NULL AS fact_fp FROM events
             WHERE conversation_id=? AND type='recovery'
               AND (json_extract(body,'$.code')='RECOVERY_AUTO_RETRY_STOPPED' OR title=?)
             ORDER BY seq DESC LIMIT 8`,
          )
          .all(conversationId, EN_RECOVERY_AUTO_RETRY_STOPPED_TITLE)
  ) as Array<{seq: number; type: string; title: string; created_at: string; body: string; fact_fp: string | null}>;

  const row = rows.find((r) => {
    let bodyCode = '';
    try {
      const parsed = JSON.parse(r.body || '{}');
      if (typeof parsed?.code === 'string') bodyCode = parsed.code;
    } catch {}
    if (
      bodyCode === 'RECOVERY_AUTO_RETRY_STOPPED' ||
      r.title === EN_RECOVERY_AUTO_RETRY_STOPPED_TITLE
    ) {
      return true;
    }
    return (
      typeof r.fact_fp === 'string' &&
      r.fact_fp === eventFactFingerprint({seq: r.seq, conversationId, type: r.type, title: r.title, body: r.body})
    );
  });
  if (!row) return null;
  let reason = '';
  let messageIds: string[] = [];
  try {
    const parsed = JSON.parse(row.body || '{}');
    if (typeof parsed?.reason === 'string') reason = parsed.reason.trim();
    if (Array.isArray(parsed?.messageIds)) {
      messageIds = parsed.messageIds.filter((v: unknown): v is string => typeof v === 'string' && v.trim().length > 0);
    }
  } catch {
    // Ignore malformed legacy event JSON; keep createdAt timestamp check.
  }
  return {createdAt: row.created_at, reason, messageIds};
}

/**
 * Single server-authoritative evaluator for explicit owner reconcile confirmation.
 * Shared by both read projection (`laneView.ownerReconcileConfirm`) and write admission
 * (`POST /api/conversations/:id/confirm-reconcile`) so UI and server never diverge.
 *
 * Strictly fail-closed:
 * - Never allows bypassing Stop, project Stop, external RUN, charter drift, active turn,
 *   APPLICATION_UNKNOWN, networkRecovery, completionPending, steer_uncertain, or incoming colleague works.
 * - Requires that reconcile has already run and stopped for the current unsettled owner input(s)
 *   before enabling manual confirmation (so a clean crash/restart still runs automatic history recovery first).
 */
export function evaluateOwnerReconcileConfirm(args: {
  store: Store;
  conversation: Conversation | undefined;
  externalActive: boolean;
  historicalError?: string;
  shuttingDown: boolean;
  busy: boolean;
  hasLiveRequest: boolean;
  stopped: boolean;
  manualResumeHoldCode?: string | null;
  blockingIncomingWorks: readonly Pick<Work, 'id' | 'origin' | 'conversationId' | 'status'>[];
  activeIncomingWorks?: readonly Pick<Work, 'id' | 'origin' | 'conversationId' | 'status'>[];
}): OwnerReconcileConfirmEvaluation {
  const deny = (denyReason: string, extra?: Partial<OwnerReconcileConfirmEvaluation>): OwnerReconcileConfirmEvaluation => ({
    allowed: false,
    messageIds: [],
    reconcileAttempted: false,
    applicable: false,
    denyReason,
    ...extra,
  });

  const c = args.conversation;
  if (!c) return deny('Conversation not found.');
  if (!CONFIRMABLE_CONVERSATION_STATUSES.has(c.status)) {
    return deny('Reconcile confirmation is only available for a chat waiting on post-disconnect verification.');
  }

  // Fast exit before any extra DB queries when there are no unsettled inputs at all.
  const pendingMeta: MessageMetadata[] = args.store.pendingInputMetadata(c.id);
  const unsettled = pendingMeta.filter(
    (m) =>
      m.role !== 'assistant' &&
      (UNSETTLED_NON_ASSISTANT_STATUSES.has(m.status) || m.completionPending === true),
  );
  if (!unsettled.length) {
    return deny('There are no unsettled messages requiring manual reconcile confirmation.');
  }

  if (args.historicalError) return deny(args.historicalError);
  if (args.externalActive) {
    return deny('Session is open in an external terminal; web confirmation is unavailable.');
  }
  if (args.shuttingDown) return deny('Manager is shutting down.');
  if (args.busy || args.hasLiveRequest || c.status === 'running' || c.currentExecution?.phase === 'running') {
    return deny('Wait for the current operation or active request to finish.');
  }
  if (
    args.stopped ||
    c.ownerStop?.stopped ||
    c.status === 'paused_by_owner' ||
    c.released ||
    (args.manualResumeHoldCode && STOP_DENY_CODES.has(args.manualResumeHoldCode))
  ) {
    return deny('Lane or project is stopped; inspect and clear pause first.');
  }
  if (c.networkRecovery) {
    return deny('Network recovery is in progress; reconcile confirmation is temporarily unavailable.');
  }
  if (isApplicationOrEffectUnknownHold(c, args.store.db)) {
    return deny('Application state is unconfirmed; verify application state first.');
  }
  if (c.currentExecution?.inputId && !args.store.message(c.currentExecution.inputId)) {
    return deny('Source record for the current turn is missing; state verification is required.');
  }

  const hasBlockingIncoming =
    args.blockingIncomingWorks.some(
      (w) =>
        w.origin !== 'chat' &&
        w.conversationId === c.id &&
        (w.status === 'uncertain' || w.status === 'waiting_owner'),
    ) ||
    (args.activeIncomingWorks || []).some(
      (w) => w.origin !== 'chat' && w.conversationId === c.id && w.status === 'uncertain',
    );
  if (hasBlockingIncoming) {
    return deny('Lane is held by an incoming colleague work item; inspect or resolve it separately.');
  }

  for (const m of unsettled) {
    if (m.workId) {
      return deny('The unconfirmed message belongs to an incoming colleague work item.');
    }
    if (m.completionPending === true) {
      return deny('Turn has already finished on the engine side; use Reconcile history to save the outcome.');
    }
    if (['steering', 'steered', 'steer_uncertain'].includes(m.status)) {
      return deny('There is an unconfirmed steer message; reconcile it separately.');
    }
    if (!['sending', 'accepted'].includes(m.status)) {
      return deny('Unexpected status on unsettled message.');
    }
  }

  const messageIds = unsettled.map((m) => m.id);
  const pendingInputId = c.executionBinding?.pendingInputId;
  if (pendingInputId && !messageIds.includes(pendingInputId)) {
    return deny('Current input binding does not match the unsettled message; verification is required.');
  }

  // Verify reconcile has already run and stopped for ALL current unsettled messages.
  let latestMsgMs = -Infinity;
  let allTimestampsValid = true;
  for (const m of unsettled) {
    const ms = parseTimeMs(m.createdAt);
    if (!Number.isFinite(ms)) {
      allTimestampsValid = false;
      break;
    }
    if (ms > latestMsgMs) latestMsgMs = ms;
  }

  const recoveryEvent = readLatestRecoveryStopEvent(args.store.db, c.id);
  let eventMatchesUnsettled = false;
  if (recoveryEvent) {
    if (recoveryEvent.messageIds.length > 0) {
      eventMatchesUnsettled = messageIds.every((id) => recoveryEvent.messageIds.includes(id));
    } else if (allTimestampsValid && Number.isFinite(latestMsgMs)) {
      const evtMs = parseTimeMs(recoveryEvent.createdAt);
      eventMatchesUnsettled = Number.isFinite(evtMs) && evtMs >= latestMsgMs;
    }
  }

  const reconcileAttempted = c.status === 'waiting_owner' || eventMatchesUnsettled;
  const savedChatError =
    typeof c.error === 'string' &&
    c.error.trim() &&
    c.error.trim() !== EN_GENERIC_RESTART_ERROR &&
    !isGenericRestartChatError(c, args.store.db)
      ? c.error.trim()
      : '';
  const detail =
    (c.status === 'waiting_owner' && savedChatError) ||
    (eventMatchesUnsettled && recoveryEvent?.reason) ||
    savedChatError ||
    undefined;

  if (!reconcileAttempted) {
    return {
      allowed: false,
      messageIds,
      ...(detail ? {detail} : {}),
      reconcileAttempted: false,
      applicable: true,
      denyReason: 'Run Reconcile history first to check the native turn outcome.',
    };
  }

  return {
    allowed: true,
    messageIds,
    ...(detail ? {detail} : {}),
    reconcileAttempted: true,
    applicable: true,
  };
}

/**
 * Finds orphaned assistant rows still marked `streaming` that belong strictly to the confirmed
 * unsettled input message(s), so confirming reconcile leaves no phantom streaming bubble behind.
 */
export function findOrphanStreamingAssistantIdsForInputs(
  db: DatabaseSync,
  conversationId: string,
  confirmedMessages: readonly Pick<Message, 'id' | 'nativeTurnId' | 'turnIdentity'>[],
): string[] {
  if (!confirmedMessages.length) return [];
  const hasDrafts = hasStreamingDraftsTable(db);
  const dataExpr = hasDrafts ? 'coalesce(d.data_json,j.data)' : 'j.data';
  const draftJoin = hasDrafts ? 'LEFT JOIN message_streaming_drafts d ON d.id=j.id' : '';
  const rows = db
    .prepare(
      `SELECT j.id,
              json_extract(${dataExpr},'$.nativeTurnId') AS nativeTurnId,
              json_extract(${dataExpr},'$.adapterTurnId') AS adapterTurnId
       FROM message_journal j ${draftJoin}
       WHERE j.conversation_id=?
         AND json_extract(${dataExpr},'$.role')='assistant'
         AND json_extract(${dataExpr},'$.status')='streaming'
       ORDER BY j.rowid`,
    )
    .all(conversationId) as Array<{id: string; nativeTurnId: string | null; adapterTurnId: string | null}>;

  if (!rows.length) return [];
  const turnIds = new Set<string>();
  const prefixes: string[] = [];
  for (const m of confirmedMessages) {
    if (m.nativeTurnId) turnIds.add(m.nativeTurnId);
    if (m.turnIdentity?.adapterTurnId) turnIds.add(m.turnIdentity.adapterTurnId);
    prefixes.push(`native-gemini-${m.id}-`);
  }
  const matched: string[] = [];
  for (const r of rows) {
    const byTurn =
      (typeof r.nativeTurnId === 'string' && turnIds.has(r.nativeTurnId)) ||
      (typeof r.adapterTurnId === 'string' && turnIds.has(r.adapterTurnId));
    const byPrefix = prefixes.some((p) => r.id.startsWith(p));
    if (byTurn || byPrefix) matched.push(r.id);
  }
  return matched;
}
