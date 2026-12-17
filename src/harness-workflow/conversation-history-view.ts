import {createHash} from 'node:crypto';
import os from 'node:os';
import {readCanonicalArtifact} from './artifact-read.ts';
import type {Store} from '../store.ts';
import {HistoryRepository, canonical, fail} from '../harness-history/repository.ts';
import {historyVersionsTable} from '../harness-history/shared-content.ts';
import {hasStreamingDraftsTable} from './canonical-store.ts';
import {formatProgressEventText} from '../progress-events.ts';
import type {MessageVersionRef, Ref} from '../harness-history/types.ts';

export function messageSemantic(value:any):string {
  if(value.role==='progress' || value.phase==='commentary')return 'progress';
  if(value.role==='assistant')return ['final','final_answer'].includes(value.phase) || value.status==='completed' ? 'result' : 'message';
  return value.role ? 'message' : value.kind || 'message';
}
// Read-time classification also covers existing index rows, without rewriting the index.
export const searchSemanticSQL=`CASE WHEN json_extract(d.data,'$.role')='progress' OR json_extract(d.data,'$.phase')='commentary' THEN 'progress'
 WHEN json_extract(d.data,'$.role')='assistant' THEN CASE WHEN json_extract(d.data,'$.phase') IN ('final','final_answer') OR json_extract(d.data,'$.status')='completed' THEN 'result' ELSE 'message' END
 ELSE CASE WHEN json_extract(d.data,'$.role') IS NOT NULL THEN 'message' ELSE d.kind END END`;
const hash=(v:unknown)=>createHash('sha256').update(canonical(v)).digest('hex');
const exists=(db:any,name:string)=>!!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
const encode=(v:unknown)=>Buffer.from(JSON.stringify(v)).toString('base64url');
function decode(v:string){try{if(v.length>8192)throw Error();return JSON.parse(Buffer.from(v,'base64url').toString());}catch{fail('Invalid history cursor',400);}}
function active(repo:HistoryRepository,ref:Ref,kind:'history_messages'|'history_conversations'='history_messages'){return !repo.isTombstoned(kind,ref);}

export function canonicalMessageView(m:ReturnType<HistoryRepository['getMessage']>) {
  const phase=String(m.current.blocks.find(b=>b.type==='native_source')?.phase || '');
  const role=m.kind;
  return {id:'native:'+hash(m.ref),role,phase,semanticKind:messageSemantic({role,phase}),
    text:m.current.blocks.filter(b=>b.type==='text').map(b=>String(b.text||'')).join('\n'),
    createdAt:m.sourceCreatedAt||m.receivedAt||'',position:m.position,canonicalRef:m.current.ref,
    canonicalConversation:m.conversation,source:'canonical_history',completeness:m.current.completeness,...(m.logicalIdentity?{logicalIdentity:m.logicalIdentity}:{}),
    images:m.current.blocks.filter(b=>b.type==='image'&&b.artifact).map(b=>'/api/history/v1/artifact-content?'+new URLSearchParams(b.artifact as Record<string,string>))};
}

export function canonicalMessageContext(repo:HistoryRepository,ref:MessageVersionRef,radius=5) {
  if(!Number.isSafeInteger(radius)||radius<0||radius>25)fail('Invalid context radius',400);
  const target=repo.getMessage(ref,ref.version),c=target.conversation;
  if(!active(repo,ref)||!active(repo,c,'history_conversations'))fail('History object not found',404);
  const side=(sign:string,order:string)=>{
    const tombstones=exists(repo.db,'history_tombstones')?"AND NOT EXISTS(SELECT 1 FROM history_tombstones t WHERE t.table_name='history_messages' AND t.active=1 AND t.object_namespace=m.namespace AND t.object_id=m.id)":'';
    const rows=repo.db.prepare(`SELECT namespace,id,position FROM history_current_messages m WHERE conversation_namespace=? AND conversation_id=? AND position${sign}? ${tombstones} ORDER BY position ${order} LIMIT ?`).all(c.namespace,c.id,target.position,radius+1) as any[];
    return {items:rows.slice(0,radius).map(r=>repo.getMessage(r)),more:rows.length>radius};
  };
  const before=side('<','DESC'),after=side('>','ASC');
  const row=repo.db.prepare('SELECT title,project_id,entity_id FROM history_conversations WHERE namespace=? AND id=?').get(c.namespace,c.id) as any;
  const hasDrafts=hasStreamingDraftsTable(repo.db);
  const view=(m:typeof target)=>{
    const item=canonicalMessageView(m);
    const journal=exists(repo.db,'message_journal')?repo.db.prepare('SELECT id,data,history_version FROM message_journal WHERE history_namespace=? AND history_id=?').get(m.ref.namespace,m.ref.id) as any:null;
    if(!journal)return item;
    const draft=hasDrafts&&journal.history_version===m.current.ref.version
      ? (repo.db.prepare('SELECT blocks_json,data_json FROM message_streaming_drafts WHERE id=?').get(journal.id) as {blocks_json:string;data_json:string}|undefined)
      : undefined;
    const metadata=journal.history_version===m.current.ref.version?JSON.parse(draft?.data_json??journal.data):{};
    const text=draft?((JSON.parse(draft.blocks_json) as any[]).filter(b=>b.type==='text').map(b=>String(b.text||'')).join('\n')):item.text;
    return {...item,text,id:journal.id,source:'operational',semanticKind:messageSemantic({...metadata,role:m.kind})};
  };
  return {mapping:'canonical_exact',target:view(target),conversation:{ref:c,project:row.project_id,entityId:row.entity_id,title:row.title},
    items:[...before.items.reverse(),target,...after.items].map(view),beforeAvailable:before.more,afterAvailable:after.more,
    sources:repo.getSourcesPage(ref,{limit:50}),location:{canonicalRef:ref,conversation:c,position:target.position}};
}

/** Exact canonical event address; useful body only, never raw native source. */
export function canonicalEventView(repo:HistoryRepository,ref:Ref,resolvePayload=false){
 const row=repo.db.prepare('SELECT rowid AS position,* FROM history_observations WHERE namespace=? AND id=?').get(ref.namespace,ref.id) as any;
 if(!row)fail('Canonical event not found',404);const p=JSON.parse(row.payload_json),a=p.event?.payloadArtifact,conversation={namespace:row.conversation_namespace,id:row.conversation_id};
 if(!p.projection||!active(repo,conversation,'history_conversations'))fail('Canonical event projection not available',404);
 let body=p.event?.body;if(a&&resolvePayload)body=JSON.parse((readCanonicalArtifact(repo.db,a,true) as any).content.toString('utf8'));
 const text=body===null||body===undefined?(p.projection.status==='unknown'?'Source record saved; its type is not recognized yet.':String(p.event?.category||row.kind)):typeof body==='string'?body:JSON.stringify(body,null,2);
 return {id:'native-event:'+hash(ref),role:'progress',semanticKind:'progress',eventType:row.kind,text,createdAt:row.observed_at||'',position:row.position,source:'canonical_history',canonicalObservation:ref,canonicalConversation:conversation,projection:p.projection,event:p.event,
  sourceEvidence:{artifact:p.artifact,byteOffset:p.byteOffset,byteLength:p.byteLength,sha256:p.sha256},sourceURL:'/api/history/v1/source-payload?'+new URLSearchParams({...ref,kind:'observation'}),...(a?{payloadURL:'/api/history/v1/artifact-content?'+new URLSearchParams(a)}:{})};
}
export function canonicalEventContext(repo:HistoryRepository,ref:Ref,radius=5){
 if(!Number.isSafeInteger(radius)||radius<0||radius>25)fail('Invalid event context radius',400);const target=canonicalEventView(repo,ref,true),conversation=target.canonicalConversation;
 const side=(sign:string,order:string)=>repo.db.prepare(`SELECT observation_namespace AS namespace,observation_id AS id FROM history_native_event_index WHERE conversation_namespace=? AND conversation_id=? AND observation_rowid${sign}? ORDER BY observation_rowid ${order} LIMIT ?`).all(conversation.namespace,conversation.id,target.position,radius+1) as Ref[];
 const before=side('<','DESC'),after=side('>','ASC'),c=repo.db.prepare('SELECT title,project_id,entity_id FROM history_conversations WHERE namespace=? AND id=?').get(conversation.namespace,conversation.id) as any;
 return {mapping:'canonical_event_exact',target,conversation:{ref:conversation,title:c.title,project:c.project_id,entityId:c.entity_id},items:[...before.slice(0,radius).reverse().map(r=>canonicalEventView(repo,r)),target,...after.slice(0,radius).map(r=>canonicalEventView(repo,r))],beforeAvailable:before.length>radius,afterAvailable:after.length>radius,sources:target.sourceEvidence};
}
/**
 * Shared authoritative resolution of confirmed canonical native history refs for a single
 * (engine, profile, nativeId, nativeHistoryProfiles) session, matching `nativeHistoryPage`
 * (including `profile_switched` superseded predecessors from account switches, G159-R2-11).
 * No filesystem discovery or import.
 */
export function resolveConfirmedNativeHistoryRefs(
  store:Store,
  target:{engine:string;profile:string;nativeId:string;nativeHistoryProfiles?:string[];hostId?:string;executionHostId?:string},
):{refs:Array<{namespace:string;id:string}>;ambiguousProfiles:string[];missingProfiles:string[]} {
  const repo=store.canonical?.history;
  const refs:Array<{namespace:string;id:string}>=[];
  const ambiguousProfiles:string[]=[];
  const missingProfiles:string[]=[];
  if(!repo||!target.nativeId||!exists(store.db,'harness_native_sources'))return {refs,ambiguousProfiles,missingProfiles};
  const seen=new Set<string>();
  const wantedHost=String(target.hostId || (!target.executionHostId?os.hostname():''));
  const profList=[...new Set([target.profile,...(target.nativeHistoryProfiles||[])].filter(Boolean))];
  for(const profile of profList) {
    const rows=store.db.prepare('SELECT rowid,engine,profile,session_id,data FROM harness_native_sources WHERE engine=? AND profile=? AND session_id=?').all(target.engine,profile,target.nativeId) as any[];
    const parsed=rows
      .map(r=>({...r,state:JSON.parse(r.data)}))
      .filter(r=>wantedHost && String(r.state.hostId||os.hostname()).toLowerCase()===wantedHost.toLowerCase());
    let matches=parsed.filter(r=>!r.state.supersededBy);
    if(matches.length===0) {
      // Match nativeHistoryPage: include latest superseded predecessor marked `profile_switched`.
      const switched=parsed
        .filter(r=>r.state.unknown?.code==='profile_switched')
        .sort((a,b)=>Number(b.rowid)-Number(a.rowid));
      if(switched.length>0)matches=[switched[0]];
    }
    const candidateRefs=matches.map(r=>({namespace:r.state.identity?.namespace||'native:'+r.engine+':'+r.profile,id:r.session_id}));
    if(candidateRefs.length===1 && store.db.prepare('SELECT 1 FROM history_conversations WHERE namespace=? AND id=?').get(candidateRefs[0].namespace,candidateRefs[0].id) && active(repo,candidateRefs[0],'history_conversations')) {
      const key=candidateRefs[0].namespace+'\0'+candidateRefs[0].id;
      if(!seen.has(key)){seen.add(key);refs.push(candidateRefs[0]);}
    } else if(candidateRefs.length>1) {
      ambiguousProfiles.push(profile);
    } else {
      missingProfiles.push(profile);
    }
  }
  return {refs,ambiguousProfiles,missingProfiles};
}

/** Resolve only a unique existing registered source. No filesystem discovery or import. */
export function selectedHistoryScope(store:Store,chat:string) {
  const c=store.get(chat),repo=store.canonical?.history;
  const scope:any={chat,project:c.project,entity:c.entity,title:c.title,sources:[],nativeCoverage:'not_bound',limitations:[]};
  if(!repo)return {...scope,nativeCoverage:'unavailable',limitations:['Canonical history is not installed']};
  const seenSources=new Set<string>();
  const addScopeSource=(ref:{namespace:string;id:string})=>{
    const key=ref.namespace+'\0'+ref.id;
    if(seenSources.has(key))return;
    seenSources.add(key);
    scope.sources.push(ref);
  };
  if(c.nativeId&&exists(store.db,'harness_native_sources')) {
    const resolved=resolveConfirmedNativeHistoryRefs(store,{
      engine:c.engine,
      profile:c.profile,
      nativeId:c.nativeId,
      nativeHistoryProfiles:c.nativeHistoryProfiles,
      hostId:(c as any).hostId,
      executionHostId:c.executionHostId,
    });
    for(const ref of resolved.refs) {
      addScopeSource(ref);
      scope.nativeCoverage='retained_native_snapshot';
    }
    for(const profile of resolved.ambiguousProfiles) {
      scope.nativeCoverage='ambiguous';
      scope.limitations.push('No unique saved native conversation matches the selected host/session identity: '+profile);
    }
    for(const profile of resolved.missingProfiles) {
      if(scope.nativeCoverage!=='ambiguous')scope.nativeCoverage='unavailable';
      scope.limitations.push('No unique saved native conversation matches the selected host/session identity: '+profile);
    }
  }
  if(Array.isArray(c.rotatedNativeSessions)&&c.rotatedNativeSessions.length&&exists(store.db,'history_conversations')) {
    for(const rot of c.rotatedNativeSessions) {
      if(!rot?.engine||!rot?.profile||!rot?.nativeId)continue;
      if(Array.isArray(rot.preservedSources)&&rot.preservedSources.length) {
        for(const srcRef of rot.preservedSources) {
          if(!srcRef?.namespace||!srcRef?.id)continue;
          if(store.db.prepare('SELECT 1 FROM history_conversations WHERE namespace=? AND id=?').get(srcRef.namespace,srcRef.id) && active(repo,srcRef,'history_conversations')) {
            addScopeSource(srcRef);
            if(scope.nativeCoverage==='not_bound'||scope.nativeCoverage==='unavailable')scope.nativeCoverage='retained_native_snapshot';
          }
        }
        continue;
      }
      const fallback=resolveConfirmedNativeHistoryRefs(store,{
        engine:rot.engine,
        profile:rot.profile,
        nativeId:rot.nativeId,
        hostId:(c as any).hostId,
        executionHostId:c.executionHostId,
      });
      if(fallback.refs.length>0) {
        for(const ref of fallback.refs) {
          addScopeSource(ref);
          if(scope.nativeCoverage==='not_bound'||scope.nativeCoverage==='unavailable')scope.nativeCoverage='retained_native_snapshot';
        }
        continue;
      }
      const ref={namespace:'native:'+rot.engine+':'+rot.profile,id:rot.nativeId};
      if(store.db.prepare('SELECT 1 FROM history_conversations WHERE namespace=? AND id=?').get(ref.namespace,ref.id) && active(repo,ref,'history_conversations')) {
        addScopeSource(ref);
        if(scope.nativeCoverage==='not_bound'||scope.nativeCoverage==='unavailable')scope.nativeCoverage='retained_native_snapshot';
      }
    }
  }
  return scope;
}

export function conversationHistoryView(store:Store,chat:string,options:{view?:string;task?:string;cursor?:string;limit?:number}={}) {
  const {view='messages',task='',cursor='',limit=50}=options;
  if(!['messages','results','files','progress'].includes(view)||!Number.isSafeInteger(limit)||limit<1||limit>100)fail('Invalid conversation history view',400);
  const scope=selectedHistoryScope(store,chat),repo=store.canonical?.history,db=store.db;
  const queryHash=hash({chat,view,task,sources:scope.sources});
  const hasJournal=exists(db,'message_journal');
  const max=(table:string)=>Number((db.prepare(`SELECT coalesce(max(rowid),0) AS n FROM ${table}`).get() as any).n);
  const maxOp=hasJournal
    ? Number(((db.prepare('SELECT m.rowid AS n FROM message_journal m JOIN history_message_versions v ON v.message_namespace=m.history_namespace AND v.message_id=m.history_id AND v.version=m.history_version ORDER BY m.rowid DESC LIMIT 1').get() as any)?.n)??0)
    : max('messages');
  const initial={op:maxOp,native:repo?max('history_messages'):0,event:max('events'),observation:repo?max('history_observations'):0};
  let bounds=initial,last:any=null;
  if(cursor){const c=decode(cursor);if(c.v!==1||c.scope!==queryHash||!c.bounds||!Object.values(c.bounds).every(n=>Number.isSafeInteger(n)&&Number(n)>=0)||!Array.isArray(c.last)||c.last.length!==2||!c.last.every((x:any)=>typeof x==='string'))fail('History cursor scope mismatch',400);bounds=c.bounds;last=c.last;}
  const pointers:any[]=[];
  // Each participating source contributes at most one page of metadata. Keyset
  // bounds are pushed into SQL, so a long native conversation is not enumerated.
  const window=(at:string,key:string)=>last?` AND (${at}<? OR (${at}=? AND ${key}<?))`:'';
  const windowArgs=()=>last?[last[0],last[0],last[1]]:[];
  const phaseSQL="(SELECT json_extract(b.value,'$.phase') FROM json_each(v.blocks_json) b WHERE json_extract(b.value,'$.type')='native_source' LIMIT 1)";
  const nativeKey="'n:'||hm.namespace||char(0)||hm.id";
  const nativeAt="coalesce(hm.source_created_at,hm.received_at,'')";
  const tombstones=repo&&exists(db,'history_tombstones')?"AND NOT EXISTS(SELECT 1 FROM history_tombstones t WHERE t.table_name='history_messages' AND t.active=1 AND t.object_namespace=hm.namespace AND t.object_id=hm.id)":'';
  const hasHeads=!!repo&&exists(db,'history_message_heads');
  const hasJournalRefIdx=hasJournal&&!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='message_journal_history_ref'").get();
  const versionsTable=repo?historyVersionsTable(db):'history_message_versions';
  // Select metadata only. Body retrieval is bounded to the returned page.
  if(view!=='progress') {
    if(hasJournal) {
      const hasDrafts=hasStreamingDraftsTable(db);
      const draftJoin=hasDrafts?'LEFT JOIN message_streaming_drafts d ON d.id=m.id':'';
      const effData=hasDrafts?'coalesce(d.data_json,m.data)':'m.data';
      const effBlocks=hasDrafts?'coalesce(d.blocks_json,v.blocks_json)':'v.blocks_json';
      // createdAt is immutable across streaming draft writes, so anchor opAt on m.data
      // to keep SQLite walking the covering-order index message_journal_conv_created.
      const opAt="coalesce(json_extract(m.data,'$.createdAt'),'')",opKey="'o:'||m.id";
      const opFilter=view==='results'
        ? ` AND json_extract(${effData},'$.role')='assistant' AND coalesce(json_extract(${effData},'$.phase'),'')<>'commentary' AND (json_extract(${effData},'$.status')='completed' OR json_extract(${effData},'$.phase') IN ('final','final_answer'))`
        : view==='files'
          ? ` AND EXISTS(SELECT 1 FROM json_each(${effBlocks}) b WHERE json_extract(b.value,'$.type')='attachment')`
          : '';
      const opVersionTable=view==='files'?versionsTable:'history_message_versions';
      // Keep exact inner join to history_message_versions PK before LIMIT+1,
      // and use +m.rowid so SQLite walks message_journal_conv_created in order.
      const rows=db.prepare(`SELECT m.rowid AS pos,m.id,${opAt} AS at,json_extract(${effData},'$.role') AS role,json_extract(${effData},'$.status') AS status,json_extract(${effData},'$.phase') AS phase
        FROM message_journal m JOIN ${opVersionTable} v ON v.message_namespace=m.history_namespace AND v.message_id=m.history_id AND v.version=m.history_version
        ${draftJoin}
        WHERE m.conversation_id=? AND +m.rowid<=? AND (?='' OR json_extract(${effData},'$.taskId')=? OR json_extract(${effData},'$.workId')=?) ${opFilter}${window(opAt,opKey)}
        ORDER BY ${opAt} DESC,m.id DESC LIMIT ?`).all(chat,bounds.op,task,task,task,...windowArgs(),limit+1) as any[];
      for(const r of rows)if(view!=='results'||messageSemantic(r)==='result')pointers.push({type:'operational',id:r.id,at:r.at||'',pos:r.pos,key:'o:'+r.id});
    } else {
      const opAt="coalesce(json_extract(data,'$.createdAt'),'')",opKey="'o:'||id";
      const opFilter=view==='results'?" AND json_extract(data,'$.role')='assistant' AND coalesce(json_extract(data,'$.phase'),'')<>'commentary' AND (json_extract(data,'$.status')='completed' OR json_extract(data,'$.phase') IN ('final','final_answer'))":view==='files'?" AND json_type(data,'$.attachments')='array' AND json_array_length(data,'$.attachments')>0":'';
      const rows=db.prepare(`SELECT rowid AS pos,id,${opAt} AS at,json_extract(data,'$.role') AS role,json_extract(data,'$.status') AS status,json_extract(data,'$.phase') AS phase FROM messages WHERE conversation_id=? AND rowid<=? AND (?='' OR json_extract(data,'$.taskId')=? OR json_extract(data,'$.workId')=?) ${opFilter}${window(opAt,opKey)} ORDER BY ${opAt} DESC,${opKey} DESC LIMIT ?`).all(chat,bounds.op,task,task,task,...windowArgs(),limit+1) as any[];
      for(const r of rows)if(view!=='results'||messageSemantic(r)==='result')pointers.push({type:'operational',id:r.id,at:r.at||'',pos:r.pos,key:'o:'+r.id});
    }
    if(repo&&!task)for(const ref of scope.sources) {
      const webLinks=hasJournal&&exists(db,'history_web_native_links');
      const curVerExpr=hasHeads?'h.current_version':'v.version';
      const headJoin=hasHeads
        ? 'JOIN history_message_heads h ON h.message_namespace=hm.namespace AND h.message_id=hm.id'
        : '';
      const headWhere=hasHeads
        ? ''
        : ' AND v.version=(SELECT max(v2.version) FROM history_message_versions v2 WHERE v2.message_namespace=hm.namespace AND v2.message_id=hm.id)';
      const verTable=view==='messages'?'history_message_versions':versionsTable;
      const verJoin=hasHeads
        ? `JOIN ${verTable} v ON v.message_namespace=hm.namespace AND v.message_id=hm.id AND v.version=h.current_version`
        : `JOIN ${verTable} v ON v.message_namespace=hm.namespace AND v.message_id=hm.id`;
      const directDedup=hasJournal
        ? (hasJournalRefIdx
            ? 'AND NOT EXISTS(SELECT 1 FROM message_journal j WHERE j.history_namespace=hm.namespace AND j.history_id=hm.id)'
            : 'AND NOT EXISTS(SELECT 1 FROM (SELECT DISTINCT history_namespace,history_id FROM message_journal) j WHERE j.history_namespace=hm.namespace AND j.history_id=hm.id)')
        : '';
      const linkDedup=webLinks
        ? ` AND NOT EXISTS(SELECT 1 FROM history_web_native_links l JOIN message_journal j ON j.history_namespace=l.web_namespace AND j.history_id=l.web_id AND (j.history_version=l.web_version OR json_extract(l.evidence_json,'$.kind')='provider-user-message-receipt-v1')
          WHERE l.native_namespace=hm.namespace AND l.native_id=hm.id AND l.native_version=${curVerExpr} AND j.conversation_id=?)`
        : '';
      const filter=view==='results'?` AND hm.kind='assistant' AND ${phaseSQL} IN ('final','final_answer')`:view==='files'?" AND EXISTS(SELECT 1 FROM json_each(v.blocks_json) b WHERE json_extract(b.value,'$.type')='attachment')":'';
      const selectPhase=view==='results'?`,${phaseSQL} AS phase`:'';
      const rows=db.prepare(`SELECT hm.namespace,hm.id,hm.position,hm.kind,hm.source_created_at,hm.received_at${selectPhase}
        FROM history_messages hm ${headJoin} ${verJoin}
        WHERE hm.conversation_namespace=? AND hm.conversation_id=? AND +hm.rowid<=?${headWhere} ${directDedup}${linkDedup} ${tombstones}${filter}${window(nativeAt,nativeKey)}
        ORDER BY ${nativeAt} DESC,hm.namespace DESC,hm.id DESC LIMIT ?`).all(ref.namespace,ref.id,bounds.native,...(webLinks?[chat]:[]),...windowArgs(),limit+1) as any[];
      for(const r of rows)if(active(repo,r)&&(view!=='results'||messageSemantic({role:r.kind,phase:r.phase})==='result'))pointers.push({type:'canonical',ref:{namespace:r.namespace,id:r.id},id:'native:'+hash({namespace:r.namespace,id:r.id}),at:r.source_created_at||r.received_at||'',pos:r.position,key:'n:'+r.namespace+'\0'+r.id});
    }
  }
  if(view==='progress') {
    const rows=db.prepare(`SELECT seq,created_at FROM events WHERE conversation_id=? AND rowid<=? AND type IN ('progress','task','error','recovery','mail_error') AND (?='' OR json_extract(body,'$.taskId')=?)${window("coalesce(created_at,'')","'e:'||seq")} ORDER BY created_at DESC,('e:'||seq) DESC LIMIT ?`).all(chat,bounds.event,task,task,...windowArgs(),limit+1) as any[];
    for(const r of rows)pointers.push({type:'event',id:'event:'+r.seq,at:r.created_at||'',pos:r.seq,key:'e:'+r.seq});
    if(repo&&!task)for(const ref of scope.sources){
      const observedAt="coalesce(o.observed_at,'')",observedKey="'h:'||o.namespace||char(0)||o.id";
      const observed=db.prepare(`SELECT o.namespace,o.id,o.observed_at,i.observation_rowid FROM history_native_event_index i JOIN history_observations o ON o.namespace=i.observation_namespace AND o.id=i.observation_id WHERE i.conversation_namespace=? AND i.conversation_id=? AND i.observation_rowid<=? ${window(observedAt,observedKey)} ORDER BY ${observedAt} DESC,${observedKey} DESC LIMIT ?`).all(ref.namespace,ref.id,bounds.observation??0,...windowArgs(),limit+1) as any[];
      for(const r of observed)pointers.push({type:'native_event',ref:{namespace:r.namespace,id:r.id},id:'native-event:'+hash({namespace:r.namespace,id:r.id}),at:r.observed_at||'',pos:r.observation_rowid,key:'h:'+r.namespace+'\0'+r.id});
      const headJoin=hasHeads?'JOIN history_message_heads h ON h.message_namespace=hm.namespace AND h.message_id=hm.id':'';
      const headWhere=hasHeads?'':' AND v.version=(SELECT max(v2.version) FROM history_message_versions v2 WHERE v2.message_namespace=hm.namespace AND v2.message_id=hm.id)';
      const verJoin=hasHeads
        ? `JOIN ${versionsTable} v ON v.message_namespace=hm.namespace AND v.message_id=hm.id AND v.version=h.current_version`
        : `JOIN ${versionsTable} v ON v.message_namespace=hm.namespace AND v.message_id=hm.id`;
      const rows=db.prepare(`SELECT hm.namespace,hm.id,hm.position,hm.source_created_at,hm.received_at
        FROM history_messages hm ${headJoin} ${verJoin}
        WHERE hm.conversation_namespace=? AND hm.conversation_id=? AND +hm.rowid<=?${headWhere} AND (hm.kind='progress' OR ${phaseSQL}='commentary') ${tombstones}${window(nativeAt,nativeKey)}
        ORDER BY ${nativeAt} DESC,hm.namespace DESC,hm.id DESC LIMIT ?`).all(ref.namespace,ref.id,bounds.native,...windowArgs(),limit+1) as any[];
      for(const r of rows)if(active(repo,r))pointers.push({type:'canonical',ref:{namespace:r.namespace,id:r.id},id:'native:'+hash({namespace:r.namespace,id:r.id}),at:r.source_created_at||r.received_at||'',pos:r.position,key:'n:'+r.namespace+'\0'+r.id});
    }
  }
  const read=(p:any):any=>{
    if(p.type==='canonical')return canonicalMessageView(repo!.getMessage(p.ref));
    if(p.type==='native_event')return canonicalEventView(repo!,p.ref);
    if(p.type==='event'){const r=db.prepare('SELECT type,title,body,created_at FROM events WHERE seq=? AND conversation_id=?').get(p.pos,chat) as any;const body=(({fullBodyStorage,...rest}:any)=>rest)(JSON.parse(r.body));return {id:p.id,role:'progress',semanticKind:'event',eventType:r.type,text:formatProgressEventText(r.title,body),body,createdAt:r.created_at,source:'operational',position:p.pos};}
    const r=JSON.parse((db.prepare('SELECT data FROM messages WHERE id=? AND conversation_id=?').get(p.id,chat) as any).data);
    const j=exists(db,'message_journal')?db.prepare('SELECT history_namespace,history_id,history_version FROM message_journal WHERE id=?').get(p.id) as any:null;
    return {...r,semanticKind:messageSemantic(r),source:'operational',position:p.pos,...(j?{canonicalRef:{namespace:j.history_namespace,id:j.history_id,version:j.history_version}}:{})};
  };
  let candidates=pointers;
  // Only real attachment blocks contribute; text paths and inline image blocks are not publications.
  if(view==='files') {
    candidates=[];
    for(const p of pointers){
      if(p.type==='operational'){
        const r=db.prepare("SELECT json_extract(data,'$.attachments') AS attachments,json_extract(data,'$.role') AS role FROM messages WHERE id=?").get(p.id) as any;
        const ids=JSON.parse(r.attachments||'[]');if(!Array.isArray(ids))continue;
        for(const id of ids){let file;try{const {path,storage,...f}=store.attachment(id) as ReturnType<Store['attachment']>&{storage?:unknown};file=f;}catch{file={id,name:id,unavailable:true};}candidates.push({...p,key:p.key+':'+id,file:{...file,id,url:'/api/files/'+encodeURIComponent(id),publication:r.role==='assistant'?'published':'attached',messageId:p.id,source:'operational',createdAt:p.at}});}
      }else{const m=repo!.getMessage(p.ref);for(const b of m.current.blocks.filter(b=>b.type==='attachment'&&b.artifact)){
        const ref=b.artifact as Ref;const r=db.prepare('SELECT metadata_json FROM history_artifacts WHERE namespace=? AND id=?').get(ref.namespace,ref.id) as any;
        const metadata=r?JSON.parse(r.metadata_json):{};
        const id='artifact:'+encode(ref);candidates.push({...p,key:p.key+':'+id,file:{id,name:String(metadata.name||ref.id),mime:metadata.mime||'',size:metadata.size??null,unavailable:!r,url:'/api/history/v1/artifact-content?'+new URLSearchParams(ref),publication:m.kind==='assistant'?'published':'attached',messageId:p.id,canonicalRef:m.current.ref,artifact:ref,source:'canonical_history',createdAt:p.at}});
      }}
    }
  }
  candidates=candidates.filter(p=>!last||p.at<last[0]||(p.at===last[0]&&p.key<last[1])).sort((a,b)=>a.at===b.at?(a.key<b.key?1:a.key>b.key?-1:0):(a.at<b.at?1:-1));
  const page=candidates.slice(0,limit),hasMore=candidates.length>limit;
  const nextCursor=hasMore?encode({v:1,scope:queryHash,bounds,last:[page.at(-1).at,page.at(-1).key]}):null;
  return {scope:{...scope,...(task?{task,limitations:[...scope.limitations,'Only explicitly task-linked records are included']}: {})},items:page.reverse().map(p=>view==='files'?p.file:read(p)),hasMore,nextCursor};
}
