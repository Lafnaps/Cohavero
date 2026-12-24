import type {CurrentSessionObservation,SessionActivityObservation} from '../src/current-session';
import type {ActivityState} from './activity-state';
import {projectLaneStatusView} from './lane-status-view';
import {getFormatter} from './i18n/format.ts';
import {getActiveI18n, type I18nContextValue} from './i18n/index.ts';
import type {SupportedLocale} from './i18n/types.ts';

const text=(v:unknown):v is string=>typeof v==='string' && !!v;
const nullableText=(v:unknown)=>v===null || text(v);

function checkedActivity(a:any,i:CurrentSessionObservation['identity']):SessionActivityObservation|undefined {
  if(a?.version!==1 || !text(a.conversationId) || a.conversationId!==i.conversationId ||
    !nullableText(a.nativeSessionId) || a.nativeSessionId!==i.nativeSessionId ||
    !['codex','claude','gemini'].includes(a.engine) || a.engine!==i.engine || !text(a.profile) || a.profile!==i.profile ||
    !nullableText(a.hostId) || !text(i.hostId) || a.hostId!==null && a.hostId!==i.hostId ||
    !nullableText(a.inputId) || typeof a.reason!=='string')return;
  if(a.source==='manager_transition' && a.inputId===null &&
    ['starting','changing','recovering','finishing','unknown'].includes(a.phase))return a;
  if(text(a.nativeSessionId) && text(a.inputId) &&
    (a.source==='execution_binding' && ['sending','awaiting_ack'].includes(a.phase) ||
     a.source==='exact_execution' && ['accepted','running','finishing','finished'].includes(a.phase)))return a;
}

/** Display boundary only. Runtime owns identity, selection and capabilities. */
export function checkedCurrentSession(value:any):CurrentSessionObservation|null {
  const i=value?.identity,e=value?.execution;
  if(value?.schemaVersion!==1 || !text(value.revision) || !text(value.controlRevision) || !Number.isFinite(Date.parse(value.observedAt)) ||
    (value.observationOrder!==undefined && (!text(value.observationOrder?.epoch) || !Number.isSafeInteger(value.observationOrder?.sequence) || value.observationOrder.sequence<1)) ||
    !i || !text(i.projectId) || !nullableText(i.entityId) ||
    !(i.scope==='personal_conversation' ? i.entityId===null && i.entityName==='' && text(i.conversationId) :
      (i.scope===undefined || i.scope==='entity_lane') && text(i.entityName)) || !nullableText(i.conversationId) || !nullableText(i.runId) ||
    !['external_run','managed','saved','unknown'].includes(e?.kind) ||
    !['observed','running','idle','absent','unknown'].includes(e?.state) || typeof e.reason!=='string' ||
    !['external','managed','saved','unknown'].includes(value.ownership?.mode) ||
    !['open','held','unknown'].includes(value.policy?.control?.state) || typeof value.policy.control.title!=='string' || typeof value.policy.control.reason!=='string' ||
    !value.policy.task || !Array.isArray(value.policy.task.items) ||
    !value.capabilities || ['history','send','steer','interrupt','pauseQueue','resume','transfer'].some(key=>
      !['supported','unsupported','unknown'].includes(value.capabilities[key]?.status) || typeof value.capabilities[key]?.reason!=='string' ||
      ![true,false,null].includes(value.capabilities[key].allowed))) return null;
  if(e.activity!==undefined && (!checkedActivity(e.activity,i) || e.kind==='external_run' || e.kind==='unknown')) {
    const {activity,...execution}=e;
    return {...value,execution};
  }
  return value;
}

export function currentSessionForChat(chat:any):CurrentSessionObservation|null {
  const value=checkedCurrentSession(chat?.currentSession);
  if(!value || value.identity.projectId!==chat.project)return null;
  if(value.identity.scope==='personal_conversation') {
    return !chat.entity && !chat.entityId && value.identity.conversationId===chat.id?value:null;
  }
  if(chat.entityId && value.identity.entityId) {
    return value.identity.entityId.toLowerCase()===String(chat.entityId).toLowerCase()?value:null;
  }
  return value.identity.entityName===chat.entity?value:null;
}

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

export function currentCapability(value:any,key:'history'|'send'|'steer'|'interrupt'|'pauseQueue'|'resume'|'transfer') {
  const { t } = getActiveI18n();
  const observation=checkedCurrentSession(value),capability=observation?.capabilities[key];
  return {allowed:capability?.status==='supported' && capability.allowed===true,
    reason:capability?.reason || t('sessionState.capabilityUnconfirmed')};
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
  return label+(observed?' · '+observed:'')+
    (reasonText?' · '+reasonText:'');
}

function activityMatchesChat(observation:CurrentSessionObservation,chat?:any):boolean {
  const i=observation.identity,a=observation.execution.activity;
  return !chat || i.conversationId===chat.id && i.nativeSessionId===(chat.nativeId||null) &&
    i.engine===chat.engine && i.profile===chat.profile && a?.hostId===(chat.executionHostId||null);
}

/** One display-only phase for the tree, header and dialog; never an action grant. */
export function currentSessionPhase(value:any,chat?:any) {
  const observation=checkedCurrentSession(value);
  if(!observation)return null;
  const {execution,policy,attention}=observation,a=execution.activity,control=policy.control;
  if(!a || execution.state==='running' || execution.state==='unknown' || attention?.ownerAction==='required' ||
    control.state==='unknown' || !activityMatchesChat(observation,chat) ||
    [control,...policy.blockers||[]].some(b=>['OWNER_LANE_STOP','OWNER_PROJECT_STOP','RESULT_UNKNOWN',
      'APPLICATION_UNKNOWN','AVAILABILITY_UNKNOWN','LEGACY_PAUSE_UNKNOWN'].includes(b.code)))return null;
  const { t } = getActiveI18n();
  if(a.phase==='unknown')return {kind:'checking' as const,phase:a.phase,label:t('sessionState.phaseNeedsCheck'),reason:a.reason,inputId:null};
  if(policy.blockers?.some(b=>!['BUSY','DISPATCHER_STOPPED'].includes(b.code)))return null;
  // A stopped dispatcher blocks future automatic starts, not this proven operation.
  if(control.state!=='open' && !['BUSY','DISPATCHER_STOPPED'].includes(control.code))return null;
  const labels:Partial<Record<SessionActivityObservation['phase'],string>>={
    starting: t('sessionState.phaseStarting'),
    sending: t('sessionState.phaseSending'),
    awaiting_ack: t('sessionState.phaseAwaitingAck'),
    accepted: t('sessionState.phaseAccepted'),
  };
  const label=labels[a.phase];
  return label?{kind:'waiting' as const,phase:a.phase,label,reason:a.reason,inputId:a.inputId}:null;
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
