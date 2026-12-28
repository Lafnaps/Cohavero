import {createHash, randomUUID} from 'node:crypto';
import type {Store} from './store.ts';
import type {WorkspaceMail, Work} from './workspace-mail.ts';
import type {ContinuationMode, Message} from './types.ts';
import {isDirectOwnerMessage, legacyOriginKeyId, resolveVerifiedTaskOrigin} from './delivery.ts';
import {CommandRejectedError} from './command-errors.ts';
import {validateReportText, validateTaskLimits} from './task-limits.ts';
import {validateWaitFor, waitReportBinding} from './owner-attention.ts';
import {recordTaskProgress} from './task-progress.ts';
import {
  DEFAULT_MAX_CONTINUATION_DURATION_MS,
  DEFAULT_MAX_IMMEDIATE_STEPS,
  DEFAULT_MAX_SCHEDULED_CHECKS,
  MAX_RESUME_AFTER_SECONDS,
  MIN_RESUME_AFTER_SECONDS,
  TaskDispositionEngine,
  allPendingScheduled,
} from './task-disposition.ts';
import {projectOwnerTaskList} from './owner-task-list.ts';
import {latestOwnerInstructionId} from './manual-self-continue.ts';
import {parseWorkRow, parseWorkRows, serializeWorkData, type RawWorkRow} from './workflow/work-row.ts';

/**
 * Shared validation for SEQ 109 `report_task` continuation fields (`109-P2-02`).
 * Called both in HTTP internal route (BEFORE file publication) and inside `OwnerTasks.report()`.
 */
export function validateTaskReportContinuationOptions(data: any): {
  resumeAfterSeconds?: number;
  progressCursor?: string;
} {
  const out: {resumeAfterSeconds?: number; progressCursor?: string} = {};
  if (data && data.resumeAfterSeconds !== undefined) {
    if (data.status !== 'continue') {
      throw Object.assign(Error('resumeAfterSeconds is only allowed when status="continue"'), {status: 400});
    }
    const val = data.resumeAfterSeconds;
    if (
      typeof val !== 'number' ||
      !Number.isInteger(val) ||
      !(val === 0 || (val >= MIN_RESUME_AFTER_SECONDS && val <= MAX_RESUME_AFTER_SECONDS))
    ) {
      throw Object.assign(
        Error(
          `resumeAfterSeconds must be 0 (immediate) or an integer between ${MIN_RESUME_AFTER_SECONDS} and ${MAX_RESUME_AFTER_SECONDS} seconds`,
        ),
        {status: 400},
      );
    }
    out.resumeAfterSeconds = val;
  }
  if (data && data.progressCursor !== undefined) {
    if (
      typeof data.progressCursor !== 'string' ||
      data.progressCursor.length > 160 ||
      /[\x00-\x1f]/.test(data.progressCursor)
    ) {
      throw Object.assign(Error('progressCursor must be a string up to 160 chars without control characters'), {status: 400});
    }
    const trimmed = data.progressCursor.trim();
    if (trimmed) out.progressCursor = trimmed;
  }
  return out;
}

// Owner tasks share the work journal and child graph. They are simple structured
// task cards (title, goal, plan, checks).
export class OwnerTasks {
  readonly disposition: TaskDispositionEngine;

  constructor(
    readonly store: Store,
    readonly mail: WorkspaceMail,
  ) {
    this.disposition = new TaskDispositionEngine(store, mail);
  }

  list(chat: string) {
    return parseWorkRows(
      this.store.db
        .prepare('SELECT status, data FROM workspace_work WHERE source=? ORDER BY rowid')
        .all('chat:' + chat) as unknown as RawWorkRow[],
    ).filter((w) => w.origin === 'chat' && w.conversationId === chat);
  }

  userTasks(chat: string, works: readonly Work[] = this.list(chat), preResolvedOrigins?: ReadonlyMap<string, string | undefined>) {
    const c = this.store.get(chat);
    const list = works.filter((w) => w.origin === 'chat' && w.conversationId === chat);
    let originByWorkId = preResolvedOrigins;
    if (!originByWorkId) {
      const candidates = list.map((w) => w.originMessageId ?? legacyOriginKeyId(w.key));
      const uniqueIds = [...new Set(candidates.filter((id): id is string => Boolean(id)))];
      const verifiedIds = new Set<string>();
      if (uniqueIds.length) {
        const rows = this.store.db
          .prepare('SELECT id, data FROM messages WHERE conversation_id=? AND id IN (SELECT value FROM json_each(?))')
          .iterate(chat, JSON.stringify(uniqueIds)) as Iterable<{id: string; data: string}>;
        for (const {id, data} of rows) {
          if (isDirectOwnerMessage(JSON.parse(data))) verifiedIds.add(id);
        }
      }
      const map = new Map<string, string | undefined>();
      list.forEach((w, i) => {
        const cid = candidates[i];
        map.set(w.id, cid && verifiedIds.has(cid) ? cid : undefined);
      });
      originByWorkId = map;
    }
    return {
      chatId: chat,
      ...projectOwnerTaskList(
        list,
        (w, id) => {
          if (!id && c.status === 'running' && c.activeTaskId === w.id && this.mail.execution(w).state === 'started') {
            return {status: 'running', reason: 'exact_native_execution', active: true};
          }
          return this.disposition.inspectObligation(w, id);
        },
        (w) => originByWorkId!.get(w.id),
      ),
    };
  }

  private find(chat: string, id: string): Work | undefined {
    const row = this.store.db.prepare('SELECT status, data FROM workspace_work WHERE id=?').get(id) as RawWorkRow | undefined;
    const w: Work | undefined = row ? parseWorkRow(row) : undefined;
    return w?.origin === 'chat' && w.conversationId === chat ? w : undefined;
  }

  current(chat: string): Work | undefined {
    const input = this.store.activeInput(chat);
    if (input?.workId && !input.taskId) return;
    const id = input?.taskId || this.store.get(chat).activeTaskId;
    return id ? this.find(chat, id) : undefined;
  }

  create(chat: string, key: string, title = 'Current task', goal = '', input?: Message) {
    if (!/^[\w.-]{8,128}$/.test(key)) throw Error('Stable task key is required');
    const prior = this.mail.receipt('chat:' + chat, key);
    if (prior) return prior;
    const c = this.store.get(chat);
    const id = randomUUID();
    const now = Date.now();
    const origin = input ?? (key.startsWith('input-') ? this.store.message(key.slice(6)) : null);
    const w: Work = {
      id,
      key,
      fingerprint: createHash('sha256').update(key).digest('hex'),
      from: 'chat:' + chat,
      to: c.entityId || (c.entity ? this.mail.resolve(c.project + '/' + c.entity).id : 'chat:' + chat),
      kind: 'task',
      origin: 'chat',
      ...(origin?.conversationId === chat && isDirectOwnerMessage(origin) ? {originMessageId: origin.id} : {}),
      text: String(goal).slice(0, 64000),
      title: String(title).trim().slice(0, 160) || 'Current task',
      attachments: [],
      parent: null,
      replyTo: null,
      root: id,
      depth: 0,
      status: 'running',
      reason: '',
      createdAt: now,
      updatedAt: now,
      conversationId: chat,
    };
    this.store.db
      .prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?,?,?)')
      .run(id, w.from, key, w.to, null, w.status, serializeWorkData(w));
    this.store.update(chat, {activeTaskId: id, task: w.text, taskState: ''});
    this.mail.notifyWorkChanged(w);
    return w;
  }

  bind(
    chat: string,
    messageId: string,
    options?: {continuationMode?: ContinuationMode; stopRevision?: string | null; now?: number},
  ) {
    const m = this.store.message(messageId);
    if (m && m.conversationId !== chat) throw Error('Message belongs to a different chat');
    const isVerifiedAuditResume =
      m?.role === 'system' &&
      m?.selfContinue?.kind === 'audit_resume' &&
      Boolean(m.selfContinue.taskId) &&
      Boolean(m.selfContinue.auditId);
    const isVerifiedWorkerResume =
      m?.role === 'system' &&
      m?.selfContinue?.kind === 'worker_resume' &&
      Boolean(m.selfContinue.taskId) &&
      Boolean(m.selfContinue.batchId);
    if (
      !m ||
      m.workId ||
      m.purpose === 'dispatcher_bootstrap' ||
      (m.sender && !m.sender.startsWith('AgentWorkspace') && !isVerifiedAuditResume && !isVerifiedWorkerResume)
    ) {
      return;
    }
    if (m.selfContinue?.kind === 'audit_resume') {
      // G152-P1-01 / G153-P1-01: Verified server audit_resume (including legacy G152 rows with
      // older legacy audit sender) binds ONLY to its exact active task backed by an agent audit_runs row.
      const sc = m.selfContinue;
      const activeId = this.store.get(chat).activeTaskId || '';
      if (!sc.taskId || !sc.auditId || sc.taskId !== activeId) return;
      const target = this.find(chat, sc.taskId);
      if (!target || ['completed', 'cancelled'].includes(target.status)) return;
      const auditRow = this.store.db
        .prepare("SELECT 1 FROM audit_runs WHERE id = ? AND conversation_id = ? AND task_id = ? AND initiator = 'agent'")
        .get(sc.auditId, chat, sc.taskId);
      if (!auditRow) return;
    }
    if (m.selfContinue?.kind === 'worker_resume') {
      const sc = m.selfContinue;
      const activeId = this.store.get(chat).activeTaskId || '';
      if (!sc.taskId || !sc.batchId || sc.taskId !== activeId) return;
      const target = this.find(chat, sc.taskId);
      if (!target || ['completed', 'cancelled'].includes(target.status)) return;
      const batchRow = this.store.db
        .prepare('SELECT 1 FROM worker_batches WHERE id = ? AND conversation_id = ? AND task_id = ?')
        .get(sc.batchId, chat, sc.taskId);
      if (!batchRow) return;
    }

    let w = m.taskId ? this.find(chat, m.taskId) : this.current(chat);
    const createdFirstTaskForThisInput = !w && !this.store.get(chat).activeTaskId;
    const isDirectOwner = isDirectOwnerMessage(m);
    const freshOwnerInput =
      isDirectOwner &&
      ['queued', 'sending', 'accepted'].includes(m.status) &&
      w &&
      ['completed', 'cancelled'].includes(w.status) &&
      w.messageId !== m.id;
    if (!w || freshOwnerInput) {
      w = this.create(
        chat,
        'input-' + messageId,
        'Current task',
        !w && !this.store.get(chat).activeTaskId && this.store.get(chat).task
          ? this.store.get(chat).task
          : m.displayText || m.text,
        m,
      );
    }
    if (isDirectOwner && !w.originMessageId) {
      const existingOrigin = resolveVerifiedTaskOrigin(this.store, chat, w);
      w.originMessageId = existingOrigin ? existingOrigin.id : m.id;
    }
    const nextPatch: Partial<Message> = {taskId: w.id};
    if (
      createdFirstTaskForThisInput &&
      m.selfContinue?.kind === 'handover_resume' &&
      !m.selfContinue.taskId &&
      w.key === 'input-' + messageId
    ) {
      // R10-P1-04 & R11-P2-01: When a saved chat without activeTaskId runs an authorized
      // handover_resume, binding its own first task must keep receipt.taskId aligned while
      // preserving requestedTaskId so exact HTTP retries remain idempotent.
      nextPatch.selfContinue = {
        ...m.selfContinue,
        ...(m.selfContinue.requestedTaskId === undefined ? {requestedTaskId: m.selfContinue.taskId || ''} : {}),
        taskId: w.id,
      };
    }
    this.store.patchMessage(messageId, nextPatch);
    if (!w.text && (m.role === 'user' || m.selfContinue?.kind === 'handover_resume')) w.text = m.displayText || m.text;

    // SEQ 109 (109-P1-01) & Q2-01: Establish per-input continuation authority once per direct owner input.
    // Re-binding the SAME owner input (e.g., queued -> sending in pump, or update_task/report_task
    // metadata re-binds while a newer follow-up B is already queued) must preserve both B's authority
    // and A's original authorization timestamp.
    const alreadyAuthorized = Boolean(
      w.continuationAuth &&
      (w.continuationAuth.ownerInputId === m.id ||
        Object.prototype.hasOwnProperty.call(w.continuationAuth.priorAuthorizedAt || {}, m.id)),
    );
    const rebindingActiveWithNewerAuth = Boolean(
      w.messageId === m.id &&
      w.continuationAuth &&
      w.continuationAuth.ownerInputId !== m.id,
    );
    if (isDirectOwner && !alreadyAuthorized && !rebindingActiveWithNewerAuth) {
      const resolvedMode: ContinuationMode | undefined = options?.continuationMode ?? m.continuationMode;
      const now = options?.now ?? Date.now();
      const prevAuth = w.continuationAuth;
      const prevRev = prevAuth?.revision ?? 0;
      const priorEntries = Object.entries(prevAuth?.priorAuthorizedAt || {}).filter(
        ([, ts]) => typeof ts === 'number' && Number.isFinite(ts),
      );
      if (prevAuth?.ownerInputId && Number.isFinite(prevAuth.authorizedAt)) {
        priorEntries.push([prevAuth.ownerInputId, prevAuth.authorizedAt]);
      }
      const nextPrior = priorEntries.length
        ? Object.fromEntries(priorEntries.slice(-8))
        : undefined;
      if (resolvedMode) {
        w.continuationAuth = {
          version: 1,
          ownerInputId: m.id,
          revision: prevRev + 1,
          mode: resolvedMode,
          maxImmediateSteps: DEFAULT_MAX_IMMEDIATE_STEPS,
          maxScheduledChecks: DEFAULT_MAX_SCHEDULED_CHECKS,
          maxDurationMs: DEFAULT_MAX_CONTINUATION_DURATION_MS,
          immediateUsed: 0,
          scheduledUsed: 0,
          authorizedAt: now,
          deadlineAt: now + DEFAULT_MAX_CONTINUATION_DURATION_MS,
          ...(options?.stopRevision !== undefined ? {stopRevision: options.stopRevision} : {}),
          ...(nextPrior ? {priorAuthorizedAt: nextPrior} : {}),
        };
      } else if (prevAuth && prevAuth.revokedAt === undefined) {
        w.continuationAuth = {
          ...prevAuth,
          revision: prevRev + 1,
          revokedAt: now,
          revokedReason: 'new_owner_input',
        };
      }
      if (w.taskDisposition) {
        w.taskDisposition = {
          version: 1,
          dispatches: w.taskDisposition.dispatches || 0,
          ...(w.taskDisposition.decisions ? {decisions: w.taskDisposition.decisions} : {}),
        };
      }
    }

    if (!['sending', 'accepted'].includes(m.status)) {
      this.mail.save(w);
      return w;
    }
    if (w.messageId !== messageId) {
      w.report = undefined;
      w.result = undefined;
      w.parentWakePending = undefined;
      if (!m.sender) w.progressGuard = undefined;
      if (
        w.taskDisposition?.outcome &&
        w.taskDisposition.outcome.inputId !== messageId &&
        !(
          (m.selfContinue?.kind === 'handover_resume' || m.selfContinue?.kind === 'audit_resume') &&
          w.taskDisposition.scheduled
        )
      ) {
        w.taskDisposition = {...w.taskDisposition, outcome: undefined};
      }
    }
    w.messageId = messageId;
    w.status = 'running';
    w.completedAt = undefined;
    this.mail.save(w);
    return w;
  }

  update(chat: string, data: any, owner = false) {
    return this.store.transaction(() => {
      const conv = this.store.get(chat);
      const w = data.id ? this.find(chat, data.id) : this.current(chat);
      if (!w) throw Error('No task selected');
      if (data.limits !== undefined) {
        if (!owner) throw Error('Task limits can only be changed by the owner in the task card');
        if (conv.activeTaskId !== w.id || w.status === 'completed' || w.status === 'cancelled') {
          throw new CommandRejectedError(
            'TASK_LIMITS_NOT_ACTIVE',
            'Loop protection limits can only be changed on the active unfinished task.',
            409,
          );
        }
      }
      this.stageUpdate(chat, w, data, owner);
      this.mail.save(w);
      if (data.goal !== undefined && conv.activeTaskId === w.id) {
        this.store.update(chat, {task: w.text});
      }
      return w;
    });
  }

  private stageUpdate(chat: string, w: Work, data: any, owner = false): void {
    if (data.limits !== undefined) {
      if (!owner) throw Error('Task limits can only be changed by the owner in the task card');
      w.limits = validateTaskLimits(data.limits);
    }
    if (data.title !== undefined) {
      if (typeof data.title !== 'string' || !data.title.trim() || data.title.length > 160) {
        throw Error('Title must be between 1 and 160 characters');
      }
      if (owner || !w.ownerTitle) {
        w.title = data.title.trim();
        if (owner) w.ownerTitle = true;
      }
    }
    if (data.goal !== undefined) {
      if (typeof data.goal !== 'string' || data.goal.length > 64000) {
        throw Error('Goal is too long');
      }
      if (owner || !w.ownerGoal) {
        w.text = data.goal;
        if (owner) w.ownerGoal = true;
      }
    }
    if (data.plan !== undefined) {
      if (
        !Array.isArray(data.plan) ||
        data.plan.length > 40 ||
        data.plan.some(
          (p: any) =>
            typeof p.step !== 'string' ||
            p.step.length > 1000 ||
            !['pending', 'in_progress', 'completed'].includes(p.status),
        )
      ) {
        throw Error('Invalid plan');
      }
      const now = Date.now();
      const previous = new Map<string, NonNullable<Work['plan']>>();
      for (const item of w.plan || []) {
        const key = item.step.trim();
        const matches = previous.get(key);
        if (matches) matches.push(item);
        else previous.set(key, [item]);
      }
      w.plan = data.plan.map(({step, status}: NonNullable<Work['plan']>[number]) => {
        const prior = previous.get(step.trim())?.shift();
        if (status === 'pending') return {step, status};
        if (prior && prior.status === status) {
          return {
            step,
            status,
            ...(prior.startedAt !== undefined ? {startedAt: prior.startedAt} : {}),
            ...(status === 'completed' && prior.completedAt !== undefined ? {completedAt: prior.completedAt} : {}),
          };
        }
        if (status === 'in_progress') {
          return {step, status, startedAt: prior?.startedAt ?? now};
        }
        const startedAt = prior?.status === 'in_progress'
          ? prior.startedAt
          : prior?.startedAt ?? now;
        return {
          step,
          status,
          ...(startedAt !== undefined ? {startedAt} : {}),
          completedAt: prior?.completedAt ?? now,
        };
      });
      // 109-P1-02: Track plan authorship and owner input binding so a new question B never
      // inherits an unfinished plan written during prior owner input A (or edited by the owner).
      const activeInput = owner ? undefined : this.store.activeInput(chat);
      const ownerInputId = latestOwnerInstructionId(this.store, chat, w.id);
      w.planProvenance = {
        updatedBy: owner ? 'owner' : 'agent',
        inputId: owner ? null : activeInput?.id || w.messageId || null,
        turnId: owner ? null : activeInput?.nativeTurnId || null,
        ownerInputId: ownerInputId || null,
        updatedAt: now,
      };
    }
    if (data.checks !== undefined) {
      if (
        !Array.isArray(data.checks) ||
        data.checks.length > 40 ||
        data.checks.some(
          (p: any) =>
            typeof p.text !== 'string' ||
            p.text.length > 2000 ||
            !['passed', 'failed', 'not_run'].includes(p.status),
        )
      ) {
        throw Error('Invalid checks');
      }
      w.checks = data.checks.map((p: any) => ({text: p.text, status: p.status}));
    }
  }

  /**
   * Fail-closed pre-check (`109-V3-P2-01` & `109-V4-P1-02`) called before publishing files or
   * confirming `report_task(continue)`: prevents any new independent scheduled OR immediate step
   * from consuming budget slots already reserved by earlier accepted pending scheduled checks (or
   * queued immediate steps), while leaving sequential end-of-budget polls (`existingPending === 0`
   * and `existingQueued === 0`) to transition cleanly to `paused_limit`.
   */
  assertContinuationCapacity(chat: string, data: any): void {
    const continuationOptions = validateTaskReportContinuationOptions(data);
    if (data?.status !== 'continue') return;
    const m = this.store.activeInput(chat);
    const current = this.current(chat);
    if (!m || m.workId || !current) return;
    const auth = current.continuationAuth;
    if (!auth || auth.version !== 1 || auth.mode !== 'continue' || auth.revokedAt !== undefined) return;
    const isScheduled =
      typeof continuationOptions.resumeAfterSeconds === 'number' &&
      continuationOptions.resumeAfterSeconds >= MIN_RESUME_AFTER_SECONDS;
    const existingPendingList = allPendingScheduled(current.taskDisposition).filter(
      (s) =>
        s.ownerInputId === auth.ownerInputId &&
        s.authRevision === auth.revision &&
        s.sourceInputId !== m.id,
    );
    const existingPending = existingPendingList.length;
    const existingQueued = this.store
      .queuedMessages(chat)
      .filter(
        (q) =>
          q.id !== m.id &&
          q.taskDispatch &&
          q.taskDispatch.ownerInputId === auth.ownerInputId &&
          q.taskDispatch.authRevision === auth.revision &&
          q.taskDispatch.sourceInputId !== m.id,
      ).length;
    if (existingPending <= 0 && existingQueued <= 0) return;

    // 109-V5-P1-02: Reject a new out-of-deadline scheduled request before confirmation so it
    // never evicts earlier accepted within-deadline timers or queued steps of the same task.
    const now = Date.now();
    const hasValidExistingObligation =
      existingQueued > 0 ||
      existingPendingList.some((s) => s.resumeAt <= Math.min(s.deadlineAt, auth.deadlineAt));
    if (
      isScheduled &&
      hasValidExistingObligation &&
      now <= auth.deadlineAt &&
      now + continuationOptions.resumeAfterSeconds! * 1000 > auth.deadlineAt
    ) {
      throw Object.assign(
        Error(
          'Requested scheduled check exceeds the task observation deadline; previously accepted checks were preserved.',
        ),
        {status: 409, code: 'SCHEDULED_BEYOND_DEADLINE'},
      );
    }

    if (isScheduled && existingPending > 0 && auth.scheduledUsed + existingPending >= auth.maxScheduledChecks) {
      throw Object.assign(
        Error(
          `Scheduled check queue for the current input is full (${auth.scheduledUsed + existingPending}/${auth.maxScheduledChecks}); new delayed checks are rejected until existing ones complete.`,
        ),
        {status: 409, code: 'SCHEDULED_BUDGET_RESERVED'},
      );
    }
    if (!isScheduled && existingQueued > 0 && auth.immediateUsed >= auth.maxImmediateSteps) {
      throw Object.assign(
        Error(
          `Automatic step budget for the current input is exhausted (${auth.immediateUsed}/${auth.maxImmediateSteps}); new independent steps are rejected until existing ones complete.`,
        ),
        {status: 409, code: 'CONTINUATION_BUDGET_RESERVED'},
      );
    }
    const treeLimit = this.mail.limits(current).maxDispatches;
    const treeUsed = treeLimit > 0 ? this.mail.usage(current).dispatches : 0;
    if (treeLimit > 0 && treeUsed + existingPending >= treeLimit) {
      throw Object.assign(
        Error(
          `Task tree dispatch budget (${treeUsed + existingPending}/${treeLimit}) is already reserved by previously accepted checks; new independent steps are rejected until those complete or are explicitly absorbed.`,
        ),
        {
          status: 409,
          code: existingPending > 0 ? 'SCHEDULED_BUDGET_RESERVED' : 'CONTINUATION_BUDGET_RESERVED',
        },
      );
    }
  }

  /** Backward-compatible alias for scheduled/continuation capacity pre-check. */
  assertScheduledCapacity(chat: string, data: any): void {
    this.assertContinuationCapacity(chat, data);
  }

  report(chat: string, data: any, _applicationWait = false) {
    if (
      !data ||
      !['completed', 'continue', 'waiting_owner', 'waiting_children'].includes(data.status) ||
      typeof data.summary !== 'string' ||
      !data.summary.trim()
    ) {
      throw Error('Status and summary are required');
    }
    validateWaitFor(data);
    validateReportText(data, 4000);
    const continuationOptions = validateTaskReportContinuationOptions(data);
    if (data.status === 'continue' && (typeof data.nextStep !== 'string' || !data.nextStep.trim())) {
      throw Error('Next step is required');
    }

    const m = this.store.activeInput(chat);
    if (!m || m.workId) throw Error('Use report_work for incoming work items');
    const current = this.current(chat);
    if (!current) throw Error('No task selected');
    if (data.id !== undefined && data.id !== current.id) {
      throw Object.assign(Error('Report must target the current task'), {status: 409});
    }
    if (m.taskId !== current.id || current.messageId !== m.id || !m.nativeTurnId || !['sending', 'accepted'].includes(m.status)) {
      throw Object.assign(Error('Report requires an active task turn'), {status: 409});
    }
    this.assertScheduledCapacity(chat, data);

    const children = this.mail.children(current.id);
    const hasPendingChildren =
      children.some((c) => !['completed', 'cancelled'].includes(c.status)) ||
      this.disposition.hasActiveAudits(chat, current.id);
    if (data.status === 'completed' && hasPendingChildren) {
      throw Error('Cannot complete task while child work items or audits are still active.');
    }
    if (data.status === 'waiting_children' && !hasPendingChildren) {
      throw Error('No active child work items to wait for.');
    }

    const w = structuredClone(current);
    this.stageUpdate(chat, w, data);
    w.report = {
      ...waitReportBinding(this.store.get(chat), m, data),
      status: data.status,
      summary: data.summary,
      nextStep: data.nextStep || '',
      ...(continuationOptions.resumeAfterSeconds !== undefined
        ? {resumeAfterSeconds: continuationOptions.resumeAfterSeconds}
        : {}),
      ...(continuationOptions.progressCursor !== undefined
        ? {progressCursor: continuationOptions.progressCursor}
        : {}),
      messageId: m.id,
      attachments: [],
      ...(data.ownerAction ? {ownerAction: structuredClone(data.ownerAction)} : {}),
    };

    return this.store.transaction(() => {
      this.mail.save(w);
      if (data.goal !== undefined && this.store.get(chat).activeTaskId === w.id) {
        this.store.update(chat, {task: w.text});
      }
      return {
        recorded: true,
        id: w.id,
        finalAfterTurn: true,
        effectiveReport: structuredClone(w.report),
      };
    });
  }

  private saveAfterTurn(w: Work) {
    // T2-09: Delegate terminal completedAt stamping to saveWorkRow so replaying
    // finished() on an already-terminal legacy work never invents a completion date.
    if (w.status === 'running') w.completedAt = undefined;
    this.mail.save(w);
  }

  finished(chat: string, messageId: string, status: string) {
    const m = this.store.message(messageId);
    if (!m?.taskId) return;
    const w = this.find(chat, m.taskId);
    if (!w || w.messageId !== messageId) return;

    const pubRows = this.store.db
      .prepare(
        `SELECT id FROM message_journal
         WHERE conversation_id=?
           AND json_extract(data,'$.publicationBinding.inputId')=?
           AND json_extract(data,'$.publicationBinding.taskId')=?
         ORDER BY rowid`,
      )
      .all(chat, messageId, w.id) as Array<{id: string}>;
    const publishedIds = pubRows.flatMap((row) => this.store.message(row.id)?.attachments || []);
    const childSnapshot = this.mail
      .children(w.id)
      .map((child) => ({id: child.id, status: child.status, messageId: child.messageId}));
    const guardReason = recordTaskProgress(w, m.id + ':' + m.nativeTurnId, status, this.mail.limits(w), {
      publishedIds,
      children: childSnapshot,
    });
    if (status !== 'completed') {
      w.reason = guardReason || 'Turn interrupted; task preserved';
      if (guardReason) w.status = 'waiting_owner';
      this.saveAfterTurn(w);
      return;
    }

    const r = w.report?.messageId === messageId ? w.report : undefined;
    if (r) {
      w.status = r.status === 'continue' ? 'running' : r.status;
      if (
        w.status === 'completed' &&
        (this.mail.children(w.id).some((c) => !['completed', 'cancelled'].includes(c.status)) ||
          this.disposition.hasActiveAudits(chat, w.id))
      ) {
        w.status = 'waiting_children';
      }
      w.reason = r.summary;
      if (guardReason && r.status === 'continue') {
        w.status = 'waiting_owner';
        w.reason = guardReason;
      }
      if (w.status === 'completed') w.result = r.summary;
    }
    this.store.ownerAttention.commit(w, m, status);
    this.saveAfterTurn(w);
    this.mail.unblockParents();
  }
}
