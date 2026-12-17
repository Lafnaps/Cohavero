import {createHash} from 'node:crypto';
import {canonical,type HistoryRepository} from './harness-history/repository.ts';
import type {Ref} from './harness-history/types.ts';
import {assertWritableColdBinding,mainColdBinding,publishColdBatch,readColdItem} from './cold-history.ts';

export interface GeminiObservationOptions {
  /** Spill non-terminal raw ACP frames into cold-history.sqlite before ACK/cursor advance. */
  coldSpill?: boolean;
}

/** Raw ACP records are observations, not a second semantic transcript. Load
 * replay lacks turn identity and must never duplicate messages or infer ACK. */
export function recordGeminiObservation(repo:HistoryRepository,conversation:Ref,method:string,value:any,options:GeminiObservationOptions={}) {
  const occurrence=method==='gemini/result'?value?.sourceOccurrence:value;
  if(!occurrence||typeof occurrence.connectionId!=='string'||!occurrence.connectionId||
    !Number.isSafeInteger(occurrence.sequence)||occurrence.sequence<1)throw Error('Gemini raw occurrence missing');
  const id=occurrence.connectionId+':'+occurrence.sequence,namespace='native:gemini:acp';
  const rawRef={namespace:namespace+':raw',id},ref={namespace,id:id+(method==='gemini/result'?':result':'')};
  const bytes=JSON.stringify(value),sha256=createHash('sha256').update(bytes).digest('hex');
  const rawMetadata={geminiAcp:value,sha256,encoding:'json',nativeFormat:'acp-not-sqlite-transcript'};
  const isRpcResponse=value?.payload&&typeof value.payload==='object'&&value.payload.id!==undefined&&value.payload.result!==undefined;
  const mainFile=(repo.db.prepare('PRAGMA database_list').all() as any[]).find(r=>r.name==='main')?.file;
  const shouldSpillCold=method!=='gemini/result' && options.coldSpill===true && !repo.db.isTransaction && (!!mainColdBinding(repo.db) || !!mainFile) && (!isRpcResponse || bytes.length>4096);
  let spilledToCold=false;
  if(shouldSpillCold){
    assertWritableColdBinding(repo.db);
    const existingHot=repo.db.prepare('SELECT metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(rawRef.namespace,rawRef.id) as {metadata_json:string}|undefined;
    if(existingHot){
      if(canonical(JSON.parse(existingHot.metadata_json))!==canonical(rawMetadata))throw Object.assign(Error('Conflicting Gemini raw occurrence in hot artifacts'),{status:409});
    } else {
      const existingCold=mainColdBinding(repo.db)?readColdItem(repo.db,'gemini_raw',rawRef.namespace,rawRef.id):null;
      if(existingCold){
        const prevMeta=typeof existingCold.item.metadata_json==='string'?JSON.parse(existingCold.item.metadata_json):(existingCold.item.metadata??existingCold.item);
        if(canonical(prevMeta)!==canonical(rawMetadata))throw Object.assign(Error('Conflicting Gemini raw occurrence in cold store'),{status:409});
        spilledToCold=true;
      } else {
        publishColdBatch(repo.db,[{
          kind:'gemini_raw',
          key1:rawRef.namespace,
          key2:rawRef.id,
          convNs:conversation.namespace,
          convId:conversation.id,
          auxKey:method,
          origRowid:0,
          payload:{kind:'source_snapshot',metadata_json:canonical(rawMetadata)},
        }]);
        spilledToCold=true;
      }
    }
  }
  return repo.transaction(()=>{
    if(method==='gemini/result'){
      let raw=repo.db.prepare('SELECT metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(rawRef.namespace,rawRef.id) as any;
      if(!raw){
        const coldRaw=readColdItem(repo.db,'gemini_raw',rawRef.namespace,rawRef.id);
        if(coldRaw)raw={metadata_json:typeof coldRaw.item.metadata_json==='string'?coldRaw.item.metadata_json:JSON.stringify(coldRaw.item.metadata??coldRaw.item)};
      }
      const source=raw&&JSON.parse(raw.metadata_json);
      const frame=source?.geminiAcp?.payload;
      if(!frame||frame.id!==occurrence.rpcId||canonical(frame.result)!==canonical(value.payload)||
        !value.inputId||value.turnId!=='gemini-'+value.inputId||!value.sessionId||source.geminiAcp.sessionId!==value.sessionId||value.nativeTurnId!==null)
        throw Error('Gemini terminal is not linked to its retained prompt RPC response');
    } else if(!spilledToCold) {
      repo.artifact(rawRef,'source_snapshot',rawMetadata);
    }
    let old=repo.db.prepare('SELECT payload_json FROM history_observations WHERE namespace=? AND id=?').get(ref.namespace,ref.id) as any;
    if(!old){
      const coldObs=readColdItem(repo.db,'observation',ref.namespace,ref.id);
      if(coldObs)old={payload_json:typeof coldObs.item.payload_json==='string'?coldObs.item.payload_json:JSON.stringify(coldObs.item.payload??coldObs.item)};
    }
    const payload={method,rawPayloadRef:rawRef,sha256,sessionId:value.sessionId??null,
      ...(method==='gemini/result'?{inputId:value.inputId,adapterTurnId:value.turnId,nativeTurnId:null,identityQuality:'adapter_input_id',sourceOccurrence:occurrence}:{}),
      semanticReplay:'not_projected',nativeOutcome:'not_modified'};
    if(old){if(canonical(JSON.parse(old.payload_json))!==canonical(payload))throw Error('Conflicting Gemini occurrence');return {inserted:false,ref,coldSpilled:spilledToCold};}
    repo.recordObservation({ref,conversation,kind:'legacy_event',scope:{kind:'session',namespace:'gemini-acp',id:value.sessionId||conversation.id},
      observedAt:new Date().toISOString(),source:{surface:'gemini-acp',adapterVersion:'gemini-acp-v1'},payload});
    return {inserted:true,ref,coldSpilled:spilledToCold};
  });
}
