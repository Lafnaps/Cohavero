import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {stripTypeScriptTypes} from 'node:module';
import path from 'node:path';
import os from 'node:os';
import {CodexAgent} from '../src/codex.ts';
import {CodexTurnNotSubmitted} from '../src/codex-speed.ts';
import * as parentWakeModule from '../src/manual-parent-wake.ts';
const observeNativeChild=parentWakeModule.observeNativeChild;
import {projectActivity} from '../src/activity-projection.ts';
import {NetworkRecovery} from '../src/network-recovery.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {stopRevision} from '../src/lane-availability.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import {nextQueued} from '../src/delivery.ts';
import {ownerInput as isDirectOwnerInput} from '../src/dispatch-policy.ts';
import {reconcileRetiredSelfContinue} from '../src/manual-self-continue.ts';
import {autoAdmittedInput} from '../src/harness-workflow/manual-work.ts';
import {createBeforeTurnGuard} from '../src/manager-agent-pool.ts';
import {createParentWakeAdmission, createWorkspaceDispatch} from '../src/manager-dispatch-loop.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function fixture(t:any) {
  const store=new Store(':memory:'),mail=new WorkspaceMail(store),tasks=new OwnerTasks(store,mail);
  t.after(()=>store.close());
  const dispatcher=new Dispatcher({manualMode:true} as any,store,{specs:()=>[],changed:()=>{}});
  const autoMeta=dispatcher.setAutoDispatch(true);
  const project='ParentWake-'+randomUUID();
  const specs=['Parent','Child','Leaf'].map(entity=>({project,entity,charter:entity+'.md',cwd:'.'})) as any;
  mail.sync(specs);
  const root=mail.resolve(project+'/Parent'),worker=mail.resolve(project+'/Child');
  const c=store.create({engine:'codex',profile:'private',cwd:'.',project,entity:'Parent',nativeId:'parent-native',autoContinue:true});
  const peer=store.create({engine:'codex',profile:'private',cwd:'.',project,entity:'Child',nativeId:'child-native'});
  const mid='owner-'+randomUUID(),text='Review this explicitly activated child result';
  store.enqueue(c.id,mid,text,[]);store.patchMessage(mid,{status:'accepted',nativeTurnId:'parent-turn',continuationMode:'continue'});
  const parent=tasks.bind(c.id,mid,{continuationMode:'continue'})!;
  tasks.update(c.id,{ownerScope:{ownerInputId:mid,quote:text,obligations:[{id:'review',title:'Review result',nextStep:'Read child result',priority:1,authority:{ownerInputId:mid,quote:text}}]}});
  const child=mail.submit(root.id,{to:worker.id,key:randomUUID(),parent:parent.id,text:'Private child task'}).work;
  const peerStopRev=stopRevision(new OwnerStopStore(store).snapshot(peer,{laneControl:'open',projectControl:'open'}))!;
  const childMid=mail.attachAutoDispatch(child.id,peer.id,()=>{},{ownerConversationId:c.id,ownerInputId:mid,ownerTaskId:parent.id,expectedStopRevision:peerStopRev,policyUpdatedAt:1,autoDispatchSince:autoMeta.since,cutoffWorkRowId:autoMeta.cutoffWorkRowId})!;
  assert(store.inputDispatchAllowed(store.message(childMid)!),'explicit manual activation remains dispatchable');
  // Real async activation: no child native turn exists when the parent finishes.
  const settle=(chat:string,inputId:string,turnId:string)=>{
    const actual=store.get(chat);
    store.patchMessage(inputId,{status:'completed',completionPending:false});
    store.update(chat,{status:'completed',error:null,executionBinding:{engine:actual.engine,profile:actual.profile,nativeSessionId:actual.nativeId!,executionHostId:null},
      currentExecution:{version:1,conversationId:chat,inputId,turnId,nativeSessionId:actual.nativeId!,phase:'finished',startStatus:'known',startedAt:'2026-11-16T12:00:00.000Z',startSource:'native_turn_started_at',precision:'seconds'}});
  };
  tasks.report(c.id,{status:'waiting_children',summary:'Waiting for activated child'});
  settle(c.id,mid,'parent-turn');tasks.finished(c.id,mid,'completed');tasks.disposition.final(c.id,mid,'parent-turn');
  const old=Array.from({length:62},()=>mail.submit(root.id,{to:worker.id,key:randomUUID(),text:'Historical unactivated task'}).work.id);
  const oldRows=()=>JSON.stringify(old.map(id=>store.db.prepare('SELECT * FROM workspace_work WHERE id=?').get(id)));
  const oldBefore=oldRows(),sent:any[]=[],state:{ensure?:()=>void;beforeTurn?:()=>void;send?:()=>void;pending:number;nativeChecks:number;applicationClear:boolean}={pending:0,nativeChecks:0,applicationClear:true};
  const pending=mail.pending.bind(mail);mail.pending=()=>{state.pending++;return pending();};
  const noop=()=>{},cfg:any={manualMode:true,automaticIntervention:false,dispatcherEnabled:false};
  const lanes=new LaneRuntime();
  const laneStopDecision=(_c:any,explicit?:boolean)=>explicit?null:{code:'OWNER_LANE_STOP'};
  const nativeAgent:any={};
  lanes.setAgent(c.id,nativeAgent);
  const patch=(id:string,p:any)=>store.update(id,p);
  const ctx=createTestManagerContext({
    cfg,store,workspaceMail:mail,ownerTasks:tasks,dispatcher,lanes,
    networkRecovery:new NetworkRecovery(),
    laneStopDecision,
    isExplicitlyAdmittedManualInput:()=>true,
    patch,
    allEntities:()=>specs,
    allProfiles:()=>[{id:'private'}] as any,
    schedulePump:noop,
    pool:{
      ensureAgent:async()=>{state.ensure?.();return {conversation:{},send:async(text:any)=>{
        const message=store.messages(c.id).findLast(m=>m.status==='sending')!;
        state.beforeTurn?.();beforeTurn({threadId:'parent-native',clientUserMessageId:message.id});state.nativeChecks++;
        beforeTurn({threadId:'parent-native',clientUserMessageId:message.id});state.nativeChecks++;
        sent.push({text,message});state.send?.();return 'private-parent-wake';}} as any;},
    },
  });
  const beforeTurn=createBeforeTurnGuard(ctx,c.id,nativeAgent);
  mail.setParentWakeAdmission(createParentWakeAdmission(ctx));
  const dispatch=createWorkspaceDispatch(ctx);
  ctx.dispatch={
    ...dispatch,
    accountChoice:()=>({profile:'private'}),
    dispatchHeld:()=>false,
    incomingAdmission:()=>({allowed:false}),
  };
  const engine=createTurnEngine(ctx);
  const env:any={store,workspaceMail:mail,ownerTasks:tasks,cfg,lanes,requests:lanes.requests,dispatcher,laneStopDecision,patch,ctx};
  const send=engine.pump,tick=dispatch.workspaceTick;
  const finish=(status:'completed'|'waiting_owner'|'waiting_children'='completed')=>{
    store.patchMessage(childMid,{status:'accepted',nativeTurnId:'child-turn'});mail.started(store.message(childMid)!);
    if(status==='waiting_children')mail.submit(worker.id,{to:mail.resolve(project+'/Leaf').id,key:randomUUID(),parent:child.id,text:'Synthetic child dependency; never delivered'});
    mail.report(peer.id,{status,summary:status==='completed'?'Private child result':'Explicit external blocker',...(status==='waiting_owner'?{waitFor:'external'}:{})});
    settle(peer.id,childMid,'child-turn');mail.finished(store.message(childMid)!,'completed');
  };
  return {store,mail,tasks,c,peer,mid,parent,child,childMid,finish,tick,send:()=>send(c.id),sent,state,oldRows,oldBefore,old,env,beforeTurn};
}

for(const status of ['completed','waiting_owner','waiting_children'] as const)test('G57 async activation '+status+' actual report/manager/pump/beforeTurn',async t=>{
 const f=fixture(t);assert(!f.store.message(f.childMid)!.nativeTurnId);
 await f.tick();assert.equal(nextQueued(f.store,f.c.id),undefined);
 f.finish(status);await f.tick();assert(nextQueued(f.store,f.c.id),'async child result must enqueue parent');
 await f.send();assert.equal(f.sent.length,1);assert.equal(f.state.nativeChecks,2);
 f.mail.unblockParents();await f.tick();await f.send();assert.equal(f.sent.length,1);assert.equal(f.oldRows(),f.oldBefore);
});

async function nativeFixture(t:any) {
 const f=fixture(t),privateDir=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT||os.tmpdir(),'gen57-native-'));
 for(const name of ['runtime','cache','profile'])fs.mkdirSync(path.join(privateDir,name));
 fs.writeFileSync(path.join(privateDir,'app-server'),String.raw`
 const rl=require('node:readline').createInterface({input:process.stdin});
 const out=v=>process.stdout.write(JSON.stringify(v)+'\n');let starts=0;
 rl.on('line',line=>{const q=JSON.parse(line);if(q.id===undefined)return;let result={};
 if(q.method==='initialize')result={userAgent:'private/0.163.0 (Windows)'};
 if(q.method==='thread/resume'||q.method==='thread/start')result={thread:{id:'parent-native'},model:''};
 if(q.method==='fixture/emit')for(const e of q.params.events)out(e);
 if(q.method==='turn/start'){starts++;result={turn:{id:'wake-'+starts}};out({method:'turn/started',params:{threadId:'parent-native',turn:{id:result.turn.id,startedAt:1790000000}}});}
 if(q.method==='fixture/count')result={starts};
 out({id:q.id,result});}).on('close',()=>process.exit(0));
 `);
 f.store.update(f.c.id,{cwd:privateDir});
 const agent=new CodexAgent({codex:process.execPath,node:process.execPath,testMode:true,runtime:path.join(privateDir,'runtime'),cache:path.join(privateDir,'cache'),codexRpcTimeoutMs:3000,managerPort:1} as any);
 t.after(async()=>{await agent.close();fs.rmSync(privateDir,{recursive:true,force:true});});
 const turnEngine=createTurnEngine(createTestManagerContext({
   cfg:f.env.cfg,store:f.store,workspaceMail:f.mail,ownerTasks:f.tasks,
   lanes:f.env.lanes,
   networkRecovery:new NetworkRecovery(),
   isExplicitlyAdmittedManualInput:()=>true,
   patch:f.env.patch,
   dispatch:{accountChoice:()=>({profile:'private'}),dispatchHeld:()=>false,incomingAdmission:()=>({allowed:false}),workspaceTick:f.tick},
   pool:{ensureAgent:async()=>agent},
   allProfiles:()=>[{id:'private'}] as any,
   schedulePump:()=>{},
 }));
 const {pump,onEvent}=turnEngine;
 await agent.start({...f.store.get(f.c.id),nativeId:null,cwd:privateDir,model:'',bootstrap:''} as any,{id:'private',engine:'codex',path:path.join(privateDir,'profile')} as any,
   {event:(method,p)=>{if(method!=='account/rateLimits/updated')onEvent(f.c.id,method,p);},request:()=>{throw Error('No native question in fixture');},exit:()=>{}});
 agent.beforeTurn=f.beforeTurn;
 f.store.patchMessage(f.mid,{status:'sending',completionPending:false});
 f.store.update(f.c.id,{status:'running',error:null,executionBinding:{...f.store.get(f.c.id).executionBinding!,pendingInputId:f.mid},currentExecution:undefined});
 const emit=async(method:string,params:any)=>{await agent.call('fixture/emit',{events:[{method,params}]});await Promise.resolve();};
 await emit('turn/started',{threadId:'parent-native',turn:{id:'parent-turn',startedAt:1790000000}});
 const start=(id:string,status='running')=>emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:{type:'collabAgentToolCall',id:'spawn-'+id,tool:'spawnAgent',status:'completed',senderThreadId:'parent-native',receiverThreadIds:[id],agentsStates:{[id]:{status,message:null}}}});
 const complete=(id:string,status='completed')=>emit('turn/completed',{threadId:id,turn:{id:'turn-'+id,status}});
 const rootComplete=()=>emit('turn/completed',{threadId:'parent-native',turn:{id:'parent-turn',status:'completed'}});
 const activity=()=>projectActivity(f.store,f.mail,f.store.get(f.c.id),f.store.ownerAttention.project(f.store.get(f.c.id),[]),
   {...f.env.lanes.activityMembership(),agents:{has:()=>false},shuttingDown:false,dispatcherStopped:false,dispatcherEnabled:false,engineHeld:false,specs:()=>[]});
 return {...f,agent,emit,start,complete,rootComplete,activity,send:()=>pump(f.c.id),count:async()=>(await agent.call('fixture/count')).starts};
}
test('G57 actual Codex stdio -> manager finish/activity/pump: multiple ordered/out-of-order children; one system turn',async t=>{
 const f=await nativeFixture(t);
 await f.emit('turn/started',{threadId:'unrelated',turn:{id:'foreign-turn'}});await f.complete('unrelated');
 assert.equal(f.store.get(f.c.id).nativeChildren,undefined);
 await f.complete('early');await f.start('early'); // completed before spawn result; correlated only now
 await f.start('late');await f.emit('turn/started',{threadId:'late',turn:{id:'turn-late'}});
 assert.equal(f.activity().nativeChildren?.completedCount,1);assert.equal(f.activity().nativeChildren?.activeCount,1);
 await f.tick();await f.send();assert.equal(await f.count(),0,'root still active, no parallel continuation');
 await f.rootComplete();assert.equal(f.activity().execution.state,'waiting_children');assert.equal(f.activity().nativeChildren?.rootState,'completed');
 await f.tick();await f.send();assert.equal(await f.count(),0);
 await f.complete('late');await f.tick();await f.complete('late');const q=nextQueued(f.store,f.c.id)!;assert(q?.parentWake);assert(f.store.inputDispatchAllowed(q));
 await f.send();assert.equal(await f.count(),1,f.store.get(f.c.id).error||'expected send');assert.equal(f.store.message(q.id)!.status,'accepted');
 await f.complete('late');await f.emit('turn/started',{threadId:'late',turn:{id:'turn-late'}});await f.tick();await f.send();
 assert.equal(await f.count(),1);assert.equal(f.oldRows(),f.oldBefore);assert.equal(f.store.messages(f.c.id).filter(m=>m.role==='user').length,1);
});

test('G57 async activation rejects known identity conflicts, foreign/unactivated branches and current holds',async t=>{
 const cases:Record<string,(f:ReturnType<typeof fixture>)=>void>={
  autoContinue:f=>{f.tasks.disposition.revokeContinuation(f.c.id,'stop');const p=f.mail.get(f.parent.id);p.status='running';f.mail.save(p);},
  inactive:f=>f.store.update(f.c.id,{activeTaskId:'other'}),
  noActivation:f=>f.mail.save({...f.mail.get(f.child.id),autoDispatch:undefined}),
  foreign:f=>f.mail.save({...f.mail.get(f.child.id),parent:f.old[0]}),
  stop:f=>new OwnerStopStore(f.store).transitionLane(f.c.id,{scope:'lane',targetId:f.c.id,expectedRevision:0,operationId:randomUUID(),action:'stop',at:new Date().toISOString()}),
  pause:f=>f.store.update(f.c.id,{status:'paused_by_owner'}),
  error:f=>f.store.update(f.c.id,{error:'synthetic unknown'}),
  input:f=>{f.store.enqueue(f.c.id,randomUUID(),'New owner input',[]);},
 };
 for(const [name,mutate] of Object.entries(cases)){const f=fixture(t);mutate(f);f.finish();await f.tick();
  assert.equal(f.store.messages(f.c.id).filter(m=>m.parentWake).length,0,name);assert.equal(f.oldRows(),f.oldBefore,name);}
});
test('G57 Codex fallback refuses Stop/new owner/task/unknown and rechecks the real beforeTurn boundary',async t=>{
 for(const name of ['Stop','newInput','task','autoContinue','pause','error','unknownChild','unknownRoot','question','StopThenResume','beforeTurnStop','duplicateUnknown','helperReused']) {
  const f=await nativeFixture(t);await f.start('child');await f.emit('turn/started',{threadId:'child',turn:{id:'turn-child'}});
  await f.rootComplete();
  const stop=()=>new OwnerStopStore(f.store).transitionLane(f.c.id,{scope:'lane',targetId:f.c.id,expectedRevision:0,operationId:randomUUID(),action:'stop',at:new Date().toISOString()});
  if(name==='Stop'||name==='StopThenResume')stop();
  if(name==='StopThenResume')new OwnerStopStore(f.store).transitionLane(f.c.id,{scope:'lane',targetId:f.c.id,expectedRevision:1,operationId:randomUUID(),action:'resume',at:new Date().toISOString()});
  if(name==='newInput')f.store.enqueue(f.c.id,randomUUID(),'New independent owner input',[]);
  if(name==='task')f.store.update(f.c.id,{activeTaskId:'other'});
  if(name==='autoContinue')f.tasks.disposition.revokeContinuation(f.c.id,'stop');
  if(name==='pause')f.store.update(f.c.id,{status:'paused_by_owner'});
  if(name==='error')f.store.update(f.c.id,{error:'Synthetic unknown'});
  if(name==='unknownRoot')f.store.update(f.c.id,{currentExecution:{...f.store.get(f.c.id).currentExecution!,startStatus:'unconfirmed'}});
  if(name==='application')f.state.applicationClear=false;
  if(name==='question')f.env.requests.set('request',{conversationId:f.c.id});
  if(name==='helperReused')await f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:{type:'collabAgentToolCall',id:'followup',tool:'followupTask',status:'completed',senderThreadId:'parent-native',receiverThreadIds:['child'],agentsStates:{child:{status:'running',message:null}}}});
  if(name==='unknownChild')await f.complete('child','failed');
  await f.complete('child');await f.tick();
  if(name==='beforeTurnStop'){assert(nextQueued(f.store,f.c.id));const before=f.agent.beforeTurn!;f.agent.beforeTurn=p=>{stop();before(p);};}
  if(name==='duplicateUnknown'){assert(nextQueued(f.store,f.c.id));f.agent.send=async()=>{throw Error('Synthetic ambiguous transport');};}
  if(name!=='newInput')await f.send();
  assert.equal(await f.count(),0,name);assert.equal(f.oldRows(),f.oldBefore,name);
  if(name==='duplicateUnknown'){assert.equal(f.store.get(f.c.id).status,'reconciling');await f.tick();await f.send();assert.equal(await f.count(),0);}
 }
});
test('G57 unknown Cohavero child result remains uncertain, not a wake or replay',async t=>{
 const f=fixture(t);f.store.patchMessage(f.childMid,{status:'interrupted',nativeTurnId:'child-turn'});f.mail.finished(f.store.message(f.childMid)!,'interrupted');
 await f.tick();await f.send();assert.equal(f.sent.length,0);assert.equal(f.mail.get(f.child.id).status,'uncertain');assert.equal(f.oldRows(),f.oldBefore);
});

test('G57 terminal children before root final wait for final; duplicate observations cannot change proof',async t=>{
 const f=await nativeFixture(t);await f.start('one','completed');await f.tick();await f.send();assert.equal(await f.count(),0);
 await f.rootComplete();await f.tick();const q=nextQueued(f.store,f.c.id)!;assert(q?.parentWake);
 await f.complete('one'); // optional child turn ID arrives after a conclusive collab completion
 assert(f.store.inputDispatchAllowed(q));await f.send();assert.equal(await f.count(),1);
});
test('G57 child overflow remains unknown and an interrupted root is never displayed as completed',async t=>{
 const f=await nativeFixture(t);
 const ids=Array.from({length:258},(_,i)=>'child-'+i);
 await f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:{type:'collabAgentToolCall',id:'many',tool:'spawnAgent',status:'completed',senderThreadId:'parent-native',receiverThreadIds:ids,agentsStates:Object.fromEntries(ids.map(id=>[id,{status:'completed',message:null}]))}});
 assert.equal(f.activity().nativeChildren?.unknownCount,1);assert.equal(f.activity().nativeChildren?.children.length,257);
 await f.rootComplete();await f.tick();await f.send();assert.equal(await f.count(),0);
 f.store.patchMessage(f.mid,{status:'interrupted'});assert.equal(f.activity().nativeChildren?.rootState,'unknown');
});

const activityItem=(id:string,kind:string)=>({type:'subAgentActivity',id:'activity-'+id+'-'+kind,kind,
  agentThreadId:id,agentPath:'/root/'+id,model:null,reasoningEffort:null});

// Observed app-server shape: spawn_agent emits this root-scoped completed
// item. No collabAgentToolCall and no child turn/started are emitted alongside
// it. Keep identifiers synthetic; agentPath/model are not authority.
test('G58 actual started receipt alone tracks helpers and wakes once through stdio/manager/pump',async t=>{
 const f=await nativeFixture(t);
 const activity=(id:string,kind:string)=>f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:activityItem(id,kind)});
 await activity('early','completed');await activity('early','started');
 await activity('last','started');
 assert.equal(f.activity().nativeChildren?.activeCount,1);assert.equal(f.activity().nativeChildren?.completedCount,1);
 await f.tick();await f.send();assert.equal(await f.count(),0,'root is still running');
 await f.rootComplete();assert.equal(f.activity().execution.state,'waiting_children');
 await activity('last','completed');await f.tick();
 const q=nextQueued(f.store,f.c.id)!;assert(q?.parentWake);assert(f.store.inputDispatchAllowed(q));
 await f.send();assert.equal(await f.count(),1);assert.equal(f.store.message(q.id)!.status,'accepted');
 await activity('last','completed');await activity('last','started');await f.tick();await f.send();
 assert.equal(await f.count(),1);assert.equal(f.oldRows(),f.oldBefore);
});

test('G58 interacted from ordinary send_message preserves a running helper until completion',async t=>{
 const f=await nativeFixture(t);await f.start('child');
 await f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:activityItem('child','interacted')});
 assert.equal(f.activity().nativeChildren?.activeCount,1);assert.equal(f.activity().nativeChildren?.unknownCount,0);
 await f.rootComplete();await f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:activityItem('child','completed')});
 await f.tick();await f.send();assert.equal(await f.count(),1);assert.equal(f.oldRows(),f.oldBefore);
});

test('G58 activity receipt registration rejects foreign, incomplete, malformed and late evidence',async t=>{
 for(const mode of ['foreignRoot','foreignTurn','emptyItem','emptyChild','self','itemStarted','unregisteredCompleted','unregisteredInteraction','afterRoot']) {
  const f=await nativeFixture(t);
  if(mode==='afterRoot')await f.rootComplete();
  const item=activityItem(mode==='self'?'parent-native':mode==='emptyChild'?'':'child',
    mode==='unregisteredCompleted'?'completed':mode==='unregisteredInteraction'?'interacted':'started');
  if(mode==='emptyItem')item.id='';
  await f.emit(mode==='itemStarted'?'item/started':'item/completed',{
    threadId:mode==='foreignRoot'?'foreign-native':'parent-native',turnId:mode==='foreignTurn'?'foreign-turn':'parent-turn',item});
  assert.equal(f.store.get(f.c.id).nativeChildren,undefined,mode);
  if(mode!=='afterRoot')await f.rootComplete();
  await f.tick();await f.send();assert.equal(await f.count(),0,mode);assert.equal(f.oldRows(),f.oldBefore);
 }
});

test('G58 activity receipts deduplicate exact starts but retain interruption, conflicting receipts and ambiguous reuse as unknown',async t=>{
 for(const mode of ['duplicate','interrupted','reused','conflictingReceipt','earlyInteraction','earlyInterruption','conflictingTurn']) {
  const f=await nativeFixture(t);
  const activity=(kind:string,itemId?:string)=>f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',
    item:{...activityItem('child',kind),...(itemId?{id:itemId}:{})}});
  if(mode==='earlyInteraction')await activity('interacted');
  if(mode==='earlyInterruption')await activity('interrupted');
  await activity('started');await activity('started');
  if(mode==='interrupted')await activity('interrupted');
  if(mode==='reused'){await activity('completed');await activity('interacted');}
  if(mode==='conflictingReceipt')await activity('started','different-spawn-call');
  if(mode==='conflictingTurn'){
   await f.emit('turn/started',{threadId:'child',turn:{id:'child-a'}});
   await f.emit('turn/completed',{threadId:'child',turn:{id:'child-b',status:'completed'}});
  }
  await f.rootComplete();await activity('completed');await f.tick();await f.send();
  const allowed=['duplicate','earlyInteraction'].includes(mode);
  assert.equal(await f.count(),allowed?1:0,mode);
  if(!allowed)assert.equal(f.activity().nativeChildren?.unknownCount,1,mode);
  assert.equal(f.oldRows(),f.oldBefore);
 }
});

test('G58 fresh activity-only cohort still enforces current task, owner input, autoContinue and final Stop admission',async t=>{
 for(const mode of ['inactiveTask','autoContinue','Stop','newInput','beforeTurnStop','unknownDispatch','paused','error']) {
  const f=await nativeFixture(t);
  const activity=(kind:string)=>f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:activityItem('child',kind)});
  await activity('started');assert.equal(f.activity().nativeChildren?.activeCount,1);await f.rootComplete();
  const stop=()=>new OwnerStopStore(f.store).transitionLane(f.c.id,{scope:'lane',targetId:f.c.id,expectedRevision:0,operationId:randomUUID(),action:'stop',at:new Date().toISOString()});
  if(mode==='inactiveTask')f.store.update(f.c.id,{activeTaskId:'other-task'});
  if(mode==='autoContinue')f.tasks.disposition.revokeContinuation(f.c.id,'stop');
  if(mode==='Stop')stop();
  if(mode==='newInput')f.store.enqueue(f.c.id,randomUUID(),'New independent owner input',[]);
  if(mode==='unknownDispatch'){const p=f.mail.get(f.parent.id);p.taskDisposition={...p.taskDisposition,dispatch:{state:'unknown'}} as any;f.mail.save(p);}
  if(mode==='paused')f.store.update(f.c.id,{status:'paused_by_owner'});
  if(mode==='error')f.store.update(f.c.id,{error:'Unsettled failure'});
  await activity('completed');await f.tick();
  if(mode==='beforeTurnStop'){assert(nextQueued(f.store,f.c.id)?.parentWake);const before=f.agent.beforeTurn!;f.agent.beforeTurn=p=>{stop();before(p);};}
  if(mode!=='newInput')await f.send();assert.equal(await f.count(),0,mode);assert.equal(f.oldRows(),f.oldBefore);
 }
});

test('G58 incomplete and foreign completion cannot settle a registered activity-only helper',async t=>{
 for(const mode of ['itemStarted','foreignRoot','foreignTurn','emptyItem']) {
  const f=await nativeFixture(t);
  await f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:activityItem('child','started')});
  await f.rootComplete();
  const item=activityItem('child','completed');if(mode==='emptyItem')item.id='';
  await f.emit(mode==='itemStarted'?'item/started':'item/completed',{
   threadId:mode==='foreignRoot'?'foreign-native':'parent-native',turnId:mode==='foreignTurn'?'foreign-turn':'parent-turn',item});
  await f.tick();await f.send();assert.equal(await f.count(),0,mode);assert.equal(f.activity().nativeChildren?.activeCount,1,mode);
 }
});

test('G58 activity-only overflow cannot turn a truncated helper cohort into success',async t=>{
 const f=await nativeFixture(t);
 for(let n=0;n<258;n++)await f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:activityItem('child-'+n,'started')});
 assert.equal(f.activity().nativeChildren?.activeCount,256);assert.equal(f.activity().nativeChildren?.unknownCount,1);
 await f.rootComplete();
 for(let n=0;n<258;n++)await f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:activityItem('child-'+n,'completed')});
 await f.tick();await f.send();assert.equal(await f.count(),0);assert.equal(f.activity().nativeChildren?.unknownCount,1);assert.equal(f.oldRows(),f.oldBefore);
});

test('G57 subAgentActivity stdio completes exact spawned helpers without child turn IDs and wakes once',async t=>{
 const f=await nativeFixture(t);
 const activity=(id:string,kind='completed')=>f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:activityItem(id,kind)});
 await activity('unrelated');assert.equal(f.store.get(f.c.id).nativeChildren,undefined);
 await activity('early');await f.start('early');
 await f.start('last');await activity('last','started');
 assert.equal(f.activity().nativeChildren?.completedCount,1);assert.equal(f.activity().nativeChildren?.activeCount,1);
 await f.tick();await f.send();assert.equal(await f.count(),0,'root still active');
 await f.rootComplete();assert.equal(f.activity().execution.state,'waiting_children');
 await activity('last');await f.tick();
 const queued=nextQueued(f.store,f.c.id);assert(queued?.parentWake);
 assert.equal(f.activity().nativeChildren?.completedCount,2);
 assert(f.activity().nativeChildren?.children.every(c=>c.turnId===null),'future child turn IDs are not invented');
 assert(f.store.inputDispatchAllowed(queued));await f.send();assert.equal(await f.count(),1);
 await activity('last');await activity('last','started');await f.tick();await f.send();
 assert.equal(await f.count(),1);assert.equal(f.oldRows(),f.oldBefore);
});

test('G57 subAgentActivity ignores foreign roots/helpers and never repairs unknown or conflicting turns',async t=>{
 for(const mode of ['foreignThread','foreignTurn','unregistered','interrupted','reused','conflictingTurn']) {
  const f=await nativeFixture(t);await f.start('child');
  const activity=(kind:string)=>f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:activityItem('child',kind)});
  if(mode==='conflictingTurn'){
   await f.emit('turn/started',{threadId:'child',turn:{id:'child-turn-a'}});
   await f.emit('turn/completed',{threadId:'child',turn:{id:'child-turn-b',status:'completed'}});
  }
  if(mode==='interrupted')await activity(mode);
  if(mode==='reused'){await activity('completed');await activity('interacted');}
  await f.rootComplete();
  await f.emit('item/completed',{threadId:mode==='foreignThread'?'foreign-root':'parent-native',
   turnId:mode==='foreignTurn'?'other-root-turn':'parent-turn',item:activityItem(mode==='unregistered'?'other-helper':'child','completed')});
  await f.tick();await f.send();assert.equal(await f.count(),0,mode);
  if(['interrupted','reused','conflictingTurn'].includes(mode))assert.equal(f.activity().nativeChildren?.unknownCount,1,mode);
  else assert.equal(f.activity().nativeChildren?.activeCount,1,mode);
  assert.equal(f.oldRows(),f.oldBefore);
 }
});

test('G57 subAgentActivity completion cannot bypass Stop, a new owner input or final beforeTurn admission',async t=>{
 for(const mode of ['Stop','newInput','beforeTurnStop']) {
  const f=await nativeFixture(t);await f.start('child');await f.rootComplete();
  const stop=()=>new OwnerStopStore(f.store).transitionLane(f.c.id,{scope:'lane',targetId:f.c.id,expectedRevision:0,operationId:randomUUID(),action:'stop',at:new Date().toISOString()});
  if(mode==='Stop')stop();
  if(mode==='newInput')f.store.enqueue(f.c.id,randomUUID(),'New independent owner input',[]);
  await f.emit('item/completed',{threadId:'parent-native',turnId:'parent-turn',item:activityItem('child','completed')});await f.tick();
  if(mode==='beforeTurnStop'){assert(nextQueued(f.store,f.c.id)?.parentWake);const before=f.agent.beforeTurn!;f.agent.beforeTurn=p=>{stop();before(p);};}
  if(mode!=='newInput')await f.send();assert.equal(await f.count(),0,mode);assert.equal(f.oldRows(),f.oldBefore);
 }
});
