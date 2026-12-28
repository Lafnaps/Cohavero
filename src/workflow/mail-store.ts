import {randomUUID} from 'node:crypto';
import type {Store} from '../store.ts';
import type {EntitySpec} from '../types.ts';
import type {Address, Work, WorkspaceMail} from '../workspace-mail.ts';
import {WORK_ROOT_INDEX_EXPR} from './workspace-mail-reads.ts';
import {serializeWorkData} from './work-row.ts';

export const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const MAX_AUTO_CONTINUE_STEPS = 5;
export const MAX_WORK_RESOLUTION_CHARS = 8000;
export const UNSTARTED_STOP_REQUEUE_REASON = 'Stopped by owner before turn dispatch';

export const entityAddress = (s: Pick<EntitySpec, 'project' | 'entity'>) => s.project + '/' + s.entity;
export const normAddress = (s: string) => s.toLowerCase();
export const isTerminalWork = (w: Work) => ['completed', 'cancelled'].includes(w.status);
export const mailConflict = (message: string, status = 409) => Object.assign(Error(message), {status});

export function runMailTransaction<T>(store: Store, fn: () => T): T {
  return store.transaction(fn, true);
}

/**
 * Initialize workspace mail tables, partial/expression indexes, and one-time legacy SQL status
 * reconciliation without rewriting `workspace_work.data` bytes (preserves `workSha256` proofs,
 * 0 WAL writes on clean DBs).
 */
export function ensureWorkspaceMailSchema(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_entities(id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workspace_aliases(address TEXT PRIMARY KEY,entity_id TEXT NOT NULL REFERENCES workspace_entities(id));
    CREATE TABLE IF NOT EXISTS workspace_work(id TEXT PRIMARY KEY,source TEXT NOT NULL,intent_key TEXT NOT NULL,target TEXT NOT NULL,parent TEXT,status TEXT NOT NULL,data TEXT NOT NULL,UNIQUE(source,intent_key));
    CREATE INDEX IF NOT EXISTS workspace_work_target ON workspace_work(target,status);
    CREATE INDEX IF NOT EXISTS workspace_work_parent ON workspace_work(parent);
    CREATE TABLE IF NOT EXISTS workspace_attempts(id TEXT PRIMARY KEY,work_id TEXT NOT NULL REFERENCES workspace_work(id),data TEXT NOT NULL);
  `);
  const ensureIndex = (name: string, ddl: string) => {
    const normSql = (s: string) => s.replace(/\s+/g, ' ').trim();
    const old = store.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name) as
      | {sql?: string}
      | undefined;
    if (old?.sql && normSql(old.sql) === normSql(ddl)) return;
    if (old) store.db.exec(`DROP INDEX ${name}`);
    store.db.exec(ddl);
  };
  const statusDrift = store.db
    .prepare(
      "SELECT 1 FROM workspace_work WHERE json_valid(data) AND json_type(data,'$.status')='text' AND status<>json_extract(data,'$.status') LIMIT 1",
    )
    .get();
  if (statusDrift) {
    store.db.exec(
      "UPDATE workspace_work SET status=json_extract(data,'$.status') WHERE json_valid(data) AND json_type(data,'$.status')='text' AND status<>json_extract(data,'$.status')",
    );
  }
  ensureIndex('workspace_work_root', `CREATE INDEX workspace_work_root ON workspace_work(${WORK_ROOT_INDEX_EXPR})`);
  ensureIndex(
    'workspace_work_active_status',
    "CREATE INDEX workspace_work_active_status ON workspace_work(status) WHERE status NOT IN ('completed','cancelled')",
  );
  ensureIndex(
    'workspace_attempts_root',
    `CREATE INDEX workspace_attempts_root ON workspace_attempts(${WORK_ROOT_INDEX_EXPR})`,
  );
}

/**
 * Sync entity catalog specs into `workspace_entities` / `workspace_aliases` with a read-only
 * pre-check so idle 3-second ticks open zero write transactions.
 */
export function syncWorkspaceEntities(mail: WorkspaceMail, specs: EntitySpec[]): void {
  const {store} = mail;
  const keys = new Set<string>();
  const declared = new Set<string>();
  for (const spec of specs) {
    const name = normAddress(entityAddress(spec));
    if (keys.has(name)) throw mailConflict('Duplicate address in catalog: ' + entityAddress(spec));
    keys.add(name);
    if (spec.id) {
      if (!UUID_RE.test(spec.id) || declared.has(spec.id.toLowerCase()))
        throw mailConflict('Invalid or duplicate entity_id: ' + entityAddress(spec));
      declared.add(spec.id.toLowerCase());
    }
  }
  const aliasStmt = store.db.prepare('SELECT entity_id FROM workspace_aliases WHERE address=?');
  const entityStmt = store.db.prepare('SELECT data FROM workspace_entities WHERE id=?');
  const computePlan = () => {
    const present = new Set<string>();
    const entityWrites: Array<{id: string; json: string}> = [];
    const aliasWrites: Array<{name: string; id: string}> = [];
    for (const spec of specs) {
      const name = entityAddress(spec);
      const normName = normAddress(name);
      const alias = aliasStmt.get(normName) as {entity_id: string} | undefined;
      if (alias && spec.id && alias.entity_id !== spec.id.toLowerCase())
        throw mailConflict('Entity ID conflicts with existing history: ' + name);
      const id = alias?.entity_id || spec.id?.toLowerCase() || randomUUID();
      const existing = entityStmt.get(id) as {data: string} | undefined;
      const old: Address | undefined = existing ? JSON.parse(existing.data) : undefined;
      const entry: Address = {
        id,
        project: spec.project,
        entity: spec.entity,
        ...(spec.title ? {title: spec.title} : {}),
        charter: spec.charter,
        present: spec.archived !== true,
        aliases: [...new Set([...(old?.aliases || []), name])],
        declared: !!spec.id,
      };
      const serialized = JSON.stringify(entry);
      if (!existing || existing.data !== serialized) {
        entityWrites.push({id, json: serialized});
      }
      if (!alias) {
        aliasWrites.push({name: normName, id});
      }
      present.add(id);
    }
    const stalePresent: Array<{id: string; json: string}> = [];
    for (const old of mail.directory()) {
      if (!present.has(old.id) && old.present) {
        stalePresent.push({id: old.id, json: JSON.stringify({...old, present: false})});
      }
    }
    return {entityWrites, aliasWrites, stalePresent};
  };
  const precheck = computePlan();
  if (precheck.entityWrites.length || precheck.aliasWrites.length || precheck.stalePresent.length) {
    runMailTransaction(store, () => {
      const plan = computePlan();
      const upsertEntity = store.db.prepare(
        'INSERT INTO workspace_entities VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      );
      const insertAlias = store.db.prepare('INSERT OR IGNORE INTO workspace_aliases VALUES(?,?)');
      const updateEntity = store.db.prepare('UPDATE workspace_entities SET data=? WHERE id=?');
      for (const w of plan.entityWrites) upsertEntity.run(w.id, w.json);
      for (const a of plan.aliasWrites) insertAlias.run(a.name, a.id);
      for (const s of plan.stalePresent) updateEntity.run(s.json, s.id);
    });
  }
}

export function insertWorkRow(mail: WorkspaceMail, w: Work): void {
  mail.store.db
    .prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?,?,?)')
    .run(w.id, w.from, w.key, w.to, w.parent, w.status, serializeWorkData(w));
  mail.notifyWorkChanged(w);
}

export function saveWorkRow(mail: WorkspaceMail, w: Work): Work {
  const next = mail.store.transaction(() => {
    const prevRow = mail.store.db
      .prepare(
        "SELECT status AS prevStatus, json_extract(data,'$.conversationId') AS cid, json_extract(data,'$.autoDispatch.ownerConversationId') AS ocid FROM workspace_work WHERE id=?",
      )
      .get(w.id) as {prevStatus?: string; cid?: string | null; ocid?: string | null} | undefined;
    const now = Date.now();
    const isTerminal = (s?: string) => s === 'completed' || s === 'cancelled';
    const nextIsTerminal = isTerminal(w.status);
    const prevWasTerminal = isTerminal(prevRow?.prevStatus);
    const completedAt = nextIsTerminal
      ? w.completedAt ?? (!prevWasTerminal && prevRow ? now : undefined)
      : undefined;
    const updated: Work = {
      ...w,
      updatedAt: now,
      ...(completedAt !== undefined ? {completedAt} : {completedAt: undefined}),
    };
    mail.store.db
      .prepare('UPDATE workspace_work SET status=?,data=? WHERE id=?')
      .run(updated.status, serializeWorkData(updated), updated.id);
    const prevIds: string[] = [];
    if (typeof prevRow?.cid === 'string' && prevRow.cid) prevIds.push(prevRow.cid);
    if (typeof prevRow?.ocid === 'string' && prevRow.ocid) prevIds.push(prevRow.ocid);
    mail.notifyWorkChanged(updated, prevIds);
    return updated;
  });
  Object.assign(w, next);
  return w;
}

export function readWorkRowId(store: Store, id: string): number {
  const row = store.db.prepare('SELECT rowid FROM workspace_work WHERE id=?').get(id) as {rowid?: number} | undefined;
  return Number.isSafeInteger(row?.rowid) ? row!.rowid! : 0;
}

export function updateAttemptRow(store: Store, id: string, changes: any): void {
  const row = store.db.prepare('SELECT data FROM workspace_attempts WHERE id=?').get(id) as any;
  if (row)
    store.db
      .prepare('UPDATE workspace_attempts SET data=? WHERE id=?')
      .run(JSON.stringify({...JSON.parse(row.data), ...changes}), id);
}

export function updateAttemptRowForWork(store: Store, id: string, workId: string, changes: any): boolean {
  const row = store.db
    .prepare('SELECT data FROM workspace_attempts WHERE id=? AND work_id=?')
    .get(id, workId) as {data: string} | undefined;
  if (!row) return false;
  let existing: any;
  try {
    existing = JSON.parse(row.data);
  } catch {
    return false;
  }
  if (!existing || typeof existing !== 'object') return false;
  store.db
    .prepare('UPDATE workspace_attempts SET data=? WHERE id=? AND work_id=?')
    .run(JSON.stringify({...existing, ...changes}), id, workId);
  return true;
}

export function queryDependentWaitingChildConversations(store: Store, parentConversationIds: string[]): string[] {
  const clean = [...new Set(parentConversationIds.filter((id) => typeof id === 'string' && id.trim()))];
  if (clean.length === 0) return [];
  const placeholders = clean.map(() => '?').join(',');
  const rows = store.db
    .prepare(
      `SELECT DISTINCT json_extract(c.data,'$.conversationId') AS cid
       FROM workspace_work c
       JOIN workspace_work p ON p.id = json_extract(c.data,'$.parent')
       WHERE c.status = 'waiting_owner'
         AND COALESCE(json_extract(c.data,'$.origin'), 'work') != 'chat'
         AND json_extract(c.data,'$.conversationId') IS NOT NULL
         AND json_extract(p.data,'$.conversationId') IN (${placeholders})`,
    )
    .all(...clean) as {cid: string | null}[];
  return rows.map((r) => r.cid).filter((cid): cid is string => Boolean(cid));
}
