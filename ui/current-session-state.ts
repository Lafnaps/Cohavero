import type {CurrentSessionObservation} from '../src/current-session';
import type {ActivityState} from './activity-state';
import {checkedCurrentSession, currentCapability, currentSessionForChat, currentSessionPhase} from './current-session-helpers';
import {projectLaneStatusView} from './lane-status-view';
import {getFormatter} from './i18n/format.ts';
import {getActiveI18n, type I18nContextValue} from './i18n/index.ts';
import type {SupportedLocale} from './i18n/types.ts';

export {checkedCurrentSession, currentCapability, currentSessionForChat, currentSessionPhase};

export function currentSessionForEntity(entity:any,chats:any[],run:any,work:any):CurrentSessionObservation|null {
  const candidates=[entity?.currentSession,run?.currentSession,work?.currentSession,...chats.map(c=>c.currentSession)]
    .map(checkedCurrentSession).filter((v):v is CurrentSessionObservation=>!!v && v.identity.projectId===entity.project &&
      (entity.id?v.identity.entityId===entity.id:v.identity.entityName===entity.entity));
  return latestCurrentObservation(candidates);
}

/** Existing resolver order, shared by freshly read dialogs and lane surfaces. */
export function latestCurrentObservation(values:any[]):CurrentSessionObservation|null {
  const candidates=values.map(checkedCurrentSession).filter((v):v is CurrentSessionObservation=>!!v);
  if(candidates.some(v=>v.observationOrder)) {
    const epoch=candidates[0]?.observationOrder?.epoch;
    // Only the composing manager can order snapshots. A restart/legacy mixture
    // waits for refresh; process sampling time and HTTP arrival cannot order it.
    if(!epoch || candidates.some(v=>v.observationOrder?.epoch!==epoch))return null;
    candidates.sort((a,b)=>b.observationOrder!.sequence-a.observationOrder!.sequence);
    const latest=candidates[0];
    if(candidates.some(v=>v.observationOrder!.sequence===latest.observationOrder!.sequence && v.revision!==latest.revision))return null;
    return latest;
  }
  candidates.sort((a,b)=>Date.parse(b.observedAt)-Date.parse(a.observedAt));
  const latest=candidates[0];
  // A contradictory response at the same observation time cannot invent a choice.
  if(!latest || candidates.some(v=>v.observedAt===latest.observedAt && v.revision!==latest.revision))return null;
  return latest;
}

export function scopedChatCapability(
  chat: any,
  currentSession: CurrentSessionObservation | null,
  key: 'history' | 'send' | 'steer' | 'interrupt' | 'pauseQueue' | 'resume' | 'transfer',
) {
  const { t } = getActiveI18n();
  if (!chat || !Object.hasOwn(chat, 'currentSession')) return {allowed: true, reason: ''};
  if (!currentSession) {
    return {
      allowed: false,
      reason: t('sessionState.refreshingAfterRestart'),
    };
  }
  if (currentSession.identity.conversationId !== chat.id) {
    return {
      allowed: false,
      reason: t('sessionState.otherWebChatOpen'),
    };
  }
  return currentCapability(currentSession, key);
}

export function historyCoverageText(
  value: any,
  localeOrI18n?: SupportedLocale | Pick<I18nContextValue, 't' | 'fmt' | 'locale'>,
): string {
  const active = getActiveI18n();
  const t = localeOrI18n && typeof localeOrI18n === 'object' ? localeOrI18n.t : active.t;
  const fmt =
    localeOrI18n && typeof localeOrI18n === 'object'
      ? localeOrI18n.fmt
      : typeof localeOrI18n === 'string'
        ? getFormatter(localeOrI18n)
        : active.fmt;
  if(!value)return t('sessionState.historyUnconfirmed');
  const labels:Record<string,string>={
    current: t('sessionState.historyCurrent'),
    catching_up: t('sessionState.historyCatchingUp'),
    partial: t('sessionState.historyPartial'),
    unavailable: t('sessionState.historyUnavailable'),
    unknown: t('sessionState.historyUnknown'),
  };
  const reasonMap:Record<string,string>={
    source_not_registered: t('sessionState.sourceNotRegistered'),
  };
  const label=labels[value.state] || labels.unknown;
  const reasonText=value.reason ? (reasonMap[value.reason] || value.reason) : '';
  const observed = value.observedAt ? fmt.time(value.observedAt, false, '') : '';
  return label+(observed?' \u00b7 '+observed:'')+
    (reasonText?' \u00b7 '+reasonText:'');
}

export function currentSessionActivity(value:any,chat?:any):ActivityState {
  const active = getActiveI18n();
  const { t } = active;
  const observation=checkedCurrentSession(value);
  if(!observation)return !chat
    ? {kind:'idle',label:t('sessionState.notStarted'),detail:t('sessionState.notStartedDetail')}
    : {kind:'checking',label:t('sessionState.unconfirmed'),detail:t('sessionState.unconfirmedDetail')};
  const view=projectLaneStatusView(observation,chat);
  const {execution,history}=observation;
  const detailParts=[
    view.reason || execution.reason,
    ...view.meaningfulBlockers.filter(b=>b.reason && b.reason!==view.reason).map(b=>b.title+': '+b.reason),
    history?.state && history.state!=='unavailable' ? historyCoverageText(history, active) : '',
  ].filter(Boolean);
  const detail=detailParts.join('\n');
  const owner={
    currentSessionRevision:observation.revision,
    currentSessionId:observation.identity.runId || observation.identity.conversationId || '',
    ...(view.ownerRequired?{ownerRequired:true,ownerDetail:view.ownerDetail}:{}),
  };
  const waitingOn=view.server?.delegation?.waitingOn;
  const waitingFor=observation.attention?.waitingFor || (waitingOn ? {
    taskId:waitingOn.taskId,
    summary:{completedCount:waitingOn.completed,activeCount:waitingOn.active,totalCount:waitingOn.total,unknownCount:waitingOn.unknown},
    lanes:waitingOn.lanes,
  } : undefined);
  const treeLabel = view.server ? view.label : view.kind==='ready' ? t('sessionState.readyForMessage') : view.kind==='terminal' ? t('sessionState.terminalOpen') : view.label;
  return {
    kind:view.treeKind,
    ...(view.waitKind?{waitKind:view.waitKind}:{}),
    label:treeLabel,
    detail,
    ...(waitingFor?{waitingFor}:{}),
    ...(view.waitKind!=='workers' && (view.server?.runState==='waiting_children' || waitingOn)?{waitingChildren:true}:{}),
    ...(view.stopRequested || view.uncertain || view.server?.taskWait || view.kind==='historical' ||
      view.server?.blockingIncomingWork || ['reconciling','paused_by_owner','failed','uncertain'].includes(chat?.status)
      ? {backgroundBlocked:true} : {}),
    ...(view.server?.delegation?{delegation:view.server.delegation}:{}),
    ...(view.server?.childrenProgress?{childrenProgress:view.server.childrenProgress}:{}),
    ...owner,
  };
}

export function historicalCurrentScope(observation:CurrentSessionObservation,chat:any):boolean {
  return !!chat?.id && observation.identity.conversationId!==chat.id;
}
