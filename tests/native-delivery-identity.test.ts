import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {writeNativeRecord} from '../src/harness-workflow/native-history-store.ts';
import {conversationHistoryView} from '../src/harness-workflow/conversation-history-view.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {prepareNativeDeliveryIdentity,applyNativeDeliveryIdentity,linkNativeDeliveryReceipt} from '../src/harness-history/native-delivery-identity.ts';
import {CanonicalMessageStore} from '../src/harness-workflow/canonical-store.ts';
const session='11111111-2222-4333-8444-555555555555',project='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',namespace='native:codex:.codex-receipt';
function fixture(t:any,mutation='') {
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());HistoryRepository.initialize(db,fs.readFileSync(new URL('../src/harness-history/schema.sql',import.meta.url),'utf8'));const repo=new HistoryRepository(db);
 repo.project({projectId:project,name:'p',description:'',manifestRevision:'1',manifestSource:'fixture',manifestSourceHash:null});
 const webRef={namespace:'workspace:test',id:'web-input',version:1},chat={id:'web-chat',project,engine:'codex',profile:'.codex-receipt',nativeId:session,createdAt:'2026-11-13T00:00:00Z'};
 for(const ref of [{namespace,id:session},{namespace:webRef.namespace,id:chat.id}])repo.conversation({ref,projectId:project,entityId:null,title:'fixture'});
 repo.putMessage({ref:webRef,conversation:{namespace:webRef.namespace,id:chat.id},position:1,kind:'user',authorId:null,sourceCreatedAt:chat.createdAt,receivedAt:chat.createdAt},{ref:webRef,blocks:[{type:'text',text:'Continue'}],editedAt:null,completeness:'complete'});
 db.exec('CREATE TABLE conversations(id TEXT,data TEXT);CREATE TABLE message_journal(id TEXT PRIMARY KEY,conversation_id TEXT,history_namespace TEXT,history_id TEXT,history_version INTEGER,data TEXT);CREATE TABLE messages(id TEXT,conversation_id TEXT,data TEXT);CREATE TABLE events(seq INTEGER,created_at TEXT);CREATE TABLE harness_native_sources(id TEXT,engine TEXT,profile TEXT,session_id TEXT,data TEXT);CREATE TABLE protected(read_seq INTEGER,hold_seq INTEGER,ack TEXT);INSERT INTO protected VALUES(7,3,\'UNKNOWN/noReplay\')');
 const message={id:webRef.id,role:'user',text:'Continue',nativeTurnId:'turn-1',createdAt:chat.createdAt};db.prepare('INSERT INTO conversations VALUES(?,?)').run(chat.id,JSON.stringify(chat));db.prepare('INSERT INTO message_journal VALUES(?,?,?,?,?,?)').run(webRef.id,chat.id,webRef.namespace,webRef.id,1,JSON.stringify(message));db.prepare('INSERT INTO messages VALUES(?,?,?)').run(webRef.id,chat.id,JSON.stringify(message));db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?)').run('s','codex','.codex-receipt',session,JSON.stringify({identity:{namespace}}));
 const artifact={namespace:namespace+':originals',id:'source'};repo.artifact(artifact,'native_original',{fixture:true});let offset=0,ordinal=0;const rawLines:Buffer[]=[];
 const write=(row:any,sourceArtifact=artifact)=>{const bytes=Buffer.from(JSON.stringify(row)),at=offset,n=ordinal++,sha=createHash('sha256').update(bytes).digest('hex');rawLines.push(bytes,Buffer.from('\n'));offset+=bytes.length+1;writeNativeRecord(repo,{engine:'codex',profile:'.codex-receipt',sessionId:session},{bytes,offset:at,ordinal:n},sourceArtifact,'fixture');return {ref:{namespace,id:session+':'+n+':'+sha,version:1},row,bytes,offset:at,ordinal:n};};
 write({type:'session_meta',payload:{id:session}});if(mutation!=='missing-boundary')write({type:'turn_context',payload:{turn_id:mutation==='wrong-turn'?'other':'turn-1'}});
 const text='Bootstrap prefix\n[AgentWorkspace message_id=web-input]\nContinue\nUnique retained suffix';
 if(mutation==='gap')offset+=10;
 const native=write({type:'response_item',timestamp:chat.createdAt,payload:{type:'message',id:'provider-response',role:'user',content:[{type:'input_text',text}],opaque:{preserved:true}}});
 if(mutation==='competing-input')write({type:'response_item',timestamp:chat.createdAt,payload:{type:'message',id:'other-input',role:'user',content:[{type:'input_text',text}]}});
 if(mutation==='closed-turn')write({type:'event_msg',payload:{type:'task_complete',turn_id:'turn-1'}});
 const otherArtifact={namespace:artifact.namespace,id:'other-source'};
 if(mutation.startsWith('mixed-'))repo.artifact(otherArtifact,'native_original',{fixture:'independent snapshot'});
 if(mutation==='mixed-duplicate'){const original=repo.getSources(native.ref)[0];repo.recordOccurrence({...original,occurrenceId:'independent-source-copy',payload:{...original.payload,artifact:otherArtifact}});}
 const receipt=write({type:'event_msg',timestamp:chat.createdAt,payload:{type:'item_completed',thread_id:mutation==='wrong-thread'?'foreign':session,turn_id:'turn-1',item:{type:'UserMessage',id:'different-provider-receipt-id',client_id:mutation==='wrong-client'?'other':webRef.id,content:[{type:'text',text:mutation==='changed-content'?text+' changed':text,text_elements:[]}]},opaque:'receipt retained'}},mutation==='mixed-artifact'?otherArtifact:artifact);
 return {db,repo,webRef,native,receipt,artifact,chat,rawLines,store:{db,canonical:{history:repo},get:()=>chat} as any};
}
test('explicit client/thread/turn receipt links one closed native interval; wrapper variant and exact source IDs stay available',t=>{
 const f=fixture(t),count=()=>Number((f.db.prepare('SELECT count(*) AS n FROM history_web_native_links').get() as any).n);
 assert.equal(count(),1);assert.equal(conversationHistoryView(f.store,f.chat.id).items.length,1);
 assert.equal(f.repo.getMessage(f.native.ref).current.blocks[0].text,'Continue\nUnique retained suffix');
 assert.equal(f.repo.getMessage(f.native.ref).logicalIdentity!.id,f.repo.getMessage(f.webRef).logicalIdentity!.id);
 assert.equal(f.repo.getSources(f.webRef).filter(s=>s.sourceSurface==='codex-delivery-receipt').length,1);
 writeNativeRecord(f.repo,{engine:'codex',profile:'.codex-receipt',sessionId:session},{bytes:f.receipt.bytes,offset:f.receipt.offset,ordinal:f.receipt.ordinal},f.artifact,'fixture');assert.equal(count(),1);
 assert.deepEqual({...f.db.prepare('SELECT * FROM protected').get()},{read_seq:7,hold_seq:3,ack:'UNKNOWN/noReplay'});
 f.db.exec('CREATE TABLE ux_documents(id TEXT PRIMARY KEY,scope TEXT,project TEXT,entity TEXT,kind TEXT,created_at TEXT,data TEXT);CREATE VIRTUAL TABLE ux_search USING fts5(id UNINDEXED,text)');
 for(const [id,ref,text,scope] of [['web',f.webRef,'Continue','chat:web'],['native',f.native.ref,'Continue Unique retained suffix','native:copy']] as const){const data={canonicalRef:ref,scope,project,entity:'fixture',role:'user',text,createdAt:f.chat.createdAt};f.db.prepare('INSERT INTO ux_documents VALUES(?,?,?,?,?,?,?)').run(id,scope,project,'fixture','message',f.chat.createdAt,JSON.stringify(data));f.db.prepare('INSERT INTO ux_search VALUES(?,?)').run(id,text);}
 const search=(query:string)=>WorkspaceInsights.prototype.searchPage.call({store:{db:f.db}} as any,query);
 assert.equal(search('Continue').items.length,1);assert.equal(search('Continue').items[0].scope,'chat:web');
 assert.equal(search('Unique retained suffix').items.length,1);assert.equal(search('Unique retained suffix').items[0].canonicalRef.id,f.native.ref.id);
 new CanonicalMessageStore(f.db,'workspace:test').write({id:f.webRef.id,conversationId:f.chat.id,role:'user',text:'Continue - edited',attachments:[],status:'completed',nativeTurnId:'turn-1',createdAt:f.chat.createdAt},f.chat as any);
 assert.equal(f.repo.getMessage(f.webRef,2).logicalIdentity!.id,f.repo.getMessage(f.native.ref).logicalIdentity!.id);
 assert.equal(f.repo.getMessage(f.webRef,1).current.blocks[0].text,'Continue');assert.equal(conversationHistoryView(f.store,f.chat.id).items.length,1);
 assert.equal(f.repo.integrity().ok,true);
});
test('missing boundaries, gaps, competing inputs, wrong receipt identity and changed content never collapse a user event',t=>{
 for(const mutation of ['missing-boundary','gap','competing-input','wrong-turn','wrong-thread','wrong-client','closed-turn','changed-content','mixed-artifact','mixed-duplicate']) {
   const f=fixture(t,mutation);assert.equal((f.db.prepare('SELECT count(*) AS n FROM history_web_native_links').get() as any).n,0,mutation);
   assert(conversationHistoryView(f.store,f.chat.id).items.length>=2,mutation);assert.equal(f.repo.getMessage(f.native.ref).current.blocks[0].text,'Continue\nUnique retained suffix');
 }
});
test('historical prepare reads exact retained bytes outside hold; apply uses only pinned SQL and refuses changed evidence',t=>{
 const f=fixture(t),root=process.env.AW_TEST_ROOT!;assert(root&&path.isAbsolute(root));fs.mkdirSync(root,{recursive:true});const dir=fs.mkdtempSync(path.join(root,'receipt-proof-')),file=path.join(dir,'source.jsonl'),bytes=Buffer.concat(f.rawLines);fs.writeFileSync(file,bytes);
 f.db.prepare('UPDATE history_artifacts SET metadata_json=? WHERE namespace=? AND id=?').run(JSON.stringify({nativeSnapshot:{file,sourceBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}}),f.artifact.namespace,f.artifact.id);
 const source=f.repo.getSources(f.native.ref).find(o=>o.sourceSurface==='codex-jsonl')!,receiptRef={namespace:namespace+':jsonl-events',id:f.receipt.ref.id};
 f.db.exec("DELETE FROM history_web_native_links;DELETE FROM history_message_aliases WHERE message_namespace='workspace:test'");
 const prepared=prepareNativeDeliveryIdentity(f.db,{sourceNamespace:source.sourceNamespace,occurrenceId:source.occurrenceId},receiptRef);
 const originalRead=fs.readSync;f.db.exec('BEGIN IMMEDIATE');try {fs.readSync=(()=>{throw Error('Unexpected source I/O under writer hold');}) as any;assert.equal(applyNativeDeliveryIdentity(f.db,prepared).linked,1);assert.equal(applyNativeDeliveryIdentity(f.db,prepared).linked,0);f.db.exec('COMMIT');}finally{fs.readSync=originalRead;if(f.db.isTransaction)f.db.exec('ROLLBACK');}
 assert.equal(conversationHistoryView(f.store,f.chat.id).items.length,1);
 const receiptSource=JSON.parse(prepared.observation.payload_json);
 assert.equal(linkNativeDeliveryReceipt(f.db,namespace,session,f.receipt.row,{...receiptSource,observationRef:receiptRef,artifact:{namespace:'foreign',id:'snapshot'}}).reason,'receipt_not_retained');
 f.db.prepare('UPDATE history_artifacts SET metadata_json=? WHERE namespace=? AND id=?').run(JSON.stringify({changed:true}),f.artifact.namespace,f.artifact.id);
 assert.throws(()=>applyNativeDeliveryIdentity(f.db,prepared),/artifact CAS conflict/);
 assert.equal((f.db.prepare('SELECT count(*) AS n FROM history_web_native_links').get() as any).n,1);
});
