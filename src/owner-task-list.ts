import {createHash} from 'node:crypto';
import type {Work} from './workspace-mail.ts';
import type {TaskObligation} from './task-disposition.ts';

export type UserTaskStatus = 'pending'|'ready'|'running'|'waiting_owner'|'waiting_external'|
  'waiting_children'|'blocked'|'completed'|'cancelled'|'deferred';
export type UserTaskInspection = {
  status:UserTaskStatus;reason:string;reasonCode?:string;authoredReason?:string;
  stepProgress?:{completed:number;total:number};nextStep?:string;active?:boolean;
};
export type UserTaskItem = {
  id:string;workId:string;title:string;number?:number;status:UserTaskStatus;
  reason:string;reasonCode?:string;authoredReason?:string;stepProgress?:{completed:number;total:number};
  nextStep?:string;updatedAt:number;createdAt?:number;completedAt?:number;originMessageId?:string;
  section?:'unfinished'|'deferred'|'history';steps?:Omit<UserTaskItem,'steps'>[];
};
export type UserTaskList = {
  version:1;revision:string;chatId?:string;activeId?:string;
  current?:{id:string;title:string;status:UserTaskStatus;reason:string;reasonCode?:string;authoredReason?:string};
  items:UserTaskItem[];
};
type Inspect=(work:Work,obligationId?:string)=>UserTaskInspection;
type OriginResolver=(work:Work)=>string|undefined;
const terminal=(s:UserTaskStatus)=>s==='completed'||s==='cancelled';
export function taskOriginMessageId(work:Pick<Work,'originMessageId'|'key'>) {
  return work.originMessageId || (typeof work.key==='string' && work.key.startsWith('input-') && work.key.length>6
    ? work.key.slice(6) : undefined);
}
const reasonText:Record<string,string>={
  natural_event_not_observed:'Saved check completed. Waiting for an actual quota or dependency event; no owner action required.',
  natural_event_review_ready:'A new quota or dependency event is ready for review.',
  observation_binding_unknown:'Wait basis changed; verify the current branch.',
  authorized_obligation:'Next authorized step is ready.',
  exact_native_execution:'Task is running in the current turn.',
  bound_owner_dependency:'Owner response or action is required.',
  registered_obligations_waiting_owner:'Owner response or action is required.',
  bound_child_dependency:'Waiting for delegated work result.',
  registered_obligations_waiting_children:'Waiting for delegated work result.',
  bound_external_dependency:'Waiting for a verified external event.',
  registered_obligations_waiting_external:'Waiting for a verified external event.',
  owner_task_not_selected:'Another task is currently selected.',
  owner_or_registry_pause:'Continuation is paused by owner or project settings.',
  autocontinue_disabled:'Automatic continuation is disabled.',
  task_progress_limit:'Task retry or error limit reached.',
  task_dispatch_limit:'Task dispatch limit reached.',
  execution_unavailable:'Execution is currently unavailable.',
  technical_waiting_quota:'Waiting for available quota on an authorized account.',
  technical_retry_wait:'Continuation delayed after a technical error.',
  technical_failed:'Execution failed; verify the outcome.',
  technical_reconciling:'Checking state of an interrupted execution.',
  run_binding_unknown:'Current run is not yet confirmed.',
  execution_binding_unknown:'Current execution state is not confirmed.',
  separate_execution_hold:'Continuation held due to execution state.',
  result_awaits_successful_final:'Result awaits successful completion of the current turn.',
  nonterminal_owner_task:'Task result has not been accepted yet.',
  obligation_result_accepted:'Task result accepted.',
  owner_task_completed:'Task completed.',
  owner_task_cancelled:'Task cancelled.',
  owner_scope_unregistered:'Obligation list for this task is not registered yet.',
  scope_registration_owed:'Remaining tasks need to be clarified and registered.',
  obligation_unknown:'Task record is not verified.',
  owner_authority_unknown:'Authorization for this step is not verified.',
  dependency_unknown:'Dependency state is not verified.',
  mixed_bound_dependencies:'Waiting on different dependencies; next step needs clarification.',
  no_verified_ready_obligation:'No verified ready next step yet.',
  completion_ledger_blocked:'Remaining work items must be verified before completion.',
  task_list_readback_unknown:'Could not verify current task state.',
};
function readable(state:UserTaskInspection):UserTaskInspection {
  if(Object.hasOwn(reasonText,state.reason)){
    const {authoredReason:_dropAuth,...rest}=state;
    return {...rest,reasonCode:state.reason,reason:reasonText[state.reason]};
  }
  const text=typeof state.reason==='string'?state.reason.trim():'';
  const {reasonCode:_dropCode,authoredReason:_dropAuth,...rest}=state;
  return text
    ? {...rest,reason:state.reason,authoredReason:state.reason}
    : {...rest,reason:'Continuation held by server; reason needs clarification.'};
}

/** Display aggregation only: every readiness, wait and active fact comes from
 * the disposition engine. Completed children never accept their parent goal. */
function aggregate(own:UserTaskInspection,steps:UserTaskInspection[]):UserTaskInspection {
  if(terminal(own.status)||!steps.length)return own;
  // Grouping is presentation metadata, not inherited scheduler dependencies.
  const open=[own,...steps.filter(s=>!terminal(s.status))];
  const complete=steps.filter(s=>s.status==='completed').length;
  const stepProgress={completed:complete,total:steps.length};
  const progress=`Steps: ${complete} of ${steps.length} completed. `;
  const selected=open.find(s=>s.status==='running')||open.find(s=>s.status==='ready');
  if(selected)return {...selected,reason:progress+selected.reason,stepProgress};
  const uncertain=open.find(s=>s.status==='blocked')||open.find(s=>s.status==='pending');
  if(uncertain)return {...uncertain,reason:progress+uncertain.reason,stepProgress};
  const states=new Set(open.map(s=>s.status));
  if(states.size===1)return {...open[0],reason:progress+open[0].reason,stepProgress};
  return {status:'blocked',reasonCode:'mixed_bound_dependencies',reason:progress+'Remaining steps wait on different dependencies; there is no single next action yet.',stepProgress};
}

/** Pure projection over detached journal rows. It neither changes the registry
 * nor calls final/queue/send, and legacy phase metadata is never migrated. */
export function projectOwnerTaskList(works:readonly Work[],inspect:Inspect,resolveOrigin?:OriginResolver):UserTaskList {
  const items:UserTaskList['items']=[],active=new Set<string>(),current:NonNullable<UserTaskList['current']>[]=[];
  const number=(value:number|undefined)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0?{number:value}:{};
  // Remove only a redundant, explicitly registered visible number. IDs are never parsed from prose.
  const title=(value:string,n:number|undefined)=>n===undefined?value:
    value.replace(new RegExp('^(?:#|\\u2116)\\s*'+n+'(?:\\s*[.:\\u2013\\u2014-]\\s*|\\s+)'), '').trim()||value;
  for(const work of works) {
    const obligations=work.ownerScope?.obligations||[];
    const goals=obligations.filter(o=>o.kind==='task')
      .slice().sort((a,b)=>a.priority-b.priority||a.id.localeCompare(b.id));
    const updatedAt=Number.isFinite(work.updatedAt)?work.updatedAt:work.createdAt;
    const originMessageId=resolveOrigin?resolveOrigin(work):work.originMessageId;
    const workTerminal=work.status==='completed'||work.status==='cancelled';
    const metadata=(includeWorkCompleted:boolean)=>({
      updatedAt,
      ...(Number.isFinite(work.createdAt)?{createdAt:work.createdAt}:{}),
      ...(includeWorkCompleted&&workTerminal&&Number.isFinite(work.completedAt)?{completedAt:work.completedAt}:{}),
      ...(originMessageId?{originMessageId}:{}),
    });
    // Historical terminal results predate ownerScope; both agent and UI must see the same result.
    const workState=readable(work.status==='completed'||work.status==='cancelled'
      ?{status:work.status,reason:'owner_task_'+work.status}:inspect(work));
    if(workState.active)current.push({id:work.id,title:work.title||'Current task',
      status:workState.status,reason:workState.reason,
      ...(workState.reasonCode?{reasonCode:workState.reasonCode}:{}),
      ...(workState.authoredReason?{authoredReason:workState.authoredReason}:{})});
    const row=(id:string,label:string,state:UserTaskInspection,n?:number,isWorkRow=false):UserTaskItem=>({
      id,workId:work.id,title:title(label,n),...number(n),status:state.status,reason:state.reason,
      ...(state.reasonCode?{reasonCode:state.reasonCode}:{}),
      ...(state.authoredReason?{authoredReason:state.authoredReason}:{}),
      ...(state.stepProgress?{stepProgress:state.stepProgress}:{}),
      ...(state.nextStep?{nextStep:state.nextStep}:{}),...metadata(isWorkRow&&terminal(state.status)),
      section:terminal(state.status)?'history':'unfinished'});
    if(!goals.length) {
      items.push(row(work.id,work.title||'Current task',workState,undefined,true));
      if(workState.active)active.add(work.id);
    }
    const inspected=new Map<string,UserTaskInspection>();
    const stateOf=(o:TaskObligation)=>{
      let value=inspected.get(o.id);
      if(!value){value=readable(inspect(work,o.id));inspected.set(o.id,value);}
      return value;
    };
    for(const goal of goals) {
      const own=stateOf(goal),children=obligations.filter(o=>o.kind!=='task'&&o.parentTaskId===goal.id),
        steps=children.map(stateOf);
      const state=aggregate(own,steps),id=work.id+':'+goal.id;
      items.push({...row(id,goal.title,state,goal.displayNumber,false),
        ...(children.length?{steps:children.map((step,i)=>row(work.id+':'+step.id,step.title,steps[i],undefined,false))}:{})});
      if(!terminal(state.status)&&(own.active||steps.some(s=>s.active)))active.add(id);
    }
    for(const deferred of work.ownerScope?.deferredTasks||[]) {
      const link=deferred.satisfiedBy,target=link?obligations.find(o=>o.id===link.obligationId):undefined;
      const completed=!!link && work.origin==='chat' && link.taskId===work.id && target?.state==='accepted';
      items.push({id:work.id+':'+deferred.id,workId:work.id,title:title(deferred.title,deferred.displayNumber),
        ...number(deferred.displayNumber),status:completed?'completed':'deferred',
        reason:completed?'Deferred task result accepted.':deferred.reason,
        ...(!completed && typeof deferred.reason==='string' && deferred.reason.trim()?{authoredReason:deferred.reason}:{}),
        ...metadata(false),section:completed?'history':'deferred'});
    }
  }
  const order={unfinished:0,deferred:1,history:2};
  const activeId=active.size===1?[...active][0]:undefined;
  items.sort((a,b)=>order[a.section!]-order[b.section!]||
    (a.section==='history'?b.updatedAt-a.updatedAt:
      Number(b.id===activeId)-Number(a.id===activeId)||
      (a.number!==undefined&&b.number!==undefined?a.number-b.number:
        a.number!==undefined?-1:b.number!==undefined?1:0)));
  const value={version:1 as const,...(activeId?{activeId}:{}),
    ...(current.length===1?{current:current[0]}:{}),items};
  return {...value,revision:createHash('sha256').update(JSON.stringify(value)).digest('hex')};
}
