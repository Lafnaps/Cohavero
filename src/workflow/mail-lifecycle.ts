import {randomUUID, createHash} from 'node:crypto';
import {CommandRejectedError, tryAttachmentOrBusyRejection} from '../command-errors.ts';
import {isLaneEffectivelyStopped} from '../owner-stop-store.ts';
import {hasVerifiedOwnerDecisionGate, validateWaitFor, waitReportBinding} from '../owner-attention.ts';
import {
  bindParentWake,
  blockedChildNoticeKey,
  completedChildNoticeKey,
  reconcileRetiredParentWake,
} from '../manual-parent-wake.ts';
import {childrenWakeMessageId} from '../continuation-wait.ts';
import {validateReportText} from '../task-limits.ts';
import {recordTaskProgress} from '../task-progress.ts';
import {nextQueued} from '../delivery.ts';
import {findOrphanStreamingAssistantIdsForInputs} from '../owner-reconcile-confirm.ts';
import type {Store} from '../store.ts';
import type {Conversation, Message} from '../types.ts';
import type {Work, WorkspaceMail} from '../workspace-mail.ts';
import {
  EN_WORK_OWNER_RESUME_REASON,
  SYSTEM_SENDER_CONTINUATION,
  isApplicationOrEffectUnknownHold,
} from '../system-facts.ts';
import {
  MAX_AUTO_CONTINUE_STEPS,
  MAX_WORK_RESOLUTION_CHARS,
  UUID_RE,
  insertWorkRow,
  isTerminalWork,
  mailConflict,
  runMailTransaction,
  updateAttemptRowForWork,
} from './mail-store.ts';
import {
  checkUnstartedDispatchedWork,
  type DispatchedCancelCheck,
} from './unstarted-dispatched.ts';

export type {DispatchedCancelCheck};

export function canCloseStaleRunningWork(
  mail: WorkspaceMail,
  w: Work,
  isConversationRuntimeBusy?: (conversationId: string) => boolean,
): boolean {
  if (w.origin !== 'chat' || w.status !== 'running' || !w.conversationId) return false;
  if (typeof isConversationRuntimeBusy !== 'function') return false;
  try {
    const c = mail.store.get(w.conversationId);
    if (['running', 'reconciling', 'queued'].includes(c.status)) return false;
    if (isConversationRuntimeBusy(c.id)) return false;
    const hasActiveInput = mail.store
      .pendingInputMetadata(c.id, false)
      .some(
        (m) =>
          m.role !== 'assistant' &&
          (m.completionPending === true ||
            ['sending', 'accepted', 'steering', 'steered', 'steer_uncertain'].includes(m.status)),
      );
    if (hasActiveInput) return false;
    if (mail.children(w.id).some((ch) => !['completed', 'cancelled'].includes(ch.status))) return false;
    return true;
  } catch {
    return false;
  }
}

export function markWorkStarted(mail: WorkspaceMail, m: Message): void {
  if (!m.workId) return;
  const w = mail.get(m.workId);
  if (w.messageId !== m.id || !['dispatched', 'running'].includes(w.status))
    throw mailConflict('Work attempt is no longer current');
  w.status = 'running';
  mail.save(w);
  mail.attempt(m.id, {status: 'running', startedAt: Date.now()});
}

export function recordWorkReport(mail: WorkspaceMail, conversationId: string, input: any) {
  validateWaitFor(input);
  validateReportText(input);
  const w = mail.current(conversationId);
  if (!w?.messageId || (input.id && input.id !== w.id)) throw mailConflict('No active work for this run');
  if (
    !['completed', 'continue', 'waiting_owner', 'waiting_children'].includes(input.status) ||
    !String(input.summary || '').trim()
  )
    throw mailConflict('Status and non-empty summary are required', 400);
  if (String(input.summary).length > 64000) throw mailConflict('Attach long results as a file', 400);
  if (input.status === 'continue' && !String(input.nextStep || '').trim()) throw mailConflict('nextStep is required', 400);
  const children = mail.children(w.id);
  if (input.status === 'waiting_children' && !children.some((c) => !isTerminalWork(c)))
    throw mailConflict(
      'No unfinished child works to wait for. Review the results and report the next step or outcome in the current turn.',
    );
  if (
    input.status === 'completed' &&
    children.some((c) => !isTerminalWork(c) && !(c.status === 'queued' && !c.messageId && !c.autoDispatch))
  )
    throw mailConflict('Unfinished child works remain');
  const attachments: string[] = input.attachments ?? [];
  const rejectAttachments = () => {
    const reason =
      'Report rejected: attachments accepts only attachment IDs from publish_result, not file paths. Publish the file with publish_result and pass the returned id (max 32). Fix report_work in the current turn without redoing completed work.';
    w.reportError = {messageId: w.messageId!, reason};
    mail.save(w);
    throw mailConflict(reason, 400);
  };
  if (!Array.isArray(attachments) || attachments.length > 32 || attachments.some((id) => typeof id !== 'string' || !id))
    rejectAttachments();
  for (const id of attachments) {
    try {
      mail.store.attachment(id);
    } catch (error: any) {
      if (error.status === 404) rejectAttachments();
      throw error;
    }
  }
  w.reportError = undefined;
  w.report = {
    ...waitReportBinding(mail.store.get(conversationId), mail.store.message(w.messageId)!, input),
    status: input.status,
    summary: String(input.summary),
    nextStep: input.nextStep || '',
    messageId: w.messageId,
    attachments,
  };
  mail.save(w);
  return {recorded: true, id: w.id, finalAfterTurn: true};
}

function completeWorkReply(mail: WorkspaceMail, w: Work): void {
  if (w.kind !== 'task' || w.from === 'owner') return;
  if (w.parent) {
    const parent = mail.get(w.parent);
    if (parent.conversationId) {
      const messageId = 'work-result-' + w.id;
      mail.store.enqueue(parent.conversationId, messageId, w.result || w.reason, w.resultAttachments || [], {
        role: 'system',
        sender: mail.label(w.to),
      });
      mail.store.patchMessage(messageId, {
        role: 'system',
        status: 'completed',
        sender: mail.label(w.to),
        recipient: mail.label(parent.to),
        ...(UUID_RE.test(w.to) ? {senderEntityId: w.to} : {}),
        ...(UUID_RE.test(parent.to) ? {recipientEntityId: parent.to} : {}),
        purpose: 'workspace_result',
        taskId: parent.origin === 'chat' ? parent.id : undefined,
      });
    }
    return;
  }
  const id = randomUUID();
  const now = Date.now();
  insertWorkRow(mail, {
    id,
    key: 'reply:' + w.id,
    fingerprint: w.id,
    from: w.to,
    to: w.from,
    kind: 'reply',
    text: `Work result ${w.id}:\n${w.result || w.reason}`,
    attachments: w.resultAttachments || [],
    parent: null,
    replyTo: w.id,
    root: w.root,
    depth: w.depth,
    status: 'queued',
    reason: '',
    createdAt: now,
    updatedAt: now,
  });
}

export interface WorkTurnFailureMeta {
  reason?: string;
  failureKind?: Work['failureKind'];
  hadExternalToolCalls?: boolean;
  failureDetail?: Work['failureDetail'];
}

function applyStructuredWorkFailure(
  w: Work,
  failureMeta: WorkTurnFailureMeta,
  guardReason?: string,
): boolean {
  const kind = failureMeta.failureKind;
  if (!kind) return false;
  w.failureKind = kind;
  w.hadExternalToolCalls =
    typeof failureMeta.hadExternalToolCalls === 'boolean' ? failureMeta.hadExternalToolCalls : undefined;
  w.failureDetail = failureMeta.failureDetail ? {...failureMeta.failureDetail} : undefined;
  if (kind === 'cyberPolicy') {
    w.reason =
      guardReason ||
      (w.hadExternalToolCalls === false
        ? 'Interrupted by OpenAI safety filter (cyberPolicy) before external commands ran. Start a new session or temporarily switch models and retry the work.'
        : 'Interrupted by OpenAI safety filter (cyberPolicy). Check the saved result; before retrying, start a new session or temporarily switch models.');
    return true;
  }
  if (kind === 'thirdPartyQuota') {
    const resetSuffix = w.failureDetail?.resetIn ? ` (resets in ${w.failureDetail.resetIn})` : '';
    w.reason =
      guardReason ||
      (w.hadExternalToolCalls === false
        ? `Interrupted by third-party model usage limit${resetSuffix} before external commands ran. Switch to a Gemini model or wait for the reset, then retry the work.`
        : `Interrupted by third-party model usage limit${resetSuffix}. Check the saved result, switch to a Gemini model or wait for the reset, then resume the work.`);
    return true;
  }
  if (kind === 'geminiApiError') {
    const summaryPart = w.failureDetail?.summary ? ` (${w.failureDetail.summary})` : '';
    const resetPart = w.failureDetail?.resetIn ? ` (resets in ${w.failureDetail.resetIn})` : '';
    w.reason =
      guardReason ||
      (w.hadExternalToolCalls === false
        ? `Interrupted by Gemini API error${summaryPart}${resetPart} before external commands ran. You can safely retry the work.`
        : `Interrupted by Gemini API error${summaryPart}${resetPart}. Check the saved result before resuming the work.`);
    return true;
  }
  return false;
}

export function finishWorkTurn(
  mail: WorkspaceMail,
  m: Message,
  status: string,
  failureMeta?: WorkTurnFailureMeta,
): void {
  if (!m.workId) return;
  runMailTransaction(mail.store, () => {
    const w = mail.get(m.workId!);
    if (w.messageId !== m.id || isTerminalWork(w)) return;
    mail.attempt(m.id, {status, finishedAt: Date.now()});
    const guardReason = recordTaskProgress(w, m.id + ':' + m.nativeTurnId, status, mail.limits(w));
    if (status !== 'completed') {
      w.status = 'uncertain';
      if (!failureMeta || !applyStructuredWorkFailure(w, failureMeta, guardReason)) {
        w.failureKind = undefined;
        w.hadExternalToolCalls = undefined;
        w.failureDetail = undefined;
        w.reason =
          guardReason || failureMeta?.reason?.trim() || 'Turn interrupted: result verification required before continuing';
      }
      mail.save(w);
      mail.unblockParents();
      return;
    }
    const report = w.report?.messageId === m.id ? w.report : null;
    if (!report) {
      if (w.kind !== 'task') {
        w.failureKind = undefined;
        w.hadExternalToolCalls = undefined;
        w.failureDetail = undefined;
        w.status = 'completed';
        w.completedAt ??= Date.now();
        mail.save(w);
        return;
      }
      w.status = 'uncertain';
      if (w.reportError?.messageId === m.id) {
        w.failureKind = undefined;
        w.hadExternalToolCalls = undefined;
        w.failureDetail = undefined;
        w.reason = w.reportError.reason;
      } else if (failureMeta && applyStructuredWorkFailure(w, failureMeta, guardReason)) {
        // Structured inline provider failure (e.g. agy.exe third-party 5h limit or Gemini API error
        // delivered as an end_turn warning text without calling report_work).
      } else {
        w.failureKind = undefined;
        w.hadExternalToolCalls = undefined;
        w.failureDetail = undefined;
        w.reason =
          'Turn finished without an accepted report_work; result requires verification and automatic replay is not allowed';
      }
      mail.save(w);
      mail.unblockParents();
      return;
    }
    w.failureKind = undefined;
    w.hadExternalToolCalls = undefined;
    w.failureDetail = undefined;
    w.reason = report.summary;
    if (report.status === 'completed') {
      if (
        mail
          .children(w.id)
          .some((child) => !isTerminalWork(child) && !(child.status === 'queued' && !child.messageId && !child.autoDispatch))
      ) {
        w.status = 'waiting_children';
        w.reason = 'Completion held until child works finish';
        mail.save(w);
        return;
      }
      w.status = 'completed';
      w.completedAt ??= Date.now();
      w.result = report.summary;
      w.resultAttachments = report.attachments;
      mail.save(w);
      completeWorkReply(mail, w);
    } else if (report.status === 'continue') {
      const workAttemptRow = mail.store.db
        .prepare(
          "SELECT count(*) AS n FROM workspace_attempts WHERE work_id=? AND coalesce(CASE WHEN json_valid(data) THEN json_extract(data,'$.status') END,'') != 'cancelled' AND coalesce(CASE WHEN json_valid(data) THEN json_extract(data,'$.ownerResumed') END,0) != 1",
        )
        .get(w.id) as {n: number} | undefined;
      const autoStepsUsed = Math.max(0, Number(workAttemptRow?.n || 0) - 1);
      const limitReason =
        autoStepsUsed >= MAX_AUTO_CONTINUE_STEPS
          ? `Automatic continuation limit reached (${autoStepsUsed}/${MAX_AUTO_CONTINUE_STEPS}); owner decision required`
          : '';
      if (guardReason || limitReason) {
        w.status = 'waiting_owner';
        w.reason = guardReason || limitReason;
        if (limitReason && w.report) {
          w.report = {...w.report, status: 'waiting_owner', waitFor: 'owner', summary: limitReason};
        }
      } else {
        w.status = 'queued';
      }
      mail.save(w);
    } else {
      w.status = report.status;
      mail.save(w);
    }
    mail.store.ownerAttention.commit(w, m, status);
    mail.unblockParents();
  });
}

function canContinueParentWork(mail: WorkspaceMail, p: Work): boolean {
  if (p.origin === 'chat' && !mail.parentWake(p)) return false;
  if (!p.conversationId || !p.messageId || mail.stopped || mail.registryError) return false;
  const c = mail.store.get(p.conversationId);
  const input = mail.store.message(p.messageId);
  const lastStarted = mail.store.findLastMessageMetadata(
    c.id,
    (m) =>
      m.role !== 'assistant' &&
      m.purpose !== 'workspace_result' &&
      !['queued', 'cancelled'].includes(m.status) &&
      !(
        m.role === 'user' &&
        !m.sender &&
        !m.workId &&
        !m.purpose &&
        m.deliveryMode === 'immediate' &&
        m.status === 'steered_completed' &&
        m.taskId === p.id &&
        (input?.taskId === p.id || input?.workId === p.id) &&
        !!input?.nativeTurnId &&
        m.nativeTurnId === input.nativeTurnId
      ),
  );
  if (
    input?.conversationId !== c.id ||
    input.status !== 'completed' ||
    lastStarted?.id !== p.messageId ||
    !['idle', 'completed', 'waiting_children', 'running'].includes(c.status) ||
    (p.origin === 'chat' ? c.activeTaskId !== p.id : input.workId !== p.id) ||
    (c.currentExecution && (c.currentExecution.phase !== 'finished' || c.currentExecution.inputId !== p.messageId)) ||
    mail.projectMode(c.project) === 'paused' ||
    mail.store.pendingInputMetadata(c.id).some((m) => ['sending', 'accepted'].includes(m.status)) ||
    nextQueued(mail.store, c.id)
  )
    return false;
  return true;
}

function notifyBlockedChildrenWork(mail: WorkspaceMail, p: Work, children: Work[]): void {
  const wake = mail.parentWake(p);
  if (!wake) return;
  children = children.filter((child) => wake.events.some((e) => e.childId === child.id));
  const blocked = children.filter(
    (c) =>
      ['uncertain', 'waiting_owner'].includes(c.status) ||
      mail.execution(c).state === 'blocked' ||
      wake.events.some((e) => e.childId === c.id && e.event === 'blocked'),
  );
  const notices = blocked
    .map((c) => ({work: c, key: blockedChildNoticeKey(mail, c)}))
    .filter((n) => p.blockedChildNotices?.[n.work.id] !== n.key);
  if (!p.conversationId || !p.messageId || mail.stopped || mail.registryError) return;
  mail.store.transaction(() => {
    const c = mail.store.get(p.conversationId!);
    const revisions = children
      .filter((w) => w.status === 'completed')
      .map((w) => ({work: w, key: completedChildNoticeKey(w)}))
      .filter((n) => p.completedChildNotices?.[n.work.id] !== n.key);
    if (!notices.length && !revisions.length) return;
    const receipt = mail.store.db.prepare(
      `SELECT 1 FROM message_journal j LEFT JOIN message_streaming_drafts d ON d.id=j.id WHERE j.id=? AND j.conversation_id=?
      AND json_extract(coalesce(d.data_json,j.data),'$.purpose')='workspace_result' AND json_extract(coalesce(d.data_json,j.data),'$.status')='completed'
      AND j.rowid > (SELECT rowid FROM message_journal WHERE id=?)`,
    );
    const completed = revisions.filter((n) => receipt.get('work-result-' + n.work.id, c.id, p.messageId!));
    if (!notices.length && !completed.length) return;
    if (!canContinueParentWork(mail, p)) return;
    const reason = completed.length
      ? 'New colleague results received. Review them and continue available work without repeating completed assignments.'
      : 'Child work is blocked. Review the saved result and reason; do not repeat completed work or restart the child work automatically.';
    const blockedEntries = notices.map((n) => [n.work.id, n.key] as const);
    const completedEntries = completed.map((n) => [n.work.id, n.key] as const);
    if (p.origin === 'chat') {
      const mid =
        (completed.length ? 'child-update-' : 'child-blocked-') +
        createHash('sha256')
          .update(p.id + [...notices, ...completed].map((n) => n.key).join(':'))
          .digest('hex')
          .slice(0, 40);
      mail.store.enqueue(
        c.id,
        mid,
        reason +
          '\n' +
          [...notices, ...completed]
            .map((n) => `${mail.label(n.work.to)} \u00b7 ${n.work.id} \u00b7 ${n.work.status}\n${n.work.result || mail.execution(n.work).reason || n.work.reason}`)
            .join('\n\n'),
        [],
        {role: 'system', sender: SYSTEM_SENDER_CONTINUATION, taskId: p.id, deliveryMode: 'after_step'},
      );
      mail.store.patchMessage(mid, {
        role: 'system',
        sender: SYSTEM_SENDER_CONTINUATION,
        taskId: p.id,
        parentWake: bindParentWake(
          {...wake, events: wake.events.filter((e) => [...notices, ...completed].some((n) => n.work.id === e.childId))},
          mail.store.message(mid)!,
        ),
      });
      mail.store.update(c.id, {status: 'queued'});
      p.parentWakePending = {
        wakeMessageId: mid,
        sourceInputId: wake.sourceInputId,
        sourceTurnId: wake.sourceTurnId,
        ownerInputId: wake.ownerInputId,
        authority: wake.authority,
        stopRevision: wake.stopRevision,
        priorStatus: p.status === 'waiting_children' ? 'waiting_children' : 'running',
        ...(blockedEntries.length ? {blockedNoticeKeys: Object.fromEntries(blockedEntries)} : {}),
        ...(completedEntries.length ? {completedNoticeKeys: Object.fromEntries(completedEntries)} : {}),
      };
    }
    p.blockedChildNotices = {...p.blockedChildNotices, ...Object.fromEntries(blockedEntries)};
    if (completedEntries.length)
      p.completedChildNotices = {
        ...p.completedChildNotices,
        ...Object.fromEntries(completedEntries),
      };
    p.status = p.origin === 'chat' ? 'running' : 'queued';
    p.reason = reason;
    mail.save(p);
  });
}

export function unblockWaitingParents(mail: WorkspaceMail): void {
  for (const c of mail.store.conversations().filter((c) => c.nativeChildren && c.nativeChildren.taskId === c.activeTaskId)) {
    reconcileRetiredParentWake(mail.store, mail, c.id);
    let preP: Work;
    try {
      preP = mail.get(c.activeTaskId!);
    } catch (err: any) {
      if (err?.status === 404) continue;
      throw err;
    }
    const preWake = mail.parentWake(preP);
    if (!preWake?.events.some((e) => e.source === 'codex')) continue;
    mail.store.transaction(() => {
      let p: Work;
      try {
        p = mail.get(c.activeTaskId!);
      } catch (err: any) {
        if (err?.status === 404) return;
        throw err;
      }
      const wake = mail.parentWake(p);
      const events = wake?.events.filter((e) => e.source === 'codex');
      if (!wake || !events?.length) return;
      const mid =
        'native-children-' + createHash('sha256').update(JSON.stringify([p.id, events])).digest('hex').slice(0, 40);
      if (mail.store.message(mid)) return;
      mail.store.enqueue(
        c.id,
        mid,
        'Child workers of the current turn finished. Collect their results and continue only the active authorized task; do not repeat completed actions.',
        [],
        {role: 'system', sender: SYSTEM_SENDER_CONTINUATION, taskId: p.id, deliveryMode: 'after_step'},
      );
      mail.store.patchMessage(mid, {parentWake: bindParentWake({...wake, events}, mail.store.message(mid)!)});
      mail.store.update(c.id, {status: 'queued'});
      p.parentWakePending = {
        wakeMessageId: mid,
        sourceInputId: wake.sourceInputId,
        sourceTurnId: wake.sourceTurnId,
        ownerInputId: wake.ownerInputId,
        authority: wake.authority,
        stopRevision: wake.stopRevision,
        priorStatus: p.status === 'waiting_children' ? 'waiting_children' : 'running',
      };
      p.status = 'running';
      p.reason = 'Internal worker results received';
      mail.save(p);
    });
  }
  for (const initial of mail
    .activeWorks()
    .filter(
      (w) =>
        w.status === 'waiting_children' ||
        (w.origin === 'chat' &&
          w.status === 'running' &&
          (w.report?.status === 'continue' ||
            w.report?.status === 'waiting_children' ||
            w.parentWakePending?.priorStatus === 'waiting_children')),
    )) {
    let p = initial;
    if (p.origin === 'chat' && p.conversationId) {
      if (reconcileRetiredParentWake(mail.store, mail, p.conversationId).length > 0) {
        try {
          p = mail.get(p.id);
        } catch (err: any) {
          if (err?.status === 404) continue;
          throw err;
        }
      }
    }
    if (
      p.status !== 'waiting_children' &&
      !(p.origin === 'chat' && p.status === 'running' && p.report?.status === 'continue')
    ) {
      continue;
    }
    const children = mail.children(p.id);
    if (p.origin !== 'chat') {
      if (p.status === 'waiting_children' && p.autoDispatch && children.length && children.every(isTerminalWork)) {
        if (!canContinueParentWork(mail, p)) continue;
        p.status = 'queued';
        p.reason = 'Child work results received';
        mail.save(p);
      }
      continue;
    }
    const wake = mail.parentWake(p);
    if (!wake) continue;
    if (children.length && children.every(isTerminalWork)) {
      if (!canContinueParentWork(mail, p)) continue;
      if (p.conversationId) {
        const c = mail.store.get(p.conversationId);
        if (c.activeTaskId !== p.id || ['paused_by_owner', 'waiting_owner'].includes(c.status)) continue;
        const pending =
          mail.store
            .pendingInputMetadata(c.id, false)
            .some((m) => m.role !== 'assistant' && ['sending', 'accepted'].includes(m.status)) ||
          !!nextQueued(mail.store, c.id);
        if (!pending) {
          const colleagueEvents = wake.events.filter((e) => !e.source);
          const newlyCompleted = children.filter((ch) => colleagueEvents.some((e) => e.childId === ch.id));
          if (!newlyCompleted.length) continue;
          mail.store.transaction(() => {
            const mid = childrenWakeMessageId(p.id, newlyCompleted);
            mail.store.enqueue(
              c.id,
              mid,
              'Continue the current task with colleague results. Review completed work and do not repeat actions.\n' +
                newlyCompleted.map((ch) => mail.label(ch.to) + ': ' + (ch.result || ch.reason)).join('\n\n'),
              [],
              {role: 'system', sender: SYSTEM_SENDER_CONTINUATION, taskId: p.id, deliveryMode: 'after_step'},
            );
            mail.store.patchMessage(mid, {
              role: 'system',
              sender: SYSTEM_SENDER_CONTINUATION,
              taskId: p.id,
              parentWake: bindParentWake(
                {...wake, events: colleagueEvents.filter((e) => newlyCompleted.some((ch) => ch.id === e.childId))},
                mail.store.message(mid)!,
              ),
            });
            mail.store.update(c.id, {status: 'queued'});
            const noticeEntries = newlyCompleted
              .filter((ch) => ch.status === 'completed')
              .map((ch) => [ch.id, completedChildNoticeKey(ch)] as const);
            if (noticeEntries.length) {
              p.completedChildNotices = {
                ...p.completedChildNotices,
                ...Object.fromEntries(noticeEntries),
              };
            }
            p.parentWakePending = {
              wakeMessageId: mid,
              sourceInputId: wake.sourceInputId,
              sourceTurnId: wake.sourceTurnId,
              ownerInputId: wake.ownerInputId,
              authority: wake.authority,
              stopRevision: wake.stopRevision,
              priorStatus: p.status === 'waiting_children' ? 'waiting_children' : 'running',
              ...(noticeEntries.length ? {completedNoticeKeys: Object.fromEntries(noticeEntries)} : {}),
            };
            p.status = 'running';
            p.reason = 'Colleague results received';
            mail.save(p);
          });
        } else {
          p.status = 'running';
          p.reason = 'Colleague results received';
          mail.save(p);
        }
      }
    } else {
      notifyBlockedChildrenWork(mail, p, children);
    }
  }
}

export function assertIncomingWorkCas(
  w: Work,
  expectedConversationId: string,
  expected?: {expectedUpdatedAt?: number; expectedStatus?: 'waiting_owner' | 'uncertain'},
): void {
  if (
    w.origin === 'chat' ||
    w.conversationId !== expectedConversationId ||
    !['waiting_owner', 'uncertain'].includes(w.status) ||
    (expected?.expectedStatus !== undefined && w.status !== expected.expectedStatus)
  ) {
    throw new CommandRejectedError(
      'INCOMING_WORK_CHANGED',
      'Incoming work has already changed status. Refresh state and send the message again.',
      409,
    );
  }
  if (expected?.expectedUpdatedAt !== undefined && w.updatedAt !== expected.expectedUpdatedAt) {
    throw new CommandRejectedError(
      'INCOMING_WORK_CHANGED',
      'Incoming work changed after check. Refresh state before sending.',
      409,
    );
  }
}

export function checkUnstartedDispatchedWorkCancel(
  mail: WorkspaceMail,
  w: Work,
): DispatchedCancelCheck {
  return checkUnstartedDispatchedWork(mail.store, w);
}

export function interruptOrphanWorkDrafts(store: Store, conversationId: string, msg: Message): void {
  for (const id of findOrphanStreamingAssistantIdsForInputs(store.db, conversationId, [msg])) {
    store.patchMessage(id, {status: 'interrupted'});
  }
}

function canSettleIncomingMessage(msg: Message): boolean {
  return ['sending', 'accepted'].includes(msg.status) && msg.completionPending !== true;
}

export function settleUnsettledIncomingWorkMessage(store: Store, conversationId: string, msg: Message): void {
  const live = store.message(msg.id);
  if (!live || live.conversationId !== conversationId || msg.conversationId !== conversationId ||
      live.workId !== msg.workId || !canSettleIncomingMessage(msg) || !canSettleIncomingMessage(live)) {
    throw new CommandRejectedError('BUSY', 'Work input is no longer available for settlement.', 409);
  }
  store.patchMessage(msg.id, {status: 'owner_reconciled'});
  interruptOrphanWorkDrafts(store, conversationId, live);
  const fresh = store.get(conversationId);
  const updates: Partial<Conversation> = {};
  if (fresh.executionBinding?.pendingInputId === msg.id) {
    updates.executionBinding = {...fresh.executionBinding, pendingInputId: null};
  }
  if (fresh.currentExecution?.inputId === msg.id && fresh.currentExecution.phase !== 'finished') {
    const finished = {...fresh.currentExecution, phase: 'finished' as const, finishedAt: new Date().toISOString()};
    updates.currentExecution = finished;
  }
  if (updates.executionBinding || updates.currentExecution) store.update(conversationId, updates);
}

// Shared by adapter teardown and the final write. Never settle an unrelated input or a pending completion.
export function pendingInputForWorkCancellation(store: Store, w: Work): Message | null {
  if (!w.conversationId) return null;
  const pending = store.pendingInputMetadata(w.conversationId, false);
  if (!pending.length) return null;
  if (w.origin !== 'chat' && w.status === 'uncertain' && w.messageId &&
      pending.length === 1 && pending[0].id === w.messageId) {
    const m = store.message(w.messageId);
    if (m && m.conversationId === w.conversationId && m.workId === w.id && canSettleIncomingMessage(m)) return m;
  }
  throw new CommandRejectedError('BUSY', 'Previous turn is still active; stop the worker in chat first', 409);
}

export function cancelWorkInTransaction(
  mail: WorkspaceMail,
  id: string,
  reason?: string,
  assertConversationInactive?: (conversationId: string, work?: Work) => void,
): Work {
  const w = mail.get(id);
  if (w.status === 'cancelled') return w;
  if (w.status === 'running') {
    if (w.origin !== 'chat' || !w.conversationId || !assertConversationInactive)
      throw mailConflict('Cancellation is only available before the next work turn is dispatched');
    assertConversationInactive(w.conversationId, w);
    const c = mail.store.get(w.conversationId);
    if (
      ['running', 'reconciling', 'queued'].includes(c.status) ||
      mail.store.pendingInputMetadata(c.id).length > 0 ||
      mail.children(w.id).some((ch) => !['completed', 'cancelled'].includes(ch.status))
    )
      throw mailConflict(
        'Task is still running or has unfinished child works; stop the active turn or close child works first',
      );
    w.status = 'cancelled';
    w.completedAt ??= Date.now();
    w.reason = reason?.trim() || 'Inactive task closed by owner; previous results preserved';
    mail.save(w);
    if (c.activeTaskId === w.id) {
      mail.store.update(c.id, {activeTaskId: undefined});
    }
    return w;
  }
  const stopped = ['uncertain', 'waiting_owner', 'waiting_children'].includes(w.status);
  if (w.status !== 'queued' && w.status !== 'dispatched' && !stopped)
    throw mailConflict('Cancellation is only available before the next work turn is dispatched');
  if (w.status === 'dispatched') {
    if (w.conversationId) assertConversationInactive?.(w.conversationId, w);
    const check = checkUnstartedDispatchedWorkCancel(mail, w);
    if (!check.ok) {
      throw new CommandRejectedError(check.code, check.error, check.status);
    }
  }
  if (stopped && w.conversationId) {
    assertConversationInactive?.(w.conversationId, w);
    const c = mail.store.get(w.conversationId);
    if (c.status === 'reconciling') {
      throw new CommandRejectedError(
        'NEEDS_RECOVERY',
        'Reconcile history after the disconnect first; cancelling work is unavailable.',
        409,
      );
    }
    if (!['idle', 'completed', 'waiting_owner', 'waiting_children', 'paused_by_owner'].includes(c.status))
      throw new CommandRejectedError('BUSY', 'Previous turn is still active; stop the worker in chat first', 409);
    const m = pendingInputForWorkCancellation(mail.store, w);
    if (m) {
      if (!assertConversationInactive) throw mailConflict('Verify the lane is inactive before cancelling delivery');
      settleUnsettledIncomingWorkMessage(mail.store, c.id, m);
      updateAttemptRowForWork(mail.store, m.id, w.id, {status: 'cancelled', finishedAt: Date.now()});
    }
  }
  if (w.messageId) {
    const m = mail.store.message(w.messageId);
    if (m && (
      m.completionPending === true ||
      (w.status === 'dispatched' && m.status !== 'queued') ||
      ['sending', 'accepted', 'steering', 'steered', 'steer_uncertain'].includes(m.status)
    ))
      throw mailConflict('Delivery has already started; stop the worker first');
    const cancelledQueuedMessage = m?.status === 'queued';
    if (cancelledQueuedMessage && m) {
      mail.store.patchMessage(m.id, {status: 'cancelled'});
      updateAttemptRowForWork(mail.store, m.id, w.id, {status: 'cancelled', finishedAt: Date.now()});
    }
    if (m) {
      const c = mail.store.get(m.conversationId);
      const updates: Partial<Conversation> = {};
      if (
        cancelledQueuedMessage &&
        ['queued', 'waiting_quota', 'retry_wait'].includes(c.status) &&
        !c.ownerStop?.stopped &&
        mail.store.pendingInputMetadata(c.id, false).length === 0
      ) {
        const remainingQueued = mail.store.queuedMessages(c.id).filter((q) => q.role !== 'assistant');
        const hasEligibleOwnerInput = remainingQueued.some(
          (q) =>
            !q.workId &&
            q.purpose !== 'dispatcher_bootstrap' &&
            mail.store.inputDispatchAllowed(q),
        );
        if (remainingQueued.length === 0 || hasEligibleOwnerInput) {
          updates.status = 'idle';
          updates.error = null;
          updates.retryAt = null;
        }
      }
      if (c.ownerAttentionReport?.taskId === w.id) {
        updates.ownerAttentionReport = undefined;
      }
      if (Object.keys(updates).length > 0) {
        mail.store.update(c.id, updates);
      }
    }
  } else if (w.conversationId) {
    try {
      const c = mail.store.get(w.conversationId);
      if (c.ownerAttentionReport?.taskId === w.id) {
        mail.store.update(c.id, {ownerAttentionReport: undefined});
      }
    } catch {}
  }
  const previousStatus = w.status;
  w.status = 'cancelled';
  w.completedAt ??= Date.now();
  w.failureKind = undefined;
  w.hadExternalToolCalls = undefined;
  w.failureDetail = undefined;
  w.reason = reason?.trim() || 'Further execution cancelled by owner; previous results preserved';
  mail.save(w);

  if (
    w.origin !== 'chat' &&
    w.conversationId &&
    ['waiting_owner', 'uncertain'].includes(previousStatus)
  ) {
    releaseIncomingWorkConversationHold(mail, w.conversationId, w.id);
  }
  return w;
}

// R2-04: Check for independent holds after the work and its input have settled in the same transaction.
export function releaseIncomingWorkConversationHold(
  mail: WorkspaceMail,
  conversationId: string,
  resolvedWorkId: string,
): void {
  const c = mail.store.get(conversationId);
  if (
    !['waiting_owner', 'idle', 'completed'].includes(c.status) ||
    Boolean(c.networkRecovery) ||
    isApplicationOrEffectUnknownHold(c, mail.store.db) ||
    isLaneEffectivelyStopped(mail.store.db, c) ||
    mail.isConversationBusy(c.id) ||
    mail.store.pendingInputMetadata(c.id, false).length !== 0 ||
    mail.blockingIncomingWorks(c.id).length !== 0 ||
    (c.ownerAttentionReport && c.ownerAttentionReport.taskId !== resolvedWorkId)
  ) return;
  let activeChatWork: Work | undefined;
  if (c.activeTaskId && c.activeTaskId !== resolvedWorkId) {
    try {
      activeChatWork = mail.get(c.activeTaskId);
    } catch (err) {
      if (!err || typeof err !== 'object' || !('status' in err) || err.status !== 404) throw err;
    }
  }
  if (activeChatWork?.status === 'waiting_owner') return;
  if (c.status !== 'waiting_owner') {
    if ((c.error !== null || c.retryAt !== null) && ['queued', 'running'].includes(mail.get(resolvedWorkId).status)) {
      mail.store.update(c.id, {error: null, retryAt: null});
    }
    return;
  }
  const remainingQueued = mail.store.queuedMessages(c.id).filter((q) => q.role !== 'assistant');
  const hasEligibleOwnerInput = remainingQueued.some(
    (q) => !q.workId && q.purpose !== 'dispatcher_bootstrap' && mail.store.inputDispatchAllowed(q),
  );
  if (remainingQueued.length && !hasEligibleOwnerInput) return;
  mail.store.update(c.id, {
    status: !hasEligibleOwnerInput && activeChatWork?.status === 'waiting_children' ? 'waiting_children' : 'idle',
    error: null,
    retryAt: null,
    ...(c.ownerAttentionReport?.taskId === resolvedWorkId ? {ownerAttentionReport: undefined} : {}),
  });
}

export function cancelWorkTree(
  mail: WorkspaceMail,
  id: string,
  options?: {
    cancelQueuedChildren?: boolean;
    reason?: string;
    assertBeforeCancel?: () => void;
    assertConversationInactive?: (conversationId: string, work?: Work) => void;
  },
): {work: Work; cancelledChildren: string[]; affectedConversationIds: string[]} {
  return runMailTransaction(mail.store, () => {
    options?.assertBeforeCancel?.();
    const affected = new Set<string>();
    const work = cancelWorkInTransaction(mail, id, options?.reason, options?.assertConversationInactive);
    if (work.conversationId) affected.add(work.conversationId);
    if (work.parent) {
      try {
        const parentConvId = mail.get(work.parent).conversationId;
        if (parentConvId) affected.add(parentConvId);
      } catch {}
    }
    const cancelledChildren: string[] = [];
    if (options?.cancelQueuedChildren === true) {
      const stack = [...mail.children(work.id)];
      const visited = new Set<string>();
      while (stack.length) {
        const ch = stack.pop()!;
        if (visited.has(ch.id)) continue;
        visited.add(ch.id);
        for (const grand of mail.children(ch.id)) stack.push(grand);
        if (ch.status === 'queued' && !ch.messageId) {
          cancelWorkInTransaction(mail, ch.id, options.reason || 'Cancelled along with parent work');
          cancelledChildren.push(ch.id);
          if (ch.conversationId) affected.add(ch.conversationId);
        } else if (ch.status === 'dispatched') {
          let inactive = true;
          if (ch.conversationId && options?.assertConversationInactive) {
            try {
              options.assertConversationInactive(ch.conversationId, ch);
            } catch {
              inactive = false;
            }
          }
          if (inactive && checkUnstartedDispatchedWorkCancel(mail, ch).ok) {
            cancelWorkInTransaction(
              mail,
              ch.id,
              options.reason || 'Cancelled along with parent work',
              options?.assertConversationInactive,
            );
            cancelledChildren.push(ch.id);
            if (ch.conversationId) affected.add(ch.conversationId);
          }
        }
      }
    }
    mail.unblockParents();
    return {work, cancelledChildren, affectedConversationIds: [...affected]};
  });
}

export function cancelDispatchedQueuedWork(
  mail: WorkspaceMail,
  id: string,
  expectedConversationId: string,
  expectedMessageId: string,
  options?: {
    expectedUpdatedAt?: number;
    reason?: string;
    assertConversationInactive?: (conversationId: string, work?: Work) => void;
  },
): {work: Work; parentConversationId: string | null} {
  return runMailTransaction(mail.store, () => {
    let w: Work;
    try {
      w = mail.get(id);
    } catch {
      throw new CommandRejectedError('INCOMING_WORK_CHANGED', 'Incoming work not found or already closed', 409);
    }
    if (
      w.origin === 'chat' ||
      w.conversationId !== expectedConversationId ||
      w.status !== 'dispatched' ||
      w.messageId !== expectedMessageId ||
      (options?.expectedUpdatedAt !== undefined && w.updatedAt !== options.expectedUpdatedAt)
    ) {
      throw new CommandRejectedError(
        'INCOMING_WORK_CHANGED',
        'Incoming work has already changed status. Refresh state and try again.',
        409,
      );
    }
    const cancelled = cancelWorkInTransaction(
      mail,
      id,
      options?.reason || 'Cancelled by owner in lane chat',
      options?.assertConversationInactive,
    );
    let parentConversationId: string | null = null;
    if (cancelled.parent) {
      try {
        parentConversationId = mail.get(cancelled.parent).conversationId || null;
      } catch {
        parentConversationId = null;
      }
    }
    mail.unblockParents();
    return {work: cancelled, parentConversationId};
  });
}

export function cancelUncertainWorkInTransaction(mail: WorkspaceMail, id: string, expectedConversationId: string): Work {
  const w = mail.get(id);
  if (w.origin === 'chat' || w.conversationId !== expectedConversationId || w.status !== 'uncertain') {
    throw mailConflict('Work changed and is no longer in uncertain status');
  }
  return cancelWorkInTransaction(
    mail, id, 'Verification confirmed by owner; further execution cancelled without replay',
    (cid) => {
      if (mail.isConversationBusy(cid)) throw mailConflict('Previous turn is still active; cannot clear work');
    },
  );
}

export function cancelWorkForOwnerOverride(
  mail: WorkspaceMail,
  id: string,
  expectedConversationId: string,
  options?: {
    expectedUpdatedAt?: number;
    expectedStatus?: 'waiting_owner' | 'uncertain';
    reason?: string;
    requireSingleBlocker?: boolean;
    assertConversationInactive?: (conversationId: string) => void;
  },
): {work: Work; parentConversationId: string | null} {
  return runMailTransaction(mail.store, () => {
    let w: Work;
    try {
      w = mail.get(id);
    } catch {
      throw new CommandRejectedError('INCOMING_WORK_CHANGED', 'Incoming work not found or already closed', 409);
    }
    assertIncomingWorkCas(w, expectedConversationId, options);
    options?.assertConversationInactive?.(expectedConversationId);
    const cancelled = cancelWorkInTransaction(
      mail,
      id,
      options?.reason || 'Cancelled by owner: lane switched to a new chat task',
      options?.assertConversationInactive,
    );
    const chat = mail.store.get(expectedConversationId);
    if (chat.ownerAttentionReport?.taskId === cancelled.id) {
      mail.store.update(expectedConversationId, {ownerAttentionReport: undefined});
    }
    let parentConversationId: string | null = null;
    if (cancelled.parent) {
      try {
        parentConversationId = mail.get(cancelled.parent).conversationId || null;
      } catch {
        parentConversationId = null;
      }
    }
    mail.unblockParents();
    if (options?.requireSingleBlocker !== false) {
      const remaining = mail
        .blockingIncomingWorks(expectedConversationId)
        .filter(
          (other) =>
            other.origin !== 'chat' &&
            other.conversationId === expectedConversationId &&
            ['waiting_owner', 'uncertain'].includes(other.status),
        );
      if (remaining.length > 0) {
        throw new CommandRejectedError(
          'INCOMING_WORK_UNCONFIRMED',
          'Another waiting or unconfirmed work remains on this lane; check the Tasks panel.',
          409,
        );
      }
    }
    return {work: cancelled, parentConversationId};
  });
}

export function resumeWorkForOwner(
  mail: WorkspaceMail,
  id: string,
  resolution: string,
  expected?: {
    updatedAt: number;
    key: string;
    root: string;
    reason?: string;
    reportStatus: string;
    reportMessageId: string;
    nextStep: string;
  },
  options?: {
    attachments?: string[];
    rearmParent?: boolean;
    canRearmParent?: (parentChat: Conversation) => boolean;
    onParentRearmed?: (conversationId: string) => void;
  },
): Work {
  return runMailTransaction(mail.store, () => {
    const w = mail.get(id);
    const cleanAttachments = Array.isArray(options?.attachments)
      ? [...new Set(options.attachments.filter((aid): aid is string => typeof aid === 'string' && aid.length > 0))]
      : [];
    for (const aid of cleanAttachments) {
      try {
        mail.store.attachment(aid);
      } catch (err) {
        const rejected = tryAttachmentOrBusyRejection(err, aid);
        if (rejected) throw rejected;
        throw err;
      }
    }
    if (
      expected &&
      (expected.updatedAt !== w.updatedAt ||
        expected.key !== w.key ||
        expected.root !== w.root ||
        (expected.reason !== undefined && expected.reason !== w.reason) ||
        expected.reportStatus !== (w.report?.status || '') ||
        expected.reportMessageId !== (w.report?.messageId || '') ||
        expected.nextStep !== (w.report?.nextStep || ''))
    )
      throw new CommandRejectedError(
        'INCOMING_WORK_CHANGED',
        'Work changed after check; resume aborted',
        409,
      );
    const trimmedResolution = String(resolution || '').trim();
    if (trimmedResolution.length > MAX_WORK_RESOLUTION_CHARS) {
      throw new CommandRejectedError(
        'RESOLUTION_TOO_LONG',
        `Work resolution is too long (max ${MAX_WORK_RESOLUTION_CHARS} characters). Shorten the text or attach it as a file.`,
        400,
      );
    }
    const effectiveResolution =
      trimmedResolution || (cleanAttachments.length > 0 ? 'Owner files attached.' : '');
    if (!['waiting_owner', 'uncertain'].includes(w.status) || !effectiveResolution)
      throw new CommandRejectedError('INVALID_INPUT', 'Owner decision required after work verification', 400);

    let rearmCandidate: {parent: Work; parentConversationId: string} | null = null;
    if (options?.rearmParent === true && w.origin !== 'chat' && w.parent) {
      try {
        const parent = mail.get(w.parent);
        if (
          parent.status === 'waiting_owner' &&
          parent.report?.waitFor === 'owner' &&
          parent.conversationId &&
          parent.messageId
        ) {
          const parentChat = mail.store.get(parent.conversationId);
          const activeInputRow = mail.store.db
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
            .get(parent.conversationId) as {id: string; data: string} | undefined;
          const currentInput = activeInputRow ? (JSON.parse(activeInputRow.data) as Message) : undefined;
          const chatMatches =
            parentChat.status === 'waiting_owner' ||
            (parentChat.status === 'completed' && parentChat.ownerAttentionReport?.taskId === parent.id);
          if (
            chatMatches &&
            !isLaneEffectivelyStopped(mail.store.db, parentChat) &&
            hasVerifiedOwnerDecisionGate(parent, parentChat, currentInput) &&
            (!options.canRearmParent || options.canRearmParent(parentChat))
          ) {
            rearmCandidate = {parent, parentConversationId: parent.conversationId};
          }
        }
      } catch {
        // Missing/retired parent never blocks resuming the child work itself.
      }
    }

    // Keep the existing timeline text, but record authority separately from the sender's prose.
    w.ownerResolutions = [...(w.ownerResolutions || []).slice(-19), {
      text: effectiveResolution,
      ...(cleanAttachments.length ? {attachments: [...cleanAttachments]} : {}),
      at: Date.now(),
      source: 'owner_ui',
    }];
    w.text += '\nOwner resume decision: ' + effectiveResolution;
    if (cleanAttachments.length > 0) {
      w.attachments = [...new Set([...w.attachments, ...cleanAttachments])];
    }
    w.status = 'queued';
    w.reason = EN_WORK_OWNER_RESUME_REASON;
    w.failureKind = undefined;
    w.hadExternalToolCalls = undefined;
    w.failureDetail = undefined;
    w.progressGuard = undefined;
    w.report = undefined;
    if (w.conversationId) {
      const c = mail.store.get(w.conversationId);
      if (c.ownerAttentionReport?.taskId === w.id) {
        mail.store.update(w.conversationId, {ownerAttentionReport: undefined});
      }
    }
    if (w.origin === 'chat' && w.conversationId) {
      const mid = 'owner-resolution-' + randomUUID();
      mail.store.enqueue(
        w.conversationId,
        mid,
        'Continue task with owner decision: ' + effectiveResolution,
        cleanAttachments,
      );
      mail.store.patchMessage(mid, {taskId: w.id});
      w.status = 'running';
    }
    mail.save(w);

    if (rearmCandidate) {
      const {parent, parentConversationId} = rearmCandidate;
      // The resumed child is already queued. Keep the verified parent gate until the last decision.
      if (mail.children(parent.id).some((other) =>
        other.origin !== 'chat' && other.status === 'waiting_owner' && other.report?.waitFor !== 'external'
      )) return w;
      parent.status = 'waiting_children';
      parent.reason = 'Owner responded to child work; waiting for worker completion';
      parent.report = undefined;
      mail.save(parent);
      mail.store.update(parentConversationId, {
        status: 'waiting_children',
        error: null,
        ownerAttentionReport: undefined,
      });
      options?.onParentRearmed?.(parentConversationId);
    }
    return w;
  });
}

export const RESTARTED_WORK_REASON = 'Manager restarted; reconciling started attempt';

export function recoverWorksOnStartup(mail: WorkspaceMail): void {
  let becameUncertain = false;
  for (const w of mail.activeWorks()) {
    if (w.origin === 'chat') continue;
    if (!['dispatched', 'running'].includes(w.status) || !w.messageId) continue;
    const m = mail.store.message(w.messageId);
    if (m?.status === 'queued') continue;
    if (m?.status === 'completed') mail.finished(m, 'completed');
    else {
      w.status = 'uncertain';
      w.reason = RESTARTED_WORK_REASON;
      mail.save(w);
      becameUncertain = true;
    }
  }
  if (becameUncertain) mail.unblockParents();
}
