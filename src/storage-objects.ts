import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import type {DatabaseSync} from 'node:sqlite';
import {createStorageReadStream,inspectEncodedFile,type StorageRef} from './storage-codec.ts';
import {isSqliteContent,inspectContent} from './content-storage.ts';
import {isNativeArchive,readNativeArchiveRange} from './native-archive-storage.ts';
import {mainEventBodyStorage} from './harness-history/event-body-reference.ts';
import {readCanonicalArtifact} from './harness-workflow/artifact-read.ts';

/** Resolve the authoritative content.sqlite database path beside the main workspace DB. */
export function contentDatabasePath(db:DatabaseSync,fallback:string) {
  const main=(db.prepare('PRAGMA database_list').all() as any[]).find(x=>x.name==='main');
  return path.join(main?.file?path.dirname(main.file):fallback,'content.sqlite');
}

export function eventBodyPath(dataRoot:string,url:string) {
  const match=/^\/api\/conversations\/([0-9a-f-]{36})\/event-body\/([0-9a-f-]{36})$/i.exec(url);
  if(!match)throw Error('Invalid retained event body URL');
  return path.join(dataRoot,'event-bodies',match[1],match[2]+'.json');
}
/** A committed v1 encoded event body (.cvo) is authoritative. Corruption never falls back to raw. */
export function eventBodyStorage(file:string) {
  try {fs.lstatSync(file+'.cvo');}catch(error:any) {if(error.code==='ENOENT')return undefined;throw error;}
  return inspectEncodedFile(file+'.cvo');
}
/** Main has authority once a typed ref is published; only absent mappings use legacy sidecars. */
export function resolveEventBodyStorage(db:DatabaseSync,dataRoot:string,url:string):StorageRef|undefined {
  const mapped=mainEventBodyStorage(db,url);return mapped===undefined?eventBodyStorage(eventBodyPath(dataRoot,url)):mapped;
}
export interface RetainedObject {file:string;storage?:StorageRef;bytes?:number;sha256?:string;filename:string;mime:string;}
export function retainedLegacyImage(db:DatabaseSync,namespace:string,image:any):RetainedObject|null {
  if(!image||typeof image.archive!=='string'||typeof image.relative_path!=='string')return null;
  const suffix=':'+image.archive+':images';if(!namespace.endsWith(suffix))return null;
  const row=db.prepare('SELECT metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(namespace.slice(0,-suffix.length)+':collections',image.archive) as any;
  const root=row&&JSON.parse(row.metadata_json).legacyCollection?.original_root;if(!root)return null;
  const file=path.resolve(root,image.relative_path),relative=path.relative(root,file);
  if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)||path.isAbsolute(image.relative_path))throw Error('Invalid retained image path');
  return {file,storage:image.storage,bytes:image.bytes,sha256:image.sha256,filename:image.name,mime:image.mime||'application/octet-stream'};
}
export function retainedObject(kind:string,m:any,dataRoot:string):RetainedObject|null {
  if(m.eventPayload?.storage){const p=m.eventPayload;return {file:'',storage:p.storage,bytes:p.bytes,sha256:p.sha256,filename:'event.json',mime:p.mime||'application/json'};}
  if(m.nativeImage?.storage){const p=m.nativeImage;return {file:'',storage:p.storage,bytes:p.bytes,sha256:p.sha256,filename:'image',mime:p.mime||'application/octet-stream'};}
  const native=m.nativeSnapshot??m.nativeAppend;
  if(native) return {file:native.file,storage:native.storage,bytes:native.sourceBytes??native.bytes,sha256:native.sha256,filename:'original.jsonl',mime:'application/x-ndjson; charset=utf-8'};
  if(kind==='source_snapshot'&&m.file)return {file:m.file,storage:m.storage,sha256:m.sha256,filename:'source.sqlite',mime:'application/vnd.sqlite3'};
  if(m.legacyAttachment) {const a=m.legacyAttachment;return {file:a.path,storage:a.storage,bytes:a.size,sha256:a.sha256,filename:a.name,mime:a.mime||'application/octet-stream'};}
  if(kind==='event_body'&&m.path) {
    const file=eventBodyPath(dataRoot,m.path),storage=m.storage??eventBodyStorage(file);
    return {file,storage,bytes:m.logicalBytes??storage?.logicalBytes,sha256:m.sha256??storage?.logicalSha256,filename:'event.json',mime:'application/json; charset=utf-8'};
  }
  return null;
}
export function storageExport(db:DatabaseSync,ref:{namespace:string;id:string},dataRoot:string) {
  const row=db.prepare('SELECT kind,metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(ref.namespace,ref.id) as any;
  if(!row)throw Object.assign(Error('Storage object not found'),{status:404});
  const metadata=JSON.parse(row.metadata_json);
  if(metadata.eventPayload?.projectedSourceRef){
    const reconstructed=readCanonicalArtifact(db,ref,true) as {content:Buffer;bytes:number;sha256:string;mime:string};
    return {
      stream:Readable.from([reconstructed.content],{objectMode:false,highWaterMark:65536}),
      bytes:reconstructed.bytes,
      sha256:reconstructed.sha256,
      filename:'event.json',
      mime:reconstructed.mime||'application/json',
    };
  }
  const item=retainedObject(row.kind,metadata,dataRoot)??retainedLegacyImage(db,ref.namespace,metadata.legacyImage);
  if(!item)throw Object.assign(Error('This object has no retained whole-file export'),{status:409});
  const storage=item.storage;let bytes:number;
  if(isSqliteContent(storage)){inspectContent(storage);bytes=storage.logicalBytes;}
  else if(isNativeArchive(storage)){readNativeArchiveRange(storage,0,0);bytes=storage.logicalBytes;}
  else {const stat=fs.lstatSync(storage?.file??item.file);if(stat.isSymbolicLink()||!stat.isFile())throw Error('Invalid retained object');bytes=storage?.logicalBytes??stat.size;}
  if(item.bytes!==undefined&&item.bytes!==bytes||storage&&item.sha256&&storage.logicalSha256!==item.sha256)throw Error('Retained logical identity differs');
  const stream=Readable.from((async function*(){
    const hash=createHash('sha256');let count=0;
    for await(const chunk of createStorageReadStream(item.file,storage)){hash.update(chunk);count+=chunk.length;yield chunk;}
    if(count!==bytes||item.sha256&&hash.digest('hex')!==item.sha256)throw Error('Retained export checksum mismatch');
  })(),{objectMode:false,highWaterMark:65536});
  return {stream,bytes,sha256:item.sha256??storage?.logicalSha256,filename:path.basename(item.filename).replace(/[\x00-\x1f\x7f"\\/]/g,'_'),mime:item.mime};
}
