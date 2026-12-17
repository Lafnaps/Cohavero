import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {HistoryRepository,canonical} from '../harness-history/repository.ts';
import {transcriptMessage} from '../workspace-insights.ts';
import type {Conversation} from '../types.ts';
import type {Ref} from '../harness-history/types.ts';
import {verifyEncodedFile,type StorageRef} from '../storage-codec.ts';
import {publishMainContent,sqliteStorageWriterEnabled} from '../storage-main-binding.ts';
import {identifyNativeMessage,forwardedMessageId} from '../harness-history/native-identity.ts';
import {nativeInputTextFingerprint,linkNativeDeliveryReceipt} from '../harness-history/native-delivery-identity.ts';
import {projectNativeRecord,projectionSummary,writeNativeEvents,prepareNativeEventPayloads,type PreparedNativeEvents} from './native-record-projection.ts';
import {readNativeSourcePayload} from './artifact-read.ts';

const RAW_FORWARDED_ID_CACHE_LIMIT=8192;
const RAW_FORWARDED_ID_MAX_BYTES=16*1024*1024;
const forwardedIdByRawSha256=new Map<string,string>();
const SERVICE_SENDER_RE=/^AgentWorkspace(?:\s*·\s*.+)?$/i;

function readVerifiedForwardedIdFromOccurrence(
  repo:HistoryRepository,
  occ:{source_namespace:string;occurrence_id:string},
  pl:any,
):string {
  const sha=typeof pl?.sha256==='string'&&/^[a-f0-9]{64}$/.test(pl.sha256)?pl.sha256:'';
  if(!sha||!pl?.artifact||!Number.isSafeInteger(pl?.byteOffset)||!Number.isSafeInteger(pl?.byteLength)||pl.byteLength<1||pl.byteLength>RAW_FORWARDED_ID_MAX_BYTES) {
    return '';
  }
  if(forwardedIdByRawSha256.has(sha))return forwardedIdByRawSha256.get(sha)!;
  try {
    const raw=readNativeSourcePayload(repo.db,{namespace:occ.source_namespace,id:occ.occurrence_id},false);
    if(raw.sha256!==sha)return '';
    const parsed=JSON.parse(raw.content.toString('utf8'));
    const extracted=String(forwardedMessageId(parsed)||'').trim();
    if(forwardedIdByRawSha256.size>=RAW_FORWARDED_ID_CACHE_LIMIT) {
      const oldest=forwardedIdByRawSha256.keys().next().value;
      if(oldest!==undefined)forwardedIdByRawSha256.delete(oldest);
    }
    forwardedIdByRawSha256.set(sha,extracted);
    return extracted;
  } catch {
    return '';
  }
}

export interface NativeSnapshot {
  offlineRoot:string;file:string;sha256:string;engine:'codex'|'claude';profile:string;sessionId:string;
  projectId:string;entityId:string|null;title:string;sourcePath:string;sourceBytes:number;capturedAt:string;
  namespace?:string;
  storage?:StorageRef;
}
export type NativeIdentity=Pick<NativeSnapshot,'engine'|'profile'|'sessionId'|'namespace'>;
/** The single parser/writer for initial copies and bounded observed appends. Caller commits offset and records together. */
export function writeNativeRecord(repo:HistoryRepository,s:NativeIdentity,record:{bytes:Buffer;offset:number;ordinal:number|null;byteIdentity?:boolean},artifact:Ref,revision:string,prepared?:PreparedNativeEvents) {
  const {bytes,offset,ordinal}=record,namespace=s.namespace??nativeNamespace(s.engine,s.profile),conversation={namespace,id:s.sessionId};
  if(!bytes.length)return {messages:0,observations:0};
  let row:any;try{row=JSON.parse(bytes.toString('utf8'));}catch{throw Error('Invalid native JSON at source ordinal '+ordinal);}
  if(ordinal===0&&s.engine==='codex'&&(row.type!=='session_meta'||row.payload?.id!==s.sessionId))throw Error('Codex snapshot session binding mismatch');
  if(s.engine==='claude'&&row.sessionId&&row.sessionId!==s.sessionId)throw Error('Claude snapshot session binding mismatch');
  const source={artifact,byteOffset:offset,byteLength:bytes.length,sha256:hash(bytes),nativeId:row.uuid??row.payload?.id??null,
    nativeTurnId:row.payload?.turn_id??row.turn_id??null,parentNativeId:row.parentUuid??null};
  const publicRow=transcriptMessage(row,true),id=s.sessionId+':'+(record.byteIdentity?'byte:'+offset:ordinal)+':'+source.sha256;
  const projection=projectNativeRecord(s.engine,row,!!publicRow);
  if(publicRow) {
    const ref={namespace,id},old=repo.db.prepare('SELECT 1 FROM history_messages WHERE namespace=? AND id=?').get(namespace,id);
    const {artifact:_artifact,...stableSource}=source;
    const images=(publicRow.images||[]).map((data,index)=>{
      const comma=data.indexOf(','),mime=data.slice(5,comma-7),bytes=Buffer.from(data.slice(comma+1),'base64'),imageRef={namespace:namespace+':images',id:id+':'+index};
      if(!repo.db.prepare('SELECT 1 FROM history_artifacts WHERE namespace=? AND id=?').get(imageRef.namespace,imageRef.id))repo.artifact(imageRef,'image',{nativeImage:{source,index,mime,sha256:hash(bytes),bytes:bytes.length,...(prepared?.get('@image:'+index)?{storage:prepared.get('@image:'+index)!.storage}:{})}});
      return {type:'image',artifact:imageRef,mime,sha256:hash(bytes)};
    });
    const blocks=[{type:'text',text:publicRow.text},{type:'native_source',...stableSource,phase:publicRow.phase},...images];
    const current=old?repo.getMessage(ref).current:undefined,version=current?(canonical(current.blocks)===canonical(blocks)?current.ref.version:current.ref.version+1):1;
    const forwardedId=forwardedMessageId(row);
    const occurrenceId=id+':'+revision+(version>1?':projection-'+version:''),priorOccurrence=repo.db.prepare('SELECT payload_json FROM history_source_occurrences WHERE source_namespace=? AND occurrence_id=?').get(namespace+':jsonl',occurrenceId) as any;
    const occurrencePayload=priorOccurrence?JSON.parse(priorOccurrence.payload_json):{...source,...(forwardedId?{forwardedMessageId:forwardedId}:{}),role:publicRow.role,projection:projectionSummary(projection)};
    repo.recordMessage({ref,conversation,position:record.byteIdentity?offset:ordinal!,kind:publicRow.role as 'user'|'assistant',authorId:null,sourceCreatedAt:publicRow.createdAt||null,receivedAt:null},
      {ref:{...ref,version},blocks,editedAt:current?.ref.version===version?current.editedAt:null,completeness:'complete'},
      {sourceNamespace:namespace+':jsonl',occurrenceId, message:{...ref,version},sourceSurface:s.engine+'-jsonl',sourceSessionId:s.sessionId,
        sourceMessageId:source.nativeId,sourceOrdinal:ordinal,observedAt:null,identityEvidence:source.nativeId?'provider-id-and-exact-source-range':'exact-source-range',payload:occurrencePayload});
    if(priorOccurrence&&(!occurrencePayload.projection||(forwardedId&&!occurrencePayload.forwardedMessageId)))repo.db.prepare('UPDATE history_source_occurrences SET payload_json=? WHERE source_namespace=? AND occurrence_id=? AND payload_json=?').run(canonical({...occurrencePayload,...(forwardedId?{forwardedMessageId:forwardedId}:{}),projection:projectionSummary(projection)}),namespace+':jsonl',occurrenceId,priorOccurrence.payload_json);
    identifyNativeMessage(repo.db,{...ref,version},{engine:s.engine,sessionId:s.sessionId,providerId:source.nativeId,rawSha256:source.sha256,
      turnId:source.nativeTurnId,forwardedId,inputTextSha256:publicRow.role==='user'?nativeInputTextFingerprint(row.payload?.content):null});
    const observations=writeNativeEvents(repo,conversation,id,source,projection,row.timestamp||null,s.engine,prepared,true);
    return {messages:old?0:1,observations,projection:projectionSummary(projection)};
  }
  const type=String(row.type||'unknown'),subtype=String(row.payload?.type||'');
  const observations=writeNativeEvents(repo,conversation,id,source,projection,row.timestamp||null,s.engine,prepared);
  if(s.engine==='codex'&&type==='event_msg'&&subtype==='item_completed')linkNativeDeliveryReceipt(repo.db,namespace,s.sessionId,row,{...source,observationRef:{namespace:namespace+':jsonl-events',id}});
  if(s.engine==='codex'&&type==='event_msg'&&subtype==='token_count'&&row.payload?.turn_id){
    const maxRow=Number((repo.db.prepare('SELECT coalesce(max(rowid),0) AS m FROM history_observations').get() as any).m);
    repo.db.prepare("DELETE FROM history_observations WHERE rowid>? AND conversation_namespace=? AND conversation_id=? AND id<>? AND json_extract(payload_json,'$.providerSubtype')='token_count' AND json_extract(payload_json,'$.nativeTurnId')=?").run(Math.max(0,maxRow-256),conversation.namespace,conversation.id,id,String(row.payload.turn_id));
  }
  if(s.engine==='codex'&&(type==='turn_context'||(type==='event_msg'&&(subtype==='task_complete'||subtype==='turn_aborted')))){
    repo.db.prepare("DELETE FROM history_observations WHERE scope_kind='turn' AND scope_namespace='telemetry-transient' AND scope_id=? AND kind='run'").run(conversation.namespace+':'+conversation.id);
  }
  return {messages:0,observations,projection:projectionSummary(projection)};
}
/** Useful payload staging precedes the main transaction; full native records never enter content.sqlite. */
export function prepareNativeRecord(repo:HistoryRepository,s:NativeIdentity,record:{bytes:Buffer;offset:number;ordinal:number|null;byteIdentity?:boolean},options?:{deferToV5Archive?:boolean}):PreparedNativeEvents|undefined {
 if(!sqliteStorageWriterEnabled(repo.db)||!record.bytes.length)return undefined;
 let row:any;try{row=JSON.parse(record.bytes.toString('utf8'));}catch{throw Error('Invalid native JSON at source ordinal '+record.ordinal);}
 const publicRow=transcriptMessage(row,true),namespace=s.namespace??nativeNamespace(s.engine,s.profile),id=s.sessionId+':'+(record.byteIdentity?'byte:'+record.offset:record.ordinal)+':'+hash(record.bytes);
 const p=projectNativeRecord(s.engine,row,!!publicRow);
 const prepared=prepareNativeEventPayloads(
  p,
  namespace,
  id,
  bytes=>publishMainContent(repo.db,bytes),
  2048,
  options?.deferToV5Archive ? {engine:s.engine,publicMessage:!!publicRow} : undefined,
 );
 for(const [index,data] of (publicRow?.images||[]).entries()){const bytes=Buffer.from(data.slice(data.indexOf(',')+1),'base64'),sha256=hash(bytes);prepared.set('@image:'+index,{artifact:{namespace:namespace+':images',id:id+':'+index},storage:publishMainContent(repo.db,bytes),bytes:bytes.length,sha256});}
 return prepared;
}
const hash=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
function shaFile(file:string):string {
  const h=createHash('sha256'),fd=fs.openSync(file,'r'),buffer=Buffer.alloc(1024*1024);
  try {let n:number;while((n=fs.readSync(fd,buffer,0,buffer.length,null))>0)h.update(buffer.subarray(0,n));}
  finally {fs.closeSync(fd);}
  return h.digest('hex');
}
export const nativeNamespace=(engine:string,profile:string)=>'native:'+engine+':'+profile;
/** Select exactly one local physical source, never a neighbouring host or an
 * arbitrary last row when two current registrations claim the same tuple. */
export function localNativeSource(repo:HistoryRepository,binding:{engine:string;profile:string;sessionId:string|null;hostId?:string;executionHostId?:string}):any|null {
  const host=os.hostname().toLowerCase();
  if(!binding.sessionId||binding.executionHostId||binding.hostId&&binding.hostId.toLowerCase()!==host||!repo.db.prepare("SELECT 1 FROM sqlite_master WHERE name='harness_native_sources'").get())return null;
  const rows=(repo.db.prepare("SELECT data FROM harness_native_sources WHERE engine=? AND profile=? AND session_id=? AND json_extract(data,'$.supersededBy') IS NULL").all(binding.engine,binding.profile,binding.sessionId) as any[])
    .map(r=>JSON.parse(r.data)).filter(s=>!s.hostId||s.hostId.toLowerCase()===host);
  return rows.length===1?rows[0]:null;
}
function* lines(file:string) {
  const fd=fs.openSync(file,'r'),chunk=Buffer.alloc(1024*1024);let tail=Buffer.alloc(0),offset=0,ordinal=0;
  try {let n:number;while((n=fs.readSync(fd,chunk,0,chunk.length,null))>0){tail=Buffer.concat([tail,chunk.subarray(0,n)]);let end:number;
    while((end=tail.indexOf(10))>=0){const bytes=tail.subarray(0,end);yield {bytes,offset,ordinal:ordinal++};offset+=end+1;tail=tail.subarray(end+1);}
    if(tail.length>64*1024*1024)throw Error('Native record exceeds retained importer limit');
  }}finally{fs.closeSync(fd);}
}
/** Explicit immutable file import. Never opens native paths, config, queue or engine. */
export function importNativeSnapshot(repo:HistoryRepository,s:NativeSnapshot,onProgress?:(records:number)=>void) {
  const relative=path.relative(fs.realpathSync(s.offlineRoot),fs.realpathSync(s.file));
  if(!relative||relative.startsWith('..')||path.isAbsolute(relative)||!fs.existsSync(path.join(s.offlineRoot,'.cohavero-offline-copy.json')))throw Error('Explicit isolated native copy required');
  if(shaFile(s.file)!==s.sha256||fs.statSync(s.file).size!==s.sourceBytes)throw Error('Native snapshot fingerprint mismatch');
  if(!/^\.(codex|claude)(-[\w-]+)?$/.test(s.profile)||!/^[a-f0-9-]{36}$/i.test(s.sessionId))throw Error('Invalid native binding');
  const namespace=s.namespace??nativeNamespace(s.engine,s.profile),conversation={namespace,id:s.sessionId},artifact={namespace:namespace+':originals',id:s.sessionId+':'+s.sha256};
  // Publish and verify shared bytes before making their locator durable in the catalog.
  const previous=repo.db.prepare('SELECT metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(artifact.namespace,artifact.id) as any;
  if(sqliteStorageWriterEnabled(repo.db)&&!s.storage&& !previous)throw Error('Whole native archive must be prepared before explicit snapshot import');
  const storage=previous?JSON.parse(previous.metadata_json).nativeSnapshot?.storage:s.storage;
  if(storage&&(storage.logicalBytes!==s.sourceBytes||storage.logicalSha256!==s.sha256))throw Error('Native snapshot storage fingerprint mismatch');
  if(previous&&storage)verifyEncodedFile(storage);
  return repo.transaction(()=>{
    const existing=repo.db.prepare('SELECT project_id FROM history_conversations WHERE namespace=? AND id=?').get(namespace,s.sessionId) as any;
    if(existing&&existing.project_id!==s.projectId)throw Error('Native session has conflicting project ownership');
    if(!existing)repo.conversation({ref:conversation,projectId:s.projectId,entityId:s.entityId,title:s.title});
    repo.artifact(artifact,'native_original',{nativeSnapshot:{...s,...(storage?{storage}:{})},coverage:'exact_copied_file'});
    let messages=0,observations=0,records=0,completeOffset=0,nextOrdinal=0;
    for(const record of lines(s.file)) {
      const r=writeNativeRecord(repo,s,record,artifact,s.sha256);records++;messages+=r.messages;observations+=r.observations;
      completeOffset=record.offset+record.bytes.length+1;nextOrdinal=record.ordinal+1;
      if(records%10000===0)onProgress?.(records);
    }
    const fd=fs.openSync(s.file,'r');const fingerprint=(offset:number,length:number)=>{const b=Buffer.alloc(length);if(length&&fs.readSync(fd,b,0,length,offset)!==length)throw Error('Incomplete retained boundary');return {offset,bytes:length,sha256:hash(b)};};
    let cursor;try {cursor={offset:completeOffset,nextOrdinal,header:fingerprint(0,Math.min(4096,completeOffset)),boundary:fingerprint(Math.max(0,completeOffset-4096),Math.min(4096,completeOffset))};}finally{fs.closeSync(fd);}
    return {sessionId:s.sessionId,artifact,records,messagesInserted:messages,observations,coverage:'exact_copied_file',partialTailBytes:s.sourceBytes-completeOffset,cursor,replyAttribution:'only_explicit_source_fields_no_latest_input_inference'};
  });
}
function hasTable(repo:HistoryRepository,name:string):boolean {
  return !!repo.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

/**
 * Enrich native user messages with confirmed authorship metadata from message_journal
 * (strictly bound via history_web_native_links or confirmed forwarded message_id in the
 * same engine/session/conversation; never inferred from text or timestamps).
 */
function projectNativeHistoryMessage(
  repo:HistoryRepository,
  c:Pick<Conversation,'engine'|'nativeId'>&{id?:string},
  m:ReturnType<HistoryRepository['getMessage']>,
  tables:{journal:boolean;links:boolean;aliases:boolean;occurrences:boolean;artifacts:boolean},
) {
  const nativeSource=m.current.blocks.find(b=>b.type==='native_source') as any;
  const dto:Record<string,any>={
    id:'native:'+hash(canonical(m.ref)),
    role:m.kind,
    text:m.current.blocks.filter(b=>b.type==='text').map(b=>b.text).join('\n'),
    phase:nativeSource?.phase||'',
    createdAt:m.sourceCreatedAt||'',
    position:m.position,
    historyRef:m.current.ref,
    images:m.current.blocks.filter(b=>b.type==='image'&&b.artifact).map(b=>{
      const a=b.artifact as Ref;
      return '/api/history/v1/artifact-content?namespace='+encodeURIComponent(a.namespace)+'&id='+encodeURIComponent(a.id);
    }),
  };
  if(m.kind!=='user'||!tables.journal||!c.nativeId)return dto;

  let matchedMeta:any=null;
  const matchesConversation=(convDataRaw:string,convId:string):boolean=>{
    try {
      const conv=JSON.parse(convDataRaw);
      if(c.id&&convId!==c.id)return false;
      return conv.engine===c.engine&&conv.nativeId===c.nativeId;
    } catch {
      return false;
    }
  };
  const turnCompatible=(md:any):boolean=>{
    const srcTurn=typeof nativeSource?.nativeTurnId==='string'&&nativeSource.nativeTurnId?nativeSource.nativeTurnId:'';
    const mdTurn=typeof md?.nativeTurnId==='string'&&md.nativeTurnId?md.nativeTurnId:'';
    return !srcTurn||!mdTurn||srcTurn===mdTurn;
  };

  // Path A: confirmed delivery/identity link in history_web_native_links
  if(tables.links) {
    const linkRow=repo.db.prepare(
      `SELECT j.conversation_id,j.data,conv.data AS conv_data
       FROM history_web_native_links l
       JOIN message_journal j ON j.history_namespace=l.web_namespace AND j.history_id=l.web_id
       JOIN conversations conv ON conv.id=j.conversation_id
       WHERE l.native_namespace=? AND l.native_id=?
       ORDER BY (l.native_version=?) DESC, l.native_version DESC
       LIMIT 1`,
    ).get(m.current.ref.namespace,m.current.ref.id,m.current.ref.version) as any;
    if(linkRow&&matchesConversation(linkRow.conv_data,linkRow.conversation_id)) {
      try { matchedMeta=JSON.parse(linkRow.data); } catch {}
    }
  }

  // Path B: confirmed forwarded [AgentWorkspace message_id=...] recorded during import
  if(!matchedMeta) {
    let forwardedId='';
    if(tables.aliases) {
      const aliasRow=repo.db.prepare(
        `SELECT evidence_json FROM history_message_aliases
         WHERE message_namespace=? AND message_id=?
         ORDER BY (message_version=?) DESC, message_version DESC LIMIT 1`,
      ).get(m.current.ref.namespace,m.current.ref.id,m.current.ref.version) as any;
      if(aliasRow?.evidence_json) {
        try {
          const ev=JSON.parse(aliasRow.evidence_json);
          forwardedId=String(ev?.verifiedInput?.forwardedId||ev?.forwardedId||'').trim();
        } catch {}
      }
    }
    if(!forwardedId&&tables.occurrences) {
      const occRows=repo.db.prepare(
        `SELECT source_namespace,occurrence_id,payload_json FROM history_source_occurrences
         WHERE message_namespace=? AND message_id=?
         ORDER BY (message_version=?) DESC, message_version DESC LIMIT 8`,
      ).all(m.current.ref.namespace,m.current.ref.id,m.current.ref.version) as any[];
      const parsedOccs:Array<{occ:any;pl:any}>=[];
      for(const occ of occRows) {
        try {
          const pl=JSON.parse(occ.payload_json);
          const candidate=String(pl?.forwardedMessageId||'').trim();
          if(candidate){forwardedId=candidate;break;}
          parsedOccs.push({occ,pl});
        } catch {}
      }
      // Pre-SEQ108 retained occurrences do not carry forwardedMessageId in payload_json.
      // Recover it lazily from the exact retained raw JSONL slice verified by SHA-256
      // (pure read, zero DB mutations, fail-closed on missing/tampered artifacts).
      if(!forwardedId&&tables.artifacts) {
        for(const {occ,pl} of parsedOccs) {
          const extracted=readVerifiedForwardedIdFromOccurrence(repo,occ,pl);
          if(extracted){forwardedId=extracted;break;}
        }
      }
    }
    if(forwardedId) {
      const jRow=repo.db.prepare(
        `SELECT j.conversation_id,j.history_namespace,j.history_id,j.data,conv.data AS conv_data
         FROM message_journal j
         JOIN conversations conv ON conv.id=j.conversation_id
         WHERE j.id=? LIMIT 1`,
      ).get(forwardedId) as any;
      if(jRow&&matchesConversation(jRow.conv_data,jRow.conversation_id)) {
        try {
          const md=JSON.parse(jRow.data);
          const webMsg=jRow.history_namespace&&jRow.history_id?repo.getMessage({namespace:jRow.history_namespace,id:jRow.history_id}):null;
          const webText=webMsg?webMsg.current.blocks.filter(b=>b.type==='text').map(b=>b.text).join('\n'):'';
          const normDto=String(dto.text||'').replace(/\r\n/g,'\n');
          const normWeb=webText.replace(/\r\n/g,'\n');
          const textMatches=normWeb
            ?(normDto===normWeb||normDto.startsWith(normWeb+'\n'))
            :normDto==='';
          if((md.role==='user'||md.role==='system')&&turnCompatible(md)&&textMatches)matchedMeta=md;
        } catch {}
      }
    }
  }

  if(matchedMeta) {
    const isServiceMeta=
      matchedMeta.role==='system'||
      !!matchedMeta.selfContinue||
      !!matchedMeta.taskDispatch||
      (typeof matchedMeta.sender==='string'&&SERVICE_SENDER_RE.test(matchedMeta.sender.trim()));
    if(isServiceMeta)dto.role='system';
    if(typeof matchedMeta.sender==='string'&&matchedMeta.sender)dto.sender=matchedMeta.sender;
    if(typeof matchedMeta.recipient==='string'&&matchedMeta.recipient)dto.recipient=matchedMeta.recipient;
    if(typeof matchedMeta.senderEntityId==='string'&&matchedMeta.senderEntityId)dto.senderEntityId=matchedMeta.senderEntityId;
    if(typeof matchedMeta.recipientEntityId==='string'&&matchedMeta.recipientEntityId)dto.recipientEntityId=matchedMeta.recipientEntityId;
    if(matchedMeta.selfContinue)dto.selfContinue=matchedMeta.selfContinue;
    if(matchedMeta.taskDispatch)dto.taskDispatch=matchedMeta.taskDispatch;
  }
  return dto;
}

/** Existing web/RUN history DTO, backed only by the canonical repository. */
export function nativeHistoryPage(repo:HistoryRepository,c:Pick<Conversation,'engine'|'profile'|'nativeId'|'createdAt'|'executionHostId'|'nativeHistoryProfiles'>&{id?:string;hostId?:string},cursor='',all=false) {
  if(!c.nativeId)return {messages:[],cursor:null,hasMore:false};
  if(c.executionHostId||c.hostId&&c.hostId.toLowerCase()!==os.hostname().toLowerCase())
    return {messages:[],cursor:null,hasMore:false,unavailable:'Native source resides on another host.',warning:'Reading a remote native file is not supported; managed chat messages remain available.',coverage:'unknown',reason:'unsupported_remote_source'};
  const tables={
    journal:hasTable(repo,'message_journal')&&hasTable(repo,'conversations'),
    links:hasTable(repo,'history_web_native_links'),
    aliases:hasTable(repo,'history_message_aliases'),
    occurrences:hasTable(repo,'history_source_occurrences'),
    artifacts:hasTable(repo,'history_artifacts'),
  };
  const profiles=[...new Set([c.profile,...(c.nativeHistoryProfiles||[])])];
  if(profiles.length>1) {
    const refs=profiles.map(profile=>{
      const state=localNativeSource(repo,{engine:c.engine,profile,sessionId:c.nativeId,hostId:c.hostId})??
        ((repo.db.prepare("SELECT 1 FROM sqlite_master WHERE name='harness_native_sources'").get()
          ? (repo.db.prepare("SELECT data FROM harness_native_sources WHERE engine=? AND profile=? AND session_id=? AND json_extract(data,'$.unknown.code')='profile_switched' ORDER BY rowid DESC LIMIT 1").all(c.engine,profile,c.nativeId) as any[]).map(r=>JSON.parse(r.data))[0]
          : null));
      return {namespace:state?.identity?.namespace??nativeNamespace(c.engine,profile),id:c.nativeId!};
    }).filter(ref=>repo.db.prepare('SELECT 1 FROM history_conversations WHERE namespace=? AND id=?').get(ref.namespace,ref.id)&&!repo.isTombstoned('history_conversations',ref));
    const scope=hash(canonical(refs));
    let window:any=null;
    if(cursor) {try{window=JSON.parse(Buffer.from(cursor,'base64url').toString());}catch{throw Error('Invalid native history cursor');}
      if(window.scope!==scope||!Number.isSafeInteger(window.max)||typeof window.at!=='string'||typeof window.key!=='string')throw Error('Native history scope changed; reopen history');}
    const max=window?.max??Number((repo.db.prepare('SELECT coalesce(max(rowid),0) AS n FROM history_messages').get() as any).n);
    if(!refs.length)return {messages:[],cursor:null,hasMore:false,coverage:'unknown'};
    const at="coalesce(m.source_created_at,m.received_at,'')",key="m.namespace||char(0)||m.id";
    const tombstones=repo.db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_tombstones'").get()
      ? " AND NOT EXISTS(SELECT 1 FROM history_tombstones t WHERE t.table_name='history_messages' AND t.active=1 AND t.object_namespace=m.namespace AND t.object_id=m.id)" : '';
    const rows=repo.db.prepare(`SELECT m.namespace,m.id,${at} AS at,${key} AS key FROM history_current_messages m JOIN history_messages hm ON hm.namespace=m.namespace AND hm.id=m.id
      WHERE (${refs.map(()=>'(m.conversation_namespace=? AND m.conversation_id=?)').join(' OR ')}) AND hm.rowid<=?${tombstones}
      ${window?`AND (${at}<? OR (${at}=? AND ${key}<?))`:''} ORDER BY ${at} DESC,${key} DESC LIMIT 51`)
      .all(...refs.flatMap(r=>[r.namespace,r.id]),max,...(window?[window.at,window.at,window.key]:[])) as any[];
    const selected=rows.slice(0,50),last=selected.at(-1),hasMore=rows.length>50;
    const messages=selected.map(r=>repo.getMessage({namespace:r.namespace,id:r.id})).reverse().map(m=>projectNativeHistoryMessage(repo,c,m,tables));
    return {messages,cursor:hasMore?Buffer.from(JSON.stringify({scope,max,at:last.at,key:last.key})).toString('base64url'):null,hasMore,
      sessionId:c.nativeId,profile:c.profile,sourceProfiles:profiles,coverage:refs.length===profiles.length?'retained_native_snapshots':'partial'};
  }
  const state=localNativeSource(repo,{engine:c.engine,profile:c.profile,sessionId:c.nativeId,executionHostId:c.executionHostId,hostId:c.hostId});
  const ref={namespace:state?.identity?.namespace??nativeNamespace(c.engine,c.profile),id:c.nativeId};
  if(!repo.db.prepare('SELECT 1 FROM history_conversations WHERE namespace=? AND id=?').get(ref.namespace,ref.id))
    return {messages:[],cursor:null,hasMore:false,unavailable:'Snapshot of this native session has not been imported into canonical history yet.',warning:'Native source is not included in the current snapshot; missing data does not indicate an empty conversation.',coverage:'unknown'};
  const page=repo.listMessages(ref,{before:cursor||undefined,limit:50});
  // An attached native conversation is one history. A new empty web chat does
  // not establish a visibility cutoff. Explicit run/range filters belong in
  // the repository query before pagination, never after a 50-row page.
  const messages=page.items.map(m=>projectNativeHistoryMessage(repo,c,m,tables));
  return {messages,cursor:page.nextCursor,hasMore:page.hasMore,sessionId:c.nativeId,profile:c.profile,coverage:'retained_native_snapshot'};
}
