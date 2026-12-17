import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {Store} from '../src/store.ts';
import {chatContext} from '../src/chat-context.ts';
import {chatProgress} from '../src/chat-progress.ts';
import {mergeProgressMessage, progressRequestTurn} from '../src/public-progress.ts';
import {completedProgress} from '../ui/completed-progress.ts';
import {needsProgressPage, mergeProgress} from '../ui/progress-state.ts';

// Synthetic forms only: a reused child is older than eight newer child files.
const stamp=(n:number)=>new Date(Date.parse('2026-01-02T10:00:00Z')+n*1000).toISOString();
const task={id:'owner-task',status:'completed',createdAt:stamp(0),updatedAt:stamp(100)};
function fixture(t:any, newer=8) {
  assert(process.env.AW_TEST_ROOT);
  const root=path.join(process.env.AW_TEST_ROOT!,'mobile-helper-'+randomUUID());fs.mkdirSync(root,{recursive:true});
  const cfg:any={runtime:root,userRoot:path.join(root,'users')},db=new Store(path.join(root,'workspace.sqlite'));t.after(()=>db.close());
  const c=db.create({engine:'codex',profile:'.codex-fixture',cwd:root,nativeId:randomUUID(),createdAt:stamp(0),activeTaskId:'unrelated-active'});
  const dir=path.join(cfg.userRoot,c.profile,'sessions','2026','01','02');fs.mkdirSync(dir,{recursive:true});
  const add=(file:string,row:any)=>fs.appendFileSync(file,JSON.stringify(row)+'\n');
  const primary=path.join(dir,'rollout-000-'+c.nativeId+'.jsonl');add(primary,{type:'session_meta',payload:{id:c.nativeId}});
  const save=(row:any)=>{db.enqueue(c.id,row.id,row.text||'Synthetic',row.attachments||[]);db.patchMessage(row.id,row);return row;};
  const input=(turn='owner-turn',taskId=task.id)=>save({id:randomUUID(),role:'user',status:'completed',nativeTurnId:turn,taskId,createdAt:stamp(1),text:'Owner input'});
  const owner=input();
  const child=(rank:number,parent=c.nativeId)=>{
    const thread=randomUUID(),file=path.join(dir,'rollout-'+String(999-rank).padStart(3,'0')+'-'+thread+'.jsonl');
    add(file,{type:'session_meta',payload:{id:thread,timestamp:stamp(2),source:{subagent:{thread_spawn:{parent_thread_id:parent,agent_path:'/root/reused-reviewer'}}}}});
    return file;
  };
  const others=Array.from({length:newer},(_,i)=>child(i)),file=child(newer);
  const scope=(turn='helper-turn',parent='owner-turn',extra:any={})=>add(file,{type:'event_msg',timestamp:stamp(10),payload:{type:'task_started',turn_id:turn,root_turn_id:parent,turn_attribution:{turn_id:turn,parent_turn_id:parent,root_turn_id:parent},...extra}});
  const answer=(id:string,status='completed',turn='helper-turn')=>{
    const row=save({id:'native-'+id,role:'assistant',status,authorKind:'child',nativeTurnId:turn,createdAt:stamp(status==='completed'?30:20),text:'Synthetic helper '+id,attachments:[]});
    add(file,{type:'response_item',timestamp:row.createdAt,payload:{type:'message',role:'assistant',id,phase:status==='completed'?'final_answer':'commentary',internal_chat_message_metadata_passthrough:{turn_id:turn}}});
    return row;
  };
  return {root,cfg,db,c,dir,file,primary,others,add,save,input,owner,scope,answer};
}

test('page-targeted lookup recovers both reused helper messages beyond the newest eight files',async t=>{
  const f=fixture(t);f.input('old-owner','old-task');f.scope('old-helper','old-owner');const old=f.answer('old','completed','old-helper');
  f.scope();const commentary=f.answer('comment','commentary'),result=f.answer('result');
  const final=f.save({id:'main-final',role:'assistant',status:'completed',authorKind:'primary',taskId:task.id,nativeTurnId:'owner-turn',createdAt:stamp(40),text:'Primary answer'});
  const before=f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all(),native=fs.readFileSync(f.file);
  // A warm generic context must not poison the page-specific cache.
  await chatContext(f.cfg,f.c.id);
  const page=await chatProgress(f.cfg,f.c.id),byId=new Map(page.entries.map(e=>[e.id,e]));
  for(const row of [commentary,result]) {
    const entry=byId.get(row.id)!;assert(entry);assert.equal(entry.taskId,task.id);assert.equal(entry.parentTurnId,'owner-turn');
    assert.equal(entry.authorPath,'/root/reused-reviewer');assert.equal(entry.nativeTurnId,'helper-turn');assert.equal(entry.text,row.text);
    assert.equal(progressRequestTurn(entry),'owner-turn');assert.equal(entry.truncated,false);
  }
  assert.equal(byId.get(old.id)?.taskId,'old-task');assert.equal(byId.get(old.id)?.parentTurnId,'old-owner');
  const messages=f.db.messages(f.c.id).map(m=>mergeProgressMessage(byId.get(m.id),m));
  const ids=new Set([commentary.id,result.id]),available=new Set(byId.keys());
  const stage={id:'checked-stage',title:'Checked stage',status:'completed',startedAt:Date.parse(stamp(5)),completedAt:Date.parse(stamp(40)),startMessageId:f.owner.id,endMessageId:final.id};
  for(const tasks of [[task],[{...task,status:'running',stages:[stage]}]]) {
    const folds=completedProgress(messages,true,tasks,available);assert.deepEqual(new Set(folds.keys()),ids);
    assert(!folds.has(final.id));assert(!folds.has(f.owner.id));
    assert.equal(completedProgress(messages,false,tasks,available).size,0);
    assert.equal(completedProgress(messages,true,tasks,new Set()).size,0);
  }
  for(const status of ['running','waiting_children','paused_by_owner','waiting_owner'])assert.equal(completedProgress(messages,true,[{...task,status}],available).size,0);
  for(const patch of [{kind:'question'},{kind:'error'},{attachments:['file']},{attachmentCount:1},{progressScopeConflict:true}]) {
    const protectedRow={...byId.get(result.id),...patch};assert.equal(completedProgress([protectedRow],true,[task],available).size,0);
  }
  assert.deepEqual(f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all(),before);assert.deepEqual(fs.readFileSync(f.file),native);
});

for(const count of [60,61])test('page-specific cache, journal availability and pagination '+count,async t=>{
  const f=fixture(t);f.scope();const target=f.answer('paged-result');
  for(let i=1;i<count;i++)f.save({id:'newer-row-'+i,role:'assistant',status:'commentary',authorKind:'primary',createdAt:stamp(50+i),text:'Newer progress'});
  const head=await chatProgress(f.cfg,f.c.id);assert.equal(head.entries.length,60);assert.equal(head.hasMore,count===61);
  let entries=head.entries;
  if(count===61) {
    assert(!entries.some(e=>e.id===target.id));assert(needsProgressPage(entries,head.cursor,stamp(1)));
    assert.equal(completedProgress([target],true,[task],new Set(entries.map(e=>e.id))).size,0);
    const next=await chatProgress(f.cfg,f.c.id,head.cursor!);assert.equal(next.hasMore,false);
    entries=mergeProgress(entries,next.entries);entries=mergeProgress(entries,next.entries);
  }
  assert.equal(entries.length,count);const entry=entries.find(e=>e.id===target.id)!;assert.equal(entry.taskId,task.id);
  assert.equal(entries.filter(e=>e.id===target.id).length,1);assert.equal(completedProgress([entry],true,[task],new Set(entries.map(e=>e.id))).size,1);
});

test('changed identity projection rejects v5 cursors',async t=>{
  const f=fixture(t);const source=createHash('sha256').update(JSON.stringify(['progress-v5',f.c.id,f.c.engine,f.c.profile,f.c.nativeId,f.c.createdAt])).digest('hex');
  const old=Buffer.from(JSON.stringify({source,db:1,native:null,event:null})).toString('base64url');
  await assert.rejects(chatProgress(f.cfg,f.c.id,old),/Invalid progress cursor/);
});

for(const variant of ['missing','copied-root','turn-conflict','owner-conflict','remote','missing-root','outside-discovery','outside-tail','budget'] as const)
test('bounded lookup never invents scope: '+variant,async t=>{
  const f=fixture(t,variant==='outside-discovery'?128:8);
  if(variant!=='missing')f.scope(variant==='copied-root'?'owner-turn':'helper-turn');
  if(variant==='turn-conflict')f.scope('helper-turn','different-owner');
  if(variant==='owner-conflict')f.input('owner-turn','different-task');
  if(variant==='outside-tail')fs.appendFileSync(f.file,'x'.repeat(8*1024*1024)+'\n');
  if(variant==='budget')for(const file of f.others)fs.appendFileSync(file,'x'.repeat(8*1024*1024)+'\n');
  const row=f.answer('unproven','completed',variant==='copied-root'?'owner-turn':'helper-turn');
  if(variant==='remote')f.db.update(f.c.id,{executionHostId:'elsewhere'});
  if(variant==='missing-root')fs.unlinkSync(f.primary);
  const page=await chatProgress(f.cfg,f.c.id),entry=page.entries.find(e=>e.id===row.id)!;
  assert(entry);assert(!entry.taskId);assert(!entry.parentTurnId);
  if(variant.includes('conflict'))assert.equal(entry.progressScopeConflict,true);
  assert.equal(completedProgress([entry],true,[task],new Set([row.id])).size,0);
});

test('cold discovery after cache eviction preserves exact reused turn ownership',async t=>{
  const f=fixture(t);f.scope();const row=f.answer('evicted');
  assert.equal((await chatProgress(f.cfg,f.c.id)).entries.find(e=>e.id===row.id)?.taskId,task.id);
  for(let n=0;n<25;n++){const other=fixture(t,0);await chatContext(other.cfg,other.c.id);}
  assert.equal((await chatProgress(f.cfg,f.c.id)).entries.find(e=>e.id===row.id)?.taskId,task.id);
});
