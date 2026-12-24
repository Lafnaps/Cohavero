import {createHash} from 'node:crypto';
import type {ActiveRun} from './entity-session.ts';
import type {Conversation, EntitySpec, Message} from './types.ts';
import {validLaneEligibilityAny,validOwnerStop,eligibilityDecision,type AnyLaneEligibility,type LaneEligibility,type OwnerStopRecord} from './lane-availability.ts';
import {projectLaneView, type BlockingIncomingWorkView, type LaneContinuationMode, type LaneDelegation, type LaneView, type OwnerReconcileConfirmView, type TaskWaitView} from './lane-view.ts';
import {sameLane} from './lane-identity.ts';

export type CurrentAction = 'history'|'send'|'steer'|'interrupt'|'pauseQueue'|'resume'|'transfer';
export type SessionCapability = {status:'supported'|'unsupported'|'unknown';allowed:boolean|null;reason:string};
export type SessionActivityObservation={version:1;conversationId:string;nativeSessionId:string|null;engine:string;profile:string;hostId:string|null;
  phase:'starting'|'sending'|'awaiting_ack'|'accepted'|'running'|'finishing'|'finished'|'changing'|'recovering'|'unknown';
  inputId:string|null;source:'manager_transition'|'execution_binding'|'exact_execution';reason:string};

/** Read-only evidence. A chat-keyed preparation promise cannot identify a queued
 * input. Only the existing dispatch binding may name the pre-ACK actor. */
export function projectSessionActivity(c:Conversation,facts:{starting:boolean;pumping:boolean;finishing:boolean;changing:boolean;recovering:boolean;
  stopped:boolean;uncertain:boolean;running:boolean;input?:Message|null;pending?:Message|null;
  agent?:{conversation:Pick<Conversation,'id'|'nativeId'|'engine'|'profile'|'executionHostId'>;profile:string;turnId:string;closed:boolean}}):SessionActivityObservation|undefined {
  if(facts.stopped)return;
  const value=(phase:SessionActivityObservation['phase'],reason:string,inputId:string|null=null,source:SessionActivityObservation['source']='manager_transition'):SessionActivityObservation=>
    ({version:1,conversationId:c.id,nativeSessionId:c.nativeId||null,engine:c.engine,profile:c.profile,hostId:c.executionHostId||null,phase,inputId,source,reason});
  if(facts.uncertain)return value('unknown','Current operation outcome needs reconciliation; resend is disabled.');
  if(facts.changing)return value('changing','Session transition in progress; specific input is unconfirmed.');
  if(facts.recovering)return value('recovering','Checking worker state after recovery.');
  if(facts.starting)return value('starting','Connecting worker to send input. Specific input is not confirmed yet.');
  const b=c.executionBinding,e=c.currentExecution,m=facts.input,p=facts.pending,a=facts.agent;
  const bound=!!c.nativeId&&b?.nativeSessionId===c.nativeId&&b.engine===c.engine&&b.profile===c.profile&&b.executionHostId===(c.executionHostId||null)&&
    (c.engine!=='gemini'||!!c.profileBinding&&JSON.stringify(b.profileBinding)===JSON.stringify(c.profileBinding));
  const agent=!!a&&!a.closed&&a.conversation.id===c.id&&a.conversation.nativeId===c.nativeId&&a.conversation.engine===c.engine&&
    a.conversation.profile===c.profile&&a.profile===c.profile&&(a.conversation.executionHostId||null)===(c.executionHostId||null);
  const exact=bound&&e?.conversationId===c.id&&e.nativeSessionId===c.nativeId&&m?.conversationId===c.id&&e.inputId===m.id&&!!e.turnId&&e.turnId===m.nativeTurnId;
  if(exact&&facts.running&&agent&&e.phase==='running'&&m.status==='accepted')return value('running','Confirmed input is running. A new message does not change its binding.',m.id,'exact_execution');
  if(exact&&e.phase==='finished'&&['completed','interrupted','failed','cancelled'].includes(m.status))return value(facts.finishing?'finishing':'finished',facts.finishing?'Saving result of the confirmed input.':'Last confirmed input finished.',m.id,'exact_execution');
  if(facts.finishing)return value('finishing','Manager is finishing processing; input binding is unconfirmed.');
  if(bound&&agent&&p?.id===b?.pendingInputId&&p?.conversationId===c.id&&p.status==='sending'&&!p.nativeTurnId&&!e&&facts.pumping&&c.status==='running'&&!c.error) {
    const waiting=c.engine==='gemini'&&a!.turnId==='gemini-'+p.id;
    return value(waiting?'awaiting_ack':'sending',waiting?'Input delivered to adapter; awaiting engine acknowledgement.':'Preparing delivery of input to engine; acknowledgement pending.',p.id,'execution_binding');
  }
  if(exact&&agent&&m.status==='accepted'&&e.phase==='running'&&c.status==='running'&&!c.error)return value('accepted','Input acknowledged; execution is not yet confirmed by the current projection.',m.id,'exact_execution');
  if(facts.pumping)return value('unknown','Manager is processing input; exact phase and binding are not yet confirmed.');
}

export interface CurrentSessionObservation {
  schemaVersion:1; revision:string; controlRevision:string; observedAt:string;
  observationOrder?:{epoch:string;sequence:number};
  processObservedAt?:string;
  processObservation?:'not_sampled';
  processFreshness?:'current'|'stale'|'unobserved';
  identity:{scope?:'entity_lane'|'personal_conversation';projectId:string;entityId:string|null;entityName:string;conversationId:string|null;
    engine:string|null;profile:string|null;nativeSessionId:string|null;hostId:string|null;
    runId:string|null;processIncarnation:string|null};
  execution:{kind:'external_run'|'managed'|'saved'|'unknown';state:'observed'|'running'|'idle'|'absent'|'unknown';reason:string;activity?:SessionActivityObservation};
  ownership:{mode:'external'|'managed'|'saved'|'unknown';reason:string};
  revisions:{owner:string|null;process:string|null;hostJournal:string|null;source:string|null};
  capabilities:Record<CurrentAction,SessionCapability>;
  policy:CurrentSessionPolicy;
  laneView?:LaneView;
  attention?:any;
  history:any;
}

/** One manager-process counter orders compositions, independently of a cached
 * process sample. It grants no authority and never changes semantic/control hashes. */
export function currentSessionSequencer(epoch:string,now:()=>number=Date.now) {
  let sequence=0;
  return (observation:CurrentSessionObservation,processObservedAt:string):CurrentSessionObservation=>{
    if(!epoch||sequence>=Number.MAX_SAFE_INTEGER)throw Error('Invalid current-session observation sequence');
    return {...observation,observedAt:new Date(now()).toISOString(),processObservedAt,
      observationOrder:{epoch,sequence:++sequence}};
  };
}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sameNative=(c:Conversation,active:ActiveRun)=>c.engine===active.engine && c.profile===active.profile && c.nativeId===active.sessionId;

/** Selection never starts or resumes a session and never adopts another host's native UUID. */
export function selectCurrentConversation(spec:Pick<EntitySpec,'id'|'project'|'entity'|'engines'|'lastEngine'|'defaultEngine'>,
  active:ActiveRun|null,conversations:readonly Conversation[],managedIds:ReadonlySet<string>):Conversation|undefined {
  const scoped=conversations.filter(c=>sameLane(c,spec));
  const order=(list:Conversation[])=>list.sort((a,b)=>Number(managedIds.has(b.id))-Number(managedIds.has(a.id)) ||
    Number(a.released)-Number(b.released) || b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))[0];
  if(active)return order(scoped.filter(c=>sameNative(c,active)));
  const managed=scoped.filter(c=>managedIds.has(c.id));
  if(managed.length===1)return managed[0];
  if(managed.length>1)return undefined;
  const engine=spec.lastEngine||spec.defaultEngine||'codex',saved=spec.engines[engine];
  return order(scoped.filter(c=>c.engine===engine && c.profile===saved.profile && (c.nativeId||'')===(saved.sessionId||'')));
}

function semanticPolicyControl(ctrl: CurrentSessionPolicy['control']) {
  return {
    state: ctrl.state,
    code: ctrl.code,
    scope: ctrl.scope,
    targetId: ctrl.targetId,
    stopRevision: ctrl.stopRevision,
    autoContinue: ctrl.autoContinue,
    released: ctrl.released,
  };
}

function semanticLaneViewDigestInput(lv: LaneView) {
  return {
    version: lv.version,
    runState: lv.runState,
    paused: lv.paused,
    pauseScope: lv.pauseScope,
    externalTerminal: lv.externalTerminal,
    historical: lv.historical,
    mode: lv.mode,
    labelCode: lv.labelCode ?? null,
    pillCode: lv.pillCode ?? null,
    labelParams: lv.labelParams ?? null,
    stopping: lv.stopping,
    blockers: lv.blockers.map((b) => ({code: b.code, targetId: b.targetId})),
    childrenProgress: lv.childrenProgress ?? null,
    delegation: lv.delegation ?? null,
    taskWait: lv.taskWait
      ? {
          kind: lv.taskWait.kind,
          taskId: lv.taskWait.taskId,
          isApiError: lv.taskWait.isApiError ?? false,
          apiError: lv.taskWait.apiError
            ? {
                code: lv.taskWait.apiError.code,
                summary: lv.taskWait.apiError.summary,
                kind: lv.taskWait.apiError.kind ?? null,
                resetIn: lv.taskWait.apiError.resetIn ?? null,
                resetAt: lv.taskWait.apiError.resetAt ?? null,
              }
            : null,
          resumeAt: lv.taskWait.resumeAt ?? null,
          decisionKey: lv.taskWait.decisionKey ?? null,
          unfinishedSteps: lv.taskWait.unfinishedSteps ?? null,
          limitKind: lv.taskWait.limitKind ?? null,
          used: lv.taskWait.used ?? null,
          limit: lv.taskWait.limit ?? null,
          canRunNow: lv.taskWait.canRunNow ?? false,
          canContinue: lv.taskWait.canContinue ?? false,
        }
      : null,
    blockedChildDecisions: lv.blockedChildDecisions?.map(({workId, conversationId, updatedAt, reportMessageId, overrideActions}) =>
      [workId, conversationId, updatedAt, reportMessageId, overrideActions.canResume, overrideActions.canCancel, overrideActions.canCancelAndSend]),
    blockingIncomingWork: lv.blockingIncomingWork
      ? {
          id: lv.blockingIncomingWork.id,
          status: lv.blockingIncomingWork.status,
          fromEntity: lv.blockingIncomingWork.fromEntity,
          parentWorkId: lv.blockingIncomingWork.parentWorkId,
          parentOwned: lv.blockingIncomingWork.parentOwned,
          updatedAt: lv.blockingIncomingWork.updatedAt,
          failureKind: lv.blockingIncomingWork.failureKind ?? null,
          failureDetail: lv.blockingIncomingWork.failureDetail
            ? {
                code: lv.blockingIncomingWork.failureDetail.code ?? null,
                summary: lv.blockingIncomingWork.failureDetail.summary ?? null,
                resetIn: lv.blockingIncomingWork.failureDetail.resetIn ?? null,
                resetAt: lv.blockingIncomingWork.failureDetail.resetAt ?? null,
              }
            : null,
          hadExternalToolCalls: lv.blockingIncomingWork.hadExternalToolCalls ?? null,
          overrideActions: lv.blockingIncomingWork.overrideActions
            ? {
                canResume: lv.blockingIncomingWork.overrideActions.canResume,
                canCancel: lv.blockingIncomingWork.overrideActions.canCancel,
                canCancelAndSend: lv.blockingIncomingWork.overrideActions.canCancelAndSend,
              }
            : null,
        }
      : null,
    ownerReconcileConfirm: lv.ownerReconcileConfirm
      ? {
          allowed: lv.ownerReconcileConfirm.allowed,
          messageIds: lv.ownerReconcileConfirm.messageIds,
          reconcileAttempted: lv.ownerReconcileConfirm.reconcileAttempted,
        }
      : null,
    ownerRequired: lv.ownerRequired,
    canSwitchEngine: lv.canSwitchEngine,
  };
}

export function semanticCapabilities(
  capabilities: Record<string, {status: string; allowed: boolean | null}>,
): Record<string, {status: string; allowed: boolean | null}> {
  return Object.fromEntries(
    Object.entries(capabilities).map(([k, v]) => [k, {status: v.status, allowed: v.allowed}]),
  );
}

export function observeCurrentSession(input:{spec:Pick<EntitySpec,'id'|'project'|'entity'|'engines'|'lastEngine'|'defaultEngine'>;
  conversation?:Conversation;active:ActiveRun|null;discoveryError?:string|null;observedAt:string;localHostId:string;
  managed:boolean;managedRunning?:boolean;activity?:SessionActivityObservation;attention?:any;delegation?:LaneDelegation;
  blockedChildDecisions?: LaneView['blockedChildDecisions'];
  taskWait?:TaskWaitView;continuationMode?:LaneContinuationMode;blockingIncomingWork?:BlockingIncomingWorkView;ownerReconcileConfirm?:OwnerReconcileConfirmView;
  policy:CurrentSessionPolicy;history?:any;allowed?:Partial<Record<CurrentAction,boolean|null>>;
  actionReasons?:Partial<Record<CurrentAction,string>>;transferVerified?:boolean;bridgeVerified?:boolean}):CurrentSessionObservation {
  const {spec,conversation:c,active,policy}=input;
  const engine=active?.engine||c?.engine||spec.lastEngine||spec.defaultEngine||null;
  const localGemini=engine==='gemini'&&!c?.executionHostId;
  const saved=engine==='codex'||engine==='claude'||localGemini?spec.engines[engine as 'codex'|'claude'|'gemini']:undefined;
  const error=input.discoveryError || null;
  const kind=error?'unknown':active?'external_run':input.managed?'managed':c?'saved':'unknown';
  const identity={scope:(spec.entity?'entity_lane':'personal_conversation') as 'entity_lane'|'personal_conversation',projectId:spec.project,entityId:spec.entity?(spec.id||c?.entityId||null):null,entityName:spec.entity,
    conversationId:c?.id||null,engine,profile:active?.profile||c?.profile||saved?.profile||null,
    nativeSessionId:active?.sessionId||c?.nativeId||saved?.sessionId||null,
    hostId:input.localHostId,
    runId:active?.runId||null,processIncarnation:active?digest([input.localHostId,active.runId,active.pid,active.creationTime||null,active.executable||null]):null};
  const capability=(action:CurrentAction,status:SessionCapability['status'],reason:string):SessionCapability=>({status,
    allowed:status==='supported'?(input.allowed?.[action]??false):status==='unknown'?null:false,
    reason:input.actionReasons?.[action]||reason});
  const hasAdapter=engine==='codex'||engine==='claude'||localGemini;
  const managedTransport=!!c && !active && !error && hasAdapter;
  const externalReason='Terminal RUN is read-only from the web UI. Send input in that terminal or transfer separately.';
  const unknownReason=error || 'Current worker is unconfirmed.';
  const capabilities:Record<CurrentAction,SessionCapability>={
    history:capability('history',identity.nativeSessionId||c?'supported':'unknown','Saved canonical history is available; completeness is reported separately.'),
    send:capability('send',active?'unsupported':managedTransport?'supported':'unknown',active?externalReason:managedTransport?'Message enters the single queue of the current managed chat.':unknownReason),
    steer:capability('steer',engine!=='codex'?'unsupported':active?'unsupported':managedTransport?'supported':'unknown',active?externalReason:'Steering requires a confirmed active Codex turn.'),
    interrupt:capability('interrupt',active?'unsupported':c&&!error&&hasAdapter?'supported':'unknown',active?externalReason:
      'Stop applies to this managed chat and records an explicit pause.'),
    pauseQueue:capability('pauseQueue',c&&!error?'supported':'unknown','Pause the web chat queue; external RUN is not stopped.'),
    resume:capability('resume',active?'unsupported':managedTransport?'supported':'unknown',active?externalReason:'Resuming verifies the current pause and any unfinished operations.'),
    transfer:capability('transfer','unsupported','Transfer requires an exact RUN, ownership check, and explicit confirmation.'),
  };
  const execution:CurrentSessionObservation['execution']={kind,state:error?'unknown':active?'observed':input.managed?(input.managedRunning?'running':'observed'):c?'absent':'unknown',
    reason:error|| (active?'External RUN process observed; this does not confirm an active turn.':input.managed?'Worker belongs to the managed chat.':'No live worker observed; saved history is available.')};
  const activity=input.activity;
  if(!error&&!active&&activity&&activity.conversationId===identity.conversationId&&activity.nativeSessionId===identity.nativeSessionId&&
    activity.engine===identity.engine&&activity.profile===identity.profile)Object.assign(execution,{activity,reason:activity.reason});
  const ownership:CurrentSessionObservation['ownership']={mode:error?'unknown':active?'external':input.managed?'managed':c?'saved':'unknown',reason:active?externalReason:execution.reason};
  const revisions={owner:policy.control.stopRevision,process:identity.processIncarnation,hostJournal:null,source:input.history?.revision||null};
  // Semantic control fence (P1-2): excludes display/localized strings so copy or language changes
  // never alter controlRevision, while any control/stop/binding change invalidates it immediately.
  const controlRevision=digest([identity,ownership.mode,semanticPolicyControl(policy.control),c?.ownerStop||null,c?.agentLaneBinding||null,c?.canonicalBinding||null,null,null]);
  const history=input.history||{state:'unavailable',revision:'unregistered',reason:'Source is not registered yet; observation does not start a native turn.'};
  // Display text never changes eligibility or the action fence computed above.
  const busyReason=execution.activity?.reason||'Manager is busy with the current operation; phase and input binding are unconfirmed.';
  const displayPolicy={...policy,control:policy.control.code==='BUSY'?{...policy.control,reason:busyReason}:policy.control,
    blockers:policy.blockers?.map(b=>b.code==='BUSY'?{...b,reason:busyReason}:b)};
  const projectOrEntityBlocked=!!(
    ['OWNER_PROJECT_STOP','LEGACY_PROJECT_PAUSE_UNKNOWN','LEGACY_PAUSE_UNKNOWN','OWNER_LANE_STOP','HOST_UNAVAILABLE'].includes(policy.control.code) ||
    policy.blockers?.some(b=>['OWNER_PROJECT_STOP','LEGACY_PROJECT_PAUSE_UNKNOWN','LEGACY_PAUSE_UNKNOWN','OWNER_LANE_STOP','HOST_UNAVAILABLE'].includes(b.code))
  );
  const unstarted=!c && !active && !error && !projectOrEntityBlocked;
  const laneView=projectLaneView(
    {identity,execution,policy:displayPolicy,attention:input.attention},
    c,
    input.delegation,
    {unstarted,blockedChildDecisions:input.blockedChildDecisions,taskWait:input.taskWait,continuationMode:input.continuationMode,blockingIncomingWork:input.blockingIncomingWork,ownerReconcileConfirm:input.ownerReconcileConfirm},
  );
  // Semantic revision (P1-2): omits localizable display copy (title/reason/label/pillLabel) while
  // hashing all structural states, codes, bindings, revisions, capability booleans, and counters.
  const capSemantics = semanticCapabilities(capabilities);
  const semanticExecution = {
    kind: execution.kind,
    state: execution.state,
    activity: execution.activity
      ? {
          phase: execution.activity.phase,
          inputId: execution.activity.inputId,
          source: execution.activity.source,
        }
      : null,
  };
  const semanticPolicy = {
    control: semanticPolicyControl(displayPolicy.control),
    blockers: (displayPolicy.blockers || []).map((b) => ({
      code: b.code,
      scope: b.scope,
      targetId: b.targetId,
      stopRevision: b.stopRevision,
      actionKind: b.action.kind,
      workId: b.action.workId ?? null,
      workRevision: b.action.workRevision ?? null,
    })),
    task: {
      scopeConversationId: displayPolicy.task.scopeConversationId,
      activeTaskId: displayPolicy.task.activeTaskId,
      items: displayPolicy.task.items.map((t) => ({id: t.id, status: t.status, origin: t.origin ?? null})),
    },
  };
  const semanticHistory = {
    state: history.state ?? null,
    revision: history.revision ?? null,
  };
  const revision=digest([
    identity,
    semanticExecution,
    ownership.mode,
    revisions,
    capSemantics,
    semanticPolicy,
    semanticLaneViewDigestInput(laneView),
    semanticHistory,
  ]);
  return {schemaVersion:1,revision,controlRevision,observedAt:input.observedAt,identity,execution,ownership,revisions,capabilities,policy:displayPolicy,laneView,history,attention:input.attention};
}

type PolicyConversation={id:string;status?:string;activeTaskId?:string;autoContinue?:boolean;released?:boolean};
type ObservedTask={id:string;status:string;origin?:string;title?:string;reason?:string};
export type CurrentSessionBlocker={code:string;title:string;reason:string;scope:string;targetId:string;
  action:LaneEligibility['action'];stopRevision:string|null};
type PolicyFacts={laneStop?:OwnerStopRecord|null;projectStop?:OwnerStopRecord|null;
  effectBlocker?:AnyLaneEligibility|null};

export type CurrentSessionPolicy={
  control:{state:'open'|'held'|'unknown';code:string;title:string;reason:string;scope:string;
    targetId:string;stopRevision:string|null;autoContinue:boolean|null;released:boolean};
  task:{scopeConversationId:string;activeTaskId:string|null;items:ObservedTask[]};
  blockers?:CurrentSessionBlocker[];
};

/** Read projection only. Existing admission owns authority; process presence and
 * a task's recorded status never clear a hold or admit a new command. */
export function projectCurrentPolicy(c:PolicyConversation,incomingEligibility?:AnyLaneEligibility|null,
  openTasks:readonly ObservedTask[]=[],facts:PolicyFacts={}):CurrentSessionPolicy {
  const decision=validLaneEligibilityAny(incomingEligibility)?incomingEligibility:undefined;
  const legacyHeld=c.status==='paused_by_owner' || c.released===true;
  const blockers:CurrentSessionBlocker[]=[];
  const add=(value:AnyLaneEligibility|undefined|null,targetId=c.id)=>{
    if(!value||value.allowed||blockers.some(b=>b.code===value.code&&b.scope===value.scope&&b.targetId===targetId))return;
    const reasonText=value.version===2 && value.detail?`${value.reason} ${value.detail}`:value.reason;
    blockers.push({code:value.code,title:value.title,reason:reasonText,scope:value.scope,targetId,
      action:{...value.action},stopRevision:value.stopRevision});
  };
  add(facts.effectBlocker);add(decision);
  if(validOwnerStop(facts.laneStop)&&facts.laneStop.stopped)add(eligibilityDecision('OWNER_LANE_STOP',decision?.stopRevision),facts.laneStop.targetId);
  if(validOwnerStop(facts.projectStop)&&facts.projectStop.stopped)add(eligibilityDecision('OWNER_PROJECT_STOP',decision?.stopRevision),facts.projectStop.targetId);
  const rank=(code:string)=>['RESULT_UNKNOWN','APPLICATION_UNKNOWN','AVAILABILITY_UNKNOWN'].includes(code)?0:
    ['OWNER_LANE_STOP','OWNER_PROJECT_STOP'].includes(code)?1:code==='DISPATCHER_STOPPED'?9:2;
  blockers.sort((a,b)=>rank(a.code)-rank(b.code));
  return {
    control:{
      state:decision?(decision.allowed?'open':'held'):legacyHeld?'held':'unknown',
      code:decision?.code || (c.released?'SESSION_RELEASED':legacyHeld?'LEGACY_PAUSE_UNKNOWN':'AVAILABILITY_UNKNOWN'),
      title:decision?.title || (c.released?'Web session released':legacyHeld?'Pause source unconfirmed':'Launch admission unconfirmed'),
      reason:decision?.reason || (c.released?'The saved web session was released. This does not authorize a new launch.'
        :legacyHeld?'A prior pause is saved. Its scope and source need verification; automatic continuation is disabled.'
        :'No confirmed admission decision. Observing a session does not authorize a launch.'),
      scope:decision?.scope || 'lane',targetId:c.id,stopRevision:decision?.stopRevision || null,
      autoContinue:typeof c.autoContinue==='boolean'?c.autoContinue:null,released:c.released===true,
    },
    blockers,
    task:{scopeConversationId:c.id,activeTaskId:c.activeTaskId || null,
      items:openTasks.map(t=>({id:t.id,status:t.status,...(t.origin?{origin:t.origin}:{}),...(t.title?{title:t.title.slice(0,300)}:{}),...(t.reason?{reason:t.reason.slice(0,1000)}:{})}))},
  };
}
