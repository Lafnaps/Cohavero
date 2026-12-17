import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {Store} from '../src/store.ts';
import {chatProgress} from '../src/chat-progress.ts';
import {chatContext,chatProgressScope} from '../src/chat-context.ts';
import {publicProgressKind,workspaceProgressType,mergeProgressMessage,progressRequestTurn} from '../src/public-progress.ts';
import {completedProgress} from '../ui/completed-progress.ts';

const stamp=(n:number)=>new Date(Date.parse('2026-01-02T10:00:00Z')+n*1000).toISOString();
const task={id:'synthetic-task',status:'completed',createdAt:stamp(0),updatedAt:stamp(100)};
function updater(extra:any={}) {
  const row:any={id:randomUUID(),role:'system',status:'completed',taskId:task.id,nativeTurnId:'resumed-parent',
    sender:'AgentWorkspace · update',deliveryMode:'after_step',createdAt:stamp(5),text:'Synthetic update continuation',attachments:[],...extra};
  row.updateResumeRequest=JSON.stringify({deliveryProtocol:'update-resume-v2',id:row.id,expectedMessage:'prior-input',
    expectedTask:row.taskId,expectedWaitingReport:'Synthetic handover',text:row.text,
    expectedIdentity:{nativeId:'synthetic-session',profile:'.codex-fixture',model:'fixture',pool:['.codex-fixture'],effort:'high',codexSpeed:'inherit'},
    deploymentKey:'synthetic-deployment',outcome:'worker_verified',proofSha256:'a'.repeat(64)});
  return row;
}
const changeReceipt=(row:any,edit:(r:any)=>void)=>{const r=JSON.parse(row.updateResumeRequest);edit(r);return {...row,updateResumeRequest:JSON.stringify(r)};};
function fixture(t:any) {
  assert(process.env.AW_TEST_ROOT);
  const root=path.join(process.env.AW_TEST_ROOT!,'updater-progress-'+randomUUID());fs.mkdirSync(root,{recursive:true});
  const cfg:any={runtime:root,userRoot:path.join(root,'users')},db=new Store(path.join(root,'workspace.sqlite'));t.after(()=>db.close());
  const c=db.create({engine:'codex',profile:'.codex-fixture',cwd:root,nativeId:randomUUID(),createdAt:stamp(0)});
  const dir=path.join(cfg.userRoot,c.profile,'sessions','2026','01','02');fs.mkdirSync(dir,{recursive:true});
  const append=(file:string,row:any)=>fs.appendFileSync(file,JSON.stringify(row)+'\n');
  const primary=path.join(dir,'rollout-'+c.nativeId+'.jsonl');append(primary,{type:'session_meta',payload:{id:c.nativeId}});
  const save=(row:any)=>{db.enqueue(c.id,row.id,row.text,row.attachments||[]);db.patchMessage(row.id,row);return row;};
  const helper=(n:number,parent='resumed-parent',ownTurn='helper-turn',file?:string)=>{
    const thread=randomUUID(),child=file||path.join(dir,'rollout-'+thread+'.jsonl');
    if(!file)append(child,{type:'session_meta',payload:{id:thread,timestamp:stamp(6),source:{subagent:{thread_spawn:{parent_thread_id:c.nativeId,agent_path:'/root/synthetic-helper'}}}}});
    append(child,{type:'turn_context',timestamp:stamp(7),payload:{turn_id:ownTurn,root_turn_id:parent}});
    const row={id:'native-synthetic-'+n,role:'assistant',status:n>6?'completed':'commentary',authorKind:'child',nativeTurnId:ownTurn,createdAt:stamp(10+n),text:'Synthetic helper '+n};
    append(child,{type:'response_item',timestamp:row.createdAt,payload:{type:'message',role:'assistant',id:row.id.slice(7),phase:n>6?'final_answer':'commentary',internal_chat_message_metadata_passthrough:{turn_id:ownTurn}}});
    save(row);return {row,file:child};
  };
  return {root,cfg,db,c,primary,append,save,helper};
}

test('only canonical v2 updater receipts prove the new continuation form',()=>{
  for(const outcome of ['worker_verified','aborted_before_stop','interrupted_needs_reconciliation','bootstrap_verified']) {
    const row=changeReceipt(updater({id:'stable-update-id'}),r=>{r.outcome=outcome;});
    assert.equal(workspaceProgressType(row),'continuation');assert.equal(publicProgressKind(row),'notice');
  }
  const row=updater();
  for(const patch of [{role:'user'},{id:'other-uuid'},{id:12345678},{taskId:'other-task'},{taskId:null},{nativeTurnId:null},
    {sender:'System'},{deliveryMode:'immediate'},{purpose:'workspace_work'},{workId:'peer-work'},{recipient:'Example/Role'},
    {parentTurnId:'foreign-parent'},{authorKind:'child'},{updateResumeRequest:undefined},{updateResumeRequest:'null'},
    {updateResumeRequest:'[]'},{updateResumeRequest:'broken'},{updateResumeRequest:' '+row.updateResumeRequest}]) {
    assert.equal(workspaceProgressType({...row,...patch}),null,JSON.stringify(patch));
    assert.equal(publicProgressKind({...row,...patch}),null,JSON.stringify(patch));
  }
  for(const edit of [
    (r:any)=>{r.deliveryProtocol='v1';},(r:any)=>{r.id='different-id';},(r:any)=>{r.expectedTask='other-task';},
    (r:any)=>{delete r.expectedMessage;},(r:any)=>{r.expectedWaitingReport='';},(r:any)=>{r.text='';},
    (r:any)=>{r.deploymentKey='';},(r:any)=>{r.outcome='unreviewed';},(r:any)=>{r.proofSha256='bad';},
    (r:any)=>{r.expectedIdentity=null;},(r:any)=>{r.expectedIdentity.nativeId='';},(r:any)=>{r.expectedIdentity.profile='';},
    (r:any)=>{delete r.expectedIdentity.model;},(r:any)=>{r.expectedIdentity.pool=[42];},(r:any)=>{r.expectedIdentity.codexSpeed='fastest';},
    (r:any)=>{r.extra='not in the manager canonical form';},
  ])assert.equal(publicProgressKind(changeReceipt(row,edit)),null,edit.toString());
});

test('pending updater forms stay nonpublic even with notice; errors remain explicit',()=>{
  for(const status of ['queued','sending','accepted','streaming','uncertain','interrupted','waiting_children'])
    for(const kind of [undefined,'notice'])assert.equal(publicProgressKind(updater({status,kind})),null);
  assert.equal(publicProgressKind(updater({completionPending:true})),null);
  assert.equal(publicProgressKind(updater({status:'uncertain',kind:'error'})),'error');
});

test('updater enters the journal exactly once and nine helpers get the exact task without exposing the receipt',async t=>{
  const f=fixture(t),input=f.save(updater()),helpers:any[]=[];let file1:string|undefined,file2:string|undefined;
  for(let n=0;n<9;n++){const h=f.helper(n,'resumed-parent',n%2?'helper-two':'helper-one',n%2?file2:file1);if(n%2)file2=h.file;else file1=h.file;helpers.push(h.row);}
  f.save({id:'primary-final',role:'assistant',status:'completed',authorKind:'primary',nativeTurnId:'resumed-parent',taskId:task.id,createdAt:stamp(25),text:'Final'});
  const before=f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all(),native=fs.readFileSync(f.primary);
  const page=await chatProgress(f.cfg,f.c.id),context=await chatContext(f.cfg,f.c.id);
  assert.equal(page.entries.length,10);assert.equal(new Set(page.entries.map(e=>e.id)).size,10);
  const entry=page.entries.find(e=>e.id===input.id)!;
  assert.equal(entry.sender,input.sender);assert.equal(entry.text,input.text);assert.equal(entry.kind,'notice');
  assert(!('updateResumeRequest' in entry));assert(!JSON.stringify(page).includes('proofSha256'));
  assert.equal(context.tasks.find((x:any)=>x.id==='resumed-parent')?.title,'Continuation after update');
  const index=new Map(page.entries.map(e=>[e.id,e]));
  for(const h of helpers){const e=index.get(h.id)!;assert.equal(e.taskId,task.id);assert.equal(e.parentTurnId,'resumed-parent');assert.equal(e.nativeTurnId,h.nativeTurnId);assert.equal(progressRequestTurn(e),'resumed-parent');}
  const messages=f.db.messages(f.c.id).map(m=>mergeProgressMessage(index.get(m.id),m)),available=new Set(index.keys());
  assert.equal(completedProgress(messages,true,[task],available).size,10);
  assert.equal(completedProgress(messages,false,[task],available).size,0);
  assert.equal(completedProgress(messages,true,[task],new Set()).size,0);
  assert(!completedProgress(messages,true,[task],available).has('primary-final'));
  assert.deepEqual(f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all(),before);assert.deepEqual(fs.readFileSync(f.primary),native);
});

for(const variant of ['pending','invalid-receipt','conflict-flag','two-updaters','user-conflict','children-conflict'])test('no false task from updater '+variant,async t=>{
  const f=fixture(t),row=updater();
  if(variant==='pending')row.completionPending=true;
  if(variant==='invalid-receipt')row.updateResumeRequest='{}';
  if(variant==='conflict-flag')row.progressScopeConflict=true;
  f.save(row);
  if(variant==='two-updaters')f.save(updater({taskId:'other-task'}));
  if(variant==='user-conflict')f.save({id:randomUUID(),role:'user',status:'completed',taskId:'other-task',nativeTurnId:row.nativeTurnId,text:'Owner',createdAt:stamp(5)});
  if(variant==='children-conflict')f.save({id:'children-'+'b'.repeat(40),role:'system',status:'completed',sender:'AgentWorkspace · continuation',taskId:'other-task',nativeTurnId:row.nativeTurnId,text:'Prior continuation',createdAt:stamp(5)});
  const h=f.helper(1),scope=(await chatProgressScope(f.cfg,f.c.id)).messages[h.row.id];
  assert.equal(scope.taskId,undefined);
  if(variant.includes('conflict')||variant==='two-updaters')assert.equal(scope.progressScopeConflict,true);
  const page=await chatProgress(f.cfg,f.c.id);assert(!completedProgress(page.entries,true,[task],new Set(page.entries.map(e=>e.id))).has(h.row.id));
});

test('reused helper follows each explicit updater turn and never the active task',async t=>{
  const f=fixture(t);f.save(updater());const first=f.helper(1);
  f.save(updater({taskId:'next-task',nativeTurnId:'next-parent'}));const next=f.helper(7,'next-parent','next-child',first.file);
  f.db.update(f.c.id,{activeTaskId:'unrelated-active'});
  const scope=await chatProgressScope(f.cfg,f.c.id);
  assert.equal(scope.messages[first.row.id].taskId,task.id);assert.equal(scope.messages[next.row.id].taskId,'next-task');
  assert.equal(scope.messages[next.row.id].parentTurnId,'next-parent');
});

test('updater guards preserve errors, questions, attachments, scope conflict and unfinished tasks',()=>{
  const rows=[updater(),updater({kind:'error'}),updater({kind:'question'}),updater({attachmentCount:1}),updater({progressScopeConflict:true})];
  const available=new Set(rows.map(m=>m.id));assert.deepEqual([...completedProgress(rows,true,[task],available).keys()],[rows[0].id]);
  for(const status of ['running','waiting_children','waiting_owner','paused_by_owner','cancelled','failed'])assert.equal(completedProgress(rows,true,[{...task,status}],available).size,0);
});

test('long updater remains full-text addressable with real sender and attachment guard',async t=>{
  const f=fixture(t),input=f.save(updater({text:'x'.repeat(65001)}));
  f.db.patchMessage(input.id,{attachments:['synthetic-file']});
  const page=await chatProgress(f.cfg,f.c.id),e=page.entries.find(e=>e.id===input.id)!;
  assert(e);assert.equal(e.sender,input.sender);assert.equal(e.text.length,64000);assert.equal(e.truncated,true);
  assert.equal(e.fullText,`/api/conversations/${f.c.id}/message-text/${input.id}`);assert.equal(e.attachmentCount,1);
  assert.equal(f.db.message(input.id)?.text,input.text);assert.equal(completedProgress([e],true,[task],new Set([e.id])).size,0);
});

for(const count of [60,61])test('updater pagination '+count+' filters before LIMIT and rejects v4 cursors',async t=>{
  const f=fixture(t),expected=[];
  for(let n=0;n<count;n++){expected.push(f.save(updater({createdAt:stamp(n)})).id);f.save({id:randomUUID(),role:'system',status:'completed',text:'Nonpublic noise',createdAt:stamp(n)});}
  const oldSource=createHash('sha256').update(JSON.stringify(['progress-v4',f.c.id,f.c.engine,f.c.profile,f.c.nativeId,f.c.createdAt])).digest('hex');
  const old=Buffer.from(JSON.stringify({source:oldSource,db:null,event:2,native:null})).toString('base64url');
  await assert.rejects(chatProgress(f.cfg,f.c.id,old),/Invalid progress cursor/);
  const rows=f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all();
  const head=await chatProgress(f.cfg,f.c.id);assert.notEqual(head.source,oldSource);assert.equal(head.entries.length,60);assert.equal(head.hasMore,count===61);
  const all=[...head.entries];if(head.cursor){const older=await chatProgress(f.cfg,f.c.id,head.cursor);all.push(...older.entries);assert.equal(older.hasMore,false);}
  assert.equal(all.length,count);assert.deepEqual(new Set(all.map(e=>e.id)),new Set(expected));
  assert.deepEqual(f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all(),rows);
});
