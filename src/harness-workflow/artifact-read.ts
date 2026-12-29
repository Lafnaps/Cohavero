import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Ref} from '../harness-history/types.ts';
import {transcriptMessage} from '../message-transcript-format.ts';
import {readStorageRange, type StorageRef} from '../storage-codec.ts';
import {readColdItem} from '../cold-history.ts';
import {reconstructNativeEventPayload} from './native-record-projection.ts';

function fail(s:string,status=409):never{throw Object.assign(Error(s),{status});}
export function readVerifiedArtifactFile(filename:string,sha256:string,size:number,limit=256*1024*1024) {
  const file=path.resolve(filename);let current=path.parse(file).root;
  for(const part of file.slice(current.length).split(path.sep).filter(Boolean)) {current=path.join(current,part);if(fs.lstatSync(current).isSymbolicLink())fail('Linked artifact source is not allowed');}
  const before=fs.statSync(file);if(!before.isFile()||before.size!==size||before.size>limit)fail('Artifact size changed or exceeds download limit');
  const bytes=fs.readFileSync(file),after=fs.statSync(file);
  if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||createHash('sha256').update(bytes).digest('hex')!==sha256)fail('Artifact changed or digest mismatch');
  return bytes;
}
/** Lazy exact record retrieval from an SQL-owned occurrence/observation; HTTP never supplies a file path or range. */
export function readNativeSourcePayload(db:DatabaseSync,ref:Ref,observation=false) {
  let payloadJson:string|undefined;
  const row=observation?db.prepare('SELECT payload_json FROM history_observations WHERE namespace=? AND id=?').get(ref.namespace,ref.id)
    :db.prepare('SELECT payload_json FROM history_source_occurrences WHERE source_namespace=? AND occurrence_id=?').get(ref.namespace,ref.id);
  if(row)payloadJson=(row as any).payload_json;
  else {
    const cold=readColdItem(db,observation?'observation':'source_occurrence',ref.namespace,ref.id);
    if(cold)payloadJson=typeof cold.item.payload_json==='string'?cold.item.payload_json:JSON.stringify(cold.item.payload??cold.item);
  }
  if(!payloadJson)fail('Source evidence not found',404);
  const proof=JSON.parse(payloadJson);
  return readNativeRange(db,proof);
}
function readNativeRange(db:DatabaseSync,proof:any) {
  if(!proof.artifact||!Number.isSafeInteger(proof.byteOffset)||!Number.isSafeInteger(proof.byteLength)||proof.byteLength<0||proof.byteLength>64*1024*1024||!/^[a-f0-9]{64}$/.test(proof.sha256||''))fail('Exact source byte range is unavailable');
  const a=db.prepare('SELECT metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(proof.artifact.namespace,proof.artifact.id) as any;
  if(!a)fail('Retained source artifact missing');const metadata=JSON.parse(a.metadata_json),source=metadata.nativeSnapshot||metadata.nativeAppend;
  if(!source)fail('Source artifact is not a retained native original');
  const offset=proof.byteOffset-(metadata.nativeAppend?source.sourceStartOffset:0),size=source.sourceBytes??source.bytes;
  if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(size)||offset<0||offset+proof.byteLength>size)fail('Source range outside retained artifact');
  const storage=source.storage as StorageRef|undefined;
  if(storage&&(storage.logicalBytes!==size||storage.logicalSha256!==source.sha256))fail('Encoded source identity mismatch');
  const bytes=readStorageRange(source.file,storage,offset,proof.byteLength);
  if(createHash('sha256').update(bytes).digest('hex')!==proof.sha256)fail('Source record digest mismatch');
  return {mime:'application/json',content:bytes,sha256:proof.sha256};
}
export function readCanonicalArtifact(db:DatabaseSync,ref:Ref,content=false) {
  let row=db.prepare('SELECT kind,metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(ref.namespace,ref.id) as any;
  if(!row){
    const coldRaw=readColdItem(db,'gemini_raw',ref.namespace,ref.id);
    if(coldRaw){
      row={kind:coldRaw.item.kind||'source_snapshot',metadata_json:typeof coldRaw.item.metadata_json==='string'?coldRaw.item.metadata_json:JSON.stringify(coldRaw.item.metadata??coldRaw.item)};
    }
  }
  if(!row)fail('Artifact not found',404);
  const metadata=JSON.parse(row.metadata_json),a=metadata.legacyAttachment;
  if(metadata.legacyImage?.storage){const a=metadata.legacyImage,info={ref,kind:row.kind,name:a.name||ref.id,mime:a.mime||'application/octet-stream',sha256:a.sha256,bytes:a.bytes,availability:'retained'};if(!content)return info;const bytes=readStorageRange('',a.storage,0,a.bytes);if(bytes.length!==a.bytes||createHash('sha256').update(bytes).digest('hex')!==a.sha256)fail('Legacy image digest mismatch');return {...info,content:bytes};}
  if(metadata.eventPayload){
    const a=metadata.eventPayload,info={ref,kind:row.kind,name:ref.id,mime:a.mime||'application/json',sha256:a.sha256,bytes:a.bytes,availability:'retained'};
    if(!content)return info;
    if(a.projectedSourceRef){
      const psr=a.projectedSourceRef;
      const rawRecord=readNativeRange(db,psr);
      const bytes=reconstructNativeEventPayload(psr.engine,rawRecord.content,{suffix:psr.suffix,publicMessage:!!psr.publicMessage,projectedBytes:a.bytes,projectedSha256:a.sha256});
      return {...info,content:bytes};
    }
    const bytes=readStorageRange('',a.storage,0,a.bytes);
    if(bytes.length!==a.bytes||createHash('sha256').update(bytes).digest('hex')!==a.sha256)fail('Event payload digest mismatch');
    return {...info,content:bytes};
  }
  if(metadata.nativeImage) {
    const image=metadata.nativeImage,info={ref,kind:row.kind,name:ref.id,mime:image.mime,sha256:image.sha256,bytes:image.bytes,availability:'retained'};
    if(!content)return info;
    if(image.storage){const bytes=readStorageRange('',image.storage,0,image.bytes);if(bytes.length!==image.bytes||createHash('sha256').update(bytes).digest('hex')!==image.sha256)fail('Native image digest mismatch');return {...info,content:bytes};}
    const record=readNativeRange(db,image.source),images=transcriptMessage(JSON.parse(record.content.toString('utf8')),true)?.images||[],data=images[image.index];
    if(!data)fail('Retained native image is unavailable');const bytes=Buffer.from(data.slice(data.indexOf(',')+1),'base64');
    if(bytes.length!==image.bytes||createHash('sha256').update(bytes).digest('hex')!==image.sha256)fail('Native image digest mismatch');
    return {...info,content:bytes};
  }
  const raw=metadata.nativePayload;
  if(raw) {
    const bytes=Buffer.from(raw.bytesBase64||'','base64'),sha256=String(raw.hash||raw.sha256).replace(/^sha256:/,'');
    const info={ref,kind:row.kind,name:ref.id+'.json',mime:'application/json',sha256,bytes:bytes.length,availability:'retained'};
    if(!content)return info;
    if(createHash('sha256').update(bytes).digest('hex')!==sha256)fail('Retained artifact digest mismatch');
    return {...info,content:bytes};
  }
  if(!a || !/^[a-f0-9]{64}$/i.test(a.sha256||'') || !Number.isSafeInteger(a.size)||a.size<0)
    return content?fail('Exact downloadable artifact evidence is unavailable'):{ref,kind:row.kind,availability:'unknown'};
  const info={ref,kind:row.kind,name:a.name,mime:a.mime||'application/octet-stream',sha256:a.sha256,bytes:a.size,availability:'source_reference'};
  if(!content)return info;
  const bytes=a.storage?readStorageRange(a.path||'',a.storage,0,a.size):readVerifiedArtifactFile(a.path,a.sha256,a.size);
  if(bytes.length!==a.size||createHash('sha256').update(bytes).digest('hex')!==a.sha256)fail('Attachment digest mismatch');
  return {...info,content:bytes};
}
