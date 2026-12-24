import {connectionUnavailableMessage,parseEligibility,workInspectionEligibility,type WorkInspectionEligibility,type ResumeRequestError} from './connection';
import {mergeActivity, mergeAttention, newestChatSnapshot, ownerAttention, validActivity} from './attention-state';
import type {ChatAttention} from '../src/types';
import {utcTime} from './execution-clock';
import {progressGuardPresentation} from '../src/continuation-notice';
import {eligibilityDecision,type AnyLaneEligibility} from '../src/lane-availability';
import {currentSessionForChat,currentSessionActivity,currentCapability,latestCurrentObservation} from './current-session-state';
import {nativeChildrenState} from './native-children-state';
import type {LaneDelegation,LaneView} from '../src/lane-view';
import type {ActiveWorkerPoolSummary} from '../src/worker-pool-schema';
import {workerLabel, workerAccent} from './worker-activity';
import type {ActiveSidecarAuditSummary} from '../src/sidecar-audit-schema';
import {getActiveI18n, translateLaneEligibility, type I18nContextValue} from './i18n/index.ts';
export type ActivityState = {kind:string; label:string; detail?:string; waitKind?:'owner'|'children'|'technical'|'workers'; activeWorkers?:ActiveWorkerPoolSummary|null; backgroundBlocked?:boolean; ownerRequired?:boolean; ownerDetail?:string; waitingFor?:ChatAttention['waitingFor']; waitingChildren?:boolean; delegation?:LaneDelegation; childrenProgress?:LaneView['childrenProgress']; activeAudit?:ActiveSidecarAuditSummary|null; incoming?:AnyLaneEligibility;currentSessionRevision?:string;currentSessionId?:string};
export type ActivityOptions = {terminal?:boolean; pending?:number; workStatus?:string; reason?:string; available?:boolean; ownerInput?:boolean; attention?:boolean};

export function getResumeInspectionUnknown() {
  return getActiveI18n().t('activity.resumeInspectionUnknown');
}
export const resumeInspectionUnknown='The reason start is unavailable is not yet confirmed. The agent needs to inspect current details; the message stays queued and Stop state is unchanged.';
function hasWorkTarget(value:any):boolean {
  return !!value?.action && ['workId','conversationId','nativeSessionId','workRevision','effect'].some(key=>Object.hasOwn(value.action,key));
}
export function currentWorkInspection(chat:any):WorkInspectionEligibility|undefined {
  const p=validActivity(chat,chat?.activity),e=workInspectionEligibility(p?.incomingEligibility);
  if(e && e.action.conversationId===chat.id && e.action.nativeSessionId===chat.nativeId)return e;
}
export type ResumeFeedback={text?:string;error?:string;review?:boolean;eligibility?:AnyLaneEligibility;nativeSessionId?:string;engine?:string;profile?:string;controlAccepted?:boolean;title?:string;baselineStopRevision?:string|null;knownStopRevisions?:string[];observedActivityRevision?:string|null};
function sameResumeSession(chat:any,feedback?:{nativeSessionId?:string;engine?:string;profile?:string}):boolean {
  if(!chat || !feedback)return false;
  if(feedback.nativeSessionId!==chat.nativeId)return false;
  if(feedback.engine && chat.engine && feedback.engine!==chat.engine)return false;
  if(feedback.profile && chat.profile && feedback.profile!==chat.profile)return false;
  return true;
}
function parseStopRevisionNumbers(value?:string|null):[number,number]|null {
  if(typeof value!=='string' || !value.startsWith('['))return null;
  try {
    const parsed=JSON.parse(value);
    if(!Array.isArray(parsed) || parsed[0]!=='owner-stop-v1' || parsed.length!==3)return null;
    const lanePart=parsed[1],projectPart=parsed[2];
    if(!Array.isArray(lanePart) || !Array.isArray(projectPart))return null;
    const laneRev=lanePart[2]==='baseline'?0:Number(lanePart[2]);
    const projRev=projectPart[2]==='baseline'?0:Number(projectPart[2]);
    if(!Number.isSafeInteger(laneRev) || laneRev<0 || !Number.isSafeInteger(projRev) || projRev<0)return null;
    return [laneRev,projRev];
  } catch {
    return null;
  }
}
export function resumeFeedbackSupersededByReady(chat:any,feedback?:ResumeFeedback):boolean {
  if(!chat || !feedback?.review || !sameResumeSession(chat,feedback))return false;
  const activity=validActivity(chat,chat.activity);
  const incoming=activity?.incomingEligibility;
  const current=incoming && (!hasWorkTarget(incoming) || currentWorkInspection(chat))?incoming:undefined;
  if(current?.allowed!==true)return false;
  if(feedback.controlAccepted)return true;
  const curStop=current.stopRevision;
  if(!curStop)return false;
  if(curStop===feedback.eligibility?.stopRevision)return false;
  if(curStop===feedback.baselineStopRevision)return false;
  if(Array.isArray(feedback.knownStopRevisions) && feedback.knownStopRevisions.includes(curStop))return false;
  const curNums=parseStopRevisionNumbers(curStop);
  const rejNums=parseStopRevisionNumbers(feedback.eligibility?.stopRevision);
  if(curNums && rejNums) {
    if(!(curNums[0]>=rejNums[0] && curNums[1]>=rejNums[1] && (curNums[0]>rejNums[0] || curNums[1]>rejNums[1]))) {
      return false;
    }
  } else {
    const curMs=utcTime(activity?.revision),obsMs=utcTime(feedback.observedActivityRevision);
    if(Number.isFinite(curMs) && Number.isFinite(obsMs) && curMs<obsMs)return false;
  }
  return true;
}
// A receipt confirms its own control revision, not a later Stop. Normalize
// presentation only; a different observation can offer reading, never replay.
export function currentResumeFeedback(chat:any,feedback?:ResumeFeedback):ResumeFeedback|undefined {
  if(!chat || !feedback || !sameResumeSession(chat,feedback))return;
  if(chat.status==='running' && feedback.review)return;
  const incoming=validActivity(chat,chat.activity)?.incomingEligibility;
  const current=incoming && (!hasWorkTarget(incoming) || currentWorkInspection(chat))?incoming:undefined;
  if(!feedback.controlAccepted) {
    if(resumeFeedbackSupersededByReady(chat,feedback))return;
    return feedback;
  }
  if(feedback.review && current?.allowed===true)return;
  if(current?.stopRevision) {
    if(current.stopRevision===feedback.eligibility?.stopRevision)return feedback;
    // A new verified control revision owns the visible reason and actions.
    // Discard the old receipt; this neither submits nor repeats a command.
    return;
  }
  const { t } = getActiveI18n();
  return {...feedback,text:undefined,review:true,title:t('activity.pauseInfoRefreshTitle'),
    error:t('activity.pauseMismatchError', { unknown: getResumeInspectionUnknown() }),eligibility:undefined};
}
export function resumeFailureFeedback(error:ResumeRequestError,chat:any,requestChat?:any):ResumeFeedback {
  const { locale } = getActiveI18n();
  const origin=requestChat ?? chat;
  const sameSession=!!chat && !!origin &&
    chat.id===origin.id &&
    chat.nativeId===origin.nativeId &&
    (!origin.engine || !chat.engine || chat.engine===origin.engine) &&
    (!origin.profile || !chat.profile || chat.profile===origin.profile);
  const live=sameSession?chat:origin;
  const e=parseEligibility(error?.eligibility),target=workInspectionEligibility(e);
  const foreign=target && (target.action.conversationId!==origin?.id || target.action.nativeSessionId!==origin?.nativeId);
  const liveActivity=validActivity(live,live?.activity);
  const reqActivity=validActivity(origin,origin?.activity);
  const liveStop=liveActivity?.incomingEligibility?.stopRevision ?? null;
  const reqStop=reqActivity?.incomingEligibility?.stopRevision ?? null;
  const knownStopRevisions=[...new Set([liveStop,reqStop].filter((v):v is string=>typeof v==='string' && !!v))];
  const localizedReason = e ? translateLaneEligibility(e, locale)?.reason || e.reason : undefined;
  return {error:foreign?getResumeInspectionUnknown():localizedReason || error?.message || getResumeInspectionUnknown(),
    ...(error?.resumeRejected?{review:true,...(!foreign && e?{eligibility:e}:{})}:{}),
    nativeSessionId:origin?.nativeId,
    ...(origin?.engine?{engine:origin.engine}:{}),
    ...(origin?.profile?{profile:origin.profile}:{}),
    baselineStopRevision:liveStop,
    knownStopRevisions,
    observedActivityRevision:liveActivity?.revision ?? null};
}

// Older managers persisted UI instructions in an error. The current UI decides
// which action is available; preserve the problem and the need to check it.
export function executionNoticeText(message:unknown):string {
  const { t } = getActiveI18n();
  const guard=progressGuardPresentation(message);
  if(guard)return guard.detail;
  if(applicationResultHold(message))return t('activity.appResultHold');
  const trimmed = String(message || '').trim();
  if (/^(?:Continuation held: )?autocontinue_disabled\.?$/.test(trimmed))
    return t('activity.autocontinueDisabled');
  if (/^Continuation held: [a-z_]+\.?$/.test(trimmed))
    return t('activity.pausedNeedsCheck');
  return String(message || '')
    .replace('Connection paused. Click Connect.', t('conn.unavailable'))
    .replace('Click Resume to check saved history before continuing.', t('activity.checkSavedBeforeContinue'))
    .replace('Click Resume so the agent checks the previous result instead of blindly retrying.', t('activity.checkPrevBeforeRetry'));
}

// Known saved hold only; this changes presentation and navigation, not the
// scheduler, the hold, or permissions. Old generic projections stay readable.
function applicationResultHold(message:unknown):boolean {
  return typeof message==='string' && message.trim()==='Continuation held: application_or_effect_state_unknown';
}
function presentedIncoming(chat:any,projection:ReturnType<typeof validActivity>) {
  const incoming=projection?.incomingEligibility;
  if(incoming?.code==='TASK_BLOCKED' && applicationResultHold(chat?.error))
    return eligibilityDecision('APPLICATION_UNKNOWN',incoming.stopRevision);
  return incoming;
}
// The HTTP message route rejects unresolved incoming Work in this lane. Offer
// composition only for the bound owner task and a projection with no such Work;
// uncertain incoming tasks keep their existing inspection controls.
function ownerApplicationDiagnostic(chat:any,projection:ReturnType<typeof validActivity>):boolean {
  const incoming=projection?.incomingEligibility;
  return !!projection && ['APPLICATION_UNKNOWN','TASK_BLOCKED'].includes(incoming?.code || '') &&
    applicationResultHold(chat?.error) && chat.status==='waiting_owner' && projection.execution.state==='none' &&
    typeof chat.activeTaskId==='string' && projection.openTasks.some(t=>t.id===chat.activeTaskId && t.origin==='owner') &&
    !projection.openTasks.some(t=>t.origin==='incoming' && ['uncertain','waiting_owner'].includes(t.status));
}

// A valid current owner Stop outranks a historical progress error everywhere
// the lane state is presented. An invalid projection cannot invent that priority.
export function displayedProgressGuard(chat:any) {
  const code=validActivity(chat,chat?.activity)?.incomingEligibility?.code;
  if(code==='OWNER_LANE_STOP' || code==='OWNER_PROJECT_STOP')return;
  return progressGuardPresentation(chat?.error);
}

// A report often starts with completed work and only ends with the blocker.
// Quote the relevant sentence verbatim; never infer a new status or action.
// The full report remains available in the state dialog.
export function waitingExcerpt(message:string):string {
  const text=executionNoticeText(message).trim();
  const sentences=text.split(/(?<=[.!?])\s+|\n+/u).filter(Boolean);
  return sentences.findLast(s=>/(?:\bwaiting\b|\brequired\b|\bneeded\b|\bpending\b|\bawaiting\b|\bblocked\b)/iu.test(s)) || text;
}

function waitingActivity(status:string,reason:string):ActivityState {
  const { t } = getActiveI18n();
  reason=executionNoticeText(reason);
  const labels:Record<string,string>={
    queued: t('status.queued'),
    waiting_owner: t('status.waitingYou'),
    waiting_children: t('status.waitingColleagues'),
    waiting_quota: t('status.waitingQuota'),
    retry_wait: t('status.retryWait'),
  };
  let label=labels[status];
  if(status==='waiting_owner' && /^Chain turn limit reached/.test(reason))label=t('activity.turnLimitLabel');
  else if(status==='waiting_owner' && /(?:waiting for scheduled update|awaiting update|automatic apply.*waiting)/i.test(reason))label=t('activity.waitingUpdateLabel');
  return {kind:'waiting',label,...(status !== 'waiting_owner' ? {waitKind:'technical' as const} : {}),detail:reason || (status==='waiting_owner' ? t('activity.waitingNoReasonDetail') : undefined)};
}

// List and open-chat reads can finish in either order. Both views must use the
// newest server snapshot, while retaining fields omitted by the summary API.
export function currentChatSnapshots(chats:any[], detail:any) {
  if (!detail?.id) return chats;
  const listed=chats.find(c=>c.id===detail.id);
  if (!listed) return [...chats,detail];
  // An equal-revision summary contains previews, notably a shortened error.
  const newest=newestChatSnapshot(detail,listed);
  const merged=mergeAttention(mergeActivity({...detail,...listed,...newest},detail,listed),detail,listed);
  // Chat metadata and the composed observation have independent revisions.
  // Equal chat.updatedAt must not replace a fresh permission read with old detail.
  const detailHas=Object.hasOwn(detail,'currentSession'),listedHas=Object.hasOwn(listed,'currentSession');
  if(detailHas || listedHas) {
    const detailValid=detailHas?currentSessionForChat({...merged,currentSession:detail.currentSession}):null;
    const listedValid=listedHas?currentSessionForChat({...merged,currentSession:listed.currentSession}):null;
    if(detailHas && listedHas) {
      // If cached state was previously cleared to null (e.g. after manager restart),
      // allow a fresh valid server observation to recover without requiring F5.
      if(listed.currentSession===null && detailValid) merged.currentSession=detailValid;
      else if (detailValid && listedValid) {
        const sameEpoch =
          (!detailValid.observationOrder && !listedValid.observationOrder) ||
          (!!detailValid.observationOrder?.epoch &&
            detailValid.observationOrder.epoch === listedValid.observationOrder?.epoch);
        // 116-V3-P1-01: When viewing a historical conversation in Primary, the entity-level list
        // summary carries the entity's newer current conversationId, whereas `?view=chat` carries
        // the exact observation for `detail.id`. Never let a newer sibling conversation overwrite
        // this historical conversation's own observation within the same manager epoch.
        if (
          sameEpoch &&
          detailValid.identity.conversationId === detail.id &&
          listedValid.identity.conversationId !== detail.id
        ) {
          merged.currentSession = detailValid;
          if (Object.hasOwn(detail, 'activeAudit')) merged.activeAudit = detail.activeAudit;
          if (Object.hasOwn(detail, 'activeWorkers')) merged.activeWorkers = detail.activeWorkers;
        } else {
          merged.currentSession = latestCurrentObservation([detailValid, listedValid]);
          if (merged.currentSession === listedValid && Object.hasOwn(listed, 'activeAudit')) {
            merged.activeAudit = listed.activeAudit;
          } else if (merged.currentSession === detailValid && Object.hasOwn(detail, 'activeAudit')) {
            merged.activeAudit = detail.activeAudit;
          }
          if (merged.currentSession === listedValid && Object.hasOwn(listed, 'activeWorkers')) {
            merged.activeWorkers = listed.activeWorkers;
          } else if (merged.currentSession === detailValid && Object.hasOwn(detail, 'activeWorkers')) {
            merged.activeWorkers = detail.activeWorkers;
          }
        }
      } else merged.currentSession = null;
    } else {
      merged.currentSession=detailHas?detailValid:listedValid;
    }
  }
  return chats.map(c=>c.id===detail.id?merged:c);
}

// Minimal fallback only for synthetic/unhydrated chats without server currentSession.
// All live server chats carry `currentSession.laneView` and delegate directly to `currentSessionActivity`.
function fallbackLaneActivity(chat:any, options:ActivityOptions={}):ActivityState {
  const { t } = getActiveI18n();
  if (options.available === false) return {kind:'unavailable',label:t('activity.noWorkdir')};
  const status=chat?.status, error=executionNoticeText(chat?.error);
  const owner=ownerAttention(chat,options.ownerInput===true || chat?.uiPendingOwner===true);
  const webWait=['waiting_owner','paused_by_owner','failed','reconciling','waiting_children','waiting_quota','retry_wait'].includes(status);
  if (options.terminal && !webWait) return {kind:'terminal',label:t('sessionState.terminalOpen'),detail:t('activity.terminalRunningDetail')};
  if (owner.required) {
    const label = status==='waiting_owner' ? t('activity.needsDecision') : t('status.waitingYou');
    return {kind:'waiting',waitKind:'owner',ownerRequired:true,ownerDetail:owner.detail || error,label,detail:error || owner.detail || t('activity.ownerPromptDetail')};
  }
  const guard=displayedProgressGuard(chat);
  if(guard && ['waiting_owner','failed'].includes(status))
    return {kind:'waiting',waitKind:'technical',label:guard.title,detail:guard.detail};
  if (isManualContinuation(chat))
    return {kind:'paused',label:t('activity.waitingCommand'),detail:t('activity.autocontinueDisabled')};
  if (status==='running') {
    if (chat && Object.hasOwn(chat,'activity') && validActivity(chat,chat.activity)?.execution.state!=='active')
      return {kind:'checking',label:t('activity.execUnconfirmed'),detail:t('activity.execUnconfirmedDetail')};
    return {kind:'running',label:t('status.running')};
  }
  if (status==='failed') return {kind:'failed',label:t('status.failed'),detail:error};
  if (status==='paused_by_owner') return {kind:'paused',label:t('status.pausedByYou'),detail:t('activity.pausedByOwnerDetail')};
  if (status==='reconciling' || status==='uncertain') return {kind:'checking',label:t('activity.checkingState'),detail:error};
  if (['queued','waiting_owner','waiting_children','waiting_quota','retry_wait'].includes(status)) {
    const state=waitingActivity(status,error || options.reason || '');
    return {...state,...(owner.value?.waitingFor ? {waitingFor:owner.value.waitingFor} : {}),...(status==='waiting_children' ? {waitingChildren:true} : {})};
  }
  if (options.workStatus && ['queued','waiting_owner','waiting_children','waiting_quota','retry_wait'].includes(options.workStatus))
    return waitingActivity(options.workStatus,options.reason || '');
  if (options.attention) return {kind:'waiting',label:t('activity.needsAttention'),detail:options.reason};
  if (options.pending) return {kind:'waiting',waitKind:'technical',label:t('activity.pendingExec')};
  if (status==='completed') return {kind:'completed',label:t('activity.answerReady'),detail:t('activity.answerReadyDetail')};
  return {kind:'idle',label:chat ? t('status.idle') : t('sessionState.notStarted')};
}

export function laneActivity(chat:any, options:ActivityOptions={}):ActivityState {
  const activeWorkers = chat?.activeWorkers;
  const withBackground = (state: ActivityState): ActivityState => ({
    ...state,
    ...(chat?.activeAudit ? {activeAudit: chat.activeAudit} : {}),
    ...(activeWorkers ? {activeWorkers} : {}),
  });
  if(chat && Object.hasOwn(chat,'currentSession')) {
    const state = currentSessionActivity(currentSessionForChat(chat),chat);
    return withBackground(state);
  }
  let state=fallbackLaneActivity(chat,options);
  const children=nativeChildrenState(chat);
  if(children && !state.ownerRequired && !['running','recovering','checking','terminal','unavailable','paused','failed'].includes(state.kind))state=children;
  if (activeWorkers && chat.status === 'waiting_children' && state.kind === 'waiting' && state.waitKind !== 'owner' &&
      !state.ownerRequired && !state.waitingFor?.summary?.activeCount && !state.childrenProgress &&
      !state.delegation?.waitingOn?.active && !chat.taskWait && !children) {
    state = {kind: 'waiting', waitKind: 'workers', label: workerLabel(activeWorkers, getActiveI18n().t)};
  }
  return withBackground(state);
}

// A confirmed request for the owner stays visible even while another lane
// works. Evaluate all project lanes, not only those visible under a filter.
export function projectActivity(states:{activity:ActivityState;working?:boolean}[]):ActivityState {
  const { t } = getActiveI18n();
  const owner=states.find(s=>s.activity.ownerRequired || s.activity.waitKind==='owner')?.activity;
  return (owner ? owner.waitKind==='owner' ? owner : {kind:'waiting',waitKind:'owner',ownerRequired:true,label:t('activity.needsDecision'),detail:owner.ownerDetail || owner.detail} as ActivityState : undefined)
    || states.find(s=>s.activity.activeWorkers && ['checking','paused','failed'].includes(s.activity.kind))?.activity
    || states.find(s=>s.activity.kind==='running')?.activity
    || states.find(s=>workerAccent(s.activity))?.activity
    || states.find(s=>s.working)?.activity
    || states.find(s=>s.activity.kind==='recovering')?.activity
    || states.find(s=>['waiting','failed'].includes(s.activity.kind))?.activity
    || {kind:'idle',label:t('activity.noneRunning')};
}

// A report can wait for an external operation as well as an owner decision.
// Only the exact report notice is informational; unrelated execution errors
// must keep their error presentation, even if an older task report is present.
export function taskWaitNotice(chat:any):boolean {
  if(chat?.status!=='waiting_owner' || !chat.error)return false;
  try {
    const report=JSON.parse(chat.taskState);
    return report.status==='waiting_owner' && typeof report.turnId==='string' && !!report.turnId && report.summary===chat.error;
  } catch {return false;}
}

// Waiting for an answer and stopped after an execution error share a status.
// A current server capability also admits an explicit continuation after a
// metadata repair or held-queue transfer. Live requests retain their own controls.
export function canResumeChat(chat:any, pendingRequests=0):boolean {
  if (!chat || pendingRequests>0) return false;
  if(Object.hasOwn(chat,'currentSession') && (!currentSessionForChat(chat) ||
    chat.currentSession.identity.conversationId!==chat.id || !currentCapability(chat.currentSession,'resume').allowed))return false;
  if(hasWorkTarget(chat.activity?.incomingEligibility))return false;
  if (chat.status!=='paused_by_owner' && applicationResultHold(chat.error)) return false;
  if (chat.status!=='paused_by_owner' && displayedProgressGuard(chat)) return false;
  const projection=validActivity(chat,chat.activity);
  const incoming=projection?.incomingEligibility;
  const hasIncomingQueue=!!projection && (projection.incomingQueue.workIds.length>0 || projection.queue.some((q:any)=>!!q.workId));
  const taskWaitCanContinue=chat.currentSession?.laneView?.taskWait?.canContinue===true;
  const ignoreEmptyMailDispatcherGate=taskWaitCanContinue && incoming?.code==='DISPATCHER_STOPPED' && !hasIncomingQueue;
  if(incoming && !incoming.allowed && incoming.action?.kind!=='resume_lane' && !ignoreEmptyMailDispatcherGate)return false;
  if (['paused_by_owner','failed','idle','completed'].includes(chat.status)) return true;
  return chat.status==='waiting_owner' && (Object.hasOwn(chat,'currentSession')
    ? currentCapability(chat.currentSession,'resume').allowed
    : !!chat.error && !taskWaitNotice(chat));
}

export function isManualContinuation(chat:any):boolean {
  return chat?.status==='waiting_owner' && chat.autoContinue===false &&
    /^(?:Continuation held: )?autocontinue_disabled\.?$/.test(String(chat.error || '').trim());
}

// An explicit owner command starts a turn independently of the automatic
// scheduler. It must not quietly enable automatic execution of other goals.
export type ContinuationAction={kind:'step'|'resume'|'compose'|'profile'|'project'|'inspect'|'tasks'|'work';label:string;pendingLabel:string;description:string;blocker?:WorkInspectionEligibility};
// Navigation handlers only open existing UI surfaces. Returning true prevents
// the caller from reaching the resume/step POST path.
export function navigateContinuationAction(action:ContinuationAction|undefined,handlers:{compose:()=>void;profile:()=>void;project:()=>void;inspect:()=>void;tasks:()=>void;work?:(blocker?:WorkInspectionEligibility)=>void}):boolean {
  if(!action || action.kind==='resume' || action.kind==='step')return false;
  if(action.kind==='work'){handlers.work?.(action.blocker);return true;}
  handlers[action.kind]();return true;
}
export function resumeAction(chat:any,pendingRequests=0,tOverride?:I18nContextValue['t']):ContinuationAction|undefined {
  if(!chat || pendingRequests>0 || ownerAttention(chat).required)return;
  const active = getActiveI18n();
  const t = tOverride ?? active.t;
  const locale = active.locale;
  const projection=validActivity(chat,chat.activity);
  const manualDraftOnly = chat.activity === undefined && isManualContinuation(chat);
  if(Object.hasOwn(chat,'activity') && !projection && !manualDraftOnly){
    if(hasWorkTarget(chat.activity?.incomingEligibility))return {kind:'work',label:t('activity.refreshStartInfo'),pendingLabel:t('activity.refreshStartInfo'),description:getResumeInspectionUnknown()};
    return;
  }
  if(['running','reconciling'].includes(chat.status) || projection?.execution.state==='active' || projection?.execution.state==='preparing')return;
  if(hasWorkTarget(projection?.incomingEligibility)){
    const blocker=currentWorkInspection(chat);
    const localized = blocker ? translateLaneEligibility(blocker, locale) : null;
    const label=localized?.action || t('activity.refreshStartInfo');
    return {kind:'work',label,pendingLabel:label,description:localized?.reason || getResumeInspectionUnknown(),blocker};
  }
  const incoming=presentedIncoming(chat,projection);
  const hasIncomingQueue=!!projection && (projection.incomingQueue.workIds.length>0 || projection.queue.some((q:any)=>!!q.workId));
  const taskWaitCanContinue=chat.currentSession?.laneView?.taskWait?.canContinue===true;
  const ignoreEmptyMailDispatcherGate=taskWaitCanContinue && incoming?.code==='DISPATCHER_STOPPED' && !hasIncomingQueue;
  if(ownerApplicationDiagnostic(chat,projection))return {kind:'compose',label:t('activity.writeCheckAgent'),pendingLabel:t('activity.writeCheckAgent'),
    description:t('activity.writeCheckAgentDesc')};
  if(incoming && !incoming.allowed && incoming.action.kind!=='resume_lane' && !ignoreEmptyMailDispatcherGate && !(incoming.code==='TASK_BLOCKED' && displayedProgressGuard(chat))) {
    const action=incoming.action.kind;
    const localizedIncoming = translateLaneEligibility(incoming, locale);
    if(action==='write_agent')return {kind:'compose',label:localizedIncoming?.action || incoming.action.label,pendingLabel:localizedIncoming?.action || incoming.action.label,
      description:t('activity.composeNoAutoSend')};
    if(action==='open_profile')return {kind:'profile',label:t('activity.openProfile'),pendingLabel:t('activity.openProfile'),
      description:t('activity.openProfileDesc')};
    if(action==='resume_project' && typeof chat.project==='string' && chat.project.trim())return {kind:'project',label:t('activity.manageProject'),pendingLabel:t('activity.manageProject'),
      description:t('activity.manageProjectDesc')};
    if(action==='inspect')return {kind:'inspect',label:t('activity.openProgress'),pendingLabel:t('activity.openProgress'),
      description:t('activity.openProgressDesc')};
    return;
  }
  if(incoming?.allowed && projection!.queue.some(q=>q.blockedBy==='other_work'))
    return {kind:'tasks',label:t('activity.openTasks'),pendingLabel:t('activity.openTasks'),
      description:t('activity.openTasksDesc')};
  if(['waiting_owner','failed'].includes(chat.status) && displayedProgressGuard(chat) && !taskWaitNotice(chat))
    return {kind:'compose',label:t('activity.writeAgent'),pendingLabel:t('activity.writeAgent'),description:t('activity.writeAgentDesc')};
  if(!canResumeChat(chat,pendingRequests))return;
  if(incoming && !incoming.allowed && incoming.action?.kind==='resume_lane') {
    const localizedIncoming = translateLaneEligibility(incoming, locale);
    return {kind:'resume',label:localizedIncoming?.action || incoming.action.label,pendingLabel:t('activity.resumingEllipsis'),description:localizedIncoming?.reason || incoming.reason};
  }
  if(isManualContinuation(chat)) {
    if(chat.activeTaskId && projection && projection.queue.length===0 && projection.incomingQueue.workIds.length===0)
      return {kind:'step',label:t('status.continueOneStep'),pendingLabel:t('activity.sendingCommandEllipsis'),description:t('activity.continueOneStepDesc')};
    return {kind:'compose',label:t('activity.writeCommand'),pendingLabel:t('activity.writeCommand'),description:t('activity.writeCommandDesc')};
  }
  if(chat.status==='paused_by_owner')
    return {kind:'resume',label:t('header.resumeLane'),pendingLabel:t('activity.resumingEllipsis'),description:t('activity.resumePauseDesc')};
  if(chat.currentSession?.laneView?.taskWait?.canContinue)
    return {kind:'resume',label:t('activity.continueLabel'),pendingLabel:t('activity.continuingEllipsis'),description:t('activity.continueDesc')};
  if(['idle','completed'].includes(chat.status) && projection && !projection.openTasks.length && !projection.queue.length)
    return {kind:'compose',label:t('activity.writeTask'),pendingLabel:t('activity.writeTask'),description:t('activity.writeTaskDesc')};
  return {kind:'resume',label:t('activity.checkAndContinue'),pendingLabel:t('activity.checkingContinueEllipsis'),description:t('activity.checkAndContinueDesc')};
}

// A successful HTTP response acknowledges the request, not a new native turn.
// Legacy managers return only {ok:true}; do not infer an outcome from old UI state.
export function resumeResponseFeedback(result:unknown,chat?:any):ResumeFeedback {
  const { t, locale } = getActiveI18n();
  const response=result && typeof result==='object' ? result as Record<string,unknown> : {};
  const eligibility=parseEligibility(response.eligibility);
  if(response.status==='blocked' || response.ok===false) {
    if(eligibility)return resumeFailureFeedback(Object.assign(new Error(eligibility.reason),{resumeRejected:true,eligibility}),chat);
    const guard=progressGuardPresentation(response.reason);
    return {error:guard?.detail || (typeof response.error==='string' && response.error.trim()) || t('activity.resumeNotAllowed'),nativeSessionId:chat?.nativeId};
  }
  if(response.ok===true && response.status==='accepted' && Object.hasOwn(response,'eligibility')) {
    const target=workInspectionEligibility(eligibility),foreign=target && (target.action.conversationId!==chat?.id || target.action.nativeSessionId!==chat?.nativeId);
    if(!eligibility || foreign)return {text:t('activity.commandAcceptedUnconfirmed'),error:getResumeInspectionUnknown(),review:true,nativeSessionId:chat?.nativeId};
    if(!eligibility.allowed)return {title:t('activity.pauseLiftedStillBlocked'),error:translateLaneEligibility(eligibility, locale)?.reason || eligibility.reason,eligibility,review:true,controlAccepted:true,nativeSessionId:chat?.nativeId};
    return {text:t('activity.pauseLiftedAccepted'),eligibility,controlAccepted:true,nativeSessionId:chat?.nativeId};
  }
  return {text:t('activity.requestAcceptedUnconfirmed'),nativeSessionId:chat?.nativeId};
}

export class ActivityTransitions {
  private previous=new Map<string,string>();
  update(chats:any[], connected=true) {
    if (!connected) {this.previous.clear();return [];}
    const ready:string[]=[];
    for (const chat of chats) {
      const prior=this.previous.get(chat.id), kind=laneActivity(chat).kind;
      if (prior && ['running','recovering','checking','waiting'].includes(prior) && kind==='completed') ready.push(chat.id);
    }
    this.previous=new Map(chats.map(c=>[c.id,laneActivity(c).kind]));
    return ready;
  }
}
