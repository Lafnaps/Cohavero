import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {chatContext, chatProgressScope} from '../src/chat-context.ts';

// Synthetic native shapes only; all databases/transcripts live in AW_TEST_ROOT.
const eventStamp = '2026-10-20T12:20:00.209Z';
const seconds = Date.parse('2026-10-20T12:20:00Z') / 1000;
const unknown = {startedAt:null, startSource:null, precision:null};
const known = {startedAt:'2026-10-20T12:20:00.000Z', startSource:'native_task_started_at', precision:'seconds'};
const eventKnown = {startedAt:eventStamp, startSource:'native_task_started_event', precision:'milliseconds'};
const timing = (task:any) => ({startedAt:task.startedAt, startSource:task.startSource, precision:task.precision});
const sha = (file:string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function fixture(t:any) {
  assert(process.env.AW_TEST_ROOT);
  const root = path.join(process.env.AW_TEST_ROOT!, 'context-start-' + randomUUID());
  fs.mkdirSync(root,{recursive:true});
  const db = new Store(path.join(root,'workspace.sqlite'));
  t.after(()=>db.close());
  const cfg:any = {runtime:root,userRoot:path.join(root,'users')};
  const c = db.create({engine:'codex',profile:'.codex-fixture',cwd:root,nativeId:randomUUID(),createdAt:'2026-10-20T10:00:00Z'});
  const dir = path.join(cfg.userRoot,c.profile,'sessions','2026','10','20');
  fs.mkdirSync(dir,{recursive:true});
  const file = path.join(dir,`rollout-${c.nativeId}.jsonl`), turn = randomUUID();
  const add = (row:any, destination=file) => fs.appendFileSync(destination,JSON.stringify(row)+'\n');
  const header = (overrides:any={}) => fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:c.nativeId,source:'cli',...overrides}})+'\n');
  header();
  const input = (turnId:string=turn, overrides:any={}) => {
    const id=randomUUID();db.enqueue(c.id,id,'Synthetic queued input',[]);
    db.patchMessage(id,{status:'completed',taskId:'owner-task',nativeTurnId:turnId,createdAt:'2026-10-20T12:00:44.583Z',...overrides});
    return id;
  };
  const started = (overrides:any={}, timestamp:any=eventStamp, turnId:string=turn) => ({
    type:'event_msg',timestamp,payload:{type:'task_started',turn_id:turnId,root_turn_id:turnId,
      turn_attribution:{turn_id:turnId,root_turn_id:turnId,parent_turn_id:null,initiating_agent_path:null},
      started_at:seconds,...overrides},
  });
  return {root,db,cfg,c,dir,file,turn,add,header,input,started};
}

test('real context projection separates native seconds from queue/catalog time and never writes history',async t=>{
  const f=fixture(t);f.input();f.add(f.started());
  f.add({type:'event_msg',timestamp:eventStamp,payload:{type:'item_completed',thread_id:f.c.nativeId,turn_id:f.turn,
    item:{type:'AgentMessage',id:'primary-comment',phase:'commentary'}}});
  const rows=f.db.db.prepare('SELECT id,data FROM messages ORDER BY rowid').all();
  const schema=f.db.db.prepare('SELECT sql FROM sqlite_master ORDER BY name').all();
  const files=[path.join(f.root,'workspace.sqlite'),path.join(f.root,'workspace.sqlite-wal'),f.file].filter(fs.existsSync);
  const hashes=files.map(sha);
  const context=await chatContext(f.cfg,f.c.id), scope=await chatProgressScope(f.cfg,f.c.id);
  assert.equal(context.tasks.length,1);
  assert.deepEqual(context.tasks[0],{id:f.turn,title:'Synthetic queued input',createdAt:eventStamp,...known});
  assert.equal(scope.messages['native-primary-comment'].taskId,'owner-task');
  assert.equal(scope.messages['native-primary-comment'].nativeTurnId,f.turn);
  assert.deepEqual(f.db.db.prepare('SELECT id,data FROM messages ORDER BY rowid').all(),rows);
  assert.deepEqual(f.db.db.prepare('SELECT sql FROM sqlite_master ORDER BY name').all(),schema);
  assert.deepEqual(files.map(sha),hashes);
});

test('event-only fallback has separate source and millisecond precision',async t=>{
  const f=fixture(t);f.input();f.add(f.started({started_at:undefined}));
  assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),eventKnown);
});

test('durable-only catalog preserves identity, title, date and order with null timing',async t=>{
  const f=fixture(t);f.input();f.input('earlier-turn',{createdAt:'2026-10-20T11:00:00Z',text:'Earlier input'});
  const {tasks}=await chatContext(f.cfg,f.c.id);
  assert.deepEqual(tasks.map((v:any)=>v.id),['earlier-turn',f.turn]);
  assert.deepEqual(tasks[1],{id:f.turn,title:'Synthetic queued input',createdAt:'2026-10-20T12:00:44.583Z',...unknown});
  assert.deepEqual(timing(tasks[0]),unknown);
});

for(const [name,value] of Object.entries({null:null,string:String(seconds),boolean:true,fraction:seconds+0.25,milliseconds:seconds*1000,zero:0,negative:-1,ancient:1,future:4102444800})) {
  test('explicit '+name+' payload seconds cannot fall back to the event timestamp',async t=>{
    const f=fixture(t);f.input();f.add(f.started({started_at:value}));
    assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),unknown);
  });
}

for(const timestamp of ['2100-01-01T00:00:00.000Z','invalid','2026-02-30T12:00:00.000Z',1792498800209]) {
  test('invalid/future event-only timestamp is unavailable: '+timestamp,async t=>{
    const f=fixture(t);f.input();f.add(f.started({started_at:undefined},timestamp));
    const {tasks}=await chatContext(f.cfg,f.c.id);
    assert.equal(tasks.length,1);assert.deepEqual(timing(tasks[0]),unknown);
  });
}

test('valid seconds can survive an absent event timestamp without changing the durable sort date',async t=>{
  const f=fixture(t);f.input();f.add(f.started({},null));
  const task=(await chatContext(f.cfg,f.c.id)).tasks[0];
  assert.equal(task.createdAt,'2026-10-20T12:00:44.583Z');assert.deepEqual(timing(task),known);
});

for(const reverse of [false,true]) {
  test('compatible seconds/event evidence keeps seconds precision, order '+reverse,async t=>{
    const f=fixture(t);f.input();
    const records=[f.started(),f.started({started_at:undefined})];
    for(const row of reverse?records.reverse():records) f.add(row);
    f.add(f.started({started_at:null}));
    assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),known);
  });
}

for(const variant of ['same-row','repeated-seconds','repeated-events','root-conflict']) {
  test('conflicting '+variant+' evidence is sticky, never last-write-wins',async t=>{
    const f=fixture(t);f.input();
    if(variant==='same-row') f.add(f.started({started_at:seconds-1}));
    else if(variant==='root-conflict') f.add(f.started({root_turn_id:'different-root'}));
    else {
      f.add(f.started(variant==='repeated-events'?{started_at:undefined}:{}));
      f.add(f.started({started_at:variant==='repeated-events'?undefined:seconds+1},'2026-10-20T12:20:01.209Z'));
    }
    f.add(f.started());
    assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),unknown);
  });
}

for(const [variant,payload] of Object.entries({
  'missing-root':{root_turn_id:undefined,turn_attribution:undefined},
  'child-root':{root_turn_id:'owner-root',turn_attribution:{turn_id:'child-turn',root_turn_id:'owner-root',parent_turn_id:'owner-root'}},
  'foreign-thread':{thread_id:'foreign-session'},
  'wrong-turn':{turn_attribution:{turn_id:'different-turn'}},
  'parent-on-primary':{turn_attribution:{parent_turn_id:'different-turn'}},
  'malformed-root':{root_turn_id:123},
})) {
  test('unproven primary form stays unavailable: '+variant,async t=>{
    const f=fixture(t);f.input();f.add(f.started(payload));
    assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),unknown);
  });
}

test('copied root and real child starts in a fork cannot set primary catalog timing',async t=>{
  const f=fixture(t);f.input();
  const childId=randomUUID(),file=path.join(f.dir,`rollout-${childId}.jsonl`);
  f.add({type:'session_meta',payload:{id:childId,timestamp:'2026-10-20T12:00:00Z',source:{subagent:{thread_spawn:{parent_thread_id:f.c.nativeId,agent_path:'/root/helper'}}}}},file);
  f.add(f.started(),file);
  f.add(f.started({root_turn_id:f.turn,turn_attribution:{turn_id:'child-turn',root_turn_id:f.turn,parent_turn_id:f.turn}},eventStamp,'child-turn'),file);
  const context=await chatContext(f.cfg,f.c.id);
  assert.equal(context.tasks.length,1);assert.deepEqual(timing(context.tasks[0]),unknown);
});

for(const meta of [{source:{subagent:{thread_spawn:{parent_thread_id:'foreign-parent'}}}},{forked_from_id:'foreign-parent'}]) {
  test('primary file with an explicit fork origin cannot authenticate copied root timing '+JSON.stringify(meta),async t=>{
    const f=fixture(t);f.header(meta);f.input();f.add(f.started());
    assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),unknown);
  });
}

test('owner task conflict still excludes the catalog entry despite a valid native start',async t=>{
  const f=fixture(t);f.input();f.input(f.turn,{taskId:'other-task'});f.add(f.started());
  assert.deepEqual((await chatContext(f.cfg,f.c.id)).tasks,[]);
});

test('accepted continuation is not promoted to completed progress or durable catalog',async t=>{
  const f=fixture(t), id='children-'+ 'c'.repeat(40);
  f.db.reply(f.c.id,id,'Synthetic continuation');
  f.db.patchMessage(id,{role:'system',status:'accepted',sender:'AgentWorkspace · continuation',nativeTurnId:f.turn,taskId:'owner-task'});
  assert.deepEqual((await chatContext(f.cfg,f.c.id)).tasks,[]);
});

for(const mode of ['missing','mismatched','remote']) {
  test(mode+' native identity never borrows local timing',async t=>{
    const f=fixture(t);f.input();f.add(f.started());
    if(mode==='missing')fs.unlinkSync(f.file);
    if(mode==='mismatched')f.header({id:randomUUID()});
    if(mode==='remote')f.db.update(f.c.id,{executionHostId:'remote-machine'});
    assert.deepEqual((await chatContext(f.cfg,f.c.id)).tasks,[]);
  });
}

const padBeyondTail=(file:string)=>fs.appendFileSync(file,(' '.repeat(128*1024)+'\n').repeat(65));
test('cold bounded tail does not recover an old start from catalog or a full scan',async t=>{
  const f=fixture(t);f.input();f.add(f.started());padBeyondTail(f.file);
  f.add({type:'event_msg',timestamp:eventStamp,payload:{type:'item_completed',thread_id:f.c.nativeId,turn_id:f.turn,item:{type:'AgentMessage',id:'tail-comment',phase:'commentary'}}});
  const context=await chatContext(f.cfg,f.c.id);
  assert.equal(context.partial,true);assert.deepEqual(timing(context.tasks[0]),unknown);
  assert.equal(context.messages['native-tail-comment'].taskId,'owner-task');
});

test('cache eviction loses unavailable old evidence honestly while retaining durable identity',async t=>{
  const f=fixture(t);f.input();f.add(f.started());
  assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),known);
  padBeyondTail(f.file);
  // Evict all three bounded 24-entry caches with independent private sessions.
  for(let i=0;i<25;i++) {const other=fixture(t);await chatContext(other.cfg,other.c.id);}
  const context=await chatContext(f.cfg,f.c.id);
  assert.equal(context.partial,true);assert.equal(context.tasks[0].id,f.turn);
  assert.equal(context.tasks[0].createdAt,'2026-10-20T12:00:44.583Z');
  assert.deepEqual(timing(context.tasks[0]),unknown);
});

test('warm incremental cache retains proven timing across a bounded gap and detects later conflicts',async t=>{
  const f=fixture(t);f.input();f.add(f.started());
  let clock=Date.now();t.mock.method(Date,'now',()=>clock);
  assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),known);
  padBeyondTail(f.file);f.add(f.started({started_at:null}));clock+=6000;
  const warm=await chatContext(f.cfg,f.c.id);
  assert.equal(warm.partial,true);assert.deepEqual(timing(warm.tasks[0]),known);
  f.add(f.started({started_at:seconds+1},'2026-10-20T12:20:01.209Z'));clock+=6000;
  assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),unknown);
  f.add(f.started());clock+=6000;
  assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),unknown);
});

test('truncated/replaced native content does not keep stale timing from the index',async t=>{
  const f=fixture(t);f.input();f.add(f.started());
  let clock=Date.now();t.mock.method(Date,'now',()=>clock);
  assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),known);
  f.header();clock+=6000;
  assert.deepEqual(timing((await chatContext(f.cfg,f.c.id)).tasks[0]),unknown);
});

test('oversized native record cannot supply timing and keeps partial explicit',async t=>{
  const f=fixture(t);f.input();f.add({...f.started(),padding:'x'.repeat(256001)});
  const context=await chatContext(f.cfg,f.c.id);
  assert.equal(context.partial,true);assert.deepEqual(timing(context.tasks[0]),unknown);
});
