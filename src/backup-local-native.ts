// Local backup only. Never used to switch a live account or resume an engine.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {createZstdDecompress} from 'node:zlib';
import {sameFileDev} from './native-archive-storage.ts';
import type {Conversation,Profile} from './types.ts';

const io=fs.promises,chunkBytes=1024*1024,headerBytes=128*1024;
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const stamp=(s:fs.BigIntStats)=>`${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const identity=(s:fs.BigIntStats)=>`${s.dev}:${s.ino}:${s.birthtimeNs}`;
const samePhysicalIdentity=(s:fs.BigIntStats,expected:{dev:string;ino:string;birthtimeNs:string})=>
  sameFileDev(s.dev,expected.dev)&&String(s.ino)===expected.ino&&String(s.birthtimeNs)===expected.birthtimeNs;
const headerResult=(bytes:Buffer,s:fs.BigIntStats)=>({row:JSON.parse(bytes.toString('utf8')),stamp:stamp(s),identity:identity(s),bytes:Number(s.size),headerSha256:createHash('sha256').update(bytes).digest('hex')});
type Header=ReturnType<typeof headerResult>;
export type NativeSnapshotSegment={offset:number;bytes:number;sha256:string};
export type NativeBackupRequirement={engine:string;profile:string;nativeId:string;file:string;bytes:number;fileIdentity:{dev:string;ino:string;birthtimeNs:string};anchors:{offset:number;bytes:number;sha256:string}[];snapshotIdentity?:{bytes:number;sha256:string};snapshotSegments?:NativeSnapshotSegment[];mutationProofRequired?:string;superseded?:boolean;allowRestoredIdentity?:boolean};
const SOURCE_MUTATION_UNKNOWN_CODES=new Set([
  'source_truncated',
  'source_truncated_before_cutoff',
  'source_truncated_during_read',
  'source_prefix_or_boundary_mismatch',
  'source_tail_boundary_mismatch',
  'source_changed_during_tail',
  'source_replaced',
  'cursor_not_at_complete_record_boundary',
]);
export type NativeBackupCapture={root:string;entries:Map<string,{file:string;nativeId:string;parent:string|null;header?:Header;proof:Awaited<ReturnType<typeof publish>>;destinationStamp:string;item:any;result:any}>;verifiedRequirements:Set<NativeBackupRequirement>};
export function createNativeBackupCapture(root:string):NativeBackupCapture {if(!path.isAbsolute(root))throw Error('Absolute native capture root required');return {root:path.resolve(root),entries:new Map(),verifiedRequirements:new Set()};}
export type NativeBackupOptions={deadline?:number;requirements?:NativeBackupRequirement[];capture?:NativeBackupCapture;signal?:AbortSignal};
const norm=(file:string)=>process.platform==='win32'?path.resolve(file).toLowerCase():path.resolve(file);
function check(deadline:number,signal?:AbortSignal){if(signal?.aborted)throw Object.assign(Error('Native backup acquisition aborted'),{code:'BACKUP_ABORTED'});if(!Number.isSafeInteger(deadline)||deadline<=0)throw Error('Finite native acquisition deadline required');if(Date.now()>=deadline)throw Error('Native backup acquisition deadline expired');}
async function readExact(fd:fs.promises.FileHandle,start:number,length:number,deadline:number,signal?:AbortSignal){const bytes=Buffer.alloc(length);let at=0;while(at<length){check(deadline,signal);const r=await fd.read(bytes,at,length-at,start+at);if(!r.bytesRead)throw Error('Native history truncated during backup');at+=r.bytesRead;}return bytes;}
async function prefixSource(file:string,fd:fs.promises.FileHandle,before:fs.BigIntStats){const current=await fd.stat({bigint:true}),named=await plain(file);for(const s of [current,named])if(identity(s)!==identity(before)||s.size<before.size||s.size===before.size&&stamp(s)!==stamp(before))throw Error('Native prefix source replaced, truncated or changed without append');return current;}

async function plain(file:string) {
  const s=await io.lstat(file,{bigint:true});
  if(!s.isFile()||s.isSymbolicLink())throw Error('Linked or non-regular local native file');
  if(s.size>BigInt(Number.MAX_SAFE_INTEGER))throw Error('Local native file exceeds safe offset range');
  return s;
}
const OBSERVED_APPEND_ONLY=new Set(['observed_append']);
const UNKNOWN_APPEND_COVERAGES=new Set(['observed_append','retained_range']);
function validAppendCoverage(outerCov:unknown,innerCov:unknown,allowed:ReadonlySet<string>):boolean {
  const hasOuter=outerCov!==undefined,hasInner=innerCov!==undefined;
  if(!hasOuter&&!hasInner)return false;
  if(hasOuter&&(typeof outerCov!=='string'||!allowed.has(outerCov)))return false;
  if(hasInner&&(typeof innerCov!=='string'||!allowed.has(innerCov)))return false;
  if(hasOuter&&hasInner&&outerCov!==innerCov)return false;
  return true;
}
function parseVerifiedAppendArtifact(
  row:{namespace:string;kind:string;metadata_json:string},
  appendPrefix:string,
  sourceId:string,
  physical:{dev:string;ino:string;birthtimeNs:string},
  allowedCoverages:ReadonlySet<string>,
):{offset:number;end:number;bytes:number;sha256:string}|null {
  if(row.kind!=='native_original'||!row.namespace.startsWith(appendPrefix))return null;
  const meta=JSON.parse(row.metadata_json);
  const a=meta?.nativeAppend;
  if(!a||a.bindingId!==sourceId)return null;
  if(!validAppendCoverage(meta.coverage,a.coverage,allowedCoverages))return null;
  const si=a.sourceIdentity;
  if(!si||!sameFileDev(si.dev,physical.dev)||String(si.ino)!==physical.ino||String(si.birthtimeNs)!==physical.birthtimeNs)return null;
  if(!Number.isSafeInteger(a.sourceStartOffset)||!Number.isSafeInteger(a.sourceEndOffset)||a.sourceStartOffset<0||a.sourceEndOffset<=a.sourceStartOffset)return null;
  const segBytes=a.sourceEndOffset-a.sourceStartOffset;
  if(a.bytes!==segBytes||!/^[a-f0-9]{64}$/.test(a.sha256))return null;
  if(a.storage&&(a.storage.logicalBytes!==segBytes||a.storage.logicalSha256!==a.sha256))return null;
  return {offset:a.sourceStartOffset,end:a.sourceEndOffset,bytes:segBytes,sha256:a.sha256};
}

function unknownSourceFullyCovered(
  db:any,
  r:any,
  file:string,
  physical:{dev:string;ino:string;birthtimeNs:string},
  requiredBytes:number,
  byId:Map<string,any>,
):boolean {
  const cursorOffset=Number.isSafeInteger(r.cursor?.offset)&&r.cursor.offset>=0?r.cursor.offset:0;
  const intervals:Array<[number,number]>=[];
  const gen=r.generation||r.seedHash;
  const hasArchives=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_native_archives'").get();
  if(r.id&&gen&&hasArchives) {
    const arch=db.prepare('SELECT confirmed_bytes FROM history_native_archives WHERE source_id=? AND generation=?').get(r.id,gen) as {confirmed_bytes?:number}|undefined;
    if(arch&&Number.isSafeInteger(arch.confirmed_bytes)&&arch.confirmed_bytes!>=0) {
      intervals.push([0,Math.min(cursorOffset,arch.confirmed_bytes!)]);
    }
  }
  const hasArtifacts=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_artifacts'").get();
  if(hasArtifacts&&r.snapshotArtifact) {
    const row=db.prepare('SELECT kind,metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(r.snapshotArtifact.namespace,r.snapshotArtifact.id);
    if(row) {
      const metadata=JSON.parse(row.metadata_json),s=metadata.nativeSnapshot;
      if(row.kind==='native_original'&&s?.engine===r.identity?.engine&&s?.profile===r.identity?.profile&&s?.sessionId===r.identity?.sessionId&&
        typeof s.sourcePath==='string'&&norm(s.sourcePath)===norm(file)&&Number.isSafeInteger(s.sourceBytes)&&s.sourceBytes>=0) {
        intervals.push([0,Math.min(cursorOffset,s.sourceBytes)]);
      }
    }
  }
  if(hasArtifacts&&typeof r.id==='string'&&r.id) {
    const appendPrefix=`native:append-bytes:${r.id}:`;
    const appendRows=db.prepare("SELECT namespace,kind,metadata_json FROM history_artifacts WHERE namespace>=? AND namespace<?").all(appendPrefix,appendPrefix+'\uffff') as Array<{namespace:string;kind:string;metadata_json:string}>;
    for(const row of appendRows) {
      const parsed=parseVerifiedAppendArtifact(row,appendPrefix,r.id,physical,UNKNOWN_APPEND_COVERAGES);
      if(!parsed)continue;
      intervals.push([parsed.offset,parsed.end]);
    }
  }
  // If a profile_switched predecessor transferred its confirmed archive to its successor,
  // credit ONLY the explicitly verified inherited prefix up to this predecessor's cursorOffset.
  if(hasArchives&&hasArtifacts&&r.supersededBy&&r.unknown?.code==='profile_switched') {
    let cur=r;
    const seen=new Set<string>([String(r.id||'')]);
    while(cur.supersededBy&&!seen.has(String(cur.supersededBy))) {
      const next=byId.get(String(cur.supersededBy));
      if(!next||!next.snapshotArtifact)break;
      seen.add(String(next.id||''));
      const snapRow=db.prepare('SELECT kind,metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(next.snapshotArtifact.namespace,next.snapshotArtifact.id);
      const snap=snapRow&&snapRow.kind==='native_original'?JSON.parse(snapRow.metadata_json)?.nativeSnapshot:null;
      if(!snap||snap.inheritedFromSourceId!==cur.id)break;
      const nextGen=next.generation||next.seedHash;
      if(next.id&&nextGen) {
        const nextArch=db.prepare('SELECT confirmed_bytes FROM history_native_archives WHERE source_id=? AND generation=?').get(next.id,nextGen) as {confirmed_bytes?:number}|undefined;
        if(nextArch&&Number.isSafeInteger(nextArch.confirmed_bytes)&&nextArch.confirmed_bytes!>=0) {
          intervals.push([0,Math.min(cursorOffset,nextArch.confirmed_bytes!)]);
        }
      }
      if(next.unknown?.code!=='profile_switched')break;
      cur=next;
    }
  }
  if(!intervals.length)return false;
  intervals.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  let coveredEnd=0;
  for(const [start,end] of intervals) {
    if(start>coveredEnd)break;
    if(end>coveredEnd)coveredEnd=end;
  }
  return coveredEnd>=requiredBytes;
}

/** Metadata from the exported SQLite snapshot only; no source filesystem reads. */
export function nativeBackupRequirements(db:any):NativeBackupRequirement[] {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_native_sources'").get())return [];
  // 115-V4-P1-01: Inspect EVERY generation, including rows with supersededBy set, so registering a
  // physical successor never drops an unarchived gap from its predecessor.
  const rows=db.prepare("SELECT data FROM harness_native_sources").all().map((r:any)=>JSON.parse(r.data));
  if(!rows.length)return [];
  const byId=new Map<string,any>(rows.map((r:any)=>[String(r.id||''),r]));
  const rootsRow=db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get();
  const roots=rootsRow?JSON.parse(rootsRow.value):null;if(roots?.version!==1||!roots.approvedRoots)throw Error('Snapshot native source roots missing');
  const out:NativeBackupRequirement[]=[];
  for(const r of rows.filter((x:any)=>!x.hostId||x.hostId.toLowerCase()===os.hostname().toLowerCase())) {
    const base=roots.approvedRoots[r.rootId],relative=r.relativePath;
    if(typeof base!=='string'||!path.isAbsolute(base)||typeof relative!=='string'||!relative||path.isAbsolute(relative)||relative.includes(':')||relative.includes('\0')||relative.split(/[\\/]/).includes('..'))throw Error('Snapshot native source path invalid');
    const offsets=[r.cursor?.offset,...(r.ranges??[]).map((x:any)=>x.end),r.observation?.bytes,r.observation?.maxBytes,r.bootstrap?.cutoff].filter(x=>x!==undefined);
    if(!offsets.length||offsets.some(x=>!Number.isSafeInteger(x)||x<0))throw Error('Snapshot native required byte bound invalid');
    const anchors=[r.cursor?.header,r.cursor?.boundary,...(r.ranges??[]).map((x:any)=>x.boundary)].filter(Boolean);
    if(anchors.some(a=>!Number.isSafeInteger(a.offset)||a.offset<0||!Number.isSafeInteger(a.bytes)||a.bytes<1||a.bytes>4096||!/^[a-f0-9]{64}$/.test(a.sha256)))throw Error('Snapshot native anchor invalid');
    const physical=r.fileIdentity;if(!physical||!['dev','ino','birthtimeNs'].every(k=>typeof physical[k]==='string'))throw Error('Snapshot native physical identity missing');
    const file=path.resolve(base,relative),bytes=Math.max(...offsets,...anchors.map(a=>a.offset+a.bytes));
    // A replaced/archived/superseded source latched to status='unknown' may skip asserting live
    // physical inode equality ONLY when 100% of its previously observed byte bound [0, bytes) is
    // already durably covered by canonical archives/artifacts for that exact generation (115-V2/V4-P1-01).
    if(r.status==='unknown'&&unknownSourceFullyCovered(db,r,file,physical,bytes,byId))continue;
    // Exact retained logical bytes may prove a missing raw representation.
    // Its physical identity remains the old raw identity, never the zstd identity.
    let snapshotIdentity:NativeBackupRequirement['snapshotIdentity'];
    let snapshotSegments:NativeBackupRequirement['snapshotSegments'];
    if(r.snapshotArtifact&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_artifacts'").get()) {
      const row=db.prepare('SELECT kind,metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(r.snapshotArtifact.namespace,r.snapshotArtifact.id);
      if(row) {
        const metadata=JSON.parse(row.metadata_json),s=metadata.nativeSnapshot,storage=s?.storage;
        const validBaseSnapshot=
          row.kind==='native_original'&&
          (metadata.coverage==='exact_copied_file'||metadata.coverage==='confirmed_archive_prefix')&&
          s?.engine===r.identity.engine&&
          s?.profile===r.identity.profile&&
          s?.sessionId===r.identity.sessionId&&
          typeof s.sourcePath==='string'&&
          norm(s.sourcePath)===norm(file)&&
          Number.isSafeInteger(s.sourceBytes)&&
          s.sourceBytes>0&&
          /^[a-f0-9]{64}$/.test(s.sha256)&&
          (!storage||(storage.logicalBytes===s.sourceBytes&&storage.logicalSha256===s.sha256));
        if(validBaseSnapshot&&metadata.coverage==='exact_copied_file'&&s.sourceBytes>=bytes) {
          snapshotIdentity={bytes:s.sourceBytes,sha256:s.sha256};
        } else if(validBaseSnapshot) {
          // Build a strictly gap-free, contiguous SHA-256 segment chain from [0, s.sourceBytes)
          // plus verified `native:append-bytes:<sourceId>:*` slices covering at least [0, bytes).
          // Allows Codex sessions compressed to `.jsonl.zst` after growing beyond their initial
          // snapshotArtifact (or bootstrapped via v5 `confirmed_archive_prefix`) to be verified
          // cryptographically across every single byte without touching the filesystem here.
          const chain:NativeSnapshotSegment[]=[{offset:0,bytes:s.sourceBytes,sha256:s.sha256}];
          let covered=s.sourceBytes;
          if(covered<bytes&&typeof r.id==='string'&&r.id) {
            const appendPrefix=`native:append-bytes:${r.id}:`;
            const appendRows=db.prepare('SELECT namespace,kind,metadata_json FROM history_artifacts WHERE namespace>=? AND namespace<?').all(appendPrefix,appendPrefix+'\uffff') as Array<{namespace:string;kind:string;metadata_json:string}>;
            const candidates:Array<{offset:number;end:number;bytes:number;sha256:string}>=[];
            for(const aRow of appendRows) {
              const parsed=parseVerifiedAppendArtifact(aRow,appendPrefix,r.id,physical,OBSERVED_APPEND_ONLY);
              if(parsed)candidates.push(parsed);
            }
            // Support contiguous OR overlapping append slices (e.g. when the initial snapshot ended
            // mid-JSONL-line so snapshot.sourceBytes > cursor.offset and the first observed_append
            // starts at cursor.offset < snapshot.sourceBytes). Every selected segment's full SHA-256
            // over [offset, offset+bytes) is verified independently.
            candidates.sort((x,y)=>x.offset-y.offset||y.end-x.end);
            let idx=0;
            while(covered<bytes) {
              let best:{offset:number;end:number;bytes:number;sha256:string}|null=null;
              while(idx<candidates.length&&candidates[idx].offset<=covered) {
                const cand=candidates[idx++];
                if(cand.end>covered&&(!best||cand.end>best.end))best=cand;
              }
              if(!best)break;
              chain.push({offset:best.offset,bytes:best.bytes,sha256:best.sha256});
              covered=best.end;
            }
          }
          if(covered>=bytes) {
            snapshotSegments=chain;
          }
        }
      }
    }
    const superseded=Boolean(r.supersededBy);
    const mutationProofRequired=r.status==='unknown'&&SOURCE_MUTATION_UNKNOWN_CODES.has(String(r.unknown?.code||''))
      ?String(r.unknown.code)
      :superseded
        ?String(r.unknown?.code||'superseded_source')
        :undefined;
    const allowRestoredIdentity=r.identity.engine==='codex'&&r.status==='ready'&&!superseded&&!mutationProofRequired;
    out.push({engine:r.identity.engine,profile:r.identity.profile,nativeId:r.identity.sessionId,file,bytes,fileIdentity:physical,anchors,...(snapshotIdentity?{snapshotIdentity}:{}),...(snapshotSegments?{snapshotSegments}:{}),...(mutationProofRequired?{mutationProofRequired}:{}),...(superseded?{superseded}:{}),...(allowRestoredIdentity?{allowRestoredIdentity:true}:{})});
  }
  return out;
}
async function verifyFullRangeProof(
  fd:fs.promises.FileHandle,
  before:fs.BigIntStats,
  r:NativeBackupRequirement,
  deadline:number,
  reasonLabel:string,
  signal?:AbortSignal,
):Promise<number|null>{
  const minBytes=Math.max(r.bytes,...r.anchors.map(a=>a.offset+a.bytes));
  if(r.snapshotIdentity){
    if(!Number.isSafeInteger(r.snapshotIdentity.bytes)||r.snapshotIdentity.bytes<minBytes||!/^[a-f0-9]{64}$/.test(r.snapshotIdentity.sha256)){
      return null;
    }
    if(before.size<BigInt(r.snapshotIdentity.bytes)){
      throw Error(`Native snapshot-required ${reasonLabel} source size smaller than verified digest (${r.engine}/${r.profile}/${r.nativeId}: size ${before.size}<${r.snapshotIdentity.bytes})`);
    }
    const actualDigest=await hashHandle(fd,r.snapshotIdentity.bytes,Buffer.alloc(chunkBytes),deadline,signal);
    if(actualDigest!==r.snapshotIdentity.sha256){
      throw Error(`Native snapshot-required ${reasonLabel} source full-range digest differs (${r.engine}/${r.profile}/${r.nativeId})`);
    }
    return r.snapshotIdentity.bytes;
  }
  if(r.snapshotSegments&&r.snapshotSegments.length>0){
    const coveredBytes=validateSnapshotSegments(r.snapshotSegments,minBytes);
    if(coveredBytes===null)return null;
    if(before.size<BigInt(coveredBytes)){
      throw Error(`Native snapshot-required ${reasonLabel} source size smaller than verified digest (${r.engine}/${r.profile}/${r.nativeId}: size ${before.size}<${coveredBytes})`);
    }
    const buf=Buffer.alloc(chunkBytes);
    for(const seg of r.snapshotSegments){
      const segHash=createHash('sha256');
      let remaining=seg.bytes,pos=seg.offset;
      while(remaining>0){
        check(deadline,signal);
        const {bytesRead}=await fd.read(buf,0,Math.min(buf.length,remaining),pos);
        if(!bytesRead)throw Error('Native history truncated during backup');
        segHash.update(buf.subarray(0,bytesRead));
        pos+=bytesRead;remaining-=bytesRead;
      }
      if(segHash.digest('hex')!==seg.sha256){
        throw Error(`Native snapshot-required ${reasonLabel} source full-range digest differs (${r.engine}/${r.profile}/${r.nativeId})`);
      }
    }
    return coveredBytes;
  }
  return null;
}
async function requiredPrefix(fd:fs.promises.FileHandle,before:fs.BigIntStats,requirements:NativeBackupRequirement[],deadline:number,signal?:AbortSignal){
  for(const r of requirements){
    check(deadline,signal);
    if(before.size<BigInt(r.bytes)){
      throw Error(`Native snapshot-required source identity/bytes differ (${r.engine}/${r.profile}/${r.nativeId}: size ${before.size}<${r.bytes})`);
    }
    const identityChanged=!samePhysicalIdentity(before,r.fileIdentity);
    let restoredVerified=false;
    if(identityChanged){
      // When a Codex transcript was compressed to .jsonl.zst (Part B hygiene) and later
      // transparently restored to a fresh .jsonl inode by prepareCodexNativeFile() on resume,
      // the physical inode/birthtimeNs changes while every logical prefix byte stays identical.
      // Allow this ONLY for non-mutated Codex sources backed by a complete cryptographic
      // full-range SHA-256 proof (snapshotIdentity or gap-free snapshotSegments), matching
      // decodedIdentity()'s security bar for .jsonl.zst.
      const canVerifyRestored=Boolean(r.allowRestoredIdentity)&&r.engine==='codex'&&!r.mutationProofRequired&&!r.superseded;
      if(!canVerifyRestored){
        throw Error(`Native snapshot-required source identity/bytes differ (${r.engine}/${r.profile}/${r.nativeId}: identity ${identity(before)}!==${r.fileIdentity.dev}:${r.fileIdentity.ino}:${r.fileIdentity.birthtimeNs})`);
      }
      const verifiedBytes=await verifyFullRangeProof(fd,before,r,deadline,'restored',signal);
      if(verifiedBytes===null){
        throw Error(`Native snapshot-required source identity/bytes differ (${r.engine}/${r.profile}/${r.nativeId}: identity ${identity(before)}!==${r.fileIdentity.dev}:${r.fileIdentity.ino}:${r.fileIdentity.birthtimeNs})`);
      }
      if(before.size>BigInt(verifiedBytes)&&verifiedBytes>0&&(await readExact(fd,verifiedBytes-1,1,deadline,signal))[0]!==10){
        throw Error(`Native snapshot-required restored source prefix boundary is not LF (${r.engine}/${r.profile}/${r.nativeId})`);
      }
      restoredVerified=true;
    }
    for(const a of r.anchors)if(createHash('sha256').update(await readExact(fd,a.offset,a.bytes,deadline,signal)).digest('hex')!==a.sha256){
      throw Error(`Native snapshot-required prefix anchor differs (${r.engine}/${r.profile}/${r.nativeId} at ${a.offset}+${a.bytes})`);
    }
    if(r.mutationProofRequired&&!restoredVerified){
      // 115-V3-P1-01: After confirmed truncation/mutation, matching inode + size + partial header
      // anchors does NOT prove bytes beyond the last anchor survived intact. Require either full
      // archive coverage (filtered above) or a verified pre-mutation full-range SHA-256 digest
      // (single exact snapshot or contiguous append-segment SHA-256 chain).
      const verifiedBytes=await verifyFullRangeProof(fd,before,r,deadline,'mutated',signal);
      if(verifiedBytes===null){
        throw Error(`Native snapshot-required source unrecoverable after ${r.mutationProofRequired} (${r.engine}/${r.profile}/${r.nativeId}: observed ${r.bytes} bytes lack full archive or pre-mutation digest)`);
      }
    }
  }
}
async function captureBoundary(file:string,fd:fs.promises.FileHandle,initial:fs.BigIntStats,deadline:number,signal?:AbortSignal){
  let observed=initial,offset=Number(initial.size);
  if(offset>0&&(await readExact(fd,offset-1,1,deadline,signal))[0]===10)return observed;
  // Include every already observed byte. Never trim an incomplete tail.
  for(;;){check(deadline,signal);const next=await prefixSource(file,fd,observed);if(next.size>BigInt(offset)){
    const bytes=await readExact(fd,offset,Math.min(chunkBytes,Number(next.size)-offset),deadline,signal),end=bytes.indexOf(10);
    if(end>=0)return {stat:next,bytes:offset+end+1};offset+=bytes.length;
  }observed=next;await new Promise(resolve=>setTimeout(resolve,Math.min(20,Math.max(1,deadline-Date.now()))));}
}
async function exists(file:string) {
  try{await io.lstat(file);return true;}catch(error:any){if(error.code==='ENOENT')return false;throw error;}
}
function isOutsideRoot(root:string,file:string):boolean {
  const rel=path.relative(norm(root),norm(file));
  return rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel);
}
async function assertMissingViaLstat(file:string,label:string):Promise<void> {
  try{await io.lstat(file);}catch(error:any){if(error?.code==='ENOENT')return;throw error;}
  throw Error(label);
}
async function verifyRelocatedExternalEquivalents(
  dest:string,
  expectedDestinationStamp:string,
  relocated:NativeBackupRequirement[],
  deadline:number,
  signal?:AbortSignal,
):Promise<void> {
  if(!relocated.length)return;
  for(const r of relocated){
    check(deadline,signal);
    await assertMissingViaLstat(r.file,'Snapshot-required external raw representation still exists');
    await assertMissingViaLstat(r.file+'.zst','Snapshot-required external compressed representation still exists');
  }
  const destBefore=await plain(dest);
  if(stamp(destBefore)!==expectedDestinationStamp)throw Error('Sealed native destination changed');
  const fd=await io.open(dest,'r');
  try{
    for(const r of relocated){
      check(deadline,signal);
      if(destBefore.size<BigInt(r.bytes)){
        throw Error(`Native snapshot-required relocated source size smaller than required bytes (${r.engine}/${r.profile}/${r.nativeId}: size ${destBefore.size}<${r.bytes})`);
      }
      // Verify full cryptographic range unconditionally regardless of inode equality.
      const verifiedBytes=await verifyFullRangeProof(fd,destBefore,r,deadline,'relocated',signal);
      if(verifiedBytes===null){
        throw Error(`Snapshot-required relocated representation lacks complete identity proof (${r.engine}/${r.profile}/${r.nativeId})`);
      }
      if(destBefore.size>BigInt(verifiedBytes)&&verifiedBytes>0&&(await readExact(fd,verifiedBytes-1,1,deadline,signal))[0]!==10){
        throw Error(`Native snapshot-required relocated source prefix boundary is not LF (${r.engine}/${r.profile}/${r.nativeId})`);
      }
      for(const a of r.anchors){
        if(createHash('sha256').update(await readExact(fd,a.offset,a.bytes,deadline,signal)).digest('hex')!==a.sha256){
          throw Error(`Native snapshot-required relocated prefix anchor differs (${r.engine}/${r.profile}/${r.nativeId} at ${a.offset}+${a.bytes})`);
        }
      }
    }
  }finally{await fd.close();}
  if(stamp(await plain(dest))!==expectedDestinationStamp)throw Error('Native destination changed during relocated verification');
}
async function walk(root:string,strictLinks=false,deadline=Date.now()+65000,signal?:AbortSignal):Promise<string[]> {
  check(deadline,signal);
  if(!await exists(root))return [];
  const s=await io.lstat(root);if(!s.isDirectory()||s.isSymbolicLink())throw Error('Linked local native directory');
  const out:string[]=[];
  for(const d of await io.readdir(root,{withFileTypes:true})) {
    check(deadline,signal);
    if(d.isSymbolicLink()){if(strictLinks)throw Error('Linked native sidecar requires explicit recovery');continue;}
    const file=path.join(root,d.name);
    if(d.isDirectory())out.push(...await walk(file,strictLinks,deadline,signal));
    else if(d.isFile())out.push(file);
    else throw Error('Non-regular local native member');
  }
  return out;
}
function relativeFile(root:string,file:string) {
  const relative=path.relative(path.resolve(root),path.resolve(file));
  if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('Invalid native path');
  return relative;
}
async function head(file:string,deadline=Date.now()+65000,signal?:AbortSignal) {
  check(deadline,signal);
  const before=await plain(file),fd=await io.open(file,'r');
  try{
    if(file.endsWith('.jsonl'))await prefixSource(file,fd,before);else if(stamp(await fd.stat({bigint:true}))!==stamp(before))throw Error('Native history changed before header');
    if(file.endsWith('.jsonl.zst')) {
      const input=fd.createReadStream({autoClose:false}),decoded=input.pipe(createZstdDecompress());
      let prefix=Buffer.alloc(0);
      input.on('error',error=>decoded.destroy(error));
      const onAbort=()=>decoded.destroy(Object.assign(Error('Native backup acquisition aborted'),{code:'BACKUP_ABORTED'}));
      if(signal){
        if(signal.aborted){decoded.destroy();input.destroy();check(deadline,signal);}
        signal.addEventListener('abort',onAbort,{once:true});
      }
      try {
        for await(const part of decoded) {
          check(deadline,signal);const chunk=Buffer.from(part),end=chunk.indexOf(10),take=end<0?chunk.length:end;
          if(prefix.length+take>headerBytes)throw Error('Native header incomplete or oversized');
          prefix=Buffer.concat([prefix,chunk.subarray(0,take)]);
          if(end>=0) {
            if(stamp(await fd.stat({bigint:true}))!==stamp(before)||stamp(await plain(file))!==stamp(before))throw Error('Native history changed during header');
            return headerResult(prefix,before);
          }
        }
        throw Error('Native header incomplete or oversized');
      }finally{signal?.removeEventListener('abort',onAbort);decoded.destroy();input.destroy();}
    }
    const buffer=Buffer.alloc(Math.min(headerBytes,Number(before.size)));
    const {bytesRead}=await fd.read(buffer,0,buffer.length,0),end=buffer.subarray(0,bytesRead).indexOf(10);
    if(end<0)throw Error('Native header incomplete or oversized');
    await prefixSource(file,fd,before);
    if(!(await readExact(fd,0,end+1,deadline,signal)).equals(buffer.subarray(0,end+1)))throw Error('Native header changed during discovery');
    await prefixSource(file,fd,before);check(deadline,signal);
    return headerResult(buffer.subarray(0,end),before);
  }finally{await fd.close();}
}
async function hashHandle(fd:fs.promises.FileHandle,size:number,buffer:Buffer,deadline=Date.now()+65000,signal?:AbortSignal) {
  const hash=createHash('sha256');
  for(let offset=0;offset<size;) {
    check(deadline,signal);
    const {bytesRead}=await fd.read(buffer,0,Math.min(buffer.length,size-offset),offset);
    if(!bytesRead)throw Error('Native history truncated during backup');
    hash.update(buffer.subarray(0,bytesRead));offset+=bytesRead;
  }
  return hash.digest('hex');
}

/** Exact captured prefix: source copy/hash, source prefix hash, destination hash. */
async function publish(file:string,destination:string,expected?:Header,options:NativeBackupOptions={},prefix=false) {
  const deadline=options.deadline??Date.now()+65000,signal=options.signal;check(deadline,signal);
  const initial=await plain(file),source=await io.open(file,'r'),buffer=Buffer.alloc(chunkBytes),hash=createHash('sha256');
  const temp=destination+'.workspace-backup-'+randomUUID();let target:fs.promises.FileHandle|undefined,created=false,primary:unknown;
  try{
    const required=(options.requirements??[]).filter(r=>norm(r.file)===norm(file));
    await requiredPrefix(source,initial,required,deadline,signal);
    if(expected){if(prefix){if(identity(initial)!==expected.identity||initial.size<BigInt(expected.bytes))throw Error('Native history replaced/truncated after discovery');const current=await head(file,deadline,signal);if(current.identity!==expected.identity||current.headerSha256!==expected.headerSha256)throw Error('Native header changed after discovery');}else if(stamp(initial)!==expected.stamp)throw Error('Native history changed after discovery');}
    let before=initial,size=Number(initial.size);
    if(prefix){const boundary=await captureBoundary(file,source,initial,deadline,signal);if('stat' in boundary){before=boundary.stat;size=boundary.bytes;}else before=boundary;await prefixSource(file,source,before);}
    else if(stamp(await source.stat({bigint:true}))!==stamp(before))throw Error('Native history changed before backup');
    if(size<Number(initial.size)||required.some(r=>size<r.bytes))throw Error('Native prefix omits observed/required bytes');
    await io.mkdir(path.dirname(destination),{recursive:true});if(await exists(destination))await plain(destination);
    target=await io.open(temp,'wx');created=true;
    for(let offset=0;offset<size;){check(deadline,signal);const {bytesRead}=await source.read(buffer,0,Math.min(buffer.length,size-offset),offset);if(!bytesRead)throw Error('Native history truncated during backup');hash.update(buffer.subarray(0,bytesRead));for(let written=0;written<bytesRead;){check(deadline,signal);const v=await target.write(buffer,written,bytesRead-written,offset+written);if(!v.bytesWritten)throw Error('Native history copy made no progress');written+=v.bytesWritten;}offset+=bytesRead;}
    const sha256=hash.digest('hex');
    const unchanged=async()=>{check(deadline,signal);if(prefix)return prefixSource(file,source,before);if(stamp(await source.stat({bigint:true}))!==stamp(before)||stamp(await plain(file))!==stamp(before))throw Error('Native history is still being written');return before;};
    await unchanged();if(await hashHandle(source,size,buffer,deadline,signal)!==sha256)throw Error('Native captured prefix changed during backup');const verified=await unchanged();
    await target.sync();await target.close();target=undefined;
    const copied=await io.open(temp,'r');try{if((await copied.stat()).size!==size||await hashHandle(copied,size,buffer,deadline,signal)!==sha256)throw Error('Native history copy failed verification');}finally{await copied.close();}
    const observed=await unchanged();await requiredPrefix(source,before,required,deadline,signal);check(deadline,signal);await io.rename(temp,destination);created=false;
    return {sha256,bytes:size,sourceStamp:stamp(initial),validationStamp:stamp(verified),identity:identity(initial),minimumObservedBytes:Number(observed.size),...(prefix?{snapshotMode:'stable-jsonl-prefix' as const,capturedBytes:size,sourceInitialBytes:Number(initial.size),sourceObservedFinalBytes:Number(observed.size)}:{snapshotMode:'exact-stable-file' as const})};
  }catch(error){primary=error;throw error;}finally{
    const cleanup:unknown[]=[];
    for(const close of [()=>target?.close(),()=>source.close(),()=>created?io.unlink(temp):undefined])try{await close();}catch(error){cleanup.push(error);}
    if(cleanup.length){if(primary&&typeof primary==='object'){try{Object.defineProperty(primary,'cleanupErrors',{value:cleanup,enumerable:true});}catch{}}else throw cleanup[0];}
  }
}
async function recheckCapture(file:string,proof:Awaited<ReturnType<typeof publish>>,deadline:number,signal?:AbortSignal){
  check(deadline,signal);const current=await plain(file);
  if(proof.snapshotMode!=='stable-jsonl-prefix'){if(stamp(current)!==proof.sourceStamp)throw Error('Native history changed before backup acceptance');return;}
  if(identity(current)!==proof.identity||current.size<BigInt(proof.minimumObservedBytes))throw Error('Native captured source replaced/truncated before acceptance');
  if(stamp(current)===proof.validationStamp)return;
  const fd=await io.open(file,'r');try{await prefixSource(file,fd,current);if(await hashHandle(fd,proof.bytes,Buffer.alloc(chunkBytes),deadline,signal)!==proof.sha256)throw Error('Native captured prefix rewritten before acceptance');await prefixSource(file,fd,current);}finally{await fd.close();}
}

function validateSnapshotSegments(segments:NativeSnapshotSegment[]|undefined,minBytes:number):number|null {
  if(!Array.isArray(segments)||segments.length===0)return null;
  let covered=0,prevOffset=0;
  for(let i=0;i<segments.length;i++){
    const seg=segments[i];
    if(!seg||!Number.isSafeInteger(seg.offset)||seg.offset<0||!Number.isSafeInteger(seg.bytes)||seg.bytes<=0||!/^[a-f0-9]{64}$/.test(seg.sha256)){
      return null;
    }
    if(i===0){
      if(seg.offset!==0)return null;
    }else if(seg.offset<prevOffset||seg.offset>covered){
      return null;
    }
    const end=seg.offset+seg.bytes;
    if(!Number.isSafeInteger(end)||end<=covered)return null;
    covered=end;
    prevOffset=seg.offset;
  }
  return covered>=minBytes?covered:null;
}

async function decodedIdentity(file:string,deadline=Date.now()+65000,requirements:NativeBackupRequirement[]=[],signal?:AbortSignal) {
  check(deadline,signal);
  type ExactProof={kind:'exact';expected:{bytes:number;sha256:string};anchors:{offset:number;bytes:number;sha256:string;hash:ReturnType<typeof createHash>}[]};
  type ActiveSeg={offset:number;end:number;sha256:string;hash:ReturnType<typeof createHash>};
  type SegmentProof={kind:'segments';coveredBytes:number;segments:NativeSnapshotSegment[];segIdx:number;activeSegs:ActiveSeg[];segFailed:boolean;anchors:{offset:number;bytes:number;sha256:string;hash:ReturnType<typeof createHash>}[]};
  const proofs:(ExactProof|SegmentProof)[]=requirements.map(r=>{
    const minBytes=Math.max(r.bytes,...r.anchors.map(a=>a.offset+a.bytes));
    const anchors=r.anchors.map(a=>({...a,hash:createHash('sha256')}));
    const expected=r.snapshotIdentity;
    if(expected){
      if(!Number.isSafeInteger(expected.bytes)||expected.bytes<minBytes||!/^[a-f0-9]{64}$/.test(expected.sha256))throw Error('Snapshot-required decoded representation lacks complete identity proof');
      return {kind:'exact',expected,anchors};
    }
    const coveredBytes=validateSnapshotSegments(r.snapshotSegments,minBytes);
    if(coveredBytes!==null){
      return {kind:'segments',coveredBytes,segments:r.snapshotSegments!,segIdx:0,activeSegs:[],segFailed:false,anchors};
    }
    throw Error('Snapshot-required decoded representation lacks complete identity proof');
  });
  const input=fs.createReadStream(file),decoded=input.pipe(createZstdDecompress());
  input.on('error',error=>decoded.destroy(error));
  const onAbort=()=>decoded.destroy(Object.assign(Error('Native backup acquisition aborted'),{code:'BACKUP_ABORTED'}));
  if(signal){
    if(signal.aborted){decoded.destroy();input.destroy();check(deadline,signal);}
    signal.addEventListener('abort',onAbort,{once:true});
  }
  const hash=createHash('sha256');let bytes=0,lastByte=-1;
  try {
    for await(const chunk of decoded) {
      check(deadline,signal);const start=bytes;bytes+=chunk.length;if(!Number.isSafeInteger(bytes))throw Error('Decoded native exceeds safe byte range');
      if(chunk.length>0)lastByte=chunk[chunk.length-1];
      hash.update(chunk);
      for(const proof of proofs){
        for(const a of proof.anchors){const lo=Math.max(start,a.offset),hi=Math.min(bytes,a.offset+a.bytes);if(lo<hi)a.hash.update(chunk.subarray(lo-start,hi-start));}
        if(proof.kind==='segments'&&!proof.segFailed){
          while(proof.segIdx<proof.segments.length&&proof.segments[proof.segIdx].offset<bytes){
            const seg=proof.segments[proof.segIdx++];
            proof.activeSegs.push({offset:seg.offset,end:seg.offset+seg.bytes,sha256:seg.sha256,hash:createHash('sha256')});
          }
          for(let i=proof.activeSegs.length-1;i>=0;i--){
            const aSeg=proof.activeSegs[i];
            const lo=Math.max(start,aSeg.offset),hi=Math.min(bytes,aSeg.end);
            if(lo<hi)aSeg.hash.update(chunk.subarray(lo-start,hi-start));
            if(hi===aSeg.end){
              if(aSeg.hash.digest('hex')!==aSeg.sha256)proof.segFailed=true;
              proof.activeSegs.splice(i,1);
            }
          }
        }
      }
    }
    check(deadline,signal);const decodedSha256=hash.digest('hex');
    for(const proof of proofs){
      if(proof.anchors.some(a=>a.hash.digest('hex')!==a.sha256))throw Error('Snapshot-required decoded identity/anchor differs');
      if(proof.kind==='exact'){
        if(bytes!==proof.expected.bytes||decodedSha256!==proof.expected.sha256)throw Error('Snapshot-required decoded identity/anchor differs');
      }else{
        if(proof.segFailed||proof.segIdx!==proof.segments.length||proof.activeSegs.length>0||bytes<proof.coveredBytes||(bytes>proof.coveredBytes&&lastByte!==10)){
          throw Error('Snapshot-required decoded identity/anchor differs');
        }
      }
    }
    return {decodedSha256,decodedBytes:bytes};
  }finally{
    signal?.removeEventListener('abort',onAbort);
    decoded.destroy();input.destroy();
  }
}

export async function backupLocalNative(c:Conversation,source:Profile,target:Profile,work:string,options:NativeBackupOptions={}) {
  const deadline=options.deadline??Date.now()+65000,signal=options.signal,capture=options.capture??createNativeBackupCapture(target.path);options={...options,deadline,capture};check(deadline,signal);
  if(source.engine!==target.engine||source.engine!==c.engine)throw Error('Cross-engine transfer is forbidden');
  if(!c.nativeId||!uuid.test(c.nativeId))throw Error('Invalid native session ID');
  const base=path.join(source.path,source.engine==='codex'?'sessions':'projects');
  const inventory=(await walk(base,false,deadline,signal)).filter(file=>file.endsWith('.jsonl')||(source.engine==='codex'&&file.endsWith('.jsonl.zst'))).sort();
  const matches=inventory.filter(file=>source.engine==='codex'?path.basename(file).replace(/\.zst$/,'').endsWith('-'+c.nativeId+'.jsonl'):path.basename(file)===c.nativeId+'.jsonl');
  if(!matches.length||(source.engine==='claude'&&matches.length!==1))throw Error('Native history missing or ambiguous: '+c.nativeId);
  const sourceFile=matches.find(file=>file.endsWith('.jsonl'))??matches[0],destination=path.join(target.path,relativeFile(source.path,sourceFile));
  if(path.resolve(source.path)===path.resolve(target.path))throw Error('Backup source and destination must differ');
  const evidence=path.join(work,'profile-transfers',randomUUID());await io.mkdir(evidence,{recursive:true});
  const descendants:any[]=[],copied:{file:string;proof:Awaited<ReturnType<typeof publish>>}[]=[],files:any[]=[];
  const discoveryHeaders=new Map<string,{identity:string;headerSha256:string}>(),unparsed=new Map<string,string>();
  const verifiedEquivalents=new Set<NativeBackupRequirement>();
  const verifiedRelocated=new Set<NativeBackupRequirement>();
  const equivalentRequirements=(file:string,id:string)=>(options.requirements??[]).filter(r=>source.engine==='codex'&&r.engine===source.engine&&r.profile===source.id&&r.nativeId===id&&r.file.endsWith('.jsonl')&&norm(r.file+'.zst')===norm(file)&&!inventory.some(x=>norm(x)===norm(r.file)));
  // Historical external cache paths (e.g. decompressed native-reading cache files outside
  // the Codex profile root) may no longer exist once the live canonical rollout in
  // source.path is active. Accept them only for healthy, non-superseded, non-mutated root
  // Codex sources after proving absence via lstat (ENOENT only) and verifying the full
  // cryptographic prefix, all anchors, and LF append boundary directly on the saved copy.
  const relocatedExternalRequirements=(file:string,id:string,parent:string|null)=>
    source.engine==='codex'&&file.endsWith('.jsonl')&&id===c.nativeId&&parent===null
      ?(options.requirements??[]).filter(r=>
        r.engine==='codex'&&
        r.profile===source.id&&
        r.nativeId===id&&
        Boolean(r.allowRestoredIdentity)&&
        !r.superseded&&
        !r.mutationProofRequired&&
        r.file.endsWith('.jsonl')&&
        norm(r.file)!==norm(file)&&
        isOutsideRoot(source.path,r.file)&&
        !inventory.some(x=>norm(x)===norm(r.file)),
      )
      :[];
  let root:any;
  async function save(file:string,id:string,parent:string|null,expected?:Header) {
    check(deadline,signal);
    const dest=path.join(target.path,relativeFile(source.path,file)),relative=path.relative(capture.root,dest);
    if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('Native capture belongs to another export');
    const cached=capture.entries.get(norm(dest));
    const equivalents=equivalentRequirements(file,id);
    const relocated=relocatedExternalRequirements(file,id,parent);
    for(const r of equivalents)if(await exists(r.file))throw Error('Snapshot-required raw representation exists outside captured inventory');
    for(const r of relocated){
      await assertMissingViaLstat(r.file,'Snapshot-required external raw representation still exists');
      await assertMissingViaLstat(r.file+'.zst','Snapshot-required external compressed representation still exists');
    }
    if(cached){
      if(norm(cached.file)!==norm(file)||cached.nativeId!==id||cached.parent!==parent||expected&&(cached.header?.identity!==expected.identity||cached.header.headerSha256!==expected.headerSha256))throw Error('Native captured representation identity/provenance collision');
      const required=(options.requirements??[]).filter(r=>norm(r.file)===norm(file));
      if(required.some(r=>Math.max(r.bytes,...r.anchors.map(a=>a.offset+a.bytes))>cached.proof.bytes))throw Error('Snapshot-required bytes exceed sealed native prefix');
      const before=await plain(file),fd=await io.open(file,'r');try{await requiredPrefix(fd,before,required,deadline,signal);}finally{await fd.close();}
      await recheckCapture(file,cached.proof,deadline,signal);
      if(stamp(await plain(dest))!==cached.destinationStamp)throw Error('Sealed native destination changed');
      if(equivalents.length){await decodedIdentity(dest,deadline,equivalents,signal);if(stamp(await plain(dest))!==cached.destinationStamp)throw Error('Sealed native destination changed');for(const r of equivalents){verifiedEquivalents.add(r);capture.verifiedRequirements.add(r);}}
      if(relocated.length){await verifyRelocatedExternalEquivalents(dest,cached.destinationStamp,relocated,deadline,signal);for(const r of relocated){verifiedEquivalents.add(r);verifiedRelocated.add(r);capture.verifiedRequirements.add(r);}}
      copied.push({file,proof:cached.proof});files.push({...cached.item});return {...cached.result};
    }
    if(await exists(dest))throw Error('Existing native destination lacks this export capture proof');
    const proof=await publish(file,dest,expected,options,file.endsWith('.jsonl'));
    const {validationStamp,identity,minimumObservedBytes,...result}=proof,destinationStamp=stamp(await plain(dest));
    const format=source.engine==='codex'&&file.endsWith('.jsonl.zst')?'jsonl.zst':file.endsWith('.jsonl')?'jsonl':'binary';
    const logical:{decodedSha256?:string;decodedBytes?:number}=format==='jsonl.zst'?await decodedIdentity(dest,deadline,equivalents,signal):format==='jsonl'?{decodedSha256:result.sha256,decodedBytes:result.bytes}:{};
    if(stamp(await plain(dest))!==destinationStamp)throw Error('Native destination changed during verification');
    for(const r of equivalents){verifiedEquivalents.add(r);capture.verifiedRequirements.add(r);}
    if(relocated.length){await verifyRelocatedExternalEquivalents(dest,destinationStamp,relocated,deadline,signal);for(const r of relocated){verifiedEquivalents.add(r);verifiedRelocated.add(r);capture.verifiedRequirements.add(r);}}
    const item=Object.freeze({nativeId:id,parent,sourceRelative:relativeFile(source.path,file).replaceAll('\\','/'),relative:path.join('native',target.id,relativeFile(target.path,dest)).replaceAll('\\','/'),format,...result,...logical});
    const saved=Object.freeze({...result,...logical,destination:dest});
    capture.entries.set(norm(dest),{file,nativeId:id,parent,header:expected,proof:Object.freeze(proof),destinationStamp,item,result:saved});
    copied.push({file,proof});files.push({...item});return {...saved};
  }

  if(source.engine==='codex') {
    const candidates:{file:string;id:string;parent:string|null;header:Header}[]=[];
    const invalidParents:string[]=[];
    for(const file of inventory) {
      try{
        const header=await head(file,deadline,signal),row=header.row,p=row?.payload;
        discoveryHeaders.set(file,{identity:header.identity,headerSha256:header.headerSha256});
        const valid=row.type==='session_meta'&&typeof p?.id==='string'&&uuid.test(p.id)&&path.basename(file).replace(/\.zst$/,'').endsWith('-'+p.id+'.jsonl');
        const parent=p?.parent_thread_id||p?.source?.subagent?.thread_spawn?.parent_thread_id||null;
        if(!valid && matches.includes(file))throw Error('Native header ID mismatch');
        if(!valid&&typeof parent==='string')invalidParents.push(parent);
        if(valid)candidates.push({file,id:p.id,parent,header});
      }catch(error:any){
        // Legacy tolerance covers only unparseable/oversized headers. IO and
        // identity failures must abort: otherwise a child could disappear.
        if(matches.includes(file)||file.endsWith('.zst')||(!(error instanceof SyntaxError)&&error.message!=='Native header incomplete or oversized'))throw error;
        unparsed.set(file,stamp(await plain(file)));
      }
    }
    const family=new Set([c.nativeId]);
    for(let changed=true;changed;) {changed=false;for(const child of candidates)if(child.parent&&family.has(child.parent)&&!family.has(child.id)){family.add(child.id);changed=true;}}
    if(invalidParents.some(parent=>family.has(parent)))throw Error('Native family member identity mismatch');
    for(const id of family) {
      const representations=candidates.filter(x=>x.id===id);
      if(!representations.length||representations.filter(x=>x.file.endsWith('.zst')).length>1||representations.filter(x=>!x.file.endsWith('.zst')).length>1)throw Error('Native child history is ambiguous');
      let logical:any;
      for(const item of representations) {
        const result=await save(item.file,id,item.parent,item.header);
        if(logical&&(logical.decodedSha256!==result.decodedSha256||logical.decodedBytes!==result.decodedBytes))throw Error('Native representations diverge');
        logical=result;
        if(item.file===sourceFile)root=result;
      }
      const item=representations.find(x=>x.file.endsWith('.jsonl'))??representations[0];
      if(id!==c.nativeId)descendants.push({id,parent:item.parent,destination:path.join(target.path,relativeFile(source.path,item.file)),representations:files.filter(x=>x.nativeId===id)});
    }
  }else{
    root=await save(sourceFile,c.nativeId,null);
    const side=sourceFile.slice(0,-6);
    for(const file of await walk(side,true,deadline,signal)) {
      await save(file,c.nativeId,null);
    }
  }
  const capturedIds=new Set([c.nativeId,...descendants.map(x=>x.id)]);
  for(const required of options.requirements??[])if(required.engine===source.engine&&(required.profile===source.id||required.superseded)&&capturedIds.has(required.nativeId)&&!copied.some(x=>norm(x.file)===norm(required.file))&&!verifiedEquivalents.has(required))throw Error('Snapshot-required native representation absent');
  for(const file of copied)await recheckCapture(file.file,file.proof,deadline,signal);
  // Discovery is a family boundary, including records previously unrelated.
  // Appending bodies does not change that boundary; header rewrites/replacement do.
  for(const [file,before] of discoveryHeaders) {
    const after=await head(file,deadline,signal);
    if(after.identity!==before.identity||after.headerSha256!==before.headerSha256)throw Error('Native family discovery changed before acceptance');
  }
  for(const [file,before] of unparsed)if(stamp(await plain(file))!==before)throw Error('Native unparsed discovery changed before acceptance');
  const after=(await walk(base,false,deadline,signal)).filter(file=>file.endsWith('.jsonl')||(source.engine==='codex'&&file.endsWith('.jsonl.zst'))).sort();
  if(JSON.stringify(inventory)!==JSON.stringify(after))throw Error('Native inventory changed before backup acceptance');
  for(const r of verifiedRelocated){
    check(deadline,signal);
    await assertMissingViaLstat(r.file,'Snapshot-required external raw representation appeared before acceptance');
    await assertMissingViaLstat(r.file+'.zst','Snapshot-required external compressed representation appeared before acceptance');
  }
  check(deadline,signal);const receipt={version:2,chatId:c.id,sessionId:c.nativeId,nativeId:c.nativeId,engine:c.engine,source:source.id,target:target.id,sourceRoot:source.path,sourceFile,destination,sha256:root.sha256,bytes:root.bytes,family:[c.nativeId,...descendants.map(x=>x.id)],descendants,files,at:new Date().toISOString()};
  await io.writeFile(path.join(evidence,'receipt.json'),JSON.stringify(receipt,null,2),{flag:'wx'});
  check(deadline,signal);return receipt;
}
