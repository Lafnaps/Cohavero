import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync, constants} from 'node:sqlite';
import {readContextPrompts} from '../src/chat-context.ts';
import {completedWorkspaceProgress, workspaceProgressType} from '../src/public-progress.ts';
import {CanonicalMessageStore} from '../src/harness-workflow/canonical-store.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';

// The prior compatibility-view query is the oracle, independent of the new
// metadata/block projection. It also exercises the unchanged legacy fallback.
function compatiblePrompts(db: DatabaseSync, id='chat-a'): any[] {
  const fields=['role','status','kind','taskId','workId','nativeTurnId','parentTurnId','authorKind','purpose','sender','completionPending','progressScopeConflict','recipient','deliveryMode','updateResumeRequest'];
  db.function('legacy_owner_continuation', {deterministic:true,varargs:true}, (...values:any[]) => {
    const row=Object.fromEntries(['id',...fields].map((field,i)=>[field,values[i]]));
    return Number(completedWorkspaceProgress(row) && workspaceProgressType(row)==='continuation');
  });
  return db.prepare(`SELECT id,conversation_id AS conversationId,json_extract(data,'$.role') AS role,json_extract(data,'$.sender') AS sender,
    json_extract(data,'$.purpose') AS purpose,json_extract(data,'$.workId') AS workId,
    json_extract(data,'$.nativeTurnId') AS turnId,json_extract(data,'$.taskId') AS taskId,
    json_extract(data,'$.createdAt') AS createdAt,json_extract(data,'$.progressScopeConflict') AS progressScopeConflict,
    substr(json_extract(data,'$.displayText'),1,160) AS displayText,
    substr(json_extract(data,'$.text'),1,160) AS text FROM messages WHERE conversation_id=? AND
    (json_extract(data,'$.role')='user' OR (json_extract(data,'$.role')='system' AND legacy_owner_continuation(id,${fields.map(field=>`json_extract(data,'$.${field}')`).join(',')})))
    ORDER BY rowid DESC LIMIT 4000`).all(id);
}

function fixture(t:any) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const project='00000000-0000-4000-8000-000000000001',namespace='workspace:prompts';
  CanonicalMessageStore.initializeFresh(db,{namespace,strictProjects:false});
  for(const id of ['chat-a','chat-b'])db.prepare('INSERT INTO conversations VALUES(?,?)').run(id,JSON.stringify({id,project,title:id}));
  const history=new HistoryRepository(db);
  history.project({projectId:project,name:'Fixture',description:'',manifestRevision:'1',manifestSource:'fixture',manifestSourceHash:null});
  for(const id of ['chat-a','chat-b'])history.conversation({ref:{namespace,id},projectId:project,entityId:null,title:id});
  let position=0;
  const add=(id:string,overrides:any={},blocks?:any[],extraMetadata:any={})=>{
    const m={id,conversationId:'chat-a',role:'user',status:'completed',taskId:'owner-task',nativeTurnId:'turn-'+id,
      createdAt:'2026-10-20T12:00:00.123Z',text:'Text '+id,attachments:[],...overrides};
    position++;
    const {text,displayText,attachments,...metadata}=m,historyId='history-'+id;
    const content=blocks??[{type:'text',text},...(displayText===undefined?[]:[{type:'display_text',text:displayText}])];
    db.prepare('INSERT INTO history_messages VALUES(?,?,?,?,?,?,?,?,?)').run(namespace,historyId,namespace,m.conversationId,position,'user',null,null,null);
    db.prepare('INSERT INTO history_message_versions(message_namespace,message_id,version,blocks_json,edited_at,completeness) VALUES(?,?,?,?,?,?)').run(namespace,historyId,1,JSON.stringify(content),null,'unknown');
    db.prepare('INSERT INTO message_journal(rowid,id,conversation_id,data,history_namespace,history_id,history_version) VALUES(?,?,?,?,?,?,?)')
      .run(position,id,m.conversationId,JSON.stringify({...metadata,...extraMetadata}),namespace,historyId,1);
  };
  const compare=()=>{
    let denied=0;
    const allowed=new Set([constants.SQLITE_SELECT,constants.SQLITE_READ,constants.SQLITE_FUNCTION,constants.SQLITE_RECURSIVE]);
    db.setAuthorizer(action=>allowed.has(action)?constants.SQLITE_OK:(denied++,constants.SQLITE_DENY));
    const expected=compatiblePrompts(db),actual=readContextPrompts(db,'chat-a');
    assert.deepEqual(actual,expected);assert.equal(denied,0);
    db.setAuthorizer(null);
    return actual;
  };
  return {db,namespace,add,compare};
}

test('prompt identity, order and unknown states match canonical readers',t=>{
  const f=fixture(t);
  f.add('older',{status:'uncertain',nativeTurnId:null,taskId:null,createdAt:null,progressScopeConflict:true});
  f.add('newer',{status:'interrupted',sender:'owner',nativeTurnId:'exact-turn',taskId:'exact-task',displayText:'🙂'.repeat(170),text:'fallback'});
  f.add('assistant',{role:'assistant'});f.add('foreign',{conversationId:'chat-b'});
  const rows=f.compare();
  assert.deepEqual(rows.map(row=>row.id),['newer','older']);
  assert.equal(rows[0].displayText,'🙂'.repeat(160));
  assert.equal(rows[0].turnId,'exact-turn');assert.equal(rows[0].taskId,'exact-task');
  assert.equal(rows[1].createdAt,null);assert.equal(rows[1].progressScopeConflict,1);
});

test('canonical catalog uses the pinned version and exact text/display block semantics',t=>{
  const f=fixture(t);
  f.add('version',{},[{type:'text',text:'pinned'}]);
  f.db.prepare('INSERT INTO history_message_versions(message_namespace,message_id,version,blocks_json,edited_at,completeness) VALUES(?,?,?,?,?,?)').run(f.namespace,'history-version',2,JSON.stringify([{type:'text',text:'newer unselected'}]),null,'complete');
  f.add('blocks',{},[{type:'text',text:'one'},{type:'attachment',artifact:{id:'attachment'}},{type:'text',text:null},{type:'text',text:'🙂two'},
    {type:'display_text',text:'first'},{type:'display_text',text:'second'}]);
  f.add('empty',{},[]);
  f.add('display-empty',{},[{type:'text',text:'fallback'},{type:'display_text',text:''},{type:'display_text',text:'later'}]);
  f.add('display-null',{},[{type:'text',text:'fallback'},{type:'display_text',text:null},{type:'display_text',text:'later'}],{displayText:'metadata'});
  f.add('display-missing-text',{},[{type:'display_text'}],{displayText:'metadata'});
  f.add('metadata-fallback',{},[],{displayText:'retained metadata',text:'ignored metadata'});
  f.add('nonstring',{},[{type:'text',text:7},{type:'text',text:true},{type:'text',text:{nested:'value'}},{type:'display_text',text:false}]);
  const rows=new Map(f.compare().map(row=>[row.id,row]));
  assert.equal(rows.get('version').text,'pinned');assert.equal(rows.get('blocks').text,'one🙂two');
  assert.equal(rows.get('blocks').displayText,'first');assert.equal(rows.get('empty').text,'');
  assert.equal(rows.get('empty').displayText,null);assert.equal(rows.get('display-empty').displayText,'');
  assert.equal(rows.get('display-null').displayText,null);assert.equal(rows.get('display-missing-text').displayText,null);
  assert.equal(rows.get('metadata-fallback').displayText,'retained metadata');assert.equal(rows.get('metadata-fallback').text,'');
});

test('all continuation gates still use exact operational metadata and SQL message ID',t=>{
  const f=fixture(t),valid:any={role:'system',sender:'AgentWorkspace · continuation'};
  const id=(n:number)=>'children-'+n.toString(16).padStart(40,'0');
  f.add(id(1),valid,[],{id:'different-metadata-id'});
  const rejected=[{status:'accepted'},{status:'uncertain'},{status:'interrupted'},{status:'queued'},{completionPending:true},{workId:'work'},
    {taskId:null},{nativeTurnId:null},{parentTurnId:'parent'},{authorKind:'child'},{purpose:'workspace_result'},{sender:'different'}];
  rejected.forEach((fields,i)=>f.add(id(i+2),{...valid,...fields}));
  f.add('wrong-id',valid);f.add(id(50),{...valid,progressScopeConflict:true});
  const updateId='update-verified',receipt={deliveryProtocol:'update-resume-v2',id:updateId,expectedMessage:'prior-message',expectedTask:'owner-task',
    expectedWaitingReport:'report',text:'continue',expectedIdentity:{nativeId:'native-id',profile:'.codex-fixture',model:'model',pool:[],effort:'medium',codexSpeed:'default'},
    deploymentKey:'deployment',outcome:'worker_verified',proofSha256:'a'.repeat(64)};
  const updater={role:'system',sender:'AgentWorkspace · update',deliveryMode:'after_step',updateResumeRequest:JSON.stringify(receipt)};
  f.add(updateId,updater);
  f.add('update-invalid',{...updater,updateResumeRequest:JSON.stringify({...receipt,id:'update-invalid',proofSha256:'unknown'})});
  const rows=f.compare();
  assert.deepEqual(rows.map(row=>row.id),[updateId,id(50),id(1)]);
  assert.equal(rows[1].progressScopeConflict,1);
});

test('filter and pinned-version join precede the 4000 prompt limit, with rowid ordering',t=>{
  const f=fixture(t);
  f.db.exec('BEGIN');
  for(let i=0;i<4005;i++)f.add('prompt-'+i,{createdAt:i%2?'2026-10-20T13:00:00Z':'2026-10-20T11:00:00Z'});
  for(let i=0;i<20;i++)f.add('assistant-'+i,{role:'assistant'});
  f.add('foreign',{conversationId:'chat-b'});
  f.db.exec('COMMIT');
  // A damaged/incomplete reference must remain absent just as in the view,
  // without displacing an older valid prompt from the limit.
  f.db.exec('PRAGMA foreign_keys=OFF');
  f.add('dangling');f.db.exec("UPDATE message_journal SET history_version=99 WHERE id='dangling'");
  const rows=f.compare();
  assert.equal(rows.length,4000);assert.equal(rows[0].id,'prompt-4004');assert.equal(rows.at(-1).id,'prompt-5');
});
