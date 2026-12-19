import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {enumerateStorageReferences,type TypedStorageRoot} from './storage-references.ts';
import {enumerateNativeArchives,enumerateNativeArchiveAppends,type NativeArchiveRegistration} from './harness-history/native-archive-registry.ts';
import {mainContentBinding} from './storage-main-binding.ts';
import {snapshotContentStore,type SqliteContentRef,checkContentOperation} from './content-storage.ts';
import {verifyEncodedFile,inspectEncodedFile,type StorageRef} from './storage-codec.ts';
import {sameFileIdentity} from './native-archive-storage.ts';
import {mainColdBinding,enumerateColdReferences,snapshotColdHistoryStore,type MainColdBinding} from './cold-history.ts';

const digest=(b:string|Buffer)=>createHash('sha256').update(b).digest('hex');
const sameFile=(a:fs.BigIntStats,b:fs.BigIntStats)=>a.dev===b.dev&&a.ino===b.ino;
const hex=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const integer=(v:unknown)=>Number.isSafeInteger(v)&&Number(v)>=0;
function validateTyped(ref:Record<string,unknown>){
  if(ref.format==='cohavero-sqlite'){
    if(ref.version!==4||typeof ref.database!=='string'||!path.isAbsolute(ref.database)||typeof ref.storeId!=='string'||
      !/^[a-f0-9-]{36}$/.test(ref.storeId)||!hex(ref.objectId)||ref.objectId!==ref.logicalSha256||!integer(ref.logicalBytes)||Number(ref.logicalBytes)>1_000_000_000)throw Error('Malformed content backup reference');
  }else if(ref.format==='cohavero-native-archive'){
    if(ref.version!==5||typeof ref.file!=='string'||!path.isAbsolute(ref.file)||typeof ref.archiveId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(ref.archiveId)||
      typeof ref.sealed!=='boolean'||!integer(ref.archiveOffset)||!integer(ref.archiveBytes)||!integer(ref.logicalBytes)||!hex(ref.logicalSha256)||
      !Number.isSafeInteger(Number(ref.archiveOffset)+Number(ref.logicalBytes))||Number(ref.archiveOffset)+Number(ref.logicalBytes)>Number(ref.archiveBytes)||
      ref.sealed&&!hex(ref.archiveSha256)||ref.archiveSha256!==undefined&&!hex(ref.archiveSha256))throw Error('Malformed archive backup reference');
  }else throw Error('Unsupported modern storage reference');
}
function noLinks(file:string){for(let p=path.resolve(file);;p=path.dirname(p)){if(fs.lstatSync(p).isSymbolicLink())throw Error('Linked archive backup path');if(p===path.dirname(p))break;}}
function contained(root:string,file:string){const rel=path.relative(path.resolve(root),path.resolve(file));if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))throw Error('Archive root escapes configured native archive');noLinks(file);}
export interface SqliteBackupClosure {
  version:1;references:TypedStorageRoot[];registrations:NativeArchiveRegistration[];rootSetSha256:string;
  binding:ReturnType<typeof mainContentBinding>|null;
  coldBinding?:MainColdBinding|null;
  coldStore?:{original:string;relative:string;mainUuid:string;coldUuid:string;generation:number;indexSha256:string;blocks:number;items:number;references:number};
  appendOperations:any[];pendingCaptures:{operationId:string;status:'absent'|'captured'}[];
  stores:{original:string;relative:string;storeId:string;objects:number;logicalBytes:number}[];
  archives:{original:string;relative:string;archiveId:string;bytes:number;sha256:string;sealed:boolean;encoded?:{storedBytes:number;indexSha256:string;codec:'gzip'|'zstd';physicalSha256:string}}[];
}
/** Copy exactly the committed prefix, not the provider's later tail. Archive
 * writers only append; no truncation or overwrite is a permitted operation. */
async function copyPrefix(file:string,target:string,bytes:number,sealed:boolean,sha256:string|undefined,
  identities:{dev:string;ino:string}[],deadline:number,validate?:()=>void) {
  checkContentOperation({deadline,validate});noLinks(file);
  if(sealed&&file.endsWith('.cvo')){
    const desc=inspectEncodedFile(file);
    if(desc.logicalBytes!==bytes||sha256&&desc.logicalSha256!==sha256)throw Error('Compressed archive logical identity mismatch');
    const input=await fs.promises.open(file,'r');let output:fs.promises.FileHandle|undefined;
    try{
      const before=await input.stat({bigint:true}),physBytes=Number(before.size);
      if(!before.isFile()||physBytes!==desc.storedBytes||identities.some(id=>!sameFileIdentity(before,id)))throw Error('Compressed archive physical identity changed');
      output=await fs.promises.open(target,'wx');const physHash=createHash('sha256'),buffer=Buffer.alloc(Math.min(1048576,physBytes)||1);let at=0;
      while(at<physBytes){checkContentOperation({deadline,validate});const n=(await input.read(buffer,0,Math.min(buffer.length,physBytes-at),at)).bytesRead;if(!n)throw Error('Compressed archive short read');physHash.update(buffer.subarray(0,n));let written=0;while(written<n){const count=(await output.write(buffer,written,n-written,at+written)).bytesWritten;if(!count)throw Error('Archive copy made no progress');written+=count;}at+=n;}
      await output.sync();await output.close();output=undefined;
      const targetDesc=inspectEncodedFile(target);if(targetDesc.logicalBytes!==bytes||targetDesc.logicalSha256!==desc.logicalSha256)throw Error('Copied compressed archive logical mismatch');
      noLinks(file);const after=await input.stat({bigint:true}),current=fs.statSync(file,{bigint:true});
      if(!sameFile(before,after)||!sameFile(after,current)||after.size!==before.size||after.mtimeNs!==before.mtimeNs||after.ctimeNs!==before.ctimeNs)throw Error('Compressed archive changed during copy');
      return {sha256:desc.logicalSha256,encoded:{storedBytes:desc.storedBytes,indexSha256:desc.indexSha256,codec:desc.codec,physicalSha256:physHash.digest('hex')}};
    }finally{await output?.close();await input.close();}
  }
  const input=await fs.promises.open(file,'r');let output:fs.promises.FileHandle|undefined;
  try {
    const before=await input.stat({bigint:true});
    if(!before.isFile()||before.size<BigInt(bytes)||sealed&&before.size!==BigInt(bytes)||
      identities.some(id=>!sameFileIdentity(before,id)))throw Error('Archive source/prefix identity changed');
    output=await fs.promises.open(target,'wx');const hash=createHash('sha256'),buffer=Buffer.alloc(Math.min(1048576,bytes)||1);let at=0;
    while(at<bytes){checkContentOperation({deadline,validate});const n=(await input.read(buffer,0,Math.min(buffer.length,bytes-at),at)).bytesRead;if(!n)throw Error('Archive prefix short read');hash.update(buffer.subarray(0,n));let written=0;while(written<n){const count=(await output.write(buffer,written,n-written,at+written)).bytesWritten;if(!count)throw Error('Archive copy made no progress');written+=count;}at+=n;}
    await output.sync();await output.close();output=undefined;
    const hashValue=hash.digest('hex');if(sha256&&hashValue!==sha256)throw Error('Sealed archive checksum differs');
    noLinks(file);const after=await input.stat({bigint:true}),current=fs.statSync(file,{bigint:true});
    if(!sameFile(before,after)||!sameFile(after,current)||after.size<BigInt(bytes)||current.size<BigInt(bytes)||
      sealed&&(after.size!==before.size||after.mtimeNs!==before.mtimeNs||after.ctimeNs!==before.ctimeNs))throw Error('Archive identity changed during copy');
    return {sha256:hashValue};
  }finally{await output?.close();await input.close();}
}
/** The DB is the completed main backup. Content is append-only in format1, so
 * a later content snapshot is safe only after exact roots/UUID verification. */
export async function exportSqliteStorage(db:DatabaseSync,root:string,dataRoot:string,deadline:number,validate?:()=>void):Promise<SqliteBackupClosure> {
  checkContentOperation({deadline,validate});
  const references:TypedStorageRoot[]=[];
  for(const row of enumerateStorageReferences(db))if(row.ref.version===4||row.ref.version===5||row.ref.format==='cohavero-sqlite'||row.ref.format==='cohavero-native-archive'){
    validateTyped(row.ref);
    if(references.length>=1_000_000)throw Error('Typed backup reference bound');references.push(row);
  }
  const registrations=[...enumerateNativeArchives(db)];
  const binding=mainContentBinding(db)??null;
  const coldBinding=mainColdBinding(db);
  const appendOperations=[...enumerateNativeArchiveAppends(db)];
  const result:SqliteBackupClosure={version:1,references,registrations,binding,...(coldBinding?{coldBinding}:{}),appendOperations,pendingCaptures:[],rootSetSha256:digest(JSON.stringify(references)),stores:[],archives:[]};
  const coldRefs=coldBinding?enumerateColdReferences(db):[];
  if(coldBinding){
    const expectedColdSource=path.join(path.resolve(dataRoot),'cold-history.sqlite');
    if(path.resolve(coldBinding.database_path)!==expectedColdSource)throw Error('Main cold history store path differs');
    noLinks(expectedColdSource);
    fs.mkdirSync(path.join(root,'cold'),{recursive:true});
    const relative='cold/cold-history.sqlite';
    const proof=await snapshotColdHistoryStore(expectedColdSource,path.join(root,relative),{
      mainUuid:coldBinding.main_uuid,coldUuid:coldBinding.cold_uuid,generation:coldBinding.generation,indexSha256:coldBinding.index_sha256,
    },{deadline,validate});
    result.coldStore={
      original:coldBinding.database_path,relative,mainUuid:coldBinding.main_uuid,coldUuid:coldBinding.cold_uuid,
      generation:coldBinding.generation,indexSha256:coldBinding.index_sha256,
      blocks:proof.blocks,items:proof.items,references:proof.references,
    };
  }
  const coldContent:SqliteContentRef[]=[];
  const coldArchives:Record<string,unknown>[]=[];
  for(const cr of coldRefs){
    if(cr.refKind==='v4'){validateTyped(cr.ref);coldContent.push(cr.ref as unknown as SqliteContentRef);}
    else if(cr.refKind==='v5'){validateTyped(cr.ref);coldArchives.push(cr.ref);}
  }
  const content=[...references.filter(r=>r.ref.version===4).map(r=>r.ref as unknown as SqliteContentRef),...coldContent];
  if(content.length||binding?.store_id){
    if(!binding?.store_id)throw Error('SQLite references lack main store binding');
    const source=path.join(path.resolve(dataRoot),'content.sqlite'),storeId=binding.store_id,original=binding.database_path;
    if(path.resolve(original)!==source)throw Error('Main content store path differs');
    if(content.some(r=>path.resolve(r.database)!==source||r.database!==original||r.storeId!==storeId))throw Error('Conflicting authoritative content store');
    noLinks(source);fs.mkdirSync(path.join(root,'content'));
    const relative='content/content.sqlite',proof=await snapshotContentStore(source,path.join(root,relative),content,{deadline,expectedStoreId:storeId,validate});
    if(proof.storeId!==storeId)throw Error('Main/content snapshot UUID differs');
    result.stores.push({original,relative,storeId,objects:proof.objects,logicalBytes:proof.logicalBytes});
  }
  const archives=new Map<string,{file:string;archiveId:string;bytes:number;sealed:boolean;sha256?:string;identities:{dev:string;ino:string}[];refs:StorageRef[]}>();
  const add=(file:string,archiveId:string,bytes:number,sealed:boolean,sha256:string|undefined,identity?:{dev:string;ino:string},ref?:StorageRef)=>{
    checkContentOperation({deadline,validate});if(!Number.isSafeInteger(bytes)||bytes<0)throw Error('Invalid archive backup bound');
    contained(path.resolve(dataRoot,'../archive/native'),file);const key=file+'\0'+archiveId;
    let row=archives.get(key);if(!row){row={file,archiveId,bytes,sealed,sha256,identities:[],refs:[]};archives.set(key,row);}
    else {
      if(row.sealed&&(sealed?row.bytes!==bytes:bytes>row.bytes)||sealed&&!row.sealed&&row.bytes>bytes||
        row.sha256&&sha256&&row.sha256!==sha256)throw Error('Conflicting sealed archive roots');
      row.bytes=Math.max(row.bytes,bytes);row.sealed||=sealed;row.sha256??=sha256;
    }
    if(identity)row.identities.push(identity);if(ref)row.refs.push(ref);
  };
  for(const r of registrations)add(r.file,r.archiveId,r.confirmedBytes,r.sealed,r.sha256??undefined,r.fileIdentity);
  for(const {ref} of references)if(ref.version===5)add(String(ref.file),String(ref.archiveId),Number(ref.archiveBytes),ref.sealed===true,typeof ref.archiveSha256==='string'?ref.archiveSha256:undefined,undefined,ref as unknown as StorageRef);
  for(const ref of coldArchives)add(String(ref.file),String(ref.archiveId),Number(ref.archiveBytes),ref.sealed===true,typeof ref.archiveSha256==='string'?ref.archiveSha256:undefined,undefined,ref as unknown as StorageRef);
  for(const pending of appendOperations)if(pending.state!=='committed'){
    const archive=registrations.find(r=>r.archiveId===pending.archiveId);
    if(!archive||archive.sealed||pending.beforeBytes!==archive.confirmedBytes||pending.archiveRevision!==archive.revision)throw Error('Unresolved archive pending boundary');
    const current=fs.statSync(archive.file,{bigint:true}),end=pending.beforeBytes+pending.bytes;
    if(!sameFileIdentity(current,archive.fileIdentity)||!Number.isSafeInteger(end)||pending.bytes<1)throw Error('Pending archive identity changed');
    if(current.size===BigInt(pending.beforeBytes)){
      if(pending.ref)throw Error('Durable pending receipt lost its archive bytes');
      result.pendingCaptures.push({operationId:pending.operationId,status:'absent'});continue;
    }
    if(current.size<BigInt(end))throw Error('Partial archive pending tail; preserve and inspect');
    const ref={version:5 as const,format:'cohavero-native-archive' as const,file:archive.file,archiveId:archive.archiveId,
      archiveOffset:pending.beforeBytes,archiveBytes:end,sealed:false,logicalBytes:pending.bytes,logicalSha256:pending.sha256};
    add(archive.file,archive.archiveId,end,false,undefined,archive.fileIdentity,ref);
    result.pendingCaptures.push({operationId:pending.operationId,status:'captured'});
  }
  if(archives.size)fs.mkdirSync(path.join(root,'native-archives'));
  for(const row of archives.values()){
    const extension=row.file.endsWith('.jsonl.cvo')?'.jsonl.cvo':(/^\.[a-zA-Z0-9]{1,12}$/.test(path.extname(row.file))?path.extname(row.file):'.bin');
    const relative='native-archives/'+digest(row.file+'\0'+row.archiveId)+extension,target=path.join(root,relative);
    const copied=await copyPrefix(row.file,target,row.bytes,row.sealed,row.sha256,row.identities,deadline,validate);
    const sha256=copied.sha256;
    const seen=new Set<string>();
    for(const ref of row.refs){checkContentOperation({deadline,validate});const value=ref as any,key=JSON.stringify([value.archiveOffset,value.logicalBytes,value.logicalSha256]);if(seen.has(key))continue;seen.add(key);
      if(value.archiveOffset===0&&value.logicalBytes===row.bytes){if(value.logicalSha256!==sha256)throw Error('Whole archive root differs');}
      else verifyEncodedFile({...value,file:target});
    }
    result.archives.push({original:row.file,relative,archiveId:row.archiveId,bytes:row.bytes,sha256,sealed:row.sealed,...(copied.encoded?{encoded:copied.encoded}:{})});
  }
  return result;
}
