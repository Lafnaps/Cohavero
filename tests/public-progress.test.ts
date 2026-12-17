import test from 'node:test';
import assert from 'node:assert/strict';
import {publicProgressKind, progressRequestTurn, mergePublicProgress, mergeProgressMessage} from '../src/public-progress';
import {completedProgress} from '../ui/completed-progress';
import {mergeProgress} from '../ui/progress-state';

test('the public journal includes helper results but excludes primary finals and nonpublic payloads',()=>{
  assert.equal(publicProgressKind({role:'assistant',status:'commentary'}),'commentary');
  assert.equal(publicProgressKind({role:'assistant',status:'completed',authorKind:'child'}),'helper_result');
  assert.equal(publicProgressKind({role:'system',kind:'notice'}),'notice');
  assert.equal(publicProgressKind({role:'system',kind:'error'}),'error');
  for(const row of [
    {role:'assistant',status:'completed',authorKind:'primary'},
    {role:'assistant',status:'completed'},
    {role:'assistant',status:'reasoning'},
    {role:'tool',status:'completed'},
    {role:'user',status:'commentary'},
    {role:'system',status:'commentary'},
  ]) assert.equal(publicProgressKind(row),null,JSON.stringify(row));
});

test('native public text and later database scope survive both merge orders and detail overlay',()=>{
  const native={id:'child',source:'native',text:'Full public helper answer',createdAt:'2026-10-27T11:14:00Z',role:'assistant',status:'commentary'};
  const db={...native,source:'database',text:'Full public',role:'assistant',status:'completed',authorKind:'child',authorPath:'/root/review',nativeTurnId:'child-turn',taskId:'owner-task',parentTurnId:'root-turn'};
  const detail={id:'child',role:'assistant',status:'completed',authorKind:'child',text:'Original durable answer',attachments:['result-file'],nativeTurnId:'child-turn',taskId:undefined};
  for(const [first,second] of [[native,db],[db,native]]) {
    const result=mergePublicProgress(first,second);
    assert.equal(result.text,native.text);assert.equal(result.source,'native');
    assert.equal(result.taskId,'owner-task');assert.equal(result.parentTurnId,'root-turn');
    assert.equal(result.nativeTurnId,'child-turn');assert.equal(result.authorKind,'child');
    assert.equal(result.status,'completed');
    assert.equal(progressRequestTurn(result),'root-turn');
    const overlaid=mergeProgressMessage(result,detail);
    assert.equal(overlaid.text,detail.text);assert.equal(overlaid.status,'completed');
    assert.equal(overlaid.taskId,'owner-task');assert.equal(overlaid.parentTurnId,'root-turn');
    assert.deepEqual(overlaid.attachments,['result-file']);
    const poll=[result];assert.equal(mergeProgress(poll,[db]),poll,'identical enrichment must not churn the timeline');
  }
  assert.equal(db.text,'Full public','sources stay immutable');
  assert.equal(detail.taskId,undefined);
});

test('conflicting confirmed identities remain journaled but never acquire a task or request filter',()=>{
  const original={id:'a',role:'assistant',status:'commentary',text:'Public update',taskId:'one',nativeTurnId:'turn',source:'native'};
  for(const conflict of [{taskId:'two'},{nativeTurnId:'other'},{parentTurnId:'second'},{authorKind:'child'}]) {
    const first={...original,parentTurnId:'first',authorKind:'primary'};
    const result=mergePublicProgress(first,{...first,...conflict,source:'database'});
    assert.equal(result.progressScopeConflict,true);assert.equal(result.taskId,undefined);assert.equal(result.parentTurnId,undefined);
    assert.equal(progressRequestTurn(result,{messages:{a:{turnId:'guessed'}}}), '');
    assert.equal(publicProgressKind(result),'commentary');
    assert.equal(completedProgress([result],true,[{id:'one',status:'completed'}]).size,0);
    assert.equal(mergeProgressMessage(result,first).progressScopeConflict,true,'detail cannot erase a detected conflict');
  }
});

test('request filtering uses the proven parent without replacing helper authorship',()=>{
  const child={id:'child',authorKind:'child',nativeTurnId:'child-turn',parentTurnId:'root-turn'};
  assert.equal(progressRequestTurn(child,{messages:{child:{turnId:'different-context'}}}),'root-turn');
  assert.equal(child.nativeTurnId,'child-turn');
  assert.equal(progressRequestTurn({id:'event:1',nativeTurnId:'root-turn'}),'root-turn');
  assert.equal(progressRequestTurn({id:'old'},{messages:{old:{turnId:'legacy-turn'}}}),'legacy-turn');
  assert.equal(progressRequestTurn({id:'unknown'},{}),'');
  assert.equal(progressRequestTurn({id:'child',authorKind:'child',nativeTurnId:'child-turn'}),'');
  assert.equal(progressRequestTurn({id:'child',nativeTurnId:'child-turn'},{messages:{child:{kind:'child',parentTurnId:'root-turn'}}}),'root-turn');
  assert.equal(progressRequestTurn(child,{messages:{child:{progressScopeConflict:true}}}),'');
});

test('missing native authorship does not erase proven child metadata or attached-file guards',()=>{
  const native={id:'child',source:'native',text:'Public result',authorKind:null,authorPath:null,attachmentCount:0};
  const db={id:'child',source:'database',authorKind:'child',authorPath:'/root/check',status:'completed',role:'assistant',attachmentCount:1};
  const merged=mergePublicProgress(native,db);
  assert.equal(merged.authorKind,'child');assert.equal(merged.authorPath,'/root/check');assert.equal(merged.attachmentCount,1);
  const detail=mergeProgressMessage(merged,{...native,source:undefined,attachments:[]});
  assert.equal(detail.authorKind,'child');assert.equal(detail.attachmentCount,1);
});

test('the reported six comments, three helper results and two reports share one retrievable fold',()=>{
  const at=(second:number)=>new Date(Date.parse('2026-10-27T11:10:00Z')+second*1000).toISOString();
  const row=(id:string,second:number,extra:any={})=>({id,taskId:'task',role:'assistant',status:'commentary',authorKind:'primary',nativeTurnId:'root',createdAt:at(second),...extra});
  const comments=Array.from({length:6},(_,i)=>row('comment-'+i,i));
  const helpers=Array.from({length:3},(_,i)=>row('helper-'+i,i+6,{status:'completed',authorKind:'child',nativeTurnId:'child-'+i,parentTurnId:'root'}));
  const reports=[row('event:1',9,{role:'system',kind:'notice'}),row('event:2',10,{role:'system',kind:'notice'})];
  const final=row('final',11,{status:'completed'});
  const rows=[...comments,...helpers,...reports,final], original=structuredClone(rows);
  const task={id:'task',status:'completed',updatedAt:at(11)};
  const journal=new Set(rows.filter(publicProgressKind).map(m=>m.id));
  assert.equal(journal.size,11);
  const folds=completedProgress(rows,true,[task],journal);
  assert.equal(folds.size,11);assert.equal(folds.get('comment-0'),11);assert(!folds.has('final'));
  assert.deepEqual(rows,original);
  for(const helper of helpers) assert.equal(progressRequestTurn(helper),'root');
  journal.delete('helper-2');
  const partial=completedProgress(rows,true,[task],journal);
  assert(!partial.has('helper-2'));assert.equal(partial.size,10,'unloaded journal rows remain visible in chat');
  assert.equal(completedProgress(rows,true,[task],new Set()).size,0);
});

test('questions, errors, files and unresolved helper ownership remain visible after completion',()=>{
  const base={role:'assistant',status:'commentary',taskId:'task',authorKind:'primary',createdAt:'2026-10-27T11:10:00Z'};
  const rows=[
    {...base,id:'question',kind:'question'},
    {...base,id:'error',kind:'error'},
    {...base,id:'attachment',attachments:['file']},
    {...base,id:'file-count',attachmentCount:1},
    {...base,id:'unbound-child',authorKind:'child',status:'completed'},
    {...base,id:'unknown-task-child',taskId:undefined,authorKind:'child',status:'completed',parentTurnId:'root'},
    {...base,id:'proven-child',authorKind:'child',status:'completed',parentTurnId:'root',nativeTurnId:'child'},
  ];
  const tasks=[{id:'task',status:'completed',createdAt:'2026-10-27T11:00:00Z'}];
  assert.deepEqual([...completedProgress(rows,true,tasks)],[['proven-child',1]]);
  for(const status of ['running','waiting_owner','waiting_children','closing','failed','cancelled'])
    assert.equal(completedProgress(rows,true,[{...tasks[0],status}]).size,0,status);
});

test('a helper follows its proven parent branch and never closes an active branch',()=>{
  const startedAt=Date.parse('2026-10-27T11:00:00Z'),completedAt=startedAt+60000;
  const main={id:'main',title:'Main',status:'completed',startedAt,completedAt,startMessageId:'start',endMessageId:'final',turnIds:['main-turn']};
  const branch={...main,id:'branch',branch:'review',status:'in_progress',turnIds:['branch-turn']};
  const task={id:'task',status:'running',stages:[main,branch]};
  const child={id:'helper',role:'assistant',status:'completed',authorKind:'child',taskId:'task',parentTurnId:'branch-turn',nativeTurnId:'helper-turn',createdAt:new Date(startedAt+1000).toISOString()};
  assert.equal(completedProgress([child],true,[task]).size,0);
  branch.status='completed';
  assert.deepEqual([...completedProgress([child],true,[task])],[['helper',1]]);
  assert.equal(child.nativeTurnId,'helper-turn');
});
