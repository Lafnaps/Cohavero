import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {zstdDecompressSync} from 'node:zlib';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const stamp=(s:fs.BigIntStats)=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
const fail=(code:string,detail:string):never=>{throw Object.assign(Error(code+': '+detail+'; native resume not authorized'),{code,nativeHistory:true,status:409});};
function files(root:string):string[] {
  if(!fs.existsSync(root))return [];
  const s=fs.lstatSync(root);if(!s.isDirectory()||s.isSymbolicLink())return fail('CodexNativeHistoryInvalid','linked/non-directory sessions root');
  return fs.readdirSync(root,{withFileTypes:true}).flatMap(d=>{
    if(d.isSymbolicLink())return [];
    const f=path.join(root,d.name);return d.isDirectory()?files(f):d.isFile()?[f]:[];
  });
}
function stable(file:string) {
  const before=fs.lstatSync(file,{bigint:true});
  if(!before.isFile()||before.isSymbolicLink())return fail('CodexNativeHistoryInvalid','non-regular transcript');
  const bytes=fs.readFileSync(file);
  if(stamp(before)!==stamp(fs.lstatSync(file,{bigint:true}))||BigInt(bytes.length)!==before.size)
    return fail('CodexNativeHistoryChanged','transcript changed during read');
  return {file,bytes,stamp:stamp(before)};
}
function header(bytes:Buffer,id:string) {
  const end=bytes.indexOf(10),line=bytes.subarray(0,end<0?bytes.length:end).toString('utf8').replace(/^\uFEFF/,'');
  const row=JSON.parse(line);
  if(row?.type!=='session_meta'||row.payload?.id!==id)throw Error('session_meta id mismatch');
  return row;
}
function candidates(profileRoot:string,id:string) {
  if(!path.isAbsolute(profileRoot)||!uuid.test(id))return fail('CodexNativeHistoryInvalid','exact absolute profile and session ID required');
  const all=files(path.join(profileRoot,'sessions'));
  return {plain:all.filter(f=>path.basename(f).startsWith('rollout-')&&f.endsWith('-'+id+'.jsonl')),
    compressed:all.filter(f=>path.basename(f).startsWith('rollout-')&&f.endsWith('-'+id+'.jsonl.zst'))};
}
function archive(file:string,id:string) {
  const source=stable(file),decoded=zstdDecompressSync(source.bytes);
  return {...source,decoded,header:header(decoded,id)};
}
function hasUserMarker(bytes:Buffer,marker:string) {
  if(!marker)return false;
  // Match the existing binding evidence: only user messages, never metadata,
  // assistant output or tool text containing the launch marker.
  for(const line of bytes.subarray(0,8388608).toString('utf8').split('\n').slice(1)) {
    try {
      const row=JSON.parse(line),p=row.payload;
      if(row.type==='response_item'&&p?.role==='user'&&Array.isArray(p.content)&&
        p.content.some((part:any)=>typeof part.text==='string'&&part.text.includes(marker)))return true;
      if(row.type==='event_msg'&&p?.type==='user_message'&&typeof p.message==='string'&&p.message.includes(marker))return true;
    }catch{}
  }
  return false;
}
/** Inspection only. Binding/Save may accept the archive path without changing
 * native representations. The history readers never call the write preparation. */
export function inspectCodexNative(profileRoot:string,id:string,marker='') {
  try {
    const found=candidates(profileRoot,id);
    if(found.plain.length>1)return fail('CodexNativeHistoryAmbiguous',id);
    if(found.plain.length===1) {
      const source=stable(found.plain[0]);return {path:source.file,format:'jsonl',header:header(source.bytes,id),
        markerFound:hasUserMarker(source.bytes,marker)};
    }
    const valid=found.compressed.flatMap(file=>{try{return [archive(file,id)];}catch{return [];}});
    if(valid.length!==1)return fail(valid.length>1?'CodexNativeHistoryAmbiguous':found.compressed.length?'CodexNativeHistoryInvalid':'CodexNativeHistoryMissing',id);
    const source=valid[0];return {path:source.file,format:'jsonl.zst',header:source.header,
      markerFound:hasUserMarker(source.decoded,marker)};
  }catch(error:any){if(error.nativeHistory)throw error;return fail('CodexNativeHistoryInvalid',id);}
}
function syncFile(file:string,bytes:Buffer) {
  const fd=fs.openSync(file,'wx');try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
/** Existing write/resume boundary only. Archive copy precedes publication and
 * source removal. Exclusive link promotion is atomic and cannot replace a
 * competing writer, unlike Node's renameSync. Both names are on the same volume. */
export function prepareCodexNativeFile(profileRoot:string,id:string,cacheRoot:string):string {
  try {
    const found=candidates(profileRoot,id);
    if(found.plain.length>1)return fail('CodexNativeHistoryAmbiguous',id);
    if(found.plain.length===1&&!found.compressed.length)return found.plain[0]; // preserve existing plain behavior
    const valid=found.compressed.flatMap(file=>{try{return [archive(file,id)];}catch{return [];}});
    if(valid.length!==1)return fail(valid.length>1?'CodexNativeHistoryAmbiguous':found.compressed.length?'CodexNativeHistoryInvalid':'CodexNativeHistoryMissing',id);
    // A damaged extra representation must not remain beside the resumed writer.
    if(found.compressed.length!==1)return fail('CodexNativeHistoryAmbiguous','additional archive representations for '+id);
    const source=valid[0],dest=source.file.slice(0,-4),existing=found.plain[0];
    if(existing&&(path.resolve(existing)!==path.resolve(dest)||!stable(existing).bytes.equals(source.decoded)))
      return fail('CodexNativeHistoryConflict','plain/archive differ; both preserved');
    if(!path.isAbsolute(cacheRoot))return fail('CodexNativeHistoryInvalid','exact cache root required');
    fs.mkdirSync(cacheRoot,{recursive:true});
    const sessions=fs.realpathSync(path.join(profileRoot,'sessions')),cache=fs.realpathSync(cacheRoot),relative=path.relative(sessions,cache);
    if(relative===''||!relative.startsWith('..')&&!path.isAbsolute(relative))return fail('CodexNativeHistoryInvalid','archive cache must be outside sessions');
    const backupDir=path.join(cache,'codex-native-archives',hash(Buffer.from(fs.realpathSync(profileRoot))).slice(0,24),id,randomUUID());
    fs.mkdirSync(backupDir,{recursive:true});
    const backup=path.join(backupDir,path.basename(source.file)),backupTmp=backup+'.tmp';
    syncFile(backupTmp,source.bytes);fs.renameSync(backupTmp,backup);
    if(!stable(backup).bytes.equals(source.bytes))return fail('CodexNativeHistoryRestoreFailed','archive backup verification failed; source preserved');
    if(stable(source.file).stamp!==source.stamp)return fail('CodexNativeHistoryChanged','archive changed; backup retained at '+backup);
    if(!existing) {
      const temp=dest+'.workspace-restore-'+randomUUID();
      syncFile(temp,source.decoded);
      // EEXIST/unsupported-link is a deterministic refusal. Keep the original,
      // backup and temp for inspection; never remove an unowned destination.
      fs.linkSync(temp,dest);fs.unlinkSync(temp);
    }
    if(!stable(dest).bytes.equals(source.decoded)||stable(source.file).stamp!==source.stamp)
      return fail('CodexNativeHistoryChanged','representations changed; source and backup retained');
    fs.unlinkSync(source.file);
    if(fs.existsSync(source.file))return fail('CodexNativeHistoryRestoreFailed','archive removal unconfirmed; backup retained');
    return dest;
  }catch(error:any){
    if(error.nativeHistory)throw error;
    return fail('CodexNativeHistoryRestoreFailed',String(error.code||'filesystem failure')+' for '+id+'; source/backup retained');
  }
}
