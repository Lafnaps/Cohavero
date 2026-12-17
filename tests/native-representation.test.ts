import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {zstdDecompressSync,zstdCompressSync} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';
import {backupLocalNative,nativeBackupRequirements,createNativeBackupCapture} from '../src/backup-local-native.ts';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),out=process.env.AW_TEST_ROOT!;
assert(out&&path.isAbsolute(out));fs.mkdirSync(out,{recursive:true});
const baseline=process.env.AW_NATIVE_REPRESENTATION_BASELINE?await import(pathToFileURL(process.env.AW_NATIVE_REPRESENTATION_BASELINE).href):null;
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const actual=process.env.AW_NATIVE_REPRESENTATION_FIXTURE;
const synthetic=Buffer.from(JSON.stringify({type:'session_meta',payload:{id:'11111111-1111-7111-8111-751ab9e12dc2'}})+'\n'+JSON.stringify({opaque:'x'.repeat(16384)})+'\n');
const compressed=actual?fs.readFileSync(path.join(actual,'known-source.jsonl.zst')):zstdCompressSync(synthetic),raw=zstdDecompressSync(compressed);
const syntheticMetadata={coverage:'exact_copied_file',nativeSnapshot:{engine:'codex',profile:'fixture',sessionId:'11111111-1111-7111-8111-751ab9e12dc2',sourcePath:'rebased-by-fixture',sourceBytes:raw.length,sha256:sha(raw),storage:{logicalBytes:raw.length,logicalSha256:sha(raw)}}};
const evidence=actual?JSON.parse(fs.readFileSync(path.join(actual,'known-metadata.json'),'utf8')):{source:{identity:{engine:'codex',profile:'fixture',sessionId:'11111111-1111-7111-8111-751ab9e12dc2'},fileIdentity:{dev:'1',ino:'1',birthtimeNs:'1'},snapshotArtifact:{namespace:'fixture-originals',id:'exact'},cursor:{offset:raw.length,header:{offset:0,bytes:4096,sha256:sha(raw.subarray(0,4096))},boundary:{offset:raw.length-4096,bytes:4096,sha256:sha(raw.subarray(-4096))}}},artifact:{kind:'native_original',metadata_json:JSON.stringify(syntheticMetadata)}};
const ID=evidence.source.identity.sessionId,PROFILE=evidence.source.identity.profile;
function fixture(label:string,alter?:(s:any,m:any)=>void){
 const dir=fs.mkdtempSync(path.join(out,label+'-')),source=path.join(dir,'source'),base=path.join(source,'sessions','2026','10','25');fs.mkdirSync(base,{recursive:true});
 const file=path.join(base,'rollout-2026-10-25T17-03-34-'+ID+'.jsonl');fs.writeFileSync(file+'.zst',compressed);
 const row=structuredClone(evidence.source),metadata=JSON.parse(evidence.artifact.metadata_json);row.rootId='fixture';row.relativePath=path.basename(file);metadata.nativeSnapshot.sourcePath=file;
 alter?.(row,metadata);
 const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE harness_native_sources(data TEXT);CREATE TABLE harness_store_meta(key TEXT,value TEXT);CREATE TABLE history_artifacts(namespace TEXT,id TEXT,kind TEXT,metadata_json TEXT);');
 db.prepare('INSERT INTO harness_native_sources VALUES(?)').run(JSON.stringify(row));db.prepare('INSERT INTO harness_store_meta VALUES(?,?)').run('native_source_roots',JSON.stringify({version:1,approvedRoots:{fixture:base}}));
 db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(row.snapshotArtifact.namespace,row.snapshotArtifact.id,evidence.artifact.kind,JSON.stringify(metadata));
 let requirements;try{requirements=nativeBackupRequirements(db);}finally{db.close();}
 return {dir,source,file,requirements,target:path.join(dir,'target')};
}
async function run(f:ReturnType<typeof fixture>,requirements=f.requirements,fn=backupLocalNative,capture?:ReturnType<typeof createNativeBackupCapture>){return fn({id:'known',engine:'codex',profile:PROFILE,nativeId:ID} as any,{id:PROFILE,engine:'codex',path:f.source} as any,{id:PROFILE,engine:'codex',path:f.target} as any,path.join(f.dir,'receipts'),{deadline:Date.now()+10000,requirements,capture});}

test('actual saved requirement: RED physical-path guard; GREEN exact compressed and decoded identity',async()=>{
 if(actual){assert.equal(sha(compressed),'d691e5147410b1b86a184e31ee14fb6c5a847006409d5d60c26a0407991f3479');assert.equal(raw.length,7528756);}
 if(baseline){const f=fixture('red');await assert.rejects(run(f,f.requirements,baseline.backupLocalNative),/Snapshot-required native representation absent/);}
 const f=fixture('green'),r=await run(f);assert.equal(r.sha256,sha(compressed));assert.equal(r.bytes,compressed.length);assert.equal(r.files[0].decodedSha256,sha(raw));assert.equal(r.files[0].decodedBytes,raw.length);
 assert.deepEqual(fs.readFileSync(r.destination),compressed);assert.equal(r.files[0].format,'jsonl.zst');assert.equal(r.files[0].snapshotMode,'exact-stable-file');
 assert.notEqual(r.files[0].sourceStamp.split(':')[1],f.requirements[0].fileIdentity.ino,'compressed identity never relabelled as historical raw identity');
});
test('full decoded SHA, byte count, anchors and required coverage each refuse mismatch',async()=>{
 for(const mode of ['hash','length','anchor','bound','decoded']){const f=fixture(mode);let req=structuredClone(f.requirements);
  if(mode==='hash')req[0].snapshotIdentity!.sha256='0'.repeat(64);
  if(mode==='length')req[0].snapshotIdentity!.bytes++;
  if(mode==='anchor')req[0].anchors[0].sha256='0'.repeat(64);
  if(mode==='bound')req[0].bytes++;
  if(mode==='decoded'){const altered=Buffer.from(raw);altered[altered.length-12]^=1;fs.writeFileSync(f.file+'.zst',zstdCompressSync(altered));}
  await assert.rejects(run(f,req),/decoded (identity\/anchor differs|representation lacks complete identity proof)/);
 }
});
test('missing/unrelated snapshot metadata cannot authorize representation replacement',async()=>{
 for(const mode of ['coverage','profile','session','path','storage','range']){const f=fixture(mode,(s,m)=>{
  if(mode==='coverage')m.coverage='partial';if(mode==='profile')m.nativeSnapshot.profile='other';if(mode==='session')m.nativeSnapshot.sessionId='other';if(mode==='path')m.nativeSnapshot.sourcePath+='wrong';if(mode==='storage')m.nativeSnapshot.storage.logicalSha256='0'.repeat(64);if(mode==='range')s.cursor.offset++;
 });assert.equal(f.requirements[0].snapshotIdentity,undefined);await assert.rejects(run(f),/lacks complete identity proof/);}
});
test('wrong native header, non-sibling path and compressed identity replacement remain refusals',async()=>{
 const header=fixture('header'),end=raw.indexOf(10),row=JSON.parse(raw.subarray(0,end).toString());row.payload.id='11111111-1111-4111-8111-111111111111';const changed=Buffer.concat([Buffer.from(JSON.stringify(row)+'\n'),raw.subarray(end+1)]);fs.writeFileSync(header.file+'.zst',zstdCompressSync(changed));await assert.rejects(run(header),/header ID mismatch/);
 const elsewhere=fixture('elsewhere'),req=structuredClone(elsewhere.requirements);req[0].file=path.join(elsewhere.source,'other','same.jsonl');await assert.rejects(run(elsewhere,req),/representation absent/);
 const f=fixture('identity'),open=fs.promises.open;let count=0,fired=false;
 fs.promises.open=async function(file:any,...args:any[]){const fd=await (open as any)(file,...args);if(path.resolve(String(file))===f.file+'.zst'&&args[0]==='r'&&++count===2){fs.renameSync(f.file+'.zst',f.file+'.old');fs.writeFileSync(f.file+'.zst',compressed);fired=true;}return fd;} as any;
 try{await assert.rejects(run(f),/changed|written|replaced/);assert(fired);}finally{fs.promises.open=open;}
});
test('overlap reuses exact receipt but rechecks new requirement and destination',async()=>{
 const f=fixture('reuse'),capture=createNativeBackupCapture(f.target),first=await run(f,f.requirements,backupLocalNative,capture),saved=JSON.stringify(first);
 const second=await run(f,f.requirements,backupLocalNative,capture);assert.equal(second.sha256,first.sha256);assert.equal(JSON.stringify(first),saved);
 const wrong=structuredClone(f.requirements);wrong[0].snapshotIdentity!.sha256='0'.repeat(64);await assert.rejects(run(f,wrong,backupLocalNative,capture),/decoded identity\/anchor differs/);
 fs.appendFileSync(first.destination,Buffer.from([0]));await assert.rejects(run(f,f.requirements,backupLocalNative,capture),/Sealed native destination changed/);
});
test('raw present still requires original physical identity and needs no representation exception',async()=>{
 const f=fixture('raw-present');fs.writeFileSync(f.file,raw);const req=structuredClone(f.requirements);delete req[0].snapshotIdentity;
 await assert.rejects(run(f,req),/source identity\/bytes differ/);
 const g=fixture('raw-positive');fs.writeFileSync(g.file,raw);const s=fs.lstatSync(g.file,{bigint:true}),good=structuredClone(g.requirements);delete good[0].snapshotIdentity;good[0].fileIdentity={dev:String(s.dev),ino:String(s.ino),birthtimeNs:String(s.birthtimeNs)};
 const r=await run(g,good);assert.equal(r.files.length,2);assert(r.files.every((x:any)=>x.decodedSha256===sha(raw)));
});
test('a different captured family member cannot satisfy the required native identity',async()=>{
 const f=fixture('family-binding'),child='22222222-2222-4222-8222-222222222222';
 fs.writeFileSync(path.join(path.dirname(f.file),'rollout-'+child+'.jsonl'),JSON.stringify({type:'session_meta',payload:{id:child,parent_thread_id:ID}})+'\n');
 const wrong=structuredClone(f.requirements);wrong[0].nativeId=child;
 await assert.rejects(run(f,wrong),/Snapshot-required native representation absent/);
});
