import type {ActiveWorkerPoolSummary} from '../src/worker-pool-schema';
import type {LaneView} from '../src/lane-view';
import type {ActivityState} from './activity-state';
import type {I18nContextValue} from './i18n/index';

type Translate = I18nContextValue['t'];
type Progress = Pick<ActiveWorkerPoolSummary, 'completed' | 'total' | 'running' | 'queued' | 'failed'>;

export function workerLabel(pool: ActiveWorkerPoolSummary, t: Translate) {
  const title = pool.status === 'stopping' ? t('workers.status.stopping') : t('workers.label');
  return `${title} · \u2066${pool.completed}/${pool.total}\u2069`;
}

export function workerHint(pool: Progress, t: Translate) {
  const {completed, total, running, queued, failed} = pool;
  return t('workers.monitor.hint', {completed, total, running, queued, failed});
}

// This is presentation only. The lane stays waiting and keeps its server capabilities.
export function onlyWorkerWait(chat: any, lane: LaneView) {
  return !!chat?.activeWorkers && lane.runState === 'waiting_children' &&
    (!lane.labelCode || lane.labelCode === 'waiting_colleagues') &&
    !chat.currentSession?.attention?.waitingFor?.summary?.activeCount &&
    !lane.delegation?.waitingOn?.active && !lane.childrenProgress && !lane.taskWait &&
    !lane.ownerRequired && !lane.blockingIncomingWork && !lane.historical &&
    !lane.paused && !lane.stopping && !lane.externalTerminal &&
    !['reconciling', 'uncertain', 'paused_by_owner', 'failed', 'waiting_owner'].includes(chat.status);
}

export function canHighlightBackground(state: ActivityState) {
  return !state.ownerRequired && state.waitKind !== 'owner' && !state.backgroundBlocked &&
    ['running', 'waiting', 'idle', 'completed'].includes(state.kind);
}

export function workerAccent(state: ActivityState) {
  return !!state.activeWorkers && canHighlightBackground(state);
}
