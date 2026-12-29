import {onlyWorkerWait, workerLabel} from './worker-activity';
import {projectLaneView, type LaneView, type BlockingIncomingWorkOverrideActions} from '../src/lane-view';
import {currentCapability, checkedCurrentSession, currentSessionForChat, currentSessionPhase} from './current-session-helpers';
import {nativeChildrenState, workspaceChildrenState} from './native-children-state';
import {getActiveI18n, translateServerKey, type I18nContextValue} from './i18n/index.ts';
import {validateServerParams} from './i18n/server-locales/schema.ts';

export type LaneStatusKind =
  | 'syncing'
  | 'historical'
  | 'terminal'
  | 'running'
  | 'stopped'
  | 'waiting'
  | 'help'
  | 'ready';

export interface LaneStatusView {
  kind: LaneStatusKind;
  /** Sidebar/tree compatible kind (`idle` instead of `ready`, `paused` instead of `stopped`, `checking` instead of `help`). */
  treeKind: 'running' | 'paused' | 'waiting' | 'checking' | 'terminal' | 'idle';
  label: string;
  reason: string;
  waitKind?: 'owner' | 'children' | 'technical' | 'workers';
  stopRequested: boolean;
  uncertain: boolean;
  ownerRequired: boolean;
  ownerDetail?: string;
  /** Only real actionable blockers (excludes global manual-mode DISPATCHER_STOPPED and redundant BUSY while running). */
  meaningfulBlockers: Array<{code: string; title: string; reason: string; targetId: string}>;
  phase: ReturnType<typeof currentSessionPhase>;
  server?: LaneView;
}

const TASK_WAIT_KINDS = new Set([
  'owner_decision',
  'external',
  'scheduled',
  'paused_limit',
  'paused_guard',
  'single_step_pause',
  'missing_report',
]);

function validTaskWait(tw: LaneView['taskWait']): boolean {
  if (tw === undefined) return true;
  return (
    !!tw &&
    tw.version === 1 &&
    TASK_WAIT_KINDS.has(tw.kind) &&
    typeof tw.taskId === 'string' &&
    !!tw.taskId &&
    typeof tw.label === 'string' &&
    !!tw.label &&
    typeof tw.reason === 'string' &&
    (tw.nextStep === undefined || typeof tw.nextStep === 'string') &&
    (tw.resumeAt === undefined || typeof tw.resumeAt === 'string') &&
    (tw.decisionKey === undefined || typeof tw.decisionKey === 'string') &&
    (tw.apiError === undefined ||
      (!!tw.apiError &&
        typeof tw.apiError.code === 'string' &&
        !!tw.apiError.code &&
        typeof tw.apiError.summary === 'string' &&
        !!tw.apiError.summary &&
        (tw.apiError.kind === undefined || ['api_error', 'third_party_quota', 'quota'].includes(tw.apiError.kind)) &&
        (tw.apiError.resetIn === undefined || typeof tw.apiError.resetIn === 'string') &&
        (tw.apiError.resetAt === undefined || (typeof tw.apiError.resetAt === 'number' && Number.isFinite(tw.apiError.resetAt)))))
  );
}

function validOverrides(oa: BlockingIncomingWorkOverrideActions): boolean {
  return !!oa &&
    typeof oa.canResume === 'boolean' &&
    typeof oa.canCancel === 'boolean' &&
    typeof oa.canCancelAndSend === 'boolean' &&
    (oa.resumeReason === undefined || typeof oa.resumeReason === 'string') &&
    (oa.cancelReason === undefined || typeof oa.cancelReason === 'string') &&
    (oa.cancelAndSendReason === undefined || typeof oa.cancelAndSendReason === 'string');
}

function validChildDecisions(items: LaneView['blockedChildDecisions']): boolean {
  if (items === undefined) return true;
  return Array.isArray(items) && items.length <= 10 && items.every((d) =>
    !!d && typeof d.workId === 'string' && !!d.workId &&
    (d.conversationId === null || (typeof d.conversationId === 'string' && !!d.conversationId)) &&
    typeof d.targetEntity === 'string' && !!d.targetEntity && typeof d.targetProject === 'string' &&
    (d.targetProjectName === undefined || typeof d.targetProjectName === 'string') &&
    typeof d.summary === 'string' && d.summary.length <= 240 && !/[\r\n]/.test(d.summary) &&
    Number.isSafeInteger(d.updatedAt) && typeof d.key === 'string' && typeof d.root === 'string' &&
    typeof d.reportStatus === 'string' && typeof d.reportMessageId === 'string' &&
    typeof d.nextStep === 'string' && validOverrides(d.overrideActions)
  ) && new Set(items.map((d) => d.workId)).size === items.length;
}

function validBlockingIncomingWork(w: LaneView['blockingIncomingWork']): boolean {
  if (w === undefined) return true;
  if (!w) return false;
  const fd = w.failureDetail;
  const validActions = w.overrideActions === undefined || validOverrides(w.overrideActions);
  const validFailureKind =
    w.failureKind === undefined || ['cyberPolicy', 'thirdPartyQuota', 'geminiApiError'].includes(w.failureKind);
  const validFailureDetail =
    fd === undefined ||
    (!!fd &&
      typeof fd === 'object' &&
      (fd.code === undefined || typeof fd.code === 'string') &&
      (fd.summary === undefined || typeof fd.summary === 'string') &&
      (fd.resetIn === undefined || typeof fd.resetIn === 'string') &&
      (fd.resetAt === undefined || (typeof fd.resetAt === 'number' && Number.isFinite(fd.resetAt))));
  return (
    !!w &&
    typeof w.id === 'string' &&
    !!w.id &&
    (w.status === 'waiting_owner' || w.status === 'uncertain') &&
    typeof w.fromEntity === 'string' &&
    (w.fromConversationId === null || (typeof w.fromConversationId === 'string' && !!w.fromConversationId)) &&
    (w.parentWorkId === null || typeof w.parentWorkId === 'string') &&
    (w.parentStatus === null || typeof w.parentStatus === 'string') &&
    typeof w.parentOwned === 'boolean' &&
    typeof w.reason === 'string' &&
    Number.isSafeInteger(w.updatedAt) &&
    typeof w.key === 'string' &&
    typeof w.root === 'string' &&
    typeof w.reportStatus === 'string' &&
    typeof w.reportMessageId === 'string' &&
    typeof w.nextStep === 'string' &&
    validFailureKind &&
    validFailureDetail &&
    validActions
  );
}

function validOwnerReconcileConfirm(v: LaneView['ownerReconcileConfirm']): boolean {
  if (v === undefined) return true;
  return (
    !!v &&
    typeof v.allowed === 'boolean' &&
    typeof v.reconcileAttempted === 'boolean' &&
    Array.isArray(v.messageIds) &&
    v.messageIds.every((id) => typeof id === 'string' && id.length > 0) &&
    (v.detail === undefined || typeof v.detail === 'string')
  );
}

export function validLaneView(lane: LaneView): boolean {
  return (
    lane?.version === 1 &&
    ['idle', 'running', 'waiting_input', 'waiting_children', 'needs_check'].includes(lane.runState) &&
    ['step', 'until_done'].includes(lane.mode) &&
    typeof lane.label === 'string' &&
    !!lane.label &&
    (lane.pillLabel === undefined || typeof lane.pillLabel === 'string') &&
    typeof lane.reason === 'string' &&
    Array.isArray(lane.blockers) &&
    lane.blockers.every(
      (b) => b && typeof b.code === 'string' && typeof b.title === 'string' && typeof b.reason === 'string',
    ) &&
    [lane.paused, lane.historical, lane.externalTerminal, lane.stopping, lane.ownerRequired, lane.canSwitchEngine].every(
      (flag) => typeof flag === 'boolean',
    ) &&
    validTaskWait(lane.taskWait) &&
    validBlockingIncomingWork(lane.blockingIncomingWork) &&
    validChildDecisions(lane.blockedChildDecisions) &&
    validOwnerReconcileConfirm(lane.ownerReconcileConfirm)
  );
}

function serverKinds(lane: LaneView): [LaneStatusKind, LaneStatusView['treeKind']] {
  if (lane.historical) return ['historical', 'idle'];
  if (lane.externalTerminal) return ['terminal', 'terminal'];
  switch (lane.runState) {
    case 'needs_check':
      return ['help', 'checking'];
    case 'running':
      return ['running', 'running'];
    case 'waiting_input':
    case 'waiting_children':
      return ['waiting', 'waiting'];
    case 'idle':
      return lane.paused ? ['stopped', 'paused'] : ['ready', 'idle'];
  }
}

export function getContinuationModes(t: I18nContextValue['t'] = getActiveI18n().t) {
  return {
    step: {label: t('laneView.stepLabel'), hint: t('laneView.stepHint')},
    until_done: {
      label: t('laneView.untilDoneLabel'),
      hint: t('laneView.untilDoneHint'),
    },
  };
}

export const continuationModes = {
  get step() {
    const { t } = getActiveI18n();
    return {label: t('laneView.stepLabel'), hint: t('laneView.stepHint')};
  },
  get until_done() {
    const { t } = getActiveI18n();
    return {label: t('laneView.untilDoneLabel'), hint: t('laneView.untilDoneHint')};
  },
};

export function localizeLaneLabel(lane: LaneView, i18n: Pick<I18nContextValue, 't' | 'locale'> = getActiveI18n()): string {
  const {t, locale} = i18n;
  const p = lane.labelParams || {};
  switch (lane.labelCode) {
    case 'historical':
      return t('banner.archivedChat');
    case 'external_terminal':
      return t('status.externalRun');
    case 'running':
      return t('status.running');
    case 'stopped':
    case 'project_paused':
      return t('status.stopped');
    case 'needs_reconcile':
      return t('status.needsReconcile');
    case 'needs_check':
      return t('status.needsCheck');
    case 'stopped_needs_check':
      return locale === 'en' ? lane.label : `${t('status.stopped')} \u00b7 ${t('status.needsCheck')}`;
    case 'error_needs_check':
      return locale === 'en' ? lane.label : `${t('status.failed')} \u00b7 ${t('status.needsCheck')}`;
    case 'incoming_decision_needed':
      return t('decision.label', {entity: p.entity || ''});
    case 'waiting_you':
      return t('status.waitingYou');
    case 'waiting_colleagues':
      return t('status.waitingColleagues');
    case 'waiting_reports_count':
      if (typeof p.completed === 'number' && typeof p.total === 'number') {
        return t('banner.waitingColleagues', {completed: p.completed, total: p.total});
      }
      return t('status.waitingColleagues');
    case 'waiting_external':
      return translateServerKey('wait.external', undefined, locale);
    case 'task_wait_scheduled':
      return translateServerKey('wait.scheduled', undefined, locale);
    case 'task_wait_paused_guard':
      return translateServerKey('wait.paused_guard', undefined, locale);
    case 'task_wait_paused_limit':
      return translateServerKey('wait.paused_limit', undefined, locale);
    case 'task_wait_single_step_pause':
      return translateServerKey('wait.single_step_pause', undefined, locale);
    case 'task_wait_missing_report':
      return translateServerKey('wait.missing_report', undefined, locale);
    case 'task_wait_gemini_error':
      return translateServerKey('wait.gemini', undefined, locale);
    case 'task_wait_third_party_quota':
      return translateServerKey('wait.third_party_quota', undefined, locale);
    case 'ready':
      return t('status.idle');
    default:
      return lane.label;
  }
}

export function localizeLanePillLabel(lane: LaneView, i18n: Pick<I18nContextValue, 't' | 'locale'> = getActiveI18n()): string {
  const {t} = i18n;
  const p = lane.labelParams || {};
  if (lane.labelCode === 'incoming_decision_needed') return t('decision.pill', {entity: p.entity || ''});
  if (lane.pillCode === 'waiting_colleagues_count' && typeof p.completed === 'number' && typeof p.total === 'number') {
    return t('banner.waitingColleagues', {completed: p.completed, total: p.total});
  }
  if (lane.pillCode === 'needs_reconcile_short') {
    return t('banner.needsReconcileShort');
  }
  if (lane.labelCode) {
    return localizeLaneLabel(lane, i18n);
  }
  return lane.pillLabel || lane.label;
}

export function localizeLaneReason(lane: LaneView, i18n: Pick<I18nContextValue, 't' | 'locale'> = getActiveI18n()): string {
  const {locale} = i18n;
  if (lane.labelCode === 'incoming_decision_needed') {
    return i18n.t('decision.reason', {entity: lane.labelParams?.entity || ''});
  }
  const tw = lane.taskWait;
  if (tw?.kind === 'missing_report' && tw.apiError?.summary && lane.reason === tw.reason) {
    const isThirdPartyQuota =
      tw.apiError.kind === 'third_party_quota' || tw.apiError.code === 'THIRD_PARTY_QUOTA';
    const resetIn = tw.apiError.resetIn;
    if (isThirdPartyQuota) {
      if (resetIn) {
        const valid = validateServerParams('wait.gemini.third_party_quota_reset', {resetIn});
        if (valid) {
          const localized = translateServerKey('wait.gemini.third_party_quota_reset', valid, locale);
          if (localized) return localized;
        }
      }
      const localized = translateServerKey('wait.gemini.third_party_quota', undefined, locale);
      if (localized) return localized;
    }
    if (tw.apiError.kind === 'quota') {
      if (resetIn) {
        const valid = validateServerParams('wait.gemini.quota_reset', {summary: tw.apiError.summary, resetIn});
        if (valid) {
          const localized = translateServerKey('wait.gemini.quota_reset', valid, locale);
          if (localized) return localized;
        }
      }
      const valid = validateServerParams('wait.gemini.quota', {summary: tw.apiError.summary});
      if (valid) {
        const localized = translateServerKey('wait.gemini.quota', valid, locale);
        if (localized) return localized;
      }
      return lane.reason;
    }
    const key = tw.apiError.code === 'INVALID_ARGUMENT' ? 'wait.gemini.invalid_argument' : 'wait.gemini.generic';
    const valid = validateServerParams(key, {summary: tw.apiError.summary});
    if (valid) {
      const localized = translateServerKey(key, valid, locale);
      if (localized) return localized;
    }
  }
  return lane.reason;
}

function fromLaneView(
  lane: LaneView,
  phase: ReturnType<typeof currentSessionPhase> = null,
  i18n: Pick<I18nContextValue, 't' | 'locale'> = getActiveI18n(),
  chat?: any,
): LaneStatusView {
  // A chat update can arrive before the next lane observation. Never present
  // a generic child wait as active background work over a hold or a decision.
  if (chat?.activeWorkers && !lane.historical && !lane.externalTerminal &&
      lane.runState === 'waiting_children' && !lane.blockingIncomingWork && !lane.taskWait) {
    const owner = lane.ownerRequired || chat.currentSession?.attention?.ownerAction === 'required';
    const checking = ['reconciling', 'uncertain'].includes(chat.status);
    const paused = lane.paused || chat.status === 'paused_by_owner';
    if (owner || checking || paused) {
      return {
        server: lane, phase, meaningfulBlockers: lane.blockers,
        kind: checking ? 'help' : owner ? 'waiting' : 'stopped',
        treeKind: checking ? 'checking' : owner ? 'waiting' : 'paused',
        label: i18n.t(checking ? 'status.needsCheck' : owner ? 'status.waitingYou' : 'status.stopped'),
        reason: lane.ownerDetail || lane.blockers[0]?.reason || '',
        stopRequested: lane.stopping || paused, uncertain: checking, ownerRequired: owner,
        ownerDetail: lane.ownerDetail, waitKind: owner ? 'owner' : undefined,
      };
    }
  }
  const [kind, treeKind] = serverKinds(lane);
  const workers = onlyWorkerWait(chat, lane);
  return {
    server: lane,
    kind,
    treeKind,
    label: workers ? workerLabel(chat.activeWorkers, i18n.t) : localizeLaneLabel(lane, i18n),
    reason: workers ? '' : localizeLaneReason(lane, i18n),
    stopRequested: lane.stopping || lane.paused,
    uncertain: lane.runState === 'needs_check',
    ownerRequired: lane.ownerRequired,
    ownerDetail: lane.ownerDetail,
    meaningfulBlockers: lane.blockers,
    waitKind: workers ? 'workers' :
      kind === 'waiting'
        ? lane.ownerRequired
          ? 'owner'
          : lane.runState === 'waiting_children' && (lane.childrenProgress || lane.delegation?.waitingOn)
            ? 'children'
            : 'technical'
        : undefined,
    phase,
  };
}

/**
 * Single unified display adapter for tree, header, and status dialogs.
 * Consumes server-authoritative `currentSession.laneView` directly, delegating to the
 * shared pure `projectLaneView` from `src/lane-view.ts` if a minimal test observation omits it.
 */
export function projectLaneStatusView(
  value: unknown,
  chat?: any,
  i18nOverride?: Pick<I18nContextValue, 't' | 'locale'>,
): LaneStatusView {
  const i18n = i18nOverride ?? getActiveI18n();
  const { t } = i18n;
  const current = checkedCurrentSession(value);
  if (!current || (current.laneView !== undefined && !validLaneView(current.laneView))) {
    return {
      kind: 'syncing',
      treeKind: 'checking',
      label: t('laneView.syncingLabel'),
      reason: t('laneView.syncingReason'),
      stopRequested: false,
      uncertain: true,
      ownerRequired: false,
      meaningfulBlockers: [],
      phase: null,
    };
  }

  const isHistorical = !!chat?.id && current.identity.conversationId !== chat.id;
  if (current.laneView) {
    if (isHistorical && !current.laneView.historical) {
      return {
        kind: 'historical',
        treeKind: 'idle',
        label: t('banner.archivedChat'),
        reason: t('laneView.archivedReason'),
        stopRequested: false,
        uncertain: false,
        ownerRequired: false,
        meaningfulBlockers: [],
        phase: null,
      };
    }
    return fromLaneView(current.laneView, null, i18n, chat);
  }

  // Fallback for minimal observations without server-attached laneView: reuse the single
  // authoritative `projectLaneView` instead of duplicating status rules in the browser.
  const lane = projectLaneView(current, chat);
  if (!isHistorical && !lane.externalTerminal && lane.runState === 'idle' && !lane.paused) {
    const phase = currentSessionPhase(current, chat);
    if (phase) {
      return {
        kind: phase.kind === 'checking' ? 'help' : 'waiting',
        treeKind: phase.kind,
        ...(phase.kind === 'waiting' ? {waitKind: 'technical' as const} : {}),
        label: phase.label,
        reason: phase.reason,
        stopRequested: false,
        uncertain: phase.kind === 'checking',
        ownerRequired: false,
        meaningfulBlockers: lane.blockers,
        phase,
      };
    }
    const children =
      current.identity.conversationId === chat?.id
        ? nativeChildrenState(chat) || workspaceChildrenState(chat)
        : undefined;
    if (children) {
      return {
        kind: children.kind === 'checking' ? 'help' : 'waiting',
        treeKind: children.kind,
        ...(children.kind === 'waiting' ? {waitKind: 'technical' as const} : {}),
        label: children.label,
        reason: children.detail,
        stopRequested: false,
        uncertain: children.kind === 'checking',
        ownerRequired: false,
        meaningfulBlockers: lane.blockers,
        phase: null,
      };
    }
    if (!currentCapability(current, 'send').allowed) {
      return {
        kind: 'help',
        treeKind: 'checking',
        label: t('laneView.needsCheckLabel'),
        reason: currentCapability(current, 'send').reason,
        stopRequested: false,
        uncertain: true,
        ownerRequired: false,
        meaningfulBlockers: lane.blockers,
        phase: null,
      };
    }
  }
  return fromLaneView(lane, null, i18n, chat);
}

/** A display projection only; server capabilities remain the action authority. */
export function conversationControlState(chat: any, i18nOverride?: Pick<I18nContextValue, 't' | 'locale'>) {
  const view = projectLaneStatusView(currentSessionForChat(chat), chat, i18nOverride);
  return {
    kind: view.kind,
    workerOnly: view.waitKind === 'workers',
    label: view.label,
    reason: view.reason,
    phase: view.phase,
    stopRequested: view.stopRequested,
    uncertain: view.uncertain,
    meaningfulBlockers: view.meaningfulBlockers,
    laneView: view.server,
    ownerRequired: view.ownerRequired,
  };
}
