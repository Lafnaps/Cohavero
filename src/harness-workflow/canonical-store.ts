import type {DatabaseSync} from 'node:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {HistoryRepository,canonical} from '../harness-history/repository.ts';
import type {Message,Conversation} from '../types.ts';
import type {MessageVersionRef,Block} from '../harness-history/types.ts';
import {publicTurnProvenance} from '../turn-provenance.ts';

// Operational patches use optional undefined fields; the former JSON store
// omitted these object properties. Keep that boundary behavior while leaving
// History's JSON contract strict (including undefined array items/non-JSON values).
function operationalValue(value:any):any {
  if(Array.isArray(value))return value.map(operationalValue);
  if(value && typeof value==='object' && (Object.getPrototypeOf(value)===Object.prototype || Object.getPrototypeOf(value)===null))
    return Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined).map(([k,v])=>[k,operationalValue(v)]));
  return value;
}
const hash=(v:unknown)=>createHash('sha256').update(canonical(v)).digest('hex');
function content(m:Message,namespace:string):Block[] {
  return [{type:'text',text:m.text},...m.attachments.map(id=>({type:'attachment',artifact:{namespace:namespace+':attachments',id}})),
    ...(m.displayText===undefined?[]:[{type:'display_text',text:m.displayText}])];
}
function metadata(m:Message) {const {text,attachments,displayText,...rest}=m;return rest;}
export const canonicalStoreVersion='cohavero.store@1';
export function hasStreamingDraftsTable(db:DatabaseSync):boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_streaming_drafts'").get();
}
export function installStreamingDrafts(db:DatabaseSync) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_journal'").get())return;
  db.exec(`CREATE TABLE IF NOT EXISTS message_streaming_drafts(
      id TEXT PRIMARY KEY REFERENCES message_journal(id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL,
      blocks_json TEXT NOT NULL CHECK(json_valid(blocks_json)),
      data_json TEXT NOT NULL CHECK(json_valid(data_json)),
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS message_streaming_drafts_conversation ON message_streaming_drafts(conversation_id);`);
}
/** Compatibility readers use this non-writable view. Content has one writer: History versions (plus live streaming draft overlay). */
const effectiveDataExpr=`coalesce(d.data_json,j.data)`;
const effectiveBlocksExpr=`coalesce(d.blocks_json,v.blocks_json)`;
const contentView=`json_patch(${effectiveDataExpr},json_object('text',coalesce((SELECT group_concat(json_extract(b.value,'$.text'),'')
    FROM json_each(${effectiveBlocksExpr}) b WHERE json_extract(b.value,'$.type')='text'),''),
    'attachments',json(coalesce((SELECT json_group_array(json_extract(b.value,'$.artifact.id'))
    FROM json_each(${effectiveBlocksExpr}) b WHERE json_extract(b.value,'$.type')='attachment'),'[]'))))`;
const view=`CREATE VIEW messages AS SELECT j.rowid AS rowid,j.id,j.conversation_id,
    CASE WHEN EXISTS(SELECT 1 FROM json_each(${effectiveBlocksExpr}) b WHERE json_extract(b.value,'$.type')='display_text')
    THEN json_set(${contentView},'$.displayText',(SELECT json_extract(b.value,'$.text') FROM json_each(${effectiveBlocksExpr}) b WHERE json_extract(b.value,'$.type')='display_text' LIMIT 1)) ELSE ${contentView} END AS data
  FROM message_journal j JOIN history_resolved_message_versions v ON v.message_namespace=j.history_namespace
   AND v.message_id=j.history_id AND v.version=j.history_version
  LEFT JOIN message_streaming_drafts d ON d.id=j.id`;

export class CanonicalMessageStore {
  readonly history:HistoryRepository;
  constructor(readonly db:DatabaseSync,readonly namespace:string,readonly strictProjects=true) {this.history=new HistoryRepository(db);}
  defaultProjectId():string {const row=this.db.prepare("SELECT value FROM harness_store_meta WHERE key='personal_project'").get() as any;if(!row)throw Error('Personal project UUID is not installed');return JSON.parse(row.value).projectId;}
  private resolveProjectId(project:string):string {
    const isUuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(project);
    if(this.strictProjects) {
      if(!this.db.prepare('SELECT 1 FROM history_projects WHERE project_id=?').get(project))
        throw Error('Project UUID is not installed in canonical history');
      return project;
    }
    const projectId=isUuid?project:(()=>{
      const h=createHash('sha256').update('test-project:'+project).digest('hex');
      return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`;
    })();
    if(!this.db.prepare('SELECT 1 FROM history_projects WHERE project_id=?').get(projectId)) {
      this.history.project({projectId,name:project||projectId,description:'',manifestRevision:'1',manifestSource:'test:auto',manifestSourceHash:null});
    }
    return projectId;
  }
  ensureConversation(c:Conversation) {
    const ref={namespace:this.namespace,id:c.id};
    const projectId=this.resolveProjectId(c.project);
    const row=this.db.prepare('SELECT project_id FROM history_conversations WHERE namespace=? AND id=?').get(ref.namespace,ref.id) as any;
    if(row&&row.project_id!==projectId)throw Error('Canonical conversation identity conflict');
    if(!row)this.history.conversation({ref,projectId,entityId:c.entityId??null,title:c.title});
    return ref;
  }
  syncConversation(c:Conversation) {
    const ref={namespace:this.namespace,id:c.id};
    const projectId=this.resolveProjectId(c.project);
    this.db.prepare(`INSERT INTO history_conversations(namespace,id,project_id,entity_id,title) VALUES(?,?,?,?,?)
      ON CONFLICT(namespace,id) DO UPDATE SET project_id=excluded.project_id,entity_id=excluded.entity_id,title=excluded.title`).run(ref.namespace,ref.id,projectId,c.entityId??null,c.title);
  }
  event(c:Conversation,seq:number,type:string,title:string,body:string,at:string) {
    const conversation=this.ensureConversation(c);
    this.history.recordObservation({ref:{namespace:this.namespace+':events',id:String(seq)},conversation,kind:'legacy_event',
      scope:{kind:'session',...conversation},observedAt:at,source:{surface:'workspace_store',adapterVersion:'canonical-store-v1'},
      payload:{legacyEvent:{seq,conversation_id:c.id,type,title,body,created_at:at}}});
  }
  static open(db:DatabaseSync,strictProjects=true):CanonicalMessageStore|null {
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='harness_store_meta'").get())return null;
    const row=db.prepare("SELECT value FROM harness_store_meta WHERE key='canonical_store'").get() as any;
    if(!row)return null;
    const value=JSON.parse(row.value);
    if(value.version!==canonicalStoreVersion || !value.namespace)throw Error('Unsupported canonical store revision');
    return new CanonicalMessageStore(db,value.namespace,strictProjects);
  }
  static installReadView(db:DatabaseSync) {
    if(!CanonicalMessageStore.open(db))throw Error('Canonical Store marker required');
    db.exec('SAVEPOINT canonical_view');
    try{installStreamingDrafts(db);db.exec('DROP VIEW IF EXISTS messages');db.exec(view);db.exec('RELEASE canonical_view');}
    catch(e){db.exec('ROLLBACK TO canonical_view; RELEASE canonical_view');throw e;}
  }
  static ensureIndexes(db:DatabaseSync) {
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_journal'").get())return;
    const norm=(s:string)=>s.replace(/\s+/g,' ').trim();
    const ensure=(name:string,ddl:string)=>{
      const old=db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name) as {sql?:string}|undefined;
      if(old?.sql&&norm(old.sql)===norm(ddl))return;
      if(old)db.exec(`DROP INDEX ${name}`);
      db.exec(ddl);
    };
    db.exec('SAVEPOINT canonical_indexes');
    try {
      ensure('message_journal_history_ref','CREATE INDEX message_journal_history_ref ON message_journal(history_namespace, history_id)');
      ensure('message_journal_conv_created',"CREATE INDEX message_journal_conv_created ON message_journal(conversation_id, coalesce(json_extract(data,'$.createdAt'),'') DESC, id DESC)");
      db.exec('RELEASE canonical_indexes');
    } catch(e){db.exec('ROLLBACK TO canonical_indexes; RELEASE canonical_indexes');throw e;}
  }
  /** Initialize a brand-new database directly in canonical message_journal schema (no legacy messages table). */
  static initializeFresh(
    db:DatabaseSync,
    options:{namespace?:string;personalProjectId?:string;strictProjects?:boolean}={},
  ):CanonicalMessageStore {
    const existing=CanonicalMessageStore.open(db,options.strictProjects!==false);
    if(existing)return existing;
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get())
      throw Error('Legacy messages table is no longer supported; canonical message_journal schema is required');
    const namespace=options.namespace || 'workspace:'+randomUUID();
    if(!namespace.startsWith('workspace:'))throw Error('Stable workspace source namespace required');
    const personalId=options.personalProjectId || randomUUID();
    HistoryRepository.initialize(db,fs.readFileSync(new URL('../harness-history/schema.sql',import.meta.url),'utf8'));
    const s=new CanonicalMessageStore(db,namespace,options.strictProjects!==false);
    s.history.transaction(()=>{
      db.exec(`CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS message_journal(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id),data TEXT NOT NULL,
        history_namespace TEXT NOT NULL,history_id TEXT NOT NULL,history_version INTEGER NOT NULL,
        FOREIGN KEY(history_namespace,history_id,history_version) REFERENCES history_message_versions(message_namespace,message_id,version));
        CREATE INDEX IF NOT EXISTS message_journal_conversation ON message_journal(conversation_id);
        CREATE INDEX IF NOT EXISTS message_journal_status ON message_journal(conversation_id,json_extract(data,'$.status'));
        CREATE TABLE IF NOT EXISTS harness_store_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);`);
      CanonicalMessageStore.ensureIndexes(db);
      installStreamingDrafts(db);
      db.exec('DROP VIEW IF EXISTS messages');
      db.exec(view);
      s.history.project({projectId:personalId,name:'Personal',description:'Personal conversations',
        manifestRevision:'1',manifestSource:'cohavero:personal',manifestSourceHash:null});
      db.prepare('INSERT OR IGNORE INTO harness_store_meta(key,value) VALUES(?,?)').run('personal_project',JSON.stringify({projectId:personalId}));
      db.prepare('INSERT OR IGNORE INTO harness_store_meta(key,value) VALUES(?,?)').run('canonical_store',canonical({version:canonicalStoreVersion,namespace,sourceMessageCount:0}));
    });
    return s;
  }
  write(m:Message,c:Conversation,position?:number,sourceRef?:MessageVersionRef,options?:{draft?:boolean}) {
    m=operationalValue(m) as Message;
    canonical(m); // Reject unsupported values before changing canonical history.
    return this.history.transaction(()=>{
      const old=this.db.prepare('SELECT rowid AS position,* FROM message_journal WHERE id=?').get(m.id) as any;
      const ref=old?{namespace:old.history_namespace,id:old.history_id}:sourceRef??{namespace:this.namespace,id:m.id};
      const hasDrafts=hasStreamingDraftsTable(this.db);
      const existingDraft=old&&hasDrafts
        ? (this.db.prepare('SELECT blocks_json,data_json FROM message_streaming_drafts WHERE id=?').get(m.id) as {blocks_json:string;data_json:string}|undefined)
        : undefined;
      const prevStatus=existingDraft?JSON.parse(existingDraft.data_json).status:(old?JSON.parse(old.data).status:undefined);
      let existing:ReturnType<HistoryRepository['getMessage']>|undefined;
      try {existing=this.history.getMessage(ref);} catch(e:any){if(e.status!==404)throw e;}
      const conversation={namespace:existing?.conversation.namespace??this.namespace,id:c.id};
      const projectId=this.resolveProjectId(c.project);
      if(!existing) {
        const prior=this.db.prepare('SELECT project_id FROM history_conversations WHERE namespace=? AND id=?').get(conversation.namespace,c.id) as any;
        if(prior&&prior.project_id!==projectId)throw Error('Canonical conversation project conflict');
        if(!prior)this.history.conversation({ref:conversation,projectId,entityId:c.entityId??null,title:c.title});
      } else if(existing.conversation.id!==c.id || this.history.conversationProject(existing.conversation)!==projectId)throw Error('Canonical message binding conflict');
      const blocks=content(m,ref.namespace),data=metadata(m);
      const isDraftWrite=m.status==='streaming'||options?.draft===true;
      // Streaming delta fast-path: after fragment #1 (v1 partial), update ONLY the
      // ephemeral single-row draft table until settlement (0 new versions/occurrences).
      // Keep message_journal.data $.createdAt in lockstep whenever a draft patch alters it
      // so message_journal_conv_created and keyset pagination remain 100% consistent.
      if(old && hasDrafts && isDraftWrite && (prevStatus==='streaming' || !!existingDraft || options?.draft===true)) {
        const oldData=JSON.parse(old.data);
        if(oldData?.createdAt!==data?.createdAt) {
          if(data?.createdAt===undefined) {
            this.db.prepare("UPDATE message_journal SET data=json_remove(data,'$.createdAt') WHERE id=?").run(m.id);
          } else {
            this.db.prepare("UPDATE message_journal SET data=json_set(data,'$.createdAt',?) WHERE id=?").run(data.createdAt,m.id);
          }
        }
        this.db.prepare(`INSERT INTO message_streaming_drafts(id,conversation_id,blocks_json,data_json,updated_at) VALUES(?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET conversation_id=excluded.conversation_id,blocks_json=excluded.blocks_json,data_json=excluded.data_json,updated_at=excluded.updated_at`)
          .run(m.id,m.conversationId,canonical(blocks),JSON.stringify(data),new Date().toISOString());
        return {namespace:ref.namespace,id:ref.id,version:Number(old.history_version)};
      }
      const nextPosition=old?.position??position??Number((this.db.prepare('SELECT coalesce(max(rowid),0)+1 AS n FROM message_journal').get() as any).n);
      const same=existing&&canonical(existing.current.blocks)===canonical(blocks);
      const version=same?existing!.current.ref.version:(existing?.current.ref.version??0)+1;
      const message=existing?{ref:existing.ref,conversation:existing.conversation,position:existing.position,kind:existing.kind,authorId:existing.authorId,
        sourceCreatedAt:existing.sourceCreatedAt,receivedAt:existing.receivedAt}:{ref,conversation,position:nextPosition,kind:m.role,authorId:m.sender??null,sourceCreatedAt:m.createdAt,receivedAt:m.createdAt};
      if(!same)this.history.putMessage(message,{ref:{...ref,version},blocks,editedAt:existing?new Date().toISOString():null,completeness:isDraftWrite?'partial':'unknown'});
      if(!same&&existing?.logicalIdentity)this.db.prepare('INSERT OR IGNORE INTO history_message_aliases VALUES(?,?,?,?,?,?)').run(ref.namespace,ref.id,version,
        existing.logicalIdentity.id,'web:'+hash(blocks),canonical({kind:'durable-workspace-message-version',previous:existing.current.ref}));
      if(hasDrafts && !(options?.draft===true) && (existingDraft || !isDraftWrite)) {
        this.db.prepare('DELETE FROM message_streaming_drafts WHERE id=?').run(m.id);
      }
      this.db.prepare(`INSERT INTO message_journal(rowid,id,conversation_id,data,history_namespace,history_id,history_version) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET data=excluded.data,history_version=excluded.history_version`).run(nextPosition,m.id,m.conversationId,JSON.stringify(data),ref.namespace,ref.id,version);
      if(hasDrafts && options?.draft===true) {
        // Mirror fragment #1 into message_streaming_drafts immediately so incremental readers
        // (such as SearchIndex) distinguish ephemeral live drafts from committed messages from the
        // very first chunk (115-V2-P2-03).
        this.db.prepare(`INSERT INTO message_streaming_drafts(id,conversation_id,blocks_json,data_json,updated_at) VALUES(?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET conversation_id=excluded.conversation_id,blocks_json=excluded.blocks_json,data_json=excluded.data_json,updated_at=excluded.updated_at`)
          .run(m.id,m.conversationId,canonical(blocks),JSON.stringify(data),new Date().toISOString());
      }
      const occurrenceHash=hash([m,c.nativeId]),baseOccurrenceId=m.id+':'+occurrenceHash;
      const existingOccurrence=this.db.prepare('SELECT message_version FROM history_source_occurrences WHERE source_namespace=? AND occurrence_id=?')
        .get(this.namespace+':operational',baseOccurrenceId) as {message_version:number}|undefined;
      const occurrenceId=existingOccurrence && existingOccurrence.message_version!==version
        ? `${m.id}:v${version}:${occurrenceHash}`
        : baseOccurrenceId;
      this.history.recordOccurrence({sourceNamespace:this.namespace+':operational',occurrenceId,message:{...ref,version},
        sourceSurface:'workspace_store',sourceSessionId:c.nativeId,sourceMessageId:m.id,sourceOrdinal:nextPosition,observedAt:m.createdAt,
        identityEvidence:'durable-workspace-id',payload:{operationalMetadata:publicTurnProvenance(data)}});
      const binding=m.publicationBinding;
      if(binding?.version===1 && binding.inputId) {
        const input=this.db.prepare('SELECT history_namespace,history_id,history_version FROM message_journal WHERE id=? AND conversation_id=?').get(binding.inputId,c.id) as any;
        const count=input?(this.db.prepare('SELECT count(*) AS n FROM history_message_versions WHERE message_namespace=? AND message_id=?').get(input.history_namespace,input.history_id) as any).n:0;
        const retained=input&&this.db.prepare("SELECT 1 FROM history_reply_links WHERE response_namespace=? AND response_id=? AND response_version=? AND input_namespace=? AND input_id=? AND input_version=? AND relation='answers'").get(ref.namespace,ref.id,version,input.history_namespace,input.history_id,input.history_version);
        if(input && count===1 && !retained)this.history.recordReply({response:{...ref,version},input:{namespace:input.history_namespace,id:input.history_id,version:input.history_version},
          relation:'answers',evidenceKind:'protocol',evidenceRef:'publicationBinding:'+hash(binding)});
      }
      return {namespace:ref.namespace,id:ref.id,version};
    });
  }
}

/** Atomically reconciles any legacy streaming-draft createdAt mismatch against message_journal. */
export function reconcileStreamingDraftCreatedAt(db: DatabaseSync): number {
  if (!hasStreamingDraftsTable(db)) return 0;
  const hasDivergent = db.prepare(
    "SELECT 1 FROM message_streaming_drafts d JOIN message_journal m ON m.id=d.id WHERE json_extract(d.data_json,'$.createdAt') IS NOT json_extract(m.data,'$.createdAt') LIMIT 1",
  ).get();
  if (!hasDivergent) return 0;
  const update = () =>
    Number(
      db.prepare(`
        UPDATE message_journal AS m
        SET data = CASE
          WHEN json_extract(d.data_json, '$.createdAt') IS NULL THEN json_remove(m.data, '$.createdAt')
          ELSE json_set(m.data, '$.createdAt', json_extract(d.data_json, '$.createdAt'))
        END
        FROM message_streaming_drafts AS d
        WHERE m.id = d.id
          AND json_extract(d.data_json, '$.createdAt') IS NOT json_extract(m.data, '$.createdAt')
      `).run().changes,
    );
  if (db.isTransaction) {
    db.exec('SAVEPOINT reconcile_streaming_draft_created_at');
    try {
      const changes = update();
      db.exec('RELEASE reconcile_streaming_draft_created_at');
      return changes;
    } catch (error) {
      db.exec('ROLLBACK TO reconcile_streaming_draft_created_at; RELEASE reconcile_streaming_draft_created_at');
      throw error;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const changes = update();
    db.exec('COMMIT');
    return changes;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Crash-recovery settlement for orphaned streaming drafts. Preserves Stop/UNKNOWN
 * and commentary semantics; never promotes an unfinished stream to 'completed'. */
export function settleOrphanedStreamingDrafts(
  db: DatabaseSync,
  options: {conversationId?: string; status?: 'interrupted' | 'commentary'} = {},
): {settled: number; ids: string[]} {
  const store = CanonicalMessageStore.open(db);
  if (!store || !hasStreamingDraftsTable(db)) return {settled: 0, ids: []};
  const drafts = (options.conversationId
    ? db.prepare('SELECT id,conversation_id,blocks_json,data_json FROM message_streaming_drafts WHERE conversation_id=? ORDER BY rowid').all(options.conversationId)
    : db.prepare('SELECT id,conversation_id,blocks_json,data_json FROM message_streaming_drafts ORDER BY rowid').all()) as Array<{
    id: string;
    conversation_id: string;
    blocks_json: string;
    data_json: string;
  }>;
  const ids: string[] = [];
  for (const draft of drafts) {
    const convRow = db.prepare('SELECT data FROM conversations WHERE id=?').get(draft.conversation_id) as {data: string} | undefined;
    if (!convRow) continue;
    const conv = JSON.parse(convRow.data) as Conversation;
    const meta = JSON.parse(draft.data_json);
    const blocks = JSON.parse(draft.blocks_json) as Block[];
    const text = blocks.filter(b => b.type === 'text').map(b => String(b.text || '')).join('');
    const attachments = blocks.filter(b => b.type === 'attachment' && (b.artifact as any)?.id).map(b => String((b.artifact as any).id));
    const displayBlock = blocks.find(b => b.type === 'display_text');
    const settledStatus = options.status ?? (meta.turnProgress || meta.phase === 'commentary' ? 'commentary' : 'interrupted');
    const recovered: Message = {
      ...meta,
      id: draft.id,
      conversationId: draft.conversation_id,
      text,
      attachments,
      ...(displayBlock ? {displayText: String(displayBlock.text || '')} : {}),
      status: settledStatus,
    };
    store.write(recovered, conv);
    ids.push(draft.id);
  }
  return {settled: ids.length, ids};
}
