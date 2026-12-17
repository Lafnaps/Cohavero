import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {HistoryRepository,canonical} from '../harness-history/repository.ts';
import type {Ref} from '../harness-history/types.ts';
import {nativeNamespace,writeNativeRecord,prepareNativeRecord,type NativeIdentity} from './native-history-store.ts';
import {sqliteStorageWriterEnabled} from '../storage-main-binding.ts';
import {nativeArchiveForSource,pendingNativeArchiveAppend,prepareNativeArchiveAppend,commitNativeArchiveAppend} from '../harness-history/native-archive-registry.ts';
import {installStorageReferenceRevision} from '../storage-reference-revision.ts';

export type NativeAnchor={offset:number;bytes:number;sha256:string};
export type NativeCursor={offset:number;nextOrdinal:number;header:NativeAnchor;boundary:NativeAnchor};
export type NativeSourceSeed={id:string;rootId:string;relativePath:string;identity:NativeIdentity;projectId:string;snapshotArtifact:Ref;cursor:NativeCursor};
export type NativeFileIdentity={dev:string;ino:string;birthtimeNs:string};
export type NativeRetainedRange={start:number;end:number;boundary:NativeAnchor};
export type NativeSourceObservation={bytes:number;maxBytes?:number;mtimeNs:string;at:string;reason?:string};
export type NativeBootstrapState={version:1;cutoff:number;phase:'indexing'|'ready'|'partial'|'blocked'|'paused';runId:string;runFile:string;bindingHash:string;reason?:string;partialTailBytes?:number};
export type NativeSourceState=NativeSourceSeed&{version:1;seedHash:string;fileIdentity:NativeFileIdentity;revision:number;status:'ready'|'unknown';unknown?:{code:string;at:string};bootstrap?:NativeBootstrapState;observation?:NativeSourceObservation;ranges?:NativeRetainedRange[];ordering?:'byte_after_prefix';hostId?:string;generation?:string;supersededBy?:string};
export type NativeAppendOptions={maxBytes?:number;maxRecords?:number;maxMillis?:number;endOffset?:number};
/** Monotonic high-water byte bound observed for a specific physical source generation (115-V4-P1-02). */
export function observedMaxBytes(state:Pick<NativeSourceState,'cursor'|'ranges'|'observation'|'bootstrap'>):number {
  return Math.max(
    state.cursor.offset,
    ...(state.ranges||[]).map(r=>r.end),
    state.observation?.bytes??0,
    state.observation?.maxBytes??0,
    state.bootstrap?.cutoff??0,
  );
}
const hash=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
export const nativeFileIdentity=(s:fs.BigIntStats):NativeFileIdentity=>({dev:String(s.dev),ino:String(s.ino),birthtimeNs:String(s.birthtimeNs)});
const identity=nativeFileIdentity;
const same=(a:unknown,b:unknown)=>canonical(a)===canonical(b);
class SourceUnknown extends Error {}
class ReadBudget extends Error {}
function fail(code:string):never {throw new SourceUnknown(code);}
function anchorValid(a:NativeAnchor){return a&&Number.isSafeInteger(a.offset)&&a.offset>=0&&Number.isSafeInteger(a.bytes)&&a.bytes>0&&a.bytes<=4096&&/^[a-f0-9]{64}$/.test(a.sha256);}
/** One canonical History writer plus a small persisted source cursor; never an input queue. */
export class NativeIncremental {
 static initialize(repo:HistoryRepository){
  const definition=`CREATE TABLE harness_native_sources(id TEXT PRIMARY KEY,engine TEXT NOT NULL,profile TEXT NOT NULL,session_id TEXT NOT NULL,project_id TEXT NOT NULL,data TEXT NOT NULL)`;
  const existing=repo.db.prepare("SELECT sql FROM sqlite_master WHERE name='harness_native_sources'").get() as any;
  if(!existing)repo.db.exec(definition);
  else if(/UNIQUE\s*\(\s*engine\s*,\s*profile\s*,\s*session_id\s*\)/i.test(existing.sql))repo.transaction(()=>{
   // Retain every source ID/cursor. A physical successor is a distinct row;
   // the predecessor remains queryable for provenance and never gets reset.
   repo.db.exec('ALTER TABLE harness_native_sources RENAME TO harness_native_sources_v1');
   repo.db.exec(definition);repo.db.exec('INSERT INTO harness_native_sources SELECT * FROM harness_native_sources_v1');
   repo.db.exec('DROP TABLE harness_native_sources_v1');
  });
  repo.db.exec('CREATE INDEX IF NOT EXISTS harness_native_binding ON harness_native_sources(engine,profile,session_id)');
  installStorageReferenceRevision(repo.db);
 }
 private readonly roots:Record<string,string>;
 private readonly artifactRoot:string;
 constructor(readonly repo:HistoryRepository,config:{approvedRoots:Record<string,string>;artifactRoot:string}){
  // Resolve only the selected source. An unavailable unrelated registered root
  // must not prevent observation of every other source.
  this.roots=config.approvedRoots;
  this.artifactRoot=fs.existsSync(config.artifactRoot)?fs.realpathSync(config.artifactRoot):path.resolve(config.artifactRoot);
 }
 get(id:string):NativeSourceState|null {const row=this.repo.db.prepare('SELECT data FROM harness_native_sources WHERE id=?').get(id) as any;return row?JSON.parse(row.data):null;}
 private file(seed:Pick<NativeSourceSeed,'rootId'|'relativePath'>){
  const configured=this.roots[seed.rootId],root=configured?fs.realpathSync(configured):'';
  if(!root||typeof seed.relativePath!=='string'||!seed.relativePath||path.isAbsolute(seed.relativePath)||seed.relativePath.includes(':')||seed.relativePath.includes('\0')||seed.relativePath.split(/[\\/]/).some(p=>p==='..'))fail('untrusted_source_path');
  const result=path.resolve(root,seed.relativePath),relative=path.relative(root,result);
  if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))fail('source_outside_registered_root');
  let current=root;for(const part of relative.split(path.sep)){current=path.join(current,part);if(fs.lstatSync(current).isSymbolicLink())fail('linked_source_path');}
  if(!fs.statSync(result).isFile())fail('source_not_regular_file');return result;
 }
 private readExact(fd:number,start:number,length:number,track:{bytes:number;max:number;deadline:number}){
  if(track.bytes+length>track.max||performance.now()>track.deadline)throw new ReadBudget('bounded_read_budget');
  const bytes=Buffer.alloc(length);let offset=0;
  while(offset<length){if(performance.now()>track.deadline)throw new ReadBudget('bounded_read_deadline');
   const n=fs.readSync(fd,bytes,offset,Math.min(65536,length-offset),start+offset);if(!n)fail('source_short_read');offset+=n;track.bytes+=n;}
  return bytes;
 }
 private verifyAnchors(fd:number,cursor:NativeCursor,track:{bytes:number;max:number;deadline:number}){
  for(const a of [cursor.header,cursor.boundary])if(hash(this.readExact(fd,a.offset,a.bytes,track))!==a.sha256)fail('source_prefix_or_boundary_mismatch');
  if(this.readExact(fd,cursor.offset-1,1,track)[0]!==10)fail('cursor_not_at_complete_record_boundary');
 }
 /** Only trusted server-side initial-import code calls seed. HTTP receives only the persisted source ID. */
 seedTrustedSource(seed:NativeSourceSeed,proof?:{fileIdentity:NativeFileIdentity;bootstrap:NativeBootstrapState}){
  if(!seed.id||!seed.projectId||!['codex','claude'].includes(seed.identity?.engine)||!/^\.(codex|claude)(-[\w-]+)?$/.test(seed.identity.profile)||!/^[a-f0-9-]{36}$/i.test(seed.identity.sessionId))fail('invalid_native_identity');
  const cursor=seed.cursor;
  if(!cursor||!Number.isSafeInteger(cursor.offset)||cursor.offset<=0||!Number.isSafeInteger(cursor.nextOrdinal)||cursor.nextOrdinal<1||!anchorValid(cursor.header)||!anchorValid(cursor.boundary)||cursor.header.offset!==0||cursor.header.bytes>cursor.offset||cursor.boundary.offset+cursor.boundary.bytes!==cursor.offset)fail('invalid_snapshot_cursor');
  const seedHash=hash(canonical(seed)),existing=this.get(seed.id);
  if(existing){if(existing.seedHash!==seedHash)fail('source_slot_already_bound');return {status:'unchanged' as const,state:existing};}
  const record=this.repo.db.prepare('SELECT kind,metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(seed.snapshotArtifact.namespace,seed.snapshotArtifact.id) as any;
  const snapshot=record&&JSON.parse(record.metadata_json).nativeSnapshot;
  if(record?.kind!=='native_original'||!snapshot||snapshot.engine!==seed.identity.engine||snapshot.profile!==seed.identity.profile||snapshot.sessionId!==seed.identity.sessionId||snapshot.projectId!==seed.projectId||cursor.offset>snapshot.sourceBytes||!/^[a-f0-9]{64}$/.test(snapshot.sha256))fail('trusted_snapshot_evidence_missing');
  const namespace=seed.identity.namespace??nativeNamespace(seed.identity.engine,seed.identity.profile),conversation=this.repo.db.prepare('SELECT project_id FROM history_conversations WHERE namespace=? AND id=?').get(namespace,seed.identity.sessionId) as any;
  if(!conversation||conversation.project_id!==seed.projectId)fail('native_project_binding_mismatch');
  const file=this.file(seed),sourcePath=path.resolve(snapshot.sourcePath);
  if((process.platform==='win32'?file.toLowerCase():file)!==(process.platform==='win32'?sourcePath.toLowerCase():sourcePath))fail('snapshot_source_path_mismatch');
  const fd=fs.openSync(file,'r');try {
   const before=fs.fstatSync(fd,{bigint:true});if(before.size<BigInt(cursor.offset))fail('source_truncated');
   if(proof&&(!same(identity(before),proof.fileIdentity)||before.size<BigInt(proof.bootstrap.cutoff)))fail('source_changed_before_registration');
   this.verifyAnchors(fd,cursor,{bytes:0,max:16386,deadline:performance.now()+1000});
   if(!same(identity(before),identity(fs.statSync(file,{bigint:true}))))fail('source_replaced');
   const state:NativeSourceState={...seed,version:1,seedHash,fileIdentity:identity(before),revision:1,status:'ready',...(proof?{bootstrap:proof.bootstrap}:{})};
   this.repo.transaction(()=>{this.repo.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(seed.id,seed.identity.engine,seed.identity.profile,seed.identity.sessionId,seed.projectId,canonical(state));});
   return {status:'seeded' as const,state};
  }finally{fs.closeSync(fd);}
 }
 private unknown(state:NativeSourceState,code:string){
  return this.repo.transaction(()=>{const current=this.get(state.id);if(!current||current.revision!==state.revision)return {status:'conflict' as const,reason:'source_cursor_changed'};
   const next:NativeSourceState={...current,status:'unknown',revision:current.revision+1,unknown:{code,at:new Date().toISOString()}};
   this.repo.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical(next),state.id);
   return {status:'unknown' as const,reason:code,cursor:next.cursor,coverage:'unknown',automaticRetry:false};});
 }
 /** Filesystem observation is performed by the lifecycle observer, never GET. */
 observe(id:string){
  const state=this.get(id);if(!state||state.status==='unknown')return state;
  try{
   const stat=fs.statSync(this.file(state),{bigint:true});
   if(!same(identity(stat),state.fileIdentity)){this.unknown(state,'source_replaced');return this.get(id);}
   const highWater=observedMaxBytes(state);
   if(stat.size<BigInt(highWater)){this.unknown(state,'source_truncated');return this.get(id);}
   if(stat.size>BigInt(Number.MAX_SAFE_INTEGER)){this.unknown(state,'source_size_not_representable');return this.get(id);}
   const nextBytes=Number(stat.size),nextMax=Math.max(highWater,nextBytes);
   const observation:NativeSourceObservation={bytes:nextBytes,maxBytes:nextMax,mtimeNs:String(stat.mtimeNs),at:new Date().toISOString()};
   if(state.observation?.bytes===observation.bytes&&state.observation.mtimeNs===observation.mtimeNs&&(state.observation.maxBytes??state.observation.bytes)===nextMax)return state;
   const next={...state,observation,revision:state.revision+1};this.repo.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical(next),id);return next;
  }catch{this.unknown(state,'registered_source_unavailable');return this.get(id);}
 }
 private reason(id:string,reason?:string){
  const state=this.get(id);if(!state?.observation||state.observation.reason===reason)return;
  const observation={...state.observation};if(reason)observation.reason=reason;else delete observation.reason;
  this.repo.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical({...state,observation,revision:state.revision+1}),id);
 }
 noteResult(id:string,result:{status:string;reason?:string;hasMore?:boolean}){
  if(result.status==='partial'||result.status==='limited')this.reason(id,result.reason??result.status);
  else if(result.status==='unchanged'||result.status==='applied'&&!result.hasMore)this.reason(id);
 }
 /** Admit a sparse, complete-record tail without pretending the gap is read.
  * Prefix and tail use the same writer and byte identities after admission.
  * Existing imported IDs/ordinal positions are never rewritten. */
 refreshTail(id:string,options:{maxBytes?:number;maxRecords?:number;maxMillis?:number}={}){
  if(sqliteStorageWriterEnabled(this.repo.db))return {status:'limited' as const,reason:'canonical_archive_requires_contiguous_prefix'};
  let state=this.observe(id);if(!state||state.status==='unknown')return {status:'unknown' as const,reason:state?.unknown?.code??'source_not_registered'};
  const maxBytes=options.maxBytes??2*1024*1024,maxRecords=options.maxRecords??64,maxMillis=options.maxMillis??200;
  if(maxBytes<32768||maxBytes>16*1024*1024||maxRecords<1||maxRecords>1024||maxMillis<1||maxMillis>1000)throw Error('Invalid tail budget');
  if(!state.ordering){state={...state,ordering:'byte_after_prefix',revision:state.revision+1};this.repo.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical(state),id);}
  const end=state.observation!.bytes,last=state.ranges?.at(-1);
  if(end-state.cursor.offset<=maxBytes&&!last)return {status:'prefix_sufficient' as const};
  if(last?.end===end)return {status:'unchanged' as const};
  let fd:number|undefined;
  const deadline=performance.now()+maxMillis;
  try{
   const file=this.file(state);fd=fs.openSync(file,'r');
   const before=fs.fstatSync(fd,{bigint:true});if(!same(identity(before),state.fileIdentity)||before.size<BigInt(end))fail('source_changed_during_tail');
   this.verifyAnchors(fd,state.cursor,{bytes:0,max:16386,deadline});
   if(Number(before.size)>observedMaxBytes(state)){
    if(!same(identity(fs.statSync(file,{bigint:true})),state.fileIdentity))fail('source_changed_during_tail');
    const persisted=this.recordObservedHighWater(id,state.revision,before);
    if(!persisted)return {status:'conflict' as const};
    if(persisted.status==='unknown')return {status:'unknown' as const,reason:persisted.unknown!.code,coverage:'unknown'};
    state=persisted;
   }
   const continuing=!!last&&end-last.end<=maxBytes;
   if(continuing){const a=last!.boundary,b=Buffer.alloc(a.bytes);fs.readSync(fd,b,0,b.length,a.offset);if(hash(b)!==a.sha256)fail('source_tail_boundary_mismatch');}
   let start=continuing?last!.end:Math.max(state.cursor.offset,end-maxBytes);
   const bytes=Buffer.alloc(end-start);if(fs.readSync(fd,bytes,0,bytes.length,start)!==bytes.length)fail('source_short_read');
   let left=0;
   if(!continuing&&start>state.cursor.offset){const b=Buffer.alloc(1);fs.readSync(fd,b,0,1,start-1);if(b[0]!==10)left=bytes.indexOf(10)+1;if(!left&&b[0]!==10){this.reason(id,'tail_record_exceeds_budget');return {status:'partial' as const,reason:'tail_record_exceeds_budget'};}}
   const records:Array<{bytes:Buffer;offset:number;ordinal:null;byteIdentity:true}>=[];
   let at=left,lineEnd:number;
   while((lineEnd=bytes.indexOf(10,at))>=0){records.push({bytes:bytes.subarray(at,lineEnd),offset:start+at,ordinal:null,byteIdentity:true});at=lineEnd+1;}
   if(!records.length){this.reason(id,'last_line_incomplete');return {status:'partial' as const,reason:'last_line_incomplete'};}
   // First tail admission prioritizes the newest complete public window.
   // On append, advance from the already verified boundary without gaps.
   const accepted=continuing?records.slice(0,maxRecords):records.slice(-maxRecords),first=accepted[0].offset,tailEnd=accepted.at(-1)!.offset+accepted.at(-1)!.bytes.length+1;
   const retained=bytes.subarray(first-start,tailEnd-start),sha256=hash(retained),artifactFile=path.join(this.artifactRoot,sha256+'.jsonl');
   if(fs.existsSync(artifactFile)){if(hash(fs.readFileSync(artifactFile))!==sha256)fail('retained_artifact_conflict');}else fs.writeFileSync(artifactFile,retained,{flag:'wx'});
   const n=Math.min(4096,tailEnd-first),boundary:NativeAnchor={offset:tailEnd-n,bytes:n,sha256:hash(retained.subarray(-n))};
   const after=fs.fstatSync(fd,{bigint:true});if(!same(identity(after),state.fileIdentity)||!same(identity(fs.statSync(file,{bigint:true})),state.fileIdentity)||after.size<BigInt(Math.max(end,observedMaxBytes(state))))fail('source_changed_during_tail');
   if(Number(after.size)>observedMaxBytes(state)){
    const persisted=this.recordObservedHighWater(id,state.revision,after);
    if(!persisted)return {status:'conflict' as const};
    if(persisted.status==='unknown')return {status:'unknown' as const,reason:persisted.unknown!.code,coverage:'unknown'};
    state=persisted;
   }
   const artifact={namespace:'native:append-bytes:'+id+':'+first,id:sha256};
   const result=this.repo.transaction(()=>{
    if(this.get(id)?.revision!==state!.revision)return {status:'conflict' as const};
    this.repo.artifact(artifact,'native_original',{coverage:'retained_range',nativeAppend:{file:artifactFile,sha256,bytes:retained.length,sourceStartOffset:first,sourceEndOffset:tailEnd,bindingId:id,sourceIdentity:state!.fileIdentity,coverage:'retained_range',recordCount:accepted.length}});
    for(const record of accepted){if(performance.now()>deadline)throw new ReadBudget('bounded_tail_ingest_deadline');writeNativeRecord(this.repo,state!.identity,record,artifact,'range:'+sha256);}
    const ranges=[...(state!.ranges||[]),{start:first,end:tailEnd,boundary}].sort((a,b)=>a.start-b.start),merged:NativeRetainedRange[]=[];
    for(const range of ranges){const prev=merged.at(-1);if(prev&&range.start<=prev.end){if(range.end>prev.end){prev.end=range.end;prev.boundary=range.boundary;}}else merged.push({...range});}
    const observation={...state!.observation!};if(tailEnd<end)observation.reason=at<bytes.length?'last_line_incomplete':'tail_budget';else delete observation.reason;
    this.repo.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical({...state,ranges:merged,observation,revision:state!.revision+1}),id);
    return {status:'applied' as const,records:accepted.length,range:{start:first,end:tailEnd},hasMore:tailEnd<end};
   });return result;
  }catch(e){if(e instanceof ReadBudget||(e as any)?.code==='STORAGE_DEADLINE'){this.reason(id,(e as Error).message);return {status:'limited' as const,reason:(e as Error).message};}return this.unknown(state,e instanceof SourceUnknown?e.message:'invalid_or_unavailable_tail');}
  finally{if(fd!==undefined)fs.closeSync(fd);}
 }
 private recordObservedHighWater(id:string,expectedRev:number,stat:fs.BigIntStats):NativeSourceState|null {
  const size=Number(stat.size);
  if(!Number.isSafeInteger(size))return null;
  return this.repo.transaction(()=>{
   const current=this.get(id);
   if(!current)return null;
   if(current.status==='unknown')return current;
   if(current.revision!==expectedRev)return null;
   const highWater=observedMaxBytes(current);
   if(size<=highWater)return current;
   const observation:NativeSourceObservation={
    ...(current.observation??{}),
    bytes:Math.max(current.observation?.bytes??0,size),
    maxBytes:size,
    mtimeNs:String(stat.mtimeNs),
    at:new Date().toISOString(),
   };
   const next:NativeSourceState={...current,observation,revision:current.revision+1};
   this.repo.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical(next),id);
   return next;
  });
 }
 refresh(id:string,options:NativeAppendOptions={}){
  const initial=this.get(id);if(!initial)return {status:'unknown' as const,reason:'source_not_registered',coverage:'unknown'};
  let state:NativeSourceState=initial;
  if(state.status==='unknown')return {status:'unknown' as const,reason:state.unknown!.code,cursor:state.cursor,coverage:'unknown',automaticRetry:false};
  const maxBytes=options.maxBytes??524288,maxRecords=options.maxRecords??128,maxMillis=options.maxMillis??50;
  if(!Number.isSafeInteger(maxBytes)||maxBytes<32768||maxBytes>16777216||!Number.isSafeInteger(maxRecords)||maxRecords<1||maxRecords>1024||!Number.isFinite(maxMillis)||maxMillis<1||maxMillis>1000)throw Error('Invalid bounded native refresh budget');
  if(options.endOffset!==undefined&&(!Number.isSafeInteger(options.endOffset)||options.endOffset<state.cursor.offset))throw Error('Invalid captured native cutoff');
  const canonicalStorage=sqliteStorageWriterEnabled(this.repo.db),archive=canonicalStorage?nativeArchiveForSource(this.repo.db,id,state.generation||state.seedHash):null;
  if(canonicalStorage&&(!archive||archive.confirmedBytes!==state.cursor.offset||archive.sealed))return {status:'limited' as const,reason:'canonical_archive_prefix_not_prepared',cursor:state.cursor,hasMore:true};
  const pending=archive?pendingNativeArchiveAppend(this.repo.db,archive.archiveId,state.cursor.offset):null;
  if(pending&&pending.state!=='prepared')return {status:'limited' as const,reason:'canonical_archive_intent_requires_recovery',cursor:state.cursor,hasMore:true};
  const recordLimit=pending?Number(pending.source.recordCount):maxRecords;
  const track={bytes:0,max:maxBytes,deadline:performance.now()+maxMillis};let fd:number|undefined;
  try {
   const owner=this.repo.db.prepare('SELECT project_id FROM history_conversations WHERE namespace=? AND id=?')
    .get(state.identity.namespace??nativeNamespace(state.identity.engine,state.identity.profile),state.identity.sessionId) as any;
   if(!owner||owner.project_id!==state.projectId)fail('native_project_binding_mismatch');
   const file=this.file(state);fd=fs.openSync(file,'r');const before=fs.fstatSync(fd,{bigint:true});
   if(!same(identity(before),state.fileIdentity))fail('source_replaced');if(before.size<BigInt(observedMaxBytes(state)))fail('source_truncated');
   if(options.endOffset!==undefined&&before.size<BigInt(options.endOffset))fail('source_truncated_before_cutoff');
   if(before.size>BigInt(Number.MAX_SAFE_INTEGER))fail('source_size_not_representable');
   this.verifyAnchors(fd,state.cursor,track);
   // 115-V5-P1-01: Persist verified physical size growth BEFORE any partial/limited/budget return
   // without advancing the import cursor so subsequent truncation never loses the observed bound.
   if(Number(before.size)>observedMaxBytes(state)){
    if(!same(identity(fs.statSync(file,{bigint:true})),state.fileIdentity))fail('source_replaced');
    const persisted=this.recordObservedHighWater(id,state.revision,before);
    if(!persisted)return {status:'conflict' as const,reason:'source_cursor_changed'};
    if(persisted.status==='unknown')return {status:'unknown' as const,reason:persisted.unknown!.code,cursor:persisted.cursor,coverage:'unknown',automaticRetry:false};
    state=persisted;
   }
   const reserve=state.cursor.header.bytes+state.cursor.boundary.bytes+1;
   const endOffset=options.endOffset??Number(before.size);
   if(pending&&pending.bytes>maxBytes-track.bytes-reserve)return {status:'limited' as const,reason:'pending_append_requires_original_budget',cursor:state.cursor,hasMore:true};
   const available=pending?pending.bytes:Math.min(endOffset-state.cursor.offset,maxBytes-track.bytes-reserve);
   if(available<=0)return {status:'unchanged' as const,cursor:state.cursor,coverage:'observed_append',bytesRead:track.bytes};
   const pieces:Buffer[]=[],records:Array<{bytes:Buffer;offset:number;ordinal:number}>=[];let tail=Buffer.alloc(0),readOffset=state.cursor.offset,accepted=0;
   while(readOffset-state.cursor.offset<available&&records.length<recordLimit){
    const length=Math.min(65536,available-(readOffset-state.cursor.offset)),chunk=this.readExact(fd,readOffset,length,track);readOffset+=length;tail=Buffer.concat([tail,chunk]);
    let end:number;while(records.length<recordLimit&&(end=tail.indexOf(10))>=0){const complete=Buffer.from(tail.subarray(0,end+1));pieces.push(complete);
     records.push({bytes:complete.subarray(0,-1),offset:state.cursor.offset+accepted,ordinal:state.cursor.nextOrdinal+records.length});accepted+=complete.length;tail=tail.subarray(end+1);}
   }
   this.verifyAnchors(fd,state.cursor,track);
   const after=fs.fstatSync(fd,{bigint:true});if(!same(identity(fs.statSync(file,{bigint:true})),state.fileIdentity)||!same(identity(after),state.fileIdentity))fail('source_replaced');
   if(after.size<BigInt(Math.max(observedMaxBytes(state),options.endOffset??(state.cursor.offset+accepted))))fail('source_truncated_during_read');
   // 115-V6-P1-01: Persist verified growth observed by the second fstat BEFORE returning partial
   // OR invoking prepareNativeArchiveAppend (which may return limited when archive lock is busy).
   if(Number(after.size)>observedMaxBytes(state)){
    const persisted=this.recordObservedHighWater(id,state.revision,after);
    if(!persisted)return {status:'conflict' as const,reason:'source_cursor_changed'};
    if(persisted.status==='unknown')return {status:'unknown' as const,reason:persisted.unknown!.code,cursor:persisted.cursor,coverage:'unknown',automaticRetry:false};
    state=persisted;
   }
   if(!records.length)return {status:'partial' as const,reason:readOffset<endOffset?'record_exceeds_request_budget':'last_line_incomplete',cursor:state.cursor,coverage:'observed_append',bytesRead:track.bytes,hasMore:true};
   const bytes=Buffer.concat(pieces),sha256=hash(bytes),artifactFile=path.join(this.artifactRoot,sha256+'.jsonl');
   const sourceCut={id:state.id,seedHash:state.seedHash,generation:state.generation||state.seedHash,identity:state.identity,projectId:state.projectId,fileIdentity:state.fileIdentity,cursor:state.cursor,recordCount:records.length};
   const prepared=records.map(record=>prepareNativeRecord(this.repo,state.identity,{...record,byteIdentity:state.ordering==='byte_after_prefix'},{deferToV5Archive:!!archive}));
   const append=archive?prepareNativeArchiveAppend(this.repo.db,archive,sourceCut,bytes,Date.now()+Math.max(0,track.deadline-performance.now())):null;
   if(append?.alreadyCommitted)return {status:'conflict' as const,reason:'source_cursor_changed'};
   const storage=append?.ref;
   if(!storage){if(fs.existsSync(artifactFile)){if(fs.lstatSync(artifactFile).isSymbolicLink()||fs.statSync(artifactFile).size!==bytes.length||hash(fs.readFileSync(artifactFile))!==sha256)fail('retained_artifact_conflict');}else fs.writeFileSync(artifactFile,bytes,{flag:'wx'});}
   const nextOffset=state.cursor.offset+bytes.length,boundaryBytes=Math.min(4096,nextOffset),boundaryStart=nextOffset-boundaryBytes;
   // All of the new boundary is already observed in this batch, unless the batch is shorter than 4 KiB.
   const boundary=bytes.length>=boundaryBytes?bytes.subarray(bytes.length-boundaryBytes):Buffer.concat([this.readExact(fd,boundaryStart,boundaryBytes-bytes.length,track),bytes]);
   const nextCursor:NativeCursor={offset:nextOffset,nextOrdinal:state.cursor.nextOrdinal+records.length,header:state.cursor.header,boundary:{offset:boundaryStart,bytes:boundaryBytes,sha256:hash(boundary)}};
   const artifact:Ref={namespace:'native:append-bytes:'+id+':'+state.cursor.offset,id:sha256};
   return this.repo.transaction(()=>{
    const current=this.get(id);if(!current||current.revision!==state.revision||!same(current.cursor,state.cursor))return {status:'conflict' as const,reason:'source_cursor_changed'};
    this.repo.artifact(artifact,'native_original',{coverage:'observed_append',nativeAppend:{file:append?.ref.file??artifactFile,...(storage?{storage}:{}),sha256,bytes:bytes.length,sourceStartOffset:state.cursor.offset,sourceEndOffset:nextOffset,
     bindingId:id,sourceIdentity:state.fileIdentity,coverage:'observed_append',verification:'header_and_previous_boundary_only',anchors:{header:state.cursor.header,boundary:state.cursor.boundary},
     recordCount:records.length}});
    let messages=0,observations=0;
    for(const [index,record] of records.entries()){if(performance.now()>track.deadline)throw new ReadBudget('bounded_ingest_deadline');
     const result=writeNativeRecord(this.repo,state.identity,{...record,byteIdentity:state.ordering==='byte_after_prefix'},artifact,'append:'+sha256,prepared[index]);messages+=result.messages;observations+=result.observations;}
    if(performance.now()>track.deadline)throw new ReadBudget('bounded_ingest_deadline');
    const next:NativeSourceState={...state,cursor:nextCursor,ranges:state.ranges?.filter(r=>r.end>nextOffset),revision:state.revision+1};
    if(Number(after.size)>observedMaxBytes(next)){
     next.observation={...(state.observation??{}),bytes:Math.max(state.observation?.bytes??0,Number(after.size)),maxBytes:Number(after.size),mtimeNs:String(after.mtimeNs),at:new Date().toISOString()};
    }
    if(!next.ranges)delete next.ranges;
    if(state.bootstrap?.phase==='partial'&&nextOffset>=state.bootstrap.cutoff){
     next.bootstrap={...state.bootstrap,phase:'ready'};delete next.bootstrap.reason;delete next.bootstrap.partialTailBytes;
    }
    if(append)commitNativeArchiveAppend(this.repo.db,append);
    this.repo.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical(next),id);
    return {status:'applied' as const,records:records.length,messages,observations,artifact,cursor:nextCursor,bytesRead:track.bytes,retainedBytes:bytes.length,
     hasMore:endOffset>nextOffset,coverage:'observed_append',verification:'header_and_previous_boundary_only'};
   });
  }catch(e){if(e instanceof ReadBudget||(e as any)?.code==='STORAGE_DEADLINE')return {status:'limited' as const,reason:(e as Error).message,cursor:state.cursor,bytesRead:track.bytes,hasMore:true};
   if(canonicalStorage&&!(e instanceof SourceUnknown)&&!(e instanceof Error&&/Invalid native JSON|session binding mismatch/.test(e.message)))return {status:'limited' as const,reason:'archive_or_payload_publication_pending',cursor:state.cursor,hasMore:true};
   const reason=e instanceof SourceUnknown?e.message:e instanceof Error&&/Invalid native JSON|session binding mismatch/.test(e.message)?'invalid_native_record':'source_or_retention_unavailable';
   return this.unknown(state,reason);
  }finally{if(fd!==undefined)fs.closeSync(fd);}
 }
}
