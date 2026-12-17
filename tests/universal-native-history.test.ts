import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {importNativeSnapshot,nativeHistoryPage,nativeNamespace} from '../src/harness-workflow/native-history-store.ts';
import {NativeIncremental} from '../src/harness-workflow/native-incremental.ts';
import {NativeBootstrap,describeNativeSource,registeredNativeSource,bootstrapSessionView} from '../src/harness-workflow/native-bootstrap.ts';
import {CanonicalSearchProjection} from '../src/harness-workflow/canonical-search.ts';

const configured=process.env.AW_TEST_ROOT;
assert(configured&&path.isAbsolute(configured),'Explicit private Work fixture root required');fs.mkdirSync(configured,{recursive:true});
const hash=(b:string|Buffer)=>createHash('sha256').update(b).digest('hex');
const sessionId='4df9ed38-9eda-45c8-9985-b084a3d4b297',projectId='906b83bd-8f5d-4628-bb27-34ce244d1d02';
function fixture(t:any,engine:'codex'|'claude'='codex',bootstrap=false){
 const root=fs.mkdtempSync(path.join(configured!,'history-')),userRoot=path.join(root,'home'),data=path.join(root,'data'),cwd=path.join(root,'cwd'),profile='.'+engine+'-fixture';
 const nativeRoot=path.join(userRoot,profile,engine==='codex'?'sessions':'projects'),source=path.join(nativeRoot,engine==='codex'?'rollout-2026-11-10T10-00-00-'+sessionId+'.jsonl':sessionId+'.jsonl');
 const charter=path.join(root,'projects','Fixture','Entities','Lane.md'),runs=path.join(userRoot,'AppData','Local','AIEntityLauncher',hash(charter.toLowerCase()).toUpperCase().slice(0,24),'runs'),runId=randomUUID(),runFile=path.join(runs,'20261110-100000-000-'+runId+'.json');
 for(const dir of [nativeRoot,data,cwd,path.dirname(charter),runs,path.join(data,'bytes')])fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(charter,`---\nentity: Lane\nproject: Fixture\nworkdir: ${cwd}\nengine: ${engine}\n${engine}_session_id: ${sessionId}\n${engine}_home_profile: ${profile}\n---\n`);
 const header=JSON.stringify(engine==='codex'?{type:'session_meta',payload:{id:sessionId,cwd,source:'cli'}}:{type:'system',sessionId,cwd})+'\n';
 const message=(role:string,text:string)=>JSON.stringify(engine==='codex'?{type:'response_item',timestamp:'2026-11-10T10:00:00Z',payload:{type:'message',role,content:[{type:role==='user'?'input_text':'output_text',text}]}}:{type:role,uuid:randomUUID(),sessionId,cwd,timestamp:'2026-11-10T10:00:00Z',message:{content:[{type:'text',text}]}})+'\n';
 fs.writeFileSync(source,header);
 const run={Version:3,Bound:true,NoTranscript:false,RunId:runId,RunFile:runFile,Engine:engine,Profile:profile,SessionId:sessionId,ExpectedSessionId:sessionId,Charter:charter,Workdir:cwd,UserRoot:userRoot,Entity:'Lane',Project:'Fixture',Transcript:source,StartedUtc:'2026-11-10T10:00:00Z'};fs.writeFileSync(runFile,JSON.stringify(run));
 const db=new DatabaseSync(path.join(data,'workspace.sqlite'));HistoryRepository.initialize(db,fs.readFileSync(new URL('../src/harness-history/schema.sql',import.meta.url),'utf8'));
 db.exec("CREATE TABLE harness_store_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE protected(id TEXT PRIMARY KEY,value TEXT); INSERT INTO protected VALUES('paused','UNKNOWN noReplay'); CREATE TABLE ux_attention(seq INTEGER PRIMARY KEY,read_seq INTEGER,hold_seq INTEGER); INSERT INTO ux_attention VALUES(12,7,3)");
 const repo=new HistoryRepository(db);repo.project({projectId,name:'Fixture',description:'',manifestRevision:'1',manifestSource:'fixture',manifestSourceHash:null});
 const binding={engine,profile,sessionId},spec:any={project:projectId,entity:'Lane',title:'Lane',id:randomUUID(),cwd,charter};
 const request:any={userRoot,spec,active:{engine,profile,sessionId,model:'fixture',runId,pid:100,runFile,startedAt:run.StartedUtc}};
 const observer=new NativeBootstrap(repo,data),read=()=>nativeHistoryPage(repo,{engine,profile,nativeId:sessionId,createdAt:'2020-01-01'},'',false);
 const unchanged=()=>JSON.stringify([db.prepare('SELECT * FROM protected').all(),db.prepare('SELECT * FROM ux_attention').all()]),original=unchanged();
 if(!bootstrap){
  fs.writeFileSync(path.join(root,'.cohavero-offline-copy.json'),'{}');const copy=path.join(root,'snapshot.jsonl');fs.writeFileSync(copy,header);
  const imported=importNativeSnapshot(repo,{offlineRoot:root,file:copy,sha256:hash(header),engine,profile,sessionId,projectId,entityId:spec.id,title:'Fixture',sourcePath:source,sourceBytes:Buffer.byteLength(header),capturedAt:'2026-11-10'});
  NativeIncremental.initialize(repo);db.prepare('INSERT INTO harness_store_meta VALUES(?,?)').run('native_source_roots',JSON.stringify({version:1,approvedRoots:{fixture:nativeRoot}}));
  new NativeIncremental(repo,{approvedRoots:{fixture:nativeRoot},artifactRoot:path.join(data,'bytes')}).seedTrustedSource({id:'seeded-'+engine,rootId:'fixture',relativePath:path.basename(source),identity:binding,projectId,snapshotArtifact:imported.artifact,cursor:imported.cursor});
 }
 t.after(async()=>{await observer.close();db.close();});
 return {root,data,source,header,message,repo,db,binding,spec,request,observer,read,unchanged,original,run,runFile};
}

for(const engine of ['codex','claude'] as const)test(engine+' seeded source without bootstrap: lifecycle append, pure reads, derived search and partial EOF',async t=>{
 const f=fixture(t,engine),first=f.message('user','owner universal fixture'),reply=f.message('assistant','reply universal fixture');fs.appendFileSync(f.source,first+reply);
 const before=describeNativeSource(f.repo,f.binding);assert.equal(before.state,'catching_up');
 await f.observer.refreshRegistered([f.binding]);assert.equal(describeNativeSource(f.repo,f.binding).state,'current');
 assert.deepEqual(f.read().messages.map(m=>m.role),['user','assistant'],'empty web chat creation time must not cut attached native history');
 const checkpoint=JSON.stringify(registeredNativeSource(f.repo,f.binding));const revision=bootstrapSessionView(f.repo,{...f.binding,revision:'content',messages:[]}).revision;
 for(let i=0;i<3;i++){f.read();describeNativeSource(f.repo,f.binding);bootstrapSessionView(f.repo,{...f.binding,messages:[]});}
 assert.equal(JSON.stringify(registeredNativeSource(f.repo,f.binding)),checkpoint,'GET projection is side-effect free');
 const partial=f.message('user','partial owner fixture');fs.appendFileSync(f.source,partial.slice(0,-1));await f.observer.refreshRegistered([f.binding]);
 assert.equal(describeNativeSource(f.repo,f.binding).state,'partial');assert.equal(f.read().messages.length,2);
 fs.appendFileSync(f.source,'\n');await f.observer.refreshRegistered([f.binding]);await f.observer.refreshRegistered([f.binding]);assert.equal(f.read().messages.length,3);
 assert.notEqual(bootstrapSessionView(f.repo,{...f.binding,revision:'content',messages:[]}).revision,revision);
 const docs=new Map<string,any>(),projection=new CanonicalSearchProjection(f.db,(id,d)=>docs.set(id,d),id=>docs.delete(id));
 projection.step([f.spec],32);assert.equal(docs.size,3);assert.equal(projection.status().upToDate,true);
 const newest=f.message('assistant','search append fixture');fs.appendFileSync(f.source,newest);await f.observer.refreshRegistered([f.binding]);assert.equal(projection.status().upToDate,false);projection.step([f.spec],32);
 const found=[...docs.values()].find(d=>d.text==='search append fixture');assert.deepEqual(found.canonicalRef,f.read().messages.at(-1)?.historyRef);assert.equal(f.unchanged(),f.original);
 assert.equal((f.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='ux_native_cursor'").get() as any).n,0,'canonical search never creates a raw native cursor');
});

for(const engine of ['codex','claude'] as const)test(engine+' new verified source admits a current sparse tail before deep backfill and preserves IDs on overlap',async t=>{
 const f=fixture(t,engine,true);
 const large=JSON.stringify({type:'event_msg',sessionId,payload:{type:'tool_output',text:'x'.repeat(3*1024*1024)}})+'\n';
 fs.appendFileSync(f.source,large+f.message('user','latest owner after large record')+f.message('assistant','latest answer after large record'));
 await f.observer.observeActive(f.binding,async()=>f.request);
 const state=registeredNativeSource(f.repo,f.binding)!,config=JSON.parse((f.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any).value);
 const reader=new NativeIncremental(f.repo,{approvedRoots:config.approvedRoots,artifactRoot:path.join(f.data,'native-append-artifacts')});
 assert.equal(reader.refreshTail(state.id).status,'applied');
 const tail=f.read().messages.map(m=>({id:m.id,text:m.text}));assert.deepEqual(tail.map(m=>m.text),['latest owner after large record','latest answer after large record']);
 assert.equal(describeNativeSource(f.repo,f.binding).coverage.hasGaps,true);assert.equal(registeredNativeSource(f.repo,f.binding)!.cursor.offset,Buffer.byteLength(f.header));
 await f.observer.refreshRegistered([f.binding]);assert.deepEqual(f.read().messages.map(m=>({id:m.id,text:m.text})),tail,'backfill reuses sparse-tail IDs');
 assert.equal(describeNativeSource(f.repo,f.binding).state,'current');assert.equal(f.unchanged(),f.original);
});

test('physical replacement gets a proved new generation; old source, IDs and UNKNOWN are retained; foreign host is refused',async t=>{
 const f=fixture(t,'codex',true);fs.appendFileSync(f.source,f.message('user','original generation'));await f.observer.observeActive(f.binding,async()=>f.request);await f.observer.refreshRegistered([f.binding]);
 const old=registeredNativeSource(f.repo,f.binding)!,oldMessage=f.read().messages[0].historyRef;
 fs.renameSync(f.source,f.source+'.old');fs.writeFileSync(f.source,f.header+f.message('user','new generation'));
 await f.observer.observeActive(f.binding,async()=>f.request);await f.observer.refreshRegistered([f.binding]);
 const current=registeredNativeSource(f.repo,f.binding)!;assert.notEqual(current.id,old.id);assert.notEqual(current.identity.namespace,old.identity.namespace);
 const prior=JSON.parse((f.db.prepare('SELECT data FROM harness_native_sources WHERE id=?').get(old.id) as any).data);assert.equal(prior.supersededBy,current.id);assert.equal(prior.status,'unknown');assert.deepEqual(prior.cursor,old.cursor);
 assert.equal(f.repo.getMessage(oldMessage).current.blocks[0].text,'original generation');assert.equal(f.read().messages[0].text,'new generation');
 assert.equal(describeNativeSource(f.repo,{...f.binding,hostId:'different-fixture-host'}).capability.read,false);
 const count=(f.db.prepare('SELECT count(*) AS n FROM harness_native_sources').get() as any).n;
 await f.observer.observeActive({...f.binding,hostId:'different-fixture-host'},async()=>f.request);assert.equal((f.db.prepare('SELECT count(*) AS n FROM harness_native_sources').get() as any).n,count);assert.equal(f.unchanged(),f.original);
});

test('same native UUID in separate profiles has separate namespaces and no inferred text/time merge',async t=>{
 const f=fixture(t);fs.appendFileSync(f.source,f.message('user','same bytes text'));await f.observer.refreshRegistered([f.binding]);
 const other={...f.binding,profile:'.codex-other'},copy=path.join(f.root,'other.jsonl'),bytes=f.header+f.message('user','same bytes text');fs.writeFileSync(copy,bytes);
 importNativeSnapshot(f.repo,{offlineRoot:f.root,file:copy,sha256:hash(bytes),...other,projectId,entityId:f.spec.id,title:'Other',sourcePath:copy,sourceBytes:Buffer.byteLength(bytes),capturedAt:'2026-11-10'});
 const a=f.read().messages[0],b=nativeHistoryPage(f.repo,{...other,nativeId:sessionId,createdAt:'2020'}).messages[0];assert.notEqual(a.historyRef.namespace,b.historyRef.namespace);assert.equal(a.text,b.text);assert.equal(f.unchanged(),f.original);
});

test('managed native registration uses exact RunFile evidence outside reads and rejects a different conversation',async t=>{
 const f=fixture(t,'codex',true),conversationId=randomUUID();
 fs.writeFileSync(f.runFile,JSON.stringify({...f.run,WorkspaceVersion:1,WorkspaceConversationId:conversationId}));
 fs.appendFileSync(f.source,f.message('user','managed fixture owner'));
 const proof={userRoot:f.request.userRoot,spec:f.spec,conversationId,runFile:f.runFile,nativePath:f.source,nativeSessionId:sessionId,engine:f.binding.engine,profile:f.binding.profile};
 await assert.rejects(()=>f.observer.observeManaged(f.binding,{...proof,conversationId:randomUUID()}),/managed_run_proof_mismatch/);
 assert.equal(registeredNativeSource(f.repo,f.binding),null);
 await f.observer.observeManaged(f.binding,proof);await f.observer.refreshRegistered([f.binding]);
 assert.equal(f.read().messages[0].text,'managed fixture owner');assert.equal(f.unchanged(),f.original);
});

test('remote native page never aliases a local same-UUID source and preserves managed canonical output',async t=>{
 const f=fixture(t);fs.appendFileSync(f.source,f.message('user','local source must stay local'));await f.observer.refreshRegistered([f.binding]);
 const remote={namespace:'managed-remote-fixture',id:'remote-chat'},ref={namespace:remote.namespace,id:'remote-output'};
 f.repo.conversation({ref:remote,projectId,entityId:f.spec.id,title:'Remote managed chat'});
 f.repo.putMessage({ref,conversation:remote,position:1,kind:'assistant',authorId:null,sourceCreatedAt:'2026-11-10T10:00:00Z',receivedAt:null},
  {ref:{...ref,version:1},blocks:[{type:'text',text:'managed remote canonical answer'}],completeness:'complete',editedAt:null});
 const before=JSON.stringify(f.repo.listMessages(remote,{limit:50}));
 for(const host of [{executionHostId:'remote-fixture-host'},{hostId:'foreign-fixture-host'}]){
  const page=nativeHistoryPage(f.repo,{engine:f.binding.engine,profile:f.binding.profile,nativeId:sessionId,createdAt:'2020',...host});
  assert.deepEqual(page.messages,[]);assert.equal(page.coverage,'unknown');assert.equal(page.reason,'unsupported_remote_source');
 }
 assert.equal(f.read().messages[0].text,'local source must stay local');
 assert.equal(JSON.stringify(f.repo.listMessages(remote,{limit:50})),before);assert.equal(f.repo.getMessage(ref).current.blocks[0].text,'managed remote canonical answer');
 assert.equal(f.unchanged(),f.original);
});

test('canonical search follows immutable message versions and retains unrelated legacy detail links',async t=>{
 const f=fixture(t);fs.appendFileSync(f.source,f.message('user','first search version'));await f.observer.refreshRegistered([f.binding]);
 const legacy={text:'retained detail',nativeTool:{opaque:'preserved'},attachments:['existing-attachment']},docs=new Map<string,any>([['legacy-original-url',legacy]]);
 const projection=new CanonicalSearchProjection(f.db,(id,d)=>docs.set(id,d),id=>docs.delete(id));projection.step([f.spec],32);
 const ref=f.read().messages[0].historyRef,m=f.repo.getMessage(ref),oldId=[...docs.keys()].find(id=>id.startsWith('canonical:'))!;
 f.repo.putMessage(m,{ref:{...m.ref,version:2},blocks:[{type:'text',text:'changed search version'}],editedAt:'2026-11-10T12:00:00Z',completeness:'complete'});
 assert.equal(projection.status().upToDate,false);projection.step([f.spec],32);
 assert.equal(docs.get(oldId).text,'changed search version');assert.equal(docs.get(oldId).canonicalRef.version,2);assert.equal(docs.get('legacy-original-url'),legacy);
 assert.equal(f.repo.getMessage(ref,1).current.blocks[0].text,'first search version');assert.equal(f.unchanged(),f.original);
});

test('source schema upgrade preserves existing IDs and cursors while permitting separate physical incarnations',t=>{
 const f=fixture(t),before=f.db.prepare('SELECT * FROM harness_native_sources').all();
 f.db.exec('ALTER TABLE harness_native_sources RENAME TO old_fixture_sources; CREATE TABLE harness_native_sources(id TEXT PRIMARY KEY,engine TEXT NOT NULL,profile TEXT NOT NULL,session_id TEXT NOT NULL,project_id TEXT NOT NULL,data TEXT NOT NULL,UNIQUE(engine,profile,session_id)); INSERT INTO harness_native_sources SELECT * FROM old_fixture_sources; DROP TABLE old_fixture_sources');
 NativeIncremental.initialize(f.repo);assert.deepEqual(f.db.prepare('SELECT * FROM harness_native_sources').all(),before);
 const old=before[0] as any;f.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run('physical-successor-fixture',old.engine,old.profile,old.session_id,old.project_id,old.data);
 assert.equal((f.db.prepare('SELECT count(*) AS n FROM harness_native_sources').get() as any).n,2);assert.equal(f.unchanged(),f.original);
});

test('observer admission reuses an existing proved physical source and continues its legacy message lineage without a second import',async t=>{
 const f=fixture(t),config=JSON.parse((f.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any).value);
 const reader=new NativeIncremental(f.repo,{approvedRoots:config.approvedRoots,artifactRoot:path.join(f.data,'bytes')}),id=registeredNativeSource(f.repo,f.binding)!.id;
 fs.appendFileSync(f.source,f.message('user','legacy imported owner'));assert.equal(reader.refresh(id,{maxMillis:1000}).status,'applied');
 const old=f.read().messages[0],cursor=registeredNativeSource(f.repo,f.binding)!.cursor.offset;
 fs.appendFileSync(f.source,f.message('assistant','new observer continuation'));
 await f.observer.observeActive(f.binding,async()=>f.request);assert.equal(registeredNativeSource(f.repo,f.binding)!.id,id);assert.equal(registeredNativeSource(f.repo,f.binding)!.cursor.offset,cursor);
 await f.observer.refreshRegistered([f.binding]);await f.observer.observeActive(f.binding,async()=>f.request);
 const rows=f.read().messages;assert.equal(rows.length,2);assert.equal(rows[0].id,old.id);assert.equal(rows[0].historyRef.namespace,rows[1].historyRef.namespace);
 assert.equal((f.db.prepare('SELECT count(*) AS n FROM harness_native_sources').get() as any).n,1);assert.equal((f.db.prepare('SELECT count(*) AS n FROM history_conversations').get() as any).n,1);
 assert(registeredNativeSource(f.repo,f.binding)!.cursor.offset>cursor);assert.equal(f.unchanged(),f.original);
});
