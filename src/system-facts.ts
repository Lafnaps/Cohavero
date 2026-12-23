/**
 * Architecture A': versioned machine-fact classification layer for workspace.sqlite.
 *
 * Historical records in message_journal, workspace_work, workspace_attempts, and events
 * remain byte-for-byte immutable so backup deletion proofs, canonical occurrence hashes,
 * and storage reference digests never change. This module stores only machine metadata
 * (no user text, file paths, secrets, or content-store links) and exposes a unified typed
 * reader used across operational and display contours.
 */
import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';

export const SYSTEM_FACTS_SCHEMA_VERSION = 1 as const;

export type SystemFactScope = 'operational' | 'display';
export type SystemFactObjectType = 'message' | 'event' | 'conversation' | 'work';

export type MessageOriginCode =
  | 'owner_continuation'
  | 'task_continuation'
  | 'update_continuation'
  | 'handover_continuation'
  | 'audit_continuation'
  | 'worker_continuation'
  | 'acceptance_continuation'
  | 'mail_assignment'
  | 'mail_result'
  | 'mail_incoming';

export type EventKindCode =
  | 'owner_pause_legacy'
  | 'model_changed_legacy'
  | 'recovery_auto_retry_stopped'
  | 'run_conflict_legacy'
  | 'cyber_policy_error'
  | 'manager_restarted';

export type ConversationHoldCode =
  | 'application_or_effect_state_unknown'
  | 'generic_restart_error'
  | 'autocontinue_disabled';

export type WorkReasonCode =
  | 'owner_resume_authorized'
  | 'unstarted_stop_requeue';

export type SystemFactKind = 'message_origin' | 'event_kind' | 'conversation_hold' | 'work_reason';
export type SystemFactCode = MessageOriginCode | EventKindCode | ConversationHoldCode | WorkReasonCode;

export interface SystemFactRecord {
  scope: SystemFactScope;
  objectType: SystemFactObjectType;
  objectId: string;
  versionOrSeq: string;
  conversationId: string | null;
  factKind: SystemFactKind;
  code: SystemFactCode;
  verifiedRefs: Record<string, string | number | boolean | null>;
  ruleVersion: number;
  basis: string;
  sourceFingerprint: string;
  instanceId: string;
  namespace: string;
  classifiedAt: string;
}

// Native English system sender identifiers (paired with machine facts for new producers).
export const SYSTEM_SENDER_CONTINUATION = 'AgentWorkspace · continuation';
export const SYSTEM_SENDER_TASK = 'AgentWorkspace · task';
export const SYSTEM_SENDER_UPDATE = 'AgentWorkspace · update';
export const SYSTEM_SENDER_HANDOVER = 'AgentWorkspace · handover';
export const SYSTEM_SENDER_AUDIT = 'AgentWorkspace · audit';
export const SYSTEM_SENDER_WORKERS = 'AgentWorkspace · workers';
export const SYSTEM_SENDER_ACCEPTANCE = 'AgentWorkspace · acceptance';

// Native English canonical operational error/event strings for new producers.
export const EN_HOLD_APPLICATION_UNKNOWN = 'Continuation held: application_or_effect_state_unknown';
export const EN_GENERIC_RESTART_ERROR = 'Manager restarted. Native history reconciliation is required before continuing.';
export const EN_RECOVERY_AUTO_RETRY_STOPPED_TITLE = 'Automatic retry stopped';
export const EN_WORK_OWNER_RESUME_REASON = 'Continuation authorized by owner';
export const EN_WORK_UNSTARTED_STOP_REQUEUE_REASON = 'Stopped by owner before turn dispatch';

const VALID_SCOPES = new Set<string>(['operational', 'display']);
const VALID_OBJECT_TYPES = new Set<string>(['message', 'event', 'conversation', 'work']);
const VALID_CODES_BY_KIND: Readonly<Record<SystemFactKind, ReadonlySet<string>>> = {
  message_origin: new Set([
    'owner_continuation',
    'task_continuation',
    'update_continuation',
    'handover_continuation',
    'audit_continuation',
    'worker_continuation',
    'acceptance_continuation',
    'mail_assignment',
    'mail_result',
    'mail_incoming',
  ]),
  event_kind: new Set([
    'owner_pause_legacy',
    'model_changed_legacy',
    'recovery_auto_retry_stopped',
    'run_conflict_legacy',
    'cyber_policy_error',
    'manager_restarted',
  ]),
  conversation_hold: new Set([
    'application_or_effect_state_unknown',
    'generic_restart_error',
    'autocontinue_disabled',
  ]),
  work_reason: new Set([
    'owner_resume_authorized',
    'unstarted_stop_requeue',
  ]),
};

function sha256Json(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

export function messageFactFingerprint(m: {
  id: string;
  conversationId?: string | null;
  role?: string | null;
  sender?: string | null;
  purpose?: string | null;
  taskId?: string | null;
  workId?: string | null;
}): string {
  return sha256Json([
    'msg-v1',
    String(m.id || ''),
    String(m.conversationId || ''),
    String(m.role || ''),
    String(m.sender || ''),
    String(m.purpose || ''),
    String(m.taskId || ''),
    String(m.workId || ''),
  ]);
}

export function eventFactFingerprint(ev: {
  seq: number | string;
  conversationId?: string | null;
  conversation_id?: string | null;
  type?: string | null;
  title?: string | null;
  body?: string | null;
}): string {
  return sha256Json([
    'evt-v1',
    Number(ev.seq),
    String(ev.conversationId ?? ev.conversation_id ?? ''),
    String(ev.type || ''),
    String(ev.title || ''),
    String(ev.body || ''),
  ]);
}

export function conversationHoldFingerprint(c: {
  id: string;
  error?: string | null;
}): string {
  return sha256Json([
    'conv-hold-v1',
    String(c.id || ''),
    String(c.error || ''),
  ]);
}

export function workReasonFingerprint(w: {
  id: string;
  origin?: string | null;
  kind?: string | null;
  reason?: string | null;
}): string {
  return sha256Json([
    'work-reason-v1',
    String(w.id || ''),
    String(w.origin || ''),
    String(w.kind || ''),
    String(w.reason || ''),
  ]);
}

export function hasSystemFactsTable(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='system_fact_classifications'").get();
}

function hasIndex(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name);
}

function hasTrigger(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name);
}

/**
 * Read-first idempotent DDL for system_fact_classifications and its revision triggers.
 * Performs zero WAL writes when already installed.
 */
export function installSystemFactsSchema(db: DatabaseSync): void {
  if (!hasSystemFactsTable(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS system_fact_classifications(
      scope TEXT NOT NULL CHECK(scope IN ('operational','display')),
      object_type TEXT NOT NULL CHECK(object_type IN ('message','event','conversation','work')),
      object_id TEXT NOT NULL,
      version_or_seq TEXT NOT NULL,
      conversation_id TEXT,
      fact_kind TEXT NOT NULL,
      code TEXT NOT NULL,
      verified_refs_json TEXT NOT NULL DEFAULT '{}',
      rule_version INTEGER NOT NULL,
      basis TEXT NOT NULL,
      source_fingerprint TEXT NOT NULL,
      instance_id TEXT NOT NULL DEFAULT '',
      namespace TEXT NOT NULL DEFAULT 'default',
      classified_at TEXT NOT NULL,
      PRIMARY KEY(scope, object_type, object_id, version_or_seq)
    );`);
  }
  if (!hasIndex(db, 'idx_sfc_conv_kind')) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_sfc_conv_kind ON system_fact_classifications(conversation_id, fact_kind, code);`);
  }
  if (!hasIndex(db, 'idx_sfc_obj_kind')) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_sfc_obj_kind ON system_fact_classifications(object_type, object_id, fact_kind);`);
  }
  const hasRevs = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_read_revisions'").get();
  if (!hasRevs) {
    db.exec(`CREATE TABLE IF NOT EXISTS history_read_revisions(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL);`);
  }
  if (!db.prepare("SELECT 1 FROM history_read_revisions WHERE scope='system_facts'").get()) {
    db.prepare("INSERT OR IGNORE INTO history_read_revisions VALUES('system_facts',0)").run();
  }
  for (const op of ['INSERT', 'UPDATE', 'DELETE'] as const) {
    const trigName = `history_revision_system_facts_${op.toLowerCase()}`;
    if (hasTrigger(db, trigName)) continue;
    const row = op === 'DELETE' ? 'OLD' : 'NEW';
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${trigName} AFTER ${op} ON system_fact_classifications
      BEGIN
        INSERT INTO history_read_revisions(scope,revision) VALUES('system_facts',1)
          ON CONFLICT(scope) DO UPDATE SET revision=revision+1;
        INSERT INTO history_read_revisions(scope,revision)
          SELECT 'system_facts:' || ${row}.conversation_id, 1
          WHERE ${row}.conversation_id IS NOT NULL AND ${row}.conversation_id <> ''
          ON CONFLICT(scope) DO UPDATE SET revision=revision+1;
        ${
          op === 'UPDATE'
            ? `INSERT INTO history_read_revisions(scope,revision)
                SELECT 'system_facts:' || OLD.conversation_id, 1
                WHERE OLD.conversation_id IS NOT NULL AND OLD.conversation_id <> ''
                  AND OLD.conversation_id <> COALESCE(NEW.conversation_id, '')
                ON CONFLICT(scope) DO UPDATE SET revision=revision+1;`
            : ''
        }
      END;`);
  }
}

export function validateVerifiedRefs(refs: unknown): Record<string, string | number | boolean | null> {
  if (!refs || typeof refs !== 'object' || Array.isArray(refs)) return {};
  const entries = Object.entries(refs as Record<string, unknown>);
  if (entries.length > 16) throw Error('verifiedRefs exceeds maximum field count');
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of entries) {
    if (!/^[a-zA-Z0-9_.-]{1,40}$/.test(k)) throw Error(`Invalid verifiedRefs key: ${k}`);
    if (v === null || typeof v === 'boolean') {
      out[k] = v;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === 'string' && v.length <= 240 && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(v)) {
      out[k] = v;
    } else {
      throw Error(`Invalid verifiedRefs value for ${k}`);
    }
  }
  return out;
}

export function recordSystemFact(
  db: DatabaseSync,
  fact: Omit<SystemFactRecord, 'verifiedRefs' | 'instanceId' | 'namespace' | 'classifiedAt'> & {
    verifiedRefs?: Record<string, string | number | boolean | null>;
    instanceId?: string;
    namespace?: string;
    classifiedAt?: string;
  },
): void {
  if (!VALID_SCOPES.has(fact.scope)) throw Error(`Invalid fact scope: ${fact.scope}`);
  if (!VALID_OBJECT_TYPES.has(fact.objectType)) throw Error(`Invalid fact objectType: ${fact.objectType}`);
  const allowedCodes = VALID_CODES_BY_KIND[fact.factKind];
  if (!allowedCodes || !allowedCodes.has(fact.code)) {
    throw Error(`Invalid fact code ${fact.code} for kind ${fact.factKind}`);
  }
  if (!/^[a-f0-9]{64}$/.test(fact.sourceFingerprint)) {
    throw Error('sourceFingerprint must be a 64-char lowercase hex SHA-256');
  }
  const refs = validateVerifiedRefs(fact.verifiedRefs);
  const refsJson = JSON.stringify(refs);
  const classifiedAt = fact.classifiedAt || new Date().toISOString();
  const instanceId = fact.instanceId ?? '';
  const namespace = fact.namespace ?? 'default';

  if (!hasSystemFactsTable(db)) installSystemFactsSchema(db);
  db.prepare(
    `INSERT INTO system_fact_classifications(
      scope, object_type, object_id, version_or_seq, conversation_id,
      fact_kind, code, verified_refs_json, rule_version, basis,
      source_fingerprint, instance_id, namespace, classified_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(scope, object_type, object_id, version_or_seq) DO UPDATE SET
      conversation_id=excluded.conversation_id,
      fact_kind=excluded.fact_kind,
      code=excluded.code,
      verified_refs_json=excluded.verified_refs_json,
      rule_version=excluded.rule_version,
      basis=excluded.basis,
      source_fingerprint=excluded.source_fingerprint,
      instance_id=excluded.instance_id,
      namespace=excluded.namespace,
      classified_at=excluded.classified_at
    WHERE
      conversation_id IS NOT excluded.conversation_id OR
      fact_kind <> excluded.fact_kind OR
      code <> excluded.code OR
      verified_refs_json <> excluded.verified_refs_json OR
      rule_version <> excluded.rule_version OR
      basis <> excluded.basis OR
      source_fingerprint <> excluded.source_fingerprint`,
  ).run(
    fact.scope,
    fact.objectType,
    fact.objectId,
    fact.versionOrSeq,
    fact.conversationId,
    fact.factKind,
    fact.code,
    refsJson,
    fact.ruleVersion,
    fact.basis,
    fact.sourceFingerprint,
    instanceId,
    namespace,
    classifiedAt,
  );
}

interface RawFactRow {
  scope: string;
  object_type: string;
  object_id: string;
  version_or_seq: string;
  conversation_id: string | null;
  fact_kind: string;
  code: string;
  verified_refs_json: string;
  rule_version: number;
  basis: string;
  source_fingerprint: string;
  instance_id: string;
  namespace: string;
  classified_at: string;
}

function hydrateFactRow(row: RawFactRow | undefined, expectedFingerprint?: string): SystemFactRecord | null {
  if (!row) return null;
  if (expectedFingerprint && row.source_fingerprint !== expectedFingerprint) return null;
  const allowedCodes = VALID_CODES_BY_KIND[row.fact_kind as SystemFactKind];
  if (!allowedCodes || !allowedCodes.has(row.code)) return null;
  let verifiedRefs: Record<string, string | number | boolean | null> = {};
  try {
    verifiedRefs = validateVerifiedRefs(JSON.parse(row.verified_refs_json || '{}'));
  } catch {
    return null;
  }
  return {
    scope: row.scope as SystemFactScope,
    objectType: row.object_type as SystemFactObjectType,
    objectId: row.object_id,
    versionOrSeq: row.version_or_seq,
    conversationId: row.conversation_id,
    factKind: row.fact_kind as SystemFactKind,
    code: row.code as SystemFactCode,
    verifiedRefs,
    ruleVersion: row.rule_version,
    basis: row.basis,
    sourceFingerprint: row.source_fingerprint,
    instanceId: row.instance_id,
    namespace: row.namespace,
    classifiedAt: row.classified_at,
  };
}

export function readSystemFact(
  db: DatabaseSync | null | undefined,
  query: {
    scope?: SystemFactScope;
    objectType: SystemFactObjectType;
    objectId: string;
    versionOrSeq?: string;
    factKind: SystemFactKind;
    expectedFingerprint?: string;
  },
): SystemFactRecord | null {
  if (!db || !query.objectId) return null;
  if (!hasSystemFactsTable(db)) return null;
  const scope = query.scope ?? 'operational';
  const versionOrSeq = query.versionOrSeq ?? '0';
  const row = db
    .prepare(
      `SELECT scope, object_type, object_id, version_or_seq, conversation_id,
              fact_kind, code, verified_refs_json, rule_version, basis,
              source_fingerprint, instance_id, namespace, classified_at
       FROM system_fact_classifications
       WHERE scope=? AND object_type=? AND object_id=? AND version_or_seq=? AND fact_kind=?`,
    )
    .get(scope, query.objectType, query.objectId, versionOrSeq, query.factKind) as RawFactRow | undefined;
  return hydrateFactRow(row, query.expectedFingerprint);
}

export function readSystemFactsByConversation(
  db: DatabaseSync | null | undefined,
  conversationId: string,
  factKind: SystemFactKind,
  code?: SystemFactCode,
): SystemFactRecord[] {
  if (!db || !conversationId || !hasSystemFactsTable(db)) return [];
  const rows = (
    code
      ? db
          .prepare(
            `SELECT scope, object_type, object_id, version_or_seq, conversation_id,
                    fact_kind, code, verified_refs_json, rule_version, basis,
                    source_fingerprint, instance_id, namespace, classified_at
             FROM system_fact_classifications
             WHERE conversation_id=? AND fact_kind=? AND code=?`,
          )
          .all(conversationId, factKind, code)
      : db
          .prepare(
            `SELECT scope, object_type, object_id, version_or_seq, conversation_id,
                    fact_kind, code, verified_refs_json, rule_version, basis,
                    source_fingerprint, instance_id, namespace, classified_at
             FROM system_fact_classifications
             WHERE conversation_id=? AND fact_kind=?`,
          )
          .all(conversationId, factKind)
  ) as unknown as RawFactRow[];
  const out: SystemFactRecord[] = [];
  for (const r of rows) {
    const hydrated = hydrateFactRow(r);
    if (hydrated) out.push(hydrated);
  }
  return out;
}

/**
 * Unified typed message origin reader (Stage 2 A').
 * Resolves native English producer markers first, then verified A' classified records
 * (checked against source_fingerprint so mutated rows fail closed).
 */
export function resolveMessageOriginCode(
  m: {
    id: string;
    conversationId?: string | null;
    role?: string | null;
    sender?: string | null;
    purpose?: string | null;
    taskId?: string | null;
    workId?: string | null;
    factCode?: string | null;
  },
  db?: DatabaseSync | null,
): MessageOriginCode | null {
  if (m.factCode && VALID_CODES_BY_KIND.message_origin.has(m.factCode)) {
    return m.factCode as MessageOriginCode;
  }
  if (m.role === 'system' && !m.workId && !m.purpose) {
    if (m.sender === SYSTEM_SENDER_CONTINUATION) return 'owner_continuation';
    if (m.sender === SYSTEM_SENDER_TASK) return 'task_continuation';
    if (m.sender === SYSTEM_SENDER_UPDATE) return 'update_continuation';
    if (m.sender === SYSTEM_SENDER_HANDOVER) return 'handover_continuation';
    if (m.sender === SYSTEM_SENDER_AUDIT) return 'audit_continuation';
    if (m.sender === SYSTEM_SENDER_WORKERS) return 'worker_continuation';
    if (m.sender === SYSTEM_SENDER_ACCEPTANCE) return 'acceptance_continuation';
  }
  if (db) {
    const fact = readSystemFact(db, {
      objectType: 'message',
      objectId: m.id,
      versionOrSeq: '0',
      factKind: 'message_origin',
      expectedFingerprint: messageFactFingerprint(m),
    });
    if (fact) return fact.code as MessageOriginCode;
  }
  return null;
}

/**
 * Read-only display origin reader for public UI message projections.
 * Checks operational origins first, then verified display-only facts (such as
 * historical acceptance_continuation) without ever expanding operational admission.
 */
export function resolveDisplayMessageOriginCode(
  m: {
    id: string;
    conversationId?: string | null;
    role?: string | null;
    sender?: string | null;
    purpose?: string | null;
    taskId?: string | null;
    workId?: string | null;
    factCode?: string | null;
  },
  db?: DatabaseSync | null,
): MessageOriginCode | null {
  const operational = resolveMessageOriginCode(m, db);
  if (operational) return operational;
  if (db) {
    const displayFact = readSystemFact(db, {
      scope: 'display',
      objectType: 'message',
      objectId: m.id,
      versionOrSeq: '0',
      factKind: 'message_origin',
      expectedFingerprint: messageFactFingerprint(m),
    });
    if (displayFact) return displayFact.code as MessageOriginCode;
  }
  return null;
}

/**
 * Unified typed conversation hold reader (Stage 2 A').
 * Checks structured holdCode, native EN string, and A' table with exact source_fingerprint.
 */
export function resolveConversationHoldCode(
  c: {id: string; error?: string | null; holdCode?: string | null},
  db?: DatabaseSync | null,
): ConversationHoldCode | null {
  if (c.holdCode && VALID_CODES_BY_KIND.conversation_hold.has(c.holdCode)) {
    return c.holdCode as ConversationHoldCode;
  }
  const err = typeof c.error === 'string' ? c.error.trim() : '';
  if (err === EN_HOLD_APPLICATION_UNKNOWN) return 'application_or_effect_state_unknown';
  if (err === EN_GENERIC_RESTART_ERROR) return 'generic_restart_error';
  if (db && err) {
    const fact = readSystemFact(db, {
      objectType: 'conversation',
      objectId: c.id,
      versionOrSeq: '0',
      factKind: 'conversation_hold',
      expectedFingerprint: conversationHoldFingerprint(c),
    });
    if (fact) return fact.code as ConversationHoldCode;
  }
  return null;
}

export function isApplicationOrEffectUnknownHold(
  c: {id: string; error?: string | null; holdCode?: string | null},
  db?: DatabaseSync | null,
): boolean {
  return resolveConversationHoldCode(c, db) === 'application_or_effect_state_unknown';
}

export function isGenericRestartChatError(
  c: {id: string; error?: string | null; holdCode?: string | null},
  db?: DatabaseSync | null,
): boolean {
  return resolveConversationHoldCode(c, db) === 'generic_restart_error';
}

/**
 * Unified typed work reason reader (Stage 2 A').
 */
export function resolveWorkReasonCode(
  w: {id: string; origin?: string | null; kind?: string | null; reason?: string | null; reasonCode?: string | null},
  db?: DatabaseSync | null,
): WorkReasonCode | null {
  if (w.reasonCode && VALID_CODES_BY_KIND.work_reason.has(w.reasonCode)) {
    return w.reasonCode as WorkReasonCode;
  }
  const reason = typeof w.reason === 'string' ? w.reason.trim() : '';
  if (reason === EN_WORK_OWNER_RESUME_REASON) return 'owner_resume_authorized';
  if (reason === EN_WORK_UNSTARTED_STOP_REQUEUE_REASON) return 'unstarted_stop_requeue';
  if (db && reason) {
    const fact = readSystemFact(db, {
      objectType: 'work',
      objectId: w.id,
      versionOrSeq: '0',
      factKind: 'work_reason',
      expectedFingerprint: workReasonFingerprint(w),
    });
    if (fact) return fact.code as WorkReasonCode;
  }
  return null;
}

/**
 * Unified typed event kind reader (Stage 2 A').
 */
export function resolveEventKindCode(
  ev: {
    seq: number;
    conversationId?: string | null;
    conversation_id?: string | null;
    type: string;
    title: string;
    body?: string | null;
  },
  db?: DatabaseSync | null,
): EventKindCode | null {
  if (ev.body) {
    try {
      const parsed = JSON.parse(ev.body);
      if (parsed && typeof parsed === 'object') {
        if (parsed.code === 'RECOVERY_AUTO_RETRY_STOPPED' && ev.type === 'recovery') return 'recovery_auto_retry_stopped';
        if (parsed.code === 'OWNER_PAUSE' && ev.type === 'status') return 'owner_pause_legacy';
        if (parsed.code === 'MODEL_CHANGED' && ev.type === 'model') return 'model_changed_legacy';
        if (parsed.code === 'RUN_CONFLICT' && parsed.source === 'manager' && ev.type === 'error') return 'run_conflict_legacy';
        if (parsed.code === 'CYBER_POLICY' && ev.type === 'error') return 'cyber_policy_error';
        if (parsed.code === 'MANAGER_RESTARTED' && ev.type === 'recovery') return 'manager_restarted';
      }
    } catch {}
  }
  if (ev.type === 'recovery' && ev.title === EN_RECOVERY_AUTO_RETRY_STOPPED_TITLE) {
    return 'recovery_auto_retry_stopped';
  }
  if (ev.type === 'status' && ev.title === 'Paused by owner') {
    return 'owner_pause_legacy';
  }
  if (ev.type === 'model' && ev.title.startsWith('Selected model ') && ev.title.endsWith('; owner command required to continue')) {
    return 'model_changed_legacy';
  }
  if (db && Number.isSafeInteger(ev.seq) && ev.seq >= 1) {
    const fact = readSystemFact(db, {
      objectType: 'event',
      objectId: String(ev.seq),
      versionOrSeq: String(ev.seq),
      factKind: 'event_kind',
      expectedFingerprint: eventFactFingerprint(ev),
    });
    if (fact) return fact.code as EventKindCode;
  }
  return null;
}
