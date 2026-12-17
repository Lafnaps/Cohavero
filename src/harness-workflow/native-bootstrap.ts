import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {setImmediate as yieldNow} from 'node:timers/promises';
import {sqliteStorageWriterEnabled} from '../storage-main-binding.ts';
import {appendNativeArchive,inspectNativeArchiveAppend,nativeArchiveIdentity,nativeArchiveRoot,type NativeArchiveRef} from '../native-archive-storage.ts';
import {registerNativeArchive,nativeArchiveForSource,pendingNativeArchiveAppend} from '../harness-history/native-archive-registry.ts';
import {bumpStorageReferenceRevision} from '../storage-reference-revision.ts';
import type {ActiveRun} from '../entity-session.ts';
import type {EntitySpec} from '../types.ts';
import {header} from '../catalog.ts';
import {HistoryRepository,canonical} from '../harness-history/repository.ts';
import {importNativeSnapshot,writeNativeRecord,prepareNativeRecord,nativeNamespace,localNativeSource,type NativeIdentity} from './native-history-store.ts';
import {NativeIncremental,nativeFileIdentity,observedMaxBytes,type NativeSourceState,type NativeBootstrapState} from './native-incremental.ts';

export type NativeBinding={engine:string;profile:string;sessionId:string|null;hostId?:string;executionHostId?:string};
type Binding=NativeBinding;
export type NativeSourceView={state:'current'|'catching_up'|'partial'|'unavailable'|'unknown';sourceId?:string;revision:string;coverage:{prefixBytes:number;observedBytes:number;tailStartBytes?:number;tailEndBytes?:number;hasGaps:boolean;complete:boolean};observedAt?:string;reason?:string;capability:{read:boolean;mode:'local'|'unsupported';reason?:string}};
export type ManagedNativeProof={userRoot:string;spec:EntitySpec;conversationId:string;runFile:string;nativePath:string;nativeSessionId:string;engine:string;profile:string;hostId?:string;executionHostId?:string};
export type TrustedRunRequest={userRoot:string;spec:EntitySpec;active:ActiveRun};
type Proof={identity:NativeIdentity;sourceId:string;rootId:string;root:string;file:string;relativePath:string;projectId:string;entityId:string|null;title:string;runId:string;runFile:string;bindingHash:string};
const hash=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
const norm=(p:string)=>{const value=path.resolve(p).replace(/^\\\\\?\\/,'');return process.platform==='win32'?value.toLowerCase():value;};
const samePath=(a:unknown,b:string)=>typeof a==='string'&&!!a&&norm(a)===norm(b);
const fail=(reason:string):never=>{throw Error(reason);};
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function noLinks(file:string){
 let current=path.parse(path.resolve(file)).root;
 for(const part of path.resolve(file).slice(current.length).split(path.sep).filter(Boolean)){
  current=path.join(current,part);if(fs.lstatSync(current).isSymbolicLink())fail('linked_source_path');
 }
}
function readJson(file:string){noLinks(file);if(fs.statSync(file).size>1024*1024)fail('run_metadata_too_large');try{return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));}catch{return fail('run_metadata_unreadable');}}

/** Server-selected active RUN only. No HTTP path, neighbouring profile or native search is accepted. */
export function trustedRunSource(request:TrustedRunRequest):Proof {
 const {userRoot,spec,active}=request;
 if(active.engine!=='codex'&&active.engine!=='claude')return fail('unsupported_native_jsonl_engine');
 if(!['codex','claude'].includes(active.engine)||!new RegExp('^\\.'+active.engine+'(?:-[\\w-]+)?$').test(active.profile)||!uuid.test(active.sessionId)||!uuid.test(active.runId))fail('unsupported_or_unverified_run');
 const runs=path.join(userRoot,'AppData','Local','AIEntityLauncher',hash(spec.charter.toLowerCase()).toUpperCase().slice(0,24),'runs');
 if(!samePath(path.dirname(active.runFile),runs)||!path.basename(active.runFile).endsWith('-'+active.runId+'.json'))fail('run_path_mismatch');
 const run=readJson(active.runFile),h=header(spec.charter),projectName=path.basename(path.dirname(path.dirname(spec.charter)));
 if(run.Version!==3||run.Bound!==true||run.NoTranscript!==false||run.EndedUtc||run.RunId!==active.runId||run.Engine!==active.engine||run.Profile!==active.profile||run.SessionId!==active.sessionId||
   run.ExpectedSessionId&&run.ExpectedSessionId!==active.sessionId||!samePath(run.RunFile,active.runFile)||!samePath(run.Charter,spec.charter)||!samePath(run.Workdir,spec.cwd)||!samePath(run.UserRoot,userRoot)||
   run.Entity!==spec.entity||run.Project!==projectName||!Number.isFinite(Date.parse(run.StartedUtc))||Date.parse(run.StartedUtc)!==Date.parse(active.startedAt))fail('run_binding_changed');
 const session=h[active.engine+'_session_id']??(h.engine===active.engine?h.session_id:''),profile=h[active.engine+'_home_profile']??(h.engine===active.engine?h.home_profile:'');
 if(session!==active.sessionId||profile!==active.profile||h.entity!==spec.entity||h.project!==projectName||!samePath(h.workdir,spec.cwd))fail('charter_binding_changed');
 // Same freshness veto as RUN's Assert-EntityRunCurrent, scoped to this charter.
 for(const name of fs.readdirSync(runs).filter(n=>n.endsWith('.json'))){
  const file=path.join(runs,name),other=samePath(file,active.runFile)?run:readJson(file);
  if(!samePath(other.Charter,spec.charter))continue;
  if(!['codex','claude'].includes(other.Engine)||typeof other.NoTranscript!=='boolean')fail('run_history_unknown');
  if(other.Engine!==active.engine||other.NoTranscript)continue;
  if(other.Version!==3||!uuid.test(other.RunId)||!Number.isFinite(Date.parse(other.StartedUtc)))fail('run_history_unknown');
  if(other.RunId===active.runId){if(!samePath(file,active.runFile))fail('run_record_ambiguous');continue;}
  if(Date.parse(other.StartedUtc)>=Date.parse(run.StartedUtc))fail('run_superseded');
 }
 const root=path.join(userRoot,active.profile,active.engine==='codex'?'sessions':'projects');noLinks(root);
 if(typeof run.Transcript!=='string'||!run.Transcript||!path.isAbsolute(run.Transcript))fail('native_path_unbound');
 const file=path.resolve(run.Transcript),relativePath=path.relative(root,file);
 if(!relativePath||relativePath==='..'||relativePath.startsWith('..'+path.sep)||path.isAbsolute(relativePath)||relativePath.includes(':'))fail('source_outside_profile_root');
 noLinks(file);
 if(!fs.statSync(file).isFile()||!new RegExp(active.engine==='codex'?'^rollout-.+-'+active.sessionId+'\\.jsonl$':'^'+active.sessionId+'\\.jsonl$','i').test(path.basename(file)))fail('native_source_name_mismatch');
 if(!samePath(fs.realpathSync(root),root)||!samePath(fs.realpathSync(file),file))fail('native_source_alias');
 const physicalNamespace=nativeNamespace(active.engine,active.profile)+':source:'+hash(canonical({host:os.hostname().toLowerCase(),file:norm(file)}));
 const identity:NativeIdentity={engine:active.engine,profile:active.profile,sessionId:active.sessionId,namespace:physicalNamespace};
 const bindingHash=hash(canonical({identity,runId:active.runId,runFile:norm(active.runFile),charter:norm(spec.charter),cwd:norm(spec.cwd),file:norm(file),startedAt:run.StartedUtc}));
 return {identity,sourceId:hash(canonical({identity,projectId:spec.project})),rootId:hash(norm(root)).slice(0,24),root,file,relativePath,projectId:spec.project,entityId:spec.id??null,title:spec.title,runId:active.runId,runFile:active.runFile,bindingHash};
}

function capturedHeader(proof:Proof,cwd:string){
 const fd=fs.openSync(proof.file,'r');try{
  const before=fs.fstatSync(fd,{bigint:true});if(before.size>BigInt(Number.MAX_SAFE_INTEGER)||before.size===0n)fail('native_header_unavailable');
  const bytes=Buffer.alloc(Math.min(Number(before.size),1024*1024+1));const n=fs.readSync(fd,bytes,0,bytes.length,0),end=bytes.subarray(0,n).indexOf(10);
  if(end<0||end>1024*1024)fail('native_header_incomplete_or_too_large');
  const prefix=Buffer.from(bytes.subarray(0,end+1));let row:any;try{row=JSON.parse(prefix.toString('utf8'));}catch{fail('native_header_invalid_json');}const meta=row.payload;
  if(proof.identity.engine==='codex'){
   if(row.type!=='session_meta'||!meta||meta.id!==proof.identity.sessionId||!['cli','vscode'].includes(meta.source)||!samePath(meta.cwd,cwd)||meta.session_id&&meta.session_id!==meta.id||
    ['forked_from_id','parent_thread_id','parent_session_id'].some(k=>!!meta[k]))fail('native_root_header_mismatch');
  }else if(row.sessionId!==proof.identity.sessionId||!samePath(row.cwd,cwd)||row.isSidechain===true)fail('native_root_header_mismatch');
  const after=fs.fstatSync(fd,{bigint:true}),atPath=fs.statSync(proof.file,{bigint:true}),physical=nativeFileIdentity(before);
  if(canonical(physical)!==canonical(nativeFileIdentity(after))||canonical(physical)!==canonical(nativeFileIdentity(atPath))||after.size<before.size||atPath.size<before.size)fail('source_changed_during_capture');
  return {prefix,cutoff:Number(before.size),physical};
 }finally{fs.closeSync(fd);}
}

export function registeredNativeSource(repo:HistoryRepository,binding:Binding):NativeSourceState|null {
 return localNativeSource(repo,binding);
}
/** Stored observations only: no filesystem scan, source admission, queue or ACK. */
export function describeNativeSource(repo:HistoryRepository,binding:Binding):NativeSourceView {
 const unsupported=!!binding.executionHostId||!!binding.hostId&&binding.hostId.toLowerCase()!==os.hostname().toLowerCase();
 const state=registeredNativeSource(repo,binding),empty={prefixBytes:0,observedBytes:0,hasGaps:true,complete:false};
 if(unsupported)return {state:'unavailable',revision:'unsupported-remote',coverage:empty,reason:'unsupported_remote_source',capability:{read:false,mode:'unsupported',reason:'unsupported_remote_source'}};
 if(!state)return {state:'unknown',revision:'unregistered',coverage:empty,reason:binding.sessionId?'source_not_registered':'native_session_unbound',capability:{read:false,mode:'local'}};
 const observed=state.observation?.bytes??state.bootstrap?.cutoff??state.cursor.offset,ranges=(state.ranges||[]).slice().sort((a,b)=>a.start-b.start);
 let covered=state.cursor.offset;for(const range of ranges){if(range.start>covered)break;covered=Math.max(covered,range.end);}
 const last=ranges.at(-1),complete=!!state.observation&&covered===observed&&state.status!=='unknown';
 const reason=state.unknown?.code??state.observation?.reason??(!state.observation?'source_not_observed':undefined);
 const phase=state.status==='unknown'?'unknown':complete?'current':reason==='last_line_incomplete'?'partial':'catching_up';
 return {state:phase,sourceId:state.id,revision:hash(canonical([state.id,state.revision,state.fileIdentity,observed,reason??null])),
  coverage:{prefixBytes:state.cursor.offset,observedBytes:observed,...(last?{tailStartBytes:last.start,tailEndBytes:last.end}:{}),hasGaps:covered<observed,complete},
  ...(state.observation?{observedAt:state.observation.at}:{}),...(reason?{reason}:{}),capability:{read:true,mode:'local'}};
}
export function bootstrapPresentation(state:NativeSourceState|null){
 const b=state?.bootstrap;if(!state||!b)return undefined;
 const phase=state.status==='unknown'?'unknown':b.phase,scannedBytes=Math.min(state.cursor.offset,b.cutoff);
 const warning=phase==='indexing'?`RUN history is being prepared: ${scannedBytes} of ${b.cutoff} bytes.`
  :phase==='ready'?'':phase==='partial'?'An incomplete record remains at the snapshot boundary. It was not accepted; full history up to this boundary is not yet confirmed.'
  :phase==='paused'?'History preparation is paused: the current RUN binding is no longer confirmed.'
  :'History preparation stopped: '+(state.unknown?.code||b.reason||'unknown')+'. Saved history is not considered complete; there is no automatic retry.';
 return {status:phase,sourceId:state.id,bootstrap:{...b,scannedBytes,sourceRevision:state.revision},coverage:phase==='ready'?'observed_append':'partial',launchAuthority:false,
  nativeIndex:{state:phase==='indexing'?'indexing':phase==='ready'?'ready':'unknown',scannedBytes,totalBytes:b.cutoff},...(warning?{warning}:{})};
}
/** Pure polling revision includes tool-only progress, failure and completion, not just public message IDs. */
export function bootstrapSessionView(repo:HistoryRepository,binding:any,previous?:string){
 const state=registeredNativeSource(repo,binding),view=bootstrapPresentation(state);
 // A later append must trigger the existing terminal history GET even after the captured prefix is complete.
 // This is one exact persisted-source stat, not ingestion, native discovery or a new polling service.
 const history=describeNativeSource(repo,binding);binding.history=history;
 if(view)binding.nativeBootstrap=view;
 binding.revision=hash(canonical([binding.revision??'',history.revision]));
 if(previous&&previous===binding.revision){delete binding.messages;binding.unchanged=true;}
 return binding;
}

/** One manager writer. A request admits one source; each small SQL transaction yields before the next. */
export class NativeBootstrap {
 private closed=false;
 private running:Promise<void>|null=null;
 constructor(private repo:HistoryRepository,private dataRoot:string){}
 private reader(){
  const row=this.repo.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any;
  if(!row)fail('roots_not_registered');const roots=JSON.parse(row.value);if(roots.version!==1)fail('unsupported_native_roots');
  const artifactRoot=path.join(this.dataRoot,'native-append-artifacts');fs.mkdirSync(artifactRoot,{recursive:true});
  return new NativeIncremental(this.repo,{approvedRoots:roots.approvedRoots,artifactRoot});
 }
 private change(id:string,phase:NativeBootstrapState['phase'],reason?:string,expectedBinding?:string){
  this.repo.transaction(()=>{const row=this.repo.db.prepare('SELECT data FROM harness_native_sources WHERE id=?').get(id) as any;
   const state:NativeSourceState|null=row?JSON.parse(row.data):null;if(!state?.bootstrap)return;
   if(expectedBinding&&state.bootstrap.bindingHash!==expectedBinding)return;
   const b={...state.bootstrap,phase};delete b.reason;delete b.partialTailBytes;if(reason)b.reason=reason;
   if(phase==='partial')b.partialTailBytes=Math.max(0,b.cutoff-state.cursor.offset);
   this.repo.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical({...state,bootstrap:b,revision:state.revision+1}),id);
  });
 }
 private prefixDigest(file:string,length:number){
  noLinks(file);const fd=fs.openSync(file,'r'),h=createHash('sha256'),buf=Buffer.allocUnsafe(Math.min(1048576,Math.max(1,length)));
  try{const before=fs.fstatSync(fd,{bigint:true});if(!before.isFile()||before.size<BigInt(length))return null;
   let at=0;while(at<length){const n=fs.readSync(fd,buf,0,Math.min(buf.length,length-at),at);if(!n)return null;h.update(buf.subarray(0,n));at+=n;}
   const after=fs.fstatSync(fd,{bigint:true});if(canonical(nativeFileIdentity(before))!==canonical(nativeFileIdentity(after))||after.size<before.size)return null;
   return h.digest('hex');
  }finally{fs.closeSync(fd);}
 }
 private findProfileSwitchPrefix(proof:Proof,cutoff:number,headerBytes:number){
  if(!this.repo.db.prepare("SELECT 1 FROM sqlite_master WHERE name='harness_native_sources'").get())return null;
  const rows=(this.repo.db.prepare("SELECT data FROM harness_native_sources WHERE project_id=? AND engine=? AND session_id=? AND profile<>? AND json_extract(data,'$.supersededBy') IS NULL").all(proof.projectId,proof.identity.engine,proof.identity.sessionId,proof.identity.profile) as any[]).map(r=>JSON.parse(r.data) as NativeSourceState);
  for(const candidate of rows){
   if(candidate.status!=='ready'||candidate.cursor.offset<=headerBytes||cutoff<candidate.cursor.offset)continue;
   const arch=nativeArchiveForSource(this.repo.db,candidate.id,candidate.generation||candidate.seedHash);
   if(!arch||arch.sealed||arch.confirmedBytes!==candidate.cursor.offset||pendingNativeArchiveAppend(this.repo.db,arch.archiveId,arch.confirmedBytes))continue;
   if(!fs.existsSync(arch.file)||fs.statSync(arch.file).size!==arch.confirmedBytes)continue;
   const newSha=this.prefixDigest(proof.file,arch.confirmedBytes);if(!newSha)continue;
   const oldSha=this.prefixDigest(arch.file,arch.confirmedBytes);if(!oldSha||oldSha!==newSha)continue;
   return {predecessor:candidate,archive:arch,prefixSha256:newSha};
  }
  return null;
 }
 private seed(proof:Proof,request:TrustedRunRequest,previous?:{state:NativeSourceState;replaced:boolean;generation:string}){
  const capture=capturedHeader(proof,request.spec.cwd),prefixHash=hash(capture.prefix);
  const canonicalStorage=sqliteStorageWriterEnabled(this.repo.db),generation=previous?.generation??hash(canonical({file:norm(proof.file),physical:capture.physical}));
  const inherited=canonicalStorage&&!previous?this.findProfileSwitchPrefix(proof,capture.cutoff,capture.prefix.length):null;
  const mainFile=(this.repo.db.prepare('PRAGMA database_list').all() as any[]).find(r=>r.name==='main')?.file;
  const offlineRoot=path.join(this.dataRoot,'native-append-artifacts','bootstrap-'+proof.sourceId);
  const archiveId=inherited?inherited.archive.archiveId:hash(proof.sourceId+':'+generation),file=inherited?inherited.archive.file:canonicalStorage?path.join(nativeArchiveRoot(mainFile),proof.identity.engine,proof.sourceId,archiveId+'.jsonl'):path.join(offlineRoot,prefixHash+'.jsonl');
  let storage:NativeArchiveRef|undefined;
  const record={bytes:capture.prefix.subarray(0,-1),offset:0,ordinal:0},prepared=canonicalStorage&&!inherited?prepareNativeRecord(this.repo,proof.identity,record):undefined;
  if(inherited){
   storage={version:5,format:'cohavero-native-archive',file,archiveId,archiveOffset:0,archiveBytes:inherited.archive.confirmedBytes,sealed:false,logicalBytes:inherited.archive.confirmedBytes,logicalSha256:inherited.prefixSha256};
  }else if(canonicalStorage){
   const expected:NativeArchiveRef={version:5,format:'cohavero-native-archive',file,archiveId,archiveOffset:0,archiveBytes:capture.prefix.length,sealed:false,logicalBytes:capture.prefix.length,logicalSha256:prefixHash};
   storage=fs.existsSync(file)?inspectNativeArchiveAppend(expected).ref:appendNativeArchive(file,archiveId,0,capture.prefix);
  }else{
   fs.mkdirSync(offlineRoot,{recursive:true});noLinks(offlineRoot);const marker=path.join(offlineRoot,'.cohavero-offline-copy.json');
   if(!fs.existsSync(marker))fs.writeFileSync(marker,JSON.stringify({kind:'cohavero-offline-migration',scope:'captured_native_header'}),{flag:'wx'});
   if(fs.existsSync(file)){noLinks(file);if(fs.statSync(file).size!==capture.prefix.length||hash(fs.readFileSync(file))!==prefixHash)fail('retained_prefix_conflict');}else fs.writeFileSync(file,capture.prefix,{flag:'wx'});
  }
  // A crash may leave an unreferenced immutable prefix, never a cursor without retained bytes.
  return this.repo.transaction(()=>{
   NativeIncremental.initialize(this.repo);
   const current=registeredNativeSource(this.repo,proof.identity);if(current&&(!proof.identity.namespace||current.id===proof.sourceId))return current;
   const config=this.repo.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any;
   const roots=config?JSON.parse(config.value):{version:1,approvedRoots:{}};
   if(roots.version!==1||roots.approvedRoots[proof.rootId]&&!samePath(roots.approvedRoots[proof.rootId],proof.root))fail('native_root_identity_conflict');
   roots.approvedRoots[proof.rootId]=proof.root;
   this.repo.db.prepare("INSERT INTO harness_store_meta(key,value) VALUES('native_source_roots',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(canonical(roots));
   const effectiveBytes=inherited?inherited.archive.confirmedBytes:capture.prefix.length,effectiveSha=inherited?inherited.prefixSha256:prefixHash;
   const snapshot={offlineRoot:canonicalStorage?path.dirname(file):offlineRoot,file,sha256:effectiveSha,...proof.identity,projectId:proof.projectId,entityId:proof.entityId,title:proof.title,sourcePath:proof.file,sourceBytes:effectiveBytes,capturedAt:new Date().toISOString(),...(storage?{storage}:{})};
   let imported;
   if(inherited){
    const predNow=this.reader().get(inherited.predecessor.id),archNow=nativeArchiveForSource(this.repo.db,inherited.predecessor.id,inherited.predecessor.generation||inherited.predecessor.seedHash);
    if(!predNow||predNow.revision!==inherited.predecessor.revision||!archNow||archNow.revision!==inherited.archive.revision||archNow.confirmedBytes!==inherited.archive.confirmedBytes)return fail('predecessor_changed');
    const namespace=proof.identity.namespace??nativeNamespace(proof.identity.engine,proof.identity.profile),conversation={namespace,id:proof.identity.sessionId},artifact={namespace:namespace+':originals',id:proof.identity.sessionId+':'+effectiveSha};
    const existing=this.repo.db.prepare('SELECT project_id FROM history_conversations WHERE namespace=? AND id=?').get(namespace,conversation.id) as any;
    if(existing&&existing.project_id!==proof.projectId)fail('native_project_binding_mismatch');if(!existing)this.repo.conversation({ref:conversation,projectId:proof.projectId,entityId:proof.entityId,title:proof.title});
    this.repo.artifact(artifact,'native_original',{nativeSnapshot:{...snapshot,inheritedFromSourceId:predNow.id},coverage:'confirmed_archive_prefix'});
    const transferred=this.repo.db.prepare('UPDATE history_native_archives SET source_id=?,generation=?,profile=?,revision=revision+1 WHERE archive_id=? AND revision=? AND confirmed_bytes=? AND sealed=0').run(proof.sourceId,generation,proof.identity.profile,archNow.archiveId,archNow.revision,archNow.confirmedBytes);
    if(transferred.changes!==1)fail('archive_transfer_cas_conflict');
    bumpStorageReferenceRevision(this.repo.db);
    imported={artifact,cursor:predNow.cursor};
   }else if(storage){
    const namespace=proof.identity.namespace??nativeNamespace(proof.identity.engine,proof.identity.profile),conversation={namespace,id:proof.identity.sessionId},artifact={namespace:namespace+':originals',id:proof.identity.sessionId+':'+prefixHash};
    const existing=this.repo.db.prepare('SELECT project_id FROM history_conversations WHERE namespace=? AND id=?').get(namespace,conversation.id) as any;
    if(existing&&existing.project_id!==proof.projectId)fail('native_project_binding_mismatch');if(!existing)this.repo.conversation({ref:conversation,projectId:proof.projectId,entityId:proof.entityId,title:proof.title});
    this.repo.artifact(artifact,'native_original',{nativeSnapshot:snapshot,coverage:'confirmed_archive_prefix'});writeNativeRecord(this.repo,proof.identity,record,artifact,prefixHash,prepared);
    const n=Math.min(4096,capture.prefix.length),cursor={offset:capture.prefix.length,nextOrdinal:1,header:{offset:0,bytes:n,sha256:hash(capture.prefix.subarray(0,n))},boundary:{offset:capture.prefix.length-n,bytes:n,sha256:hash(capture.prefix.subarray(-n))}};imported={artifact,cursor};
    registerNativeArchive(this.repo.db,{archiveId,sourceId:proof.sourceId,generation,engine:proof.identity.engine,profile:proof.identity.profile,sessionId:proof.identity.sessionId,file,confirmedBytes:capture.prefix.length,sealed:false,sha256:null,fileIdentity:nativeArchiveIdentity(file)});
   }else imported=importNativeSnapshot(this.repo,snapshot);
   const bootstrap:NativeBootstrapState={version:1,cutoff:capture.cutoff,phase:capture.cutoff===imported.cursor.offset?'ready':'indexing',runId:proof.runId,runFile:proof.runFile,bindingHash:proof.bindingHash};
   const state=this.reader().seedTrustedSource({id:proof.sourceId,rootId:proof.rootId,relativePath:proof.relativePath,identity:proof.identity,projectId:proof.projectId,snapshotArtifact:imported.artifact,cursor:imported.cursor},
    {fileIdentity:capture.physical,bootstrap}).state;
   const registered={...state,hostId:os.hostname().toLowerCase(),generation};
   this.repo.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical(registered),state.id);
   if(inherited){
    const predNow=this.reader().get(inherited.predecessor.id)!;
    this.repo.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical({...predNow,status:'unknown',unknown:predNow.unknown??{code:'profile_switched',at:new Date().toISOString()},supersededBy:registered.id,revision:predNow.revision+1}),predNow.id);
   }
   if(previous){const old=this.reader().get(previous.state.id)!;if(old.revision!==previous.state.revision)fail('predecessor_changed');this.repo.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical({...old,status:'unknown',unknown:old.unknown??{code:previous.replaced?'source_replaced':'source_truncated',at:new Date().toISOString()},supersededBy:registered.id,revision:old.revision+1}),old.id);}
   return registered;
  });
 }
 private physicalSuccessor(state:NativeSourceState,proof:Proof,request:TrustedRunRequest){
  const stat=fs.statSync(proof.file,{bigint:true}),replaced=canonical(nativeFileIdentity(stat))!==canonical(state.fileIdentity),truncated=stat.size<BigInt(observedMaxBytes(state));
  if(!replaced&&!truncated)return state;
  // Re-admission is allowed only with the full current proof + native header.
  // Prior UNKNOWN, bytes and cursor remain intact in their source row.
  const capture=capturedHeader(proof,request.spec.cwd),generation=hash(canonical({previous:state.id,host:os.hostname().toLowerCase(),path:norm(proof.file),physical:capture.physical,header:hash(capture.prefix),cutoff:capture.cutoff}));
  const successor={...proof,sourceId:hash(proof.sourceId+':'+generation),identity:{...proof.identity,namespace:nativeNamespace(proof.identity.engine,proof.identity.profile)+':generation:'+generation}};
  return this.seed(successor,request,{state,replaced,generation});
 }
 /** Lifecycle admission; HTTP handlers must only call describeNativeSource. */
 async observeActive(binding:Binding,validate:()=>Promise<TrustedRunRequest|null>){
  if(this.closed)return undefined;
  const request=await validate();if(this.closed||!request)return describeNativeSource(this.repo,binding);
  if(binding.executionHostId||binding.hostId&&binding.hostId.toLowerCase()!==os.hostname().toLowerCase())return describeNativeSource(this.repo,{...binding,executionHostId:binding.executionHostId||'remote'});
  const proof=trustedRunSource(request);
  if(proof.identity.engine!==binding.engine||proof.identity.profile!==binding.profile||proof.identity.sessionId!==binding.sessionId)fail('requested_binding_changed');
  let state=registeredNativeSource(this.repo,binding);
  if(!state)state=this.seed(proof,request);
  const config=this.repo.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any;
  const roots=config&&JSON.parse(config.value).approvedRoots;
  if(state.projectId!==proof.projectId||!roots?.[state.rootId]||!samePath(path.join(roots[state.rootId],state.relativePath),proof.file))fail('registered_source_identity_changed');
  // A new process/run is not authority to replay a latched unknown source.
  state=this.physicalSuccessor(state,proof,request);this.reader().observe(state.id);
  return describeNativeSource(this.repo,binding);
 }
 async observeManaged(binding:Binding,proof:ManagedNativeProof){
  if(this.closed)return undefined;
  if(proof.executionHostId||proof.hostId&&proof.hostId.toLowerCase()!==os.hostname().toLowerCase())return describeNativeSource(this.repo,{...binding,executionHostId:proof.executionHostId||'remote'});
  if(binding.engine!==proof.engine||binding.profile!==proof.profile||binding.sessionId!==proof.nativeSessionId||!['codex','claude'].includes(proof.engine)||!uuid.test(proof.nativeSessionId))fail('managed_binding_mismatch');
  const run=readJson(proof.runFile);
  const expectedRuns=path.join(proof.userRoot,'AppData','Local','AIEntityLauncher',hash(proof.spec.charter.toLowerCase()).toUpperCase().slice(0,24),'runs');
  if(!samePath(path.dirname(proof.runFile),expectedRuns)||!uuid.test(String(run.RunId))||!path.basename(proof.runFile).endsWith('-'+run.RunId+'.json')||!samePath(run.RunFile,proof.runFile))fail('managed_run_path_mismatch');
  if(run.WorkspaceVersion!==1||run.WorkspaceConversationId!==proof.conversationId||run.Engine!==proof.engine||run.Profile!==proof.profile||run.SessionId!==proof.nativeSessionId||run.Bound!==true||run.NoTranscript!==false||run.EndedUtc||
    !samePath(run.Transcript,proof.nativePath)||!samePath(run.Charter,proof.spec.charter)||!samePath(run.Workdir,proof.spec.cwd)||!samePath(run.UserRoot,proof.userRoot))fail('managed_run_proof_mismatch');
  const root=path.join(proof.userRoot,proof.profile,proof.engine==='codex'?'sessions':'projects'),file=path.resolve(proof.nativePath),relativePath=path.relative(root,file);
  if(!relativePath||relativePath.startsWith('..')||path.isAbsolute(relativePath)||relativePath.includes(':'))fail('source_outside_profile_root');noLinks(file);noLinks(root);
  const identity:NativeIdentity={engine:proof.engine as 'codex'|'claude',profile:proof.profile,sessionId:proof.nativeSessionId,namespace:nativeNamespace(proof.engine,proof.profile)+':source:'+hash(canonical({host:os.hostname().toLowerCase(),file:norm(file)}))};
  const admitted:Proof={identity,sourceId:hash(canonical({identity,projectId:proof.spec.project})),rootId:hash(norm(root)).slice(0,24),root,file,relativePath,projectId:proof.spec.project,entityId:proof.spec.id??null,title:proof.spec.title,runId:run.RunId,runFile:proof.runFile,bindingHash:hash(canonical({conversationId:proof.conversationId,identity,file:norm(file),runFile:norm(proof.runFile)}))};
  let state=registeredNativeSource(this.repo,binding);
  if(!state)state=this.seed(admitted,{userRoot:proof.userRoot,spec:proof.spec,active:{} as ActiveRun});
  const config=this.repo.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any,roots=config&&JSON.parse(config.value).approvedRoots;
  if(state.projectId!==proof.spec.project||!roots?.[state.rootId]||!samePath(path.join(roots[state.rootId],state.relativePath),file))fail('registered_source_identity_changed');
  state=this.physicalSuccessor(state,admitted,{userRoot:proof.userRoot,spec:proof.spec,active:{} as ActiveRun});this.reader().observe(state.id);return describeNativeSource(this.repo,binding);
 }
 /** A single bounded pass, scheduled by Runtime independently of readers.
  * Tail is committed before old-prefix work; no source can monopolize the loop. */
 async refreshRegistered(bindings:Binding[]){
  if(this.closed)return;
  if(this.running)return this.running;
  this.running=(async()=>{
   const seen=new Set<string>();
   for(const binding of bindings){
    if(this.closed)break;const state=registeredNativeSource(this.repo,binding);
    if(!state||seen.has(state.id)||state.status==='unknown')continue;seen.add(state.id);
    await yieldNow();if(this.closed)break;
    const reader=this.reader();reader.refreshTail(state.id,{maxBytes:2*1024*1024,maxRecords:64,maxMillis:200});
    await yieldNow();if(this.closed)break;
    let result=reader.refresh(state.id,{maxBytes:16*1024*1024,maxRecords:32,maxMillis:200});
    if(result.status==='limited'){
     await yieldNow();if(this.closed)break;
     result=reader.refresh(state.id,{maxBytes:16*1024*1024,maxRecords:1,maxMillis:1000});
    }
    reader.noteResult(state.id,result);
    const after=reader.get(state.id);
    if(after?.bootstrap&&after.status!=='unknown'){
     const phase=after.cursor.offset>=after.bootstrap.cutoff?'ready':result.status==='partial'&&result.reason==='last_line_incomplete'?'partial':'indexing';
     if(after.bootstrap.phase!==phase)this.change(state.id,phase,phase==='partial'?'last_line_incomplete':undefined);
    }
   }
  })().finally(()=>{this.running=null;});
  return this.running;
 }
 /** Compatibility admission alias; it no longer drains or is called by GET. */
 async request(binding:Binding,validate:()=>Promise<TrustedRunRequest|null>){await this.observeActive(binding,validate);return bootstrapPresentation(registeredNativeSource(this.repo,binding));}
 async idle(){while(this.running)await this.running;}
 async close(){this.closed=true;if(this.running)await this.running;}
}
