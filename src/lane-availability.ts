/** Shared server/UI contract. Pure observations and owner-control transitions;
 * no storage, native calls, policy edits, scheduling or effect admission. */
export type OwnerStopScope='lane'|'project';
export type OwnerStopRecord={
  version:1;scope:OwnerStopScope;targetId:string;revision:number;previousRevision:number;
  stopped:boolean;operationId:string;action:'stop'|'resume';at:string;source:'owner_http';
};
export type StopControl='open'|'paused'|'released'|'unknown';
export type StopSnapshot={laneId:string;projectId:string;lane?:OwnerStopRecord|null;project?:OwnerStopRecord|null;
  laneControl?:StopControl;projectControl?:StopControl};
export type OwnerStopCommand={scope:OwnerStopScope;targetId:string;expectedRevision:number;
  operationId:string;action:'stop'|'resume';at:string};
export type LaneEligibilityScope='lane'|'project'|'task'|'account'|'host'|'system';
export type LaneEligibilityAction={kind:'resume_lane'|'resume_project'|'open_profile'|'inspect'|'wait'|'write_agent'|'none';label:string;workId?:string;conversationId?:string;nativeSessionId?:string;workRevision?:string;effect?:'read_only'};

const presentationsV2={
  READY:{scope:'lane',title:'Lane available',reason:'No turn is running. The account, host and session ownership are checked before dispatch.',action:{kind:'none',label:''}},
  OWNER_LANE_STOP:{scope:'lane',title:'Paused by you',reason:'You stopped this lane. Resuming it still requires separate admission checks for queued and previous assignments.',action:{kind:'resume_lane',label:'Resume lane'}},
  OWNER_PROJECT_STOP:{scope:'project',title:'Project paused by you',reason:'You stopped this project. Resuming a lane does not lift the project stop.',action:{kind:'resume_project',label:'Resume project'}},
  LEGACY_PAUSE_UNKNOWN:{scope:'lane',title:'Pause source unconfirmed',reason:'Check who paused this lane. Automatic continuation is disabled.',action:{kind:'inspect',label:'Check pause'}},
  LEGACY_PROJECT_PAUSE_UNKNOWN:{scope:'project',title:'Project pause source unknown',reason:'Check project controls to determine why the project is paused.',action:{kind:'inspect',label:'Check project'}},
  SESSION_RELEASED:{scope:'lane',title:'Session released',reason:'The worker connection was released. This neither confirms an owner stop nor authorizes a new launch.',action:{kind:'inspect',label:'Check connection'}},
  MODEL_CHANGED:{scope:'lane',title:'Model changed',reason:'The connection was released after model selection. Check the worker before launching again.',action:{kind:'inspect',label:'Check worker'}},
  TASK_AUTOCONTINUE_DISABLED:{scope:'task',title:'Automatic continuation off',reason:'Automatic steps are off for this task. Independent incoming assignments may still run.',action:{kind:'write_agent',label:'Message agent'}},
  BUSY:{scope:'lane',title:'Worker busy',reason:'The previous turn is running. The new assignment stays queued until the worker is confirmed free.',action:{kind:'wait',label:'Wait for completion'}},
  RESULT_UNKNOWN:{scope:'task',title:'Result unconfirmed',reason:'Check the saved receipt for the previous run. Do not run it again before reconciliation.',action:{kind:'inspect',label:'Check result'}},
  APPLICATION_UNKNOWN:{scope:'task',title:'Check application',reason:'The outcome is unknown. Check the saved state of this attempt. Do not apply it again.',action:{kind:'inspect',label:'Check application'}},
  APPLICATION_WAIT:{scope:'task',title:'Applying changes',reason:'A confirmed attempt is in progress. Continuation depends on its saved result.',action:{kind:'wait',label:'Wait for result'}},
  QUOTA_WAIT:{scope:'account',title:'Waiting for quota',reason:'The selected account has insufficient quota. Wait for renewal or choose an available account.',action:{kind:'open_profile',label:'Open account'}},
  AUTH_REQUIRED:{scope:'account',title:'Sign-in required',reason:'Sign in to the selected account and check its state again.',action:{kind:'open_profile',label:'Open account'}},
  HOST_UNAVAILABLE:{scope:'host',title:'Host unavailable',reason:'Check the worker host connection. This does not indicate an owner stop.',action:{kind:'inspect',label:'Check host'}},
  LEASE_BUSY:{scope:'lane',title:'Session busy',reason:'Another worker or RUN holds this session. Wait for confirmed release. No relaunch is in progress.',action:{kind:'inspect',label:'Check session'}},
  OWNER_RESPONSE_REQUIRED:{scope:'task',title:'Owner response required',reason:'This task is waiting for an answer to a saved question.',action:{kind:'write_agent',label:'Reply to agent'}},
  TASK_BLOCKED:{scope:'task',title:'Task held by safeguard',reason:'Check the saved reason first. Normal continuation cannot remove this hold.',action:{kind:'inspect',label:'Check reason'}},
  DISPATCHER_STOPPED:{scope:'system',title:'Dispatcher stopped',reason:'The dispatcher is not accepting new runs. Check its state. The queue is saved.',action:{kind:'inspect',label:'Check dispatcher'}},
  REGISTRY_ERROR:{scope:'system',title:'Check binding',reason:'The entity or registry binding is unconfirmed. Launch is blocked until it is fixed.',action:{kind:'inspect',label:'Check binding'}},
  REVISION_CHANGED:{scope:'lane',title:'Controls changed',reason:'A newer stop or resume command invalidated the previous check. Refresh the state.',action:{kind:'inspect',label:'Refresh state'}},
  AVAILABILITY_UNKNOWN:{scope:'lane',title:'Availability unconfirmed',reason:'The manager could not verify lane readiness. The agent must check the saved state. Relaunch is unavailable.',action:{kind:'inspect',label:'Check state'}},
} as const;

export type LaneEligibilityCode=keyof typeof presentationsV2;
const WORK_INSPECT_LABEL_V2='View launch blockers';
const DETAIL_KEY_RE=/^[a-z][a-zA-Z0-9._-]{1,80}$/;

export type LaneEligibilityV2={
  version:2;
  allowed:boolean;
  code:LaneEligibilityCode;
  scope:LaneEligibilityScope;
  title:string;
  reason:string;
  detail:string|null;
  detailKey:string|null;
  detailParams:Record<string,string|number>|null;
  action:LaneEligibilityAction;
  stopRevision:string|null;
};
export type LaneEligibility=LaneEligibilityV2;
export type AnyLaneEligibility=LaneEligibilityV2;

const text=(v:unknown,max=240):v is string=>typeof v==='string' && !!v.trim() && v.length<=max;
const keys=(v:unknown,expected:string[])=>!!v && typeof v==='object' && !Array.isArray(v) &&
  Object.keys(v).sort().join(',')===[...expected].sort().join(',');
const operation=(v:unknown):v is string=>typeof v==='string' && /^[\w.:-]{8,160}$/.test(v);

export function validOwnerStop(value:unknown):value is OwnerStopRecord {
  if(!keys(value,['version','scope','targetId','revision','previousRevision','stopped','operationId','action','at','source']))return false;
  const v=value as OwnerStopRecord;
  return v.version===1 && ['lane','project'].includes(v.scope) && text(v.targetId) &&
    Number.isSafeInteger(v.revision) && v.revision>=1 && Number.isSafeInteger(v.previousRevision) &&
    v.previousRevision===v.revision-1 && typeof v.stopped==='boolean' && operation(v.operationId) &&
    ['stop','resume'].includes(v.action) && v.stopped===(v.action==='stop') &&
    typeof v.at==='string' && v.at.length<=40 && Number.isFinite(Date.parse(v.at)) && v.source==='owner_http';
}
export function projectStopKey(project:string):string {
  if(!text(project))throw Error('Invalid owner Stop project');
  return 'owner-stop:project:'+encodeURIComponent(project);
}

/** Existing route transaction persists record + audit together. A command at an
 * old revision cannot undo a later Stop, even if the stopped bool is equal. */
export function ownerStopTransition(current:unknown,command:OwnerStopCommand):
  {status:'applied'|'duplicate';record:OwnerStopRecord;audit?:{previous:OwnerStopRecord|null;next:OwnerStopRecord}} |
  {status:'conflict'|'invalid';reason:string} {
  if(!keys(command,['scope','targetId','expectedRevision','operationId','action','at']) ||
    !['lane','project'].includes(command.scope) || !text(command.targetId) || !operation(command.operationId) ||
    !['stop','resume'].includes(command.action) || !Number.isSafeInteger(command.expectedRevision) ||
    command.expectedRevision<0 || typeof command.at!=='string' || command.at.length>40 || !Number.isFinite(Date.parse(command.at)))
    return {status:'invalid',reason:'owner_command_invalid'};
  if(current!==undefined && current!==null && !validOwnerStop(current))return {status:'invalid',reason:'owner_stop_record_invalid'};
  const prior=(current||null) as OwnerStopRecord|null;
  if(prior && (prior.scope!==command.scope || prior.targetId!==command.targetId))return {status:'invalid',reason:'owner_stop_target_mismatch'};
  if(prior?.operationId===command.operationId)return prior.action===command.action
    ?{status:'duplicate',record:structuredClone(prior)}:{status:'invalid',reason:'owner_operation_conflict'};
  if((prior?.revision||0)!==command.expectedRevision)return {status:'conflict',reason:'owner_stop_revision_changed'};
  const record:OwnerStopRecord={version:1,scope:command.scope,targetId:command.targetId,
    revision:command.expectedRevision+1,previousRevision:command.expectedRevision,stopped:command.action==='stop',
    operationId:command.operationId,action:command.action,at:command.at,source:'owner_http'};
  if(!validOwnerStop(record))return {status:'invalid',reason:'owner_stop_revision_limit'};
  return {status:'applied',record,audit:{previous:prior?structuredClone(prior):null,next:structuredClone(record)}};
}

/** Missing records are a v0 observation only when current controls are known
 * open. No migration write and no invented owner action. */
export function stopRevision(s:StopSnapshot):string|null {
  if(!text(s.laneId) || !text(s.projectId))return null;
  const parts:unknown[]=[];
  for(const [scope,id,record,control] of [['lane',s.laneId,s.lane,s.laneControl],['project',s.projectId,s.project,s.projectControl]] as const) {
    if(record===undefined || record===null) {
      if(control!=='open')return null;
      parts.push([scope,id,'baseline',0]);
    } else {
      if(!validOwnerStop(record) || record.scope!==scope || record.targetId!==id)return null;
      parts.push([scope,id,record.revision,record.stopped,record.operationId]);
    }
  }
  return JSON.stringify(['owner-stop-v1',...parts]);
}

/** Navigation only: never a Work resume or execution permission. */
const workInspectCodes=['RESULT_UNKNOWN','TASK_BLOCKED'];
const workRevision=(v:unknown):v is string=>typeof v==='string' && /^[1-9][0-9]{0,15}$/.test(v) && Number.isSafeInteger(Number(v));

function validDetailParams(value:unknown):value is Record<string,string|number> {
  if(!value || typeof value!=='object' || Array.isArray(value))return false;
  const entries=Object.entries(value as Record<string,unknown>);
  if(entries.length>8)return false;
  for(const [k,v] of entries) {
    if(!/^[a-zA-Z0-9_]{1,32}$/.test(k))return false;
    if(typeof v==='string') { if(v.length>240)return false; }
    else if(typeof v==='number') { if(!Number.isFinite(v))return false; }
    else return false;
  }
  return true;
}

export function eligibilityDecisionV2(
  code:LaneEligibilityCode,
  revision:string|null=null,
  options?:string|{detail?:string|null;detailKey?:string|null;detailParams?:Record<string,string|number>|null},
):LaneEligibilityV2 {
  const actual=Object.hasOwn(presentationsV2,code)?code:'AVAILABILITY_UNKNOWN';
  const p=presentationsV2[actual];
  const rawDetail=typeof options==='string'?options:options?.detail;
  const detail=typeof rawDetail==='string' && rawDetail.trim()?rawDetail.trim().slice(0,1000):null;
  const rawKey=typeof options==='object' && options?options.detailKey:null;
  const detailKey=typeof rawKey==='string' && DETAIL_KEY_RE.test(rawKey)?rawKey:null;
  const rawParams=typeof options==='object' && options?options.detailParams:null;
  const detailParams=detailKey && validDetailParams(rawParams)?{...rawParams}:null;
  return {
    version:2,
    allowed:actual==='READY',
    code:actual,
    scope:p.scope,
    title:p.title,
    reason:p.reason,
    detail,
    detailKey,
    detailParams,
    action:{...p.action},
    stopRevision:revision,
  };
}

export function workEligibilityV2(
  value:LaneEligibilityV2,
  work:{id:string;origin?:string;conversationId?:string|null;updatedAt?:number},
  conversation:{id:string;nativeId?:string|null},
):LaneEligibilityV2 {
  if(value.allowed || !workInspectCodes.includes(value.code) || work.origin==='chat' ||
    !text(work.id) || !text(work.conversationId) || work.conversationId!==conversation.id || !text(conversation.nativeId) ||
    !Number.isSafeInteger(work.updatedAt) || (work.updatedAt??0)<=0 || !text(value.stopRevision,2048))return value;
  return {
    ...value,
    action:{
      kind:'inspect',
      label:WORK_INSPECT_LABEL_V2,
      workId:work.id,
      conversationId:conversation.id,
      nativeSessionId:conversation.nativeId,
      workRevision:String(work.updatedAt),
      effect:'read_only',
    },
  };
}

export function validLaneEligibilityV2(value:unknown):value is LaneEligibilityV2 {
  if(!keys(value,['version','allowed','code','scope','title','reason','detail','detailKey','detailParams','action','stopRevision']))return false;
  const v=value as LaneEligibilityV2;
  if(v.version!==2 || typeof v.code!=='string' || !Object.hasOwn(presentationsV2,v.code))return false;
  const p=presentationsV2[v.code];
  if(v.allowed!==(v.code==='READY') || v.scope!==p.scope || v.title!==p.title || v.reason!==p.reason)return false;
  if(!(v.detail===null || text(v.detail,1000)))return false;
  if(!(v.detailKey===null || (typeof v.detailKey==='string' && DETAIL_KEY_RE.test(v.detailKey))))return false;
  if(v.detailKey===null && v.detailParams!==null)return false;
  if(!(v.detailParams===null || validDetailParams(v.detailParams)))return false;
  const validAction=(keys(v.action,['kind','label']) && v.action.kind===p.action.kind && v.action.label===p.action.label) ||
    (!v.allowed && workInspectCodes.includes(v.code) && text(v.stopRevision,2048) &&
      keys(v.action,['kind','label','workId','conversationId','nativeSessionId','workRevision','effect']) &&
      v.action.kind==='inspect' && v.action.label===WORK_INSPECT_LABEL_V2 &&
      text(v.action.workId) && text(v.action.conversationId) && text(v.action.nativeSessionId) &&
      workRevision(v.action.workRevision) && v.action.effect==='read_only');
  return validAction && (v.stopRevision===null || (typeof v.stopRevision==='string' && v.stopRevision.length<=2048));
}

export const eligibilityDecision = eligibilityDecisionV2;
export const workEligibility = workEligibilityV2;
export const validLaneEligibility = validLaneEligibilityV2;
export const validLaneEligibilityAny = validLaneEligibilityV2;

export type LegacyPauseEvent={seq:number;conversationId:string;type:string;title:string;factCode?:string|null};
export type LegacyPauseSnapshot={status:string;released?:boolean;autoContinue?:boolean;events?:readonly LegacyPauseEvent[]};
/** Returns a blocker, not a positive admission. Legacy titles are explanation
 * only: their nontransactional ordering cannot create/clear owner authority. */
export function classifyLaneStop(s:StopSnapshot,legacy:LegacyPauseSnapshot):LaneEligibilityV2|null {
  const revision=stopRevision(s);
  for(const [scope,id,record] of [['project',s.projectId,s.project],['lane',s.laneId,s.lane]] as const) {
    if(record!==undefined && record!==null) {
      if(!validOwnerStop(record) || record.scope!==scope || record.targetId!==id)
        return eligibilityDecisionV2('AVAILABILITY_UNKNOWN',null,'Control record failed binding validation.');
      if(record.stopped)return eligibilityDecisionV2(scope==='project'?'OWNER_PROJECT_STOP':'OWNER_LANE_STOP',revision);
    }
  }
  if(s.projectControl!=='open')return eligibilityDecisionV2('LEGACY_PROJECT_PAUSE_UNKNOWN',revision);
  const events=legacy.events||[];
  if(events.length>128 || events.some(e=>!Number.isSafeInteger(e.seq) || e.seq<1 || e.conversationId!==s.laneId ||
    typeof e.type!=='string' || typeof e.title!=='string') || new Set(events.map(e=>e.seq)).size!==events.length)
    return eligibilityDecisionV2('LEGACY_PAUSE_UNKNOWN',null,'Saved pause events are ambiguous.');
  const last=[...events].sort((a,b)=>a.seq-b.seq).filter(e=>['status','session','model'].includes(e.type)).at(-1);
  if(legacy.released || s.laneControl==='released') {
    if(last?.type==='model' && (last.factCode==='model_changed_legacy' || (last.title.startsWith('Selected model ') && last.title.endsWith('; owner command required to continue'))))
      return eligibilityDecisionV2('MODEL_CHANGED',revision);
    return eligibilityDecisionV2('SESSION_RELEASED',revision);
  }
  if(legacy.status==='paused_by_owner' || s.laneControl!=='open')return eligibilityDecisionV2('LEGACY_PAUSE_UNKNOWN',revision,
    last?.type==='status' && (last.factCode==='owner_pause_legacy' || last.title==='Paused by owner')
      ?'A stop event exists in the log, but without a linked revision its current scope is unconfirmed.':undefined);
  // autoContinue false and an old interrupted input are not lane Stop evidence.
  return null;
}
