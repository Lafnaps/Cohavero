import type {CurrentAction, CurrentSessionObservation, SessionActivityObservation} from '../src/current-session';
import {getActiveI18n} from './i18n/index.ts';

const text=(v:unknown):v is string=>typeof v==='string' && !!v;
const nullableText=(v:unknown)=>v===null || text(v);

function checkedActivity(a:SessionActivityObservation,i:CurrentSessionObservation['identity']):SessionActivityObservation|undefined {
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
export function checkedCurrentSession(input:unknown):CurrentSessionObservation|null {
  const value=input as CurrentSessionObservation;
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
    !value.capabilities || (['history','send','steer','interrupt','pauseQueue','resume','transfer'] as const).some(key=>
      !['supported','unsupported','unknown'].includes(value.capabilities[key]?.status) || typeof value.capabilities[key]?.reason!=='string' ||
      ![true,false,null].includes(value.capabilities[key].allowed))) return null;
  if(e.activity!==undefined && (!checkedActivity(e.activity,i) || e.kind==='external_run' || e.kind==='unknown')) {
    const {activity,...execution}=e;
    return {...value,execution};
  }
  return value;
}

export function currentSessionForChat(input:unknown):CurrentSessionObservation|null {
  const chat=input as Record<string,unknown>;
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

export function currentCapability(value:unknown,key:CurrentAction) {
  const { t } = getActiveI18n();
  const observation=checkedCurrentSession(value),capability=observation?.capabilities[key];
  return {allowed:capability?.status==='supported' && capability.allowed===true,
    reason:capability?.reason || t('sessionState.capabilityUnconfirmed')};
}

function activityMatchesChat(observation:CurrentSessionObservation,input?:unknown):boolean {
  const chat=input as Record<string,unknown> | undefined;
  const i=observation.identity,a=observation.execution.activity;
  return !chat || i.conversationId===chat.id && i.nativeSessionId===(chat.nativeId||null) &&
    i.engine===chat.engine && i.profile===chat.profile && a?.hostId===(chat.executionHostId||null);
}

/** One display-only phase for the tree, header and dialog; never an action grant. */
export function currentSessionPhase(value:unknown,chat?:unknown) {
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
