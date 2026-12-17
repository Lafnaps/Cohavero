import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {stripTypeScriptTypes} from 'node:module';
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
import {NetworkRecovery} from '../src/network-recovery.ts';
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
  const specs=['Parent','Child'].map(entity=>({project,entity,charter:entity+'.md',cwd:'.'})) as any;
  mail.sync(specs);
  const root=mail.resolve(project+'/Parent'),worker=mail.resolve(project+'/Child');
  const c=store.create({engine:'codex',profile:'private',cwd:'.',project,entity:'Parent',nativeId:'parent-native',autoContinue:true});
  const peer=store.create({engine:'codex',profile:'private',cwd:'.',project,entity:'Child',nativeId:'child-native'});
  const mid='owner-'+randomUUID(),text='Review this explicitly activated child result';
  store.enqueue(c.id,mid,text,[]);store.patchMessage(mid,{status:'accepted',nativeTurnId:'parent-turn'});
  const parent=tasks.bind(c.id,mid)!;
  tasks.update(c.id,{ownerScope:{ownerInputId:mid,quote:text,obligations:[{id:'review',title:'Review result',nextStep:'Read child result',priority:1,authority:{ownerInputId:mid,quote:text}}]}});
  const child=mail.submit(root.id,{to:worker.id,key:randomUUID(),parent:parent.id,text:'Private child task'}).work;
  const peerStopRev=stopRevision(new OwnerStopStore(store).snapshot(peer,{laneControl:'open',projectControl:'open'}))!;
  const childMid=mail.attachAutoDispatch(child.id,peer.id,()=>{},{ownerConversationId:c.id,ownerInputId:mid,ownerTaskId:parent.id,expectedStopRevision:peerStopRev,policyUpdatedAt:1,autoDispatchSince:autoMeta.since,cutoffWorkRowId:autoMeta.cutoffWorkRowId})!;
  assert(store.inputDispatchAllowed(store.message(childMid)!),'explicit manual activation remains dispatchable');
  store.patchMessage(childMid,{status:'accepted',nativeTurnId:'child-turn'});mail.started(store.message(childMid)!);
  store.update(peer.id,{status:'running',currentExecution:{version:1,conversationId:peer.id,inputId:childMid,turnId:'child-turn',nativeSessionId:'child-native',phase:'running',startStatus:'known',startedAt:'2026-11-16T12:00:00.000Z',startSource:'native_turn_started_at',precision:'seconds'}});
  const dep={kind:'child',workId:child.id,inputId:childMid,turnId:'child-turn',nativeId:'child-native'};
  tasks.update(c.id,{ownerScope:{ownerInputId:mid,quote:text,obligations:[{id:'review',title:'Review result',nextStep:'Read child result',priority:1,authority:{ownerInputId:mid,quote:text},dependencies:[dep]}]}});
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
  const finish=(status:'completed'|'waiting_owner'='completed')=>{
    mail.report(peer.id,{status,summary:status==='completed'?'Private child result':'Explicit external blocker',...(status==='waiting_owner'?{waitFor:'external'}:{})});
    settle(peer.id,childMid,'child-turn');mail.finished(store.message(childMid)!,'completed');
  };
  return {store,mail,tasks,c,peer,mid,parent,child,childMid,finish,tick,send:()=>send(c.id),sent,state,oldRows,oldBefore,old,env};
}
for(const status of ['completed','waiting_owner'] as const)test('manual activated child '+status+' queues one system parent continuation and actual manager sends it once',async t=>{
  const f=fixture(t);f.finish(status);await f.tick();
  const queued=f.store.messages(f.c.id).filter(m=>m.status==='queued');
  assert.equal(queued.length,1,'activated child must wake exact current parent without new owner input');
  assert.equal(queued[0].role,'system');assert.equal(queued[0].taskId,f.parent.id);
  await f.send();assert.equal(f.sent.length,1,'actual manager pump must call private agent.send');
  assert.equal(f.state.nativeChecks,2,'both actual Codex/Gemini beforeTurn checks admit the same sending input');
  assert.equal(f.store.message(queued[0].id)!.status,'accepted');
  f.mail.finished(f.store.message(f.childMid)!,'completed');f.mail.unblockParents();f.tasks.disposition.tick();await f.send();
  assert.equal(f.sent.length,1);assert.equal(f.oldRows(),f.oldBefore);
  assert.equal(f.state.pending,0,'manual tick never enters old mail dispatcher');
  assert.equal(f.store.messages(f.c.id).filter(m=>m.role==='user').length,1);
});

test('manual parent admission rejects foreign, old, stopped and unknown evidence without dispatching the old 62',async t=>{
  const cases:Record<string,(f:ReturnType<typeof fixture>)=>void>={
    'autoContinue false (not waiting_children)':f=>{f.store.update(f.c.id,{autoContinue:false});const p=f.mail.get(f.parent.id);p.status='running';f.mail.save(p);},
    'other active task':f=>f.store.update(f.c.id,{activeTaskId:'other-task'}),
    'unactivated child':f=>f.mail.save({...f.mail.get(f.child.id),autoDispatch:undefined}),
    'old owner input':f=>{const child=f.mail.get(f.child.id);child.autoDispatch={...child.autoDispatch!,ownerInputId:'old-scope'};f.mail.save(child);},
    'foreign child receipt':f=>{const child=f.mail.get(f.child.id);child.autoDispatch={...child.autoDispatch!,requestHash:'tampered-hash'};f.mail.save(child);},
    'foreign parent':f=>{const child=f.mail.get(f.child.id);child.parent=f.old[0];f.mail.save(child);},
    'parent Stop':f=>{new OwnerStopStore(f.store).transitionLane(f.c.id,{scope:'lane',targetId:f.c.id,expectedRevision:0,operationId:randomUUID(),action:'stop',at:new Date().toISOString()});},
    'project Stop':f=>{new OwnerStopStore(f.store).transitionProject(f.c.project,{scope:'project',targetId:f.c.project,expectedRevision:0,operationId:randomUUID(),action:'stop',at:new Date().toISOString()});},
    'pause':f=>f.store.update(f.c.id,{status:'paused_by_owner'}),
    'error':f=>f.store.update(f.c.id,{error:'Independent execution error'}),
    'UNKNOWN parent':f=>f.store.update(f.c.id,{status:'reconciling'}),
    'pending native question':f=>{f.env.requests.set('question',{conversationId:f.c.id});},
    'unknown native evidence':f=>f.store.update(f.c.id,{currentExecution:{...f.store.get(f.c.id).currentExecution!,startStatus:'unavailable'}}),
    'mail pause':f=>{f.mail.stopped=true;},
    'conflicting owner input':f=>{f.store.enqueue(f.c.id,randomUUID(),'New owner instruction',[]);},
  };
  for(const [name,change] of Object.entries(cases)) {
    const f=fixture(t);change(f);f.finish();await f.tick();
    // The direct owner input retains its normal path; do not send it in this negative fixture.
    if(name==='conflicting owner input')assert.equal(f.store.messages(f.c.id).filter(m=>m.parentWake).length,0,name);
    else {await f.send();assert.equal(f.sent.length,0,name);}
    assert.equal(f.store.messages(f.c.id).filter(m=>m.parentWake).length,0,name);
    assert.equal(f.oldRows(),f.oldBefore,name);assert.equal(f.state.pending,0,name);
  }
});

test('fresh parent admission denies Stop, active task change, autoDispatch invalidation and new input during agent startup',async t=>{
  for(const change of ['Stop','task','autoDispatch','input','text']) {
    const f=fixture(t);f.finish();await f.tick();assert(nextQueued(f.store,f.c.id));
    f.state.ensure=()=>{
      if(change==='Stop')new OwnerStopStore(f.store).transitionLane(f.c.id,{scope:'lane',targetId:f.c.id,expectedRevision:0,operationId:randomUUID(),action:'stop',at:new Date().toISOString()});
      if(change==='task')f.store.update(f.c.id,{activeTaskId:'new-task'});
      if(change==='autoDispatch'){const ch=f.mail.get(f.child.id);f.mail.save({...ch,autoDispatch:undefined});}
      if(change==='input')f.store.enqueue(f.c.id,randomUUID(),'New owner instruction',[]);
      if(change==='text'){const q=nextQueued(f.store,f.c.id)!;f.store.patchMessage(q.id,{text:'Changed service instruction'});}
    };
    await f.send();assert.equal(f.sent.length,0,change);assert.equal(f.oldRows(),f.oldBefore);
  }
});

test('unrelated task metadata update does not revoke child authority; ambiguous send is never replayed',async t=>{
  const f=fixture(t);f.finish();await f.tick();
  const p=f.mail.get(f.parent.id);p.title='Updated title';f.mail.save(p);
  f.state.send=()=>{throw Error('Private ambiguous native acceptance');};
  await f.send();assert.equal(f.sent.length,1);assert.equal(f.store.get(f.c.id).status,'reconciling');
  await f.tick();await f.send();assert.equal(f.sent.length,1);assert.equal(f.oldRows(),f.oldBefore);
});

test('child UNKNOWN stays unknown and is neither replayed nor treated as an explicit blocked report',async t=>{
  const f=fixture(t);f.store.patchMessage(f.childMid,{status:'interrupted'});f.mail.finished(f.store.message(f.childMid)!,'interrupted');
  await f.tick();await f.send();assert.equal(f.sent.length,0);assert.equal(f.mail.get(f.child.id).status,'uncertain');
  assert.equal(f.oldRows(),f.oldBefore);
});

test('last native beforeTurn boundary refuses fresh Stop, new task and pending question',async t=>{
  for(const change of ['Stop','task','question']) {
    const f=fixture(t);f.finish();await f.tick();
    f.state.beforeTurn=()=>{
      if(change==='Stop')new OwnerStopStore(f.store).transitionLane(f.c.id,{scope:'lane',targetId:f.c.id,expectedRevision:0,operationId:randomUUID(),action:'stop',at:new Date().toISOString()});
      if(change==='task')f.store.update(f.c.id,{activeTaskId:'other-task'});
      if(change==='question')f.env.requests.set('question',{conversationId:f.c.id});
    };
    await f.send();assert.equal(f.sent.length,0,change);assert.equal(f.state.nativeChecks,0,change);
    await f.tick();await f.send();assert.equal(f.sent.length,0,change);assert.equal(f.oldRows(),f.oldBefore);
  }
});

test('parent wake enqueue/beforeSend shares the child proof and cannot chain another automatic turn',async t=>{
  const f=fixture(t),unblock=f.mail.unblockParents.bind(f.mail);
  f.mail.unblockParents=()=>{};f.finish();f.mail.unblockParents=unblock;
  f.mail.unblockParents();
  const q=nextQueued(f.store,f.c.id)!;assert(q.parentWake);
  assert.equal(f.tasks.disposition.beforeSend(f.store.get(f.c.id),q),true);
  await f.send();assert.equal(f.sent.length,1);
  f.mail.unblockParents();assert.equal(nextQueued(f.store,f.c.id),undefined);await f.send();assert.equal(f.sent.length,1);
});

test('queue receipt failure rolls back system continuation atomically and never leaves a fake owner input',async t=>{
  const f=fixture(t),unblock=f.mail.unblockParents.bind(f.mail);
  f.mail.unblockParents=()=>{};f.finish();f.mail.unblockParents=unblock;
  const before=f.store.messages(f.c.id),patch=f.store.patchMessage.bind(f.store);
  f.store.patchMessage=(id,data)=>{
    if(data.parentWake){assert.equal(f.store.message(id)!.role,'system');throw Error('Private receipt-write failure');}
    return patch(id,data);
  };
  assert.throws(()=>f.mail.unblockParents(),/receipt-write failure/);assert.deepEqual(f.store.messages(f.c.id),before);
  f.store.patchMessage=patch;await f.tick();await f.send();assert.equal(f.sent.length,1);assert.equal(f.oldRows(),f.oldBefore);
});
