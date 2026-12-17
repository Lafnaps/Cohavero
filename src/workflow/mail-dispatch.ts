import {randomUUID, createHash} from 'node:crypto';
import {CommandRejectedError, tryAttachmentOrBusyRejection} from '../command-errors.ts';
import {autoDispatchRequestHash, type AutoDispatchReceipt} from '../harness-workflow/manual-work.ts';
import type {Work, WorkspaceMail} from '../workspace-mail.ts';
import {parseWorkRow, parseWorkRows, type RawWorkRow} from './work-row.ts';
import {EN_WORK_OWNER_RESUME_REASON, SYSTEM_SENDER_CONTINUATION, resolveWorkReasonCode} from '../system-facts.ts';
import {
  UUID_RE,
  UNSTARTED_STOP_REQUEUE_REASON,
  insertWorkRow,
  isTerminalWork,
  mailConflict,
  runMailTransaction,
} from './mail-store.ts';

export interface SubmitWorkInput {
  to: string;
  key: string;
  text: string;
  kind?: 'task' | 'note';
  attachments?: string[];
  parent?: string;
  cause?: string;
  obligationId?: string;
  explicitObligation?: boolean;
  resolveObligation?: () => string | undefined;
  rejectWaitingOwnerDeadlock?: boolean;
  canCancelBlockingWork?: (blocking: Work) => boolean;
}

export interface AutoDispatchMeta {
  expectedStopRevision: string;
  policyUpdatedAt: number;
  autoDispatchSince: number;
  cutoffWorkRowId: number;
  ownerConversationId?: string;
  ownerInputId?: string;
  ownerTaskId?: string;
}

export function workBlocksRecipient(w: Work): boolean {
  return w.origin !== 'chat' && ['dispatched', 'running', 'waiting_children', 'uncertain', 'waiting_owner'].includes(w.status);
}

export function findBlockingIncomingWorkForLane(
  mail: WorkspaceMail,
  lane: {id: string; project?: string; entity?: string; entityId?: string},
): Work | undefined {
  const all = mail.activeWorks();
  const onChat = all.find((w) => w.origin !== 'chat' && w.conversationId === lane.id && workBlocksRecipient(w));
  if (onChat) return onChat;
  if (lane.entity || lane.entityId) {
    const target = mail
      .directory()
      .find(
        (entity) =>
          (lane.entityId && entity.id.toLowerCase() === lane.entityId.toLowerCase()) ||
          (lane.entity && entity.project === lane.project && entity.entity === lane.entity),
      );
    if (target) {
      return all.find((w) => w.origin !== 'chat' && w.to === target.id && workBlocksRecipient(w));
    }
  }
  return undefined;
}

export function formatWorkEnvelope(mail: WorkspaceMail, w: Work): string {
  const children = mail.children(w.id);
  return (
    `[AgentWorkspace mail ${w.id}]\nFrom: ${mail.label(w.from)}; to: ${mail.label(w.to)}; type: ${w.kind};\n\n` +
    `${w.text}\n` +
    (w.report?.nextStep ? `Next step: ${w.report.nextStep}\n` : '') +
    (children.length
      ? `Linked work results:\n${children.map((c) => `${c.id} · ${mail.label(c.to)} · ${c.status}\n${c.result || c.reason || 'No reply received yet'}`).join('\n\n')}\n`
      : '') +
    'This is a workspace message, not a new owner directive. Stay within your charter. Report status using agent_workspace.report_work. A task requires an explicit outcome; do not send a confirmation reply for a note or reply. End your turn after reporting. Do not poll colleagues in a wait loop.'
  );
}

export function submitWork(
  mail: WorkspaceMail,
  from: string,
  input: SubmitWorkInput,
  reservedId?: string,
): {work: Work; duplicate: boolean} {
  if (mail.registryError) throw mailConflict(mail.registryError);
  if (from !== 'owner') mail.entity(from);
  const target = mail.resolve(input.to, from === 'owner' ? undefined : mail.entity(from).project);
  const kind = input.kind || 'task';
  const text = String(input.text || '').trim();
  const key = String(input.key || '');
  if (!['task', 'note'].includes(kind) || !text || text.length > 64000 || !/^[\w.-]{8,128}$/.test(key))
    throw new CommandRejectedError(
      text.length > 64000 ? 'WORK_TEXT_TOO_LONG' : 'INVALID_INPUT',
      'Text up to 64000 characters and a stable idempotency key (8-128 chars) are required',
      400,
    );
  const attachments = input.attachments || [];
  if (!Array.isArray(attachments) || attachments.length > 32 || attachments.some((id) => typeof id !== 'string'))
    throw new CommandRejectedError('INVALID_INPUT', 'Invalid attachments', 400);
  const parent = input.parent ? mail.get(input.parent) : null;
  const cause = input.cause ? mail.get(input.cause) : parent;
  const payload = JSON.stringify([target.id, kind, text, attachments, parent?.id || null, cause?.id || null]);
  const fingerprint = createHash('sha256').update(payload).digest('hex');
  const transact = <T>(fn: () => T): T =>
    reservedId === undefined ? runMailTransaction(mail.store, fn) : mail.store.transaction(fn);
  return transact(() => {
    const old = mail.store.db
      .prepare('SELECT status, data FROM workspace_work WHERE source=? AND intent_key=?')
      .get(from, key) as {status: string; data: string} | undefined;
    const incomingMode: 'auto' | 'explicit' = input.explicitObligation === true ? 'explicit' : 'auto';
    const requestedObligationId =
      typeof input.obligationId === 'string' && input.obligationId.trim() ? input.obligationId.trim() : undefined;
    if (old) {
      const work: Work = parseWorkRow(old);
      if (work.fingerprint !== fingerprint) throw mailConflict('Idempotency key was already used for a different work item');
      const storedMode: 'auto' | 'explicit' | 'legacy' =
        work.obligationSelectionMode === 'auto' || work.obligationSelectionMode === 'explicit'
          ? work.obligationSelectionMode
          : work.explicitObligation === true
            ? 'explicit'
            : 'legacy';
      if (storedMode === 'explicit') {
        if (incomingMode !== 'explicit' || work.obligationId !== requestedObligationId) {
          throw mailConflict('Idempotency key was already used with a different mode or obligation');
        }
      } else if (storedMode === 'auto') {
        if (incomingMode !== 'auto') {
          throw mailConflict('Idempotency key was already used in automatic obligation selection mode');
        }
      } else if (incomingMode === 'explicit' && (!work.obligationId || work.obligationId !== requestedObligationId)) {
        throw mailConflict('Idempotency key was already used for a different obligation');
      }
      return {work, duplicate: true};
    }
    // 117-V3-P2-01: Validate attachments ONLY for genuinely new work (after duplicate receipt lookup),
    // so an exact idempotent retry of an already-accepted work always returns its saved receipt even
    // if an attachment metadata row was later corrupted or temporarily locked.
    for (const id of attachments) {
      try {
        mail.store.attachment(id);
      } catch (err) {
        const rejected = tryAttachmentOrBusyRejection(err, id);
        if (rejected) throw rejected;
        throw err;
      }
    }
    if (!target.present) throw mailConflict('Entity is missing or archived; new work was not accepted');
    if (parent && (parent.to !== from || isTerminalWork(parent) || parent.kind !== 'task'))
      throw mailConflict('Parent does not belong to sender current work');
    if (parent?.report?.status === 'completed')
      throw mailConflict('Cannot create new child work after final report');
    if (from === target.id) throw mailConflict('Cannot assign work to self');
    if (cause && cause.to !== from) throw mailConflict('Work cause does not belong to sender');
    if (parent && cause?.id !== parent.id) throw mailConflict('Work parent and cause do not match');
    if (cause) {
      const limits = mail.limits(cause);
      const usage = mail.usage(cause);
      if (limits.maxDepth && cause.depth >= limits.maxDepth)
        throw mailConflict(`Chain depth limit reached: ${limits.maxDepth}`);
      if (kind === 'task' && limits.maxOpenTasks && usage.openTasks >= limits.maxOpenTasks)
        throw mailConflict(
          `Open work limit reached: ${usage.openTasks}/${limits.maxOpenTasks}; completed items are not counted`,
        );
      if (limits.maxCreatedPerMinute && usage.createdLastMinute >= limits.maxCreatedPerMinute)
        throw mailConflict(
          `Per-minute work creation limit reached: ${limits.maxCreatedPerMinute}; retry with the same key later`,
          429,
        );
    }
    if (parent) {
      let p: Work | null = parent;
      while (p) {
        if (p.to === target.id) throw mailConflict('Work cycle detected; a different route is required');
        p = p.parent ? mail.get(p.parent) : null;
      }
    }
    const branchRoot = cause?.root || parent?.root || null;
    if (input.rejectWaitingOwnerDeadlock && kind === 'task' && from !== 'owner') {
      const blocking = parseWorkRows(
        mail.store.db
          .prepare("SELECT status, data FROM workspace_work WHERE target=? AND status='waiting_owner' ORDER BY rowid")
          .all(target.id) as unknown as RawWorkRow[],
      ).find(
        (w) =>
          w.origin !== 'chat' &&
          w.to === target.id &&
          w.status === 'waiting_owner' &&
          (w.from === from || (!!branchRoot && w.root === branchRoot)),
      );
      if (blocking) {
        const targetAddr = `${target.project}/${target.entity}`;
        let recipientReconciling = false;
        let recipientBusy = false;
        if (blocking.conversationId) {
          try {
            const rc = mail.store.get(blocking.conversationId);
            if (rc.status === 'reconciling') {
              recipientReconciling = true;
            } else if (
              !['idle', 'completed', 'waiting_owner', 'waiting_children', 'paused_by_owner'].includes(rc.status) ||
              mail.store.pendingInputMetadata(rc.id).length > 0
            ) {
              recipientBusy = true;
            }
          } catch {}
        }
        const canCancelDirectly =
          !recipientReconciling &&
          !recipientBusy &&
          typeof input.canCancelBlockingWork === 'function'
            ? input.canCancelBlockingWork(blocking) === true
            : false;
        const reason = recipientReconciling
          ? `Work not created: recipient ${targetAddr} has a blocking work ${blocking.id} (key=${blocking.key}) in waiting_owner status while its chat requires history reconciliation (reconciling). Complete reconciliation on the recipient lane first, then cancel or resolve ${blocking.id} and retry send_work.`
          : recipientBusy
            ? `Work not created: recipient ${targetAddr} has a blocking work ${blocking.id} (key=${blocking.key}) in waiting_owner status and a previous turn is still active on the recipient lane. Wait for the active turn to finish or stop it, then cancel ${blocking.id} and retry send_work.`
            : canCancelDirectly
              ? `Work not created: recipient ${targetAddr} already has a blocking work ${blocking.id} (key=${blocking.key}) in waiting_owner status for the current task. New work cannot start until the previous one is cleared. Cancel ${blocking.id} via agent_workspace.cancel_work(id="${blocking.id}", reason="...") or wait for the owner decision, then retry send_work.`
              : !!branchRoot && blocking.root === branchRoot
                ? `Work not created: recipient ${targetAddr} already has a blocking work ${blocking.id} (key=${blocking.key}) in waiting_owner status in the same task branch. New work cannot start until ${blocking.id} is cancelled or resolved by the owner.`
                : `Work not created: recipient ${targetAddr} already has a blocking work ${blocking.id} (key=${blocking.key}) in waiting_owner status from your entity (another task). New work cannot start until the owner resolves or cancels ${blocking.id} on the recipient lane.`;
        throw new CommandRejectedError('RECIPIENT_WAITING_OWNER_BLOCKED', reason, 409, {
          blockingWorkId: blocking.id,
        });
      }
    }
    if (reservedId !== undefined && !UUID_RE.test(reservedId)) throw mailConflict('Invalid external work ID');
    const id = reservedId || randomUUID();
    const now = Date.now();
    const resolvedObligationId =
      typeof input.resolveObligation === 'function' ? input.resolveObligation() : requestedObligationId;
    const selectionMode: 'auto' | 'explicit' | undefined = resolvedObligationId ? incomingMode : undefined;
    const work: Work = {
      ...(resolvedObligationId ? {obligationId: resolvedObligationId} : {}),
      ...(selectionMode ? {obligationSelectionMode: selectionMode} : {}),
      ...(incomingMode === 'explicit' && resolvedObligationId ? {explicitObligation: true} : {}),
      id,
      key,
      fingerprint,
      from,
      to: target.id,
      kind,
      text,
      attachments,
      parent: parent?.id || null,
      replyTo: null,
      causedBy: cause?.id,
      root: branchRoot || id,
      depth: cause ? cause.depth + 1 : 0,
      status: 'queued',
      reason: '',
      createdAt: now,
      updatedAt: now,
    };
    insertWorkRow(mail, work);
    return {work, duplicate: false};
  });
}

/** Atomically auto-dispatch ONE queued task to an eligible non-stopped lane. Never admits pre-cutoff backlog. */
export function attachAutoDispatchWork(
  mail: WorkspaceMail,
  id: string,
  conversationId: string,
  beforeAttach: () => void,
  meta: AutoDispatchMeta,
): string | null {
  return runMailTransaction(mail.store, () => {
    const w = mail.get(id);
    if (w.origin === 'chat' || w.kind !== 'task' || w.status !== 'queued') return null;
    const isFresh = !w.messageId && !w.autoDispatch;
    const workReasonCode = resolveWorkReasonCode(w, mail.store.db);
    const isOwnerResumed =
      !w.report && (w.reason === EN_WORK_OWNER_RESUME_REASON || workReasonCode === 'owner_resume_authorized');
    const isStopRequeuedContinuation =
      !w.report && (w.reason === UNSTARTED_STOP_REQUEUE_REASON || workReasonCode === 'unstarted_stop_requeue');
    const isAutoContinuation =
      !!w.autoDispatch &&
      w.conversationId === conversationId &&
      (['continue', 'waiting_children'].includes(w.report?.status || '') ||
        isOwnerResumed ||
        isStopRequeuedContinuation);
    if (!isFresh && !isAutoContinuation) return null;
    const rowId = mail.workRowId(id);
    if (!Number.isSafeInteger(meta.cutoffWorkRowId) || meta.cutoffWorkRowId < 0 || rowId <= meta.cutoffWorkRowId)
      return null;
    if (!Number.isSafeInteger(meta.autoDispatchSince)) return null;
    if (
      isFresh &&
      mail.store.db
        .prepare(
          "SELECT 1 FROM workspace_attempts WHERE work_id=? AND coalesce(CASE WHEN json_valid(data) THEN json_extract(data,'$.status') END,'') != 'cancelled' LIMIT 1",
        )
        .get(id)
    )
      return null;
    const limits = mail.limits(w);
    const usage = mail.usage(w);
    if (limits.maxDispatches && usage.dispatches >= limits.maxDispatches) {
      w.status = 'waiting_owner';
      w.reason = `Owner-configured delivery budget reached: ${usage.dispatches}/${limits.maxDispatches}`;
      mail.save(w);
      return null;
    }
    if (mail.activeWorks().some((other) => other.id !== w.id && other.to === w.to && workBlocksRecipient(other))) {
      return null;
    }
    beforeAttach();
    const messageId = randomUUID();
    const children = mail.children(w.id);
    const attachments = [...new Set([...w.attachments, ...children.flatMap((child) => child.resultAttachments || [])])];
    const isContinuationMsg = isAutoContinuation || !!w.report || children.length > 0;
    const senderLabel = isContinuationMsg ? SYSTEM_SENDER_CONTINUATION : mail.label(w.from);
    mail.store.enqueue(conversationId, messageId, mail.envelope(w), attachments, {
      role: 'system',
      sender: senderLabel,
    });
    mail.store.patchMessage(messageId, {
      role: 'system',
      sender: senderLabel,
      recipient: mail.label(w.to),
      ...(!isContinuationMsg && UUID_RE.test(w.from) ? {senderEntityId: w.from} : {}),
      ...(UUID_RE.test(w.to) ? {recipientEntityId: w.to} : {}),
      purpose: 'workspace_work',
      workId: w.id,
      displayText: w.text + (w.report?.nextStep ? '\n\nNext step: ' + w.report.nextStep : ''),
    });
    const receiptMeta = {
      ...meta,
      ownerConversationId: meta.ownerConversationId || w.autoDispatch?.ownerConversationId,
      ownerInputId: meta.ownerInputId || w.autoDispatch?.ownerInputId,
      ownerTaskId: meta.ownerTaskId || w.autoDispatch?.ownerTaskId,
    };
    const receipt: AutoDispatchReceipt = {
      version: 1,
      workId: id,
      conversationId,
      inputId: messageId,
      expectedStopRevision: receiptMeta.expectedStopRevision,
      policyUpdatedAt: receiptMeta.policyUpdatedAt,
      autoDispatchSince: receiptMeta.autoDispatchSince,
      cutoffWorkRowId: receiptMeta.cutoffWorkRowId,
      requestHash: autoDispatchRequestHash(id, conversationId, receiptMeta),
      admittedAt: new Date().toISOString(),
      ...(receiptMeta.ownerConversationId ? {ownerConversationId: receiptMeta.ownerConversationId} : {}),
      ...(receiptMeta.ownerInputId ? {ownerInputId: receiptMeta.ownerInputId} : {}),
      ...(receiptMeta.ownerTaskId ? {ownerTaskId: receiptMeta.ownerTaskId} : {}),
    };
    const priorReport = w.report ? {...w.report} : undefined;
    w.autoDispatch = receipt;
    w.status = 'dispatched';
    w.conversationId = conversationId;
    w.messageId = messageId;
    w.reason = '';
    w.report = undefined;
    w.reportError = undefined;
    mail.save(w);
    mail.store.update(conversationId, {status: 'queued'});
    mail.store.db.prepare('INSERT INTO workspace_attempts VALUES(?,?,?)').run(
      messageId,
      id,
      JSON.stringify({
        id: messageId,
        root: w.root,
        workId: id,
        conversationId,
        status: 'queued',
        autoDispatch: true,
        ...(isOwnerResumed ? {ownerResumed: true} : {}),
        ...(priorReport ? {priorReport} : {}),
        createdAt: Date.now(),
      }),
    );
    return messageId;
  });
}

/** Atomically release an incoming dispatched work whose queued message was NEVER submitted to the native engine. */
export function requeueUnstartedDispatchedWork(mail: WorkspaceMail, workId: string, messageId: string): boolean {
  return runMailTransaction(mail.store, () => {
    const w = mail.get(workId);
    if (
      w.origin === 'chat' ||
      w.kind !== 'task' ||
      w.status !== 'dispatched' ||
      w.messageId !== messageId ||
      !w.conversationId
    ) {
      return false;
    }
    const m = mail.store.message(messageId);
    if (
      !m ||
      m.conversationId !== w.conversationId ||
      m.workId !== w.id ||
      m.status !== 'queued' ||
      !!m.nativeTurnId ||
      m.completionPending === true
    ) {
      return false;
    }
    const attemptRow = mail.store.db
      .prepare('SELECT data FROM workspace_attempts WHERE id=? AND work_id=?')
      .get(messageId, w.id) as {data: string} | undefined;
    if (!attemptRow) return false;
    let attemptData: any;
    try {
      attemptData = JSON.parse(attemptRow.data);
    } catch {
      return false;
    }
    if (attemptData?.status !== 'queued') return false;
    mail.store.patchMessage(messageId, {status: 'cancelled'});
    mail.attempt(messageId, {status: 'cancelled', unstartedStopRelease: true, finishedAt: Date.now()});
    const hasPriorStartedAttempt = !!mail.store.db
      .prepare(
        "SELECT 1 FROM workspace_attempts WHERE work_id=? AND coalesce(CASE WHEN json_valid(data) THEN json_extract(data,'$.status') END,'') != 'cancelled' LIMIT 1",
      )
      .get(w.id);
    w.status = 'queued';
    w.messageId = undefined;
    if (attemptData?.priorReport && typeof attemptData.priorReport === 'object') {
      w.report = attemptData.priorReport;
    }
    w.reason =
      attemptData?.ownerResumed === true ? EN_WORK_OWNER_RESUME_REASON : UNSTARTED_STOP_REQUEUE_REASON;
    if (!hasPriorStartedAttempt) {
      w.conversationId = undefined;
      w.autoDispatch = undefined;
    }
    mail.save(w);
    return true;
  });
}

export function pendingDispatchableWorks(mail: WorkspaceMail): Work[] {
  const all = mail.activeWorks();
  return all
    .filter(
      (w) =>
        w.origin !== 'chat' &&
        w.status === 'queued' &&
        !all.some(
          (other) => other.id !== w.id && other.origin !== 'chat' && other.to === w.to && workBlocksRecipient(other),
        ),
    )
    .sort(
      (a, b) =>
        Number(b.kind === 'reply' || !!b.report) - Number(a.kind === 'reply' || !!a.report) ||
        a.createdAt - b.createdAt,
    );
}
