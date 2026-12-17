import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Ref, Message, MessageVersion, SourceOccurrence, ReplyLink, Observation,
  ProjectProjection, Conversation, Scope, HistoryPage, ObservationPage } from './types.ts';
import {keysetPage,type PageOptions} from './pagination.ts';
import {installNativeIdentity,logicalIdentity,logicalIdentities,logicalIdentityRefKey} from './native-identity.ts';
import {installStorageReferenceRevision, bumpStorageReferenceRevision} from '../storage-reference-revision.ts';
import {installArchiveRevisions} from '../history-revision.ts';
import {installSharedHistoryContent,historyVersionsTable,putHistoryVersion,rehydrateColdVersion} from './shared-content.ts';
import {installNativeArchives} from './native-archive-registry.ts';
import {installNativeEventProjection} from '../harness-workflow/native-record-projection.ts';
import {readColdItem,queryColdByAuxKey,queryColdByConversation,coldMaxOrigRowid,mainColdBinding,openBoundColdStore} from '../cold-history.ts';

export const CONTRACT_VERSION = '0.1.1' as const;
export function fail(message: string, status = 409): never {
  throw Object.assign(new Error(message), {status});
}
export function canonical(value: unknown): string {
  function ordered(v: any): any {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (Array.isArray(v)) return v.map(ordered);
    if (v && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null))
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, ordered(v[k])]));
    return fail('Non-JSON value in history payload', 400);
  }
  return JSON.stringify(ordered(value));
}
export function assertRef(ref: Ref): void {
  if (!ref || typeof ref.namespace !== 'string' || !ref.namespace || typeof ref.id !== 'string' || !ref.id ||
    ref.namespace.length > 2048 || ref.id.length > 8192) fail('Invalid history reference', 400);
}
export function assertVersion(ref: Ref & {version: number}) {
  assertRef(ref);
  if (!Number.isSafeInteger(ref.version) || ref.version < 1) fail('Invalid content version', 400);
}
function limitValue(value: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 200) fail('Limit must be 1..200', 400);
  return value;
}
function messageFrom(row: any): Message {
  return {ref:{namespace:row.namespace,id:row.id},conversation:{namespace:row.conversation_namespace,id:row.conversation_id},
    position:row.position,kind:row.kind,authorId:row.author_id,sourceCreatedAt:row.source_created_at,receivedAt:row.received_at};
}
function versionFrom(row: any): MessageVersion {
  return {ref:{namespace:row.namespace ?? row.message_namespace,id:row.id ?? row.message_id,version:row.version},
    blocks:JSON.parse(row.blocks_json),editedAt:row.edited_at,completeness:row.completeness};
}
function sourceFrom(row: any): SourceOccurrence {
  return {sourceNamespace:row.source_namespace,occurrenceId:row.occurrence_id,
    message:{namespace:row.message_namespace,id:row.message_id,version:row.message_version},
    sourceSurface:row.source_surface,sourceSessionId:row.source_session_id,sourceMessageId:row.source_message_id,
    sourceOrdinal:row.source_ordinal,observedAt:row.observed_at,identityEvidence:row.identity_evidence,payload:JSON.parse(row.payload_json)};
}
function observationFrom(r:any):Observation {
  return {ref:{namespace:r.namespace,id:r.id},conversation:{namespace:r.conversation_namespace,id:r.conversation_id},kind:r.kind,
    scope:{kind:r.scope_kind,namespace:r.scope_namespace,id:r.scope_id},observedAt:r.observed_at,
    source:{surface:r.source_surface,adapterVersion:r.adapter_version},payload:JSON.parse(r.payload_json)};
}
function bounded<T>(rows:T[],limit:number):T[] {
  if(rows.length>limit)fail('History result exceeds bounded endpoint; request a paged conversation view',413);
  return rows;
}

/** Explicit DB dependency. Constructor performs no schema migration, config reads or process actions. */
export class HistoryRepository {
  private sequence = 0;
  constructor(readonly db: DatabaseSync) {}
  static initialize(db: DatabaseSync, schema: string) {
    db.exec('PRAGMA foreign_keys=ON');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_contract_versions'").get()) {
      const row = db.prepare("SELECT version FROM history_contract_versions WHERE contract='cohavero.history'").get() as any;
      if (row?.version !== CONTRACT_VERSION) fail('Unsupported history schema');
      db.exec("CREATE TABLE IF NOT EXISTS history_project_links(project_id TEXT NOT NULL REFERENCES history_projects(project_id),conversation_namespace TEXT NOT NULL,conversation_id TEXT NOT NULL,evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),PRIMARY KEY(project_id,conversation_namespace,conversation_id),FOREIGN KEY(conversation_namespace,conversation_id) REFERENCES history_conversations(namespace,id)); INSERT OR IGNORE INTO history_contract_versions VALUES('cohavero.history.shared-links','0.1.0');");
      installSharedHistoryContent(db);installNativeIdentity(db);installNativeArchives(db);installNativeEventProjection(db);
      installStorageReferenceRevision(db);installArchiveRevisions(db);
      return;
    }
    db.exec('BEGIN IMMEDIATE');
    try { db.exec(schema); installSharedHistoryContent(db); installNativeIdentity(db); installNativeArchives(db);installNativeEventProjection(db);installStorageReferenceRevision(db);installArchiveRevisions(db); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); throw e; }
    // foreign_keys cannot be enabled within an existing transaction.
    db.exec('PRAGMA foreign_keys=ON');
  }
  transaction<T>(body: () => T): T {
    const name = 'history_' + ++this.sequence;
    this.db.exec('SAVEPOINT ' + name);
    try { const result=body(); this.db.exec('RELEASE ' + name); return result; }
    catch(e) { this.db.exec('ROLLBACK TO ' + name); this.db.exec('RELEASE ' + name); throw e; }
  }
  private immutable(table: string, keys: string[], row: Record<string, SQLInputValue>): 'inserted'|'unchanged' {
    const old=this.db.prepare(`SELECT * FROM ${table} WHERE ${keys.map(k=>k+'=?').join(' AND ')}`).get(...keys.map(k=>row[k]));
    if(old) {
      if(canonical(old) !== canonical(row)) fail('Immutable history identity conflict: ' + table);
      return 'unchanged';
    }
    const fields=Object.keys(row);
    this.db.prepare(`INSERT INTO ${table}(${fields.join(',')}) VALUES(${fields.map(()=>'?').join(',')})`).run(...fields.map(k=>row[k]));
    return 'inserted';
  }
  project(p: ProjectProjection, expected?: {revision:string;sourceHash:string|null}) {
    if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(p.projectId)) fail('Invalid project UUID',400);
    if(p.manifestSourceHash!==null&&!/^[a-f0-9]{64}$/.test(p.manifestSourceHash))fail('Invalid manifest source hash',400);
    return this.transaction(()=>{
      const row={project_id:p.projectId,name:p.name,description:p.description,manifest_revision:p.manifestRevision,manifest_source:p.manifestSource,manifest_source_hash:p.manifestSourceHash};
      const old=this.db.prepare('SELECT * FROM history_projects WHERE project_id=?').get(p.projectId) as any;
      if(!old) return this.immutable('history_projects',['project_id'],row);
      if(canonical(old)===canonical(row)) return 'unchanged';
      if(expected===undefined || expected.revision!==old.manifest_revision || expected.sourceHash!==old.manifest_source_hash || p.manifestRevision===old.manifest_revision)
        fail('Project projection revision conflict');
      this.db.prepare('UPDATE history_projects SET name=?,description=?,manifest_revision=?,manifest_source=?,manifest_source_hash=? WHERE project_id=? AND manifest_revision=?')
        .run(p.name,p.description,p.manifestRevision,p.manifestSource,p.manifestSourceHash,p.projectId,expected.revision);
      return 'updated';
    });
  }
  conversation(c: Conversation) {
    assertRef(c.ref);
    return this.immutable('history_conversations',['namespace','id'],{namespace:c.ref.namespace,id:c.ref.id,
      project_id:c.projectId,entity_id:c.entityId,title:c.title});
  }
  sharedConversation(projectId:string,conversation:Ref,evidence:Record<string,unknown>) {
    assertRef(conversation);
    return this.immutable('history_project_links',['project_id','conversation_namespace','conversation_id'],{
      project_id:projectId,conversation_namespace:conversation.namespace,conversation_id:conversation.id,evidence_json:canonical(evidence)});
  }
  artifact(ref: Ref, kind: string, metadata: Record<string,unknown>) {
    assertRef(ref);
    return this.transaction(() => {
      const created = this.immutable('history_artifacts',['namespace','id'],{namespace:ref.namespace,id:ref.id,kind,metadata_json:canonical(metadata)});
      if (created === 'inserted') bumpStorageReferenceRevision(this.db);
      return created;
    });
  }
  putMessage(m: Message, v: MessageVersion) {
    assertRef(m.ref); assertRef(m.conversation); assertVersion(v.ref);
    if(m.ref.namespace!==v.ref.namespace || m.ref.id!==v.ref.id || !Number.isSafeInteger(m.position) || m.position<0)
      fail('Message/version mismatch',400);
    if(!Array.isArray(v.blocks) || v.blocks.some(b=>!b || typeof b.type!=='string')) fail('Invalid content blocks',400);
    return this.transaction(()=>{
      const first=this.immutable('history_messages',['namespace','id'],{namespace:m.ref.namespace,id:m.ref.id,
        conversation_namespace:m.conversation.namespace,conversation_id:m.conversation.id,position:m.position,kind:m.kind,
        author_id:m.authorId,source_created_at:m.sourceCreatedAt,received_at:m.receivedAt});
      const second=putHistoryVersion(this.db,{
        message_namespace:m.ref.namespace,message_id:m.ref.id,version:v.ref.version,blocks_json:canonical(v.blocks),
        edited_at:v.editedAt,completeness:v.completeness});
      return first==='inserted'||second==='inserted'?'inserted':'unchanged';
    });
  }
  recordMessage(m: Message,v: MessageVersion,source: SourceOccurrence) {
    if(canonical(v.ref)!==canonical(source.message)) fail('Occurrence/message mismatch',400);
    return this.transaction(()=>{
      const a=this.putMessage(m,v),b=this.recordOccurrence(source);
      return a==='inserted'||b==='inserted'?'inserted':'unchanged';
    });
  }
  recordOccurrence(o: SourceOccurrence) {
    assertVersion(o.message);
    const row = {
      source_namespace:o.sourceNamespace,occurrence_id:o.occurrenceId,message_namespace:o.message.namespace,
      message_id:o.message.id,message_version:o.message.version,source_surface:o.sourceSurface,
      source_session_id:o.sourceSessionId,source_message_id:o.sourceMessageId,source_ordinal:o.sourceOrdinal,
      observed_at:o.observedAt,identity_evidence:o.identityEvidence,payload_json:canonical(o.payload),
    };
    const hotOld=this.db.prepare('SELECT * FROM history_source_occurrences WHERE source_namespace=? AND occurrence_id=?').get(row.source_namespace,row.occurrence_id);
    if(hotOld) {
      if(canonical(hotOld)!==canonical(row)) fail('Immutable history identity conflict: history_source_occurrences');
      return 'unchanged' as const;
    }
    const cold=readColdItem(this.db,'source_occurrence',row.source_namespace,row.occurrence_id);
    if(cold) {
      const c=cold.item;
      const coldRow={
        source_namespace:c.source_namespace,occurrence_id:c.occurrence_id,message_namespace:c.message_namespace,
        message_id:c.message_id,message_version:Number(c.message_version),source_surface:c.source_surface,
        source_session_id:c.source_session_id??null,source_message_id:c.source_message_id??null,
        source_ordinal:c.source_ordinal??null,observed_at:c.observed_at??null,
        identity_evidence:c.identity_evidence,payload_json:typeof c.payload_json==='string'?c.payload_json:canonical(c.payload),
      };
      if(canonical(coldRow)!==canonical(row)) fail('Immutable history identity conflict: history_source_occurrences');
      return 'unchanged' as const;
    }
    return this.transaction(()=>{
      // P1-1: re-hydrate target version from cold if needed before inserting FK row.
      rehydrateColdVersion(this.db,o.message.namespace,o.message.id,o.message.version);
      return this.immutable('history_source_occurrences',['source_namespace','occurrence_id'],row);
    });
  }
  recordReply(r: ReplyLink) {
    assertVersion(r.response); assertVersion(r.input);
    const response=this.getMessage(r.response,r.response.version),input=this.getMessage(r.input,r.input.version);
    if(this.conversationProject(response.conversation)!==this.conversationProject(input.conversation)) fail('Cross-project reply link',400);
    return this.transaction(()=>{
      // P1-1: re-hydrate cold versions referenced by new reply_links before FK insert.
      rehydrateColdVersion(this.db,r.response.namespace,r.response.id,r.response.version);
      rehydrateColdVersion(this.db,r.input.namespace,r.input.id,r.input.version);
      return this.immutable('history_reply_links',['response_namespace','response_id','response_version','input_namespace','input_id','input_version','relation'],{
        response_namespace:r.response.namespace,response_id:r.response.id,response_version:r.response.version,
        input_namespace:r.input.namespace,input_id:r.input.id,input_version:r.input.version,
        relation:r.relation,evidence_kind:r.evidenceKind,evidence_ref:r.evidenceRef});
    });
  }
  recordObservation(o: Observation) {
    assertRef(o.ref);assertRef(o.conversation);assertRef(o.scope);
    if(o.kind==='usage') {
      const p=o.payload as any;
      if(!['delta','request_total','cumulative_snapshot'].includes(p.measurementKind) || !p.model ||
        !p.semantics?.normalizationVersion || !p.rawUsage || !p.normalized) fail('Invalid usage semantics',400);
      if(Object.values(p.normalized).some(v=>v!==null && (typeof v!=='number'||!Number.isFinite(v)||v<0))) fail('Invalid usage metric',400);
    }
    if(o.kind==='context_snapshot') {
      const p=o.payload as any;
      if(!p.contextRevision||!p.model||!p.measurementSource || !['reported','counted','estimated'].includes(p.measurementKind)) fail('Invalid context snapshot',400);
      for(const key of ['inputTokens','inputLimitTokens']) if(p[key]!==null && (typeof p[key]!=='number'||!Number.isFinite(p[key])||p[key]<0)) fail('Invalid context size',400);
    }
    const row={namespace:o.ref.namespace,id:o.ref.id,
      conversation_namespace:o.conversation.namespace,conversation_id:o.conversation.id,kind:o.kind,
      scope_kind:o.scope.kind,scope_namespace:o.scope.namespace,scope_id:o.scope.id,
      observed_at:o.observedAt,source_surface:o.source.surface,adapter_version:o.source.adapterVersion,payload_json:canonical(o.payload)};
    const hotOld=this.db.prepare('SELECT * FROM history_observations WHERE namespace=? AND id=?').get(row.namespace,row.id);
    if(hotOld) {
      if(canonical(hotOld)!==canonical(row)) fail('Immutable history identity conflict: history_observations');
      return 'unchanged' as const;
    }
    const cold=readColdItem(this.db,'observation',row.namespace,row.id);
    if(cold) {
      const c=cold.item;
      const coldRow={namespace:c.namespace,id:c.id,conversation_namespace:c.conversation_namespace,conversation_id:c.conversation_id,
        kind:c.kind,scope_kind:c.scope_kind,scope_namespace:c.scope_namespace,scope_id:c.scope_id,observed_at:c.observed_at??null,
        source_surface:c.source_surface,adapter_version:c.adapter_version,payload_json:typeof c.payload_json==='string'?c.payload_json:canonical(c.payload)};
      if(canonical(coldRow)!==canonical(row)) fail('Immutable history identity conflict: history_observations');
      return 'unchanged' as const;
    }
    // P1-4: keep history_observations rowid strictly monotonic above any row moved to cold.
    const coldFloor=coldMaxOrigRowid(this.db,'history_observations');
    if(coldFloor>0) {
      const hotMax=Number((this.db.prepare('SELECT coalesce(max(rowid),0) AS n FROM history_observations').get() as any).n);
      if(hotMax<coldFloor) {
        const fields=Object.keys(row);
        this.db.prepare(`INSERT INTO history_observations(rowid,${fields.join(',')}) VALUES(?,${fields.map(()=>'?').join(',')})`).run(coldFloor+1,...fields.map(k=>(row as any)[k]));
        return 'inserted' as const;
      }
    }
    return this.immutable('history_observations',['namespace','id'],row);
  }
  listConversations(projectId: string,limit=200): Conversation[] {
    const page=this.listConversationsPage(projectId,{limit});
    if(page.hasMore)fail('History result exceeds bounded endpoint; use listConversationsPage',413);
    return page.items;
  }
  private activeWhere(table:string,alias:string) {
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_tombstones'").get())return '1=1';
    return `NOT EXISTS(SELECT 1 FROM history_tombstones t WHERE t.table_name='${table}' AND t.active=1 AND t.object_namespace=${alias}.namespace AND t.object_id=${alias}.id)`;
  }
  isTombstoned(table:'history_messages'|'history_conversations',ref:Ref) {
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_tombstones'").get())return false;
    return !!this.db.prepare('SELECT 1 FROM history_tombstones WHERE table_name=? AND object_namespace=? AND object_id=? AND active=1').get(table,ref.namespace,ref.id);
  }
  listConversationsPage(projectId:string,options:PageOptions={}) {
    return keysetPage(this.db,{select:'SELECT c.*,(c.project_id<>?) AS shared FROM history_conversations c',where:'(c.project_id=? OR EXISTS(SELECT 1 FROM history_project_links l WHERE l.project_id=? AND l.conversation_namespace=c.namespace AND l.conversation_id=c.id AND '+this.activeLinkWhere('l')+')) AND '+this.activeWhere('history_conversations','c'),parameters:[projectId,projectId,projectId],
      keys:['namespace','id'],kind:'conversations',scope:{projectId},options,map:(r:any):Conversation=>({ref:{namespace:r.namespace,id:r.id},projectId:r.project_id,entityId:r.entity_id,title:r.title,shared:!!r.shared})});
  }
  private activeLinkWhere(alias:string){
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_tombstones'").get())return '1=1';
    return `NOT EXISTS(SELECT 1 FROM history_tombstones t WHERE t.table_name='history_project_links' AND t.active=1 AND t.row_key_json=json_array(${alias}.project_id,${alias}.conversation_namespace,${alias}.conversation_id))`;
  }
  conversationProjects(ref:Ref):string[] {
    const own=this.conversationProject(ref);
    const linked=this.db.prepare('SELECT l.project_id FROM history_project_links l WHERE conversation_namespace=? AND conversation_id=? AND '+this.activeLinkWhere('l')).all(ref.namespace,ref.id) as any[];
    return [...new Set([own,...linked.map(r=>r.project_id)])];
  }
  conversationProject(ref: Ref): string {
    assertRef(ref);
    const r=this.db.prepare('SELECT project_id FROM history_conversations WHERE namespace=? AND id=?').get(ref.namespace,ref.id) as any;
    return r?.project_id ?? fail('History object not found',404);
  }
  getMessage(ref: Ref,version?:number): Message & {current:MessageVersion;logicalIdentity?:{id:string;variant:string}} {
    assertRef(ref);if(version!==undefined)assertVersion({...ref,version});
    if(version===undefined&&this.isTombstoned('history_messages',ref))fail('History object not found',404);
    let row=version===undefined
      ? this.db.prepare('SELECT * FROM history_current_messages WHERE namespace=? AND id=?').get(ref.namespace,ref.id) as any
      : this.db.prepare(`SELECT m.*,v.version,v.blocks_json,v.edited_at,v.completeness FROM history_messages m JOIN ${historyVersionsTable(this.db)} v ON v.message_namespace=m.namespace AND v.message_id=m.id WHERE m.namespace=? AND m.id=? AND v.version=?`).get(ref.namespace,ref.id,version) as any;
    if(!row && version!==undefined) {
      const msg=this.db.prepare('SELECT * FROM history_messages WHERE namespace=? AND id=?').get(ref.namespace,ref.id) as any;
      if(msg) {
        const cold=readColdItem(this.db,'message_version',ref.namespace,ref.id,String(version));
        if(cold) {
          const c=cold.item;
          row={...msg,version:Number(c.version),blocks_json:typeof c.blocks_json==='string'?c.blocks_json:JSON.stringify(c.blocks??[]),edited_at:c.edited_at??null,completeness:String(c.completeness)};
        }
      }
    }
    if(!row) fail('History object not found',404);
    const current=versionFrom(row),logical=logicalIdentity(this.db,current.ref);
    return {...messageFrom(row),current,...(logical?{logicalIdentity:logical}:{})};
  }
  listMessages(conversation:Ref,options:{before?:string;limit:number}):HistoryPage {
    this.conversationProject(conversation);const limit=limitValue(options.limit);let before:number|bigint=9223372036854775807n;
    if(this.isTombstoned('history_conversations',conversation))fail('History object not found',404);
    if(options.before) {
      if(options.before.length>4096)fail('Invalid cursor',400);
      let cursor:any;try {cursor=JSON.parse(Buffer.from(options.before,'base64url').toString('utf8'));}catch{fail('Invalid cursor',400);}
      if(cursor?.v!==1 || canonical(cursor.conversation)!==canonical(conversation) || !Number.isSafeInteger(cursor.before) || cursor.before<0)fail('Cursor scope mismatch',400);
      before=cursor.before;
    }
    const rows=this.db.prepare('SELECT m.* FROM history_current_messages m WHERE conversation_namespace=? AND conversation_id=? AND position<? AND '+this.activeWhere('history_messages','m')+' ORDER BY position DESC LIMIT ?')
      .all(conversation.namespace,conversation.id,before,limit+1) as any[];
    const hasMore=rows.length>limit,page=rows.slice(0,limit);
    const nextCursor=hasMore?Buffer.from(JSON.stringify({v:1,conversation,before:page.at(-1)!.position})).toString('base64url'):null;
    const ordered=page.reverse();
    const versions=ordered.map(versionFrom);
    const aliases=logicalIdentities(this.db,versions.map(v=>v.ref));
    return {contractVersion:CONTRACT_VERSION,items:ordered.map((r,i)=>{const current=versions[i],logical=aliases.get(logicalIdentityRefKey(current.ref));return {...messageFrom(r),current,...(logical?{logicalIdentity:logical}:{})};}),hasMore,nextCursor};
  }
  private fetchMergedSourcesPage(
    ref: Ref & {version: number},
    limit: number,
    cursorKey?: [string, string],
  ): any[] {
    const logical = logicalIdentity(this.db, ref);
    const where = logical
      ? 'EXISTS(SELECT 1 FROM history_message_aliases a WHERE a.message_namespace=history_source_occurrences.message_namespace AND a.message_id=history_source_occurrences.message_id AND a.message_version=history_source_occurrences.message_version AND a.logical_id=? AND a.variant_id=?)'
      : 'message_namespace=? AND message_id=? AND message_version=?';
    const baseParams = logical ? [logical.id, logical.variant] : [ref.namespace, ref.id, ref.version];
    const hotSql = cursorKey
      ? `SELECT * FROM history_source_occurrences WHERE ${where} AND (source_namespace>? OR (source_namespace=? AND occurrence_id>?)) ORDER BY source_namespace,occurrence_id LIMIT ?`
      : `SELECT * FROM history_source_occurrences WHERE ${where} ORDER BY source_namespace,occurrence_id LIMIT ?`;
    const hotParams = cursorKey ? [...baseParams, cursorKey[0], cursorKey[0], cursorKey[1], limit + 1] : [...baseParams, limit + 1];
    const hotRows = this.db.prepare(hotSql).all(...hotParams) as any[];
    if (!mainColdBinding(this.db)) return hotRows;

    const targets: Array<[string, string, number]> = logical
      ? (this.db.prepare('SELECT message_namespace,message_id,message_version FROM history_message_aliases WHERE logical_id=? AND variant_id=?').all(logical.id, logical.variant) as any[]).map(r => [r.message_namespace, r.message_id, Number(r.message_version)])
      : [[ref.namespace, ref.id, ref.version]];
    const byKey = new Map<string, any>();
    for (const r of hotRows) byKey.set(r.source_namespace + '\0' + r.occurrence_id, r);
    const pageNeed = limit + 1;
    // P1-5: Push keyset cursor directly into cold_index_aux (no 10,000 hard cap!),
    // advancing per-target cold cursor if duplicates with hot rows reduce unique yield.
    for (const [ns, id, ver] of targets) {
      const auxKey = JSON.stringify([ns, id, ver]);
      let afterK1 = cursorKey?.[0];
      let afterK2 = cursorKey?.[1];
      let addedUnique = 0;
      while (addedUnique < pageNeed) {
        const batch = queryColdByAuxKey(this.db, 'source_occurrence', auxKey, {
          ...(afterK1 !== undefined ? {afterKey1: afterK1, afterKey2: afterK2} : {}),
          limit: pageNeed,
        });
        if (!batch.length) break;
        for (const c of batch) {
          const item = c.item;
          const k = String(item.source_namespace) + '\0' + String(item.occurrence_id);
          if (!byKey.has(k)) {
            byKey.set(k, {
              source_namespace: item.source_namespace,
              occurrence_id: item.occurrence_id,
              message_namespace: item.message_namespace,
              message_id: item.message_id,
              message_version: Number(item.message_version),
              source_surface: item.source_surface,
              source_session_id: item.source_session_id ?? null,
              source_message_id: item.source_message_id ?? null,
              source_ordinal: item.source_ordinal ?? null,
              observed_at: item.observed_at ?? null,
              identity_evidence: item.identity_evidence,
              payload_json: typeof item.payload_json === 'string' ? item.payload_json : JSON.stringify(item.payload),
            });
            addedUnique++;
          }
        }
        if (batch.length < pageNeed) break;
        const last = batch[batch.length - 1];
        afterK1 = last.key1;
        afterK2 = last.key2;
      }
    }
    const cmp = (a: string, b: string) => a === b ? 0 : Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
    return [...byKey.values()].sort((a, b) => cmp(a.source_namespace, b.source_namespace) || cmp(a.occurrence_id, b.occurrence_id)).slice(0, limit + 1);
  }
  getSources(ref:Ref&{version:number},limit=200):SourceOccurrence[] {
    assertVersion(ref);limitValue(limit);
    this.getMessage(ref,ref.version);
    const rows=this.fetchMergedSourcesPage(ref,limit);
    return bounded(rows,limit).map(sourceFrom);
  }
  getSourcesPage(ref:Ref&{version:number},options:PageOptions={}) {
    assertVersion(ref);this.getMessage(ref,ref.version);
    const limit=limitValue(options.limit??100);
    let cursorKey:[string,string]|undefined;
    if(options.after) {
      if(options.after.length>16384)fail('Invalid cursor',400);
      let c:any;try{c=JSON.parse(Buffer.from(options.after,'base64url').toString('utf8'));}catch{fail('Invalid cursor',400);}
      if(c?.v!==1||c.kind!=='sources'||canonical(c.scope)!==canonical(ref)||!Array.isArray(c.key)||c.key.length!==2||c.key.some((v:unknown)=>typeof v!=='string'))fail('Cursor scope mismatch',400);
      cursorKey=[c.key[0],c.key[1]];
    }
    const rows=this.fetchMergedSourcesPage(ref,limit,cursorKey);
    const hasMore=rows.length>limit,page=rows.slice(0,limit),last=page.at(-1);
    return {items:page.map(sourceFrom),hasMore,nextCursor:hasMore?Buffer.from(JSON.stringify({v:1,kind:'sources',scope:ref,key:[last.source_namespace,last.occurrence_id]})).toString('base64url'):null};
  }
  getReplyLinks(ref:Ref&{version:number},limit=200):ReplyLink[] {
    assertVersion(ref);limitValue(limit);
    this.getMessage(ref,ref.version);
    return bounded(this.db.prepare('SELECT * FROM history_reply_links WHERE (response_namespace=? AND response_id=? AND response_version=?) OR (input_namespace=? AND input_id=? AND input_version=?) ORDER BY response_namespace,response_id,response_version,input_namespace,input_id,input_version,relation LIMIT ?')
      .all(ref.namespace,ref.id,ref.version,ref.namespace,ref.id,ref.version,limit+1) as any[],limit)
      .map(r=>({response:{namespace:r.response_namespace,id:r.response_id,version:r.response_version},input:{namespace:r.input_namespace,id:r.input_id,version:r.input_version},relation:r.relation,evidenceKind:r.evidence_kind,evidenceRef:r.evidence_ref}));
  }
  getReplyLinksPage(ref:Ref&{version:number},options:PageOptions={}) {
    assertVersion(ref);this.getMessage(ref,ref.version);
    return keysetPage(this.db,{select:'SELECT * FROM history_reply_links',where:'(response_namespace=? AND response_id=? AND response_version=?) OR (input_namespace=? AND input_id=? AND input_version=?)',
      parameters:[ref.namespace,ref.id,ref.version,ref.namespace,ref.id,ref.version],keys:['response_namespace','response_id','response_version','input_namespace','input_id','input_version','relation'],kind:'replies',scope:ref,options,
      map:(r:any):ReplyLink=>({response:{namespace:r.response_namespace,id:r.response_id,version:r.response_version},input:{namespace:r.input_namespace,id:r.input_id,version:r.input_version},relation:r.relation,evidenceKind:r.evidence_kind,evidenceRef:r.evidence_ref})});
  }
  getObservations(scope:Scope,limit=200):Observation[] {
    assertRef(scope);limitValue(limit);
    if(!mainColdBinding(this.db)) {
      return bounded(this.db.prepare('SELECT * FROM history_observations WHERE scope_kind=? AND scope_namespace=? AND scope_id=? ORDER BY namespace,id LIMIT ?')
        .all(scope.kind,scope.namespace,scope.id,limit+1) as any[],limit).map(observationFrom);
    }
    const byKey=new Map<string,any>();
    for(const r of this.db.prepare('SELECT * FROM history_observations WHERE scope_kind=? AND scope_namespace=? AND scope_id=?').all(scope.kind,scope.namespace,scope.id) as any[]) {
      byKey.set(r.namespace+'\0'+r.id,r);
    }
    for(const c of queryColdByAuxKey(this.db,'observation',JSON.stringify([scope.kind,scope.namespace,scope.id]))) {
      const item=c.item;
      const k=String(item.namespace)+'\0'+String(item.id);
      if(!byKey.has(k)) {
        byKey.set(k,{
          namespace:item.namespace,id:item.id,conversation_namespace:item.conversation_namespace,conversation_id:item.conversation_id,
          kind:item.kind,scope_kind:item.scope_kind,scope_namespace:item.scope_namespace,scope_id:item.scope_id,
          observed_at:item.observed_at??null,source_surface:item.source_surface,adapter_version:item.adapter_version,
          payload_json:typeof item.payload_json==='string'?item.payload_json:JSON.stringify(item.payload),
        });
      }
    }
    const cmp=(a:string,b:string)=>a===b?0:Buffer.compare(Buffer.from(a,'utf8'),Buffer.from(b,'utf8'));
    const merged=[...byKey.values()].sort((a,b)=>cmp(a.namespace,b.namespace)||cmp(a.id,b.id));
    return bounded(merged.slice(0,limit+1),limit).map(observationFrom);
  }
  getConversationObservations(conversation:Ref,options:{before?:string;limit?:number}={}):ObservationPage {
    this.conversationProject(conversation);const limit=limitValue(options.limit??100);let before:number|bigint=9223372036854775807n;
    if(options.before) {
      if(options.before.length>4096)fail('Invalid cursor',400);
      let cursor:any;try{cursor=JSON.parse(Buffer.from(options.before,'base64url').toString('utf8'));}catch{fail('Invalid cursor',400);}
      if(cursor?.v!==1||cursor.kind!=='observations'||canonical(cursor.conversation)!==canonical(conversation)||!Number.isSafeInteger(cursor.before)||cursor.before<1)fail('Cursor scope mismatch',400);
      before=cursor.before;
    }
    const hotRows=this.db.prepare("SELECT rowid AS cursor_position,* FROM history_observations WHERE conversation_namespace=? AND conversation_id=? AND rowid<? AND kind NOT IN ('legacy_event','tool') ORDER BY rowid DESC LIMIT ?")
      .all(conversation.namespace,conversation.id,before,limit+1) as any[];
    if(!mainColdBinding(this.db)) {
      const hasMore=hotRows.length>limit,page=hotRows.slice(0,limit);
      return {items:page.map(observationFrom),hasMore,nextCursor:hasMore?Buffer.from(JSON.stringify({v:1,kind:'observations',conversation,before:page.at(-1)!.cursor_position})).toString('base64url'):null};
    }
    // 2-layer merge BEFORE LIMIT: fetch enough cold items matching the kind filter and merge by cursor_position DESC.
    const byKey=new Map<string,any>();
    for(const r of hotRows) byKey.set(r.namespace+'\0'+r.id,r);
    let coldBefore:number|bigint=before;
    let coldMatched=0;
    while(coldMatched<limit+1) {
      const batch=queryColdByConversation(this.db,'observation',conversation.namespace,conversation.id,{beforeRowid:coldBefore,order:'DESC',limit:(limit+1)*2});
      if(!batch.length)break;
      for(const c of batch) {
        coldBefore=c.origRowid;
        const item=c.item;
        if(item.kind==='legacy_event'||item.kind==='tool')continue;
        const k=String(item.namespace)+'\0'+String(item.id);
        if(!byKey.has(k)) {
          byKey.set(k,{
            cursor_position:c.origRowid,namespace:item.namespace,id:item.id,
            conversation_namespace:item.conversation_namespace,conversation_id:item.conversation_id,
            kind:item.kind,scope_kind:item.scope_kind,scope_namespace:item.scope_namespace,scope_id:item.scope_id,
            observed_at:item.observed_at??null,source_surface:item.source_surface,adapter_version:item.adapter_version,
            payload_json:typeof item.payload_json==='string'?item.payload_json:JSON.stringify(item.payload),
          });
          coldMatched++;
        }
      }
      if(batch.length<(limit+1)*2)break;
    }
    const merged=[...byKey.values()].sort((a,b)=>Number(b.cursor_position)-Number(a.cursor_position));
    const hasMore=merged.length>limit,page=merged.slice(0,limit);
    return {items:page.map(observationFrom),hasMore,nextCursor:hasMore?Buffer.from(JSON.stringify({v:1,kind:'observations',conversation,before:page.at(-1)!.cursor_position})).toString('base64url'):null};
  }
  integrity() {
    const sqlite=(this.db.prepare('PRAGMA integrity_check').get() as any).integrity_check;
    const foreignKeys=this.db.prepare('PRAGMA foreign_key_check').all();
    const missing=this.db.prepare('SELECT m.namespace,m.id FROM history_messages m WHERE NOT EXISTS(SELECT 1 FROM history_message_versions v WHERE v.message_namespace=m.namespace AND v.message_id=m.id)').all();
    let coldOk=true;
    if(mainColdBinding(this.db)) {
      try { openBoundColdStore(this.db); } catch { coldOk=false; }
    }
    return {sqlite,foreignKeys,versionlessMessages:missing,coldOk,ok:sqlite==='ok'&&!foreignKeys.length&&!missing.length&&coldOk};
  }
}
