import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {observeCurrentSession,selectCurrentConversation,currentSessionSequencer} from '../src/current-session.ts';
import {projectCurrentPolicy} from '../src/current-session.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';

const c:any={id:'chat',project:'project',entity:'Lane',entityId:'entity',engine:'codex',profile:'.codex-a',nativeId:'native',updatedAt:'2026-11-10T00:00:00Z',status:'idle',released:false,autoContinue:false};
const spec:any={id:'entity',project:'project',entity:'Lane',lastEngine:'codex',engines:{codex:{profile:'.codex-a',sessionId:'native'},claude:{profile:'.claude',sessionId:''}}};
const active:any={engine:'codex',profile:'.codex-a',sessionId:'native',runId:'run',pid:1,creationTime:'100',executable:'codex.exe',transport:'ordinary'};
function observation(extra:any={}) {
  return observeCurrentSession({spec,conversation:c,active:null,managed:true,observedAt:'2026-11-10T00:00:00Z',localHostId:'Host-A',
    policy:projectCurrentPolicy(c,eligibilityDecision('READY','owner-1')),history:{state:'current',revision:'source-1',observedAt:'today'},
    allowed:{history:true,send:true,interrupt:true,pauseQueue:true,resume:true},...extra});
}
test('same native UUID on a different profile never selects the current external chat',()=>{
  const wrong=[{...c,id:'profile',profile:'.codex-b',updatedAt:'2099'}];
  assert.equal(selectCurrentConversation(spec,active,[...wrong,c],new Set())?.id,'chat');
  assert.equal(selectCurrentConversation(spec,active,wrong,new Set()),undefined);
});

test('a newly created entity chat attaches before its first native UUID exists',()=>{
  const fresh={...c,nativeId:null},unbound={...spec,engines:{...spec.engines,codex:{profile:c.profile,sessionId:''}}};
  assert.equal(selectCurrentConversation(unbound,null,[fresh],new Set())?.id,c.id);
  assert.equal(selectCurrentConversation(unbound,null,[{...fresh,profile:'.codex-other'}],new Set()),undefined);
});

test('external process, held web policy and history lag remain independent; no input channel is invented',()=>{
  const policy=projectCurrentPolicy({...c,status:'waiting_run'},eligibilityDecision('LEGACY_PAUSE_UNKNOWN','owner-2'));
  const o=observation({active,managed:false,policy,history:{state:'catching_up',revision:'source-2'}});
  assert.equal(o.execution.kind,'external_run');assert.equal(o.execution.state,'observed');
  assert.equal(o.policy.control.state,'held');assert.equal(o.history.state,'catching_up');
  assert.equal(o.capabilities.send.status,'unsupported');assert.equal(o.capabilities.send.allowed,false);
  assert.equal(o.capabilities.pauseQueue.allowed,true);assert.equal(o.capabilities.interrupt.status,'unsupported');
});
test('history progress changes display revision but does not invalidate an otherwise identical control target',()=>{
  const a=observation(),b=observation({history:{state:'catching_up',revision:'source-2',observedAt:'tomorrow'}});
  assert.notEqual(a.revision,b.revision);assert.equal(a.controlRevision,b.controlRevision);
});

test('personal scope is exact conversation identity and remains distinct from an entity lane',()=>{
  const personal={...c,entity:'',entityId:undefined};
  const o=observation({conversation:personal,spec:{...spec,id:undefined,entity:''},managed:false});
  assert.equal(o.identity.scope,'personal_conversation');assert.equal(o.identity.entityId,null);assert.equal(o.identity.entityName,'');
  assert.equal(o.identity.projectId,c.project);assert.equal(o.identity.conversationId,c.id);assert.equal(o.identity.hostId,'Host-A');
  assert.equal(o.execution.kind,'saved');assert.equal(o.capabilities.send.allowed,true);
  const lane=observation();assert.equal(lane.identity.scope,'entity_lane');assert.equal(lane.identity.entityId,'entity');
  assert.notEqual(lane.controlRevision,o.controlRevision);
});

test('retained owner Stop and exact task wait survive a higher precedence UNKNOWN blocker',()=>{
  const stop:any={version:1,scope:'lane',targetId:c.id,revision:1,previousRevision:0,stopped:true,
    operationId:'retained-stop-operation',action:'stop',at:'2026-11-10T00:00:00Z',source:'owner_http'};
  const policy=projectCurrentPolicy({...c,status:'paused_by_owner'},eligibilityDecision('DISPATCHER_STOPPED'),
    [{id:'task',status:'waiting_children',title:'Current task',reason:'Waiting for exact child result'}],
    {laneStop:stop,effectBlocker:eligibilityDecision('RESULT_UNKNOWN')});
  assert.deepEqual(policy.blockers?.map(b=>b.code),['RESULT_UNKNOWN','OWNER_LANE_STOP','DISPATCHER_STOPPED']);
  assert.equal(policy.blockers?.[1].targetId,c.id);assert.equal(policy.task.items[0].status,'waiting_children');
  assert.equal(policy.task.items[0].reason,'Waiting for exact child result');
  const before=observation({policy,conversation:{...c,ownerStop:stop},managed:false});
  assert.equal(before.execution.state,'absent','unfinished task does not prove execution');
  const after=observation({policy,conversation:{...c,ownerStop:{...stop,revision:2,previousRevision:1,stopped:false,action:'resume'}}});
  assert.notEqual(before.controlRevision,after.controlRevision,'Stop remains part of the action fence even when top decision has no revision');
});

test('composition order advances under one cached process sample without changing semantic or control authority',()=>{
  const base=observation(),stamp=currentSessionSequencer('manager-epoch',()=>Date.parse('2026-11-10T17:00:00Z'));
  const first=stamp(base,'2026-11-10T16:59:58Z'),next=stamp(base,'2026-11-10T16:59:58Z');
  assert.equal(first.observedAt,next.observedAt);assert.equal(first.processObservedAt,next.processObservedAt);
  assert.deepEqual(first.observationOrder,{epoch:'manager-epoch',sequence:1});assert.equal(next.observationOrder?.sequence,2);
  assert.equal(first.revision,base.revision);assert.equal(next.controlRevision,base.controlRevision);
  const held=observation({policy:projectCurrentPolicy({...c,status:'paused_by_owner'},eligibilityDecision('OWNER_LANE_STOP','owner-2')),allowed:{send:false}});
  const stopped=stamp(held,first.processObservedAt!);
  assert.equal(stopped.policy.control.code,'OWNER_LANE_STOP');assert.equal(stopped.controlRevision,held.controlRevision);
  assert.equal(stopped.capabilities.send.allowed,false);
});
test('owner stop and new process incarnation change control revision',()=>{
  const a=observation(),paused=observation({policy:projectCurrentPolicy({...c,status:'paused_by_owner'},eligibilityDecision('OWNER_LANE_STOP','owner-2')),allowed:{send:false}});
  assert.notEqual(a.controlRevision,paused.controlRevision);
  assert.equal(paused.capabilities.send.allowed,false);
  const old=observation({active}),newRun=observation({active:{...active,creationTime:'200'}});
  assert.notEqual(old.controlRevision,newRun.controlRevision);
});
test('persisted running status alone does not become native execution evidence',()=>{
  assert.equal(observation({conversation:{...c,status:'running'}}).execution.state,'observed');
  assert.equal(observation({managedRunning:true}).execution.state,'running');
});
