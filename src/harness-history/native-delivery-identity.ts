import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {historyVersionsTable} from './shared-content.ts';
import {readNativeSourcePayload} from '../harness-workflow/artifact-read.ts';
import {forwardedMessageId,identifyNativeMessage} from './native-identity.ts';
import type {Ref} from './types.ts';

/** Text segmentation and bytes must agree; unsupported multimodal item shapes
 * stay unknown. Other opaque fields remain in both exact retained raw records. */
export function nativeInputTextFingerprint(content:any):string|null {
  if(!Array.isArray(content)||!content.length||content.some(b=>!b||!['text','input_text'].includes(b.type)||typeof b.text!=='string'))return null;
  return createHash('sha256').update(JSON.stringify(content.map(b=>b.text))).digest('hex');
}
type SourceRef={sourceNamespace:string;occurrenceId:string};
const artifactIdentity=(source:any)=>source?.artifact?.namespace&&source?.artifact?.id?JSON.stringify([source.artifact.namespace,source.artifact.id]):null;
export type PreparedNativeDelivery={input:SourceRef;receipt:Ref;sourceRows:any[];observation:any;artifacts:any[];versions:any[];inputBytes:Buffer;receiptBytes:Buffer};
/** Explicit historical preparation. At most two exact records (1 MiB each)
 * are read outside the writer hold. No alias/link/operational write occurs. */
export function prepareNativeDeliveryIdentity(db:DatabaseSync,input:SourceRef,receipt:Ref):PreparedNativeDelivery {
  const source=db.prepare('SELECT * FROM history_source_occurrences WHERE source_namespace=? AND occurrence_id=?').get(input.sourceNamespace,input.occurrenceId) as any;
  const observation=db.prepare('SELECT * FROM history_observations WHERE namespace=? AND id=?').get(receipt.namespace,receipt.id) as any;
  if(!source||!observation||source.source_surface!=='codex-jsonl'||!source.message_namespace.startsWith('native:codex:')||observation.conversation_namespace!==source.message_namespace||observation.conversation_id!==source.source_session_id)throw Error('Native delivery preparation scope differs');
  const p=JSON.parse(source.payload_json),r=JSON.parse(observation.payload_json);
  if(source.source_namespace!==source.message_namespace+':jsonl'||source.identity_evidence!=='provider-id-and-exact-source-range'||source.source_message_id!==p.nativeId)throw Error('Native delivery source identity evidence differs');
  if([p,r].some(x=>!Number.isSafeInteger(x.byteLength)||x.byteLength<1||x.byteLength>1024*1024))throw Error('Native delivery preparation byte budget');
  const sourceRows=(db.prepare('SELECT * FROM history_source_occurrences WHERE message_namespace=? AND message_id=? LIMIT 129').all(source.message_namespace,source.message_id) as any[])
    .filter(o=>{const v=JSON.parse(o.payload_json);return o.source_namespace===source.source_namespace&&o.source_session_id===source.source_session_id&&v.sha256===p.sha256&&v.byteOffset===p.byteOffset&&v.byteLength===p.byteLength;});
  if(!sourceRows.length||sourceRows.length>128)throw Error('Native delivery preparation occurrence budget');
  const artifacts=[...new Map([p.artifact,r.artifact].map(ref=>[JSON.stringify(ref),ref])).values()].map(ref=>db.prepare('SELECT * FROM history_artifacts WHERE namespace=? AND id=?').get(ref.namespace,ref.id));
  if(artifacts.some(a=>!a))throw Error('Native delivery preparation artifact missing');
  const versions=[...new Map(sourceRows.map(o=>[o.message_version,o])).values()].map(o=>db.prepare(`SELECT * FROM ${historyVersionsTable(db)} WHERE message_namespace=? AND message_id=? AND version=?`).get(o.message_namespace,o.message_id,o.message_version));
  if(versions.some(v=>!v))throw Error('Native delivery preparation version missing');
  const inputBytes=readNativeSourcePayload(db,{namespace:input.sourceNamespace,id:input.occurrenceId}).content,receiptBytes=readNativeSourcePayload(db,receipt,true).content;
  const digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
  if(digest(inputBytes)!==p.sha256||digest(receiptBytes)!==r.sha256)throw Error('Native delivery preparation changed');
  return {input,receipt,sourceRows,observation,artifacts,versions,inputBytes,receiptBytes};
}
/** Delivery calls under its bounded BEGIN IMMEDIATE. Pins, raw hashes and all
 * provider/range checks are revalidated; no filesystem read is performed here. */
export function applyNativeDeliveryIdentity(db:DatabaseSync,prepared:PreparedNativeDelivery) {
  const equal=(a:any,b:any)=>JSON.stringify(a)===JSON.stringify(b);
  for(const row of prepared.sourceRows)if(!equal(row,db.prepare('SELECT * FROM history_source_occurrences WHERE source_namespace=? AND occurrence_id=?').get(row.source_namespace,row.occurrence_id)))throw Error('Native delivery source CAS conflict');
  if(!equal(prepared.observation,db.prepare('SELECT * FROM history_observations WHERE namespace=? AND id=?').get(prepared.receipt.namespace,prepared.receipt.id)))throw Error('Native delivery receipt CAS conflict');
  for(const row of prepared.artifacts)if(!equal(row,db.prepare('SELECT * FROM history_artifacts WHERE namespace=? AND id=?').get(row.namespace,row.id)))throw Error('Native delivery artifact CAS conflict');
  for(const row of prepared.versions)if(!equal(row,db.prepare(`SELECT * FROM ${historyVersionsTable(db)} WHERE message_namespace=? AND message_id=? AND version=?`).get(row.message_namespace,row.message_id,row.version)))throw Error('Native delivery version CAS conflict');
  const source=JSON.parse(prepared.sourceRows[0].payload_json),receiptSource=JSON.parse(prepared.observation.payload_json),digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
  if(digest(prepared.inputBytes)!==source.sha256||digest(prepared.receiptBytes)!==receiptSource.sha256)throw Error('Native delivery prepared bytes changed');
  const input=JSON.parse(prepared.inputBytes.toString()),receipt=JSON.parse(prepared.receiptBytes.toString());
  if(input.type!=='response_item'||input.payload?.type!=='message'||input.payload?.role!=='user'||input.payload?.id!==source.nativeId)throw Error('Native delivery provider input differs');
  db.exec('SAVEPOINT apply_native_delivery_identity');
  try {
    for(const row of prepared.sourceRows)identifyNativeMessage(db,{namespace:row.message_namespace,id:row.message_id,version:row.message_version},{engine:'codex',sessionId:row.source_session_id,providerId:source.nativeId,rawSha256:source.sha256,turnId:source.nativeTurnId,forwardedId:forwardedMessageId(input),inputTextSha256:nativeInputTextFingerprint(input.payload.content)},{directWebLink:false});
    const result=linkNativeDeliveryReceipt(db,prepared.observation.conversation_namespace,prepared.observation.conversation_id,receipt,{...receiptSource,observationRef:prepared.receipt},prepared.sourceRows.map(row=>({sourceNamespace:row.source_namespace,occurrenceId:row.occurrence_id})));
    db.exec('RELEASE apply_native_delivery_identity');return result;
  }catch(error){db.exec('ROLLBACK TO apply_native_delivery_identity; RELEASE apply_native_delivery_identity');throw error;}
}
/** Provider receipt, bounded exact source interval and one user record. This is
 * never nearest-time/last-input inference. Historical callers may nominate exact
 * retained occurrence IDs; complete byte coverage still proves no omitted item.
 * No source filesystem read, native execution, ACK or operational mutation. */
export function linkNativeDeliveryReceipt(db:DatabaseSync,namespace:string,sessionId:string,receipt:any,receiptSource:any,selectedSources?:SourceRef[]) {
  const p=receipt?.payload,client=p?.item?.client_id,turn=p?.turn_id;
  const fingerprint=nativeInputTextFingerprint(p?.item?.content);
  const unknown=(reason:string)=>({linked:0,reason});
  if(receipt?.type!=='event_msg'||p?.type!=='item_completed'||p?.thread_id!==sessionId||p?.item?.type!=='UserMessage'||!p.item.id||!client||!turn||!fingerprint||!namespace.startsWith('native:codex:'))return unknown('not_supported_receipt');
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='message_journal'").get())return unknown('no_operational_journal');
  const receiptRef=receiptSource.observationRef;if(!receiptRef)return unknown('receipt_reference_missing');
  const receiptRow=db.prepare('SELECT rowid,conversation_namespace,conversation_id,payload_json FROM history_observations WHERE namespace=? AND id=?').get(receiptRef.namespace,receiptRef.id) as any;
  const retainedReceipt=receiptRow&&JSON.parse(receiptRow.payload_json);
  if(!receiptRow||receiptRow.conversation_namespace!==namespace||receiptRow.conversation_id!==sessionId||retainedReceipt.byteOffset!==receiptSource.byteOffset||retainedReceipt.byteLength!==receiptSource.byteLength||retainedReceipt.sha256!==receiptSource.sha256||artifactIdentity(retainedReceipt)!==artifactIdentity(receiptSource))return unknown('receipt_not_retained');
  const observations=(db.prepare(`SELECT payload_json FROM history_observations NOT INDEXED WHERE rowid BETWEEN ? AND ? AND conversation_namespace=? AND conversation_id=?`).all(Math.max(0,Number(receiptRow.rowid)-256),receiptRow.rowid,namespace,sessionId) as any[]).map(r=>JSON.parse(r.payload_json));
  const boundaries=observations.filter(r=>r.byteOffset<receiptSource.byteOffset&&(r.providerType==='turn_context'||['task_started','task_complete','turn_aborted'].includes(r.providerSubtype))).sort((a,b)=>b.byteOffset-a.byteOffset);
  const begin=boundaries[0];
  if(!begin||begin.nativeTurnId!==turn||!['turn_context'].includes(begin.providerType)&&begin.providerSubtype!=='task_started')return unknown('no_matching_open_turn');
  if(receiptSource.byteOffset-begin.byteOffset>1024*1024)return unknown('receipt_range_budget');
  let sourceRows:any[];
  if(selectedSources) {
    if(!selectedSources.length||selectedSources.length>128)return unknown('source_selection_budget');
    sourceRows=selectedSources.map(ref=>db.prepare('SELECT * FROM history_source_occurrences WHERE source_namespace=? AND occurrence_id=?').get(ref.sourceNamespace,ref.occurrenceId));
    if(sourceRows.some(r=>!r||r.source_namespace!==namespace+':jsonl'||r.source_session_id!==sessionId||r.message_namespace!==namespace))return unknown('source_selection_scope');
  } else {
    const max=Number((db.prepare('SELECT coalesce(max(rowid),0) AS n FROM history_source_occurrences').get() as any).n);
    sourceRows=db.prepare('SELECT * FROM history_source_occurrences NOT INDEXED WHERE rowid>? AND source_namespace=? AND source_session_id=?').all(Math.max(0,max-256),namespace+':jsonl',sessionId);
  }
  const range=new Map<number,any>();
  for(const raw of [...observations.map(source=>({source,occurrence:null})),...sourceRows.map(occurrence=>({source:JSON.parse(occurrence.payload_json),occurrence}))]) {
    const s=raw.source;if(s.byteOffset<begin.byteOffset||s.byteOffset>receiptSource.byteOffset)continue;
    if(!Number.isSafeInteger(s.byteOffset)||!Number.isSafeInteger(s.byteLength)||s.byteLength<1||!/^[a-f0-9]{64}$/.test(s.sha256))return unknown('invalid_source_range');
    const previous=range.get(s.byteOffset);
    if(previous&&(previous.source.sha256!==s.sha256||previous.source.byteLength!==s.byteLength))return unknown('conflicting_source_range');
    if(previous&&artifactIdentity(previous.source)!==artifactIdentity(s))return unknown('mixed_retained_artifacts');
    if(!previous)range.set(s.byteOffset,{source:s,occurrences:raw.occurrence?[raw.occurrence]:[]});
    else if(raw.occurrence)previous.occurrences.push(raw.occurrence);
  }
  const ordered=[...range.values()].sort((a,b)=>a.source.byteOffset-b.source.byteOffset);let offset=begin.byteOffset;
  // Equal offsets/hashes in two snapshots do not prove one continuous source.
  // Keep split-artifact intervals until a separate common-range proof exists.
  if(!artifactIdentity(begin)||ordered.some(r=>artifactIdentity(r.source)!==artifactIdentity(begin)))return unknown('mixed_retained_artifacts');
  for(const r of ordered){if(r.source.byteOffset!==offset)return unknown('incomplete_source_interval');offset+=r.source.byteLength+1;}
  if(offset!==receiptSource.byteOffset+receiptSource.byteLength+1)return unknown('unclosed_source_interval');
  const inputs=ordered.filter(r=>r.occurrences.some((o:any)=>JSON.parse(o.payload_json).role==='user'));
  if(inputs.length!==1)return unknown('competing_or_missing_user_item');
  // A prior receipt inside this interval is a competing item even if it happens
  // to have equal text. A context boundary is not silently crossed.
  if(ordered.some(r=>r.source.byteOffset>begin.byteOffset&&r.source.byteOffset<receiptSource.byteOffset&&
    (r.source.providerType==='turn_context'||['item_completed','task_started','task_complete','turn_aborted'].includes(r.source.providerSubtype))))return unknown('competing_provider_boundary');
  const web=db.prepare(`SELECT j.*,c.data AS conversation_data,h.project_id FROM message_journal j JOIN conversations c ON c.id=j.conversation_id
    JOIN history_messages m ON m.namespace=j.history_namespace AND m.id=j.history_id JOIN history_conversations h ON h.namespace=m.conversation_namespace AND h.id=m.conversation_id WHERE j.id=?`).get(client) as any;
  if(!web)return unknown('web_input_missing');const md=JSON.parse(web.data),c=JSON.parse(web.conversation_data);
  if((md.role!=='user'&&md.role!=='system')||md.nativeTurnId!==turn||c.engine!=='codex'||c.nativeId!==sessionId||c.project!==web.project_id)return unknown('web_delivery_binding_differs');
  const refs=new Map<string,any>();for(const o of inputs[0].occurrences)refs.set(JSON.stringify([o.message_namespace,o.message_id,o.message_version]),o);
  const validated:any[]=[];
  for(const o of refs.values()) {
    const alias=db.prepare(`SELECT a.*,h.project_id FROM history_message_aliases a JOIN history_messages m ON m.namespace=a.message_namespace AND m.id=a.message_id
      JOIN history_conversations h ON h.namespace=m.conversation_namespace AND h.id=m.conversation_id WHERE a.message_namespace=? AND a.message_id=? AND a.message_version=?`).get(o.message_namespace,o.message_id,o.message_version) as any;
    if(!alias||alias.project_id!==web.project_id)return unknown('native_identity_missing');
    const input=JSON.parse(alias.evidence_json).verifiedInput;
    if(input?.forwardedId!==client||input?.textSha256!==fingerprint||input?.sourceRecordSha256!==inputs[0].source.sha256)return unknown('exact_input_content_unproved');
    const prior=db.prepare('SELECT logical_id FROM history_message_aliases WHERE message_namespace=? AND message_id=? AND message_version=?').get(web.history_namespace,web.history_id,web.history_version) as any;
    if(prior&&prior.logical_id!==alias.logical_id)return unknown('conflicting_web_logical_identity');
    const blocks=(db.prepare(`SELECT blocks_json FROM ${historyVersionsTable(db)} WHERE message_namespace=? AND message_id=? AND version=?`).get(web.history_namespace,web.history_id,web.history_version) as any).blocks_json;
    const evidence=JSON.stringify({kind:'provider-user-message-receipt-v1',threadId:sessionId,turnId:turn,clientId:client,providerItemId:p.item.id,
      begin:{byteOffset:begin.byteOffset,byteLength:begin.byteLength,sha256:begin.sha256,artifact:begin.artifact},receipt:receiptSource,sourceRecordSha256:inputs[0].source.sha256,textSha256:fingerprint,records:ordered.length});
    validated.push({o,alias,blocks,evidence});
  }
  if(new Set(validated.map(v=>v.alias.logical_id)).size!==1)return unknown('conflicting_native_logical_identity');
  let linked=0;db.exec('SAVEPOINT native_delivery_identity');
  try {for(const {o,alias,blocks,evidence} of validated) {
    db.prepare('INSERT OR IGNORE INTO history_message_aliases VALUES(?,?,?,?,?,?)').run(web.history_namespace,web.history_id,web.history_version,alias.logical_id,'web:'+createHash('sha256').update(blocks).digest('hex'),evidence);
    const changed=db.prepare('INSERT OR IGNORE INTO history_web_native_links VALUES(?,?,?,?,?,?,?)').run(o.message_namespace,o.message_id,o.message_version,web.history_namespace,web.history_id,web.history_version,evidence);linked+=Number(changed.changes);
    if(changed.changes)for(const ref of [[o.message_namespace,o.message_id,o.message_version],[web.history_namespace,web.history_id,web.history_version]]) {
      const key=createHash('sha256').update(JSON.stringify([receiptSource.sha256,ref])).digest('hex');
      db.prepare('INSERT OR IGNORE INTO history_source_occurrences VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(namespace+':delivery-receipts',key,...ref,
        'codex-delivery-receipt',sessionId,p.item.id,null,receipt.timestamp??null,'provider-thread-client-turn-and-closed-source-range',
        JSON.stringify({...receiptSource,deliveryReceipt:{threadId:sessionId,turnId:turn,clientId:client,providerItemId:p.item.id,nativeRef:{namespace:o.message_namespace,id:o.message_id,version:o.message_version}}}));
    }
  }db.exec('RELEASE native_delivery_identity');}catch(error){db.exec('ROLLBACK TO native_delivery_identity; RELEASE native_delivery_identity');throw error;}
  return {linked,reason:'proved_provider_receipt',records:ordered.length};
}
