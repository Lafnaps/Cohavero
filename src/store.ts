import {CanonicalMessageStore,installStreamingDrafts,reconcileStreamingDraftCreatedAt} from './harness-workflow/canonical-store.ts';
import {ReadInputs} from './read-inputs.ts';
import {inputDispatchAllowed} from './dispatch-policy.ts';
import {autoAdmittedInput} from './harness-workflow/manual-work.ts';
import {validateTaskDispatchRecord} from './task-disposition.ts';
import {latestOwnerInstructionId} from './manual-self-continue.ts';
import {parseWorkRow, type RawWorkRow} from './workflow/work-row.ts';
import {CommandRejectedError, isSqliteBusyError} from './command-errors.ts';
export interface StoreOptions {
  eventBodyCompression?: boolean;
  sqliteStorageWrites?: boolean;
  testMode?: boolean;
  personalProjectId?: string;
  namespace?: string;
}
export type MessageMetadata = Omit<Message, 'text' | 'attachments' | 'displayText'>;
import { DatabaseSync, backup } from "node:sqlite";
import { randomUUID } from "node:crypto";
import fs from 'node:fs';
import {exportWorkspaceSnapshotWorker, type BackupExportControl} from './backup-export-worker.ts';
import {installHistoryRevisions,installArchiveRevisions} from './history-revision.ts';
import {installStorageReferenceRevision, bumpStorageReferenceRevision} from './storage-reference-revision.ts';
import {installNativeIdentity} from './harness-history/native-identity.ts';
import {installSharedHistoryContent} from './harness-history/shared-content.ts';
import {installNativeArchives} from './harness-history/native-archive-registry.ts';
import {installNativeEventProjection} from './harness-workflow/native-record-projection.ts';
import {installMainContentBinding,mainContentBinding,publishMainContent,sqliteStorageWriterEnabled} from './storage-main-binding.ts';
import {installProjectFolders} from './project-folders.ts';
import {installEntityDisplayNames} from './entity-display-name.ts';
import {installSidecarAuditSchema} from './sidecar-audit-schema.ts';
import {installSystemFactsSchema} from './system-facts.ts';
import {RECEIPT_TABLES_DDL} from './storage/receipt-schema.ts';
import {ExecutionSettingsState} from './execution-settings.ts';
import {OwnerAttention} from './owner-attention.ts';
import {ExecutionTiming} from './execution-timing.ts';
import {mainColdBinding,coldMaxKindOrigRowid,queryColdEventsByConversation} from './cold-history.ts';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {publishEncodedBuffer,MAX_WHOLE_BODY,type StorageRef} from './storage-codec.ts';
import {MAX_CONTENT_BYTES} from './content-storage.ts';
import type {
  Conversation,
  Message,
  Attachment,
  Activity,
} from "./types.ts";
export class AttachmentMetadataError extends Error {
  readonly code: "ATTACHMENT_MISSING" | "ATTACHMENT_METADATA_CORRUPT";
  readonly status: number;
  readonly attachmentId: string;
  constructor(
    attachmentId: string,
    code: "ATTACHMENT_MISSING" | "ATTACHMENT_METADATA_CORRUPT",
    message: string,
    status = 422,
  ) {
    super(message);
    this.name = "AttachmentMetadataError";
    this.attachmentId = attachmentId;
    this.code = code;
    this.status = status;
  }
}

export type StoreMutationEvent =
  | { kind: 'conversation'; id: string; conversationId: string }
  | { kind: 'message'; id: string; conversationId: string; deleted?: boolean };

export interface GeminiContextUsage {
  used: number;
  size: number;
  observedAt: string;
}

type CachedGeminiContext = { sessionId: string | null; usage: GeminiContextUsage };

function parseGeminiContextBody(raw: unknown, observedAt: string): CachedGeminiContext | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const used = Number(rec.used);
  const size = Number(rec.size);
  if (!Number.isFinite(used) || !Number.isFinite(size) || used <= 0 || size <= 0) return null;
  const sessionId = typeof rec.sessionId === 'string' && rec.sessionId.trim() ? rec.sessionId.trim() : null;
  return {
    sessionId,
    usage: { used: Math.round(used), size: Math.round(size), observedAt },
  };
}

export class Store {
  readonly instanceId = randomUUID();
  readonly executionSettings = new ExecutionSettingsState(this);
  readonly ownerAttention = new OwnerAttention(this);
  readonly executionTiming = new ExecutionTiming(this);
  db: DatabaseSync;
  readonly readInputs:ReadInputs;
  readonly canonical:CanonicalMessageStore;
  readonly dispatchPolicy: StoreOptions;
  private mutationListeners = new Set<(event: StoreMutationEvent) => void>();
  private geminiContextCache = new Map<string, CachedGeminiContext | null>();
  private readonly resolvedFile: string | null;
  constructor(private file: string, options: StoreOptions = {}) {
    const isMemory =
      !file ||
      file === ":memory:" ||
      file.startsWith("file::memory:") ||
      (file.startsWith("file:") && /[?&]mode=memory(?:&|$)/i.test(file));
    this.resolvedFile = isMemory ? null : path.resolve(file);
    this.dispatchPolicy = {
      ...(options.eventBodyCompression !== undefined ? {eventBodyCompression: options.eventBodyCompression} : {}),
      ...(options.sqliteStorageWrites !== undefined ? {sqliteStorageWrites: options.sqliteStorageWrites} : {}),
    };
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout=15000;');
    this.readInputs=new ReadInputs(this.db);
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get()) {
      this.db.close();
      throw Error('Legacy messages table is no longer supported; canonical message_journal schema is required');
    }
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=15000; PRAGMA cache_size=-65536; PRAGMA temp_store=MEMORY;
      CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_conversation ON events(conversation_id,seq);
      CREATE INDEX IF NOT EXISTS events_lane_stop ON events(conversation_id,seq) WHERE type IN ('status','session','model');
      CREATE TABLE IF NOT EXISTS profile_state(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dispatcher_meta(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      ${RECEIPT_TABLES_DDL}`);
    const strictProjects = options.testMode === false;
    this.canonical =
      CanonicalMessageStore.open(this.db, strictProjects) ??
      CanonicalMessageStore.initializeFresh(this.db, {
        namespace: options.namespace,
        personalProjectId: options.personalProjectId,
        strictProjects,
      });
    installStreamingDrafts(this.db);
    reconcileStreamingDraftCreatedAt(this.db);
    installHistoryRevisions(this.db);
    installSharedHistoryContent(this.db);
    installNativeIdentity(this.db);
    installNativeArchives(this.db);
    installNativeEventProjection(this.db);
    CanonicalMessageStore.ensureIndexes(this.db);
    installArchiveRevisions(this.db);
    const readView=this.db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='messages'").get() as any;
    if(!readView||!readView.sql.includes('history_resolved_message_versions')||!readView.sql.includes('message_streaming_drafts'))CanonicalMessageStore.installReadView(this.db);
    installMainContentBinding(this.db,this.dispatchPolicy.sqliteStorageWrites);installStorageReferenceRevision(this.db);installProjectFolders(this.db);installEntityDisplayNames(this.db);installSidecarAuditSchema(this.db);installSystemFactsSchema(this.db);
    // Read-first idempotent cleanup of retired legacy triggers and tables (0 DDL writes on clean DBs).
    const retiredTriggers = new Set([
      'temporary_pause_conversation_update',
      'temporary_pause_conversation_delete',
      'temporary_pause_message_insert',
      'temporary_pause_message_update',
      'temporary_pause_message_delete',
      'temporary_pause_work_insert',
      'temporary_pause_work_update',
      'temporary_pause_work_delete',
      'temporary_pause_entity_policy_insert',
      'temporary_pause_entity_policy_update',
      'temporary_pause_entity_policy_delete',
      'temporary_pause_project_policy_insert',
      'temporary_pause_project_policy_update',
      'temporary_pause_project_policy_delete',
      'ux_insights_changes_conversations_INSERT',
      'ux_insights_changes_conversations_UPDATE',
      'ux_insights_changes_conversations_DELETE',
      'ux_insights_changes_events_INSERT',
      'ux_insights_changes_events_UPDATE',
      'ux_insights_changes_events_DELETE',
      'ux_insights_changes_message_journal_INSERT',
      'ux_insights_changes_message_journal_UPDATE',
      'ux_insights_changes_message_journal_DELETE',
      'ux_insights_changes_messages_INSERT',
      'ux_insights_changes_messages_UPDATE',
      'ux_insights_changes_messages_DELETE',
      'ux_insights_changes_workspace_entities_INSERT',
      'ux_insights_changes_workspace_entities_UPDATE',
      'ux_insights_changes_workspace_entities_DELETE',
      'ux_insights_changes_workspace_work_INSERT',
      'ux_insights_changes_workspace_work_UPDATE',
      'ux_insights_changes_workspace_work_DELETE',
    ]);
    // Ordered child-before-parent so FK constraints among retired tables never block DROP under foreign_keys=ON.
    const retiredTables = [
      'lan_resolutions',
      'lan_outbox',
      'lan_events',
      'lan_tools',
      'lan_event_cursors',
      'lan_conversations',
      'lan_hosts',
      'device_commands',
      'device_bindings',
      'device_hosts',
      'entity_launch_policy',
      'handover_arm_state',
      'temporary_pause_receipts',
      'work_wake_receipts',
      'workspace_project_policy',
      'harness_migration_receipts',
      'workspace_lane_bindings',
      'terminal_messages',
      'engine_updates',
      'ux_baselines',
      'clear_check_receipts',
    ];
    const existingObjects = this.db
      .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('trigger','table')")
      .all() as Array<{ type: string; name: string }>;
    const existingTables = new Set<string>();
    for (const obj of existingObjects) {
      if (obj.type === 'trigger' && retiredTriggers.has(obj.name)) {
        this.db.exec(`DROP TRIGGER IF EXISTS "${obj.name}"`);
      } else if (obj.type === 'table') {
        existingTables.add(obj.name);
      }
    }
    for (const name of retiredTables) {
      if (existingTables.has(name)) {
        this.db.exec(`DROP TABLE IF EXISTS "${name}"`);
      }
    }
    this.normalizeLegacyServiceMessageRoles();
  }
  private normalizeLegacyServiceMessageRoles() {
    const legacyRows = this.db
      .prepare(
        `SELECT id, conversation_id, history_namespace, history_id FROM message_journal
         WHERE json_extract(data, '$.role') = 'user'
           AND (
             json_extract(data, '$.sender') = 'AgentWorkspace'
             OR json_extract(data, '$.sender') LIKE 'AgentWorkspace ·%'
             OR json_extract(data, '$.selfContinue') IS NOT NULL
             OR json_extract(data, '$.taskDispatch') IS NOT NULL
           )`,
      )
      .all() as Array<{id: string; conversation_id: string; history_namespace?: string | null; history_id?: string | null}>;
    if (!legacyRows.length) return;
    this.transaction(() => {
      const hasConv = this.db.prepare(`SELECT 1 FROM conversations WHERE id = ?`);
      const fixHistory = this.db.prepare(
        `UPDATE history_messages SET kind = 'system' WHERE namespace = ? AND id = ? AND kind = 'user'`,
      );
      for (const row of legacyRows) {
        if (!hasConv.get(row.conversation_id)) continue;
        this.patchMessage(row.id, {role: 'system'});
        if (row.history_namespace && row.history_id) {
          fixHistory.run(row.history_namespace, row.history_id);
        }
      }
    });
  }
  parentWakeAdmission?: (m:Message)=>boolean;
  selfContinueAdmission?: (m:Message)=>boolean;
  taskDispatchAdmission?: (m:Message)=>boolean;
  activeGeneration?: ()=>string|null;
  inputDispatchAllowed(m: Message): boolean {
    if(m.parentWake)return this.parentWakeAdmission?.(m)===true;
    if(m.selfContinue)return this.selfContinueAdmission?.(m)===true;
    if(m.taskDispatch) {
      if(this.taskDispatchAdmission)return this.taskDispatchAdmission(m)===true;
      try {
        const c=this.get(m.conversationId);
        const taskId=m.taskDispatch.taskId || m.taskId;
        if(!taskId)return false;
        const row=this.db.prepare('SELECT status, data FROM workspace_work WHERE id=?').get(taskId) as RawWorkRow|undefined;
        if(!row?.data)return false;
        const w=parseWorkRow(row);
        const latestOwnerId=latestOwnerInstructionId(this, c.id, taskId);
        return validateTaskDispatchRecord(c, w, m, latestOwnerId, {
          getMessage: (msgId) => this.message(msgId),
          db: this.db,
        });
      } catch {
        return false;
      }
    }
    return inputDispatchAllowed(m) || autoAdmittedInput(this.db,m);
  }
  conversations(): Conversation[] {
    return this.readInputs.memo('conversations',()=>this.db
      .prepare("SELECT data FROM conversations")
      .all()
      .map((r: any) => JSON.parse(r.data))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
  }
  get(id: string): Conversation {
    if(this.readInputs.active) {
      const rows=this.readInputs.memo('conversation-index',()=>Object.fromEntries(this.conversations().map(c=>[c.id,c])));
      if(!rows[id])throw Object.assign(new Error('Chat not found'),{status:404});
      return rows[id];
    }
    const row = this.db
      .prepare("SELECT data FROM conversations WHERE id=?")
      .get(id) as any;
    if (!row) throw Object.assign(new Error("Chat not found"), { status: 404 });
    return JSON.parse(row.data);
  }
  create(
    data: Partial<Conversation> &
      Pick<Conversation, "engine" | "profile" | "cwd">,
  ): Conversation {
    const now = new Date().toISOString();
    const c: Conversation = {
      id: randomUUID(),
      title: "New chat",
      project: data.project || this.canonical.defaultProjectId(),
      entity: "",
      model: "",
      effort: "medium",
      nativeId: null,
      nativePath: null,
      status: "idle",
      createdAt: now,
      updatedAt: now,
      error: null,
      pool: [],
      autoContinue: false,
      retryAt: null,
      runFile: null,
      bootstrap: "",
      task: "",
      taskState: "",
      testSession: true,
      ...data,
    };
    if(!c.project)c.project=this.canonical.defaultProjectId();
    this.transaction(()=>{
      this.db.prepare("INSERT INTO conversations VALUES(?,?)").run(c.id, JSON.stringify(c));
      this.canonical.syncConversation(c);
      this.emitMutation({kind: 'conversation', id: c.id, conversationId: c.id});
    });
    return c;
  }
  update(id: string, patch: Partial<Conversation>): Conversation {
    const c = {
      ...this.get(id),
      ...patch,
      id,
      updatedAt: new Date().toISOString(),
    };
    this.transaction(()=>{
      this.db.prepare("UPDATE conversations SET data=? WHERE id=?").run(JSON.stringify(c), id);
      this.canonical.syncConversation(c);
      this.emitMutation({kind: 'conversation', id, conversationId: id});
    });
    return c;
  }
  onMutation(listener: (event: StoreMutationEvent) => void): () => void {
    this.mutationListeners.add(listener);
    return () => {
      this.mutationListeners.delete(listener);
    };
  }
  private emitMutation(event: StoreMutationEvent) {
    if (!this.mutationListeners.size) return;
    const fire = () => {
      for (const listener of this.mutationListeners) {
        try { listener(event); } catch {}
      }
    };
    if (this.txDepth > 0 && !this.txUnmanaged) {
      this.txCallbacks.push(fire);
    } else if (!this.txUnmanaged && !Boolean((this.db as any).isTransaction)) {
      fire();
    }
  }
  private txDepth = 0;
  private txUnmanaged = false;
  private txCallbacks: Array<() => void> = [];
  afterCommit(cb: () => void) {
    if (this.txUnmanaged || (this.txDepth === 0 && Boolean((this.db as any).isTransaction))) {
      throw Error('Store.afterCommit cannot register inside an unmanaged SQLite transaction; use Store.transaction');
    }
    if (this.txDepth === 0) {
      try { cb(); } catch {}
    } else {
      this.txCallbacks.push(cb);
    }
  }
  // Synchronous only: durable queue acceptance and its state transition must
  // commit together. A savepoint also composes with journal transactions.
  transaction<T>(fn: () => T, immediate = false): T {
    if(this.readInputs.active)throw Error('A read-input projection cannot execute an action transaction');
    const externalTx = this.txDepth === 0 && Boolean((this.db as any).isTransaction);
    const useImmediate = immediate && this.txDepth === 0 && !externalTx;
    try {
      this.db.exec(useImmediate ? 'BEGIN IMMEDIATE' : 'SAVEPOINT store_write');
    } catch (error) {
      if (this.txDepth === 0 && !externalTx && isSqliteBusyError(error)) {
        throw new CommandRejectedError(
          'SQLITE_BUSY',
          'Database is temporarily busy; please retry',
          503,
          {retryable: true},
        );
      }
      throw error;
    }
    if (externalTx) this.txUnmanaged = true;
    this.txDepth++;
    const mark = this.txCallbacks.length;
    try {
      const value = fn();
      this.db.exec(useImmediate ? 'COMMIT' : 'RELEASE store_write');
      this.txDepth--;
      if (this.txDepth === 0) {
        this.txUnmanaged = false;
        if (this.txCallbacks.length) {
          const cbs = this.txCallbacks.splice(0);
          for (const cb of cbs) {
            try { cb(); } catch {}
          }
        }
      }
      return value;
    } catch (error) {
      this.txCallbacks.length = mark;
      this.txDepth--;
      if (this.txDepth === 0) this.txUnmanaged = false;
      this.db.exec(useImmediate ? 'ROLLBACK' : 'ROLLBACK TO store_write; RELEASE store_write');
      throw error;
    }
  }
  messages(id: string): Message[] {
    return this.db
      .prepare(
        "SELECT data FROM messages WHERE conversation_id=? ORDER BY rowid",
      )
      .all(id)
      .map((r: any) => JSON.parse(r.data));
  }
  message(id: string): Message | null {
    return this.readInputs.memo('message:'+id,()=>{
    const r = this.db
      .prepare("SELECT data FROM messages WHERE id=?")
      .get(id) as any;
    return r ? JSON.parse(r.data) : null;
    });
  }
  queuedMessages(id: string): Message[] {
    return this.readInputs.memo('queued:'+id,()=>this.db.prepare(
      "SELECT data FROM messages WHERE id IN (SELECT id FROM message_journal INDEXED BY message_journal_status WHERE conversation_id=? AND json_extract(data,'$.status')='queued') ORDER BY rowid",
    ).all(id).map((r: any) => JSON.parse(r.data)));
  }
  /** Read queued message metadata via status index + streaming draft overlay without resolving bodies. */
  queuedMessageMetadata(id: string): MessageMetadata[] {
    return this.readInputs.memo('queuedMeta:'+id,()=>this.db.prepare(
      `SELECT data FROM (
         SELECT j.rowid AS rowid, j.data AS data
         FROM message_journal j INDEXED BY message_journal_status
         WHERE j.conversation_id=? AND json_extract(j.data,'$.status')='queued'
           AND NOT EXISTS (SELECT 1 FROM message_streaming_drafts d WHERE d.id=j.id)
         UNION ALL
         SELECT j.rowid AS rowid, d.data_json AS data
         FROM message_streaming_drafts d
         JOIN message_journal j ON j.id=d.id
         WHERE d.conversation_id=? AND json_extract(d.data_json,'$.status')='queued'
       ) ORDER BY rowid`,
    ).all(id, id).map((r: any) => JSON.parse(r.data)));
  }
  /** Indexed existence check for any queued/sending/accepted row across all roles (draft-aware). */
  hasActiveOrQueuedMessage(id: string): boolean {
    if (
      this.db
        .prepare(
          `SELECT 1 FROM message_journal j INDEXED BY message_journal_status
           WHERE j.conversation_id=? AND json_extract(j.data,'$.status') IN ('queued','sending','accepted')
             AND NOT EXISTS (SELECT 1 FROM message_streaming_drafts d WHERE d.id=j.id)
           LIMIT 1`,
        )
        .get(id)
    ) {
      return true;
    }
    return !!this.db
      .prepare(
        `SELECT 1 FROM message_streaming_drafts
         WHERE conversation_id=? AND json_extract(data_json,'$.status') IN ('queued','sending','accepted')
         LIMIT 1`,
      )
      .get(id);
  }
  /** Indexed existence check for queued rows (optionally for a specific message ID, draft-aware). */
  hasQueuedMessage(id: string, messageId?: string): boolean {
    if (messageId !== undefined) {
      return !!this.db
        .prepare(
          `SELECT 1 FROM message_journal j
           LEFT JOIN message_streaming_drafts d ON d.id=j.id
           WHERE j.id=? AND j.conversation_id=? AND json_extract(coalesce(d.data_json,j.data),'$.status')='queued'
           LIMIT 1`,
        )
        .get(messageId, id);
    }
    if (
      this.db
        .prepare(
          `SELECT 1 FROM message_journal j INDEXED BY message_journal_status
           WHERE j.conversation_id=? AND json_extract(j.data,'$.status')='queued'
             AND NOT EXISTS (SELECT 1 FROM message_streaming_drafts d WHERE d.id=j.id)
           LIMIT 1`,
        )
        .get(id)
    ) {
      return true;
    }
    return !!this.db
      .prepare(
        `SELECT 1 FROM message_streaming_drafts
         WHERE conversation_id=? AND json_extract(data_json,'$.status')='queued'
         LIMIT 1`,
      )
      .get(id);
  }
  // Resume admission consumes only pending control metadata, not message bodies (draft-aware).
  pendingInputMetadata(id:string,includeQueued=false): MessageMetadata[] {
    return this.readInputs.memo('pending:'+id+':'+includeQueued,()=>{
    return this.db.prepare(`SELECT coalesce(d.data_json,j.data) AS data FROM message_journal j
      LEFT JOIN message_streaming_drafts d ON d.id=j.id
      WHERE j.conversation_id=? AND json_extract(coalesce(d.data_json,j.data),'$.role') IS NOT 'assistant'
      AND (json_extract(coalesce(d.data_json,j.data),'$.status') IN ('sending','accepted','steering','steered','steer_uncertain')
        OR json_type(coalesce(d.data_json,j.data),'$.completionPending')='true'
        OR (?=1 AND json_extract(coalesce(d.data_json,j.data),'$.status')='queued')) ORDER BY j.rowid`)
      .all(id,includeQueued?1:0).map((r:any)=>JSON.parse(r.data));
    });
  }
  /** First pending control row across all roles (matches account-selection guard without resolving bodies, draft-aware). */
  anyPendingControlMetadata(id: string): MessageMetadata | undefined {
    const row = this.db
      .prepare(
        `SELECT coalesce(d.data_json,j.data) AS data FROM message_journal j
         LEFT JOIN message_streaming_drafts d ON d.id=j.id
         WHERE j.conversation_id=?
         AND (json_extract(coalesce(d.data_json,j.data),'$.status') IN ('sending','accepted','steering','steered','steer_uncertain')
           OR json_type(coalesce(d.data_json,j.data),'$.completionPending')='true')
         ORDER BY j.rowid LIMIT 1`,
      )
      .get(id) as {data: string} | undefined;
    return row ? (JSON.parse(row.data) as MessageMetadata) : undefined;
  }
  /** Resolve full Message rows ONLY for uncertain (sending/accepted or completed+completionPending) entries (draft-aware). */
  uncertainMessages(id: string): Message[] {
    const ids = (
      this.db
        .prepare(
          `SELECT j.id FROM message_journal j
           LEFT JOIN message_streaming_drafts d ON d.id=j.id
           WHERE j.conversation_id=?
           AND (json_extract(coalesce(d.data_json,j.data),'$.status') IN ('sending','accepted')
             OR (json_extract(coalesce(d.data_json,j.data),'$.status')='completed'
               AND json_type(coalesce(d.data_json,j.data),'$.completionPending')='true'))
           ORDER BY j.rowid`,
        )
        .all(id) as {id: string}[]
    ).map((r) => r.id);
    if (!ids.length) return [];
    return this.db
      .prepare(`SELECT data FROM messages WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
      .all(JSON.stringify(ids))
      .map((r: any) => JSON.parse(r.data));
  }
  /** Lookup message rowid directly from message_journal without resolving the messages view. */
  messageRowid(conversationId: string, messageId: string): number | null {
    const row = this.db
      .prepare(`SELECT rowid FROM message_journal WHERE id=? AND conversation_id=?`)
      .get(messageId, conversationId) as {rowid: number} | undefined;
    return row ? Number(row.rowid) : null;
  }
  /** Read effective message metadata strictly after a given rowid in insertion order without resolving bodies. */
  messageMetadataAfter(conversationId: string, afterRowid: number): MessageMetadata[] {
    return (
      this.db
        .prepare(
          `SELECT coalesce(d.data_json,j.data) AS data FROM message_journal j
           LEFT JOIN message_streaming_drafts d ON d.id=j.id
           WHERE j.conversation_id=? AND j.rowid>? ORDER BY j.rowid`,
        )
        .all(conversationId, afterRowid) as {data: string}[]
    ).map((r) => JSON.parse(r.data) as MessageMetadata);
  }
  /** Scan effective message metadata in reverse insertion order without resolving canonical bodies. */
  findLastMessageMetadata(id:string,predicate:(m:MessageMetadata)=>boolean): MessageMetadata | null {
    return this.findLastMessageMetadataWithRowid(id, predicate)?.message ?? null;
  }
  /** Reverse effective metadata scan returning both journal rowid and parsed metadata (draft-aware). */
  findLastMessageMetadataWithRowid(
    id: string,
    predicate: (m: MessageMetadata) => boolean,
  ): {rowid: number; message: MessageMetadata} | null {
    const stmt = this.db.prepare(
      `SELECT j.rowid AS rowid, coalesce(d.data_json,j.data) AS data FROM message_journal j
       LEFT JOIN message_streaming_drafts d ON d.id=j.id
       WHERE j.conversation_id=? ORDER BY j.rowid DESC`,
    );
    for (const row of stmt.iterate(id) as Iterable<{rowid: number; data: string}>) {
      const message = JSON.parse(row.data) as MessageMetadata;
      if (predicate(message)) return {rowid: Number(row.rowid), message};
    }
    return null;
  }
  /** Check whether a direct owner steer was confirmed on the specified task/turn without scanning bodies (draft-aware). */
  hasConfirmedSteerForTurn(conversationId: string, taskId: string, turnId: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM message_journal j
         LEFT JOIN message_streaming_drafts d ON d.id=j.id
         WHERE j.conversation_id=?
         AND json_extract(coalesce(d.data_json,j.data),'$.role')='user'
         AND coalesce(json_extract(coalesce(d.data_json,j.data),'$.sender'),'')=''
         AND coalesce(json_extract(coalesce(d.data_json,j.data),'$.workId'),'')=''
         AND json_extract(coalesce(d.data_json,j.data),'$.taskId')=?
         AND json_extract(coalesce(d.data_json,j.data),'$.nativeTurnId')=?
         AND json_extract(coalesce(d.data_json,j.data),'$.status') IN ('steered','steered_completed')
         LIMIT 1`,
      )
      .get(conversationId, taskId, turnId);
  }
  /** Compact control-state fingerprint list for account-transfer CAS without resolving message bodies. */
  messageControlSummary(
    id: string,
  ): Array<[string, Message['status'], Message['nativeTurnId'], boolean | undefined, string | undefined, string | undefined]> {
    return (
      this.db
        .prepare(
          `SELECT coalesce(d.data_json, j.data) AS data FROM message_journal j
           LEFT JOIN message_streaming_drafts d ON d.id=j.id
           WHERE j.conversation_id=? ORDER BY j.rowid`,
        )
        .all(id) as {data: string}[]
    ).map((r) => {
      const m = JSON.parse(r.data) as MessageMetadata;
      return [m.id, m.status, m.nativeTurnId, m.completionPending, m.taskId, m.workId];
    });
  }
  /** Read only messages carrying durable parentWake receipts without resolving canonical bodies. */
  parentWakeMetadata(
    id: string,
  ): Pick<Message, 'id' | 'status' | 'parentWake' | 'nativeTurnId' | 'turnIdentity' | 'completionPending'>[] {
    return this.db.prepare(`SELECT data FROM message_journal WHERE conversation_id=? AND json_extract(data,'$.parentWake') IS NOT NULL`)
      .all(id).map((r:any)=>JSON.parse(r.data));
  }
  activeInput(id: string, turn = ""): Message | undefined {
    return this.readInputs.memo('active:'+JSON.stringify([id,turn]),()=>{
    const row = this.db
      .prepare(
        `SELECT data FROM messages WHERE id=(SELECT id FROM message_journal INDEXED BY message_journal_status WHERE conversation_id=? AND json_extract(data,'$.status') IN ('sending','accepted') AND (?='' OR json_extract(data,'$.nativeTurnId') IS NULL OR json_extract(data,'$.nativeTurnId')=?) ORDER BY rowid DESC LIMIT 1)`,
      )
      .get(id, turn, turn) as any;
    return row ? JSON.parse(row.data) : undefined;
    });
  }
  /** Read IDs of sending/accepted rows across all roles with exact messages-view version parity. */
  sendingOrAcceptedMessageIds(id: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT j.id FROM message_journal j INDEXED BY message_journal_status
         JOIN history_message_versions v
           ON v.message_namespace=j.history_namespace AND v.message_id=j.history_id AND v.version=j.history_version
         WHERE j.conversation_id=? AND json_extract(j.data,'$.status') IN ('sending','accepted')
         ORDER BY j.rowid`,
      )
      .all(id);
    return rows.map((r: any) => String(r.id));
  }
  // Stable SQLite rowid cursor; timestamps and UUIDs do not define insertion order.
  messagePage(id: string, before = 0, from = 0, limit = 60) {
    for (const n of [before, from, limit])
      if (!Number.isSafeInteger(n) || n < 0)
        throw new Error("Invalid history cursor");
    if (limit < 1 || limit > 200)
      throw new Error("Page size must be between 1 and 200");
    const rows = this.db
      .prepare(
        `SELECT rowid AS position, data FROM messages WHERE conversation_id=?
       ${before ? 'AND rowid<?' : ''} ${from ? 'AND rowid>=?' : ''} ORDER BY rowid DESC LIMIT ?`,
      )
      .all(id, ...(before ? [before] : []), ...(from ? [from] : []), from ? -1 : limit + 1) as any[];
    const hasMore = from
      ? !!this.db
          .prepare(
            "SELECT 1 FROM message_journal WHERE conversation_id=? AND rowid<? LIMIT 1",
          )
          .get(id, from)
      : rows.length > limit;
    const messages = (from ? rows : rows.slice(0, limit))
      .reverse()
      .map((r) => ({ ...JSON.parse(r.data), position: r.position }));
    return { messages, oldestCursor: messages[0]?.position || null, hasMore };
  }
  activitySummary(id: string, pendingRequests: string[] = []) {
    const count = (
      this.db
        .prepare("SELECT count(*) AS n FROM events WHERE conversation_id=?")
        .get(id) as any
    ).n;
    const questions = pendingRequests.length ? this.db
      .prepare(
        "SELECT * FROM events WHERE conversation_id=? AND type='question' AND json_extract(body,'$.requestId') IN (SELECT value FROM json_each(?)) ORDER BY seq",
      )
      .all(id, JSON.stringify(pendingRequests))
      .map((r: any) => ({
        seq: r.seq,
        conversationId: id,
        type: r.type,
        title: r.title,
        body: (({fullBodyStorage,...body}:any)=>body)(JSON.parse(r.body)),
        createdAt: r.created_at,
      })) : [];
    return { count, questions };
  }
  enqueue(
    conversationId: string,
    id: string,
    text: string,
    attachments: string[],
    delivery?: Partial<Pick<Message, "deliveryMode" | "interruptTurnId" | "role" | "sender" | "taskId">>,
  ): { message: Message; duplicate: boolean } {
    if (typeof id !== 'string' || !/^[\w-]{8,100}$/.test(id))
      throw new Error("Invalid message ID");
    if(typeof text !== 'string' || !Array.isArray(attachments) || attachments.some(a=>typeof a!=='string'||!a))
      throw Error('Invalid text or attachments list');
    const existing = this.message(id);
    if (existing) {
      if (
        existing.conversationId !== conversationId ||
        existing.text !== text ||
        JSON.stringify(existing.attachments) !== JSON.stringify(attachments) ||
        (delivery && (existing.deliveryMode || (existing.status.startsWith("steer") ? "immediate" : "after_step")) !== delivery.deliveryMode)
      )
        throw Object.assign(new Error("ID already belongs to another message"), {
          status: 409,
        });
      return { message: existing, duplicate: true };
    }
    this.get(conversationId);
    for (const id of attachments) this.attachment(id);
    const m: Message = {
      id,
      conversationId,
      role: "user",
      text,
      attachments,
      status: "queued",
      ...delivery,
      nativeTurnId: null,
      createdAt: new Date().toISOString(),
    };
    this.canonical.write(m,this.get(conversationId));
    this.emitMutation({kind: 'message', id: m.id, conversationId});
    return { message: m, duplicate: false };
  }
  patchMessage(id: string, patch: Partial<Message>, options?: {draft?: boolean}) {
    const m = this.message(id);
    if (!m) throw new Error("Message missing");
    if (patch.conversationId !== undefined && patch.conversationId !== m.conversationId)
      throw Object.assign(Error("Cannot move message to another chat"), {status: 409});
    const result = { ...m, ...patch, id };
    this.canonical.write(result,this.get(result.conversationId),undefined,undefined,options);
    if (!options?.draft) this.emitMutation({kind: 'message', id: result.id, conversationId: result.conversationId});
    return result;
  }
  reply(
    conversationId: string,
    id: string,
    text: string,
    status = "completed",
    extraPatch?: Partial<Message>,
    options?: {draft?: boolean},
  ): Message {
    const old = this.message(id);
    if (old) {
      if (old.conversationId !== conversationId || old.role !== "assistant")
        throw Object.assign(Error("ID already belongs to another message"), {status: 409});
      return this.patchMessage(id, { ...extraPatch, text, status }, options);
    }
    const m: Message = {
      id,
      conversationId,
      role: "assistant",
      text,
      attachments: [],
      status,
      nativeTurnId: null,
      createdAt: new Date().toISOString(),
      ...extraPatch,
    };
    this.canonical.write(m,this.get(conversationId),undefined,undefined,options);
    if (!options?.draft) this.emitMutation({kind: 'message', id: m.id, conversationId});
    return m;
  }
  /**
   * Discard blank/whitespace-only streaming assistant drafts for a completed turn without
   * issuing DELETE against the read-only canonical `messages` VIEW (102-P2-02).
   * Preserves every non-empty message, commentary/progress bubble, and attachment-bearing row.
   */
  discardBlankStreamingDrafts(conversationId: string, turnId: string): string[] {
    if (!turnId) return [];
    return this.transaction(() => {
      const hasDraftTable = !!this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_streaming_drafts'")
        .get();
      const candidateIds = (
        hasDraftTable
          ? this.db
              .prepare(
                `SELECT j.id FROM message_journal j
                 LEFT JOIN message_streaming_drafts d ON d.id=j.id
                 WHERE j.conversation_id=?
                   AND json_extract(coalesce(d.data_json,j.data),'$.role')='assistant'
                   AND json_extract(coalesce(d.data_json,j.data),'$.status')='streaming'
                   AND (
                     json_extract(coalesce(d.data_json,j.data),'$.nativeTurnId')=?
                     OR json_extract(coalesce(d.data_json,j.data),'$.adapterTurnId')=?
                   )`,
              )
              .all(conversationId, turnId, turnId)
          : this.db
              .prepare(
                `SELECT id FROM message_journal
                 WHERE conversation_id=?
                   AND json_extract(data,'$.role')='assistant'
                   AND json_extract(data,'$.status')='streaming'
                   AND (
                     json_extract(data,'$.nativeTurnId')=?
                     OR json_extract(data,'$.adapterTurnId')=?
                   )`,
              )
              .all(conversationId, turnId, turnId)
      ) as Array<{ id: string }>;
      if (!candidateIds.length) return [];
      const candidates = candidateIds
        .map((row) => this.message(row.id))
        .filter(
          (m): m is Message =>
            !!m &&
            m.role === "assistant" &&
            m.status === "streaming" &&
            !m.turnProgress &&
            (!Array.isArray(m.attachments) || m.attachments.length === 0) &&
            typeof m.text === "string" &&
            m.text.trim().length === 0 &&
            (m.nativeTurnId === turnId || (m as any).adapterTurnId === turnId),
        );
      if (!candidates.length) return [];
      const removed: string[] = [];
      for (const m of candidates) {
        if (hasDraftTable) {
          this.db.prepare("DELETE FROM message_streaming_drafts WHERE id=? AND conversation_id=?").run(m.id, conversationId);
        }
        this.db.prepare("DELETE FROM message_journal WHERE id=? AND conversation_id=?").run(m.id, conversationId);
        this.emitMutation({kind: 'message', id: m.id, conversationId, deleted: true});
        removed.push(m.id);
      }
      return removed;
    });
  }
  addAttachment(file: Attachment) {
    this.transaction(()=>{
      this.db.prepare("INSERT INTO attachments VALUES(?,?)").run(file.id, JSON.stringify(file));
      this.canonical.history.artifact({namespace:this.canonical.namespace+':attachments',id:file.id},'attachment',{legacyAttachment:file});
      bumpStorageReferenceRevision(this.db);
    });
    return file;
  }
  attachment(id: string): Attachment {
    let r: { data: string } | undefined;
    try {
      r = this.db
        .prepare("SELECT data FROM attachments WHERE id=?")
        .get(id) as { data: string } | undefined;
    } catch (err: any) {
      if (/SQLITE_BUSY|database is locked/i.test(String(err?.message || err)) || err?.code === "SQLITE_BUSY") {
        throw Object.assign(new Error("Storage is temporarily busy; retry reading attachment"), {
          status: 503,
          code: "SQLITE_BUSY",
        });
      }
      throw err;
    }
    if (!r)
      throw new AttachmentMetadataError(id, "ATTACHMENT_MISSING", "Attachment not found", 404);
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.data);
    } catch {
      throw new AttachmentMetadataError(id, "ATTACHMENT_METADATA_CORRUPT", "Corrupt attachment metadata JSON", 422);
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      (parsed as any).id !== id ||
      typeof (parsed as any).name !== "string" ||
      !(parsed as any).name.length ||
      typeof (parsed as any).mime !== "string" ||
      !(parsed as any).mime.length ||
      typeof (parsed as any).size !== "number" ||
      !Number.isFinite((parsed as any).size) ||
      (parsed as any).size < 0 ||
      typeof (parsed as any).path !== "string"
    ) {
      throw new AttachmentMetadataError(id, "ATTACHMENT_METADATA_CORRUPT", "Invalid attachment metadata fields", 422);
    }
    return parsed as Attachment;
  }
  getContentStoreId(){return mainContentBinding(this.db)?.store_id??undefined;}
  bindContentStore(ref:{database:string;storeId:string}){const prev=mainContentBinding(this.db)?.store_id??null;const r=this.db.prepare('UPDATE storage_content_store SET store_id=? WHERE id=1 AND database_path=? AND (store_id IS NULL OR store_id=?)').run(ref.storeId,ref.database,ref.storeId);if(r.changes!==1)throw Error('Content store binding differs');if(prev!==ref.storeId)bumpStorageReferenceRevision(this.db);}
  event(id: string, type: string, title: string, body: unknown = {}): number {
    let serialized = JSON.stringify(body);
    let ownedBody:{file:string,parent:string,dev:bigint,ino:bigint}|undefined;
    let bodyObject:{url:string,logicalBytes:number,sha256:string,storage?:StorageRef}|undefined;
    try {
    if (serialized.length > 32768) {
      let fullBody:string|undefined;
      if(this.file!==':memory:') {
        const key=randomUUID(), destination=this.eventBodyFile(id,key);
        const base=path.join(path.dirname(this.file),'event-bodies'),parent=path.dirname(destination);
        for(const folder of [base,parent])if(fs.existsSync(folder)&&fs.lstatSync(folder).isSymbolicLink())throw Error('Linked event body directory');
        const bytes=Buffer.from(serialized,'utf8'),sqlite=sqliteStorageWriterEnabled(this.db)&&bytes.length<=MAX_CONTENT_BYTES;
        if(!sqlite)fs.mkdirSync(parent,{recursive:true});
        const realParent=sqlite?parent:fs.realpathSync(parent);
        let storage:StorageRef|undefined;
        if(sqlite) {
          storage=publishMainContent(this.db,bytes);
        } else if(this.dispatchPolicy.eventBodyCompression===true&&bytes.length<=MAX_WHOLE_BODY) {
          storage=publishEncodedBuffer(destination+'.cvo',bytes,{codec:'gzip',mode:'whole'});
          const identity=fs.lstatSync(storage.file,{bigint:true});ownedBody={file:storage.file,parent:realParent,dev:identity.dev,ino:identity.ino};
        } else {
          const fd=fs.openSync(destination,'wx');
          try {
            const identity=fs.fstatSync(fd,{bigint:true});ownedBody={file:destination,parent:realParent,dev:identity.dev,ino:identity.ino};
            fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);
          }finally{fs.closeSync(fd);}
        }
        fullBody=`/api/conversations/${id}/event-body/${key}`;
        bodyObject={url:fullBody,logicalBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),...(storage?{storage}:{})};
      }
      serialized = JSON.stringify({
        truncated: true,
        preview: serialized.slice(0, 32768),
        characters:serialized.length,
        fullBody,
      });
    }
    return this.transaction(()=>{
      const at=new Date().toISOString();
      const result=this.db.prepare("INSERT INTO events(conversation_id,type,title,body,created_at) VALUES(?,?,?,?,?)").run(id,type,title,serialized,at);
      if(!['log','native','tool','progress'].includes(type))this.canonical.event(this.get(id),Number(result.lastInsertRowid),type,title,serialized,at);
      if(bodyObject) {
        const seq=Number(result.lastInsertRowid),id=seq+':'+createHash('sha256').update(bodyObject.url).digest('hex');
        this.canonical.history.artifact({namespace:this.canonical.namespace+':event-bodies',id},'event_body',{
          path:bodyObject.url,sourceEventId:seq,logicalBytes:bodyObject.logicalBytes,sha256:bodyObject.sha256,...(bodyObject.storage?{storage:bodyObject.storage}:{})});
      }
      if (type === 'native' && title === 'gemini/context') {
        const parsedContext = parseGeminiContextBody(body, at);
        const applyContextCache = () => {
          if (parsedContext) this.geminiContextCache.set(id, parsedContext);
          else this.geminiContextCache.delete(id);
        };
        if (this.txDepth > 0 && !this.txUnmanaged) this.txCallbacks.push(applyContextCache);
        else this.geminiContextCache.delete(id);
      }
      return Number(result.lastInsertRowid);
    });
    } catch(error) {
      if(ownedBody) {
        try {
          const current=fs.lstatSync(ownedBody.file,{bigint:true});
          if(current.isSymbolicLink()||current.dev!==ownedBody.dev||current.ino!==ownedBody.ino||fs.realpathSync(path.dirname(ownedBody.file))!==ownedBody.parent)
            throw Error('Event body cleanup target changed');
          fs.unlinkSync(ownedBody.file);
        }catch(cleanup:any){if(cleanup.code!=='ENOENT')throw new AggregateError([error,cleanup],'Event write failed; its body could not be safely removed');}
      }
      throw error;
    }
  }
  eventBodyFile(chat:string,key:string) {
    if(!/^[0-9a-f-]{36}$/i.test(chat)||!/^[0-9a-f-]{36}$/i.test(key))throw Error('Invalid journal link');
    return path.join(path.dirname(this.file),'event-bodies',chat,key+'.json');
  }
  events(id: string, after = 0, limit = 300): Activity[] {
    const hasCold = !!mainColdBinding(this.db);
    if (!(limit > 0)) {
      if (hasCold) coldMaxKindOrigRowid(this.db, 'event');
      return [];
    }
    const hot = this.db
      .prepare(
        "SELECT * FROM events WHERE conversation_id=? AND seq>? ORDER BY seq " +
          (after ? "ASC" : "DESC") +
          " LIMIT ?",
      )
      .all(id, after, limit) as any[];
    const mapRow = (r: any): Activity => ({
      seq: Number(r.seq),
      conversationId: String(r.conversation_id),
      type: String(r.type),
      title: String(r.title),
      body: (({fullBodyStorage, ...body}: any) => body)(JSON.parse(r.body)),
      createdAt: String(r.created_at),
    });
    if (!hasCold) {
      const mapped = hot.map(mapRow);
      return after ? mapped : mapped.reverse();
    }
    const maxColdSeq = coldMaxKindOrigRowid(this.db, 'event');
    if (
      maxColdSeq === 0 ||
      (after > 0 && after >= maxColdSeq) ||
      (!after && hot.length >= limit && hot.length > 0 && Number(hot[hot.length - 1].seq) > maxColdSeq)
    ) {
      const mapped = hot.map(mapRow);
      return after ? mapped : mapped.reverse();
    }
    const cold = queryColdEventsByConversation(this.db, id, {
      ...(after ? {afterRowid: after, order: 'ASC'} : {order: 'DESC'}),
      limit,
    });
    const bySeq = new Map<number, Activity>();
    for (const r of hot) bySeq.set(Number(r.seq), mapRow(r));
    for (const c of cold) {
      const seq = Number(c.item.seq ?? c.origRowid);
      if (!bySeq.has(seq)) bySeq.set(seq, mapRow({...c.item, seq}));
    }
    const merged = [...bySeq.values()].sort((a, b) => after ? a.seq - b.seq : b.seq - a.seq).slice(0, limit);
    return after ? merged : merged.reverse();
  }
  latestGeminiContext(conversationId: string, nativeSessionId?: string | null): GeminiContextUsage | null {
    if (nativeSessionId === null || nativeSessionId === '') return null;
    let entry: CachedGeminiContext | null;
    if (this.geminiContextCache.has(conversationId)) {
      entry = this.geminiContextCache.get(conversationId) ?? null;
    } else {
      const row = this.db
        .prepare(
          "SELECT body, created_at FROM events WHERE conversation_id=? AND type='native' AND title='gemini/context' ORDER BY seq DESC LIMIT 1",
        )
        .get(conversationId) as { body: string; created_at: string } | undefined;
      entry = row ? parseGeminiContextBody(row.body, String(row.created_at || '')) : null;
      if (this.txDepth === 0 && !Boolean((this.db as any).isTransaction)) {
        this.geminiContextCache.set(conversationId, entry);
      }
    }
    if (!entry) return null;
    if (nativeSessionId !== undefined && entry.sessionId !== nativeSessionId) return null;
    return entry.usage;
  }
  progressEvents(id: string, limit = 30): Activity[] {
    const rows = this.db
      .prepare(
        "SELECT seq, conversation_id, type, title, body, created_at FROM events WHERE conversation_id=? AND type IN ('progress','error','mail_error','recovery','task') ORDER BY seq DESC LIMIT ?",
      )
      .all(id, limit)
      .map((r: any) => ({
        seq: r.seq,
        conversationId: r.conversation_id,
        type: r.type,
        title: r.title,
        body: (({fullBodyStorage,...body}:any)=>body)(JSON.parse(r.body)),
        createdAt: r.created_at,
      }));
    return rows.reverse();
  }
  pruneActivity() {
    // Full outputs are durable records, not disposable activity. Keep their link
    // and compact only the duplicate preview; never orphan or delete the file.
    this.db.exec('SAVEPOINT prune_activity');
    try {
      for(const c of this.conversations()) {
        const cutoff=this.db.prepare('SELECT seq FROM events WHERE conversation_id=? ORDER BY seq DESC LIMIT 1 OFFSET 1999').get(c.id) as any;
        if(!cutoff)continue;
        this.db.prepare("UPDATE events SET body=json_remove(body,'$.preview') WHERE conversation_id=? AND seq<? AND type IN ('log','native','tool','progress') AND json_type(body,'$.fullBody')='text' AND json_type(body,'$.preview') IS NOT NULL").run(c.id,cutoff.seq);
        const latestGeminiCtx=this.db.prepare("SELECT seq FROM events WHERE conversation_id=? AND type='native' AND title='gemini/context' ORDER BY seq DESC LIMIT 1").get(c.id) as {seq:number}|undefined;
        this.db.prepare("DELETE FROM events WHERE conversation_id=? AND seq<? AND seq!=? AND type IN ('log','native','tool','progress') AND COALESCE(json_type(body,'$.fullBody'),'null')!='text'").run(c.id,cutoff.seq,latestGeminiCtx?.seq??-1);
      }
      this.db.exec('RELEASE prune_activity');
      this.geminiContextCache.clear();
    }catch(error){this.db.exec('ROLLBACK TO prune_activity; RELEASE prune_activity');throw error;}
  }
  profileState(id: string): any {
    if(this.readInputs.active)return this.readInputs.memo('profile:'+id,()=>{
      const row=this.readInputs.rows('profile_state').find(r=>r.id===id);
      return row?JSON.parse(row.data as string):{};
    });
    const r = this.db
      .prepare("SELECT data FROM profile_state WHERE id=?")
      .get(id) as any;
    return r ? JSON.parse(r.data) : {};
  }
  setProfileState(id: string, state: any) {
    this.db
      .prepare(
        "INSERT INTO profile_state VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(id, JSON.stringify(state));
  }
  get databasePath(): string {
    return this.resolvedFile ?? this.file;
  }
  async snapshot(destination: string, control?: BackupExportControl) {
    if (this.resolvedFile) {
      await exportWorkspaceSnapshotWorker(
        {source: this.resolvedFile, destination: path.resolve(destination)},
        control,
      );
      return;
    }
    const checkInMemoryControl = () => {
      if (control?.signal?.aborted) {
        throw Object.assign(Error("Backup request aborted by client"), {name: "AbortError", code: "BACKUP_ABORTED"});
      }
      if (control?.deadline !== undefined && Date.now() >= control.deadline) {
        throw Object.assign(Error("Backup export worker timeout"), {code: "BACKUP_TIMEOUT"});
      }
    };
    checkInMemoryControl();
    await backup(this.db, destination, {rate: 100, progress: checkInMemoryControl});
  }
  close() {
    this.db.close();
  }
}
