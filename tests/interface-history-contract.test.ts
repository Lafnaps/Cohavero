import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {CanonicalMessageStore} from '../src/harness-workflow/canonical-store.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {conversationHistoryView,canonicalMessageContext} from '../src/harness-workflow/conversation-history-view.ts';

const project='00000000-0000-4000-8000-000000000001';
function fixture(t:any,canonical=false){
  const store=new Store(':memory:',{namespace:'workspace:private'});t.after(()=>store.close());
  const repo=new HistoryRepository(store.db);
  if(canonical) repo.project({projectId:project,name:'SampleNetwork',description:'',manifestRevision:'1',manifestSource:'fixture',manifestSourceHash:null});
  const chat=store.create({engine:'codex',profile:'private-test',cwd:process.cwd(),project,entity:'SampleNetwork',nativeId:'native-session'});
  if(canonical){
    store.db.exec('CREATE TABLE harness_native_sources(id TEXT PRIMARY KEY,engine TEXT,profile TEXT,session_id TEXT,project_id TEXT,data TEXT)');
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run('source','codex','private-test','native-session',project,JSON.stringify({hostId:os.hostname(),identity:{namespace:'native:private-test'}}));
    repo.conversation({ref:{namespace:'native:private-test',id:'native-session'},projectId:project,entityId:null,title:'Saved original conversation'});
  }
  const service=new WorkspaceInsights(store,new WorkspaceMail(store));
  const put=(id:string,x:any={})=>service.document(id,{scope:'chat:'+chat.id,project,entity:'SampleNetwork',kind:'message',role:'user',createdAt:'2026-11-11T00:00:00.000Z',text:'needle '+id,...x});
  return {store,chat,service,put,repo:store.canonical?.history};
}
function native(f:ReturnType<typeof fixture>,id:string,position:number,phase='final',text='needle '+id,version=1,extra:any[]=[]){
  const ref={namespace:'native:private-test',id};
  f.repo!.putMessage({ref,conversation:{namespace:ref.namespace,id:'native-session'},position,kind:'assistant',authorId:null,sourceCreatedAt:new Date(Date.UTC(2026,10,11,0,0,position)).toISOString(),receivedAt:null},
    {ref:{...ref,version},blocks:[{type:'text',text},{type:'native_source',phase},...extra],completeness:'complete',editedAt:version>1?'2026-11-12T00:00:00Z':null});
  return {...ref,version};
}

test('search returns the 101st record without duplicates, cursor excludes later arrivals and rejects another scope',t=>{
  const f=fixture(t);for(let i=0;i<121;i++)f.put('id-'+String(i).padStart(3,'0'));
  const first=f.service.searchPage('needle');assert.equal(first.items.length,100);assert.equal(first.hasMore,true);
  f.put('id-NEW');const next=f.service.searchPage('needle',{cursor:first.nextCursor!});
  assert.equal(next.items.length,21);assert.equal(next.hasMore,false);
  const ids=[...first.items,...next.items].map(x=>x.id);assert.equal(new Set(ids).size,121);assert.ok(!ids.includes('id-NEW'));
  assert.throws(()=>f.service.searchPage('needle',{cursor:first.nextCursor!,entity:'Other'}),/Cursor/);
});
test('explicit local calendar boundaries include Dubai midnight and exclude the next local day',t=>{
  const f=fixture(t);
  f.put('before',{createdAt:'2026-11-10T19:59:59.999Z'});f.put('first',{createdAt:'2026-11-10T20:00:00.000Z'});
  f.put('last',{createdAt:'2026-11-11T19:59:59.999Z'});f.put('next',{createdAt:'2026-11-11T20:00:00.000Z'});
  const p=f.service.searchPage('needle',{afterUtc:'2026-11-11T00:00:00+04:00',beforeUtcExclusive:'2026-11-12T00:00:00+04:00'});
  assert.deepEqual(p.items.map(x=>x.id),['last','first']);
  assert.throws(()=>f.service.searchPage('needle',{afterUtc:'2026-11-11'}),/timezone/);
});
test('existing indexed commentary is progress, not final; unknown assistant phase is not invented final',t=>{
  const f=fixture(t);f.put('progress',{role:'assistant',kind:'result',phase:'commentary'});f.put('unknown',{role:'assistant',kind:'result'});f.put('final',{role:'assistant',kind:'result',phase:'final'});f.put('completed',{role:'assistant',status:'completed'});
  assert.deepEqual(new Set(f.service.searchPage('needle',{kind:'result'}).items.map(x=>x.id)),new Set(['final','completed']));
  assert.deepEqual(f.service.searchPage('needle',{kind:'progress'}).items.map(x=>x.id),['progress']);
});
test('bulk read preserves held and new seq; only explicit separate clear removes matching reminders',t=>{
  const f=fixture(t);f.store.db.prepare('INSERT INTO ux_attention(topic,fingerprint,data,read_seq,hold_seq) VALUES(?,?,?,?,?)').run('held','f','{}',0,0);
  const row=f.store.db.prepare('SELECT seq FROM ux_attention WHERE topic=?').get('held') as any;
  f.service.acknowledge([{topic:'held',seq:row.seq}],true);
  f.service.acknowledge([{topic:'held',seq:row.seq}]);f.service.acknowledge([{topic:'held',seq:row.seq}],false,true);
  let actual=f.store.db.prepare('SELECT read_seq,hold_seq FROM ux_attention WHERE topic=?').get('held') as any;assert.equal(actual.read_seq,0);assert.equal(actual.hold_seq,row.seq);
  f.service.acknowledge([{topic:'held',seq:row.seq+1}],false,false,true);actual=f.store.db.prepare('SELECT hold_seq FROM ux_attention WHERE topic=?').get('held') as any;assert.equal(actual.hold_seq,row.seq);
  assert.throws(()=>f.service.acknowledge([{topic:'held',seq:row.seq}],false,true,true),/separate/);
  f.service.acknowledge([{topic:'held',seq:row.seq}],false,false,true);actual=f.store.db.prepare('SELECT read_seq,hold_seq FROM ux_attention WHERE topic=?').get('held') as any;assert.equal(actual.hold_seq,0);assert.equal(actual.read_seq,row.seq);
});
test('exact search context preserves original version, conversation and neighbors instead of current tail',t=>{
  const f=fixture(t,true);native(f,'before',1);const ref=native(f,'target',2,'final','Original result');native(f,'after',3);native(f,'target',2,'final','Edited result',2);native(f,'tail',40);
  f.put('found',{canonicalRef:ref,canonicalConversation:{namespace:ref.namespace,id:'native-session'},text:'Original result'});
  const c:any=f.service.context('found',1);assert.equal(c.mapping,'canonical_exact');assert.equal(c.target.text,'Original result');assert.deepEqual(c.target.canonicalRef,ref);
  assert.deepEqual(c.items.map((x:any)=>x.canonicalRef.id),['before','target','after']);assert.equal(c.conversation.ref.id,'native-session');assert.equal(c.afterAvailable,true);
  const before=f.store.db.prepare('SELECT count(*) AS n FROM history_message_versions').get() as any;canonicalMessageContext(f.repo!,ref,1);assert.deepEqual(f.store.db.prepare('SELECT count(*) AS n FROM history_message_versions').get(),before);
});
test('unresolved old native entry never receives an invented current-chat link',t=>{
  const f=fixture(t);f.put('legacy',{scope:'native:old',sessionId:'old-session'});
  const c=f.service.context('legacy');assert.equal(c.mapping,'legacy_unresolved');assert.equal(c.conversation,null);assert.deepEqual(c.items,[]);
});
test('selected conversation merges confirmed native and operational finals while task scope stays explicit',t=>{
  const f=fixture(t,true);f.store.reply(f.chat.id,'web-final','Web final');f.store.patchMessage('web-final',{taskId:'task-1'});
  native(f,'native-final',1);native(f,'native-progress',2,'commentary');native(f,'unknown',3,'');
  const page=conversationHistoryView(f.store,f.chat.id,{view:'results'});assert.equal(page.scope.nativeCoverage,'retained_native_snapshot');assert.equal(page.items.length,2);
  assert.ok(page.items.some(x=>x.id==='web-final'));assert.ok(page.items.some(x=>x.canonicalRef?.id==='native-final'));
  const task=conversationHistoryView(f.store,f.chat.id,{view:'results',task:'task-1'});assert.deepEqual(task.items.map(x=>x.id),['web-final']);
  const progress=conversationHistoryView(f.store,f.chat.id,{view:'progress'});assert.ok(progress.items.some(x=>x.canonicalRef?.id==='native-progress'));
});
test('saved remote history with an exact host identity remains readable; ambiguous binding stays explicit',t=>{
  const f=fixture(t,true);native(f,'saved',1);
  f.store.update(f.chat.id,{executionHostId:'remote-host',hostId:os.hostname()} as any);
  assert.equal(conversationHistoryView(f.store,f.chat.id,{view:'results'}).items.length,1);
  f.store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run('duplicate','codex','private-test','native-session',project,JSON.stringify({hostId:os.hostname(),identity:{namespace:'native:private-test'}}));
  const p=conversationHistoryView(f.store,f.chat.id);assert.equal(p.scope.nativeCoverage,'ambiguous');assert.equal(p.items.length,0);
});
test('published files use exact attachment refs; paths in text and inline images are not publications',t=>{
  const f=fixture(t,true);f.store.addAttachment({id:'file-web',name:'report.txt',path:'private/not-read',mime:'text/plain',size:8,sha256:'0'.repeat(64),createdAt:'now'});
  f.store.reply(f.chat.id,'web','See C:/private/secret.txt');f.store.patchMessage('web',{attachments:['file-web']});
  f.repo!.artifact({namespace:'artifacts',id:'native-file'},'attachment',{name:'native-report.txt',mime:'text/plain',size:7});
  native(f,'file-owner',2,'final','path-only /private/no-file',1,[{type:'attachment',artifact:{namespace:'artifacts',id:'native-file'}}]);
  const p=conversationHistoryView(f.store,f.chat.id,{view:'files'});assert.equal(p.items.length,2);assert.ok(p.items.every(x=>x.publication==='published'&&!('path' in x)));
  assert.deepEqual(new Set(p.items.map(x=>x.name)),new Set(['report.txt','native-report.txt']));
});
test('selected conversation pagination keeps native IDs and scope, without losing the 101st message',t=>{
  const f=fixture(t,true);for(let i=1;i<=103;i++)native(f,'n'+i,i);
  const a=conversationHistoryView(f.store,f.chat.id,{limit:100}),b=conversationHistoryView(f.store,f.chat.id,{limit:100,cursor:a.nextCursor!});
  assert.equal(a.items.length,100);assert.equal(b.items.length,3);assert.equal(new Set([...a.items,...b.items].map(x=>x.id)).size,103);
  assert.throws(()=>conversationHistoryView(f.store,f.chat.id,{view:'results',cursor:a.nextCursor!}),/scope/);
});
test('all history reads preserve journal, artifacts, read state and operational IDs',t=>{
  const f=fixture(t,true);f.store.reply(f.chat.id,'stable-operational-id','An exact operational result');native(f,'n',1);
  const journal=f.store.db.prepare('SELECT * FROM message_journal WHERE id=?').get('stable-operational-id') as any;
  f.put('op-search',{chat:f.chat.id,messageId:'stable-operational-id',canonicalRef:{namespace:journal.history_namespace,id:journal.history_id,version:journal.history_version}});
  const changes=f.store.db.prepare('SELECT total_changes() AS n').get() as any;
  for(const view of ['messages','results','files','progress'])conversationHistoryView(f.store,f.chat.id,{view});
  const context=f.service.context('op-search');assert.equal(context.target.id,'stable-operational-id');
  assert.deepEqual(f.store.db.prepare('SELECT total_changes() AS n').get(),changes);
});
test('invalid receipt batch cannot partly clear a reminder',t=>{
  const f=fixture(t);f.store.db.prepare('INSERT INTO ux_attention(topic,fingerprint,data,read_seq,hold_seq) VALUES(?,?,?,?,?)').run('held','f','{}',0,1);
  assert.throws(()=>f.service.acknowledge([{topic:'held',seq:1},{topic:'bad',seq:0}],false,false,true),/acknowledgement/);
  assert.equal((f.store.db.prepare('SELECT hold_seq FROM ux_attention WHERE topic=?').get('held') as any).hold_seq,1);
});
