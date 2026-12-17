import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {chatContext, chatProgressScope} from '../src/chat-context.ts';

// Public identity-only fixtures derived from the three actual native task_started
// records. No tool arguments, message bodies, credentials or copied native logs.
const ownerTurn='11111111-1111-7111-8111-8112ba719995';
const ownerTask='ecc6c978-e2fb-4f60-9027-76f10044072c';
const actual=[
  ['11111111-1111-7111-8111-6cc7fc8814fc','11111111-1111-7111-8111-69ad3a56c8c5','msg_fixture_1d1f857017418e67','settings_polish_impl'],
  ['11111111-1111-7111-8111-99a1295ae5cc','11111111-1111-7111-8111-d90bded2778a','msg_fixture_a0d050a2b3317a53','settings_semantics_review'],
  ['11111111-1111-7111-8111-6d4f875d56f7','11111111-1111-7111-8111-b145a8a26fb5','msg_fixture_f391c40d98b7f8b7','settings_polish_browser'],
];
function fixture() {
  assert(process.env.AW_TEST_ROOT);
  const root=path.join(process.env.AW_TEST_ROOT!, 'progress-scope-'+randomUUID());
  fs.mkdirSync(root,{recursive:true});
  const db=new Store(path.join(root,'workspace.sqlite'));
  const cfg:any={runtime:root,userRoot:path.join(root,'users')};
  const c=db.create({engine:'codex',profile:'.codex-fixture',cwd:root,nativeId:randomUUID(),createdAt:'2026-10-27T10:00:00Z'});
  const directory=path.join(cfg.userRoot,c.profile,'sessions','2026','10','27');
  fs.mkdirSync(directory,{recursive:true});
  const add=(file:string,row:any)=>fs.appendFileSync(file,JSON.stringify(row)+'\n');
  const primary=path.join(directory,`rollout-${c.nativeId}.jsonl`);
  add(primary,{type:'session_meta',payload:{id:c.nativeId}});
  const input=(turn:string,task:string)=>{
    const id=randomUUID();db.enqueue(c.id,id,'Owner input',[]);
    db.patchMessage(id,{nativeTurnId:turn,taskId:task,status:'completed'});
  };
  input(ownerTurn,ownerTask);
  const child=(thread=actual[0][0],parent=c.nativeId)=>{
    const file=path.join(directory,`rollout-${thread}.jsonl`);
    add(file,{type:'session_meta',payload:{id:thread,timestamp:'2026-10-27T11:10:00Z',
      source:{subagent:{thread_spawn:{parent_thread_id:parent,agent_path:'/root/reviewer'}}}}});
    return file;
  };
  const started=(file:string,turn:string,parent=ownerTurn,overrides:any={})=>add(file,{
    type:'event_msg',timestamp:'2026-10-27T11:10:16Z',payload:{type:'task_started',turn_id:turn,root_turn_id:parent,
      turn_attribution:{turn_id:turn,parent_turn_id:parent,root_turn_id:parent,initiating_agent_path:'/root'},...overrides}});
  const answer=(file:string,thread:string,turn:string,id='result')=>add(file,{
    type:'event_msg',timestamp:'2026-10-27T11:13:08Z',payload:{type:'item_completed',thread_id:thread,turn_id:turn,
      item:{type:'AgentMessage',id,phase:'final_answer',text:'Public child result'}}});
  return {db,cfg,c,add,primary,input,child,started,answer};
}

test('three actual-derived child finals bind to the exact owner native turn and task',async()=>{
  const f=fixture();
  try {
    for(const [thread,turn,id] of actual){const file=f.child(thread);f.started(file,turn);f.answer(file,thread,turn,id);}
    const before=f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all();
    const projection=await chatProgressScope(f.cfg,f.c.id), context=await chatContext(f.cfg,f.c.id);
    for(const [,turn,id] of actual) {
      assert.deepEqual(projection.messages['native-'+id],{authorKind:'child',authorPath:'/root/reviewer',nativeTurnId:turn,
        parentTurnId:ownerTurn,nativeParentTurnId:ownerTurn,taskId:ownerTask});
      assert.equal(context.messages['native-'+id].turnId,turn);
      assert.equal(context.messages['native-'+id].parentTurnId,ownerTurn);
    }
    assert.deepEqual(f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all(),before,'projection is read-only');
  } finally {f.db.close();}
});

test('actual reused browser thread followup binds its new turn without moving the previous final',async()=>{
  const f=fixture(),[thread,turn,id]=actual[2],file=f.child(thread);
  try {
    f.started(file,turn);f.answer(file,thread,turn,id);
    const next='11111111-1111-7111-8111-048547819368',nextOwner='11111111-1111-7111-8111-e20e8d85fd85';
    f.input(nextOwner,'new-owner-task');f.started(file,next,nextOwner);f.answer(file,thread,next,'followup');
    const {messages}=await chatProgressScope(f.cfg,f.c.id);
    assert.equal(messages['native-'+id].taskId,ownerTask);
    assert.equal(messages['native-followup'].taskId,'new-owner-task');
    assert.equal(messages['native-followup'].parentTurnId,nextOwner);
  } finally {f.db.close();}
});

test('missing attribution never guesses from the active task, child path, or message time',async()=>{
  const f=fixture(),[thread,turn]=actual[0],file=f.child(thread);
  try {
    f.db.update(f.c.id,{activeTaskId:ownerTask});f.answer(file,thread,turn);
    const {messages}=await chatProgressScope(f.cfg,f.c.id);
    assert.equal(messages['native-result'].nativeTurnId,turn);
    assert.equal(messages['native-result'].parentTurnId,undefined);
    assert.equal(messages['native-result'].taskId,undefined);
  } finally {f.db.close();}
});

for(const variant of ['fields','turn-id','repeated','owner-task'] as const) {
  test('conflicting '+variant+' attribution is explicit and cannot hide a child result',async()=>{
    const f=fixture(),[thread,turn]=actual[0],file=f.child(thread);
    try {
      if(variant==='fields') f.started(file,turn,ownerTurn,{root_turn_id:'other-root'});
      else if(variant==='turn-id') f.started(file,turn,ownerTurn,{turn_attribution:{turn_id:'other-child',root_turn_id:ownerTurn,parent_turn_id:ownerTurn}});
      else {f.started(file,turn);if(variant==='repeated')f.started(file,turn,'other-root');else f.input(ownerTurn,'other-owner-task');}
      f.answer(file,thread,turn);
      const {messages}=await chatProgressScope(f.cfg,f.c.id), m=messages['native-result'];
      assert.equal(m.progressScopeConflict,true);assert.equal(m.taskId,undefined);assert.equal(m.parentTurnId,undefined);
    } finally {f.db.close();}
  });
}

test('explicit per-turn root context and message metadata support a bounded tail without task_started',async()=>{
  const f=fixture(),[thread,turn]=actual[0],file=f.child(thread);
  try {
    f.add(file,{type:'turn_context',timestamp:'2026-10-27T11:10:17Z',payload:{turn_id:turn,root_turn_id:ownerTurn}});
    f.add(file,{type:'response_item',timestamp:'2026-10-27T11:13:08Z',payload:{type:'message',role:'assistant',id:'tail-result',phase:'final_answer',
      internal_chat_message_metadata_passthrough:{turn_id:turn}}});
    const {messages}=await chatProgressScope(f.cfg,f.c.id);
    assert.equal(messages['native-tail-result'].taskId,ownerTask);
    assert.equal(messages['native-tail-result'].parentTurnId,ownerTurn);
  } finally {f.db.close();}
});

test('copied parent context and a foreign thread completion cannot supply child scope',async()=>{
  const f=fixture(),[thread,turn]=actual[0],file=f.child(thread);
  try {
    f.add(file,{type:'turn_context',timestamp:'2026-10-27T11:10:17Z',payload:{turn_id:ownerTurn,root_turn_id:ownerTurn}});
    f.add(file,{type:'response_item',timestamp:'2026-10-27T11:10:18Z',payload:{type:'message',role:'assistant',id:'restamped-parent',phase:'commentary',
      internal_chat_message_metadata_passthrough:{turn_id:ownerTurn}}});
    f.add(file,{type:'response_item',timestamp:'2026-10-27T11:10:19Z',payload:{type:'message',role:'assistant',id:'unknown-turn',phase:'commentary'}});
    f.answer(file,thread,turn);f.answer(file,'foreign',turn,'foreign');
    const {messages}=await chatProgressScope(f.cfg,f.c.id);
    assert.equal(messages['native-result'].taskId,undefined);assert.equal(messages['native-foreign'],undefined);
    assert.equal(messages['native-restamped-parent'],undefined);assert.equal(messages['native-unknown-turn'],undefined);
  } finally {f.db.close();}
});

test('an immediate non-root initiator keeps its identity while owner scope uses the proven root turn',async()=>{
  const f=fixture(),[thread,turn]=actual[0],file=f.child(thread);
  try {
    f.started(file,turn,ownerTurn,{turn_attribution:{turn_id:turn,parent_turn_id:'sibling-turn',root_turn_id:ownerTurn}});
    f.answer(file,thread,turn);
    const m=(await chatProgressScope(f.cfg,f.c.id)).messages['native-result'];
    assert.equal(m.parentTurnId,ownerTurn);assert.equal(m.nativeParentTurnId,'sibling-turn');assert.equal(m.taskId,ownerTask);
  } finally {f.db.close();}
});

test('remote conversations never read a same-ID local native file',async()=>{
  const f=fixture(),[thread,turn]=actual[0],file=f.child(thread);
  try {
    f.started(file,turn);f.answer(file,thread,turn);f.db.update(f.c.id,{executionHostId:'other-machine'});
    assert.deepEqual((await chatProgressScope(f.cfg,f.c.id)).messages,{});
  } finally {f.db.close();}
});

test('durable owner input remains a request filter option when native task_started is outside the tail',async()=>{
  const f=fixture();
  try {
    const {tasks}=await chatContext(f.cfg,f.c.id), request=tasks.find((t:any)=>t.id===ownerTurn);
    assert.equal(request?.title,'Owner input');assert(Number.isFinite(Date.parse(request.createdAt)));
  } finally {f.db.close();}
});

test('native task_started supplies request timing while durable input supplies the title',async()=>{
  const f=fixture();
  try {
    f.add(f.primary,{type:'event_msg',timestamp:'2026-10-27T11:09:55Z',payload:{type:'task_started',turn_id:ownerTurn}});
    const {tasks}=await chatContext(f.cfg,f.c.id), matching=tasks.filter((t:any)=>t.id===ownerTurn);
    assert.equal(matching.length,1);assert.equal(matching[0].createdAt,'2026-10-27T11:09:55Z');assert.equal(matching[0].title,'Owner input');
  } finally {f.db.close();}
});

test('missing native identity and conflicting owner inputs cannot create request filter options',async()=>{
  const missing=fixture(),conflict=fixture();
  try {
    fs.writeFileSync(missing.primary,JSON.stringify({type:'session_meta',payload:{id:randomUUID()}})+'\n');
    assert.deepEqual((await chatContext(missing.cfg,missing.c.id)).tasks,[]);
    conflict.input(ownerTurn,'different-task');
    assert.deepEqual((await chatContext(conflict.cfg,conflict.c.id)).tasks,[]);
  } finally {missing.db.close();conflict.db.close();}
});
