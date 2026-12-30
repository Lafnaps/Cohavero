import type {DatabaseSync} from 'node:sqlite';
import {classifyLaneStop} from './lane-availability.ts';
import {
  EN_GENERIC_RESTART_ERROR,
  EN_RECOVERY_AUTO_RETRY_STOPPED_TITLE,
  resolveMessageOriginCode,
} from './system-facts.ts';
import {findMessageTurn, hasUnfinishedTools} from './native-history.ts';
import {nextQueued} from './delivery.ts';
import {interruptOrphanWorkDrafts, RESTARTED_WORK_REASON} from './workflow/mail-lifecycle.ts';
import {allActiveDispatches, hasUnknownTaskDispatch} from './task-disposition.ts';
import {hasStreamingDraftsTable} from './harness-workflow/canonical-store.ts';
import {
  formatGeminiSilenceTimeoutMailReconcileReason,
  formatGeminiSilenceTimeoutReconcileReason,
  formatShortGeminiTaskId,
  type GeminiSilenceTimeoutPayload,
} from './gemini-api-error.ts';
import type {Attachment, Conversation, Message} from './types.ts';
import type {ManagerContext} from './manager-context.ts';

const COLLEAGUE_WAKE_ID_RE = /^(?:children|child-update|child-blocked|native-children)-[0-9a-f]{40}$/i;
const OWNER_CONTINUATION_CODES = new Set([
  'owner_continuation',
  'task_continuation',
  'update_continuation',
  'handover_continuation',
]);

export function isColleagueWake(m: Message, db?: DatabaseSync | null): boolean {
  const originCode = resolveMessageOriginCode(m, db);
  const senderOk = originCode === 'owner_continuation';
  return (
    m.role === 'system' &&
    senderOk &&
    !!m.taskId &&
    !m.workId &&
    !m.purpose &&
    !m.taskDispatch &&
    (Boolean(m.parentWake) || COLLEAGUE_WAKE_ID_RE.test(m.id))
  );
}

export function isOwnerContinuation(m: Message, db?: DatabaseSync | null): boolean {
  if (m.role !== 'system' || !m.taskId || m.workId || m.purpose) return false;
  const originCode = resolveMessageOriginCode(m, db);
  // acceptance_continuation is intentionally excluded from isOwnerContinuation (P0-2).
  return !!originCode && OWNER_CONTINUATION_CODES.has(originCode);
}

export function createReconciler(ctx: ManagerContext) {
  const {
    store,
    workspaceMail,
    ownerTasks,
    lanes,
    laneStopDecision,
    continuationStopSnapshot,
    continuationStopRevision,
    holdNativeWriter,
    patch,
    event,
    notify,
  } = ctx;

  function recoveredOwnerContinuation(c: Conversation, m: Message, turnId: string): boolean {
    const originCode = resolveMessageOriginCode(m, store.db);
    const allowedOrigin =
      originCode === 'owner_continuation' ||
      originCode === 'task_continuation';
    if (!isOwnerContinuation(m, store.db) || !allowedOrigin) return false;
    const w = workspaceMail.get(m.taskId!);
    const r = m.taskDispatch;
    const d = allActiveDispatches(w.taskDisposition).find((item) => item.id === m.id) || w.taskDisposition?.dispatch;
    const source = d && store.message(d.sourceInputId);
    const b = c.executionBinding;
    return (
      ownerTasks.disposition.managed(w) &&
      w.conversationId === c.id &&
      m.conversationId === c.id &&
      w.messageId === m.id &&
      c.activeTaskId === w.id &&
      !!d &&
      d.id === m.id &&
      d.text === m.text &&
      !!turnId &&
      m.nativeTurnId === turnId &&
      r?.version === 1 &&
      r.taskId === w.id &&
      r.id === m.id &&
      r.sourceInputId === d.sourceInputId &&
      r.sourceTurnId === d.sourceTurnId &&
      !!source &&
      source.id !== m.id &&
      source.conversationId === c.id &&
      source.taskId === w.id &&
      !source.workId &&
      source.status === 'completed' &&
      source.completionPending === false &&
      !!d.sourceTurnId &&
      source.nativeTurnId === d.sourceTurnId &&
      !!b &&
      b.nativeSessionId === c.nativeId &&
      b.engine === c.engine &&
      b.profile === c.profile &&
      !b.pendingInputId
    );
  }

  function recoveredColleagueWake(c: Conversation, m: Message, turnId: string): boolean {
    if (!isColleagueWake(m, store.db)) return false;
    let w: any;
    try {
      w = workspaceMail.get(m.taskId!);
    } catch {
      return false;
    }
    const b = c.executionBinding;
    return (
      !!w &&
      w.origin === 'chat' &&
      w.kind === 'task' &&
      w.conversationId === c.id &&
      m.conversationId === c.id &&
      w.messageId === m.id &&
      c.activeTaskId === w.id &&
      !!turnId &&
      m.nativeTurnId === turnId &&
      !!b &&
      b.nativeSessionId === c.nativeId &&
      b.engine === c.engine &&
      b.profile === c.profile &&
      !b.pendingInputId
    );
  }

  function findRecentGeminiSilenceTimeout(
    conversationId: string,
    messageId: string,
    turnId: string,
  ): GeminiSilenceTimeoutPayload | null {
    const rows = store.db
      .prepare(
        `SELECT body FROM events
         WHERE conversation_id=? AND type='native' AND title='gemini/silence_timeout'
         ORDER BY seq DESC LIMIT 8`,
      )
      .all(conversationId) as Array<{body: string}>;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.body) as GeminiSilenceTimeoutPayload;
        if (parsed?.inputId === messageId || (turnId && parsed?.turnId === turnId)) {
          return parsed;
        }
      } catch {}
    }
    return null;
  }

  function extractUnfinishedBgTaskIds(turn: any): string[] {
    const out: string[] = [];
    for (const item of turn?.items || []) {
      if (
        item?.type === 'toolCall' &&
        item?.status === 'inProgress' &&
        typeof item?.name === 'string' &&
        item.name !== 'unfinished_sync_tool'
      ) {
        const short = formatShortGeminiTaskId(item.name);
        if (short && !out.includes(short)) out.push(short);
      }
    }
    return out;
  }

  function isVerifiedServiceResume(c: Conversation, m: Message): boolean {
    if (m.role !== 'system' || m.workId || m.purpose) return false;
    const sc = m.selfContinue;
    if (sc !== undefined && sc !== null) {
      // When a selfContinue receipt is present, reject contradictory identities and require the backing DB record.
      if (
        typeof sc !== 'object' ||
        sc.version !== 1 ||
        !sc.taskId ||
        sc.resumeId !== m.id ||
        (m.taskId && m.taskId !== sc.taskId)
      ) {
        return false;
      }
      const originCode = resolveMessageOriginCode(m, store.db);
      try {
        if (sc.kind === 'audit_resume') {
          if (originCode && originCode !== 'audit_continuation') return false;
          if (!sc.auditId) return false;
          return !!store.db
            .prepare(
              `SELECT 1 FROM audit_runs
               WHERE id = ? AND conversation_id = ? AND task_id = ? AND initiator = 'agent'
               LIMIT 1`,
            )
            .get(sc.auditId, c.id, sc.taskId);
        }
        if (sc.kind === 'worker_resume') {
          if (originCode && originCode !== 'worker_continuation') return false;
          if (!sc.batchId) return false;
          return !!store.db
            .prepare(
              `SELECT 1 FROM worker_batches
               WHERE id = ? AND conversation_id = ? AND task_id = ?
               LIMIT 1`,
            )
            .get(sc.batchId, c.id, sc.taskId);
        }
      } catch {
        return false;
      }
      return false;
    }
    // Receipt-free legacy rows with canonical worker/audit origin code.
    const originCode = resolveMessageOriginCode(m, store.db);
    return originCode === 'worker_continuation' || originCode === 'audit_continuation';
  }

  function bindUnacknowledgedCompletedTurn(
    initialConv: Conversation,
    message: Message,
    threadId: string | undefined,
    turnId: string | undefined,
  ): void {
    const bindingError = () =>
      new Error(
        'Recovered turn completion could not be bound to the pending message. Verification is required before continuing.',
      );
    store.transaction(() => {
      const liveConv = store.get(initialConv.id);
      const liveMsg = store.message(message.id);
      if (
        !liveMsg ||
        liveConv.status === 'paused_by_owner' ||
        liveConv.status !== initialConv.status ||
        liveConv.nativeId !== initialConv.nativeId ||
        liveConv.engine !== initialConv.engine ||
        liveConv.profile !== initialConv.profile ||
        (liveConv.executionHostId || null) !== (initialConv.executionHostId || null)
      ) {
        throw bindingError();
      }
      if (
        liveMsg.status !== message.status ||
        liveMsg.taskId !== message.taskId ||
        liveMsg.workId !== message.workId
      ) {
        throw bindingError();
      }
      if (!turnId || !liveConv.nativeId || threadId !== liveConv.nativeId) {
        throw bindingError();
      }
      if (liveConv.engine === 'gemini' && turnId !== 'gemini-' + liveMsg.id) {
        throw bindingError();
      }
      const eb = liveConv.executionBinding;
      if (eb) {
        if (
          eb.nativeSessionId !== liveConv.nativeId ||
          eb.engine !== liveConv.engine ||
          eb.profile !== liveConv.profile ||
          (eb.executionHostId || null) !== (liveConv.executionHostId || null) ||
          (eb.pendingInputId && eb.pendingInputId !== liveMsg.id)
        ) {
          throw bindingError();
        }
        if (
          eb.previousTurnId === turnId &&
          (!liveMsg.nativeTurnId || liveMsg.status !== 'completed')
        ) {
          throw bindingError();
        }
      }
      const ce = liveConv.currentExecution;
      if (ce) {
        const sameInput = ce.inputId === liveMsg.id;
        const sameTurn = !ce.turnId || ce.turnId === turnId;
        if (ce.phase === 'running' && (!sameInput || !sameTurn)) {
          throw bindingError();
        }
        if (ce.turnId === turnId && !sameInput) {
          throw bindingError();
        }
      }
      const ti = liveMsg.turnIdentity;
      if (ti) {
        if (
          (ti.inputId && ti.inputId !== liveMsg.id) ||
          (ti.adapterTurnId && ti.adapterTurnId !== turnId) ||
          (ti.nativeTurnId && ti.nativeTurnId !== turnId)
        ) {
          throw bindingError();
        }
      }
      // If a concurrent ACK arrived during async agent.read(), require exact turnId agreement.
      if (liveMsg.nativeTurnId) {
        if (liveMsg.nativeTurnId !== turnId) throw bindingError();
        message.nativeTurnId = liveMsg.nativeTurnId;
        message.turnIdentity = liveMsg.turnIdentity;
        return;
      }
      if (message.nativeTurnId) throw bindingError();
      const existingOwner = store.db
        .prepare(
          `SELECT id FROM message_journal
           WHERE conversation_id=?
             AND json_extract(data,'$.nativeTurnId')=?
             AND json_extract(data,'$.role') IN ('user','system')
           LIMIT 1`,
        )
        .get(liveConv.id, turnId) as {id: string} | undefined;
      if (existingOwner && existingOwner.id !== liveMsg.id) {
        throw bindingError();
      }
      const boundTurnIdentity =
        liveConv.engine === 'gemini'
          ? liveMsg.turnIdentity || {
              quality: 'adapter_input_id' as const,
              nativeTurnId: null,
              adapterTurnId: turnId,
              inputId: liveMsg.id,
            }
          : liveMsg.turnIdentity;
      store.patchMessage(liveMsg.id, {
        nativeTurnId: turnId,
        ...(liveConv.engine === 'gemini' && !liveMsg.turnIdentity ? {turnIdentity: boundTurnIdentity} : {}),
      });
      message.nativeTurnId = turnId;
      if (liveConv.engine === 'gemini' && !liveMsg.turnIdentity) {
        message.turnIdentity = boundTurnIdentity;
      }
    });
  }

  function resolveUncertainAttachments(messages: readonly Message[]): Map<string, readonly Attachment[]> {
    const byMessageId = new Map<string, readonly Attachment[]>();
    for (const m of messages) {
      if (!Array.isArray(m.attachments) || !m.attachments.length) continue;
      try {
        byMessageId.set(
          m.id,
          m.attachments.map((aid) => store.attachment(aid)),
        );
      } catch {
        // Leave missing/corrupt attachment sets unresolved so transcript fallback fails closed.
      }
    }
    return byMessageId;
  }

  async function reconcile(id: string, explicitOwner = false, autoReadOnly = false) {
    if ((!explicitOwner && !autoReadOnly) || lanes.isRecovering(id)) return;
    lanes.setRecovering(id, true);
    let uncertainForAudit: string[] = [];
    let uncertainMessages: Message[] = [];
    const confirmedStoppedMailTurns = new Map<string, string>();
    try {
      const c = store.get(id);
      if (c.status === 'paused_by_owner' || (autoReadOnly && laneStopDecision(c, true))) return;
      const uncertain = store.uncertainMessages(id);
      uncertainMessages = uncertain;
      uncertainForAudit = uncertain.map((m) => m.id);
      if (!uncertain.length && hasUnknownTaskDispatch(ownerTasks.current(id)?.taskDisposition)) return;
      if (!c.nativeId) {
        if (uncertain.length) {
          throw new Error('Native ID is not verified. Automatic resend stopped.');
        }
        patch(id, {status: 'idle', error: null});
        void ctx.turnEngine.pump(id);
        return;
      }
      const activeInput = store.activeInput(id)?.id;
      const ownerRecovery = uncertain.some((u) => isOwnerContinuation(u, store.db));
      const queuedInput = nextQueued(store, id)?.id;
      const stop = ownerRecovery ? continuationStopRevision(c) : undefined;
      const ownerRecoveryCurrent = () => {
        const current = store.get(id);
        return (
          !!stop &&
          !classifyLaneStop(continuationStopSnapshot(current), current) &&
          continuationStopRevision(current) === stop &&
          current.status === c.status &&
          current.nativeId === c.nativeId &&
          current.activeTaskId === c.activeTaskId &&
          current.profile === c.profile &&
          current.executionHostId === c.executionHostId &&
          store.activeInput(id)?.id === activeInput &&
          nextQueued(store, id)?.id === queuedInput
        );
      };
      if (ownerRecovery && !ownerRecoveryCurrent()) return;
      const agent = await ctx.pool.ensureAgent(id);
      if (!agent.read) {
        throw new Error('History for this engine is not yet available for automatic reconciliation');
      }
      const data = await agent.read(
        c.engine === 'gemini'
          ? {uncertainMessages: uncertain, attachmentsByMessageId: resolveUncertainAttachments(uncertain)}
          : undefined,
      );
      if (ownerRecovery && !ownerRecoveryCurrent()) return;

      const interrupted: Array<{
        message: Message;
        turnId: string;
        ownerContinuation: boolean;
        colleagueWake: boolean;
        status: 'interrupted' | 'failed';
        silenceReason?: string;
      }> = [];
      let completed = false;
      for (const message of uncertain) {
        const turn = findMessageTurn(data.thread, message.id);
        if (!turn) {
          throw new Error('Message confirmation not found in native history. Retry aborted.');
        }
        const colleagueWake = isColleagueWake(message, store.db);
        const ownerContinuation = isOwnerContinuation(message, store.db);
        const remoteRunning = !!c.executionHostId && ['inProgress', 'in_progress', 'running'].includes(turn.status);
        const silenceEvt =
          c.engine === 'gemini' && turn.status !== 'completed'
            ? findRecentGeminiSilenceTimeout(id, message.id, turn.id)
            : null;
        const unfinishedBgIds = turn.status !== 'completed' ? extractUnfinishedBgTaskIds(turn) : [];
        const confirmedStopped = !remoteRunning && data.thread?.id === c.nativeId &&
          ['interrupted', 'failed'].includes(turn.status);
        const closeConfirmedLocalExecution = () => {
          if (confirmedStopped) {
            store.executionTiming.recovered(id, store.executionTiming.identity(c), message.id, turn);
            store.executionSettings.finished(id, turn, store.executionTiming.identity(c));
          }
        };
        if (ownerContinuation && turn.status !== 'completed') {
          const bindingOk = colleagueWake
            ? recoveredColleagueWake(c, message, turn.id)
            : recoveredOwnerContinuation(c, message, turn.id);
          if (data.thread?.id !== c.nativeId || !bindingOk) {
            throw Error(
              'Service continuation binding to task, source message, and native turn is not verified. Retry aborted.',
            );
          }
          if (!remoteRunning) {
            if (!['interrupted', 'failed'].includes(turn.status)) {
              throw Error('Native turn outcome for service continuation is unknown. Retry aborted.');
            }
            if (hasUnfinishedTools({turns: [turn]})) {
              closeConfirmedLocalExecution();
              if (silenceEvt) {
                throw Error(formatGeminiSilenceTimeoutReconcileReason(silenceEvt, unfinishedBgIds, colleagueWake));
              }
              if (colleagueWake) {
                const detail = unfinishedBgIds.length ? ` (${unfinishedBgIds.join(', ')})` : '';
                throw Error(
                  `Colleague-wake turn was interrupted with an unfinished operation${detail}. Automatic retry stopped to avoid duplicating completed steps.`,
                );
              }
              throw Error(
                'Service continuation held: tool outcome is not verified. Retry aborted.',
              );
            }
          }
        }
        if (turn.status === 'completed') {
          bindUnacknowledgedCompletedTurn(c, message, data.thread?.id, turn.id);
        }
        if (data.thread?.id === c.nativeId) {
          store.executionTiming.recovered(id, store.executionTiming.identity(c), message.id, turn);
          store.executionSettings.finished(id, turn, store.executionTiming.identity(c));
        }
        for (const item of turn.items || []) {
          if (item.type === 'agentMessage') {
            let targetId = 'native-' + item.id;
            let text = item.text || '';
            if (c.engine === 'gemini' && item.phase !== 'commentary' && turn.id) {
              const hasDrafts = hasStreamingDraftsTable(store.db);
              const dataExpr = hasDrafts ? 'coalesce(d.data_json,j.data)' : 'j.data';
              const draftJoin = hasDrafts ? 'LEFT JOIN message_streaming_drafts d ON d.id=j.id' : '';
              const streamingRows = store.db
                .prepare(
                  `SELECT j.id FROM message_journal j ${draftJoin}
                   WHERE j.conversation_id=?
                     AND json_extract(${dataExpr},'$.role')='assistant'
                     AND json_extract(${dataExpr},'$.status')='streaming'
                     AND coalesce(json_extract(${dataExpr},'$.turnProgress'),0)=0
                     AND coalesce(json_extract(${dataExpr},'$.authorKind'),'')!='child'
                     AND (
                       json_extract(${dataExpr},'$.nativeTurnId')=?
                       OR json_extract(${dataExpr},'$.adapterTurnId')=?
                     )
                   ORDER BY j.rowid`,
                )
                .all(id, turn.id, turn.id) as Array<{id: string}>;
              if (streamingRows.length === 1 && streamingRows[0].id.startsWith('native-')) {
                targetId = streamingRows[0].id;
              }
              if (item.textTruncated) {
                const existing = store.message(targetId);
                if (existing?.text && existing.text.length > text.length) {
                  text = existing.text;
                }
              }
            }
            const reply = store.reply(
              id,
              targetId,
              text,
              item.phase === 'commentary' ? 'commentary' : 'completed',
            );
            store.patchMessage(reply.id, {
              taskId: message.taskId || message.workId,
              nativeTurnId: turn.id,
              authorKind: 'primary',
              ...(c.engine === 'gemini' && message.turnIdentity ? {turnIdentity: message.turnIdentity} : {}),
            });
          }
        }
        if (turn.status === 'completed') {
          await ctx.turnEngine.finish(
            id,
            turn,
            {...store.executionTiming.identity(c), nativeSessionId: data.thread?.id || ''},
            {fromReconcile: true},
          );
          if (store.get(id).status === 'paused_by_owner') return;
          const settled = store.message(message.id);
          if (!settled || settled.status !== 'completed' || settled.completionPending === true) {
            throw new Error(
              'Recovered turn completion did not settle the pending message. Verification is required before continuing.',
            );
          }
          completed = true;
        } else if (remoteRunning) {
          store.patchMessage(message.id, {status: 'accepted', nativeTurnId: turn.id});
          patch(id, {status: 'running', error: null});
          return;
        } else {
          const isServiceResume = isVerifiedServiceResume(c, message);
          const isGenuineMail = !!message.sender && !ownerContinuation && !isServiceResume;
          if (isGenuineMail) {
            if (confirmedStopped) confirmedStoppedMailTurns.set(message.id, turn.id);
            if (silenceEvt) {
              throw new Error(formatGeminiSilenceTimeoutMailReconcileReason(silenceEvt, unfinishedBgIds));
            }
            throw Error(
              'Mail turn was interrupted. Verify its receipt and actual outcome; automatic retry is disabled.',
            );
          }
          if (hasUnfinishedTools({turns: [turn]})) {
            if (silenceEvt) {
              throw new Error(formatGeminiSilenceTimeoutReconcileReason(silenceEvt, unfinishedBgIds, false));
            }
            if (isServiceResume) {
              const detail = unfinishedBgIds.length ? ` (${unfinishedBgIds.join(', ')})` : '';
              throw new Error(
                `Service continuation turn was interrupted with an unfinished operation${detail}. Automatic retry stopped to avoid duplicating completed steps.`,
              );
            }
            throw new Error('An operation with an unknown outcome remained after disconnect. Verification is required before continuing.');
          }
          if (isServiceResume) {
            if (silenceEvt) {
              throw new Error(formatGeminiSilenceTimeoutReconcileReason(silenceEvt, unfinishedBgIds, false));
            }
            throw new Error(
              'Service continuation turn was interrupted before completion. Verify its outcome; automatic retry is disabled.',
            );
          }
          interrupted.push({
            message,
            turnId: turn.id,
            ownerContinuation,
            colleagueWake,
            status: ownerContinuation && turn.status === 'failed' ? 'failed' : 'interrupted',
            ...(silenceEvt
              ? {silenceReason: formatGeminiSilenceTimeoutReconcileReason(silenceEvt, unfinishedBgIds, colleagueWake)}
              : {}),
          });
        }
      }
      if (store.get(id).status === 'paused_by_owner') return;
      if (completed && !interrupted.length) {
        event(id, 'recovery', 'Native history reconciled', {messages: uncertain.length});
        return;
      }
      const committed = store.transaction(() => {
        const current = store.get(id);
        if (ownerRecovery && !ownerRecoveryCurrent()) return false;
        if (
          current.status === 'paused_by_owner' ||
          current.status !== c.status ||
          current.activeTaskId !== c.activeTaskId ||
          current.nativeId !== c.nativeId ||
          current.profile !== c.profile ||
          current.executionHostId !== c.executionHostId ||
          store.activeInput(id)?.id !== activeInput
        ) {
          return false;
        }
        for (const {message} of interrupted) {
          const saved = store.message(message.id);
          if (
            !saved ||
            saved.status !== message.status ||
            saved.nativeTurnId !== message.nativeTurnId ||
            saved.taskId !== message.taskId ||
            saved.workId !== message.workId
          ) {
            return false;
          }
        }
        for (const {message, turnId, ownerContinuation, colleagueWake} of interrupted) {
          if (
            ownerContinuation &&
            !(colleagueWake
              ? recoveredColleagueWake(current, store.message(message.id)!, turnId)
              : recoveredOwnerContinuation(current, store.message(message.id)!, turnId))
          ) {
            return false;
          }
        }
        for (const {message, turnId, ownerContinuation, colleagueWake, status} of interrupted) {
          store.patchMessage(message.id, {status, nativeTurnId: turnId});
          if (ownerContinuation && !colleagueWake) {
            ownerTasks.disposition.nativeFinished(id, message.id, turnId, status);
          }
        }
        const firstSilenceReason = interrupted.find((item) => item.silenceReason)?.silenceReason;
        if (interrupted.some((item) => item.colleagueWake)) {
          store.update(id, {
            status: 'waiting_owner',
            error:
              firstSilenceReason ||
              'Colleague-wake turn was interrupted before completion. Its outcome was saved with no automatic retry. Send a message or click Continue.',
          });
          return true;
        }
        if (interrupted.some((item) => item.ownerContinuation)) {
          store.update(id, {
            status: 'waiting_owner',
            error:
              firstSilenceReason ||
              'Service task turn ended without a successful final result. Its outcome was saved with no automatic retry. Verify the result before the next step.',
          });
          return true;
        }
        if (interrupted.length) {
          store.update(id, {
            status: 'waiting_owner',
            error:
              firstSilenceReason ||
              'Engine connection dropped; history was reconciled automatically without resending. Send a message or click Continue.',
          });
          return true;
        }
        store.update(id, {status: 'idle', error: null});
        return true;
      });
      if (!committed) return;
      notify(id, true);
      event(id, 'recovery', 'Native history reconciled', {messages: uncertain.length});
    } catch (e: any) {
      if (e.runBusy) {
        holdNativeWriter(id, e);
        return;
      }
      if (e.engineMaintenance) {
        if (store.get(id).status !== 'paused_by_owner') {
          patch(id, {status: 'reconciling', error: e.message});
        }
        return;
      }
      const reason = String(e?.message || e);
      const findWork = (workId: string) => {
        try {
          return workspaceMail.get(workId);
        } catch (err) {
          if (err && typeof err === 'object' && 'status' in err && err.status === 404) return undefined;
          throw err;
        }
      };
      const parentConversationIds = store.transaction(() => {
        if (store.get(id).status !== 'paused_by_owner') {
          store.update(id, {status: 'waiting_owner', error: e.message});
        }
        const parents = new Set<string>();
        for (const m of uncertainMessages) {
          if (!m.workId && !confirmedStoppedMailTurns.has(m.id)) continue;
          const liveMsg = store.message(m.id);
          if (!liveMsg || liveMsg.conversationId !== id || liveMsg.workId !== m.workId) continue;
          if (!['sending', 'accepted', 'steering', 'steered', 'steer_uncertain'].includes(liveMsg.status) &&
              liveMsg.completionPending !== true) continue;
          const w = m.workId ? findWork(m.workId) : undefined;
          if (w && (w.origin === 'chat' || w.conversationId !== id || w.messageId !== m.id)) continue;
          const stoppedTurnId = confirmedStoppedMailTurns.get(m.id);
          if (stoppedTurnId && (!liveMsg.nativeTurnId || liveMsg.nativeTurnId === stoppedTurnId)) {
            interruptOrphanWorkDrafts(store, id, liveMsg.nativeTurnId ? liveMsg : {
              ...liveMsg, nativeTurnId: stoppedTurnId,
            });
          }
          if (!w) continue;
          if (w.status === 'dispatched' || w.status === 'running') {
            workspaceMail.finished(liveMsg, 'uncertain', {reason});
          } else if (w.status === 'uncertain' && (!w.reason || w.reason === RESTARTED_WORK_REASON)) {
            // Startup already held this attempt. Adding detail must not count another failure.
            w.reason = reason;
            workspaceMail.save(w);
            workspaceMail.unblockParents();
          }
          const parentCid = w.parent && findWork(w.parent)?.conversationId;
          if (parentCid && parentCid !== id) parents.add(parentCid);
        }
        return parents;
      }, true);
      notify(id, true);
      for (const parentCid of parentConversationIds) notify(parentCid, true);
      event(id, 'recovery', EN_RECOVERY_AUTO_RETRY_STOPPED_TITLE, {
        code: 'RECOVERY_AUTO_RETRY_STOPPED',
        reason: e.message,
        ...(uncertainForAudit.length ? {messageIds: uncertainForAudit} : {}),
      });
    } finally {
      lanes.setRecovering(id, false);
    }
  }

  function reconcileOnStartup() {
    const startupRows = store.db
      .prepare(
        `SELECT id, conversation_id, json_extract(data,'$.status') AS status, json_type(data,'$.completionPending') AS completionPendingType
         FROM message_journal
         WHERE json_extract(data,'$.status') IN ('steering','queued','sending','accepted')
            OR (json_extract(data,'$.status')='completed' AND json_type(data,'$.completionPending')='true')
         ORDER BY rowid`,
      )
      .all() as Array<{
      id: string;
      conversation_id: string;
      status: string;
      completionPendingType: string | null;
    }>;
    const byChat = new Map<string, typeof startupRows>();
    for (const row of startupRows) {
      let list = byChat.get(row.conversation_id);
      if (!list) {
        list = [];
        byChat.set(row.conversation_id, list);
      }
      list.push(row);
    }
    for (const c of store.conversations()) {
      const rows = byChat.get(c.id) || [];
      for (const m of rows) {
        if (m.status === 'steering') store.patchMessage(m.id, {status: 'steer_uncertain'});
      }
      if (
        c.status !== 'paused_by_owner' &&
        rows.some((m) => m.status === 'completed' && m.completionPendingType === 'true')
      ) {
        store.update(c.id, {
          status: 'reconciling',
          error: 'Manager restarted. Finalizing saved turn result without resending.',
        });
        continue;
      }
      const pending = rows.filter((m) => ['queued', 'sending', 'accepted'].includes(m.status));
      if (c.status === 'queued' && pending.length && pending.every((m) => m.status === 'queued')) {
        store.update(c.id, {status: 'idle'});
        continue;
      }
      if (
        ['running', 'queued'].includes(c.status) ||
        (c.status === 'waiting_owner' && pending.some((m) => ['sending', 'accepted'].includes(m.status)))
      ) {
        store.update(c.id, {
          status: 'reconciling',
          error: EN_GENERIC_RESTART_ERROR,
        });
      }
    }
  }

  return {recoveredOwnerContinuation, reconcile, reconcileOnStartup};
}
