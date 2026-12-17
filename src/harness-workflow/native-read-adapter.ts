import fs from 'node:fs';import path from 'node:path';
import type {HistoryRepository} from '../harness-history/repository.ts';
import {NativeIncremental} from './native-incremental.ts';
import {registeredNativeSource,bootstrapPresentation} from './native-bootstrap.ts';

/** Existing HTTP read actions may ingest bounded source bytes, never native execution or queue entries. */
export function canonicalNativeReader(repo:HistoryRepository,runtime:string) {
  const config=repo.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any;
  if(!config)return null;
  const roots=JSON.parse(config.value);if(roots.version!==1)throw Error('Unsupported native source roots');
  const artifactRoot=path.join(runtime,'native-append-artifacts');fs.mkdirSync(artifactRoot,{recursive:true});
  return new NativeIncremental(repo,{approvedRoots:roots.approvedRoots,artifactRoot});
}
export function refreshBoundNative(repo:HistoryRepository,runtime:string,binding:{engine:string;profile:string;sessionId:string|null},expanded=false) {
  if(!binding.sessionId)return {status:'unknown',reason:'native_session_unbound'};
  if(!repo.db.prepare("SELECT 1 FROM sqlite_master WHERE name='harness_native_sources'").get())return {status:'unknown',reason:'source_not_registered'};
  const state=registeredNativeSource(repo,binding);
  const row=state?{id:state.id}:null;
  if(!row)return {status:'unknown',reason:'source_not_registered'};
  if(state?.bootstrap&&(state.status==='unknown'||!['ready','partial'].includes(state.bootstrap.phase)))return bootstrapPresentation(state)!;
  let result:any;try{const reader=canonicalNativeReader(repo,runtime);result=reader?reader.refresh(row.id,expanded?{maxBytes:16*1024*1024,maxRecords:1024,maxMillis:1000}:{}):{status:'unknown',reason:'roots_not_registered'};}
  catch{result={status:'unknown',reason:'registered_source_root_unavailable'};}
  const limited=['partial','limited'].includes(result.status),canExpand=limited&&!expanded;
  return {...result,sourceId:row.id,expanded,
    ...(canExpand?{action:{method:'POST',path:'/api/history/v1/native-refresh',body:{sourceId:row.id,budget:'expanded'},label:'Read large entry'}}:{}),
    ...(limited?{warning:expanded?'Some new data remains unread within the 16 MiB / 1 s limit. Saved history is not considered complete; a separate large-entry import is required.':'Some new data remains unread. You can explicitly read a larger chunk.'}:{}),
    launchAuthority:false};
}
