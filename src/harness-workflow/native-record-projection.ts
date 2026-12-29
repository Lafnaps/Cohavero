import {createHash} from 'node:crypto';
import {canonical} from '../harness-history/canonical.ts';
import type {HistoryRepository} from '../harness-history/repository.ts';
import type {DatabaseSync} from 'node:sqlite';
import type {Ref} from '../harness-history/types.ts';

export type NativeProjectionStatus='complete'|'partial'|'unknown';
export type NativeCanonicalEvent={suffix:string;category:string;kind:'run'|'tool'|'usage'|'context_snapshot'|'compaction'|'error';callId?:string;body:unknown};
export type NativeRecordProjection={version:1;status:NativeProjectionStatus;category:string;providerType:string;providerSubtype:string;unmapped:string[];events:NativeCanonicalEvent[]};
const codexTools=new Set(['function_call','function_call_output','custom_tool_call','custom_tool_call_output','local_shell_call','web_search_call','computer_call','computer_call_output','image_generation_call']);
const codexEvents=new Set(['task_started','task_complete','turn_aborted','user_message','agent_message','agent_reasoning','token_count','context_compacted','error','warning','item_completed','exec_command_begin','exec_command_end','apply_patch_begin','apply_patch_end','mcp_tool_call_begin','mcp_tool_call_end','web_search_begin','web_search_end','session_configured']);
const codexIgnoredEventSubtypes=new Set(['item_started','exec_command_output_delta','thread_settings_applied']);
const codexIgnoredTopTypes=new Set(['token_usage_record','inter_agent_communication_metadata','world_state']);
const plainBlocks=new Set(['text','input_text','output_text']);
function slimLifecycleBody(subtype:string,payload:any){
 if(subtype!=='exec_command_end'||!payload||typeof payload!=='object')return payload;
 const {stdout:_so,stderr:_se,aggregated_output:_ao,formatted_output:_fo,...meta}=payload;
 return meta;
}
export function installNativeEventProjection(db:DatabaseSync) {
 db.exec(`CREATE TABLE IF NOT EXISTS history_native_event_index(
  observation_namespace TEXT NOT NULL,observation_id TEXT NOT NULL,conversation_namespace TEXT NOT NULL,conversation_id TEXT NOT NULL,observation_rowid INTEGER NOT NULL,
  PRIMARY KEY(observation_namespace,observation_id),FOREIGN KEY(observation_namespace,observation_id) REFERENCES history_observations(namespace,id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS history_native_event_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,namespace TEXT NOT NULL,id TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS history_native_event_index_insert AFTER INSERT ON history_native_event_index BEGIN INSERT INTO history_native_event_changes(namespace,id) VALUES(NEW.observation_namespace,NEW.observation_id); END;
  CREATE TRIGGER IF NOT EXISTS history_native_event_index_delete AFTER DELETE ON history_native_event_index BEGIN INSERT INTO history_native_event_changes(namespace,id) VALUES(OLD.observation_namespace,OLD.observation_id); END;
  CREATE INDEX IF NOT EXISTS history_native_event_page ON history_native_event_index(conversation_namespace,conversation_id,observation_rowid);
  CREATE TRIGGER IF NOT EXISTS history_native_event_insert AFTER INSERT ON history_observations WHEN json_extract(NEW.payload_json,'$.projection.version')=1 BEGIN
   INSERT OR REPLACE INTO history_native_event_index VALUES(NEW.namespace,NEW.id,NEW.conversation_namespace,NEW.conversation_id,NEW.rowid); END;
  CREATE TRIGGER IF NOT EXISTS history_native_event_update AFTER UPDATE OF payload_json ON history_observations BEGIN
   DELETE FROM history_native_event_index WHERE observation_namespace=OLD.namespace AND observation_id=OLD.id;
   INSERT INTO history_native_event_index SELECT NEW.namespace,NEW.id,NEW.conversation_namespace,NEW.conversation_id,NEW.rowid WHERE json_extract(NEW.payload_json,'$.projection.version')=1; END;
  CREATE TRIGGER IF NOT EXISTS history_native_event_delete AFTER DELETE ON history_observations BEGIN
   DELETE FROM history_native_event_index WHERE observation_namespace=OLD.namespace AND observation_id=OLD.id; END;`);
}
function indexEvent(repo:HistoryRepository,conversation:Ref,ref:Ref){
 repo.db.prepare(`INSERT OR IGNORE INTO history_native_event_index SELECT namespace,id,conversation_namespace,conversation_id,rowid FROM history_observations WHERE namespace=? AND id=?`).run(ref.namespace,ref.id);
}
/** Pure source-type accounting. Unknown rows remain explicit archive ranges;
 * this projection never claims that an unparsed record is a complete message. */
export function projectNativeRecord(engine:string,row:any,publicMessage:boolean):NativeRecordProjection {
 const type=String(row?.type??'unknown'),subtype=String(row?.payload?.type??''),p:NativeRecordProjection={version:1,status:'complete',category:'service',providerType:type,providerSubtype:subtype,unmapped:[],events:[]};
 const event=(category:string,kind:NativeCanonicalEvent['kind'],body:unknown,suffix='',callId?:string)=>p.events.push({suffix,category,kind,body,...(callId?{callId}:{})});
 if(engine==='codex') {
  if(type==='response_item'&&subtype==='message') {
   p.category='message';const blocks=row.payload?.content;
   if(!Array.isArray(blocks))p.unmapped.push('message.content');
   else blocks.forEach((b:any,i:number)=>{if(plainBlocks.has(b?.type))return;if(b?.type==='input_image'&&typeof b.image_url==='string'&&b.image_url.startsWith('data:'))return;p.unmapped.push('message.content['+i+']:'+String(b?.type));});
   if(!publicMessage)p.unmapped.push('message_not_in_public_projection');
  } else if(type==='response_item'&&codexTools.has(subtype)) {
   p.category=subtype.endsWith('_output')?'tool_result':'tool_call';event(p.category,'tool',row.payload,'',row.payload.call_id??row.payload.id);
  } else if(type==='response_item'&&subtype==='reasoning') {p.category='reasoning';event('reasoning','run',row.payload);}
  else if(type==='response_item'&&subtype==='agent_message') {p.category='telemetry_ignored';}
  else if(type==='event_msg'&&subtype==='item_completed'&&row.payload?.item?.type!=='UserMessage') {p.category='telemetry_ignored';}
  else if(type==='event_msg'&&codexIgnoredEventSubtypes.has(subtype)) {p.category='telemetry_ignored';}
  else if(codexIgnoredTopTypes.has(type)) {p.category='telemetry_ignored';}
  else if(type==='event_msg'&&codexEvents.has(subtype)) {
   const kind=/compact/.test(subtype)?'compaction':/error/.test(subtype)?'error':/exec_command|apply_patch|mcp_tool|web_search/.test(subtype)?'tool':'run';
   p.category=kind==='tool'?'tool_lifecycle':subtype;event(p.category,kind,slimLifecycleBody(subtype,row.payload),'',row.payload.call_id??row.payload.item?.call_id);
  } else if(type==='session_meta') {p.category='session';event('session','run',row.payload??{});}
  else if(type==='turn_context') {p.category='context';event('context','run',row.payload??{});}
  else if(type==='compacted') {p.category='compaction';event('compaction','compaction',row.payload??{});}
  else {p.status='unknown';p.category='unknown';p.unmapped.push(type+':'+subtype);}
 } else if(engine==='claude') {
  if(type==='user'||type==='assistant') {
   p.category='message';const blocks=row.message?.content;
   if(typeof blocks==='string'){if(!publicMessage)p.unmapped.push('message_not_in_public_projection');}
   else if(Array.isArray(blocks))blocks.forEach((b:any,i:number)=>{
    if(b?.type==='tool_use')event('tool_call','tool',b,':block:'+i,b.id);
    else if(b?.type==='tool_result')event('tool_result','tool',b,':block:'+i,b.tool_use_id);
    else if(b?.type==='thinking'||b?.type==='redacted_thinking')event('reasoning','run',b,':block:'+i);
    else if(b?.type==='text'){if(!publicMessage&&b.text)p.unmapped.push('message_text_not_in_public_projection');}
    else if(b?.type==='image'&&b.source?.type==='base64'&&typeof b.source.data==='string'){if(!publicMessage)p.unmapped.push('message_image_not_in_public_projection');}
    else p.unmapped.push('message.content['+i+']:'+String(b?.type));
   });else p.unmapped.push('message.content');
   const state:Record<string,unknown>={};
   for(const [key,target] of [['model','model'],['usage','usage'],['role','role'],['stop_reason','stopReason'],['stop_sequence','stopSequence'],['id','providerId']])if(row.message&&Object.hasOwn(row.message,key))state[target]=row.message[key];
   if(Object.keys(state).length)event('message_state','run',state,':message-state');
   if(!publicMessage&&!p.events.length&&!p.unmapped.length)p.unmapped.push('empty_message_shape');
  } else if(type==='summary'){p.category='summary';event('summary','compaction',{summary:row.summary??null,leafUuid:row.leafUuid??null});}
  else if(type==='system'){p.category='system';event('system',/error/.test(String(row.subtype))?'error':/compact/.test(String(row.subtype))?'compaction':'run',Object.fromEntries(Object.entries(row).filter(([k])=>!['uuid','parentUuid','sessionId','timestamp','type'].includes(k))));}
  else if(type==='result'){p.category='result';event('result','run',Object.fromEntries(Object.entries(row).filter(([k])=>!['uuid','sessionId','timestamp','type'].includes(k))));}
  else {p.status='unknown';p.category='unknown';p.unmapped.push(type);}
 } else {p.status='unknown';p.category='unknown';p.unmapped.push('engine:'+engine);}
 if(p.unmapped.length&&p.status!=='unknown')p.status='partial';
 if(!publicMessage&&p.events.length)p.events[0]={...p.events[0],suffix:''};
 return p;
}
export function projectionSummary(p:NativeRecordProjection) {const {events,...summary}=p;return {...summary,eventCount:events.length,categories:[...new Set(events.map(e=>e.category))]};}
export interface ProjectedSourceRef {
  artifact: Ref;
  byteOffset: number;
  byteLength: number;
  sha256: string;
  engine: string;
  suffix: string;
  publicMessage: boolean;
}
/** Deterministically reconstruct a large event payload directly from its verified v5 native record bytes. */
export function reconstructNativeEventPayload(
  engine: string,
  rawRecordBytes: Buffer,
  selector: {suffix: string; publicMessage: boolean; projectedBytes: number; projectedSha256: string},
): Buffer {
  let row: any;
  try { row = JSON.parse(rawRecordBytes.toString('utf8')); } catch {
    throw Object.assign(Error('Projected event source record is invalid JSON'), {status: 409});
  }
  const projection = projectNativeRecord(engine, row, !!selector.publicMessage);
  const event = projection.events.find(e => e.suffix === selector.suffix);
  if (!event) {
    throw Object.assign(Error(`Projected event suffix ${selector.suffix} not found in native source`), {status: 409});
  }
  const bytes = Buffer.from(JSON.stringify(event.body), 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== selector.projectedBytes || digest !== selector.projectedSha256) {
    throw Object.assign(Error('Projected event payload reconstruction digest mismatch'), {status: 409});
  }
  return bytes;
}
export type PreparedNativeEvents=Map<string,{artifact:Ref;storage?:unknown;projectedSource?:{engine:string;suffix:string;publicMessage:boolean};bytes:number;sha256:string}>;
/** Payload publication happens outside the main transaction. Only useful
 * bodies of known events enter content; an unknown full record never does. */
export function prepareNativeEventPayloads(
  p:NativeRecordProjection,
  namespace:string,
  id:string,
  publish:(bytes:Buffer)=>unknown,
  inlineLimit=2048,
  projectedSourceOptions?:{engine:string;publicMessage:boolean},
):PreparedNativeEvents {
 const result:PreparedNativeEvents=new Map();
 for(const e of p.events){
  const bytes=Buffer.from(JSON.stringify(e.body),'utf8');
  if(bytes.length>inlineLimit){
   const sha256=createHash('sha256').update(bytes).digest('hex');
   const artifact={namespace:namespace+':event-payloads',id:id+e.suffix+':'+sha256};
   if(projectedSourceOptions){
    result.set(e.suffix,{artifact,projectedSource:{engine:projectedSourceOptions.engine,suffix:e.suffix,publicMessage:projectedSourceOptions.publicMessage},bytes:bytes.length,sha256});
   } else {
    result.set(e.suffix,{artifact,storage:publish(bytes),bytes:bytes.length,sha256});
   }
  }
 }
 return result;
}
/** Reuse original observation IDs for an ordinary non-message record; mixed
 * message/tool blocks get stable source-derived suffixes, not synthetic sends. */
export function writeNativeEvents(repo:HistoryRepository,conversation:Ref,id:string,source:any,p:NativeRecordProjection,observedAt:string|null,engine:string,prepared:PreparedNativeEvents=new Map(),publicMessage=false) {
 if(p.category==='telemetry_ignored'&&!publicMessage){
  const ref={namespace:conversation.namespace+':jsonl-events',id};
  if(!repo.db.prepare('SELECT 1 FROM history_observations WHERE namespace=? AND id=?').get(ref.namespace,ref.id)){
   repo.recordObservation({ref,conversation,kind:'run',scope:{kind:'turn',namespace:'telemetry-transient',id:conversation.namespace+':'+conversation.id},observedAt,source:{surface:engine+'-jsonl',adapterVersion:'native-projection-v2'},payload:{...source,providerType:p.providerType,providerSubtype:p.providerSubtype}});
  }
  return 0;
 }
 const events=p.events.length?p.events:publicMessage?[]:[{suffix:'',category:p.category,kind:'run' as const,body:null}];let inserted=0;
 for(const e of events){const ref={namespace:conversation.namespace+':jsonl-events',id:id+e.suffix},retained=prepared.get(e.suffix),summary=projectionSummary(p);
  if(retained){
   const eventPayload=retained.projectedSource
    ? {projectedSourceRef:{artifact:source.artifact,byteOffset:source.byteOffset,byteLength:source.byteLength,sha256:source.sha256,engine:retained.projectedSource.engine,suffix:retained.projectedSource.suffix,publicMessage:retained.projectedSource.publicMessage},bytes:retained.bytes,sha256:retained.sha256,mime:'application/json'}
    : {storage:retained.storage,bytes:retained.bytes,sha256:retained.sha256,mime:'application/json'};
   repo.artifact(retained.artifact,'event_body',{eventPayload});
  }
  const event={category:e.category,...(e.category==='message_state'&&publicMessage?{message:{namespace:conversation.namespace,id}}:{}),...(e.callId?{callId:e.callId}:{}),...(retained?{payloadArtifact:retained.artifact}:{body:e.body})};
  const old=repo.db.prepare('SELECT payload_json FROM history_observations WHERE namespace=? AND id=?').get(ref.namespace,ref.id) as any;
  if(old){const before=JSON.parse(old.payload_json);if(before.projection){if(canonical(before.projection)!==canonical(summary)||canonical(before.event)!==canonical(event))throw Error('Immutable native event projection conflict');indexEvent(repo,conversation,ref);continue;}
   if(before.sha256!==source.sha256||before.byteOffset!==source.byteOffset||before.byteLength!==source.byteLength||canonical(before.artifact)!==canonical(source.artifact))throw Error('Native event source enrichment conflict');
   repo.db.prepare('UPDATE history_observations SET payload_json=? WHERE namespace=? AND id=? AND payload_json=?').run(canonical({...before,projection:summary,event}),ref.namespace,ref.id,old.payload_json);indexEvent(repo,conversation,ref);continue;
  }
  repo.recordObservation({ref,conversation,kind:e.kind,scope:e.callId?{kind:'tool',namespace:conversation.namespace+':'+conversation.id,id:e.callId}:{kind:'session',...conversation},observedAt,source:{surface:engine+'-jsonl',adapterVersion:'native-projection-v2'},payload:{...source,providerType:p.providerType,providerSubtype:p.providerSubtype,projection:summary,event}});indexEvent(repo,conversation,ref);inserted++;
 }
 return inserted;
}
/** Ordinary event pages read SQL only. Large useful bodies expose the same
 * artifact-content URL; exact original records remain an explicit action. */
export function nativeCanonicalEvents(repo:HistoryRepository,conversation:Ref,options:{before?:number;limit?:number}={}) {
 const limit=options.limit??50,before=options.before??Number.MAX_SAFE_INTEGER;if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(before)||before<0)throw Error('Invalid canonical event page');
 const rows=repo.db.prepare("SELECT i.observation_rowid AS cursor,o.namespace,o.id,o.kind,o.observed_at,o.payload_json FROM history_native_event_index i JOIN history_observations o ON o.namespace=i.observation_namespace AND o.id=i.observation_id WHERE i.conversation_namespace=? AND i.conversation_id=? AND i.observation_rowid<? ORDER BY i.observation_rowid DESC LIMIT ?").all(conversation.namespace,conversation.id,before,limit+1) as any[],more=rows.length>limit,page=rows.slice(0,limit);
 return {items:page.reverse().map(row=>{const p=JSON.parse(row.payload_json),a=p.event?.payloadArtifact;return {ref:{namespace:row.namespace,id:row.id},kind:row.kind,observedAt:row.observed_at,projection:p.projection,event:p.event,source:{artifact:p.artifact,byteOffset:p.byteOffset,byteLength:p.byteLength,sha256:p.sha256},...(a?{payloadURL:'/api/history/v1/artifact-content?'+new URLSearchParams(a)}:{})};}),hasMore:more,nextCursor:more?rows[limit-1].cursor:null};
}
