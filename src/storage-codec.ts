import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {gzipSync, gunzipSync, zstdCompressSync, zstdDecompressSync, constants} from 'node:zlib';
import {isSqliteContent,readContentRange,createContentReadStream,verifyContent,closeContentReadStores,type SqliteContentRef} from './content-storage.ts';
import {isNativeArchive,readNativeArchiveRange,createNativeArchiveReadStream,verifyNativeArchive,type NativeArchiveRef} from './native-archive-storage.ts';

/** Physical encoding only. IDs, provenance and all offsets/hashes refer to logical bytes. */
export interface EncodedBlockStorage {
  version:1; format:'cohavero-blocks'; file:string; codec:'gzip'|'zstd';
  logicalBytes:number; logicalSha256:string; indexSha256:string; storedBytes:number;
}
export type EncodedStorage=EncodedBlockStorage;
/** Explicit variants; a SQLite reference never masquerades as an encoded filesystem path. */
export type StorageRef=EncodedStorage|SqliteContentRef|NativeArchiveRef;
export type {SqliteContentRef,NativeArchiveRef};
export interface StorageOperationOptions {signal?:AbortSignal;deadline?:number;}
export interface EncodingOptions {
  codec:'gzip'|'zstd'; mode:'whole'|'chunked'; blockBytes?:number;
  expected?:{bytes:number;sha256:string};
}
interface Block {rawOffset:number;rawBytes:number;rawSha256:string;offset:number;bytes:number;sha256:string;}
interface Index {
  version:1;format:'cohavero-blocks';codec:'gzip'|'zstd';mode:'whole'|'chunked';
  blockBytes:number;logicalBytes:number;logicalSha256:string;blocks:Block[];
}
export const MAX_STORAGE_RANGE=64*1024*1024;
export const MAX_WHOLE_BODY=64*1024*1024;
export const DEFAULT_STORAGE_BLOCK=1024*1024;
const MAX_BLOCK=4*1024*1024, MAX_INDEX=16*1024*1024, MAX_BLOCKS=65536;
const MAGIC=Buffer.from('CVOB0001'), FOOTER=Buffer.from('CVIX0001'), FOOTER_BYTES=56;
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const hex=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const integer=(value:unknown,min=0):value is number=>Number.isSafeInteger(value)&&Number(value)>=min;
const fail=(message:string):never=>{throw Object.assign(Error('Storage codec: '+message),{status:409});};
function checkOperation(options:StorageOperationOptions) {
  options.signal?.throwIfAborted();
  if(options.deadline!==undefined&&Date.now()>options.deadline)throw Object.assign(Error('storage operation deadline exceeded'),{code:'STORAGE_DEADLINE'});
}
// A cache hit never skips the fresh encoded-byte/index checksum or file-identity guards.
// Only range reads retain decoded blocks; the buffers are copied into the caller's result.
const blockCache=new Map<string,Buffer>(),indexCache=new Map<string,{index:Index;end:number;bytes:number}>();
let blockCacheBytes=0,indexCacheBytes=0;
export function clearStorageReadCache(){blockCache.clear();indexCache.clear();blockCacheBytes=0;indexCacheBytes=0;closeContentReadStores();}
function rememberBlock(key:string,bytes:Buffer){
  if(bytes.length<4096||bytes.length>MAX_BLOCK)return;
  while((blockCacheBytes+bytes.length>16*1024*1024||blockCache.size>=64)&&blockCache.size){const oldest=blockCache.keys().next().value!;blockCacheBytes-=blockCache.get(oldest)!.length;blockCache.delete(oldest);}
  blockCache.set(key,bytes);blockCacheBytes+=bytes.length;
}

function noLinks(filename:string, missing=false) {
  const file=path.resolve(filename);let current=path.parse(file).root;
  for(const part of file.slice(current.length).split(path.sep).filter(Boolean)) {
    current=path.join(current,part);
    try {if(fs.lstatSync(current).isSymbolicLink())fail('linked path');}
    catch(error:any) {if(missing&&error.code==='ENOENT')return;throw error;}
  }
}
function unchanged(a:fs.Stats,b:fs.Stats) {
  return a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
}
function openStable(filename:string) {
  const file=path.resolve(filename);noLinks(file);
  const fd=fs.openSync(file,'r');
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||!integer(stat.size)||!unchanged(stat,fs.statSync(file)))fail('source changed before open');
    return {file,fd,stat};
  } catch(error) {fs.closeSync(fd);throw error;}
}
function assertStable(open:ReturnType<typeof openStable>) {
  noLinks(open.file);
  if(!unchanged(open.stat,fs.fstatSync(open.fd))||!unchanged(open.stat,fs.statSync(open.file)))fail('source changed during read');
}
function exact(fd:number,offset:number,length:number) {
  const bytes=Buffer.allocUnsafe(length);let done=0;
  while(done<length) {const n=fs.readSync(fd,bytes,done,length-done,offset+done);if(!n)fail('incomplete object');done+=n;}
  return bytes;
}
function descriptor(index:Index,file:string,indexSha256:string,storedBytes:number):EncodedBlockStorage {
  return {version:1,format:'cohavero-blocks',file,codec:index.codec,logicalBytes:index.logicalBytes,
    logicalSha256:index.logicalSha256,indexSha256,storedBytes};
}
export function isValidEncodedBlockStorage(value: unknown): value is EncodedBlockStorage {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.version === 1 &&
    v.format === 'cohavero-blocks' &&
    (v.codec === 'gzip' || v.codec === 'zstd') &&
    typeof v.file === 'string' &&
    v.file.length > 0 &&
    !/[\x00-\x1f]/.test(v.file) &&
    integer(v.logicalBytes) &&
    hex(v.logicalSha256) &&
    hex(v.indexSha256) &&
    integer(v.storedBytes, MAGIC.length + FOOTER_BYTES)
  );
}
function validateDescriptor(value:EncodedBlockStorage) {
  if(!isValidEncodedBlockStorage(value))fail('invalid storage descriptor');
}
function loadIndex(open:{file:string;fd:number;stat:{size:number}},expected?:EncodedBlockStorage) {
  if(expected)validateDescriptor(expected);
  const size=open.stat.size;
  if(size<MAGIC.length+FOOTER_BYTES||!exact(open.fd,0,MAGIC.length).equals(MAGIC))fail('invalid object header');
  const footer=exact(open.fd,size-FOOTER_BYTES,FOOTER_BYTES);
  if(!footer.subarray(0,8).equals(FOOTER))fail('incomplete object footer');
  const offset=Number(footer.readBigUInt64LE(8)),length=Number(footer.readBigUInt64LE(16));
  if(!integer(offset,MAGIC.length)||!integer(length,1)||length>MAX_INDEX||
      !Number.isSafeInteger(offset+length)||offset+length!==size-FOOTER_BYTES)fail('invalid index bounds');
  const encoded=exact(open.fd,offset,length),indexSha256=digest(encoded);
  if(indexSha256!==footer.subarray(24).toString('hex'))fail('index checksum mismatch');
  const cached=indexCache.get(indexSha256);let index:Index;
  if(cached){
    if(cached.end!==offset)fail('cached index physical coverage mismatch');
    index=cached.index;indexCache.delete(indexSha256);indexCache.set(indexSha256,cached);
  }else{
  try {index=JSON.parse(encoded.toString('utf8'));}catch {return fail('invalid index JSON');}
  if(index?.version!==1||index.format!=='cohavero-blocks'||!['gzip','zstd'].includes(index.codec)||
      !['whole','chunked'].includes(index.mode)||!integer(index.blockBytes,1)||
      index.blockBytes>(index.mode==='whole'?MAX_WHOLE_BODY:MAX_BLOCK)||
      !integer(index.logicalBytes)||!hex(index.logicalSha256)||!Array.isArray(index.blocks)||
      index.blocks.length>MAX_BLOCKS||(index.mode==='whole'&&index.blocks.length>1))fail('invalid index shape');
  let raw=0,stored=MAGIC.length;
  for(const block of index.blocks) {
    if(!block||!integer(block.rawOffset)||!integer(block.rawBytes,1)||block.rawBytes>index.blockBytes||
        block.rawOffset!==raw||!integer(block.offset)||block.offset!==stored||!integer(block.bytes,1)||
        block.bytes>block.rawBytes+65536||!hex(block.rawSha256)||!hex(block.sha256))fail('invalid block bounds');
    raw+=block.rawBytes;stored+=block.bytes;
    if(!integer(raw)||!integer(stored)||raw>index.logicalBytes||stored>offset)fail('block outside object');
  }
  if(raw!==index.logicalBytes||stored!==offset||(!raw&&index.logicalSha256!==digest(Buffer.alloc(0))))fail('incomplete logical coverage');
  if(encoded.length<=4*1024*1024){
    while((indexCacheBytes+encoded.length>4*1024*1024||indexCache.size>=64)&&indexCache.size){const oldest=indexCache.keys().next().value!;indexCacheBytes-=indexCache.get(oldest)!.bytes;indexCache.delete(oldest);}
    indexCache.set(indexSha256,{index,end:offset,bytes:encoded.length});indexCacheBytes+=encoded.length;
  }
  }
  const result=descriptor(index,open.file,indexSha256,size);
  if(expected&&(expected.codec!==result.codec||expected.logicalBytes!==result.logicalBytes||
      expected.logicalSha256!==result.logicalSha256||expected.indexSha256!==result.indexSha256||
      expected.storedBytes!==result.storedBytes))fail('descriptor does not match object');
  return {index,storage:result};
}

/** Reads bounded metadata, not every payload block. Use verifyEncodedFile for acceptance. */
export function inspectEncodedFile(filename:string):EncodedBlockStorage {
  const open=openStable(filename);
  try {const result=loadIndex(open).storage;assertStable(open);return result;}
  finally {fs.closeSync(open.fd);}
}
function decode(fd:number,index:Index,block:Block,cache=false) {
  const encoded=exact(fd,block.offset,block.bytes);
  if(digest(encoded)!==block.sha256)fail('encoded block checksum mismatch');
  const key=index.codec+':'+block.sha256+':'+block.rawBytes+':'+block.rawSha256;
  if(cache&&index.mode==='chunked'){
    const previous=blockCache.get(key);
    if(previous){blockCache.delete(key);blockCache.set(key,previous);return previous;}
  }
  const maxOutputLength=block.rawBytes;
  const bytes=index.codec==='gzip'?gunzipSync(encoded,{maxOutputLength}):zstdDecompressSync(encoded,{
    maxOutputLength,params:{[constants.ZSTD_d_windowLogMax]:26}});
  if(bytes.length!==block.rawBytes||digest(bytes)!==block.rawSha256)fail('logical block checksum mismatch');
  if(cache&&index.mode==='chunked')rememberBlock(key,bytes);
  return bytes;
}
function range(offset:number,length:number,limit:number) {
  if(!integer(limit)||limit>MAX_STORAGE_RANGE||!integer(offset)||!integer(length)||length>limit||
      !Number.isSafeInteger(offset+length))fail('invalid or oversized logical range');
}

/** Explicit storage is authoritative, even when the old logical/provenance path still exists. */
export function readStorageRange(rawFile:string,storage:StorageRef|undefined,offset:number,length:number,limit=MAX_STORAGE_RANGE):Buffer {
  range(offset,length,limit);
  if(isSqliteContent(storage))return readContentRange(storage,offset,length);
  if(isNativeArchive(storage))return readNativeArchiveRange(storage,offset,length);
  if(storage!==undefined)validateDescriptor(storage);
  const open=openStable(storage?.file??rawFile);
  try {
    if(!storage) {
      if(offset+length>open.stat.size)fail('raw range outside file');
      const bytes=exact(open.fd,offset,length);assertStable(open);return bytes;
    }
    const {index}=loadIndex(open,storage);
    if(offset+length>index.logicalBytes)fail('range outside logical object');
    const bytes=Buffer.allocUnsafe(length);let written=0;
    // Binary-search the first intersecting block, preserving original byte offsets.
    let low=0,high=index.blocks.length;
    while(low<high) {const mid=(low+high)>>>1,b=index.blocks[mid];if(b.rawOffset+b.rawBytes<=offset)low=mid+1;else high=mid;}
    for(let i=low;i<index.blocks.length&&written<length;i++) {
      const block=index.blocks[i];if(block.rawOffset>=offset+length)break;
      const raw=decode(open.fd,index,block,true),start=Math.max(offset,block.rawOffset)-block.rawOffset;
      const end=Math.min(offset+length,block.rawOffset+block.rawBytes)-block.rawOffset;
      raw.copy(bytes,written,start,end);written+=end-start;
    }
    if(written!==length)fail('incomplete logical range');assertStable(open);return bytes;
  } finally {fs.closeSync(open.fd);}
}

/** Block-bounded decoded delivery. Whole gzip bodies are capped at 64 MiB; native blocks at 4 MiB. */
export function createStorageReadStream(rawFile:string,storage?:StorageRef):Readable {
  if(isSqliteContent(storage))return createContentReadStream(storage);
  if(isNativeArchive(storage))return createNativeArchiveReadStream(storage);
  if(storage!==undefined)validateDescriptor(storage);
  return Readable.from((async function*(){
    const open=openStable(storage?.file??rawFile);
    try {
      if(!storage) {
        for(let offset=0;offset<open.stat.size;offset+=65536)yield exact(open.fd,offset,Math.min(65536,open.stat.size-offset));
      } else {
        const {index}=loadIndex(open,storage),hash=createHash('sha256');let total=0;
        for(const block of index.blocks) {
          const raw=decode(open.fd,index,block);hash.update(raw);total+=raw.length;
          for(let offset=0;offset<raw.length;offset+=65536)yield raw.subarray(offset,Math.min(offset+65536,raw.length));
        }
        if(total!==index.logicalBytes||hash.digest('hex')!==index.logicalSha256)fail('whole logical checksum mismatch');
      }
      assertStable(open);
    } finally {fs.closeSync(open.fd);}
  })(),{objectMode:false,highWaterMark:65536});
}

/** Full, bounded-memory restoration check; no writes and no raw fallback. */
export function verifyEncodedFile(storage:StorageRef,options:StorageOperationOptions={}) {
  if(isSqliteContent(storage))return verifyContent(storage,options);
  if(isNativeArchive(storage))return verifyNativeArchive(storage,options);
  checkOperation(options);
  validateDescriptor(storage);const open=openStable(storage.file);
  try {
    const {index}=loadIndex(open,storage),hash=createHash('sha256');let bytes=0;
    for(const block of index.blocks) {checkOperation(options);const raw=decode(open.fd,index,block);bytes+=raw.length;hash.update(raw);}
    const sha256=hash.digest('hex');
    if(bytes!==storage.logicalBytes||sha256!==storage.logicalSha256)fail('whole logical checksum mismatch');
    assertStable(open);checkOperation(options);return {verified:true as const,bytes,sha256};
  } finally {fs.closeSync(open.fd);}
}

function optionsFor(options:EncodingOptions,size:number) {
  if(!options||!['gzip','zstd'].includes(options.codec)||!['whole','chunked'].includes(options.mode)||!integer(size))fail('invalid encoding options');
  const blockBytes=options.mode==='whole'?Math.max(1,size):(options.blockBytes??DEFAULT_STORAGE_BLOCK);
  if(!integer(blockBytes,1)||blockBytes>(options.mode==='whole'?MAX_WHOLE_BODY:MAX_BLOCK)||Math.ceil(size/blockBytes)>MAX_BLOCKS)fail('encoding limits exceeded');
  if(options.expected&&(!integer(options.expected.bytes)||!hex(options.expected.sha256)||options.expected.bytes!==size))fail('expected logical size mismatch');
  return blockBytes;
}

function publish(destination:string,size:number,read:(offset:number,length:number)=>Buffer,assertSource:()=>void,options:EncodingOptions) {
  const blockBytes=optionsFor(options,size),file=path.resolve(destination);
  noLinks(path.dirname(file),true);fs.mkdirSync(path.dirname(file),{recursive:true});noLinks(path.dirname(file));
  const parent=fs.statSync(path.dirname(file)),parentReal=fs.realpathSync(path.dirname(file));
  const temp=path.join(parentReal,'.'+path.basename(file)+'.'+randomUUID()+'.partial');
  const fd=fs.openSync(temp,'wx');let position=0;
  const write=(bytes:Buffer)=>{let done=0;while(done<bytes.length){const n=fs.writeSync(fd,bytes,done,bytes.length-done,position+done);if(!n)fail('short write');done+=n;}position+=bytes.length;};
  try {
    write(MAGIC);const blocks:Block[]=[],hash=createHash('sha256');
    for(let offset=0;offset<size;offset+=blockBytes) {
      const raw=read(offset,Math.min(blockBytes,size-offset));if(raw.length!==Math.min(blockBytes,size-offset))fail('incomplete source');
      hash.update(raw);
      const encoded=options.codec==='gzip'?gzipSync(raw,{level:6}):zstdCompressSync(raw,{params:{[constants.ZSTD_c_compressionLevel]:3,[constants.ZSTD_c_checksumFlag]:1}});
      blocks.push({rawOffset:offset,rawBytes:raw.length,rawSha256:digest(raw),offset:position,bytes:encoded.length,sha256:digest(encoded)});
      write(encoded);
    }
    const logicalSha256=hash.digest('hex');
    if(options.expected&&logicalSha256!==options.expected.sha256)fail('expected logical digest mismatch');
    assertSource();
    const index:Index={version:1,format:'cohavero-blocks',codec:options.codec,mode:options.mode,blockBytes,logicalBytes:size,logicalSha256,blocks};
    const encoded=Buffer.from(JSON.stringify(index));if(encoded.length>MAX_INDEX)fail('index size limit');
    const indexOffset=position,indexSha256=digest(encoded);write(encoded);
    const footer=Buffer.alloc(FOOTER_BYTES);FOOTER.copy(footer);footer.writeBigUInt64LE(BigInt(indexOffset),8);
    footer.writeBigUInt64LE(BigInt(encoded.length),16);Buffer.from(indexSha256,'hex').copy(footer,24);write(footer);
    fs.fsyncSync(fd);
    const result=descriptor(index,file,indexSha256,position);
    // Decode the private complete object before publication. No metadata points to partial output.
    verifyEncodedFile({...result,file:temp});
    assertSource();noLinks(path.dirname(file));
    const currentParent=fs.statSync(path.dirname(file));
    if(currentParent.dev!==parent.dev||currentParent.ino!==parent.ino||fs.realpathSync(path.dirname(file))!==parentReal)fail('publication parent changed');
    try {fs.linkSync(temp,file);}catch(error:any) {
      if(error.code!=='EEXIST')throw error;
      // Existing final object is never replaced. A retry inspects and verifies its complete identity.
      const existing=inspectEncodedFile(file);
      if(existing.logicalBytes!==size||existing.logicalSha256!==logicalSha256||existing.codec!==options.codec||existing.indexSha256!==indexSha256)fail('published object conflicts');
      verifyEncodedFile(existing);return existing;
    }
    fs.fsyncSync(fd); // Flush again after the final name has been published.
    return result;
  } finally {
    fs.closeSync(fd);
    // Own unpublished temp only; never delete raw inputs or an existing final object.
    if(fs.existsSync(temp))fs.unlinkSync(temp);
  }
}

/** Offline/operator writer. Does not switch SQL metadata or remove the raw original. */
export function publishEncodedFile(source:string,destination:string,options:EncodingOptions):EncodedBlockStorage {
  if(path.resolve(source).toLowerCase()===path.resolve(destination).toLowerCase())fail('source and destination must differ');
  const open=openStable(source);
  try {return publish(destination,open.stat.size,(offset,length)=>exact(open.fd,offset,length),()=>assertStable(open),options);}
  finally {fs.closeSync(open.fd);}
}
/** Event writer calls this before committing its unchanged event URL/metadata. */
export function publishEncodedBuffer(destination:string,bytes:Buffer,options:EncodingOptions):EncodedBlockStorage {
  return publish(destination,bytes.length,(offset,length)=>bytes.subarray(offset,offset+length),()=>{},options);
}
