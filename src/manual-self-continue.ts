/**
 * Lightweight owner instruction lookup & direct handover resume helpers
 * (no handover-arm table or multi-step ceremony).
 */
import fs from 'node:fs';
import path from 'node:path';
import type {Store} from './store.ts';
import type {WorkspaceMail} from './workspace-mail.ts';
import type {Conversation, Message} from './types.ts';
import {readWork} from './workflow/workspace-mail-reads.ts';
import {computeFallbackStopRevision, isAuditWakeFreshAgainstStop} from './sidecar-audit-stop-guard.ts';
import {
  allActiveDispatches,
  allPendingScheduled,
  withActiveDispatches,
  withPendingScheduled,
} from './task-disposition.ts';
import {
  isApplicationOrEffectUnknownHold,
  SYSTEM_SENDER_HANDOVER,
} from './system-facts.ts';

export interface SelfContinueReceipt {
  version: 1;
  kind: 'handover_resume' | 'audit_resume' | 'worker_resume';
  auditId?: string;
  batchId?: string;
  workerId?: string;
  taskId: string;
  requestedTaskId?: string;
  ownerInputId: string;
  generation?: string | null;
  resumeId: string;
  absorbedDecisionKey?: string;
  createdAt: string;
}

export interface HandoverResumeRequest {
  resumeId: string;
  taskId?: string;
  ownerInputId?: string;
  text: string;
  generation?: string;
  /**
   * Optional decisionKey of a specific scheduled/queued task step that this handover
   * explicitly takes over (same obligation). Independent operational handover-resume
   * turns omit this and preserve existing scheduled/queued steps of the same task.
   */
  absorbsDecisionKey?: string;
}

export type HandoverResumeResult =
  | {ok: true; duplicate: boolean; message: Message}
  | {ok: false; status: number; code: string; error: string};

export function readConfirmedActiveGeneration(runtimeDir?: string | null): string | null {
  if (!runtimeDir) return null;
  try {
    const dir = path.join(path.resolve(runtimeDir), 'task-generations', 'bindings');
    if (!fs.existsSync(dir)) return null;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    if (!files.length) return null;
    const raw = fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return typeof parsed?.Generation === 'string' ? parsed.Generation : null;
  } catch {
    return null;
  }
}

export function latestOwnerInstructionId(store: Store, chatId: string, activeTaskId?: string): string | null {
  const m = store.findLastMessageMetadata(
    chatId,
    (msg) =>
      msg.role === 'user' &&
      !msg.sender &&
      !msg.workId &&
      !msg.purpose &&
      msg.status !== 'cancelled' &&
      // 109-V2-P1-01: An in-turn steer refines its target native turn and never replaces a newer
      // standalone queued owner prompt B as the latest authorizing owner instruction.
      !msg.status.startsWith('steer') &&
      (!activeTaskId || !msg.taskId || msg.taskId === activeTaskId),
  );
  return m?.id ?? null;
}

export function hasUncertainOrActiveSteer(store: Store, chatId: string): boolean {
  return store
    .pendingInputMetadata(chatId, false)
    .some((m) => m.status === 'steering' || m.status === 'steer_uncertain');
}

function auditResumeStillAdmissible(
  store: Store,
  chatId: string,
  auditId: string | undefined,
  mail?: WorkspaceMail,
): boolean {
  if (!auditId) return false;
  try {
    const row = store.db
      .prepare(
        'SELECT initiator, status, wake_state, stop_revision, started_at, project_id, task_id FROM audit_runs WHERE id = ? AND conversation_id = ?',
      )
      .get(auditId, chatId) as
      | {
          initiator: string;
          status: string;
          wake_state: string;
          stop_revision: string | null;
          started_at: string;
          project_id: string;
          task_id: string | null;
        }
      | undefined;
    if (!row) return false;
    if (row.initiator !== 'agent') return false;
    if (row.status === 'cancelled') return false;
    if (row.wake_state === 'skipped' || row.wake_state === 'none') return false;

    // R5-P1-01: Verify Stop-freshness (both canonical stop_revision and legacy G152 Stop history)
    // right at queue retirement and admission so a stale queued audit_resume can NEVER survive Stop->Resume!
    const chat = store.get(chatId);
    let activeTask: {continuationAuth?: {stopRevision?: string | null; revokedReason?: string}} | undefined;
    if (row.task_id) {
      try {
        activeTask = mail ? mail.get(row.task_id) : readWork(store, row.task_id);
      } catch {}
    }
    const currentStopRev = computeFallbackStopRevision(store, chat);
    const fresh = isAuditWakeFreshAgainstStop(
      store,
      chat,
      activeTask,
      {
        stopRevision: row.stop_revision,
        startedAt: row.started_at,
        projectId: row.project_id,
      },
      currentStopRev,
    );
    return fresh.ok;
  } catch {
    return false;
  }
}

function workerResumeStillAdmissible(
  store: Store,
  chatId: string,
  batchId: string | undefined,
  mail?: WorkspaceMail,
): boolean {
  if (!batchId) return false;
  try {
    const row = store.db
      .prepare(
        'SELECT status, wake_state, stop_revision, created_at, project_id, task_id FROM worker_batches WHERE id = ? AND conversation_id = ?',
      )
      .get(batchId, chatId) as
      | {
          status: string;
          wake_state: string;
          stop_revision: string | null;
          created_at: string;
          project_id: string;
          task_id: string | null;
        }
      | undefined;
    if (!row) return false;
    if (row.status === 'cancelled') return false;
    if (row.wake_state === 'skipped' || row.wake_state === 'none') return false;
    const chat = store.get(chatId);
    let activeTask: {continuationAuth?: {stopRevision?: string | null; revokedReason?: string}} | undefined;
    if (row.task_id) {
      try {
        activeTask = mail ? mail.get(row.task_id) : readWork(store, row.task_id);
      } catch {}
    }
    const currentStopRev = computeFallbackStopRevision(store, chat);
    const fresh = isAuditWakeFreshAgainstStop(
      store,
      chat,
      activeTask,
      {
        stopRevision: row.stop_revision,
        startedAt: row.created_at,
        projectId: row.project_id,
      },
      currentStopRev,
    );
    return fresh.ok;
  } catch {
    return false;
  }
}

export function reconcileRetiredSelfContinue(store: Store, chatId: string): void {
  try {
    const queuedResumes = store
      .queuedMessages(chatId)
      .filter(
        (m) =>
          m.selfContinue?.kind === 'handover_resume' ||
          m.selfContinue?.kind === 'audit_resume' ||
          m.selfContinue?.kind === 'worker_resume',
      );
    if (queuedResumes.length === 0) return;
    const chat = store.get(chatId);
    const activeTaskId = chat.activeTaskId || '';
    const latestOwner = latestOwnerInstructionId(store, chatId, chat.activeTaskId);
    for (const m of queuedResumes) {
      const receipt = m.selfContinue!;
      const taskChanged = (receipt.taskId || '') !== activeTaskId;
      // Only handover_resume retires on latestOwner advance; audit_resume and worker_resume stay
      // valid while their exact active task is still running.
      const ownerChanged =
        receipt.kind === 'handover_resume' &&
        !!receipt.ownerInputId &&
        !!latestOwner &&
        receipt.ownerInputId !== latestOwner;
      const auditRetired =
        receipt.kind === 'audit_resume' &&
        (!receipt.taskId || !receipt.auditId || !auditResumeStillAdmissible(store, chatId, receipt.auditId));
      const workerRetired =
        receipt.kind === 'worker_resume' &&
        (!receipt.taskId || !receipt.batchId || !workerResumeStillAdmissible(store, chatId, receipt.batchId));
      if (taskChanged || ownerChanged || auditRetired || workerRetired) {
        store.patchMessage(m.id, {status: 'cancelled'});
      }
    }
  } catch {}
}

export function validateManualSelfContinue(
  store: Store,
  mail: WorkspaceMail,
  m: Message,
  isProjectStopped?: (c: Pick<Conversation, 'id' | 'project'>) => boolean,
  _expectedActiveGeneration?: () => string | null,
): boolean {
  const receipt = m.selfContinue;
  if (
    !receipt ||
    (receipt.kind !== 'handover_resume' && receipt.kind !== 'audit_resume' && receipt.kind !== 'worker_resume')
  ) {
    return false;
  }
  const chat = store.get(m.conversationId);
  if (chat.ownerStop?.stopped || chat.status === 'paused_by_owner' || isProjectStopped?.(chat)) return false;
  if (
    mail
      .blockingIncomingWorks(m.conversationId)
      .some((w) => w.origin !== 'chat' && w.conversationId === m.conversationId && ['uncertain', 'waiting_owner'].includes(w.status))
  ) {
    return false;
  }
  if (receipt.kind === 'audit_resume') {
    if (!receipt.taskId || !receipt.auditId) return false;
    if (receipt.taskId !== (chat.activeTaskId || '')) return false;
    if (!auditResumeStillAdmissible(store, m.conversationId, receipt.auditId, mail)) return false;
    try {
      const w = mail.get(receipt.taskId);
      if (
        !w ||
        w.origin !== 'chat' ||
        w.conversationId !== m.conversationId ||
        ['completed', 'cancelled'].includes(w.status)
      ) {
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }
  if (receipt.kind === 'worker_resume') {
    if (!receipt.taskId || !receipt.batchId) return false;
    if (receipt.taskId !== (chat.activeTaskId || '')) return false;
    // P1-02: Never override explicit waiting_owner, reconciling, or UNKNOWN holds.
    if (
      ['waiting_owner', 'reconciling', 'paused_by_owner'].includes(chat.status) ||
      isApplicationOrEffectUnknownHold(chat, store.db)
    ) {
      return false;
    }
    if (!workerResumeStillAdmissible(store, m.conversationId, receipt.batchId, mail)) return false;
    try {
      const w = mail.get(receipt.taskId);
      if (
        !w ||
        w.origin !== 'chat' ||
        w.conversationId !== m.conversationId ||
        ['completed', 'cancelled', 'waiting_owner', 'uncertain'].includes(w.status)
      ) {
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }
  if ((receipt.taskId || '') !== (chat.activeTaskId || '')) return false;
  const latestOwner = latestOwnerInstructionId(store, m.conversationId, chat.activeTaskId);
  if (receipt.ownerInputId && latestOwner && receipt.ownerInputId !== latestOwner) return false;
  return true;
}

export function enqueueHandoverResume(params: {
  store: Store;
  mail: WorkspaceMail;
  chatId: string;
  request: HandoverResumeRequest;
  isProjectStopped?: (c: Pick<Conversation, 'id' | 'project'>) => boolean;
  isBusy?: (chatId: string) => boolean;
  laneStopReason?: (chat: Conversation) => string | null;
  expectedActiveGeneration?: () => string | null;
}): HandoverResumeResult {
  const {store, chatId, request, isProjectStopped, isBusy, laneStopReason, expectedActiveGeneration} = params;
  const chat = store.get(chatId);
  if (chat.ownerStop?.stopped || chat.status === 'paused_by_owner' || isProjectStopped?.(chat)) {
    return {ok: false, status: 409, code: 'STOPPED', error: laneStopReason?.(chat) || 'Chat is stopped by owner.'};
  }
  const resumeId = typeof request?.resumeId === 'string' ? request.resumeId.trim() : '';
  const text = typeof request?.text === 'string' ? request.text.trim() : '';
  if (!resumeId || !text) {
    return {ok: false, status: 400, code: 'INVALID_REQUEST', error: 'resumeId and text are required.'};
  }
  const hasReqTaskId = request?.taskId !== undefined;
  const hasReqOwnerInputId = request?.ownerInputId !== undefined;
  const hasReqGeneration = request?.generation !== undefined;
  const hasReqAbsorbs = request?.absorbsDecisionKey !== undefined;
  const reqTaskId = hasReqTaskId ? String(request.taskId ?? '').trim() : undefined;
  const reqOwnerInputId = hasReqOwnerInputId ? String(request.ownerInputId ?? '').trim() : undefined;
  const reqGeneration = hasReqGeneration ? String(request.generation ?? '').trim() : undefined;
  const reqAbsorbs = hasReqAbsorbs ? String(request.absorbsDecisionKey ?? '').trim() : undefined;

  const existing = store.message(resumeId);
  if (existing) {
    const sc = existing.selfContinue;
    const expectedTaskId = sc?.requestedTaskId !== undefined ? sc.requestedTaskId : (sc?.taskId || '');
    if (
      existing.conversationId !== chatId ||
      sc?.kind !== 'handover_resume' ||
      existing.text !== text ||
      (hasReqTaskId && reqTaskId !== expectedTaskId) ||
      (hasReqOwnerInputId && reqOwnerInputId !== (sc.ownerInputId || '')) ||
      (hasReqGeneration && reqGeneration !== (sc.generation ?? '')) ||
      (hasReqAbsorbs && reqAbsorbs !== (sc.absorbedDecisionKey || ''))
    ) {
      return {ok: false, status: 409, code: 'CONFLICT', error: 'resumeId is already used by another message.'};
    }
    return {ok: true, duplicate: true, message: existing};
  }
  if (isBusy?.(chatId) || chat.status === 'running') {
    return {ok: false, status: 409, code: 'BUSY', error: 'Chat is currently running a turn.'};
  }
  if (
    params.mail
      .blockingIncomingWorks(chatId)
      .some((w) => w.origin !== 'chat' && w.conversationId === chatId && ['uncertain', 'waiting_owner'].includes(w.status))
  ) {
    return {
      ok: false,
      status: 409,
      code: 'INCOMING_WORK_UNCONFIRMED',
      error: 'Handover rejected: lane has an incoming work item with an unconfirmed outcome or awaiting owner decision.',
    };
  }
  if (!['idle', 'waiting_owner', 'completed', 'queued'].includes(chat.status)) {
    return {ok: false, status: 409, code: 'NEEDS_RECOVERY', error: 'Chat is not ready for automatic handover.'};
  }
  if (hasReqTaskId && reqTaskId && chat.activeTaskId && reqTaskId !== chat.activeTaskId) {
    return {ok: false, status: 409, code: 'TASK_MISMATCH', error: 'Task ID does not match the active chat task.'};
  }
  const latestOwner = latestOwnerInstructionId(store, chatId, chat.activeTaskId);
  if (hasReqOwnerInputId && reqOwnerInputId && latestOwner && reqOwnerInputId !== latestOwner) {
    return {ok: false, status: 409, code: 'OWNER_CONTEXT_CHANGED', error: 'A newer owner message has already arrived in this chat.'};
  }
  const receipt: SelfContinueReceipt = {
    version: 1,
    kind: 'handover_resume',
    taskId: reqTaskId || chat.activeTaskId || '',
    ...(hasReqTaskId ? {requestedTaskId: reqTaskId} : {}),
    ownerInputId: reqOwnerInputId || latestOwner || '',
    generation: hasReqGeneration ? (reqGeneration || null) : (expectedActiveGeneration?.() ?? null),
    resumeId,
    ...(reqAbsorbs ? {absorbedDecisionKey: reqAbsorbs} : {}),
    createdAt: new Date().toISOString(),
  };
  return store.transaction(() => {
    // 109-V1-P1-02: Only absorb a scheduled check or queued taskDispatch when this handover
    // explicitly declares taking over that exact obligation (absorbsDecisionKey). Independent
    // operational handover-resume turns preserve existing scheduled/queued steps of the task.
    let targetWork: ReturnType<WorkspaceMail['get']> | undefined;
    if (receipt.taskId) {
      try {
        const candidate = params.mail.get(receipt.taskId);
        if (candidate.origin === 'chat' && candidate.conversationId === chatId) targetWork = candidate;
      } catch {}
    }
    const matchingQueued = reqAbsorbs
      ? store
          .queuedMessages(chatId)
          .filter((q) => q.id !== resumeId && q.taskDispatch && q.taskDispatch.decisionKey === reqAbsorbs)
      : [];
    const pendingScheduled = allPendingScheduled(targetWork?.taskDisposition);
    const matchingScheduled = reqAbsorbs
      ? pendingScheduled.find((s) => s.decisionKey === reqAbsorbs)
      : undefined;
    if (reqAbsorbs && matchingQueued.length === 0 && !matchingScheduled) {
      return {
        ok: false as const,
        status: 409,
        code: 'STALE_SCHEDULE',
        error: 'Specified step receipt does not match the current task schedule or queue.',
      };
    }

    const accepted = store.enqueue(chatId, resumeId, text, [], {
      role: 'system',
      sender: SYSTEM_SENDER_HANDOVER,
      deliveryMode: 'after_step',
      taskId: receipt.taskId || undefined,
    });
    store.patchMessage(resumeId, {selfContinue: receipt});
    if (!accepted.duplicate) {
      for (const q of matchingQueued) {
        store.patchMessage(q.id, {
          status: 'cancelled',
          taskDispatch: {...q.taskDispatch!, state: 'cancelled'},
        });
      }
      if (reqAbsorbs && targetWork?.taskDisposition) {
        let dirty = false;
        let nextDisp = {...targetWork.taskDisposition};
        if (matchingScheduled) {
          const remaining = pendingScheduled.filter((s) => s.decisionKey !== reqAbsorbs);
          nextDisp = withPendingScheduled(nextDisp, remaining);
          const prevDecisions = {...(nextDisp.decisions || {})};
          prevDecisions[reqAbsorbs] = {
            decisionKey: reqAbsorbs,
            messageId: resumeId,
            kind: 'scheduled',
            authRevision: matchingScheduled.authRevision,
            sourceInputId: matchingScheduled.sourceInputId,
            sourceTurnId: matchingScheduled.sourceTurnId,
            budgetCharged: false,
            recordedAt: Date.now(),
          };
          nextDisp.decisions = prevDecisions;
          if (nextDisp.outcome?.kind === 'scheduled') {
            nextDisp.outcome = remaining[0]
              ? {
                  version: 1,
                  kind: 'scheduled',
                  inputId: remaining[0].sourceInputId,
                  turnId: remaining[0].sourceTurnId,
                  ownerInputId: remaining[0].ownerInputId,
                  reason: remaining[0].summary || remaining[0].text,
                  nextStep: remaining[0].text,
                  recordedAt: remaining[0].createdAt,
                }
              : undefined;
          }
          dirty = true;
        }
        const activeDispatches = allActiveDispatches(nextDisp);
        const absorbedDispatches = activeDispatches.filter(
          (d) => d.state === 'queued' && d.decisionKey === reqAbsorbs,
        );
        if (absorbedDispatches.length > 0) {
          const remaining = activeDispatches.filter(
            (d) => !(d.state === 'queued' && d.decisionKey === reqAbsorbs),
          );
          nextDisp =
            remaining.length > 0
              ? withActiveDispatches(nextDisp, remaining)
              : withActiveDispatches(nextDisp, [{...absorbedDispatches[0], state: 'cancelled'}]);
          dirty = true;
        }
        if (dirty) {
          targetWork.taskDisposition = nextDisp;
          params.mail.save(targetWork);
        }
      }
      if (chat.status === 'waiting_owner' || chat.status === 'completed') {
        store.update(chatId, {status: 'idle', error: null});
      }
    }
    return {ok: true as const, duplicate: accepted.duplicate, message: store.message(resumeId) || accepted.message};
  });
}
