import type {DatabaseSync} from 'node:sqlite';

const ARCHIVE_TABLES = [
  'history_artifacts',
  'history_project_links',
  'history_tombstones',
  'history_conversations',
  'history_messages',
  'history_message_heads',
  'history_message_versions',
] as const;

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function hasTrigger(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name);
}

/** Small durable read validators; not task/command admission or delivery state. */
export function installHistoryRevisions(db:DatabaseSync) {
  if (!hasTable(db, 'history_read_revisions')) {
    db.exec(`CREATE TABLE IF NOT EXISTS history_read_revisions(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL);`);
  }
  if (!db.prepare("SELECT 1 FROM history_read_revisions WHERE scope='attachments'").get()) {
    db.prepare("INSERT OR IGNORE INTO history_read_revisions VALUES('attachments',0)").run();
  }
  const messageTable=hasTable(db,'message_journal')?'message_journal':'messages';
  const hasDrafts=hasTable(db,'message_streaming_drafts');
  for(const [table,column,prefix] of [[messageTable,'conversation_id','messages:'],['events','conversation_id','events:'],...(hasDrafts?[['message_streaming_drafts','conversation_id','messages:'] as const]:[])] as const) {
    for(const operation of ['INSERT','UPDATE','DELETE']) {
      const name=`history_revision_${table}_${operation.toLowerCase()}`;
      if(hasTrigger(db,name))continue;
      const row=operation==='DELETE'?'OLD':'NEW';
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${operation} ON ${table}
        BEGIN INSERT INTO history_read_revisions(scope,revision) VALUES('${prefix}'||${row}.${column},1)
          ON CONFLICT(scope) DO UPDATE SET revision=revision+1;
          ${operation==='UPDATE'?`INSERT INTO history_read_revisions(scope,revision) SELECT '${prefix}'||OLD.${column},1 WHERE OLD.${column}<>NEW.${column} ON CONFLICT(scope) DO UPDATE SET revision=revision+1;`:''}
        END;`);
    }
  }
  for(const operation of ['INSERT','UPDATE','DELETE']) {
    const name=`history_revision_attachments_${operation.toLowerCase()}`;
    if(hasTrigger(db,name))continue;
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${name}
      AFTER ${operation} ON attachments BEGIN UPDATE history_read_revisions SET revision=revision+1 WHERE scope='attachments'; END;`);
  }
  // 115-V3-P2-02: Separate durable message_journal revision ('journal:<chat>') from
  // ephemeral message_streaming_drafts churn so SearchIndex skips repeated full-chat
  // journal scans during streaming while preserving external-Store edit/delete detection.
  if (messageTable === 'message_journal') {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE'] as const) {
      const name = `history_revision_journal_durable_${operation.toLowerCase()}`;
      if (hasTrigger(db, name)) continue;
      const row = operation === 'DELETE' ? 'OLD' : 'NEW';
      const whenClause =
        operation === 'UPDATE' && hasDrafts
          ? ' WHEN NOT EXISTS (SELECT 1 FROM message_streaming_drafts WHERE id=NEW.id)'
          : '';
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${operation} ON message_journal${whenClause}
        BEGIN INSERT INTO history_read_revisions(scope,revision) VALUES('journal:'||${row}.conversation_id,1)
          ON CONFLICT(scope) DO UPDATE SET revision=revision+1;
          ${operation === 'UPDATE' ? `INSERT INTO history_read_revisions(scope,revision) SELECT 'journal:'||OLD.conversation_id,1 WHERE OLD.conversation_id<>NEW.conversation_id ON CONFLICT(scope) DO UPDATE SET revision=revision+1;` : ''}
        END;`);
    }
    if (hasDrafts && !hasTrigger(db, 'history_revision_draft_promote_delete')) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS history_revision_draft_promote_delete AFTER DELETE ON message_streaming_drafts
        WHEN EXISTS (SELECT 1 FROM message_journal WHERE id=OLD.id)
        BEGIN INSERT INTO history_read_revisions(scope,revision) VALUES('journal:'||OLD.conversation_id,1)
          ON CONFLICT(scope) DO UPDATE SET revision=revision+1;
        END;`);
    }
  }
}

/** Transaction-scoped monotonic validator for ux_attention (catches swaps and inactive deletes). */
export function installInsightsRevisions(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS history_read_revisions(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO history_read_revisions VALUES('ux_attention',0);`);
  if (!hasTable(db, 'ux_attention')) return;
  for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS history_revision_ux_attention_${operation.toLowerCase()}
      AFTER ${operation} ON ux_attention BEGIN
        INSERT INTO history_read_revisions(scope,revision) VALUES('ux_attention',1)
        ON CONFLICT(scope) DO UPDATE SET revision=revision+1;
      END;`);
  }
}

/** Transaction-scoped monotonic validator for canonical archive lists (including heads & versions). */
export function installArchiveRevisions(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS history_read_revisions(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO history_read_revisions VALUES('history_archives',0);`);
  for (const table of ARCHIVE_TABLES) {
    if (!hasTable(db, table)) continue;
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS history_revision_${table}_${operation.toLowerCase()}
        AFTER ${operation} ON ${table} BEGIN
          INSERT INTO history_read_revisions(scope,revision) VALUES('history_archives',1)
          ON CONFLICT(scope) DO UPDATE SET revision=revision+1;
        END;`);
    }
  }
}

export function systemFactsRevision(db: DatabaseSync, chat?: string): {global: number; chat: number} {
  if (!hasTable(db, 'history_read_revisions')) return {global: 0, chat: 0};
  const scopes = chat ? ['system_facts', 'system_facts:' + chat] : ['system_facts'];
  const rows = db
    .prepare(
      scopes.length === 2
        ? 'SELECT scope, revision FROM history_read_revisions WHERE scope IN (?, ?)'
        : 'SELECT scope, revision FROM history_read_revisions WHERE scope = ?',
    )
    .all(...scopes) as Array<{scope: string; revision: number}>;
  let globalRev = 0;
  let chatRev = 0;
  for (const row of rows) {
    if (row.scope === 'system_facts') globalRev = Number(row.revision) || 0;
    else if (chat && row.scope === 'system_facts:' + chat) chatRev = Number(row.revision) || 0;
  }
  return {global: globalRev, chat: chatRev};
}

export function historyRevision(db:DatabaseSync,chat:string) {
  return db.prepare("SELECT scope,revision FROM history_read_revisions WHERE scope IN (?, 'attachments', 'system_facts', ?) ORDER BY scope")
    .all('messages:'+chat, 'system_facts:'+chat);
}

/** Monotonic per-chat message + event + system-fact revision tuple used to deduplicate /progress refreshes (111-V2-P2-01). */
export function chatProgressVersion(db: DatabaseSync, chat: string): {messages: number; events: number; facts: number} {
  if (!hasTable(db, 'history_read_revisions')) return {messages: 0, events: 0, facts: 0};
  const rows = db
    .prepare('SELECT scope, revision FROM history_read_revisions WHERE scope IN (?, ?, ?, ?)')
    .all('messages:' + chat, 'events:' + chat, 'system_facts', 'system_facts:' + chat) as Array<{scope: string; revision: number}>;
  let messages = 0;
  let events = 0;
  let factsGlobal = 0;
  let factsChat = 0;
  for (const row of rows) {
    if (row.scope === 'messages:' + chat) messages = Number(row.revision) || 0;
    else if (row.scope === 'events:' + chat) events = Number(row.revision) || 0;
    else if (row.scope === 'system_facts') factsGlobal = Number(row.revision) || 0;
    else if (row.scope === 'system_facts:' + chat) factsChat = Number(row.revision) || 0;
  }
  return {messages, events, facts: factsGlobal + factsChat};
}

/** Per-chat message revision map from history_read_revisions for triggerless FTS5 sync. */
export function allMessageRevisions(db: DatabaseSync): Map<string, number> {
  const result = new Map<string, number>();
  if (!hasTable(db, 'history_read_revisions')) return result;
  const rows = db
    .prepare("SELECT scope, revision FROM history_read_revisions WHERE scope LIKE 'messages:%'")
    .all() as Array<{scope: string; revision: number}>;
  for (const row of rows) {
    result.set(row.scope.slice('messages:'.length), Number(row.revision) || 0);
  }
  return result;
}

/** Per-chat durable message_journal revision map (excludes ephemeral streaming draft updates). */
export function allDurableMessageRevisions(db: DatabaseSync): {durable: boolean; revisions: Map<string, number>} {
  if (
    hasTable(db, 'history_read_revisions') &&
    hasTrigger(db, 'history_revision_journal_durable_insert') &&
    hasTrigger(db, 'history_revision_journal_durable_update') &&
    hasTrigger(db, 'history_revision_journal_durable_delete')
  ) {
    const revisions = new Map<string, number>();
    const rows = db
      .prepare("SELECT scope, revision FROM history_read_revisions WHERE scope LIKE 'journal:%'")
      .all() as Array<{scope: string; revision: number}>;
    for (const row of rows) {
      revisions.set(row.scope.slice('journal:'.length), Number(row.revision) || 0);
    }
    return {durable: true, revisions};
  }
  return {durable: false, revisions: allMessageRevisions(db)};
}

/** Read-only validator lookup. Returns null if triggers are not installed on this DB. */
export function attentionRevision(db: DatabaseSync): number | null {
  if (!hasTable(db, 'history_read_revisions') || !hasTable(db, 'ux_attention')) return null;
  for (const op of ['insert', 'update', 'delete']) {
    if (!hasTrigger(db, `history_revision_ux_attention_${op}`)) return null;
  }
  const row = db.prepare("SELECT revision FROM history_read_revisions WHERE scope='ux_attention'").get() as {revision: number} | undefined;
  return row ? Number(row.revision) : 0;
}

/** Read-only validator lookup for canonical archive list. Returns null if any existing archive table lacks triggers. */
export function archiveRevision(db: DatabaseSync): number | null {
  if (!hasTable(db, 'history_read_revisions')) return null;
  let coveredTables = 0;
  for (const table of ARCHIVE_TABLES) {
    if (!hasTable(db, table)) continue;
    coveredTables++;
    for (const op of ['insert', 'update', 'delete']) {
      if (!hasTrigger(db, `history_revision_${table}_${op}`)) return null;
    }
  }
  if (!coveredTables) return null;
  const row = db.prepare("SELECT revision FROM history_read_revisions WHERE scope='history_archives'").get() as {revision: number} | undefined;
  return row ? Number(row.revision) : 0;
}
