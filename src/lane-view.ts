import type {Conversation} from './types.ts';
import type {CurrentSessionObservation} from './current-session.ts';
import type {Work, WorkFailureDetail, WorkFailureKind} from './workspace-mail.ts';
import type {GeminiApiErrorKind} from './gemini-api-error.ts';

function messageTurnIdentity(m: any): string {
  if (typeof m?.adapterTurnId === 'string' && m.adapterTurnId.length > 0) return m.adapterTurnId;
  if (typeof m?.nativeTurnId === 'string' && m.nativeTurnId.length > 0) return m.nativeTurnId;
  return '';
}

/**
 * Shared pure predicate for persisted empty/whitespace-only Gemini end_turn outcomes.
 * Used identically by Primary (ui/main.tsx) and Split (ui/split-pane.tsx) without creating empty assistant cards.
 * Handles both internal Store rows (nativeTurnId) and public HTTP JSON rows serialized via publicTurnReplacer (adapterTurnId).
 */
export function isEmptyFinalTurnMessage(m: any, allMessages: readonly any[]): boolean {
  const turnId = messageTurnIdentity(m);
  if (
    !m ||
    m.role === 'assistant' ||
    m.status !== 'completed' ||
    m.emptyFinalResponse !== true ||
    !turnId
  ) {
    return false;
  }
  const hasAuthoritativeFinal = allMessages.some(
    (x) =>
      x &&
      x.role === 'assistant' &&
      x.status === 'completed' &&
      typeof x.id === 'string' &&
      x.id.startsWith('native-') &&
      !x.publicationBinding &&
      x.purpose !== 'workspace_result' &&
      x.authorKind !== 'child' &&
      !x.turnProgress &&
      messageTurnIdentity(x) === turnId &&
      typeof x.text === 'string' &&
      x.text.trim().length > 0,
  );
  return !hasAuthoritativeFinal;
}

export type LaneRunState =
  | 'idle'
  | 'running'
  | 'waiting_input'
  | 'waiting_children'
  | 'needs_check';

export type LaneContinuationMode = 'step' | 'until_done';

export type LaneLabelCode =
  | 'historical'
  | 'external_terminal'
  | 'stopping'
  | 'running'
  | 'stopped_needs_check'
  | 'needs_reconcile'
  | 'error_needs_check'
  | 'needs_check'
  | 'stopped_waiting_input'
  | 'waiting_you'
  | 'stopped_waiting_external'
  | 'waiting_external'
  | 'waiting_peer_entity'
  | 'incoming_decision_needed'
  | 'assignment_paused'
  | 'waiting_reports_count'
  | 'waiting_colleagues'
  | 'project_paused'
  | 'stopped'
  | 'waiting_quota'
  | 'waiting_retry'
  | 'auth_required'
  | 'host_unavailable'
  | 'phase_starting'
  | 'phase_sending'
  | 'phase_awaiting_ack'
  | 'phase_accepted'
  | 'task_wait_scheduled'
  | 'task_wait_paused_guard'
  | 'task_wait_paused_limit'
  | 'task_wait_single_step_pause'
  | 'task_wait_missing_report'
  | 'task_wait_gemini_error'
  | 'task_wait_third_party_quota'
  | 'unstarted'
  | 'ready';

export type LanePillCode =
  | LaneLabelCode
  | 'waiting_colleagues_count'
  | 'needs_reconcile_short';

export interface LaneRunOrigin {
  kind: 'owner' | 'colleague';
  depth: number;
  workId?: string;
  fromEntity?: string;
  fromProject?: string;
  fromConversationId?: string | null;
  rootConversationId?: string | null;
}

export interface LaneWaitingPeer {
  workId: string;
  entityId: string;
  entity: string;
  project: string;
  projectName?: string;
  duplicateEntity?: boolean;
  conversationId: string | null;
  status: 'queued' | 'dispatched' | 'running' | 'waiting_children' | 'waiting_owner' | 'uncertain';
  executionStatus: string | null;
  waitFor?: 'owner' | 'external';
  reason: string;
}

export interface BlockingIncomingWorkOverrideActions {
  canResume: boolean;
  canCancel: boolean;
  canCancelAndSend: boolean;
  resumeReason?: string;
  cancelReason?: string;
  cancelAndSendReason?: string;
}

export interface BlockingIncomingWorkView {
  id: string;
  status: 'waiting_owner' | 'uncertain';
  fromEntity: string;
  fromConversationId: string | null;
  parentWorkId: string | null;
  parentStatus: string | null;
  parentOwned: boolean;
  reason: string;
  updatedAt: number;
  key: string;
  root: string;
  reportStatus: string;
  reportMessageId: string;
  nextStep: string;
  /** Structured failure classification when an incoming work was halted by a known provider error (e.g. OpenAI cyberPolicy, Gemini third-party quota, or Gemini API error). */
  failureKind?: WorkFailureKind;
  /** Structured details for known provider failures (error code/summary and optional quota reset info). */
  failureDetail?: WorkFailureDetail;
  /** Whether any external/side-effect tool executed before the failure (false = aborted before any external command). */
  hadExternalToolCalls?: boolean;
  /** Server-authoritative override permissions so the UI never duplicates Stop/uncertain/reconciling logic. */
  overrideActions?: BlockingIncomingWorkOverrideActions;
}

export interface BlockedChildDecisionView extends Pick<BlockingIncomingWorkView,
  'updatedAt' | 'key' | 'root' | 'reportStatus' | 'reportMessageId' | 'nextStep'> {
  workId: string;
  conversationId: string | null;
  targetEntity: string;
  targetProject: string;
  targetProjectName?: string;
  summary: string;
  overrideActions: BlockingIncomingWorkOverrideActions;
}

export interface OwnerReconcileConfirmView {
  allowed: boolean;
  messageIds: string[];
  detail?: string;
  reconcileAttempted: boolean;
}

export interface LaneDelegation {
  runOrigin?: LaneRunOrigin;
  waitingOn?: {
    taskId: string;
    completed: number;
    active: number;
    total: number;
    unknown: number;
    lanes: LaneWaitingPeer[];
  };
}

export type TaskWaitKind =
  | 'owner_decision'
  | 'external'
  | 'scheduled'
  | 'paused_limit'
  | 'paused_guard'
  | 'single_step_pause'
  | 'missing_report';

export interface TaskWaitView {
  version: 1;
  kind: TaskWaitKind;
  taskId: string;
  label: string;
  reason: string;
  isApiError?: boolean;
  apiError?: {
    code: string;
    summary: string;
    kind?: GeminiApiErrorKind;
    resetIn?: string;
    resetAt?: number;
  };
  nextStep?: string;
  resumeAt?: string;
  resumeAfterSeconds?: number;
  decisionKey?: string;
  unfinishedSteps?: number;
  limitKind?: 'immediate' | 'scheduled' | 'tree' | 'deadline';
  used?: number;
  limit?: number;
  canRunNow?: boolean;
  canContinue?: boolean;
}

export function projectTaskWait(
  chat: Pick<Conversation, 'id' | 'status' | 'activeTaskId' | 'error' | 'ownerAttentionReport'> | undefined,
  activeTask: Work | undefined,
): TaskWaitView | undefined {
  if (
    !chat ||
    !activeTask ||
    activeTask.origin !== 'chat' ||
    activeTask.conversationId !== chat.id ||
    chat.activeTaskId !== activeTask.id ||
    ['completed', 'cancelled'].includes(activeTask.status)
  ) {
    return undefined;
  }

  const sched = activeTask.taskDisposition?.scheduled;
  if (sched && sched.taskId === activeTask.id) {
    return {
      version: 1,
      kind: 'scheduled',
      taskId: activeTask.id,
      label: 'Check scheduled',
      reason: sched.summary || activeTask.reason || 'Waiting for scheduled task check.',
      ...(sched.text ? {nextStep: sched.text} : {}),
      resumeAt: new Date(sched.resumeAt).toISOString(),
      resumeAfterSeconds: sched.resumeAfterSeconds,
      decisionKey: sched.decisionKey,
      canRunNow: true,
    };
  }

  const outcome = activeTask.taskDisposition?.outcome;
  if (outcome && (!activeTask.messageId || outcome.inputId === activeTask.messageId)) {
    if (outcome.kind === 'paused_guard') {
      return {
        version: 1,
        kind: 'paused_guard',
        taskId: activeTask.id,
        label: 'Check progress',
        reason: outcome.reason || activeTask.reason || 'Automatic continuation stopped by the progress safeguard.',
        ...(outcome.nextStep ? {nextStep: outcome.nextStep} : {}),
        canContinue: true,
      };
    }
    if (outcome.kind === 'paused_limit') {
      return {
        version: 1,
        kind: 'paused_limit',
        taskId: activeTask.id,
        label: 'Paused · automatic step limit',
        reason: outcome.reason || activeTask.reason || 'Automatic continuation limit reached.',
        ...(outcome.nextStep ? {nextStep: outcome.nextStep} : {}),
        ...(outcome.limitKind ? {limitKind: outcome.limitKind} : {}),
        ...(typeof outcome.used === 'number' ? {used: outcome.used} : {}),
        ...(typeof outcome.limit === 'number' ? {limit: outcome.limit} : {}),
        canContinue: true,
      };
    }
    if (outcome.kind === 'single_step_pause') {
      return {
        version: 1,
        kind: 'single_step_pause',
        taskId: activeTask.id,
        label: 'Step complete · next step ready',
        reason: outcome.reason || activeTask.reason || 'The agent finished the step and proposed a continuation.',
        ...(outcome.nextStep ? {nextStep: outcome.nextStep} : {}),
        canContinue: true,
      };
    }
    if (outcome.kind === 'missing_report') {
      const isThirdPartyQuota =
        outcome.apiError?.kind === 'third_party_quota' ||
        outcome.apiError?.code === 'THIRD_PARTY_QUOTA';
      return {
        version: 1,
        kind: 'missing_report',
        taskId: activeTask.id,
        label: outcome.apiError
          ? isThirdPartyQuota
            ? 'Third-party model limit'
            : 'Gemini API error'
          : 'Turn ended without a report',
        ...(outcome.apiError
          ? {
              isApiError: true,
              apiError: {
                code: outcome.apiError.code,
                summary: outcome.apiError.summary,
                ...(outcome.apiError.kind ? {kind: outcome.apiError.kind} : {}),
                ...(outcome.apiError.resetIn ? {resetIn: outcome.apiError.resetIn} : {}),
                ...(typeof outcome.apiError.resetAt === 'number' &&
                Number.isFinite(outcome.apiError.resetAt)
                  ? {resetAt: outcome.apiError.resetAt}
                  : {}),
              },
            }
          : {}),
        reason: outcome.reason || 'The turn ended without report_task while the task plan is still open.',
        ...(typeof outcome.unfinishedSteps === 'number' && outcome.unfinishedSteps > 0
          ? {unfinishedSteps: outcome.unfinishedSteps}
          : {}),
        canContinue: true,
      };
    }
  }

  if (
    activeTask.status === 'waiting_owner' &&
    activeTask.report?.status === 'waiting_owner' &&
    (!activeTask.messageId || activeTask.report.messageId === activeTask.messageId)
  ) {
    if (activeTask.report.waitFor === 'external') {
      return {
        version: 1,
        kind: 'external',
        taskId: activeTask.id,
        label: 'Waiting for external event',
        reason: activeTask.report.summary || activeTask.reason || 'Waiting for an external event to finish.',
      };
    }
    return {
      version: 1,
      kind: 'owner_decision',
      taskId: activeTask.id,
      label: 'Waiting for you',
      reason: activeTask.report.summary || activeTask.reason || 'The agent is waiting for your reply or decision.',
    };
  }

  // Compatibility: saved chat stuck in status='waiting_owner' solely because
  // old autoContinue was false on report.status='continue' (no error, no ownerAttentionReport).
  if (
    activeTask.report?.status === 'continue' &&
    (!activeTask.messageId || activeTask.report.messageId === activeTask.messageId) &&
    chat.status === 'waiting_owner' &&
    !chat.ownerAttentionReport &&
    !chat.error
  ) {
    return {
      version: 1,
      kind: 'single_step_pause',
      taskId: activeTask.id,
      label: 'Step complete · next step ready',
      reason: activeTask.report.summary || activeTask.reason || 'The agent finished the step and proposed a continuation.',
      ...(activeTask.report.nextStep ? {nextStep: activeTask.report.nextStep} : {}),
      canContinue: true,
    };
  }

  return undefined;
}

export interface LaneView {
  version: 1;
  runState: LaneRunState;
  /** Unified owner pause flag (single source of truth across laneStop / projectStop / paused_by_owner / legacy pause). */
  paused: boolean;
  pauseScope: 'lane' | 'project' | 'legacy' | null;
  externalTerminal: boolean;
  historical: boolean;
  /** Human-facing continuation mode: 'step' | 'until_done'. */
  mode: LaneContinuationMode;
  /** Semantic status code for client-side localization without per-locale server caches. */
  labelCode?: LaneLabelCode;
  /** Semantic compact header pill code. */
  pillCode?: LanePillCode;
  /** Optional typed interpolation params for labelCode / pillCode. */
  labelParams?: Record<string, string | number>;
  /** Unified short English label for tree, header, and status dialog. */
  label: string;
  /** Authoritative compact header pill label in English. */
  pillLabel?: string;
  /** Concise human reason (empty in normal idle/running states). */
  reason: string;
  /** True when explicit Stop was requested while a turn is still finishing. */
  stopping: boolean;
  /** Actionable blockers only (excludes global manual-mode DISPATCHER_STOPPED and redundant BUSY while running). */
  blockers: Array<{code: string; title: string; reason: string; targetId: string}>;
  /** Children progress when waiting_children (strictly matched to current activeTaskId). */
  childrenProgress?: {completed: number; active: number; total: number; unknown: number};
  /** Read-only delegation context: who started this turn (owner vs colleague) and which active peer lanes are awaited. */
  delegation?: LaneDelegation;
  /** Versioned task-level wait/pause/schedule projection separated from executor runtime status. */
  taskWait?: TaskWaitView;
  /** Read-only metadata for an incoming colleague work currently holding ordinary POST /messages. */
  blockingIncomingWork?: BlockingIncomingWorkView;
  blockedChildDecisions?: BlockedChildDecisionView[];
  /** Server-authoritative owner reconcile confirmation metadata after a stopped reconcile on an owner turn. */
  ownerReconcileConfirm?: OwnerReconcileConfirmView;
  ownerRequired: boolean;
  ownerDetail?: string;
  /** True when engine/model switch is currently allowed for this conversation. */
  canSwitchEngine: boolean;
  switchEngineReason?: string;
}

const UNKNOWN_CODES = new Set([
  'RESULT_UNKNOWN',
  'APPLICATION_UNKNOWN',
  'AVAILABILITY_UNKNOWN',
  'LEGACY_PAUSE_UNKNOWN',
  'LEGACY_PROJECT_PAUSE_UNKNOWN',
]);

/**
 * Single server-side read projection for tree, header, status dialog, and composer.
 * Never grants action authority; server capabilities, controlRevision, and guards remain authoritative.
 */
export function projectLaneView(
  observation: Pick<CurrentSessionObservation, 'identity' | 'execution' | 'policy' | 'attention'>,
  chat?: Pick<
    Conversation,
    'id' | 'status' | 'autoContinue' | 'agentLaneBinding' | 'executionHostId' | 'ownerStop' | 'activeTaskId' | 'error'
  >,
  delegationInput?: LaneDelegation,
  options?: {
    unstarted?: boolean;
    taskWait?: TaskWaitView;
    continuationMode?: LaneContinuationMode;
    blockingIncomingWork?: BlockingIncomingWorkView;
    blockedChildDecisions?: BlockedChildDecisionView[];
    ownerReconcileConfirm?: OwnerReconcileConfirmView;
  },
): LaneView {
  const {identity, execution, policy, attention} = observation;
  const control = policy.control;
  const rawBlockers = Array.isArray(policy.blockers) ? policy.blockers : [];
  const allControls = [control, ...rawBlockers].filter(Boolean);

  const historical = !!chat?.id && identity.conversationId !== chat.id;
  const externalTerminal = execution.kind === 'external_run';
  const taskWait = !historical && !externalTerminal ? options?.taskWait : undefined;
  const blockingIncomingWork = !historical && !externalTerminal ? options?.blockingIncomingWork : undefined;
  const ownerReconcileConfirm = !historical && !externalTerminal ? options?.ownerReconcileConfirm : undefined;
  const mode: LaneContinuationMode =
    options?.continuationMode ??
    ((typeof chat?.autoContinue === 'boolean' ? chat.autoContinue : control.autoContinue) === true
      ? 'until_done'
      : 'step');

  const isRunning = execution.state === 'running';
  const laneStop = allControls.some((b) => b.code === 'OWNER_LANE_STOP') || chat?.ownerStop?.stopped === true;
  const projectStop = allControls.some((b) => b.code === 'OWNER_PROJECT_STOP');
  const legacyPause =
    allControls.some((b) => ['LEGACY_PAUSE_UNKNOWN', 'LEGACY_PROJECT_PAUSE_UNKNOWN'].includes(b.code)) ||
    chat?.status === 'paused_by_owner';
  const paused = laneStop || projectStop || legacyPause;
  const pauseScope: LaneView['pauseScope'] = projectStop ? 'project' : laneStop ? 'lane' : legacyPause ? 'legacy' : null;
  const explicitOwnerStop = laneStop || projectStop;

  const isUnknown =
    execution.state === 'unknown' ||
    control.state === 'unknown' ||
    allControls.some((b) => UNKNOWN_CODES.has(b.code));

  const parentOwnedIncomingWait =
    blockingIncomingWork?.status === 'waiting_owner' && blockingIncomingWork.parentOwned === true;
  const blockers = rawBlockers
    .filter((b) => {
      if (!b?.code) return false;
      if (b.code === 'DISPATCHER_STOPPED') return false;
      if (b.code === 'BUSY' && isRunning) return false;
      // When a child lane is calmly held by a colleague work whose owner decision is owned by
      // the active parent, avoid showing an internal TASK_BLOCKED safeguard card.
      if (b.code === 'TASK_BLOCKED' && parentOwnedIncomingWait) return false;
      return true;
    })
    .map((b) => ({code: b.code, title: b.title, reason: b.reason, targetId: b.targetId}));

  const isExternalWait = attention?.waitKind === 'external' || taskWait?.kind === 'external';
  const chatError = typeof chat?.error === 'string' ? chat.error.trim() : '';
  const isLegacyContinuePause =
    taskWait?.kind === 'single_step_pause' &&
    chat?.status === 'waiting_owner' &&
    !chatError &&
    attention?.ownerAction !== 'required';
  const ownerRequired =
    !isExternalWait &&
    !isLegacyContinuePause &&
    (attention?.ownerAction === 'required' || chat?.status === 'waiting_owner');
  const ownerDetail = ownerRequired
    ? (taskWait?.kind === 'owner_decision' ? taskWait.reason : '') ||
      attention?.reason ||
      (chat?.status === 'waiting_owner' && chatError ? chatError : '') ||
      'Owner reply required.'
    : undefined;

  // Strictly match children progress to active task ID (fail closed).
  const activeTaskId = chat?.activeTaskId || policy.task?.activeTaskId || null;
  const wf = attention?.waitingFor;
  const activeWaitingOn =
    !historical && !externalTerminal && delegationInput?.waitingOn && delegationInput.waitingOn.active > 0
      ? delegationInput.waitingOn
      : undefined;
  const childrenProgress =
    wf?.summary && wf.taskId && activeTaskId && wf.taskId === activeTaskId
      ? {
          completed: Number(wf.summary.completedCount || 0),
          active: Number(wf.summary.activeCount || 0),
          total: Number(wf.summary.totalCount || 0),
          unknown: Number(wf.summary.unknownCount || 0),
        }
      : activeWaitingOn
        ? {
            completed: activeWaitingOn.completed,
            active: activeWaitingOn.active,
            total: activeWaitingOn.total,
            unknown: activeWaitingOn.unknown,
          }
        : undefined;
  const delegation: LaneDelegation | undefined =
    !historical && !externalTerminal && (delegationInput?.runOrigin || activeWaitingOn)
      ? {
          ...(delegationInput?.runOrigin ? {runOrigin: delegationInput.runOrigin} : {}),
          ...(activeWaitingOn ? {waitingOn: activeWaitingOn} : {}),
        }
      : undefined;

  const unstarted =
    options?.unstarted === true &&
    !chat &&
    !identity.conversationId &&
    !externalTerminal &&
    !paused &&
    !ownerRequired &&
    blockers.length === 0;

  const needsCheck =
    !isRunning &&
    !historical &&
    !externalTerminal &&
    !unstarted &&
    (isUnknown || chat?.status === 'failed' || chat?.status === 'reconciling');

  // Engine switch eligibility (display hint; server POST /switch-engine enforces authoritatively).
  let canSwitchEngine = true;
  let switchEngineReason: string | undefined;
  if (historical) {
    canSwitchEngine = false;
    switchEngineReason = 'Engine switching is only available in the active lane chat.';
  } else if (externalTerminal) {
    canSwitchEngine = false;
    switchEngineReason = 'Session is open in an external terminal; close it before switching.';
  } else if (isRunning || chat?.status === 'running' || chat?.status === 'reconciling') {
    canSwitchEngine = false;
    switchEngineReason = 'Wait for the current turn to finish before switching engines.';
  }

  // Resolve canonical 5-state runState + unified semantic code, label & reason.
  let runState: LaneRunState = 'idle';
  let labelCode: LaneLabelCode = 'ready';
  let labelParams: Record<string, string | number> | undefined;
  let label = 'Ready';
  let reason = '';
  let stopping = false;

  if (historical) {
    runState = 'idle';
    labelCode = 'historical';
    label = 'Archived chat';
    reason = 'Another active web chat is open for this entity.';
  } else if (externalTerminal) {
    runState = 'idle';
    labelCode = 'external_terminal';
    label = 'Terminal · read-only';
    reason = 'Session is open in an external terminal. Web controls are disabled.';
  } else if (isRunning) {
    runState = 'running';
    if (explicitOwnerStop) {
      stopping = true;
      labelCode = 'stopping';
      label = 'Stopping';
      reason = 'Stop requested; the current turn is still finishing.';
    } else {
      labelCode = 'running';
      label = 'Working';
      reason = '';
    }
  } else if (needsCheck) {
    runState = 'needs_check';
    if (explicitOwnerStop) {
      stopping = true;
      labelCode = 'stopped_needs_check';
      label = 'Stopped · check needed';
      reason = 'New launches are stopped. The outcome of the last turn is unknown and needs review.';
    } else if (chat?.status === 'reconciling') {
      labelCode = 'needs_reconcile';
      label = 'History check needed';
      reason = 'Reconcile history after the interruption before starting a new turn.';
    } else if (chat?.status === 'failed' && !isUnknown) {
      labelCode = 'error_needs_check';
      label = 'Error · check needed';
      reason = chat.error || 'The last turn ended with an error.';
    } else {
      labelCode = 'needs_check';
      label = 'Check needed';
      reason = blockers[0]?.reason || control.reason || 'The outcome of the previous operation is unconfirmed.';
    }
  } else if (ownerRequired) {
    runState = 'waiting_input';
    labelCode = paused ? 'stopped_waiting_input' : 'waiting_you';
    label = paused ? 'Stopped · waiting for reply' : 'Waiting for you';
    reason = ownerDetail || 'The agent is waiting for your reply or decision.';
  } else if (isExternalWait) {
    runState = 'waiting_children';
    labelCode = paused ? 'stopped_waiting_external' : 'waiting_external';
    label = paused ? 'Stopped · waiting for external event' : 'Waiting for external event';
    reason =
      (taskWait?.kind === 'external' ? taskWait.reason : '') ||
      attention?.reason ||
      'Waiting for an external event to finish; no owner action is required.';
  } else if (parentOwnedIncomingWait && blockingIncomingWork && !paused) {
    runState = 'waiting_children';
    if (blockingIncomingWork.fromEntity) {
      labelCode = 'incoming_decision_needed';
      labelParams = {entity: blockingIncomingWork.fromEntity};
      label = `Assignment from ${blockingIncomingWork.fromEntity} · decision needed`;
    } else {
      labelCode = 'assignment_paused';
      label = 'Assignment paused';
    }
    const childSuffix = childrenProgress
      ? ` (child reports: ${childrenProgress.completed} of ${childrenProgress.total})`
      : '';
    reason = blockingIncomingWork.fromEntity
      ? `Waiting for your decision on the assignment from ${blockingIncomingWork.fromEntity}. Reply here or confirm from ${blockingIncomingWork.fromEntity}.`
      : `Lane is held by a paused incoming assignment${childSuffix}.`;
  } else if (childrenProgress || chat?.status === 'waiting_children' || attention?.waitKind === 'children') {
    runState = 'waiting_children';
    const lanes = activeWaitingOn?.lanes || [];
    const entityCounts = new Map<string, number>();
    for (const l of lanes) {
      const k = (l.entity || '').toLowerCase();
      if (k) entityCounts.set(k, (entityCounts.get(k) || 0) + 1);
    }
    const names = lanes
      .map((l) => {
        if (!l.entity) return l.entityId;
        const projLabel = l.projectName?.trim() || l.project;
        const dup = l.duplicateEntity === true || (entityCounts.get(l.entity.toLowerCase()) || 0) > 1;
        return projLabel && dup ? `${projLabel} / ${l.entity}` : l.entity;
      })
      .filter(Boolean);
    if (childrenProgress) {
      labelCode = 'waiting_reports_count';
      labelParams = {completed: childrenProgress.completed, total: childrenProgress.total};
      label = `Reports ${childrenProgress.completed} of ${childrenProgress.total}`;
    } else {
      labelCode = 'waiting_colleagues';
      label = 'Waiting for colleagues';
    }
    reason = names.length ? `Waiting for lanes: ${names.join(', ')}.` : 'Waiting for child assignment reports.';
  } else if (paused) {
    runState = 'idle';
    stopping = explicitOwnerStop;
    labelCode = projectStop ? 'project_paused' : 'stopped';
    label = projectStop ? 'Project paused' : 'Stopped';
    reason = blockers[0]?.reason || control.reason || 'Lane paused by owner.';
  } else if (
    chat?.status === 'waiting_quota' ||
    attention?.waitKind === 'quota' ||
    blockers.some((b) => b.code === 'QUOTA_WAIT')
  ) {
    runState = 'waiting_children';
    labelCode = 'waiting_quota';
    label = 'Waiting for quota';
    reason =
      chatError ||
      blockers.find((b) => b.code === 'QUOTA_WAIT')?.reason ||
      'Waiting for an available account or quota.';
  } else if (chat?.status === 'retry_wait' || attention?.waitKind === 'retry') {
    runState = 'waiting_children';
    labelCode = 'waiting_retry';
    label = 'Waiting to retry';
    reason = chatError || 'Waiting to retry after a temporary error.';
  } else if (blockers.some((b) => b.code === 'AUTH_REQUIRED' || b.code === 'HOST_UNAVAILABLE')) {
    const blk = blockers.find((b) => b.code === 'AUTH_REQUIRED' || b.code === 'HOST_UNAVAILABLE')!;
    runState = 'waiting_children';
    labelCode = blk.code === 'AUTH_REQUIRED' ? 'auth_required' : 'host_unavailable';
    label = blk.title;
    reason = chatError || blk.reason;
  } else if (execution.activity && ['starting', 'sending', 'awaiting_ack', 'accepted'].includes(execution.activity.phase)) {
    runState = 'running';
    const phaseMap: Record<string, {code: LaneLabelCode; label: string}> = {
      starting: {code: 'phase_starting', label: 'Connecting'},
      sending: {code: 'phase_sending', label: 'Sending'},
      awaiting_ack: {code: 'phase_awaiting_ack', label: 'Confirming'},
      accepted: {code: 'phase_accepted', label: 'Input accepted'},
    };
    const matched = phaseMap[execution.activity.phase];
    labelCode = matched?.code || 'running';
    label = matched?.label || 'Working';
    reason = execution.activity.reason || '';
  } else if (taskWait && taskWait.kind === 'scheduled') {
    runState = 'waiting_children';
    labelCode = 'task_wait_scheduled';
    label = taskWait.label;
    reason = taskWait.reason;
  } else if (
    taskWait &&
    ['paused_limit', 'paused_guard', 'single_step_pause', 'missing_report'].includes(taskWait.kind)
  ) {
    runState = 'idle';
    if (taskWait.kind === 'paused_guard') labelCode = 'task_wait_paused_guard';
    else if (taskWait.kind === 'paused_limit') labelCode = 'task_wait_paused_limit';
    else if (taskWait.kind === 'single_step_pause') labelCode = 'task_wait_single_step_pause';
    else if (taskWait.isApiError) {
      labelCode =
        taskWait.apiError?.kind === 'third_party_quota' ||
        taskWait.apiError?.code === 'THIRD_PARTY_QUOTA'
          ? 'task_wait_third_party_quota'
          : 'task_wait_gemini_error';
    } else labelCode = 'task_wait_missing_report';
    label = taskWait.label;
    reason = taskWait.reason;
  } else if (unstarted) {
    runState = 'idle';
    labelCode = 'unstarted';
    label = 'Not started';
    reason = '';
  } else {
    runState = 'idle';
    labelCode = 'ready';
    label = 'Ready';
    reason = '';
  }

  let pillCode: LanePillCode = labelCode;
  let pillLabel = labelCode === 'incoming_decision_needed' ? `Decision · ${blockingIncomingWork!.fromEntity}` : label;
  if (!parentOwnedIncomingWait) {
    if (activeWaitingOn?.active && runState === 'waiting_children') {
      pillCode = 'waiting_colleagues_count';
      labelParams = {completed: activeWaitingOn.completed, total: activeWaitingOn.total};
      pillLabel = `Waiting for colleagues · ${activeWaitingOn.completed}/${activeWaitingOn.total}`;
    } else if (chat?.status === 'reconciling' && labelCode === 'needs_reconcile') {
      pillCode = 'needs_reconcile_short';
      pillLabel = 'Reconcile needed';
    }
  }

  const effectiveBlockingWork: BlockingIncomingWorkView | undefined =
    blockingIncomingWork && historical
      ? {
          ...blockingIncomingWork,
          overrideActions: {
            canResume: false,
            canCancel: false,
            canCancelAndSend: false,
            cancelAndSendReason: 'Another active web chat is open for this entity.',
          },
        }
      : blockingIncomingWork;

  return {
    version: 1,
    runState,
    paused,
    pauseScope,
    externalTerminal,
    historical,
    mode,
    labelCode,
    pillCode,
    ...(labelParams ? {labelParams} : {}),
    label,
    pillLabel,
    reason,
    stopping,
    blockers,
    ...(childrenProgress ? {childrenProgress} : {}),
    ...(delegation ? {delegation} : {}),
    ...(taskWait ? {taskWait} : {}),
    ...(effectiveBlockingWork ? {blockingIncomingWork: effectiveBlockingWork} : {}),
    ...(!historical && !externalTerminal && options?.blockedChildDecisions?.length
      ? {blockedChildDecisions: options.blockedChildDecisions} : {}),
    ...(ownerReconcileConfirm ? {ownerReconcileConfirm} : {}),
    ownerRequired,
    ...(ownerDetail ? {ownerDetail} : {}),
    canSwitchEngine,
    ...(switchEngineReason ? {switchEngineReason} : {}),
  };
}
