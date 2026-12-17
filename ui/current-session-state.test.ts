import test from 'node:test';
import assert from 'node:assert/strict';
import {projectCurrentPolicy} from '../src/current-session';
import {observeCurrentSession} from '../src/current-session';
import {eligibilityDecision} from '../src/lane-availability';
import {checkedCurrentSession,currentCapability,currentSessionActivity,currentSessionForChat,currentSessionForEntity,historicalCurrentScope,historyCoverageText} from './current-session-state';
import {laneActivity,canResumeChat,currentChatSnapshots} from './activity-state';
import {sendManualStep} from './manual-continuation';

const spec:any={id:'entity-one',project:'project-one',entity:'Lane',lastEngine:'codex',defaultEngine:'codex',
  engines:{codex:{sessionId:'native-one',profile:'profile-new'},claude:{sessionId:'native-two',profile:'profile-two'}}};
const external:any={runId:'run-one',engine:'codex',profile:'profile-new',sessionId:'native-one',pid:10,creationTime:'start-one',transport:'cli'};
function snapshot(status='waiting_run',code:'LEGACY_PAUSE_UNKNOWN'|'READY'|'OWNER_LANE_STOP'='LEGACY_PAUSE_UNKNOWN') {
  const chat:any={id:'chat-current',project:spec.project,entity:spec.entity,engine:'codex',profile:'profile-new',nativeId:'native-one',status,autoContinue:false,updatedAt:'2026-11-10T12:00:00Z'};
  const policy=projectCurrentPolicy(chat,eligibilityDecision(code));
  const currentSession=observeCurrentSession({spec,conversation:chat,active:external,observedAt:'2026-11-10T13:00:00Z',localHostId:'host-one',managed:false,policy,
    history:{state:'catching_up',revision:'source-1',observedAt:'2026-11-10T12:59:00Z'},allowed:{history:true,pauseQueue:true}});
  return {chat:{...chat,currentSession},currentSession};
}

test('equal chat metadata cannot replace a newer composed permission observation with late detail',()=>{
  const {chat,currentSession}=snapshot();
  const old={...chat,currentSession:{...currentSession,observationOrder:{epoch:'manager-one',sequence:1}}};
  const fresh={...chat,currentSession:{...currentSession,revision:'fresh-permission',controlRevision:'fresh-control',observationOrder:{epoch:'manager-one',sequence:2}}};
  assert.equal(old.updatedAt,fresh.updatedAt);
  assert.equal(currentChatSnapshots([fresh],old)[0].currentSession,fresh.currentSession);
  assert.equal(currentChatSnapshots([old],fresh)[0].currentSession,fresh.currentSession);
  const foreign={...old,currentSession:{...old.currentSession,identity:{...old.currentSession.identity,projectId:'other'}}};
  assert.equal(currentChatSnapshots([fresh],foreign)[0].currentSession,null);
  const restart={...old,currentSession:{...old.currentSession,observationOrder:{epoch:'manager-two',sequence:4}}};
  assert.equal(currentChatSnapshots([fresh],restart)[0].currentSession,null);
  assert.equal(currentChatSnapshots([fresh],{...old,currentSession:null})[0].currentSession,null);
  assert.equal(currentChatSnapshots([fresh],{...old,id:'another-chat'})[0],fresh);
});

test('live external process and saved launch pause remain separate for both persisted chat states',()=>{
  const paused=snapshot(),completed=snapshot('completed','READY');
  for (const {chat,currentSession} of [paused,completed]) {
    assert.equal(laneActivity(chat).label,'Terminal (RUN)');
    assert.equal(laneActivity({...chat,currentSession:{...currentSession,laneView:undefined}}).label,'Terminal (RUN)');
  }
  assert.match(laneActivity(paused.chat).detail!,/Pause source unconfirmed/i);
  assert.equal(paused.currentSession.policy.control.state,'held');
  assert.equal(completed.currentSession.policy.control.state,'open');
  assert.equal(canResumeChat(paused.chat),false);
  assert.equal(currentCapability(paused.currentSession,'send').allowed,false);
  assert.equal(currentCapability(paused.currentSession,'pauseQueue').allowed,true);
});

test('exact owner Stop is retained while process observation stays terminal',()=>{
  const {chat,currentSession}=snapshot('paused_by_owner','OWNER_LANE_STOP');
  assert.equal(laneActivity(chat).kind,'terminal');
  assert.equal(currentSession.policy.control.code,'OWNER_LANE_STOP');
  assert.match(laneActivity(chat).detail!,/Paused by you|Stopped by you/i);
});

test('shared descriptor selects the current chat and labels historical scope despite reused native UUID',()=>{
  const {chat,currentSession}=snapshot();
  const old={...chat,id:'chat-old',profile:'profile-old',status:'paused_by_owner',released:true};
  assert.equal(currentSessionForChat(old),currentSession);
  assert.equal(historicalCurrentScope(currentSession,old),true);
  assert.equal(currentSessionForEntity(spec,[old,chat],null,{}),currentSession);
  assert.equal(canResumeChat(old),false);
  const foreign={...currentSession,identity:{...currentSession.identity,entityId:'foreign',entityName:'Other'}};
  assert.equal(currentSessionForEntity(spec,[{...chat,currentSession:foreign}],null,{}),null);
  assert.equal(currentSessionForChat({...chat,currentSession:foreign}),null);
});

test('invalid present descriptor fails closed rather than falling back to old completed/running status',()=>{
  const {chat,currentSession}=snapshot('completed','READY');
  assert.ok(checkedCurrentSession(currentSession));
  for(const bad of [null,{...currentSession,controlRevision:''},{...currentSession,policy:null},
    {...currentSession,capabilities:{...currentSession.capabilities,send:{status:'supported',allowed:'true',reason:''}}}]) {
    assert.equal(checkedCurrentSession(bad),null);
    assert.equal(laneActivity({...chat,status:'running',currentSession:bad}).kind,'checking');
    assert.equal(currentCapability(bad,'send').allowed,false);
  }
});

test('supported transport cannot be mistaken for admission, and unknown transfer stays disabled',()=>{
  const {currentSession}=snapshot();
  const held={...currentSession,capabilities:{...currentSession.capabilities,send:{status:'supported' as const,allowed:false,reason:'Stop preserved'}}};
  assert.equal(currentCapability(held,'send').allowed,false);
  assert.equal(currentCapability(currentSession,'transfer').allowed,false);
  assert.match(historyCoverageText(currentSession.history),/History is updating/);
  assert.match(historyCoverageText({state:'partial'}),/partially/);
});

test('policy projection never invents a task for empty waiting chat or mutates legacy records',()=>{
  const chat={id:'new',status:'waiting_run',autoContinue:false},old={id:'old',status:'paused_by_owner',released:true,activeTaskId:'old-task'};
  const before=JSON.stringify([chat,old]);
  assert.equal(projectCurrentPolicy(chat).task.activeTaskId,null);
  const saved=projectCurrentPolicy(old,undefined,[{id:'old-task',status:'running',title:'Saved goal'}]);
  assert.equal(saved.control.state,'held');assert.equal(saved.control.released,true);
  assert.equal(saved.task.items[0].status,'running');
  assert.equal(JSON.stringify([chat,old]),before);
});

test('source growth changes display revision without changing the control fence',()=>{
  const {chat,currentSession}=snapshot();
  const newer=observeCurrentSession({spec,conversation:chat,active:external,observedAt:'2026-11-10T13:01:00Z',localHostId:'host-one',managed:false,
    policy:currentSession.policy,history:{state:'current',revision:'source-2'},allowed:{history:true,pauseQueue:true}});
  assert.notEqual(newer.revision,currentSession.revision);
  assert.equal(newer.controlRevision,currentSession.controlRevision);
  assert.match(currentSessionActivity(newer).detail!,/latest check/);
});

test('manual one-step retry preserves the input id after timeout',async()=>{
  const data=new Map<string,string>(),seen:any[]=[];
  const storage={getItem:(key:string)=>data.get(key)||null,setItem:(key:string,v:string)=>{data.set(key,v);},removeItem:(key:string)=>{data.delete(key);}};
  const first={id:'chat',activeTaskId:'task',turnId:'turn'};
  await assert.rejects(sendManualStep(first,async(_p,v)=>{seen.push(v);throw Error('timeout');},storage,()=> 'durable-input'));
  await sendManualStep(first,async(_p,v)=>{seen.push(v);},storage,()=> 'wrong-new-id');
  assert.deepEqual(seen[0],seen[1]);assert.equal(seen[1].id,'durable-input');
});

test('composed observation order wins over shared process time and late old responses',()=>{
  const {chat,currentSession}=snapshot('completed','READY');
  const old={...currentSession,observationOrder:{epoch:'manager-one',sequence:10},processObservedAt:currentSession.observedAt};
  const next={...old,revision:'new-source-and-policy',observationOrder:{epoch:'manager-one',sequence:11}};
  assert.equal(currentSessionForEntity(spec,[{...chat,currentSession:next}],{currentSession:old},{currentSession:old}),next);
  assert.equal(currentSessionForEntity(spec,[{...chat,currentSession:old}],{currentSession:next},{currentSession:old}),next);
  assert.equal(currentSessionForEntity(spec,[{...chat,currentSession:{...old,observedAt:'2099-01-01T00:00:00Z'}}],null,{currentSession:next}),next);
  assert.equal(currentSessionActivity(next).label,'Terminal (RUN)');
  assert.equal(currentSessionActivity({...next,laneView:undefined}).label,'Terminal (RUN)');
});

test('incompatible observation epochs, tied conflicting order and malformed order fail closed',()=>{
  const {chat,currentSession}=snapshot();
  const current={...currentSession,observationOrder:{epoch:'manager-one',sequence:10}};
  for(const other of [
    {...current,revision:'conflict'},
    {...current,observationOrder:{epoch:'manager-two',sequence:999}},
    currentSession,
  ])assert.equal(currentSessionForEntity(spec,[{...chat,currentSession:current}],null,{currentSession:other}),null);
  for(const order of [null,{epoch:'',sequence:1},{epoch:'one',sequence:0},{epoch:'one',sequence:1.5}])
    assert.equal(checkedCurrentSession({...currentSession,observationOrder:order}),null);
});

test('legacy descriptors retain their timestamp ambiguity guard',()=>{
  const {chat,currentSession}=snapshot();
  assert.equal(currentSessionForEntity(spec,[chat],null,{currentSession:{...currentSession,revision:'same-time-conflict'}}),null);
  const newer={...currentSession,revision:'later',observedAt:'2026-11-10T13:02:00Z'};
  assert.equal(currentSessionForEntity(spec,[chat],null,{currentSession:newer}),newer);
});
