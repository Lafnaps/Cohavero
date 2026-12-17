import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {Store} from '../src/store.ts';
import {chatProgress} from '../src/chat-progress.ts';
import {chatContext,chatProgressScope} from '../src/chat-context.ts';
import {publicProgressKind,workspaceProgressType,mergeProgressMessage,mergePublicProgress,progressRequestTurn} from '../src/public-progress.ts';
import {completedProgress} from '../ui/completed-progress.ts';

// Synthetic metadata and public text only. No owner DB/native/API fixture data.
const at=(n:number)=>new Date(Date.parse('2026-01-01T10:00:00Z')+n*1000).toISOString();
const result=(n:number,extra:any={})=>({id:'work-result-'+randomUUID(),role:'system',status:'completed',
  taskId:'task-one',purpose:'workspace_result',sender:'Example/Role-'+n,recipient:'Example/Lead',
  nativeTurnId:null,text:'Public result '+n,createdAt:at(n),attachments:[],...extra});
const continuation=(extra:any={})=>({id:'children-'+createHash('sha1').update(randomUUID()).digest('hex'),
  role:'system',status:'completed',sender:'AgentWorkspace · continuation',taskId:'task-one',nativeTurnId:'parent-turn',
  text:'Continue after public results',createdAt:at(4),attachments:[],...extra});
function fixture(){
  assert(process.env.AW_TEST_ROOT);
  const root=path.join(process.env.AW_TEST_ROOT!,'system-progress-'+randomUUID());fs.mkdirSync(root,{recursive:true});
  const cfg:any={runtime:root,userRoot:path.join(root,'users')},db=new Store(path.join(root,'workspace.sqlite'));
  const c=db.create({engine:'codex',profile:'.codex-fixture',cwd:root,nativeId:randomUUID(),createdAt:at(0)});
  const directory=path.join(cfg.userRoot,c.profile,'sessions','2026','01','01');fs.mkdirSync(directory,{recursive:true});
  const append=(file:string,row:any)=>fs.appendFileSync(file,JSON.stringify(row)+'\n');
  const primary=path.join(directory,'rollout-'+c.nativeId+'.jsonl');append(primary,{type:'session_meta',payload:{id:c.nativeId}});
  const thread=randomUUID(),child=path.join(directory,'rollout-'+thread+'.jsonl');
  append(child,{type:'session_meta',payload:{id:thread,timestamp:at(5),source:{subagent:{thread_spawn:{parent_thread_id:c.nativeId,agent_path:'/root/synthetic-review'}}}}});
  const save=(row:any)=>{db.enqueue(c.id,row.id,row.text,row.attachments||[]);db.patchMessage(row.id,row);return row;};
  const start=(turn='helper-turn',parent='parent-turn')=>append(child,{type:'event_msg',timestamp:at(6),payload:{type:'task_started',turn_id:turn,root_turn_id:parent,turn_attribution:{turn_id:turn,parent_turn_id:parent,root_turn_id:parent}}});
  const helper=(n:number,status='commentary',turn='helper-turn')=>{
    const id='helper-'+n,row={id:'native-'+id,role:'assistant',authorKind:'child',status,nativeTurnId:turn,text:'Synthetic helper '+n,createdAt:at(7+n),attachments:[]};
    append(child,{type:'event_msg',timestamp:row.createdAt,payload:{type:'item_completed',thread_id:thread,turn_id:turn,item:{type:'AgentMessage',id,phase:status==='completed'?'final_answer':'commentary',text:row.text}}});
    return save(row);
  };
  return {root,cfg,db,c,directory,primary,child,thread,append,save,start,helper};
}
const task={id:'task-one',status:'completed',createdAt:at(0),updatedAt:at(100)};

test('mailbox forms are public without kind; arbitrary system payloads and unfinished continuations are not',()=>{
  for(const row of [result(1),continuation()]){assert.equal(publicProgressKind(row),'notice');assert.notEqual(workspaceProgressType(row),null);assert.equal(row.kind,undefined);}
  for(const patch of [{role:'user'},{purpose:'workspace_work'},{sender:'Untrusted'},{id:'random-system'}, {taskId:undefined},{workId:'other-work'},{nativeTurnId:'invented-native'}])
    assert.equal(publicProgressKind(result(1,patch)),null,JSON.stringify(patch));
  for(const patch of [{sender:'Unknown'},{id:'children-not-a-receipt'},{purpose:'workspace_work'},{nativeTurnId:null},{taskId:null},{authorKind:'child'}])
    assert.equal(publicProgressKind(continuation(patch)),null,JSON.stringify(patch));
  for(const status of ['queued','sending','accepted','streaming','uncertain','interrupted','waiting_children'])
    for(const kind of [undefined,'notice'])assert.equal(publicProgressKind(continuation({status,kind})),null,status);
  assert.equal(publicProgressKind(continuation({completionPending:true})),null);
  assert.equal(publicProgressKind(continuation({status:'uncertain',kind:'error'})),'error');
});

test('four historical system rows and three helpers join exactly once and fold only after journal availability',async()=>{
  const f=fixture();try{
    const systems=[1,2,3].map(n=>f.save(result(n)));systems.push(f.save(continuation()));f.start();
    const helpers=[f.helper(1),f.helper(2),f.helper(3,'completed')];
    f.save({id:'owner-final',role:'assistant',authorKind:'primary',status:'completed',taskId:task.id,text:'Owner final',createdAt:at(15)});
    const before=f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all();
    const page=await chatProgress(f.cfg,f.c.id),context=await chatContext(f.cfg,f.c.id);
    assert.equal(page.entries.length,7);assert.equal(new Set(page.entries.map(e=>e.id)).size,7);assert.equal(page.hasMore,false);
    for(const original of systems){const e=page.entries.find(e=>e.id===original.id)!;assert.equal(e.role,'system');assert.equal(e.sender,original.sender);assert.equal(e.text,original.text);assert.equal(e.kind,'notice');assert(!e.authorKind);assert(!e.parentTurnId);}
    for(const h of helpers){const e=page.entries.find(e=>e.id===h.id)!;assert.equal(e.taskId,task.id);assert.equal(e.parentTurnId,'parent-turn');assert.equal(e.nativeTurnId,'helper-turn');assert.equal(e.authorKind,'child');assert.equal(progressRequestTurn(e),'parent-turn');}
    assert.equal(context.tasks.find((t:any)=>t.id==='parent-turn')?.title,'Continuation after colleague results');
    const map=new Map(page.entries.map(e=>[e.id,e])),rows=f.db.messages(f.c.id).map(m=>mergeProgressMessage(map.get(m.id),m));
    assert.equal(completedProgress(rows,true,[task],new Set()).size,0);
    const available=new Set(page.entries.map(e=>e.id)),folded=completedProgress(rows,true,[task],available);
    assert.equal(folded.size,7);assert(!folded.has('owner-final'));
    available.delete(helpers[0].id);assert(!completedProgress(rows,true,[task],available).has(helpers[0].id));
    assert.deepEqual(f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all(),before,'GET projections never migrate old rows');
  }finally{f.db.close();}
});

for(const count of [60,61])test('system page boundary '+count+' excludes nonpublic noise before LIMIT and preserves DB bytes',async()=>{
  const f=fixture();const expected=[];for(let n=0;n<count;n++){expected.push(f.save(result(n)).id);f.save({id:'noise-id-'+n,role:'system',status:'completed',text:'Private instruction',createdAt:at(n)});}
  f.db.close();const file=path.join(f.root,'workspace.sqlite'),before=createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const page=await chatProgress(f.cfg,f.c.id);assert.equal(page.entries.length,60);assert.equal(page.hasMore,count===61);
  const entries=[...page.entries];if(page.cursor){const next=await chatProgress(f.cfg,f.c.id,page.cursor);assert.equal(next.entries.length,1);assert.equal(next.hasMore,false);entries.push(...next.entries);}
  assert.deepEqual(new Set(entries.map(e=>e.id)),new Set(expected));assert.equal(entries.length,count);
  assert(!JSON.stringify(entries).includes('Private instruction'));
  assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'),before);
});

test('previous projection cursors reset instead of skipping newly public historical system rows',async()=>{
  const f=fixture();try{
    const expected=Array.from({length:61},(_,n)=>f.save(result(n)).id);
    const previousSource=createHash('sha256').update(JSON.stringify(['progress-v3',f.c.id,f.c.engine,f.c.profile,f.c.nativeId,f.c.createdAt])).digest('hex');
    const exhaustedPrevious=Buffer.from(JSON.stringify({source:previousSource,db:null,event:2,native:null})).toString('base64url');
    await assert.rejects(chatProgress(f.cfg,f.c.id,exhaustedPrevious),/Invalid progress cursor/);
    const fresh=await chatProgress(f.cfg,f.c.id);
    assert.notEqual(fresh.source,previousSource,'A head refresh must reset an already paged client');
    assert.equal(fresh.entries.length,60);assert(fresh.cursor);
    const older=await chatProgress(f.cfg,f.c.id,fresh.cursor!);
    assert.deepEqual(new Set([...fresh.entries,...older.entries].map(e=>e.id)),new Set(expected));
    assert.equal(older.hasMore,false);
  }finally{f.db.close();}
});

test('long system text has its full-text link, original sender, attachment guard and stable ID',async()=>{
  const f=fixture();try{
    const attachmentPath=path.join(f.root,'synthetic.txt');fs.writeFileSync(attachmentPath,'Synthetic attachment');
    f.db.addAttachment({id:'fixture-attachment',name:'synthetic.txt',path:attachmentPath,mime:'text/plain',size:20,sha256:createHash('sha256').update(fs.readFileSync(attachmentPath)).digest('hex'),createdAt:at(0)});
    const row=f.save(result(1,{text:'é'.repeat(65001),attachments:['fixture-attachment']}));
    const page=await chatProgress(f.cfg,f.c.id),entry=page.entries.find(e=>e.id===row.id)!;
    assert.equal(entry.text.length,64000);assert.equal(entry.truncated,true);assert.equal(entry.fullText,`/api/conversations/${f.c.id}/message-text/${row.id}`);
    assert.equal(entry.sender,row.sender);assert.equal(entry.attachmentCount,1);assert.equal(completedProgress([entry],true,[task],new Set([entry.id])).size,0);
    assert.equal(f.db.message(row.id)?.text,row.text);
  }finally{f.db.close();}
});

test('reused helper takes each exact system parent task while conflicting owner IDs stay unresolved',async()=>{
  const f=fixture();try{
    f.save(continuation());f.start();const first=f.helper(1,'completed');
    f.save(continuation({nativeTurnId:'next-parent',taskId:'task-two'}));f.start('next-helper','next-parent');const second=f.helper(2,'completed','next-helper');
    f.save(continuation({nativeTurnId:'conflicted-parent'}));f.save(continuation({nativeTurnId:'conflicted-parent',taskId:'different-task'}));f.start('third-helper','conflicted-parent');const third=f.helper(3,'completed','third-helper');
    const {messages}=await chatProgressScope(f.cfg,f.c.id);
    assert.equal(messages[first.id].taskId,'task-one');assert.equal(messages[second.id].taskId,'task-two');assert.equal(messages[second.id].parentTurnId,'next-parent');
    assert.equal(messages[third.id].progressScopeConflict,true);assert.equal(messages[third.id].taskId,undefined);assert.equal(messages[third.id].parentTurnId,undefined);
  }finally{f.db.close();}
});

test('user and continuation conflicts and explicit uncertain scope cannot borrow valid task ownership',async()=>{
  for(const variant of ['user-conflict','flagged']){const f=fixture();try{
    f.save(continuation(variant==='flagged'?{progressScopeConflict:true}:{}));
    f.save({id:randomUUID(),role:'user',status:'completed',nativeTurnId:'parent-turn',taskId:variant==='flagged'?'task-one':'task-other',createdAt:at(4),text:'Owner'});
    f.start();const h=f.helper(1,'completed'),scope=(await chatProgressScope(f.cfg,f.c.id)).messages[h.id];
    assert.equal(scope.progressScopeConflict,true);assert.equal(scope.taskId,undefined);
  }finally{f.db.close();}}
});

test('copied parent, unknown, unavailable, remote and bounded missing child attribution never inherit continuation scope',async()=>{
  for(const variant of ['copied','unknown','missing','remote','bounded']){const f=fixture();try{
    f.save(continuation());f.db.update(f.c.id,{activeTaskId:'task-one'});
    if(variant==='copied'){
      f.append(f.child,{type:'turn_context',timestamp:at(6),payload:{turn_id:'parent-turn',root_turn_id:'parent-turn'}});
      f.append(f.child,{type:'response_item',timestamp:at(7),payload:{type:'message',id:'copied',role:'assistant',phase:'commentary',internal_chat_message_metadata_passthrough:{turn_id:'parent-turn'}}});
    }
    if(variant==='bounded'){f.start();f.append(f.child,{type:'response_item',payload:{type:'function_call_output',output:'x'.repeat(9*1024*1024)}});}
    const h=f.helper(1,'completed');
    if(variant==='missing')fs.renameSync(f.primary,f.primary+'.unavailable');
    if(variant==='remote')f.db.update(f.c.id,{executionHostId:'other-host'});
    const scope=await chatProgressScope(f.cfg,f.c.id);assert.equal(scope.messages[h.id]?.taskId,undefined,variant);assert.equal(scope.messages['native-copied'],undefined);
    if(variant==='bounded')assert.equal(scope.partial,true);
    const page=await chatProgress(f.cfg,f.c.id),e=page.entries.find(e=>e.id===h.id)!;assert(e);assert.equal(e.taskId,null);assert(!completedProgress([e],true,[task],new Set([h.id])).has(h.id));
  }finally{f.db.close();}}
});

test('system folding preserves finals/questions/errors/files/conflicts and pauses; completed stage remains explicit',()=>{
  const row=result(1),rows=[row,...[
    {id:'question',kind:'question'},{id:'error',kind:'error'},{id:'attachment',attachments:['file']},{id:'conflict',progressScopeConflict:true},
  ].map(p=>({...result(2),...p}))];
  const available=new Set(rows.map(m=>m.id));assert.deepEqual([...completedProgress(rows,true,[task],available).keys()],[row.id]);
  for(const status of ['running','paused_by_owner','waiting_children','waiting_owner','cancelled','failed'])assert.equal(completedProgress([row],true,[{...task,status}],available).size,0);
  const staged={...task,status:'waiting_children',stages:[{id:'stage',title:'Completed stage',status:'completed',startedAt:Date.parse(at(0)),completedAt:Date.parse(at(50)),startMessageId:'start',endMessageId:'final'}]};
  assert.equal(completedProgress([row],true,[staged],available).size,1);
  const conflict=mergePublicProgress({...row,source:'database'},{...row,source:'native',taskId:'other'});assert(conflict.progressScopeConflict);assert.equal(completedProgress([conflict],true,[task],available).size,0);
});
