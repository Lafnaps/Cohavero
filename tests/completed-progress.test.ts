import test from 'node:test';
import assert from 'node:assert/strict';
import {completedProgress} from '../ui/completed-progress.ts';
import {checkedEffort} from '../src/effort.ts';
test('undated history folds only primary commentary with a confirmed final in the same turn',()=>{
  const rows=[
    {id:'step1',role:'assistant',status:'commentary',nativeTurnId:'done',authorKind:'primary'},
    {id:'step2',role:'assistant',status:'commentary',nativeTurnId:'done',authorKind:'primary'},
    {id:'child',role:'assistant',status:'commentary',nativeTurnId:'done',authorKind:'child'},
    {id:'error',role:'system',status:'commentary',nativeTurnId:'done'},
    {id:'active',role:'assistant',status:'commentary',nativeTurnId:'active'},
    {id:'orphan',role:'assistant',status:'commentary'},
    {id:'unknown',role:'assistant',status:'commentary',nativeTurnId:'done'},
    {id:'final',role:'assistant',status:'completed',nativeTurnId:'done',authorKind:'primary'},
  ];
  assert.deepEqual([...completedProgress(rows)],[['step1',2],['step2',0]]);
  assert.equal(completedProgress(rows,false).size,0);
  assert.equal(completedProgress(rows.slice(0,-1)).size,0);
  assert.equal(rows.length,8,'display folding must never change durable history');
  assert.equal(completedProgress(rows.map(m=>({...m,authorKind:undefined}))).size,0);
});
test('a confirmed final folds preceding public progress across helpers, recovery and resumed turns',()=>{
  const row=(id:string,n:number,extra:any={})=>({id,createdAt:new Date(1792670000000+n*1000).toISOString(),role:'assistant',status:'commentary',...extra});
  const rows=[
    row('interrupted',0,{nativeTurnId:'interrupted',authorKind:'primary'}),
    row('helper',1,{authorKind:'child'}),
    row('recovery',2,{role:'system',kind:'notice'}),
    row('unknown-comment',3),
    row('error',4,{role:'system',kind:'error'}),
    row('final',5,{status:'completed',authorKind:'primary',nativeTurnId:'resumed'}),
    row('current',6,{authorKind:'primary',nativeTurnId:'resumed'}),
    row('still-working',7,{role:'system',kind:'notice'}),
  ];
  const original=structuredClone(rows);
  assert.deepEqual([...completedProgress(rows)],[['interrupted',4],['helper',0],['recovery',0],['unknown-comment',0]]);
  assert.deepEqual(rows,original,'folding never removes text or timestamps from stored progress');
  assert.equal(completedProgress(rows,false).size,0);
});
test('only confirmed main-agent results close progress; errors and user/peer messages remain',()=>{
  const rows:any[]=[
    {id:'step',role:'assistant',status:'commentary',createdAt:'2026-10-22T10:00:00Z'},
    {id:'user',role:'user',status:'commentary',createdAt:'2026-10-22T10:00:00Z'},
    {id:'peer',role:'system',status:'commentary',createdAt:'2026-10-22T10:00:00Z'},
    {id:'error',role:'assistant',kind:'error',status:'commentary',createdAt:'2026-10-22T10:00:00Z'},
    {id:'done',role:'assistant',status:'completed',createdAt:'2026-10-22T10:01:00Z',authorKind:'child'},
  ];
  assert.equal(completedProgress(rows).size,0);
  rows[4].authorKind=undefined;assert.equal(completedProgress(rows).size,0);
  rows[4].authorKind='primary';assert.deepEqual([...completedProgress(rows)],[['step',1]]);
});
test('progress groups under the next chronological result even when final input order differs',()=>{
  const rows:any[]=[
    {id:'a',role:'assistant',status:'commentary',createdAt:'2026-10-22T10:00:00Z'},
    {id:'b',role:'assistant',status:'commentary',createdAt:'2026-10-22T10:02:00Z'},
    {id:'second',role:'assistant',status:'completed',createdAt:'2026-10-22T10:03:00Z',authorKind:'primary'},
    {id:'first',role:'assistant',status:'completed',createdAt:'2026-10-22T10:01:00Z',authorKind:'primary'},
  ];
  assert.deepEqual([...completedProgress(rows)],[['a',1],['b',1]]);
});
test('a current step in the same millisecond as an earlier final stays visible',()=>{
  const stamp='2026-10-22T10:00:00.123Z';
  const rows=[
    {id:'finished-step',role:'assistant',status:'commentary',createdAt:stamp,position:1},
    {id:'final',role:'assistant',status:'completed',createdAt:stamp,position:2,authorKind:'primary'},
    {id:'current-step',role:'assistant',status:'commentary',createdAt:stamp,position:3,authorKind:'primary'},
    {id:'current-notice',role:'system',status:'commentary',createdAt:stamp,kind:'notice'},
  ];
  assert.deepEqual([...completedProgress(rows)],[['finished-step',1]]);
});
test('effort validates engine levels without mapping unsupported values silently',()=>{
  assert.equal(checkedEffort('codex','xhigh'),'xhigh');assert.equal(checkedEffort('codex','ultra'),'ultra');assert.equal(checkedEffort('claude','max'),'max');
  assert.throws(()=>checkedEffort('claude','ultra'));assert.throws(()=>checkedEffort('codex','typo'));
});

const scoped=(id:string,taskId:string,status='commentary',extra:any={})=>({id,taskId,role:'assistant',authorKind:'primary',status,createdAt:'2026-10-23T10:01:00Z',...extra});

test('a completed answer cannot fold a task that is still open, waiting, failed or cancelled',()=>{
  const rows=[scoped('step','task'),scoped('ack','task','completed',{createdAt:'2026-10-23T10:02:00Z'})];
  for(const status of ['running','waiting_owner','waiting_children','failed','cancelled','queued','uncertain'])
    assert.equal(completedProgress(rows,true,[{id:'task',status}]).size,0,status);
  assert.equal(completedProgress(rows,true,null).size,0,'task snapshot unavailable');
  assert.equal(completedProgress(rows,true,[]).size,0,'missing task is not completion');
});

test('only a confirmed whole-task completion folds its own progress, including helpers and resumed turns',()=>{
  const rows=[scoped('step','done'),scoped('other','open'),scoped('helper','done','commentary',{authorKind:'child'}),scoped('error','done','commentary',{kind:'error'}),scoped('ack','done','completed'),scoped('continued','done'),scoped('child-final','done','completed',{authorKind:'child'})];
  const original=structuredClone(rows);
  assert.deepEqual([...completedProgress(rows,true,[{id:'done',status:'completed'},{id:'open',status:'running'}])],[['step',3],['helper',0],['continued',0]]);
  assert.deepEqual(rows,original,'no durable text, identity or timestamps changed');
  assert.equal(completedProgress(rows,false,[{id:'done',status:'completed'}]).size,0);
  assert.equal(completedProgress(rows,true,[{id:'done',status:'running'}]).size,0,'reopened task unfolds');
});

test('new activity protects a reopened task even before its status snapshot catches up',()=>{
  const task={id:'task',status:'completed',updatedAt:Date.parse('2026-10-23T10:02:00Z')};
  for(const newRow of [scoped('new','task','commentary',{createdAt:'2026-10-23T10:03:00Z'}),scoped('new','task','accepted',{role:'user'}),scoped('new','task','streaming')])
    assert.equal(completedProgress([scoped('old','task'),scoped('final','task','completed'),newRow],true,[task]).size,0);
});

test('task boundaries never borrow another task final or hide unbound modern progress',()=>{
  const stamp='2026-10-23T10:00:00Z';
  const tasks=[{id:'task',status:'completed',createdAt:Date.parse(stamp)}];
  const rows=[scoped('before','', 'commentary',{createdAt:'2026-10-22T10:00:00Z'}),scoped('legacy-final','', 'completed',{createdAt:'2026-10-22T10:01:00Z'}),scoped('unknown',''),scoped('task-final','task','completed'),scoped('modern-unscoped-final','','completed',{createdAt:'2026-10-23T10:02:00Z'}),scoped('orphan','missing')];
  assert.deepEqual([...completedProgress(rows,true,tasks)],[['before',1]]);
  assert.equal(completedProgress(rows,true,null).size,0,'loading must not briefly fold history');
});

test('a work-linked message requires its own completion and child completion never closes the parent',()=>{
  const rows=[scoped('child-step','','commentary',{workId:'child'}),scoped('parent-step','parent')];
  assert.deepEqual([...completedProgress(rows,true,[{id:'child',status:'completed'},{id:'parent',status:'waiting_children'}])],[['child-step',1]]);
  assert.equal(completedProgress(rows,true,[]).size,0);
});
