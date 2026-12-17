import type {DatabaseSync} from 'node:sqlite';
import {performance} from 'node:perf_hooks';
import {HistoryRepository} from '../harness-history/repository.ts';
import {readCanonicalArtifact} from './artifact-read.ts';
import {messageSemantic} from './conversation-history-view.ts';

type Checkpoint={version:1;snapshotMax:number;backfillBefore:number;liveAfter:number;indexedAt:string|null};
const key='canonical-search-v1';
export const canonicalMessageDocumentId=(namespace:string,id:string)=>'canonical:'+Buffer.from(JSON.stringify({namespace,id})).toString('base64url');
export const canonicalEventDocumentId=(namespace:string,id:string)=>'native-event:'+Buffer.from(JSON.stringify({namespace,id})).toString('base64url');
const documentId=canonicalMessageDocumentId;
const searchableEventCategories=new Set(['tool_call','tool_result','error','compaction']);

export type NativeSourceLookupRow={id:string;engine:string;profile:string;session_id:string;data:string};

/**
 * Shared loader matching CanonicalSearchProjection's exact `harness_native_sources` lookup key
 * `(session_id, coalesce(json_extract(data,'$.identity.namespace'),'native:'||engine||':'||profile))`.
 */
export function loadNativeSourceIndex(db:DatabaseSync):Map<string,NativeSourceLookupRow>{
 const map=new Map<string,NativeSourceLookupRow>();
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_native_sources'").get())return map;
 for(const row of db.prepare("SELECT id,engine,profile,session_id,data,coalesce(json_extract(data,'$.identity.namespace'),'native:'||engine||':'||profile) AS conv_ns FROM harness_native_sources").iterate() as Iterable<any>){
  const k=`${row.session_id}\0${row.conv_ns}`;
  if(!map.has(k))map.set(k,{id:String(row.id),engine:String(row.engine),profile:String(row.profile),session_id:String(row.session_id),data:String(row.data)});
 }
 return map;
}

/**
 * Shared builder for canonical message search documents used by BOTH live CanonicalSearchProjection
 * AND autonomous offline search rebuild (Audit R2 P1-4), preserving `sourceIdentity`, `profile`,
 * `engine`, `sessionId`, `attachments`, and `detail` identically!
 */
export function buildCanonicalMessageDocument(
 input:{
  namespace:string;
  id:string;
  conversation:{namespace:string;id:string};
  position:number;
  kind:string;
  sourceCreatedAt:string|null|undefined;
  receivedAt:string|null|undefined;
  version:number;
  blocks:readonly any[];
 },
 conv:{project_id:string;entity_id:string|null;title:string},
 entity:{entity?:string;title?:string}|null|undefined,
 sourceRow:NativeSourceLookupRow|null|undefined,
){
 const target=canonicalMessageDocumentId(input.namespace,input.id);
 const blocks=Array.isArray(input.blocks)?input.blocks:[];
 const sourceState=sourceRow?JSON.parse(sourceRow.data):null;
 const text=blocks.filter(b=>b.type==='text').map(b=>String(b.text||'')).join('\n');
 const phase=blocks.find(b=>b.type==='native_source')?.phase??'';
 return {
  id:target,
  value:{
   scope:'canonical:'+JSON.stringify(input.conversation),
   project:conv.project_id,
   entity:entity?.entity??'',
   entityId:conv.entity_id??'',
   title:entity?.title??conv.title,
   role:input.kind,
   kind:messageSemantic({role:input.kind,phase:phase||undefined}),
   text,
   createdAt:input.sourceCreatedAt??input.receivedAt??'',
   messageId:target,
   canonicalRef:{namespace:input.namespace,id:input.id,version:Number(input.version)},
   canonicalConversation:input.conversation,
   position:Number(input.position),
   ...(sourceRow?{
    engine:sourceRow.engine,
    profile:sourceRow.profile,
    sessionId:sourceRow.session_id,
    sourceIdentity:{
     sourceId:sourceRow.id,
     engine:sourceRow.engine,
     profile:sourceRow.profile,
     sessionId:sourceRow.session_id,
     ...(sourceState?.hostId?{hostId:sourceState.hostId}:{}),
     ...(sourceState?.generation?{generation:sourceState.generation}:{}),
    },
   }:{}),
   phase,
   source:'canonical_history',
   projectionVersion:1,
   attachments:blocks.filter(b=>['attachment','image'].includes(b.type)).map(b=>({type:b.type,artifact:b.artifact})),
   detail:{
    message:'/api/history/v1/message?'+new URLSearchParams({namespace:input.namespace,id:input.id,version:String(input.version)}),
    sources:'/api/history/v1/sources?'+new URLSearchParams({namespace:input.namespace,id:input.id,version:String(input.version)}),
   },
  },
 };
}

/**
 * Shared builder for canonical native-event search documents used by BOTH live
 * CanonicalSearchProjection AND autonomous offline search rebuild (Audit R2 P1-4).
 */
export function buildCanonicalEventDocument(
 row:{
  namespace:string;
  id:string;
  conversation_namespace:string;
  conversation_id:string;
  observed_at:string|null|undefined;
  project_id:string|null|undefined;
  entity_id:string|null|undefined;
  title:string|null|undefined;
 },
 payload:any,
 entity:{entity?:string;title?:string}|null|undefined,
 body:unknown,
){
 const target=canonicalEventDocumentId(row.namespace,row.id);
 return {
  id:target,
  value:{
   scope:'canonical:'+JSON.stringify({namespace:row.conversation_namespace,id:row.conversation_id}),
   project:row.project_id??'',
   entity:entity?.entity??'',
   entityId:row.entity_id??'',
   title:entity?.title??row.title??'',
   role:'progress',
   kind:'progress',
   text:body===undefined||body===null?'':typeof body==='string'?body:JSON.stringify(body),
   createdAt:row.observed_at??'',
   canonicalObservation:{namespace:row.namespace,id:row.id},
   canonicalConversation:{namespace:row.conversation_namespace,id:row.conversation_id},
   eventCategory:payload.event?.category,
   projectionStatus:payload.projection.status,
   source:'canonical_history',
   projectionVersion:1,
  },
 };
}

/** A derived index, not a second native parser. Legacy ux rows and URLs remain
 * intact; unproven mappings are labelled by the read adapter, never inferred
 * from equal text/time. Changes after the baseline are processed before backfill. */
export class CanonicalSearchProjection {
 private repo:HistoryRepository;
 constructor(private db:DatabaseSync,private put:(id:string,value:any)=>void,private remove:(id:string)=>void){
  this.repo=new HistoryRepository(db);
  db.exec('CREATE TABLE IF NOT EXISTS ux_canonical_projection(key TEXT PRIMARY KEY,data TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS ux_canonical_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,namespace TEXT NOT NULL,id TEXT NOT NULL)');
  for(const operation of ['INSERT','UPDATE','DELETE']){
   const row=operation==='DELETE'?'old':'new';
   db.exec(`CREATE TRIGGER IF NOT EXISTS ux_canonical_version_${operation.toLowerCase()} AFTER ${operation} ON history_message_versions BEGIN
    INSERT INTO ux_canonical_changes(namespace,id) VALUES(${row}.message_namespace,${row}.message_id); END;`);
  }
  db.exec('CREATE TABLE IF NOT EXISTS ux_canonical_deleted(namespace TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(namespace,id))');
  db.exec(`CREATE TRIGGER IF NOT EXISTS ux_canonical_message_deleted AFTER DELETE ON history_messages BEGIN
   INSERT OR IGNORE INTO ux_canonical_deleted VALUES(old.namespace,old.id); END;`);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_tombstones'").get()){
   for(const operation of ['INSERT','UPDATE'])db.exec(`CREATE TRIGGER IF NOT EXISTS ux_canonical_tombstone_${operation.toLowerCase()} AFTER ${operation} ON history_tombstones WHEN new.table_name='history_messages' BEGIN
    INSERT OR IGNORE INTO ux_canonical_deleted VALUES(new.object_namespace,new.object_id); END;`);
  }
  if(!db.prepare('SELECT 1 FROM ux_canonical_projection WHERE key=?').get(key)){
   const max=Number((db.prepare('SELECT coalesce(max(rowid),0) AS n FROM history_message_versions').get() as any).n);
   this.save({version:1,snapshotMax:max,backfillBefore:max+1,liveAfter:0,indexedAt:null});
  }
 }
 private checkpoint():Checkpoint{return JSON.parse((this.db.prepare('SELECT data FROM ux_canonical_projection WHERE key=?').get(key) as any).data);}
 private save(value:Checkpoint){this.db.prepare('INSERT INTO ux_canonical_projection VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data').run(key,JSON.stringify(value));}
 private eventCheckpoint(){const r=this.db.prepare('SELECT data FROM ux_canonical_projection WHERE key=?').get('native-events-v1') as any;return r?Number(JSON.parse(r.data).after):0;}
 status(){const eventAfter=this.eventCheckpoint(),eventAvailable=Number((this.db.prepare('SELECT coalesce(max(seq),0) AS n FROM history_native_event_changes').get() as any).n);const c=this.checkpoint(),available=Number((this.db.prepare('SELECT coalesce(max(seq),0) AS n FROM ux_canonical_changes').get() as any).n);
  const pendingInvalidations=Number((this.db.prepare('SELECT count(*) AS n FROM ux_canonical_deleted').get() as any).n);
  return {contract:'canonical-search-v1',processedRevision:c.liveAfter,availableRevision:available,backfillPending:c.backfillBefore>0,pendingInvalidations,nativeEvents:{after:eventAfter,available:eventAvailable},upToDate:c.liveAfter===available&&c.backfillBefore===0&&!pendingInvalidations&&eventAfter===eventAvailable,indexedAt:c.indexedAt,legacyLinks:'retained_unresolved',contentSource:'canonical_history'};}
 private index(namespace:string,id:string,entities:Map<string,any>){
  const target=documentId(namespace,id);
  let message;try{message=this.repo.getMessage({namespace,id});}catch(e:any){if(e.status===404){this.remove(target);return;}throw e;}
  // Managed messages already have a canonical compatibility projection with
  // stable message:<id> links and operational metadata. Do not duplicate it.
  if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='message_journal'").get()&&this.db.prepare('SELECT 1 FROM message_journal WHERE history_namespace=? AND history_id=?').get(namespace,id))return;
  const c=this.db.prepare('SELECT * FROM history_conversations WHERE namespace=? AND id=?').get(message.conversation.namespace,message.conversation.id) as any;
  const entity=entities.get(c.entity_id);
  const sourceRow=this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='harness_native_sources'").get()
   ?this.db.prepare("SELECT id,engine,profile,session_id,data FROM harness_native_sources WHERE session_id=? AND coalesce(json_extract(data,'$.identity.namespace'),'native:'||engine||':'||profile)=? LIMIT 1").get(message.conversation.id,message.conversation.namespace) as NativeSourceLookupRow|undefined:null;
  const built=buildCanonicalMessageDocument({
   namespace,
   id,
   conversation:message.conversation,
   position:message.position,
   kind:message.kind,
   sourceCreatedAt:message.sourceCreatedAt,
   receivedAt:message.receivedAt,
   version:message.current.ref.version,
   blocks:message.current.blocks,
  },c,entity,sourceRow);
  this.put(built.id,built.value);
 }
 /** Payload reads happen before the short main savepoint. No archive is opened. */
 private stepEvents(entities:Map<string,any>,limit:number){
  let after=this.eventCheckpoint();const deadline=performance.now()+50;
  const rows=this.db.prepare('SELECT q.seq,q.namespace,q.id,o.payload_json,o.observed_at,o.conversation_namespace,o.conversation_id,c.project_id,c.entity_id,c.title FROM history_native_event_changes q LEFT JOIN history_observations o ON o.namespace=q.namespace AND o.id=q.id LEFT JOIN history_conversations c ON c.namespace=o.conversation_namespace AND c.id=o.conversation_id WHERE q.seq>? ORDER BY q.seq LIMIT ?').all(after,limit) as any[];
  for(const row of rows){if(performance.now()>deadline)break;const target=canonicalEventDocumentId(row.namespace,row.id),payload=row.payload_json?JSON.parse(row.payload_json):null,entity=entities.get(row.entity_id);
   const searchable=!!payload?.projection&&searchableEventCategories.has(String(payload.event?.category??''));
   let body=searchable?payload?.event?.body:undefined;
   if(searchable&&payload?.event?.payloadArtifact)body=JSON.parse((readCanonicalArtifact(this.db,payload.event.payloadArtifact,true) as any).content.toString('utf8'));
   this.db.exec('SAVEPOINT canonical_event_index');try{
    const current=this.db.prepare('SELECT payload_json FROM history_observations WHERE namespace=? AND id=?').get(row.namespace,row.id) as any;
    if((current?.payload_json??null)!==(row.payload_json??null)){this.db.exec('RELEASE canonical_event_index');break;}
    if(!searchable)this.remove(target);else{const built=buildCanonicalEventDocument(row,payload,entity,body);this.put(built.id,built.value);}
    after=Number(row.seq);this.db.prepare('INSERT INTO ux_canonical_projection VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data').run('native-events-v1',JSON.stringify({version:1,after}));this.db.exec('RELEASE canonical_event_index');
   }catch(e){this.db.exec('ROLLBACK TO canonical_event_index');this.db.exec('RELEASE canonical_event_index');throw e;}
  }
  if(after>0&&(rows.length>0||!!this.db.prepare('SELECT 1 FROM history_native_event_changes WHERE seq<? LIMIT 1').get(after))){
   this.db.prepare('DELETE FROM history_native_event_changes WHERE seq<?').run(after);
  }
 }
 step(specs:any[],limit=128){
  if(!Number.isInteger(limit)||limit<1||limit>1024)throw Error('Invalid canonical search budget');
  const entities=new Map(specs.map(s=>[s.id,s]));
  this.stepEvents(entities,limit);
  const c=this.checkpoint(),deadline=performance.now()+50;
  // 112-V2-P2-03: Check for pending work before opening a write savepoint or touching
  // `ux_canonical_projection`, so clean manager restarts emit 0 WAL bytes when up-to-date.
  const deleted=this.db.prepare('SELECT namespace,id FROM ux_canonical_deleted LIMIT ?').all(limit) as any[];
  const live=this.db.prepare('SELECT seq AS revision,namespace AS message_namespace,id AS message_id FROM ux_canonical_changes WHERE seq>? ORDER BY seq LIMIT ?').all(c.liveAfter,limit) as any[];
  const old=c.backfillBefore>0?this.db.prepare('SELECT rowid AS revision,message_namespace,message_id FROM history_message_versions WHERE rowid<? AND rowid<=? ORDER BY rowid DESC LIMIT ?').all(c.backfillBefore,c.snapshotMax,limit) as any[]:[];
  const hasStaleLiveChanges=c.liveAfter>0&&!!this.db.prepare('SELECT 1 FROM ux_canonical_changes WHERE seq<? LIMIT 1').get(c.liveAfter);
  const needsBackfillFinish=c.backfillBefore>0&&old.length===0;
  if(!deleted.length&&!live.length&&!old.length&&!hasStaleLiveChanges&&!needsBackfillFinish){
   return this.status();
  }
  this.db.exec('SAVEPOINT canonical_search_step');
  try{
   let advanced=false;
   for(const row of deleted){if(performance.now()>deadline)break;this.index(row.namespace,row.id,entities);this.db.prepare('DELETE FROM ux_canonical_deleted WHERE namespace=? AND id=?').run(row.namespace,row.id);advanced=true;}
   for(const row of live){if(performance.now()>deadline)break;this.index(row.message_namespace,row.message_id,entities);c.liveAfter=Number(row.revision);advanced=true;}
   if(c.liveAfter>0&&(live.length>0||hasStaleLiveChanges))this.db.prepare('DELETE FROM ux_canonical_changes WHERE seq<?').run(c.liveAfter);
   let backfilled=0;
   for(const row of old){if(performance.now()>deadline)break;this.index(row.message_namespace,row.message_id,entities);c.backfillBefore=Number(row.revision);backfilled++;advanced=true;}
   if(c.backfillBefore>0&&backfilled===old.length&&old.length<limit){c.backfillBefore=0;advanced=true;}
   if(advanced){c.indexedAt=new Date().toISOString();this.save(c);}
   this.db.exec('RELEASE canonical_search_step');
   return this.status();
  }catch(e){this.db.exec('ROLLBACK TO canonical_search_step');this.db.exec('RELEASE canonical_search_step');throw e;}
 }
}
