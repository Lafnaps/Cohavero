import type {AutoDispatchReceipt} from './harness-workflow/manual-work.ts';
import {isProjectStoppedInDb} from './owner-stop-store.ts';
import {manualParentWake} from './manual-parent-wake.ts';
import type {Store} from './store.ts';
import type {Conversation, EntitySpec, Message, WaitReportBinding} from './types.ts';
import type {TaskLimits} from './task-limits.ts';
import type {TaskDisposition, OwnerScope, TaskContinuationAuth, PlanProvenance} from './task-disposition.ts';
import {
  readWorkDirectory,
  readWorkEntity,
  resolveWorkAddress,
  formatWorkLabel,
  readWorkReceipt,
  readWork,
  readActiveWorks,
  readActiveWorksForConversation,
  readBlockingIncomingWorks,
  listWorks,
  readWorkLimits,
  readWorkUsage,
  readWorkUsageBatch,
  readWorkChildren,
  readWorkExecution,
  readCurrentWork,
} from './workflow/workspace-mail-reads.ts';
import {
  MAX_WORK_RESOLUTION_CHARS,
  UNSTARTED_STOP_REQUEUE_REASON,
  ensureWorkspaceMailSchema,
  queryDependentWaitingChildConversations,
  readWorkRowId,
  runMailTransaction,
  saveWorkRow,
  syncWorkspaceEntities,
  updateAttemptRow,
} from './workflow/mail-store.ts';
import {
  attachAutoDispatchWork,
  findBlockingIncomingWorkForLane,
  formatWorkEnvelope,
  pendingDispatchableWorks,
  requeueUnstartedDispatchedWork,
  submitWork,
  workBlocksRecipient,
  type AutoDispatchMeta,
  type SubmitWorkInput,
} from './workflow/mail-dispatch.ts';
import {
  canCloseStaleRunningWork,
  cancelDispatchedQueuedWork,
  cancelUncertainWorkInTransaction,
  cancelWorkForOwnerOverride,
  cancelWorkInTransaction,
  cancelWorkTree,
  finishWorkTurn,
  markWorkStarted,
  recordWorkReport,
  recoverWorksOnStartup,
  resumeWorkForOwner,
  unblockWaitingParents,
  type WorkTurnFailureMeta,
} from './workflow/mail-lifecycle.ts';

export {MAX_WORK_RESOLUTION_CHARS, UNSTARTED_STOP_REQUEUE_REASON};

export type WorkState =
  | 'queued'
  | 'dispatched'
  | 'running'
  | 'waiting_children'
  | 'waiting_owner'
  | 'completed'
  | 'cancelled'
  | 'uncertain';

export interface Address {
  id: string;
  project: string;
  entity: string;
  title?: string;
  charter: string;
  present: boolean;
  aliases: string[];
  declared: boolean;
}

export type WorkFailureKind = 'cyberPolicy' | 'thirdPartyQuota' | 'geminiApiError';

export interface WorkFailureDetail {
  code?: string;
  summary?: string;
  resetIn?: string;
  resetAt?: number;
}

export interface Work {
  ownerResolutions?: import('./types.ts').OwnerResolution[];
  autoDispatch?: AutoDispatchReceipt;
  ownerScope?: OwnerScope;
  taskDisposition?: TaskDisposition;
  continuationAuth?: TaskContinuationAuth;
  planProvenance?: PlanProvenance;
  targetBinding?: unknown;
  limits?: TaskLimits;
  failureKind?: WorkFailureKind;
  hadExternalToolCalls?: boolean;
  failureDetail?: WorkFailureDetail;
  progressGuard?: {
    execution: string;
    signature: string;
    repeated: number;
    failures: number;
    blocked?: string;
    structuralSignature?: string;
    structuralRepeated?: number;
  };
  stages?: Array<{
    id: string;
    title: string;
    status: string;
    summary?: string;
    startedAt: number;
    completedAt?: number;
    startMessageId?: string;
    endMessageId?: string;
    branch?: string;
    turnIds?: string[];
  }>;
  origin?: 'chat';
  obligationId?: string;
  explicitObligation?: boolean;
  obligationSelectionMode?: 'auto' | 'explicit';
  title?: string;
  ownerTitle?: boolean;
  ownerGoal?: boolean;
  plan?: {step: string; status: 'pending' | 'in_progress' | 'completed'; startedAt?: number; completedAt?: number}[];
  checks?: {text: string; status: 'passed' | 'failed' | 'not_run'}[];
  id: string;
  key: string;
  fingerprint: string;
  from: string;
  to: string;
  kind: 'task' | 'note' | 'reply';
  text: string;
  attachments: string[];
  parent: string | null;
  replyTo: string | null;
  causedBy?: string;
  root: string;
  depth: number;
  status: WorkState;
  reason: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  originMessageId?: string;
  conversationId?: string;
  messageId?: string;
  result?: string;
  resultAttachments?: string[];
  reportError?: {messageId: string; reason: string};
  blockedChildNotices?: Record<string, string>;
  completedChildNotices?: Record<string, string>;
  parentWakePending?: import('./manual-parent-wake.ts').ParentWakePending;
  report?: WaitReportBinding & {
    ownerAction?: {request: string; blockedStep: string};
    status: 'completed' | 'continue' | 'waiting_owner' | 'waiting_children';
    summary: string;
    nextStep: string;
    resumeAfterSeconds?: number;
    progressCursor?: string;
    messageId: string;
    attachments: string[];
  };
}

/**
 * Local single-writer journal facade for inter-lane work orchestration.
 * Delegates storage (`workflow/mail-store`), dispatch (`workflow/mail-dispatch`),
 * lifecycle (`workflow/mail-lifecycle`), and read projections (`workflow/workspace-mail-reads`).
 */
export class WorkspaceMail {
  busy = false;
  stopped = false;
  registryError = '';
  cursor = '';
  onWorkChanged?: (conversationIds: string[]) => void;
  private workListeners = new Set<(conversationIds: string[], workId?: string) => void>();
  private parentWakeAdmission?: (c: Conversation, source: Message, returnInput?: Message) => boolean;
  private conversationBusyCheck?: (conversationId: string) => boolean;

  constructor(readonly store: Store) {
    ensureWorkspaceMailSchema(store);
    store.parentWakeAdmission = (m) => {
      try {
        return !!m.parentWake && !!m.taskId && !!this.parentWake(this.get(m.taskId), m);
      } catch {
        return false;
      }
    };
  }

  addWorkChangeListener(listener: (conversationIds: string[], workId?: string) => void): () => void {
    this.workListeners.add(listener);
    return () => {
      this.workListeners.delete(listener);
    };
  }

  completedWorkSource(w: Work, m: Message | null | undefined): m is Message {
    if (
      w.origin === 'chat' ||
      !m ||
      m.workId !== w.id ||
      m.taskId ||
      m.conversationId !== w.conversationId ||
      m.status !== 'completed' ||
      m.completionPending !== false ||
      !m.nativeTurnId ||
      w.reportError ||
      w.progressGuard?.blocked
    )
      return false;
    const row = this.store.db.prepare('SELECT data FROM workspace_attempts WHERE id=? AND work_id=?').get(m.id, w.id) as any;
    const receipt = row ? JSON.parse(row.data) : null;
    return receipt?.id === m.id && receipt.workId === w.id && receipt.conversationId === m.conversationId && receipt.status === 'completed';
  }

  blocksRecipient(w: Work): boolean {
    return workBlocksRecipient(w);
  }

  directory(): Address[] {
    return readWorkDirectory(this.store);
  }
  entity(id: string): Address {
    return readWorkEntity(this.store, id);
  }
  resolve(value: string, project?: string): Address {
    return resolveWorkAddress(this.store, value, project);
  }

  sync(specs: EntitySpec[]): void {
    try {
      syncWorkspaceEntities(this, specs);
      this.registryError = '';
    } catch (e: any) {
      this.registryError = e.message;
      throw e;
    }
  }

  label(id: string) {
    return formatWorkLabel(this.store, id);
  }
  receipt(from: string, key: string): Work | null {
    return readWorkReceipt(this.store, from, key);
  }
  get(id: string): Work {
    return readWork(this.store, id);
  }
  activeWorks(): Work[] {
    return readActiveWorks(this.store);
  }
  activeWorksForConversation(conversationId: string): Work[] {
    return readActiveWorksForConversation(this.store, conversationId);
  }
  blockingIncomingWorks(conversationId: string): Work[] {
    return readBlockingIncomingWorks(this.store, conversationId);
  }
  blockingIncomingWorkForLane(
    lane: {id: string; project?: string; entity?: string; entityId?: string},
  ): Work | undefined {
    return findBlockingIncomingWorkForLane(this, lane);
  }
  list(entityId?: string): Work[] {
    return listWorks(this.store, entityId);
  }

  notifyWorkChanged(
    w: Pick<Work, 'origin' | 'from' | 'conversationId' | 'parent' | 'autoDispatch'> & {
      id?: string;
      root?: string;
    },
    extraChatIds?: Iterable<string>,
  ) {
    if (!this.onWorkChanged && !this.workListeners.size) return;
    const ids = new Set<string>();
    const collect = (node: Pick<Work, 'origin' | 'from' | 'conversationId' | 'autoDispatch'>) => {
      if (node.conversationId) ids.add(node.conversationId);
      if (node.origin === 'chat' && typeof node.from === 'string' && node.from.startsWith('chat:')) {
        ids.add(node.from.slice(5));
      }
      if (node.autoDispatch?.ownerConversationId) ids.add(node.autoDispatch.ownerConversationId);
    };
    collect(w);
    if (extraChatIds) {
      for (const cid of extraChatIds) if (cid) ids.add(cid);
    }
    const seen = new Set<string>(w.id ? [w.id] : []);
    let curId: string | null | undefined = w.parent;
    while (curId && !seen.has(curId)) {
      seen.add(curId);
      try {
        const ancestor = this.get(curId);
        collect(ancestor);
        curId = ancestor.parent;
      } catch {
        break;
      }
    }
    if (w.root && !seen.has(w.root)) {
      try {
        collect(this.get(w.root));
      } catch {}
    }
    const affected = [...ids];
    const workId = w.id;
    if (!affected.length && !workId) return;
    this.store.afterCommit(() => {
      if (affected.length) this.onWorkChanged?.(affected);
      for (const listener of this.workListeners) {
        try {
          listener(affected, workId);
        } catch {}
      }
    });
  }

  save(w: Work): Work {
    return saveWorkRow(this, w);
  }
  limits(w: Work): TaskLimits {
    return readWorkLimits(this.store, w);
  }
  usage(w: Work) {
    return readWorkUsage(this.store, w);
  }
  usageBatch(works: readonly Work[]): ReturnType<WorkspaceMail['usage']>[] {
    return readWorkUsageBatch(this.store, works);
  }
  children(id: string): Work[] {
    return readWorkChildren(this.store, id);
  }
  execution(w: Work) {
    return readWorkExecution(this.store, w);
  }
  current(conversationId: string): Work | undefined {
    return readCurrentWork(this.store, conversationId);
  }
  workRowId(id: string): number {
    return readWorkRowId(this.store, id);
  }

  submit(
    from: string,
    input: SubmitWorkInput,
    _bindTarget?: unknown,
    reservedId?: string,
  ): {work: Work; duplicate: boolean} {
    return submitWork(this, from, input, reservedId);
  }

  envelope(w: Work): string {
    return formatWorkEnvelope(this, w);
  }

  canCloseStaleRunning(w: Work, isConversationRuntimeBusy?: (conversationId: string) => boolean): boolean {
    return canCloseStaleRunningWork(this, w, isConversationRuntimeBusy);
  }

  attachAutoDispatch(
    id: string,
    conversationId: string,
    beforeAttach: () => void,
    meta: AutoDispatchMeta,
  ): string | null {
    return attachAutoDispatchWork(this, id, conversationId, beforeAttach, meta);
  }

  requeueUnstartedDispatched(workId: string, messageId: string): boolean {
    return requeueUnstartedDispatchedWork(this, workId, messageId);
  }

  started(m: Message): void {
    markWorkStarted(this, m);
  }

  attempt(id: string, changes: any): void {
    updateAttemptRow(this.store, id, changes);
  }

  report(conversationId: string, input: any) {
    return recordWorkReport(this, conversationId, input);
  }

  finished(m: Message, status: string, failureMeta?: WorkTurnFailureMeta): void {
    finishWorkTurn(this, m, status, failureMeta);
  }

  setParentWakeAdmission(check: (c: Conversation, source: Message, returnInput?: Message) => boolean) {
    this.parentWakeAdmission = check;
  }
  setConversationBusyCheck(check: (conversationId: string) => boolean) {
    this.conversationBusyCheck = check;
  }
  isConversationBusy(conversationId: string): boolean {
    return this.conversationBusyCheck?.(conversationId) === true;
  }
  parentWakeRuntimeAllowed(c: Conversation, source: Message, returnInput?: Message): boolean {
    return this.parentWakeAdmission?.(c, source, returnInput) === true;
  }
  parentWake(p: Work, queued?: Message) {
    return manualParentWake(this.store, this, p, queued);
  }

  unblockParents(): void {
    unblockWaitingParents(this);
  }

  cancel(id: string, options?: {reason?: string; assertConversationInactive?: (conversationId: string, work?: Work) => void}): Work {
    return runMailTransaction(this.store, () => {
      const w = cancelWorkInTransaction(this, id, options?.reason, options?.assertConversationInactive);
      this.unblockParents();
      return w;
    });
  }

  cancelTree(id: string, options?: Parameters<typeof cancelWorkTree>[2]): ReturnType<typeof cancelWorkTree> {
    return cancelWorkTree(this, id, options);
  }

  cancelDispatchedQueued(
    id: string,
    expectedConversationId: string,
    expectedMessageId: string,
    options?: Parameters<typeof cancelDispatchedQueuedWork>[4],
  ): ReturnType<typeof cancelDispatchedQueuedWork> {
    return cancelDispatchedQueuedWork(this, id, expectedConversationId, expectedMessageId, options);
  }

  cancelUncertainInTransaction(id: string, expectedConversationId: string): Work {
    return cancelUncertainWorkInTransaction(this, id, expectedConversationId);
  }

  cancelForOwnerOverride(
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
    return cancelWorkForOwnerOverride(this, id, expectedConversationId, options);
  }

  resume(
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
    return resumeWorkForOwner(this, id, resolution, expected, options);
  }

  pending(): Work[] {
    return pendingDispatchableWorks(this);
  }

  recover(): void {
    recoverWorksOnStartup(this);
  }

  dependentWaitingChildConversations(parentConversationIds: string[]): string[] {
    return queryDependentWaitingChildConversations(this.store, parentConversationIds);
  }

  projectMode(project: string): 'auto' | 'paused' {
    return isProjectStoppedInDb(this.store.db, project) ? 'paused' : 'auto';
  }
}
