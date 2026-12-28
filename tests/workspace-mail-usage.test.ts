import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {WorkspaceMail, type Work, type WorkState} from '../src/workspace-mail.ts';
import type {Store} from '../src/store.ts';

const now=1_800_000_000_000;
function work(id:string,patch:Partial<Work>={}):Work {
  return {id,key:id,fingerprint:id,from:'owner',to:'recipient',kind:'task',text:id,
    attachments:[],parent:null,replyTo:null,root:id,depth:0,status:'queued',reason:'',
    createdAt:now,updatedAt:now,...patch};
}
function fixture(t:TestContext) {
  const db=new DatabaseSync(':memory:'),mail=new WorkspaceMail({db} as Store);
  t.after(()=>db.close());
  const put=(w:Work)=>db.prepare('INSERT OR REPLACE INTO workspace_work VALUES(?,?,?,?,?,?,?)')
    .run(w.id,w.from,w.key,w.to,w.parent,w.status,JSON.stringify(w));
  const attempt=(id:string,w:Work,root=w.root,status='completed')=>db.prepare('INSERT INTO workspace_attempts VALUES(?,?,?)')
    .run(id,w.id,JSON.stringify({id,workId:w.id,root,status}));
  const raw=()=>JSON.stringify({work:db.prepare('SELECT * FROM workspace_work ORDER BY rowid').all(),
    attempts:db.prepare('SELECT * FROM workspace_attempts ORDER BY rowid').all()});
  return {db,mail,put,attempt,raw};
}

test('batch usage preserves root chains, terminal and time boundaries, every attempt, and input order',t=>{
  t.mock.method(Date,'now',()=>now);
  const f=fixture(t),states:WorkState[]=['queued','dispatched','running','waiting_children','waiting_owner','completed','cancelled','uncertain'];
  const timestamps=[now-60001,now-60000,now-59999,now,now+1000,now,now,now];
  const chain=states.map((status,i)=>work('a'+i,{root:'a0',parent:i?'a'+(i-1):null,depth:i,
    conversationId:'chat'+i,status,createdAt:timestamps[i],taskDisposition:{version:1,dispatches:i},
    reason:status==='uncertain'?'UNKNOWN/noReplay; owner Stop':''}));
  const note=work('note',{root:'a0',kind:'note',taskDisposition:{version:1,dispatches:5}});
  const reply=work('reply',{root:'a0',kind:'reply',taskDisposition:{version:1,dispatches:7}});
  // Root identity wins even when the parent link points into another chain.
  const other=work('other',{parent:'a0',taskDisposition:{version:1,dispatches:9}});
  [...chain,note,reply,other].forEach(f.put);
  ['sending','running','completed','failed','cancelled','interrupted','unknown'].forEach((state,i)=>
    f.attempt('attempt'+i,chain[i],chain[i].root,state));
  f.attempt('retry',chain[0],chain[0].root,'failed');
  f.attempt('root-authority',other,'a0');
  f.attempt('different-root',chain[0],'other');
  const selected=[chain[7],other,chain[0],chain[7],work('absent')].map(w=>structuredClone(w));
  selected[0].stages=[{id:'stage',title:'Stage',status:'completed',startMessageId:'input',startedAt:now}];
  selected[0].progressGuard={execution:'turn',signature:'signature',repeated:4,failures:2,blocked:'owner Stop'};
  const before=f.raw(),inputs=JSON.stringify(selected),legacy=selected.map(w=>f.mail.usage(w));
  const actual=f.mail.usageBatch(selected);
  assert.deepEqual(actual,legacy);
  assert.deepEqual(actual[0],{depth:7,openTasks:6,createdLastMinute:7,dispatches:49,stages:1,repeated:4,failures:2});
  assert.deepEqual(actual[1],{depth:0,openTasks:1,createdLastMinute:1,dispatches:10,stages:0,repeated:0,failures:0});
  assert.deepEqual(actual[4],{depth:0,openTasks:0,createdLastMinute:0,dispatches:0,stages:0,repeated:0,failures:0});
  assert.equal(actual[3].stages,0,'per-work fields come from that input, not another item with the same root');
  assert.equal(JSON.stringify(selected),inputs);
  assert.equal(f.raw(),before,'reads preserve durable Work, Stop/UNKNOWN reasons and attempt receipts');
});

test('the next batch observes changed work and attempts and a later rolling-minute boundary',t=>{
  let time=now;
  t.mock.method(Date,'now',()=>time);
  const f=fixture(t),root=work('root',{createdAt:now-59999}),child=work('child',{root:'root',status:'completed',createdAt:now-59999});
  f.put(root);f.put(child);f.attempt('first',root);
  const first=f.mail.usageBatch([root])[0];
  assert.deepEqual(first,{depth:0,openTasks:1,createdLastMinute:2,dispatches:1,stages:0,repeated:0,failures:0});
  f.put({...root,status:'cancelled',taskDisposition:{version:1,dispatches:3}});
  f.put({...child,status:'uncertain'});
  f.put(work('new-child',{root:'root',createdAt:now+2}));
  f.attempt('second',child,'root','unknown');
  // Attempt root changes must be visible; counting by work_id would be wrong.
  f.db.prepare('UPDATE workspace_attempts SET data=? WHERE id=?')
    .run(JSON.stringify({id:'first',workId:root.id,root:'unrelated',status:'completed'}),'first');
  time=now+2;
  const second=f.mail.usageBatch([root])[0];
  assert.deepEqual(second,f.mail.usage(root));
  assert.deepEqual(second,{depth:0,openTasks:2,createdLastMinute:1,dispatches:4,stages:0,repeated:0,failures:0});
  assert.deepEqual(first,{depth:0,openTasks:1,createdLastMinute:2,dispatches:1,stages:0,repeated:0,failures:0},'prior result is detached');
  f.db.prepare('DELETE FROM workspace_attempts WHERE id=?').run('second');
  assert.equal(f.mail.usageBatch([root])[0].dispatches,3,'attempt deletion is visible on the next call');
});

test('56 tasks use bounded indexed queries independent of batch size and an empty response reads nothing',t=>{
  t.mock.method(Date,'now',()=>now);
  const f=fixture(t),works=Array.from({length:56},(_,i)=>work('root-'+i));
  for(const w of works) {f.put(w);f.put(work('child-'+w.id,{root:w.root}));f.attempt('attempt-'+w.id,w);}
  const expected=works.map(w=>f.mail.usage(w)),queries:string[]=[];
  const prepare=f.db.prepare.bind(f.db);
  t.mock.method(f.db,'prepare',(sql:string)=>{queries.push(sql);return prepare(sql);});
  assert.deepEqual(f.mail.usageBatch([works[0]]),[expected[0]]);
  const singleBatchQueryCount=queries.length;
  queries.length=0;
  assert.deepEqual(f.mail.usageBatch(works),expected);
  const batch56Queries=[...queries];
  assert.equal(batch56Queries.length,singleBatchQueryCount,'query count must stay constant regardless of batch size');
  assert.ok(batch56Queries.length<=4,`expected <=4 bounded queries for healthy batch, got ${batch56Queries.length}`);
  const rootsParam=JSON.stringify(works.map(w=>w.root));
  const plans=batch56Queries.map(sql=>{
    const stmt=prepare('EXPLAIN QUERY PLAN '+sql);
    const rows=sql.includes('?')?stmt.all(rootsParam):stmt.all();
    return rows.map((r:any)=>String(r.detail)).join(' | ');
  });
  assert.ok(plans.some(p=>p.includes('USING INDEX workspace_work_root')),'expected workspace_work_root index: '+JSON.stringify(plans));
  assert.ok(plans.some(p=>p.includes('USING INDEX workspace_attempts_root')),'expected workspace_attempts_root index: '+JSON.stringify(plans));
  assert.ok(!plans.some(p=>p.includes('SCAN workspace_work')||p.includes('SCAN workspace_attempts')),'unexpected full table scan: '+JSON.stringify(plans));
  queries.length=0;
  assert.deepEqual(f.mail.usageBatch([]),[]);
  assert.deepEqual(queries,[]);
});
