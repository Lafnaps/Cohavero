/**
 * Owner-task contract continuation, durable scheduling, and CAS disposition engine (SEQ 109 / compressed SEQ 114).
 * Invariants: continuation authority belongs to one direct owner input + revision (fail-closed on legacy tasks);
 * progressGuard.blocked, Stop, new owner input, steer, UNKNOWN, and identity switches always outrank continuation;
 * deterministic decision keys + message IDs + atomic SQLite CAS ensure at-most-once execution.
 */
import {createHash} from 'node:crypto';
import type {Store} from './store.ts';
import type {Work, WorkspaceMail} from './workspace-mail.ts';
import type {ContinuationMode, Conversation, Message, SettingsIdentity} from './types.ts';
import type {UserTaskInspection} from './owner-task-list.ts';
import {nextQueued} from './delivery.ts';
import {latestOwnerInstructionId} from './manual-self-continue.ts';
import {settingsIdentity} from './execution-settings.ts';
import {buildMissingReportDetails, type GeminiApiErrorInfo, type GeminiApiErrorKind} from './gemini-api-error.ts';
import {resolveMessageOriginCode, SYSTEM_SENDER_TASK} from './system-facts.ts';

export const DEFAULT_MAX_IMMEDIATE_STEPS = 8;
export const DEFAULT_MAX_SCHEDULED_CHECKS = 24;
export const DEFAULT_MAX_CONTINUATION_DURATION_MS = 6 * 3600_000;
export const MIN_RESUME_AFTER_SECONDS = 30;
export const MAX_RESUME_AFTER_SECONDS = 3600;
const MAX_DECISIONS_HISTORY = 64;

export type TaskObligation = {
  id: string; title: string; nextStep: string; priority: number;
  kind?: 'task' | 'step'; parentTaskId?: string; displayNumber?: number; state: 'open' | 'accepted';
};
export type DeferredTask = {
  id: string; title: string; displayNumber?: number; reason: string;
  satisfiedBy?: {taskId: string; obligationId: string};
};
export type OwnerScope = {version: 1; revision: number; obligations: TaskObligation[]; deferredTasks?: DeferredTask[]};
export type ContinuationRevokeReason =
  | 'stop' | 'project_stop' | 'new_owner_input' | 'steer'
  | 'engine_switch' | 'profile_switch' | 'session_rotate' | 'handover_resume' | 'completed' | 'cancelled' | 'expired';
export interface TaskContinuationAuth {
  version: 1; ownerInputId: string; revision: number; mode: ContinuationMode;
  maxImmediateSteps: number; maxScheduledChecks: number; maxDurationMs: number;
  immediateUsed: number; scheduledUsed: number; authorizedAt: number; deadlineAt: number;
  revokedAt?: number; revokedReason?: ContinuationRevokeReason; stopRevision?: string | null; priorAuthorizedAt?: Record<string, number>;
}
export interface PlanProvenance {
  updatedBy: 'agent' | 'owner'; inputId: string | null; turnId: string | null;
  ownerInputId: string | null; updatedAt: number;
}
export interface ScheduledTaskDispatch {
  version: 1; decisionKey: string; id: string; taskId: string; ownerInputId: string; authRevision: number;
  sourceInputId: string; sourceTurnId: string; text: string; summary: string;
  resumeAfterSeconds: number; resumeAt: number; deadlineAt: number; createdAt: number;
  stopRevision: string | null; settingsIdentity?: SettingsIdentity;
}
export type TaskDispositionOutcomeKind = 'scheduled' | 'paused_limit' | 'paused_guard' | 'single_step_pause' | 'missing_report';
export interface TaskDispositionOutcome {
  version: 1; kind: TaskDispositionOutcomeKind; inputId: string; turnId: string; ownerInputId: string | null;
  reason: string; nextStep?: string; unfinishedSteps?: number; apiError?: {code: string; httpStatus?: number; kind?: GeminiApiErrorKind; resetIn?: string; resetAt?: number; summary: string};
  limitKind?: 'immediate' | 'scheduled' | 'tree' | 'deadline'; used?: number; limit?: number; recordedAt: number;
}
export interface TaskContinuationDecision {
  decisionKey: string; messageId: string; kind: 'immediate' | 'scheduled' | 'held'; authRevision: number;
  sourceInputId: string; sourceTurnId: string; budgetCharged: boolean; recordedAt: number;
}
export type TaskDispatch = {
  id: string; decisionKey?: string; kind?: 'immediate' | 'scheduled'; ownerInputId?: string; authRevision?: number;
  sourceInputId: string; sourceTurnId: string; text: string;
  state: 'queued' | 'sending' | 'settled' | 'cancelled' | 'unknown';
  stopRevision?: string | null; settingsIdentity?: SettingsIdentity;
};
export type TaskDisposition = {
  version: 1; dispatches: number; dispatch?: TaskDispatch; dispatchQueue?: TaskDispatch[];
  scheduled?: ScheduledTaskDispatch; scheduledQueue?: ScheduledTaskDispatch[];
  outcome?: TaskDispositionOutcome; decisions?: Record<string, TaskContinuationDecision>;
  hold?: {reason: string; inputId: string; turnId: string; error: string};
};
export interface TaskDispositionRuntimeGuards {
  isProjectStopped?: (c: Pick<Conversation, 'id' | 'project'>) => boolean;
  continuationStopRevision?: (c: Conversation) => string | null;
  isHandoverFrozen?: () => boolean;
  isConversationBusy?: (chatId: string) => boolean;
  hasPendingRequests?: (chatId: string) => boolean;
  hasActiveAudits?: (chatId: string, taskId?: string) => boolean;
  laneStopped?: (c: Conversation) => boolean;
  getMessage?: (id: string) => Message | null | undefined; db?: import('node:sqlite').DatabaseSync;
}
export type MaterializeScheduledResult =
  | {ok: true; duplicate: boolean; messageId: string; changed: boolean}
  | {ok: false; status: number; code: string; error: string; changed?: boolean};

type DispatchSpec = {
  id: string; decisionKey: string; kind: 'immediate' | 'scheduled'; ownerInputId: string; authRevision: number;
  sourceInputId: string; sourceTurnId: string; text: string; stopRevision: string | null; settingsIdentity?: SettingsIdentity;
};

const sameIdentity = (a: SettingsIdentity, b: SettingsIdentity) =>
  a.conversationId === b.conversationId && a.engine === b.engine && a.profile === b.profile &&
  a.executionHostId === b.executionHostId && a.nativeSessionId === b.nativeSessionId;
const isDirectOwnerMsg = (m: Pick<Message, 'role' | 'sender' | 'workId' | 'purpose'>) => m.role === 'user' && !m.sender && !m.workId && !m.purpose;
const isTerminalWork = (w: Work) => w.status === 'completed' || w.status === 'cancelled';
const isStoppedLane = (c: Conversation, g?: TaskDispositionRuntimeGuards) =>
  !!(c.ownerStop?.stopped || c.status === 'paused_by_owner' || g?.isProjectStopped?.(c) || g?.laneStopped?.(c));
const sortScheduled = (list: ScheduledTaskDispatch[]) =>
  list.sort((a, b) => a.resumeAt - b.resumeAt || a.createdAt - b.createdAt || a.decisionKey.localeCompare(b.decisionKey));
const orderUnknownFirst = (items: TaskDispatch[]) =>
  [...items.filter((d) => d.state === 'unknown'), ...items.filter((d) => d.state !== 'unknown')];

const dedupeMap = <T>(items: T[], keyOf: (item: T) => string | undefined): Map<string, T> => {
  const m = new Map<string, T>();
  for (const item of items) { const k = item ? keyOf(item) : undefined; if (k) m.set(k, item); }
  return m;
};

function isContinueAuthValid(
  auth: TaskContinuationAuth | undefined,
  opts?: {now?: number; latestOwner?: string | null; ownerId?: string; rev?: number},
): auth is TaskContinuationAuth {
  if (!auth || auth.version !== 1 || auth.mode !== 'continue' || auth.revokedAt !== undefined) return false;
  if (opts?.now !== undefined && opts.now > auth.deadlineAt) return false;
  if (opts?.latestOwner !== undefined && (!opts.latestOwner || auth.ownerInputId !== opts.latestOwner)) return false;
  if (opts?.ownerId !== undefined && auth.ownerInputId !== opts.ownerId) return false;
  if (opts?.rev !== undefined && auth.revision !== opts.rev) return false;
  return true;
}

export function allActiveDispatches(disp?: TaskDisposition): TaskDispatch[] {
  if (!disp) return [];
  const byId = dedupeMap(disp.dispatchQueue || [], (d) => d.id);
  return disp.dispatch?.id && !byId.has(disp.dispatch.id) ? [disp.dispatch, ...byId.values()] : [...byId.values()];
}

export function withActiveDispatches(disp: TaskDisposition, list: TaskDispatch[]): TaskDisposition {
  const items = [...dedupeMap(list, (d) => d.id).values()];
  const next: TaskDisposition = {...disp};
  if (items.length) next.dispatch = items[0]; else delete next.dispatch;
  if (items.length > 1) next.dispatchQueue = items; else delete next.dispatchQueue;
  return next;
}

export function hasUnknownTaskDispatch(disp?: TaskDisposition): boolean {
  return !!disp && (disp.dispatch?.state === 'unknown' || !!disp.dispatchQueue?.some((d) => d?.state === 'unknown'));
}

function transitionDispatchState(disp: TaskDisposition, id: string, nextState: TaskDispatch['state']) {
  const current = allActiveDispatches(disp);
  const idx = current.findIndex((d) => d.id === id);
  if (idx < 0) return {next: disp, changed: false};
  const updated = current.map((d, i) => (i === idx ? {...d, state: nextState} : d));
  const live = updated.filter((d) => d.state === 'queued' || d.state === 'sending' || d.state === 'unknown');
  return {next: withActiveDispatches(disp, live.length ? orderUnknownFirst(live) : [updated[idx]]), changed: true};
}

export function allPendingScheduled(disp?: TaskDisposition): ScheduledTaskDispatch[] {
  if (!disp) return [];
  const byKey = dedupeMap(disp.scheduledQueue || [], (s) => s.decisionKey);
  if (disp.scheduled?.decisionKey && !byKey.has(disp.scheduled.decisionKey)) byKey.set(disp.scheduled.decisionKey, disp.scheduled);
  return sortScheduled([...byKey.values()]);
}

export function withPendingScheduled(disp: TaskDisposition, list: ScheduledTaskDispatch[]): TaskDisposition {
  const sorted = sortScheduled([...dedupeMap(list, (s) => s.decisionKey).values()]);
  const next: TaskDisposition = {...disp};
  if (sorted.length) next.scheduled = sorted[0]; else delete next.scheduled;
  if (sorted.length > 1) next.scheduledQueue = sorted; else delete next.scheduledQueue;
  return next;
}

function isSameAuthContinuationBridge(
  msg: Message | null | undefined,
  ownerInputId: string,
  authRevision: number | undefined,
  getMessage?: (id: string) => Message | null | undefined,
): boolean {
  if (!msg) return false;
  if (msg.selfContinue?.kind === 'handover_resume') {
    return !msg.selfContinue.ownerInputId || msg.selfContinue.ownerInputId === ownerInputId;
  }
  if (msg.selfContinue?.kind === 'audit_resume' && !!msg.selfContinue.taskId && !!msg.selfContinue.auditId) {
    return true;
  }
  if (msg.taskDispatch?.ownerInputId === ownerInputId) {
    if (authRevision === undefined || msg.taskDispatch.authRevision === authRevision) return true;
    const parent = msg.taskDispatch.sourceInputId && getMessage ? getMessage(msg.taskDispatch.sourceInputId) : undefined;
    if (parent?.selfContinue?.kind === 'handover_resume') {
      return !parent.selfContinue.ownerInputId || parent.selfContinue.ownerInputId === ownerInputId;
    }
    if (parent?.selfContinue?.kind === 'audit_resume' && !!parent.selfContinue.taskId && !!parent.selfContinue.auditId) {
      return true;
    }
  }
  return false;
}

export const externalPredicateDetail = (reason: string): string | undefined => reason || undefined;
export const continuationDecisionKey = (taskId: string, authRevision: number, sourceInputId: string, sourceTurnId: string) =>
  `${taskId}:${authRevision}:${sourceInputId}:${sourceTurnId}`;
export const continuationMessageId = (decisionKey: string) =>
  'task-step-' + createHash('sha256').update(decisionKey).digest('hex').slice(0, 24);

export function hasActiveTaskContinuation(w: Work | undefined, expectedOwnerInputId?: string | null, now = Date.now()): boolean {
  if (!w || w.origin !== 'chat' || isTerminalWork(w) || w.progressGuard?.blocked) return false;
  return isContinueAuthValid(w.continuationAuth, {now, ...(expectedOwnerInputId ? {ownerId: expectedOwnerInputId} : {})});
}

export function validateTaskDispatchRecord(
  c: Conversation, w: Work | undefined, m: Message, latestOwnerId: string | null,
  guards?: TaskDispositionRuntimeGuards, now = Date.now(),
): boolean {
  if ((m.role !== 'system' && m.role !== 'user') || resolveMessageOriginCode(m, guards?.db) !== 'task_continuation' || !m.taskDispatch || m.workId || m.purpose) return false;
  const td = m.taskDispatch;
  const taskId = td.taskId || m.taskId;
  if (!taskId || c.activeTaskId !== taskId || !w || w.origin !== 'chat' || w.conversationId !== c.id || isTerminalWork(w)) return false;
  if (isStoppedLane(c, guards) || guards?.isHandoverFrozen?.() || w.progressGuard?.blocked) return false;
  const auth = w.continuationAuth;
  if (
    !isContinueAuthValid(auth, {now, latestOwner: latestOwnerId, ownerId: td.ownerInputId, rev: td.authRevision}) ||
    hasUnknownTaskDispatch(w.taskDisposition)
  ) return false;

  const getMsg = guards?.getMessage;
  const bridged = isSameAuthContinuationBridge(w.messageId ? getMsg?.(w.messageId) : undefined, auth.ownerInputId, auth.revision, getMsg);
  const activeDispatches = allActiveDispatches(w.taskDisposition);
  if (activeDispatches.length) {
    const matched = activeDispatches.find((d) => d.id === m.id);
    if (!matched || matched.state === 'cancelled') return false;
  } else if (td.sourceInputId && w.messageId && w.messageId !== td.sourceInputId && w.messageId !== m.id && !bridged) {
    return false;
  }
  const srcId = td.sourceInputId;
  if (w.report?.messageId && srcId && w.report.messageId !== srcId && !isSameAuthContinuationBridge(getMsg?.(w.report.messageId), auth.ownerInputId, auth.revision, getMsg)) return false;
  if (srcId && w.messageId && w.messageId !== srcId && w.messageId !== m.id && !bridged) return false;
  if (td.settingsIdentity && !sameIdentity(settingsIdentity(c), td.settingsIdentity)) return false;
  if (td.stopRevision && guards?.continuationStopRevision) {
    const currentStopRev = guards.continuationStopRevision(c);
    if (!currentStopRev || currentStopRev !== td.stopRevision) return false;
  }
  return true;
}

function pruneDecisions(
  existing: Record<string, TaskContinuationDecision> | undefined, nextEntry?: TaskContinuationDecision,
): Record<string, TaskContinuationDecision> | undefined {
  const entries = Object.values(existing || {});
  if (nextEntry) {
    const idx = entries.findIndex((e) => e.decisionKey === nextEntry.decisionKey);
    if (idx >= 0) entries[idx] = nextEntry; else entries.push(nextEntry);
  }
  if (!entries.length) return undefined;
  entries.sort((a, b) => a.recordedAt - b.recordedAt || a.decisionKey.localeCompare(b.decisionKey));
  return Object.fromEntries(entries.slice(-MAX_DECISIONS_HISTORY).map((e) => [e.decisionKey, e]));
}

const buildDisposition = (
  dispatches: number, decisions: Record<string, TaskContinuationDecision> | undefined,
  active: TaskDispatch[], scheduled: ScheduledTaskDispatch[], outcome?: TaskDispositionOutcome,
): TaskDisposition =>
  withPendingScheduled(
    withActiveDispatches({version: 1, dispatches, ...(decisions ? {decisions} : {}), ...(outcome ? {outcome} : {})}, active),
    scheduled,
  );

const makeOutcome = (
  kind: TaskDispositionOutcomeKind, inputId: string, turnId: string, ownerInputId: string | null, reason: string, recordedAt: number,
  extra?: Partial<Pick<TaskDispositionOutcome, 'nextStep' | 'unfinishedSteps' | 'limitKind' | 'used' | 'limit'>>,
): TaskDispositionOutcome => ({version: 1, kind, inputId, turnId, ownerInputId, reason, recordedAt, ...extra});

const scheduledOutcomeFor = (s: ScheduledTaskDispatch) =>
  makeOutcome('scheduled', s.sourceInputId, s.sourceTurnId, s.ownerInputId, s.summary || s.text, s.createdAt, {nextStep: s.text});

const makeDecision = (
  decisionKey: string, messageId: string, kind: TaskContinuationDecision['kind'], authRevision: number,
  sourceInputId: string, sourceTurnId: string, budgetCharged: boolean, recordedAt: number,
): TaskContinuationDecision => ({decisionKey, messageId, kind, authRevision, sourceInputId, sourceTurnId, budgetCharged, recordedAt});

const failMat = (status: number, code: string, error: string, changed?: boolean): MaterializeScheduledResult =>
  ({ok: false, status, code, error, ...(changed !== undefined ? {changed} : {})});

export class TaskDispositionEngine {
  private runtimeGuards: TaskDispositionRuntimeGuards = {};
  constructor(private readonly store: Store, private readonly mail: WorkspaceMail) {}

  setRuntimeGuards(guards: TaskDispositionRuntimeGuards): void { this.runtimeGuards = {...this.runtimeGuards, ...guards}; }
  hasActiveAudits(chatId: string, taskId?: string): boolean { return this.runtimeGuards.hasActiveAudits?.(chatId, taskId) === true; }
  managed(w: Work | undefined): boolean { return !!w && w.origin === 'chat'; }
  private getWork(id?: string | null): Work | undefined { if (!id) return undefined; try { return this.mail.get(id); } catch { return undefined; } }

  inspectObligation(w: Work, obligationId?: string): UserTaskInspection {
    if (obligationId && w.ownerScope?.obligations?.find((o) => o.id === obligationId)?.state === 'accepted') {
      return {status: 'completed', reason: 'obligation_result_accepted'};
    }
    if (w.status === 'waiting_owner') {
      const ext = w.report?.waitFor === 'external';
      return {status: ext ? 'waiting_external' : 'waiting_owner', reason: w.reason || (ext ? 'bound_external_dependency' : 'bound_owner_dependency')};
    }
    const map: Partial<Record<Work['status'], UserTaskInspection>> = {
      completed: {status: 'completed', reason: 'owner_task_completed'},
      cancelled: {status: 'cancelled', reason: 'owner_task_cancelled'},
      waiting_children: {status: 'waiting_children', reason: 'bound_child_dependency'},
      running: {status: 'running', reason: 'exact_native_execution', active: true},
    };
    return map[w.status] || {status: 'pending', reason: w.reason || 'nonterminal_owner_task'};
  }

  private cancelQueuedTaskDispatches(chatId: string, filter?: (m: Message) => boolean): void {
    for (const q of this.store.queuedMessages(chatId)) {
      if (q.taskDispatch && (!filter || filter(q))) {
        this.store.patchMessage(q.id, {status: 'cancelled', taskDispatch: {...q.taskDispatch, state: 'cancelled'}});
      }
    }
  }

  private commitAndEnqueueDispatch(
    chatId: string, w: Work, spec: DispatchSpec, nextDispatches: number,
    decisions: Record<string, TaskContinuationDecision> | undefined,
    keptDispatches: TaskDispatch[], remainingScheduled: ScheduledTaskDispatch[], reason?: string,
  ): void {
    w.taskDisposition = buildDisposition(nextDispatches, decisions, [...keptDispatches, {...spec, state: 'queued'}], remainingScheduled);
    w.status = 'running';
    if (reason !== undefined) w.reason = reason;
    this.mail.save(w);
    const {text, ...meta} = spec;
    this.store.enqueue(chatId, spec.id, text, [], {role: 'system', sender: SYSTEM_SENDER_TASK, deliveryMode: 'after_step', taskId: w.id});
    this.store.patchMessage(spec.id, {taskDispatch: {version: 1, taskId: w.id, ...meta, state: 'queued', counted: true}});
    this.store.update(chatId, {status: 'idle', error: null});
  }

  private syncDispatchState(chatId: string, m: Message, msgPatch: Partial<Message>, dispState: TaskDispatch['state'], onlyIfQueued = false): void {
    this.store.patchMessage(m.id, msgPatch);
    const w = this.getWork(m.taskDispatch?.taskId || m.taskId);
    if (!w || w.origin !== 'chat' || w.conversationId !== chatId || !w.taskDisposition) return;
    if (onlyIfQueued && !allActiveDispatches(w.taskDisposition).some((d) => d.id === m.id && d.state === 'queued')) return;
    const {next, changed} = transitionDispatchState(w.taskDisposition, m.id, dispState);
    if (changed) { w.taskDisposition = next; this.mail.save(w); }
  }

  private inspectJournal(chatId: string, excludeMessageId?: string) {
    let hasQueuedDirectOwner = false, hasActiveOrUncertainSteer = false, hasQueuedNonOwner = false;
    let hasQueuedTaskDispatch = false, hasInFlightInput = false;
    for (const msg of this.store.pendingInputMetadata(chatId, true)) {
      if (msg.id === excludeMessageId || msg.role === 'assistant' || msg.purpose === 'workspace_result') continue;
      if (msg.status === 'steering' || msg.status === 'steer_uncertain') hasActiveOrUncertainSteer = true;
      if (msg.completionPending === true || msg.status === 'sending' || msg.status === 'accepted') hasInFlightInput = true;
      if (msg.status === 'queued') {
        if (isDirectOwnerMsg(msg)) hasQueuedDirectOwner = true;
        else if (msg.taskDispatch) hasQueuedTaskDispatch = true;
        else hasQueuedNonOwner = true;
      }
    }
    let conv: Conversation | undefined;
    try { conv = this.store.get(chatId); } catch {}
    const hasBlockingIncoming = conv
      ? !!this.mail.blockingIncomingWorkForLane(conv)
      : this.mail.blockingIncomingWorks(chatId).some((iw) => iw.origin !== 'chat' && iw.conversationId === chatId);
    return {
      hasQueuedDirectOwner, hasActiveOrUncertainSteer, hasQueuedNonOwner, hasQueuedTaskDispatch,
      hasInFlightInput, hasBlockingIncoming, hasPendingRequest: this.runtimeGuards.hasPendingRequests?.(chatId) === true,
    };
  }

  private hasActiveNativeChildren(c: Conversation, taskId: string): boolean {
    const nc = c.nativeChildren;
    return !!nc && nc.taskId === taskId && nc.nativeSessionId === c.nativeId && nc.children.some((ch) => ch.state !== 'completed');
  }

  private hasRuntimeBlockers(journal: ReturnType<TaskDispositionEngine['inspectJournal']>, c: Conversation, taskId: string): boolean {
    return (
      journal.hasActiveOrUncertainSteer || journal.hasInFlightInput || journal.hasBlockingIncoming ||
      journal.hasPendingRequest || this.hasActiveNativeChildren(c, taskId)
    );
  }

  private checkBudget(w: Work, auth: TaskContinuationAuth, kind: 'immediate' | 'scheduled', reservedPending: number) {
    const treeLimit = this.mail.limits(w).maxDispatches;
    const treeUsed = treeLimit > 0 ? this.mail.usage(w).dispatches : 0;
    const localUsed = kind === 'scheduled' ? auth.scheduledUsed : auth.immediateUsed;
    const localLimit = kind === 'scheduled' ? auth.maxScheduledChecks : auth.maxImmediateSteps;
    const treeExhausted = treeLimit > 0 && (treeUsed >= treeLimit || (reservedPending > 0 && treeUsed + reservedPending >= treeLimit));
    if (!treeExhausted && localUsed < localLimit) return {exhausted: false as const, treeLimit, treeUsed};
    const limitKind = treeExhausted ? ('tree' as const) : kind;
    const used = treeExhausted ? treeUsed + reservedPending : localUsed;
    const limit = treeExhausted ? treeLimit : localLimit;
    const reason = treeExhausted
      ? `Task chain dispatch limit reached (${used}/${limit}).`
      : kind === 'scheduled'
        ? `Scheduled check limit reached for this input (${used}/${limit}).`
        : `Automatic step limit reached for this input (${used}/${limit}).`;
    return {exhausted: true as const, limitKind, used, limit, reason};
  }

  revokeContinuation(chatId: string, reason: ContinuationRevokeReason, options?: {onlyIfAuthRev?: number; now?: number; preserveQueuedJournal?: boolean}): boolean {
    return this.store.transaction(() => {
      const now = options?.now ?? Date.now();
      let changed = false;
      const w = this.getWork(this.store.get(chatId).activeTaskId);
      if (!w) { if (!options?.preserveQueuedJournal && options?.onlyIfAuthRev === undefined) this.cancelQueuedTaskDispatches(chatId); return false; }
      if (w.origin !== 'chat' || w.conversationId !== chatId) return false;
      if (options?.onlyIfAuthRev !== undefined && w.continuationAuth?.revision !== options.onlyIfAuthRev) return false;
      if (!options?.preserveQueuedJournal) this.cancelQueuedTaskDispatches(chatId);
      if (w.parentWakePending) { w.parentWakePending = undefined; changed = true; }
      if (w.continuationAuth) {
        if (w.continuationAuth.revokedAt === undefined) {
          w.continuationAuth = {...w.continuationAuth, revision: w.continuationAuth.revision + 1, revokedAt: now, revokedReason: reason};
          changed = true;
        } else if ((reason === 'stop' || reason === 'project_stop') && w.continuationAuth.revokedReason === 'steer') {
          w.continuationAuth = {...w.continuationAuth, revokedReason: reason};
          changed = true;
        }
      }
      if (allPendingScheduled(w.taskDisposition).length) {
        w.taskDisposition = {...withPendingScheduled(w.taskDisposition!, []), ...(w.taskDisposition?.outcome?.kind === 'scheduled' ? {outcome: undefined} : {})};
        changed = true;
      }
      const existing = allActiveDispatches(w.taskDisposition);
      if (existing.some((d) => d.state === 'queued')) {
        const next = options?.preserveQueuedJournal ? orderUnknownFirst(existing.map((d) => d.state === 'queued' ? {...d, state: 'cancelled' as const} : d))
          : (() => { const kept = existing.filter((d) => d.state !== 'queued'); return kept.length ? orderUnknownFirst(kept) : [{...existing[0], state: 'cancelled' as const}]; })();
        w.taskDisposition = withActiveDispatches(w.taskDisposition!, next); changed = true;
      }
      if (changed) this.mail.save(w);
      return changed;
    });
  }

  beforeSend(c: Conversation, m: Message, now = Date.now()): boolean {
    if (!m.taskDispatch) return true;
    if (this.runtimeGuards.isHandoverFrozen?.()) return false;
    const taskId = m.taskDispatch.taskId || m.taskId;
    const w = this.getWork(taskId);
    const latestOwnerId = taskId ? latestOwnerInstructionId(this.store, c.id, taskId) : null;
    if (!validateTaskDispatchRecord(c, w, m, latestOwnerId, {...this.runtimeGuards, getMessage: (id) => this.store.message(id), db: this.store.db}, now)) {
      this.syncDispatchState(c.id, m, {status: 'cancelled', taskDispatch: {...m.taskDispatch, state: 'cancelled'}}, 'cancelled', true);
      return false;
    }
    return true;
  }

  beginSend(c: Conversation, m: Message): void {
    if (m.taskDispatch) this.syncDispatchState(c.id, m, {taskDispatch: {...m.taskDispatch, state: 'sending'}}, 'sending');
  }

  nativeStarted(c: Conversation, m: Message, turnId: string): void {
    const fresh = m.taskDispatch ? this.store.message(m.id) : undefined;
    if (fresh?.taskDispatch) {
      this.syncDispatchState(c.id, m, {taskDispatch: {...fresh.taskDispatch, state: 'native_started', nativeTurnId: turnId, nativeStartConfirmed: true}}, 'sending');
    }
  }

  nativeFinished(chatId: string, inputId: string, _turnId: string, status: string): void {
    const m = this.store.message(inputId);
    if (!m?.taskDispatch) return;
    const nextState: TaskDispatch['state'] = status === 'completed' ? 'settled' : status === 'interrupted' ? 'cancelled' : 'unknown';
    this.syncDispatchState(chatId, m, {taskDispatch: {...m.taskDispatch, state: nextState}}, nextState);
  }

  final(
    chatId: string, inputId: string, turnId: string,
    options?: {suppressAutoContinue?: boolean; emptyFinalResponse?: boolean; fromReconcile?: boolean; now?: number; geminiApiError?: GeminiApiErrorInfo},
  ): void {
    const now = options?.now ?? Date.now();
    this.store.transaction(() => {
      const c = this.store.get(chatId);
      if (c.ownerStop?.stopped || c.status === 'paused_by_owner' || this.runtimeGuards.isProjectStopped?.(c)) {
        this.revokeContinuation(chatId, this.runtimeGuards.isProjectStopped?.(c) ? 'project_stop' : 'stop', {now});
        return;
      }
      const sourceMsg = this.store.message(inputId);
      const w = this.getWork(sourceMsg?.taskId || c.activeTaskId);
      if (
        !w || w.origin !== 'chat' || w.conversationId !== chatId || (w.messageId && w.messageId !== inputId) ||
        (c.currentExecution?.inputId && c.currentExecution.inputId !== inputId && c.currentExecution.phase === 'running')
      ) return;

      if (sourceMsg?.taskDispatch && sourceMsg.taskDispatch.state !== 'settled') {
        this.store.patchMessage(sourceMsg.id, {taskDispatch: {...sourceMsg.taskDispatch, state: 'settled'}});
      }

      const report = w.report?.messageId === inputId ? w.report : undefined;
      const openChildren =
        this.mail.children(w.id).some((ch) => !isTerminalWork(ch)) ||
        this.runtimeGuards.hasActiveAudits?.(chatId, w.id) === true;
      const dispatches = w.taskDisposition?.dispatches || 0;
      const existingDecisions = w.taskDisposition?.decisions;
      const latestOwner = latestOwnerInstructionId(this.store, chatId, w.id);
      const isHandoverTurn = sourceMsg?.selfContinue?.kind === 'handover_resume';
      const finishingOwnerId = sourceMsg
        ? (isDirectOwnerMsg(sourceMsg) ? sourceMsg.id : sourceMsg.taskDispatch?.ownerInputId || sourceMsg.selfContinue?.ownerInputId)
        : undefined;
      const finishingAuthRev = sourceMsg?.taskDispatch?.authRevision;
      const auth = w.continuationAuth;
      const authBelongsToFinishing =
        !!auth && auth.revokedAt === undefined && !!finishingOwnerId && auth.ownerInputId === finishingOwnerId &&
        (finishingAuthRev === undefined || auth.revision === finishingAuthRev);
      const sameAuthValid = isContinueAuthValid(auth, {now, latestOwner});

      const sameAuth = (x?: {ownerInputId?: string; authRevision?: number}) =>
        sameAuthValid && !!x && x.ownerInputId === auth!.ownerInputId && x.authRevision === auth!.revision;
      const cancelStale = (keepSameAuth: boolean, exceptId?: string) =>
        this.cancelQueuedTaskDispatches(chatId, (q) => q.id !== exceptId && !(keepSameAuth && sameAuth(q.taskDispatch)));
      const preservedDispatches = (excludeId?: string): TaskDispatch[] => {
        if (!sameAuthValid) return [];
        const queuedIds = new Set(this.store.queuedMessages(chatId).filter((q) => q.id !== excludeId && sameAuth(q.taskDispatch)).map((q) => q.id));
        return allActiveDispatches(w.taskDisposition).filter((d) => d.id !== excludeId && queuedIds.has(d.id) && d.state === 'queued' && sameAuth(d));
      };
      const preservedScheduled = (excludeKey?: string): ScheduledTaskDispatch[] =>
        sameAuthValid ? allPendingScheduled(w.taskDisposition).filter((s) => s.decisionKey !== excludeKey && sameAuth(s)) : [];
      const clearArtifacts = (outcome?: TaskDispositionOutcome, dec?: TaskContinuationDecision) => {
        this.cancelQueuedTaskDispatches(chatId);
        w.taskDisposition = buildDisposition(dispatches, pruneDecisions(existingDecisions, dec), [], [], outcome);
      };
      const saveAndUpdate = (workStatus: Work['status'], chatStatus: Conversation['status'], reason?: string, extraChat?: Partial<Conversation>) => {
        w.status = workStatus; w.parentWakePending = undefined;
        if (reason !== undefined) w.reason = reason;
        this.mail.save(w);
        this.store.update(chatId, {status: chatStatus, error: null, ...extraChat});
      };
      const preserveObligations = (reason?: string, dec?: TaskContinuationDecision, excludeD?: string, excludeS?: string, withinDeadline = true): boolean => {
        const keptD = preservedDispatches(excludeD);
        const rawS = preservedScheduled(excludeS);
        const keptS = withinDeadline ? rawS.filter((s) => s.resumeAt <= Math.min(s.deadlineAt, auth?.deadlineAt ?? s.deadlineAt)) : rawS;
        if (!keptD.length && !keptS.length) return false;
        cancelStale(true);
        w.taskDisposition = buildDisposition(dispatches, pruneDecisions(existingDecisions, dec), keptD, keptS, !keptD.length && keptS.length ? scheduledOutcomeFor(keptS[0]) : undefined);
        saveAndUpdate('running', 'idle', reason);
        return true;
      };

      if (w.progressGuard?.blocked) {
        const reason = w.progressGuard.blocked;
        clearArtifacts(makeOutcome('paused_guard', inputId, turnId, latestOwner, reason, now, report?.nextStep?.trim() ? {nextStep: report.nextStep.trim()} : undefined));
        return saveAndUpdate('waiting_owner', 'completed', reason);
      }

      const journal = this.inspectJournal(chatId, inputId);

      // Case 1: Turn completed without report_task.
      if (!report) {
        if ((isHandoverTurn || !!sourceMsg?.taskDispatch) && preserveObligations(undefined, undefined, inputId, undefined, false)) return;
        if (isHandoverTurn && journal.hasQueuedTaskDispatch) return saveAndUpdate('running', 'idle');
        if (!isHandoverTurn) {
          if (w.taskDisposition?.dispatch && w.taskDisposition.dispatch.sourceInputId !== inputId) clearArtifacts();
          else {
            this.cancelQueuedTaskDispatches(chatId, (q) => q.taskDispatch!.sourceInputId !== inputId);
            const allS = allPendingScheduled(w.taskDisposition), keptS = allS.filter((s) => s.sourceInputId === inputId);
            if (keptS.length !== allS.length && w.taskDisposition) w.taskDisposition = withPendingScheduled(w.taskDisposition, keptS);
          }
        }
        const unfinishedSteps = (w.plan || []).filter((step) => step.status !== 'completed').length;
        const hasOpenAgentPlan = unfinishedSteps > 0 && w.planProvenance?.updatedBy === 'agent' && !!latestOwner && w.planProvenance.ownerInputId === latestOwner;
        if (!options?.fromReconcile && !options?.emptyFinalResponse && !options?.suppressAutoContinue && !journal.hasQueuedDirectOwner && !journal.hasQueuedNonOwner && !this.hasRuntimeBlockers(journal, c, w.id) && !openChildren && (hasOpenAgentPlan || (!!options?.geminiApiError && !!latestOwner))) {
          const detail = buildMissingReportDetails(unfinishedSteps, hasOpenAgentPlan, options?.geminiApiError, now);
          clearArtifacts(makeOutcome('missing_report', inputId, turnId, latestOwner, detail.reason, now, detail.extra));
          this.mail.save(w);
        } else if (w.taskDisposition?.outcome) { clearArtifacts(); this.mail.save(w); }
        return;
      }

      // Case 2..4: Terminal or explicit waiting reports.
      if (report.status === 'completed') {
        clearArtifacts();
        if (openChildren) return saveAndUpdate('waiting_children', 'waiting_children', report.summary);
        if (authBelongsToFinishing) w.continuationAuth = {...auth!, revokedAt: now, revokedReason: 'completed'};
        w.result = report.summary;
        return saveAndUpdate('completed', 'completed', report.summary);
      }
      if (report.status === 'waiting_children') {
        clearArtifacts();
        return saveAndUpdate(openChildren ? 'waiting_children' : 'waiting_owner', openChildren ? 'waiting_children' : 'waiting_owner', report.summary, {error: openChildren ? null : report.summary});
      }
      if (report.status === 'waiting_owner') {
        clearArtifacts();
        const queued = nextQueued(this.store, chatId);
        const answered = !!queued && isDirectOwnerMsg(queued);
        return saveAndUpdate('waiting_owner', answered ? 'idle' : 'waiting_owner', report.summary, {error: answered ? null : report.summary});
      }

      // Case 5: report.status === 'continue'
      if (this.mail.stopped) { clearArtifacts(); return saveAndUpdate('waiting_owner', 'waiting_owner', report.summary); }
      if (journal.hasQueuedDirectOwner) {
        if (authBelongsToFinishing) w.continuationAuth = {...auth!, revision: auth!.revision + 1, revokedAt: now, revokedReason: 'new_owner_input'};
        clearArtifacts();
        return saveAndUpdate('running', 'idle', report.summary, {autoContinue: false});
      }

      const nextText = (report.nextStep || '').trim();
      const authRev = auth?.revision ?? 0;
      const decisionKey = continuationDecisionKey(w.id, authRev, inputId, turnId);
      if (existingDecisions?.[decisionKey]) return;

      const heldDec = makeDecision(decisionKey, '', 'held', authRev, inputId, turnId, false, now);
      if (journal.hasQueuedNonOwner) {
        if (preserveObligations(report.summary, heldDec, undefined, decisionKey)) return;
        clearArtifacts();
        return saveAndUpdate('running', 'idle', report.summary);
      }

      const pauseSingleStep = () => {
        if (openChildren && !journal.hasActiveOrUncertainSteer && !this.hasRuntimeBlockers(journal, c, w.id) && auth?.revokedReason !== 'stop' && auth?.revokedReason !== 'project_stop') { clearArtifacts(); return saveAndUpdate('waiting_children', 'waiting_children', report.summary); }
        clearArtifacts(makeOutcome('single_step_pause', inputId, turnId, latestOwner, report.summary, now, nextText ? {nextStep: nextText} : undefined), heldDec);
        saveAndUpdate('running', 'completed', report.summary);
      };
      if (options?.suppressAutoContinue || this.hasRuntimeBlockers(journal, c, w.id)) {
        if (!journal.hasActiveOrUncertainSteer && preserveObligations(report.summary, heldDec, undefined, decisionKey)) return;
        return pauseSingleStep();
      }
      if (!isContinueAuthValid(auth, {latestOwner, ownerId: finishingOwnerId, rev: finishingAuthRev}) || !nextText) return pauseSingleStep();

      const pauseLimit = (reason: string, limitKind: TaskDispositionOutcome['limitKind'], extra?: {used?: number; limit?: number}, tryPreserve = false) => {
        if (tryPreserve && preserveObligations(reason, heldDec, undefined, decisionKey)) return;
        clearArtifacts(makeOutcome('paused_limit', inputId, turnId, auth.ownerInputId, reason, now, {limitKind, nextStep: nextText, ...extra}), heldDec);
        saveAndUpdate('running', 'completed', reason);
      };

      if (now > auth.deadlineAt) {
        w.continuationAuth = {...auth, revokedAt: now, revokedReason: 'expired'};
        return pauseLimit('Autonomous task continuation deadline expired.', 'deadline');
      }

      const delaySeconds = typeof report.resumeAfterSeconds === 'number' && report.resumeAfterSeconds >= MIN_RESUME_AFTER_SECONDS ? report.resumeAfterSeconds : 0;
      const isScheduled = delaySeconds >= MIN_RESUME_AFTER_SECONDS;
      if (isScheduled && now + delaySeconds * 1000 > auth.deadlineAt) {
        return pauseLimit('Requested scheduled check exceeds the task observation deadline.', 'deadline', undefined, true);
      }

      const keptScheduled = preservedScheduled(decisionKey);
      const budget = this.checkBudget(w, auth, isScheduled ? 'scheduled' : 'immediate', keptScheduled.length);
      if (budget.exhausted) return pauseLimit(budget.reason, budget.limitKind, {used: budget.used, limit: budget.limit}, true);

      const nextId = continuationMessageId(decisionKey);
      const identity = settingsIdentity(c);
      const stopRev = this.runtimeGuards.continuationStopRevision?.(c) ?? null;

      // Branch A: Durable scheduled check.
      if (isScheduled) {
        const keptD = preservedDispatches();
        const reservedFull = keptScheduled.length > 0 && (auth.scheduledUsed + keptScheduled.length >= auth.maxScheduledChecks || (budget.treeLimit > 0 && budget.treeUsed + keptScheduled.length >= budget.treeLimit));
        cancelStale(true);
        if (reservedFull) {
          const merged = buildDisposition(dispatches, pruneDecisions(existingDecisions, heldDec), keptD, keptScheduled);
          if (!keptD.length && merged.scheduled) merged.outcome = scheduledOutcomeFor(merged.scheduled);
          w.taskDisposition = merged;
          saveAndUpdate('running', 'idle', `Pending scheduled check limit reached for this input (${auth.scheduledUsed + keptScheduled.length}/${auth.maxScheduledChecks}).`);
          return;
        }
        const sched: ScheduledTaskDispatch = {
          version: 1, decisionKey, id: nextId, taskId: w.id, ownerInputId: auth.ownerInputId, authRevision: auth.revision,
          sourceInputId: inputId, sourceTurnId: turnId, text: nextText, summary: report.summary,
          resumeAfterSeconds: delaySeconds, resumeAt: now + delaySeconds * 1000, deadlineAt: auth.deadlineAt,
          createdAt: now, stopRevision: stopRev, settingsIdentity: identity,
        };
        const merged = buildDisposition(dispatches, pruneDecisions(existingDecisions, makeDecision(decisionKey, nextId, 'scheduled', auth.revision, inputId, turnId, false, now)), keptD, [...keptScheduled, sched]);
        merged.outcome = scheduledOutcomeFor(merged.scheduled || sched);
        w.taskDisposition = merged;
        saveAndUpdate('running', 'idle', report.summary);
        return;
      }

      // Branch B: Immediate authorized continuation step.
      const immDec = makeDecision(decisionKey, nextId, 'immediate', auth.revision, inputId, turnId, true, now);
      if (this.store.message(nextId)) {
        w.taskDisposition = buildDisposition(dispatches, pruneDecisions(existingDecisions, immDec), allActiveDispatches(w.taskDisposition), allPendingScheduled(w.taskDisposition));
        this.mail.save(w);
        return;
      }
      cancelStale(true, nextId);
      const keptD = preservedDispatches(nextId);
      w.continuationAuth = {...auth, immediateUsed: auth.immediateUsed + 1};
      this.commitAndEnqueueDispatch(
        chatId, w,
        {id: nextId, decisionKey, kind: 'immediate', ownerInputId: auth.ownerInputId, authRevision: auth.revision, sourceInputId: inputId, sourceTurnId: turnId, text: nextText, stopRevision: stopRev, settingsIdentity: identity},
        dispatches + 1, pruneDecisions(existingDecisions, immDec), keptD, keptScheduled, report.summary,
      );
    });
  }

  materializeScheduled(
    chatId: string, opts?: {expectedTaskId?: string; expectedDecisionKey?: string; forceNow?: boolean; now?: number},
  ): MaterializeScheduledResult {
    const now = opts?.now ?? Date.now();
    return this.store.transaction<MaterializeScheduledResult>(() => {
      if (this.mail.stopped || this.runtimeGuards.isHandoverFrozen?.()) {
        return failMat(409, 'FROZEN', 'Scheduler is temporarily frozen for handover; schedule and budget are preserved.');
      }
      let c: Conversation;
      try { c = this.store.get(chatId); } catch { return failMat(404, 'NOT_FOUND', 'Chat not found.'); }
      if (isStoppedLane(c, this.runtimeGuards)) {
        const revoked = this.revokeContinuation(chatId, this.runtimeGuards.isProjectStopped?.(c) ? 'project_stop' : 'stop', {now});
        return failMat(409, 'STOPPED', 'Lane or project stopped by owner; scheduled check cancelled.', revoked);
      }
      if (opts?.expectedTaskId && c.activeTaskId !== opts.expectedTaskId) {
        return failMat(409, 'STALE_CARD', 'Active task in chat changed; stale schedule will not run.');
      }
      if (!c.activeTaskId) return failMat(409, 'NO_TASK', 'No active task in this chat.');
      const w = this.getWork(c.activeTaskId);
      if (!w) return failMat(404, 'NO_TASK', 'Task not found.');
      if (w.origin !== 'chat' || w.conversationId !== chatId || isTerminalWork(w)) {
        return failMat(409, 'TASK_CLOSED', 'Task is already completed or cancelled.');
      }

      const pending = allPendingScheduled(w.taskDisposition);
      const sched = opts?.expectedDecisionKey ? pending.find((s) => s.decisionKey === opts.expectedDecisionKey) : pending[0];
      if (!sched) {
        const existingDec = opts?.expectedDecisionKey ? w.taskDisposition?.decisions?.[opts.expectedDecisionKey] : undefined;
        if (existingDec?.budgetCharged && existingDec.messageId && this.store.message(existingDec.messageId)) {
          return {ok: true, duplicate: true, messageId: existingDec.messageId, changed: false};
        }
        return opts?.expectedDecisionKey && pending.length
          ? failMat(409, 'STALE_SCHEDULE', 'Check schedule is stale; refresh chat state.')
          : failMat(409, 'NO_SCHEDULED_CHECK', 'Scheduled check was already executed or cancelled.');
      }

      const remaining = pending.filter((s) => s.decisionKey !== sched.decisionKey);
      const clearObsolete = (outcome?: TaskDispositionOutcome) => {
        w.taskDisposition = buildDisposition(w.taskDisposition?.dispatches || 0, w.taskDisposition?.decisions, allActiveDispatches(w.taskDisposition), [], outcome);
        this.mail.save(w);
      };
      const abortSched = (code: string, msg: string, outcome?: TaskDispositionOutcome, completeChat = false) => {
        clearObsolete(outcome);
        if (completeChat) this.store.update(chatId, {status: 'completed', error: null});
        return failMat(409, code, msg, true);
      };

      if (w.progressGuard?.blocked) {
        return abortSched('PROGRESS_GUARD', w.progressGuard.blocked, makeOutcome('paused_guard', sched.sourceInputId, sched.sourceTurnId, sched.ownerInputId, w.progressGuard.blocked, now, {nextStep: sched.text}));
      }

      const latestOwner = latestOwnerInstructionId(this.store, chatId, w.id);
      const auth = w.continuationAuth;
      const sourceCurrent = w.messageId === sched.sourceInputId ||
        isSameAuthContinuationBridge(w.messageId ? this.store.message(w.messageId) : undefined, sched.ownerInputId, sched.authRevision, (mid) => this.store.message(mid));
      if (!isContinueAuthValid(auth, {latestOwner, ownerId: sched.ownerInputId, rev: sched.authRevision}) || !sourceCurrent) {
        return abortSched('AUTH_REVOKED', 'Task authorization or context changed; old schedule cancelled.');
      }
      if (sched.settingsIdentity && !sameIdentity(settingsIdentity(c), sched.settingsIdentity)) {
        return abortSched('IDENTITY_CHANGED', 'Engine, profile, or native session changed; old schedule cancelled.');
      }
      if (sched.stopRevision && this.runtimeGuards.continuationStopRevision) {
        const curStopRev = this.runtimeGuards.continuationStopRevision(c);
        if (!curStopRev || curStopRev !== sched.stopRevision) {
          return abortSched('STOP_REVOKED', 'Previous schedule does not resume automatically after Stop.');
        }
      }
      if (now > Math.min(sched.deadlineAt, auth.deadlineAt)) {
        const reason = 'Task observation deadline expired; scheduled check cancelled.';
        w.continuationAuth = {...auth, revokedAt: now, revokedReason: 'expired'};
        return abortSched('DEADLINE_EXPIRED', reason, makeOutcome('paused_limit', sched.sourceInputId, sched.sourceTurnId, sched.ownerInputId, reason, now, {limitKind: 'deadline', nextStep: sched.text}), true);
      }
      if (!opts?.forceNow && now < sched.resumeAt) return failMat(200, 'NOT_DUE', 'Scheduled check is not due yet.', false);

      const journal = this.inspectJournal(chatId);
      if (
        ['running', 'reconciling', 'failed', 'waiting_quota', 'retry_wait'].includes(c.status) ||
        this.runtimeGuards.isConversationBusy?.(chatId) || hasUnknownTaskDispatch(w.taskDisposition) ||
        journal.hasQueuedDirectOwner || journal.hasQueuedNonOwner || journal.hasQueuedTaskDispatch ||
        this.hasRuntimeBlockers(journal, c, w.id)
      ) {
        return failMat(409, 'LANE_BUSY', 'Lane is busy, awaiting reconciliation, or has an active queue.', false);
      }

      const dec = makeDecision(sched.decisionKey, sched.id, 'scheduled', auth.revision, sched.sourceInputId, sched.sourceTurnId, true, now);
      if (this.store.message(sched.id)) {
        w.taskDisposition = buildDisposition(w.taskDisposition?.dispatches || 0, pruneDecisions(w.taskDisposition?.decisions, dec), allActiveDispatches(w.taskDisposition), remaining);
        this.mail.save(w);
        return {ok: true, duplicate: true, messageId: sched.id, changed: true};
      }

      const budget = this.checkBudget(w, auth, 'scheduled', 0);
      if (budget.exhausted) {
        return abortSched('BUDGET_EXHAUSTED', budget.reason, makeOutcome('paused_limit', sched.sourceInputId, sched.sourceTurnId, sched.ownerInputId, budget.reason, now, {limitKind: budget.limitKind, used: budget.used, limit: budget.limit, nextStep: sched.text}), true);
      }

      w.continuationAuth = {...auth, scheduledUsed: auth.scheduledUsed + 1};
      this.commitAndEnqueueDispatch(
        chatId, w,
        {id: sched.id, decisionKey: sched.decisionKey, kind: 'scheduled', ownerInputId: sched.ownerInputId, authRevision: sched.authRevision, sourceInputId: sched.sourceInputId, sourceTurnId: sched.sourceTurnId, text: sched.text, stopRevision: sched.stopRevision, settingsIdentity: sched.settingsIdentity},
        (w.taskDisposition?.dispatches || 0) + 1, pruneDecisions(w.taskDisposition?.decisions, dec), [], remaining,
      );
      return {ok: true, duplicate: false, messageId: sched.id, changed: true};
    });
  }

  tick(now = Date.now()): string[] {
    if (this.mail.stopped || this.runtimeGuards.isHandoverFrozen?.()) return [];
    const rows = this.store.db.prepare(
      `SELECT id, json_extract(data,'$.conversationId') AS cid FROM workspace_work WHERE status NOT IN ('completed','cancelled') AND json_extract(data,'$.origin')='chat' AND (json_extract(data,'$.taskDisposition.scheduled') IS NOT NULL OR json_extract(data,'$.taskDisposition.scheduledQueue') IS NOT NULL)`,
    ).all() as Array<{id: string; cid: string | null}>;
    if (!rows.length) return [];
    const changed: string[] = [];
    for (const r of rows) {
      if (!r.cid) continue;
      let c: Conversation;
      try { c = this.store.get(r.cid); } catch { continue; }
      if (c.activeTaskId !== r.id) continue;
      const w = this.getWork(c.activeTaskId);
      if (!w || w.origin !== 'chat' || w.conversationId !== c.id || !allPendingScheduled(w.taskDisposition).length) continue;
      if (this.materializeScheduled(c.id, {now}).changed) changed.push(c.id);
    }
    return changed;
  }
}
