import {acceptExecutionDetail, utcTime} from './execution-clock';
import {provenSession} from './effective-settings';
import type {ChatActivity, ChatAttention} from '../src/types';
import {validLaneEligibilityAny} from '../src/lane-availability';
import {getActiveI18n} from './i18n/index.ts';

const statuses=['idle','queued','running','waiting_owner','waiting_children','waiting_quota','retry_wait','completed','failed','paused_by_owner','reconciling'];
const nonempty=(v:any)=>typeof v==='string' && v.length>0;
export function validActivity(chat:any,value:any):ChatActivity|null {
  if(value && Object.hasOwn(value,'incomingEligibility') && !validLaneEligibilityAny(value.incomingEligibility))return null;
  if (!chat?.id || value?.version!==1 || value.conversationId!==chat.id || value.nativeSessionId!==(chat.nativeId ?? null) ||
      value.engine!==chat.engine || value.profile!==chat.profile || value.executionHostId!==(chat.executionHostId || null) ||
      !Number.isFinite(utcTime(value.revision)) || value.conversationUpdatedAt!==chat.updatedAt || !statuses.includes(value.status) || typeof value.autoContinue!=='boolean' ||
      !['active','preparing','waiting_children','none','unknown'].includes(value.execution?.state) ||
      !(value.execution.inputId===null || nonempty(value.execution.inputId)) || !(value.execution.turnId===null || nonempty(value.execution.turnId)) ||
      value.execution.state==='active' && (value.status!=='running' || !nonempty(value.execution.inputId)) ||
      value.execution.state==='preparing' && value.status!=='queued' ||
      !Array.isArray(value.queue) || !Array.isArray(value.openTasks) || !Array.isArray(value.incomingQueue?.workIds) ||
      value.incomingQueue.workIds.some((id:any)=>!nonempty(id)) || new Set(value.incomingQueue.workIds).size!==value.incomingQueue.workIds.length ||
      !(value.incomingQueue.recipientConversationId===null || nonempty(value.incomingQueue.recipientConversationId)) ||
      ![null,'shutdown','dispatcher_stopped','registry','policy'].includes(value.incomingQueue.blockedBy)) return null;
  if(Object.hasOwn(value,'nativeChildren')) {
    const n=value.nativeChildren,e=chat.currentExecution;
    if(!n || !nonempty(n.taskId) || n.taskId!==chat.activeTaskId || !nonempty(n.sourceInputId) || !nonempty(n.rootTurnId) ||
      e && (e.version!==1 || e.conversationId!==chat.id || e.nativeSessionId!==chat.nativeId || e.inputId!==n.sourceInputId || e.turnId!==n.rootTurnId) ||
      !['running','completed','unknown'].includes(n.rootState) || !Array.isArray(n.children) ||
      !['activeCount','completedCount','unknownCount'].every(k=>Number.isSafeInteger(n[k])&&n[k]>=0))return null;
    const seen=new Set<string>();
    for(const child of n.children) {
      if(!nonempty(child?.threadId) || seen.has(child.threadId) || !(child.turnId===null || nonempty(child.turnId)) ||
        !['running','completed','unknown'].includes(child.state))return null;
      seen.add(child.threadId);
    }
    if(n.activeCount!==n.children.filter((c:any)=>c.state==='running').length ||
      n.completedCount!==n.children.filter((c:any)=>c.state==='completed').length ||
      n.unknownCount!==n.children.filter((c:any)=>c.state==='unknown').length)return null;
  }
  if(value.execution.state==='waiting_children' && (value.nativeChildren?.rootState!=='completed' ||
    !value.nativeChildren.activeCount || value.execution.inputId!==null || value.execution.turnId!==null))return null;
  const keys=new Set<string>();
  for (const q of value.queue) {
    if (!q || !['message','work'].includes(q.source) || !nonempty(q.id) || keys.has(q.source+q.id) ||
        typeof q.answersOwnerWait!=='boolean' || q.answersOwnerWait && (q.source!=='message' || q.workId!==null || q.blockedBy!==null) ||
        !(q.workId===null || nonempty(q.workId)) ||
        (q.source==='message' ? q.inputId!==q.id || !['immediate','after_step'].includes(q.deliveryMode)
          : q.inputId!==null || q.workId!==q.id || q.deliveryMode!==null) ||
        !['blocked','unverified'].includes(q.eligibility) ||
        ![null,'shutdown','engine_hold','owner_pause','current_state','transition','dispatcher_stopped','registry','policy','work_binding','next_session','other_work'].includes(q.blockedBy) ||
        (q.eligibility==='blocked')!==(q.blockedBy!==null)) return null;
    keys.add(q.source+q.id);
  }
  if (value.execution.state==='preparing' && !value.queue.some((q:any)=>q.source==='message')) return null;
  const tasks=new Set<string>();
  for(const t of value.openTasks) {
    if(!nonempty(t?.id) || tasks.has(t.id) || !['owner','incoming'].includes(t.origin) ||
      !['queued','dispatched','running','waiting_children','waiting_owner','uncertain'].includes(t.status))return null;
    tasks.add(t.id);
  }
  return value;
}

// Store.updatedAt has millisecond precision and may tie across an identity
// change. Compare self-valid observations before discarding foreign identities.
export function newestChatSnapshot(preferred:any,other:any) {
  const a=utcTime(preferred.updatedAt),b=utcTime(other.updatedAt);
  if(a!==b)return a>=b?preferred:other;
  const x=validActivity(preferred,preferred.activity),y=validActivity(other,other.activity);
  if(x && y && utcTime(y.revision)>utcTime(x.revision))return other;
  return preferred;
}

export function mergeActivity(chat:any,...observations:any[]) {
  if (!observations.some(o=>o && Object.hasOwn(o,'activity'))) return chat;
  const values=observations.map(o=>({o,value:validActivity(chat,o?.activity)})).filter(x=>x.value)
    .sort((a,b)=>utcTime(b.value!.revision)-utcTime(a.value!.revision));
  const latest=values[0];
  const conflict=latest && values.some(x=>x.value!.revision===latest.value!.revision && JSON.stringify(x.value)!==JSON.stringify(latest.value));
  if (!latest || conflict) return {...chat,activity:null};
  // A message can be queued without a conversation write. Projection freshness
  // therefore wins within the exact identity, including summary/detail races.
  return {...chat,status:latest.value!.status,autoContinue:latest.value!.autoContinue,activity:latest.value};
}

function validWaitingFor(value:any):ChatAttention['waitingFor'] {
  if (!value || typeof value.taskId!=='string' || !value.taskId || !Array.isArray(value.lanes)) return undefined;
  if (value.summary !== undefined) {
    const s = value.summary;
    if (!s || typeof s !== 'object' ||
      !['completedCount','activeCount','totalCount','unknownCount'].every(k => Number.isSafeInteger(s[k]) && s[k] >= 0) ||
      s.activeCount !== value.lanes.length || s.totalCount !== s.completedCount + s.activeCount) return undefined;
  }
  const ids=new Set<string>();
  for (const lane of value.lanes) {
    if (!lane || typeof lane.workId!=='string' || !lane.workId || ids.has(lane.workId) ||
        typeof lane.entityId!=='string' || !lane.entityId || typeof lane.project!=='string' ||
        typeof lane.entity!=='string' || typeof lane.reason!=='string' ||
        !(lane.conversationId===null || typeof lane.conversationId==='string' && !!lane.conversationId) ||
        lane.waitFor!==undefined && (!['owner','external'].includes(lane.waitFor) || lane.status!=='waiting_owner' ||
          !['completed','idle','waiting_owner'].includes(lane.executionStatus)) ||
        !['queued','dispatched','running','waiting_children','waiting_owner','uncertain'].includes(lane.status) ||
        !(lane.executionStatus===null || ['queued','running','idle','completed','paused_by_owner','waiting_owner','waiting_children','waiting_quota','retry_wait','failed','reconciling'].includes(lane.executionStatus))) return undefined;
    ids.add(lane.workId);
  }
  return value;
}

// Boundary projection for contract-v1. Missing is legacy; present-but-invalid
// is unknown and must never fall back to a cached question insight.
export function validAttention(chat:any, value:any) {
  if (!chat?.id || value?.version!==1 || value.conversationId!==chat.id ||
      value.nativeSessionId!==(chat.nativeId ?? null) || !Number.isFinite(utcTime(value.revision)) ||
      !['required','none','unknown'].includes(value.ownerAction) ||
      !['owner_question','owner_decision','children','quota','run_lock','retry','external','unknown',null].includes(value.waitKind) ||
      !['live_request','task_report','runtime_state',null].includes(value.source) ||
      !Number.isSafeInteger(value.pendingQuestionCount) || value.pendingQuestionCount<0 ||
      (value.reason!==undefined && typeof value.reason!=='string')) return null;
  if (value.ownerAction==='required' && !(value.waitKind==='owner_question' && value.source==='live_request' && value.pendingQuestionCount>0 ||
      value.waitKind==='owner_decision' && value.source==='task_report')) return null;
  if (value.ownerAction!=='required' && (value.pendingQuestionCount>0 || ['owner_question','owner_decision'].includes(value.waitKind))) return null;
  if (['children','quota','run_lock','retry'].includes(value.waitKind) && value.source!=='runtime_state' ||
      value.waitKind==='external' && value.source!=='task_report') return null;
  return {...value, ...(Object.hasOwn(value,'waitingFor') ? {waitingFor:validWaitingFor(value.waitingFor)} : {})} as ChatAttention;
}

export function mergeAttention(chat:any, ...observations:any[]) {
  if (!observations.some(o=>o && Object.hasOwn(o,'attention'))) return chat;
  const values=observations.filter(o=>o && (!o.engine || !chat.engine || o.engine===chat.engine) &&
    (!o.profile || !chat.profile || o.profile===chat.profile) && (o.executionHostId || null)===(chat.executionHostId || null))
    .map(o=>validAttention(chat,o?.attention)).filter((v):v is ChatAttention=>!!v)
    .sort((a,b)=>utcTime(b.revision)-utcTime(a.revision));
  const latest=values[0];
  // Equal revisions with conflicting facts are not a confirmation.
  const signature=(v:ChatAttention)=>JSON.stringify([v.ownerAction,v.waitKind,v.source,v.pendingQuestionCount,v.reason || '',
    v.waitingFor && {...v.waitingFor,lanes:[...v.waitingFor.lanes].sort((a,b)=>a.workId.localeCompare(b.workId))}]);
  const conflict=latest && values.some(v=>utcTime(v.revision)===utcTime(latest.revision) && signature(v)!==signature(latest));
  return {...chat,attention:conflict ? {...latest,ownerAction:'unknown',waitKind:'unknown',source:null,pendingQuestionCount:0,reason:undefined,waitingFor:undefined} : latest || null};
}

export function ownerAttention(chat:any, legacyPending=false) {
  const { t } = getActiveI18n();
  const authoritative=!!chat && Object.hasOwn(chat,'attention');
  const value=validAttention(chat,chat?.attention);
  const required=authoritative ? value?.ownerAction==='required' : legacyPending;
  return {authoritative,value,required,
    detail:required ? (value?.reason?.trim() || (value?.waitKind==='owner_decision' ? t('activity.ownerDecisionDefault')
      : t('activity.ownerQuestionDefault'))) : ''};
}

export function withLivePending(chats:any[], detail:any) {
  return chats.map(chat=>({...chat,uiPendingOwner:
    detail?.conversation?.id===chat.id && detail.conversation.nativeId===chat.nativeId &&
    !Object.hasOwn(detail.conversation,'attention') && Array.isArray(detail.pendingRequests) && detail.pendingRequests.length>0}));
}

// The attention revision is independent of conversation.updatedAt/serverNow.
// Preserve timing acceptance while merging this newer projection separately.
export function acceptWorkspaceDetail(
  previous:any,
  incoming:any,
  receivedAt:number,
  options?: {navigation?: boolean},
) {
  let accepted=acceptExecutionDetail(previous,incoming,receivedAt,options);
  if (previous?.conversation?.id!==incoming?.conversation?.id) return accepted;
  // Shared conversation objects still prefer incoming detail when revisions tie.
  if(utcTime(previous.conversation.updatedAt)===utcTime(incoming.conversation.updatedAt) &&
      newestChatSnapshot(incoming.conversation,previous.conversation)!==incoming.conversation) {
    // Activity and message revisions are independent. Keep the newer identity/
    // control metadata without discarding an accepted page or message delta.
    const sameIdentity=['nativeId','engine','profile','executionHostId'].every(key=>
      (previous.conversation[key] ?? null)===(incoming.conversation[key] ?? null));
    accepted=sameIdentity?{...accepted,conversation:previous.conversation}:previous;
  }
  const oldSession=provenSession(accepted.conversation,previous.sessionSettings);
  const newSession=provenSession(accepted.conversation,accepted.sessionSettings);
  return {...accepted,conversation:mergeAttention(mergeActivity(accepted.conversation,previous.conversation,incoming.conversation),previous.conversation,incoming.conversation),
    ...(oldSession && newSession && utcTime(oldSession.revision)>utcTime(newSession.revision)?{sessionSettings:oldSession}:{})};
}
