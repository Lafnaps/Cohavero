import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {zstdDecompressSync} from 'node:zlib';
import type {Profile,Conversation} from './types.ts';
import {nativeProjection,cacheStamp} from './native-cache.ts';

/** Locate the physical native transcript file without materializing a viewing projection. */
export function locateNativeSourceFile(profile:Profile,id:string):{file:string;compressed:boolean} {
  if(profile.engine==='gemini')throw Object.assign(Error('Gemini original is opaque SQLite; use retained ACP observations'),{code:'NATIVE_FORMAT_UNSUPPORTED'});
  if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))throw Error('Invalid history ID');
  const root=path.join(profile.path,profile.engine==='codex'?'sessions':'projects');
  const plain:string[]=[],compressed:string[]=[];
  function walk(dir:string) {
    if(!fs.existsSync(dir))return;
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      if(entry.isSymbolicLink())continue;
      const name=path.join(dir,entry.name);
      if(entry.isDirectory())walk(name);
      else if(profile.engine==='codex'?entry.name.endsWith('-'+id+'.jsonl'):entry.name===id+'.jsonl')plain.push(name);
      else if(profile.engine==='codex' && entry.name.endsWith('-'+id+'.jsonl.zst'))compressed.push(name);
    }
  }
  walk(root);
  if(plain.length===1)return {file:plain[0],compressed:false};
  if(plain.length>1||compressed.length>1)throw Error('Multiple files found for the same session');
  if(!compressed.length)throw Object.assign(Error('Saved session file is missing on the server'),{code:'NATIVE_HISTORY_MISSING'});
  return {file:compressed[0],compressed:true};
}

export interface NativeLocateControl {
  signal?: AbortSignal;
  deadline?: number;
}
function checkNativeLocateControl(options?: NativeLocateControl): void {
  if (options?.signal?.aborted) {
    throw Object.assign(Error('Backup request aborted by client'), {name: 'AbortError', code: 'BACKUP_ABORTED'});
  }
  if (options?.deadline !== undefined && Date.now() >= options.deadline) {
    throw Object.assign(Error('Backup export timeout'), {code: 'BACKUP_TIMEOUT'});
  }
}

/** Async variant of locateNativeSourceFile to avoid blocking the manager event loop during backup. */
export async function locateNativeSourceFileAsync(
  profile:Profile,
  id:string,
  options?:NativeLocateControl,
):Promise<{file:string;compressed:boolean}> {
  checkNativeLocateControl(options);
  if(profile.engine==='gemini')throw Object.assign(Error('Gemini original is opaque SQLite; use retained ACP observations'),{code:'NATIVE_FORMAT_UNSUPPORTED'});
  if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))throw Error('Invalid history ID');
  const root=path.join(profile.path,profile.engine==='codex'?'sessions':'projects');
  const plain:string[]=[],compressed:string[]=[];
  async function walk(dir:string) {
    checkNativeLocateControl(options);
    let entries:fs.Dirent[];
    try { entries = await fs.promises.readdir(dir,{withFileTypes:true}); }
    catch(error:any){ if(error?.code==='ENOENT')return; throw error; }
    checkNativeLocateControl(options);
    for(const entry of entries) {
      checkNativeLocateControl(options);
      if(entry.isSymbolicLink())continue;
      const name=path.join(dir,entry.name);
      if(entry.isDirectory())await walk(name);
      else if(profile.engine==='codex'?entry.name.endsWith('-'+id+'.jsonl'):entry.name===id+'.jsonl')plain.push(name);
      else if(profile.engine==='codex' && entry.name.endsWith('-'+id+'.jsonl.zst'))compressed.push(name);
    }
  }
  await walk(root);
  checkNativeLocateControl(options);
  if(plain.length===1)return {file:plain[0],compressed:false};
  if(plain.length>1||compressed.length>1)throw Error('Multiple files found for the same session');
  if(!compressed.length)throw Object.assign(Error('Saved session file is missing on the server'),{code:'NATIVE_HISTORY_MISSING'});
  return {file:compressed[0],compressed:true};
}

// Reading history needs no login. Compressed sources stay unchanged; only the
// reading projection is materialized in the application's Cache.
export function readableNativeFile(cfg:{cache:string},profile:Profile,id:string) {
  const located=locateNativeSourceFile(profile,id);
  if(!located.compressed)return located.file;
  const source=located.file,stat=fs.statSync(source,{bigint:true});
  if(stat.size>64n*1024n*1024n)throw Error('Compressed history is too large to view');
  // Filesystems can report identical timestamps for rapid same-size rewrites.
  // Hash compressed bytes in bounded memory before reusing a projection.
  const hash=createHash('sha256'),fd=fs.openSync(source,'r'),chunk=Buffer.alloc(65536);let total=0;
  try {
    while(true){const count=fs.readSync(fd,chunk,0,chunk.length,null);if(!count)break;total+=count;
      if(total>64*1024*1024)throw Error('Compressed history is too large to view');hash.update(chunk.subarray(0,count));}
  }finally{fs.closeSync(fd);}
  if(BigInt(total)!==stat.size||JSON.stringify(cacheStamp(stat))!==JSON.stringify(cacheStamp(fs.statSync(source,{bigint:true}))))throw Error('History changed during read');
  const digest=hash.digest('hex');
  const key=createHash('sha256').update(JSON.stringify([fs.realpathSync(source),profile.engine,id])).digest('hex');
  return nativeProjection(cfg.cache,key,[...cacheStamp(stat),digest],()=>{
  const compressedBytes=fs.readFileSync(source);
  if(createHash('sha256').update(compressedBytes).digest('hex')!==digest)throw Error('History changed during read');
  const bytes=zstdDecompressSync(compressedBytes,{maxOutputLength:256*1024*1024});
  const after=fs.statSync(source,{bigint:true});
  if(JSON.stringify(cacheStamp(stat))!==JSON.stringify(cacheStamp(after)))throw Error('History changed during read');
  const newline=bytes.indexOf(10),first=JSON.parse(bytes.subarray(0,newline<0?bytes.length:newline).toString('utf8'));
  if(first.type!=='session_meta'||first.payload?.id!==id)throw Error('History belongs to a different session');
  return bytes;
  });
}

function resolveWithCanonicalFallback<T>(
  c:Conversation,
  probe:(profileId:string)=>T,
):{result:T;profile:string} {
  if(c.engine==='gemini')throw Object.assign(Error('Gemini original is opaque SQLite; no JSONL/profile fallback'),{code:'NATIVE_FORMAT_UNSUPPORTED'});
  try{return {result:probe(c.profile),profile:c.profile};}
  catch(error:any){
    if(error.code!=='NATIVE_HISTORY_MISSING'||c.runFile||c.nativePath||!c.project||!c.entity)throw error;
    let binding:any;
    try{binding=JSON.parse(c.canonicalBinding||'');}catch{throw error;}
    const source=binding?.[2];
    if(!Array.isArray(binding)||binding[1]!==c.nativeId||typeof source!=='string'||source===c.profile||!new RegExp('^\\.'+c.engine+'(?:-[\\w-]+)?$').test(source))throw error;
    return {result:probe(source),profile:source};
  }
}

async function resolveWithCanonicalFallbackAsync<T>(
  c:Conversation,
  probe:(profileId:string)=>Promise<T>,
  options?:NativeLocateControl,
):Promise<{result:T;profile:string}> {
  checkNativeLocateControl(options);
  if(c.engine==='gemini')throw Object.assign(Error('Gemini original is opaque SQLite; no JSONL/profile fallback'),{code:'NATIVE_FORMAT_UNSUPPORTED'});
  try{return {result:await probe(c.profile),profile:c.profile};}
  catch(error:any){
    checkNativeLocateControl(options);
    if(error.code!=='NATIVE_HISTORY_MISSING'||c.runFile||c.nativePath||!c.project||!c.entity)throw error;
    let binding:any;
    try{binding=JSON.parse(c.canonicalBinding||'');}catch{throw error;}
    const source=binding?.[2];
    if(!Array.isArray(binding)||binding[1]!==c.nativeId||typeof source!=='string'||source===c.profile||!new RegExp('^\\.'+c.engine+'(?:-[\\w-]+)?$').test(source))throw error;
    return {result:await probe(source),profile:source};
  }
}

/** Resolve source profile and physical representation for streaming backup without viewing size caps. */
export function resolveConversationNativeSource(cfg:{userRoot:string},c:Conversation) {
  const {result,profile}=resolveWithCanonicalFallback(c,(id)=>
    locateNativeSourceFile({id,engine:c.engine,path:path.join(cfg.userRoot,id),hasLogin:false,model:'',effort:''},c.nativeId!),
  );
  return {...result,profile};
}

/** Async variant of resolveConversationNativeSource for non-blocking backup exports. */
export async function resolveConversationNativeSourceAsync(
  cfg:{userRoot:string},
  c:Conversation,
  options?:NativeLocateControl,
) {
  const {result,profile}=await resolveWithCanonicalFallbackAsync(
    c,
    (id)=>locateNativeSourceFileAsync({id,engine:c.engine,path:path.join(cfg.userRoot,id),hasLogin:false,model:'',effort:''},c.nativeId!,options),
    options,
  );
  return {...result,profile};
}

// A newly opened web chat may select a different account. RUN copies its history
// on first start. Until then, read only the exact source recorded in its binding.
export function conversationNativeFile(cfg:{cache:string,userRoot:string},c:Conversation) {
  const {result,profile}=resolveWithCanonicalFallback(c,(id)=>
    readableNativeFile(cfg,{id,engine:c.engine,path:path.join(cfg.userRoot,id),hasLogin:false,model:'',effort:''},c.nativeId!),
  );
  return {file:result,profile};
}
