import test from 'node:test';import assert from 'node:assert/strict';
import {observeCurrentSession} from '../src/current-session';
import {projectCurrentPolicy} from '../src/current-session';
import {eligibilityDecision} from '../src/lane-availability';
import {checkedCurrentSession,currentSessionForChat,latestCurrentObservation,currentSessionActivity} from './current-session-state';
import {composerPrimary,localCalendarBounds,requiresOwnerDecision,isPersonalConversation} from './interface-state';
import {sendReadReceipts} from './chat-read-receipt';
import {needsAttention,inProgress} from './sessions';

function make({personal=false,external=false,code='READY',attention}:{personal?:boolean;external?:boolean;code?:any;attention?:any}={}){
  const chat:any={id:'chat-one',project:'project-one',entity:personal?'':'Lane',title:'Conversation',engine:'codex',profile:'profile',nativeId:'native',status:'idle',autoContinue:false};
  const spec:any={id:personal?null:'entity-one',project:chat.project,entity:chat.entity,lastEngine:'codex',engines:{codex:{sessionId:'native',profile:'profile'}}};
  const value=observeCurrentSession({spec,conversation:chat,active:external?{runId:'run-one',engine:'codex',profile:'profile',sessionId:'native',pid:12,creationTime:'one',transport:'cli'} as any:null,managed:!external,managedRunning:false,localHostId:'host',observedAt:'2026-11-11T12:00:00Z',policy:projectCurrentPolicy(chat,eligibilityDecision(code)),attention,allowed:{history:true,send:!external && code==='READY',resume:false,pauseQueue:external}});
  value.identity.scope=personal?'personal_conversation':'entity_lane';if(personal)value.identity.entityId=null;
  value.observationOrder={epoch:'manager',sequence:1};chat.currentSession=value;return {chat,value};
}
test('personal local and remote require exact project/conversation, no fictional entity',()=>{
  const {chat,value}=make({personal:true});assert(checkedCurrentSession(value));assert.equal(currentSessionForChat(chat),value);assert.equal(composerPrimary(chat,'',true).kind,'send');
  assert.equal(currentSessionForChat({...chat,executionHostId:'remote'}),value);
  for(const patch of [{id:'sibling'},{project:'other'},{entity:'Lane'}])assert.equal(currentSessionForChat({...chat,...patch}),null);
  assert.equal(checkedCurrentSession({...value,identity:{...value.identity,scope:undefined}}),null);
});
test('external ready and legacy pause preserve Send and never turn it into transfer',()=>{
  for(const code of ['READY','LEGACY_PAUSE_UNKNOWN','OWNER_LANE_STOP','RESULT_UNKNOWN']){
    const {chat,value}=make({external:true,code});assert.equal(composerPrimary(chat,'',false).kind,'send');assert.equal(composerPrimary(chat,'',false).allowed,false);assert.equal(currentSessionActivity(value).label,'Terminal (RUN)');assert.equal(value.capabilities.send.allowed,false);
  }
});
test('personal navigation requires identity proof and never catalog absence',()=>{
  const personal=make({personal:true}),lane=make();
  assert.equal(isPersonalConversation(personal.chat),true);
  assert.equal(isPersonalConversation(lane.chat),false);
  assert.equal(isPersonalConversation({...lane.chat,currentSession:null}),false);
  assert.equal(isPersonalConversation({...personal.chat,id:'sibling'}),false);
  assert.equal(isPersonalConversation({id:'legacy',project:'project',entity:''}),true);
  assert.equal(isPersonalConversation({id:'orphan',project:'project',entity:'Missing catalog lane'}),false);
});
test('ready status requires admitted sending and preserves decision, pause and unknown',()=>{
  const {value}=make({personal:true});assert.equal(currentSessionActivity(value).label,'Ready');
  const unsupported={...value,laneView:undefined,capabilities:{...value.capabilities,send:{status:'unsupported',allowed:false,reason:'No transport'}}};
  assert.notEqual(currentSessionActivity(unsupported).label,'Ready');
  for(const code of ['RESULT_UNKNOWN','LEGACY_PAUSE_UNKNOWN','OWNER_LANE_STOP'])assert.notEqual(currentSessionActivity(make({code}).value).label,'Ready');
  const withDecision=make({personal:true,attention:{ownerAction:'required',waitKind:'owner_decision'}}).value;
  assert.equal(currentSessionActivity(withDecision).label,'Waiting for you');
  assert.equal(currentSessionActivity(withDecision).ownerRequired,true);
  assert.equal(currentSessionActivity({...value,laneView:undefined,attention:{ownerAction:'required',waitKind:'owner_decision'}}).label,'Waiting for you');
});
test('unknown blocked chat retains disabled Send and a separate reason',()=>{
  const {chat}=make({code:'RESULT_UNKNOWN'});chat.status='waiting_owner';assert.equal(composerPrimary(chat,'',false).kind,'send');assert.equal(composerPrimary(chat,'',false).allowed,false);assert.equal(requiresOwnerDecision(chat.currentSession),false);
  assert.equal(requiresOwnerDecision({...chat.currentSession,attention:{ownerAction:'required'}}),true);
});
test('all exported attention consumers share the same predicate across loading, current and legacy fallback',()=>{
  assert.equal(needsAttention,requiresOwnerDecision);assert.equal(needsAttention(null),false);
  for(const status of ['waiting_owner','waiting_run','failed','reconciling'])assert.equal(needsAttention({id:'legacy',status}),false);
  const {chat,value}=make({external:true,code:'LEGACY_PAUSE_UNKNOWN'});chat.status='running';assert.equal(needsAttention(chat),false);assert.equal(inProgress(chat),false);
  assert.equal(needsAttention({...chat,currentSession:null,uiPendingOwner:true}),false,'invalid current descriptor cannot fall back to legacy');
  const required={...value,attention:{ownerAction:'required'}};assert.equal(requiresOwnerDecision(required),true);assert.equal(needsAttention({...chat,currentSession:required}),true);
  assert.equal(requiresOwnerDecision({kind:'question',questions:[]}),false);assert.equal(requiresOwnerDecision({kind:'question',questions:[{seq:3}]}),true);
});
test('dialog uses common composition order and rejects epoch ambiguity',()=>{
  const {value}=make(),newer={...value,revision:'new',observationOrder:{epoch:'manager',sequence:2}};
  assert.equal(latestCurrentObservation([newer,value]),newer);assert.equal(latestCurrentObservation([value,newer]),newer);
  assert.equal(latestCurrentObservation([value,{...newer,observationOrder:{epoch:'restart',sequence:2}}]),null);
});
test('late old observation cannot override a newer control snapshot',()=>{
  const {chat,value}=make({external:true});
  const newer={...value,revision:'new',controlRevision:'held',observationOrder:{epoch:'manager',sequence:2}};
  chat.currentSession=newer;
  assert.equal(latestCurrentObservation([currentSessionForChat(chat),value])?.controlRevision,'held');
  assert.equal(composerPrimary(chat,'',false).allowed,false);
});
test('calendar endpoints use local midnight and exclusive following day',()=>{
  const old=process.env.TZ;process.env.TZ='America/New_York';try{
    const bounds=localCalendarBounds('2026-03-08','2026-03-08');
    assert.equal(bounds.afterUtc,'2026-03-08T05:00:00.000Z');assert.equal(bounds.beforeUtcExclusive,'2026-03-09T04:00:00.000Z');
    assert.deepEqual(localCalendarBounds('',''),{afterUtc:'',beforeUtcExclusive:''});
  }finally{process.env.TZ=old;}
});
test('bulk read preserves reminders; only explicit reminder command carries clearReminders',async()=>{
  const previous=(globalThis as any).window;(globalThis as any).window={dispatchEvent:()=>true};const calls:any[]=[];
  try{const post=async(path:string,body:any)=>{calls.push({path,body});};
    await sendReadReceipts(post,[{topic:'result',seq:2}]);assert.equal(calls[0].body.clearReminders,undefined);assert.equal(calls[0].body.automatic,false);
    await sendReadReceipts(post,[{topic:'result',seq:2}],{clearReminders:true});assert.equal(calls[1].body.clearReminders,true);assert.equal(calls[1].body.automatic,false);
  }finally{(globalThis as any).window=previous;}
});
