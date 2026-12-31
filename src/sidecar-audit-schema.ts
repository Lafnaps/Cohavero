import type {DatabaseSync} from 'node:sqlite';
import type {Engine} from './types.ts';
import type {WorkerServiceTier} from './worker-pool-constants.ts';

export type SidecarAuditStatus =
  | 'running'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'failed_parse'
  | 'cancelled'
  | 'timeout';

export type SidecarAuditVerdictKind = 'approved' | 'changes_requested' | 'blocked';
export type SidecarAuditSeverity = 'P0' | 'P1' | 'P2';
export type SidecarAuditWakeState = 'none' | 'pending' | 'delivered' | 'skipped';
export type SidecarGitCanaryStatus = 'clean' | 'changed' | 'unavailable';

export interface SidecarAuditFinding {
  id: string;
  severity: SidecarAuditSeverity;
  title: string;
  file?: string;
  lines?: string;
  issue: string;
  evidence: string;
  suggestedFix: string;
}

export interface SidecarAuditCounts {
  p0: number;
  p1: number;
  p2: number;
}

export interface SidecarAuditVerdict {
  schemaVersion: 1;
  verdict: SidecarAuditVerdictKind;
  counts: SidecarAuditCounts;
  summary: string;
  findings: SidecarAuditFinding[];
  checksNotes?: string;
}

export interface ActiveSidecarAuditSummary {
  auditId: string;
  initiator: 'agent' | 'owner';
  status: 'running' | 'stopping';
  engine: Engine;
  model: string;
  modelLabel: string;
  effort: string;
  round: number;
  maxRounds: number;
  startedAt: string;
}

export interface SidecarAuditCardSummary {
  version: 1;
  auditId: string;
  initiator: 'agent' | 'owner';
  round: number;
  maxRounds: number;
  engine: Engine;
  profile: string;
  model: string;
  modelLabel: string;
  effort: string;
  goal: string;
  status: SidecarAuditStatus;
  verdict?: SidecarAuditVerdictKind | null;
  counts: SidecarAuditCounts;
  summary?: string;
  findings?: SidecarAuditFinding[];
  checksNotes?: string;
  gitDirtyChanged?: boolean;
  gitCanaryStatus?: SidecarGitCanaryStatus;
  workdir?: string;
  transcriptAttachmentId?: string | null;
  errorMessage?: string | null;
  startedAt: string;
  finishedAt?: string | null;
}

export interface SidecarAuditRunRecord {
  id: string;
  conversationId: string;
  projectId: string;
  originScopeId: string;
  taskId: string | null;
  ownerInputId: string | null;
  intentKey: string;
  requestHash: string;
  initiator: 'agent' | 'owner';
  roundNumber: number;
  maxRounds: number;
  engine: Engine;
  profile: string;
  model: string;
  modelLabel: string;
  effort: string;
  status: SidecarAuditStatus;
  verdictKind: SidecarAuditVerdictKind | null;
  countP0: number;
  countP1: number;
  countP2: number;
  gitDirtyChanged: boolean;
  gitCanaryStatus: SidecarGitCanaryStatus;
  wakeState: SidecarAuditWakeState;
  workdir: string | null;
  stopRevision?: string | null;
  cardMessageId: string | null;
  transcriptAttachmentId: string | null;
  request: StartSidecarAuditRequest;
  verdict: SidecarAuditVerdict | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface StartSidecarAuditRequest {
  key?: string;
  engine?: Engine | 'auto';
  profile?: string;
  model?: string;
  effort?: string;
  serviceTier?: WorkerServiceTier;
  goal: string;
  scope?: string;
  criteria?: string[];
  focusFiles?: string[];
  skills?: string[];
  kbRefs?: string[];
  maxRounds?: number;
  workdir?: string;
  timeoutSeconds?: number;
}

export const DEFAULT_MAX_AUDIT_ROUNDS = 2;
export const MAX_ALLOWED_AUDIT_ROUNDS = 5;
export const DEFAULT_AUDIT_TIMEOUT_MS = 600_000;
export const EXTENDED_AUDIT_TIMEOUT_MS = 900_000;
export const MIN_AUDIT_TIMEOUT_SECONDS = 60;
export const MAX_AUDIT_TIMEOUT_SECONDS = 1200;
export const MAX_AUDIT_FINDINGS = 40;
export const MAX_RAW_AUDIT_FINDINGS = 500;
export const MAX_AUDIT_TEXT_BYTES = 256 * 1024;

export const AUDIT_VERDICT_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'checksNotes', 'findings'],
  properties: {
    verdict: {
      type: 'string',
      enum: ['approved', 'changes_requested', 'blocked'],
    },
    summary: {
      type: 'string',
    },
    checksNotes: {
      type: 'string',
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'severity', 'title', 'file', 'lines', 'issue', 'evidence', 'suggestedFix'],
        properties: {
          id: {type: 'string'},
          severity: {type: 'string', enum: ['P0', 'P1', 'P2']},
          title: {type: 'string'},
          file: {type: 'string'},
          lines: {type: 'string'},
          issue: {type: 'string'},
          evidence: {type: 'string'},
          suggestedFix: {type: 'string'},
        },
      },
    },
  },
});

export function installSidecarAuditSchema(db: DatabaseSync): void {
  // R2-P1-01: Execute DDL, column migrations, legacy wake_state backfill, and completion marker
  // atomically inside a single transaction so a transient SQLITE_BUSY/crash between ALTER TABLE
  // and UPDATE can never leave a partially migrated DB with unrecovered G152 wake obligations.
  const nested = Boolean((db as any).isTransaction);
  if (nested) {
    db.exec('SAVEPOINT sidecar_audit_schema');
  } else {
    db.exec('BEGIN IMMEDIATE');
  }
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_runs (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        origin_scope_id TEXT NOT NULL,
        task_id TEXT,
        owner_input_id TEXT,
        intent_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        initiator TEXT NOT NULL CHECK(initiator IN ('agent','owner')),
        round_number INTEGER NOT NULL DEFAULT 1,
        max_rounds INTEGER NOT NULL DEFAULT 2,
        engine TEXT NOT NULL,
        profile TEXT NOT NULL,
        model TEXT NOT NULL,
        model_label TEXT NOT NULL,
        effort TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('running','stopping','completed','failed','failed_parse','cancelled','timeout')),
        verdict_kind TEXT CHECK(verdict_kind IS NULL OR verdict_kind IN ('approved','changes_requested','blocked')),
        count_p0 INTEGER NOT NULL DEFAULT 0,
        count_p1 INTEGER NOT NULL DEFAULT 0,
        count_p2 INTEGER NOT NULL DEFAULT 0,
        git_dirty_changed INTEGER NOT NULL DEFAULT 0,
        git_canary_status TEXT NOT NULL DEFAULT 'unavailable',
        wake_state TEXT NOT NULL DEFAULT 'none',
        workdir TEXT,
        stop_revision TEXT,
        card_message_id TEXT,
        transcript_attachment_id TEXT,
        request_json TEXT NOT NULL,
        verdict_json TEXT,
        error_message TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        UNIQUE(conversation_id, origin_scope_id, intent_key)
      );
      CREATE TABLE IF NOT EXISTS audit_schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_runs_conv_started ON audit_runs(conversation_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS audit_runs_conv_status ON audit_runs(conversation_id, status);
    `);
    const cols = new Set(
      (db.prepare('PRAGMA table_info(audit_runs)').all() as Array<{name: string}>).map((c) => c.name),
    );
    if (!cols.has('git_canary_status')) {
      db.exec("ALTER TABLE audit_runs ADD COLUMN git_canary_status TEXT NOT NULL DEFAULT 'unavailable'");
    }
    if (!cols.has('wake_state')) {
      db.exec("ALTER TABLE audit_runs ADD COLUMN wake_state TEXT NOT NULL DEFAULT 'none'");
    }
    if (!cols.has('workdir')) {
      db.exec('ALTER TABLE audit_runs ADD COLUMN workdir TEXT');
    }
    if (!cols.has('stop_revision')) {
      db.exec('ALTER TABLE audit_runs ADD COLUMN stop_revision TEXT');
    }
    const marker = db
      .prepare("SELECT value FROM audit_schema_meta WHERE key = 'wake_state_backfill_v1'")
      .get() as {value: string} | undefined;
    if (!marker) {
      // Backfills both direct G152 upgrades and any partially migrated DB where wake_state was added
      // before the marker was recorded (0 rows touched on a fresh empty DB).
      db.exec(`
        UPDATE audit_runs
        SET wake_state = 'pending'
        WHERE initiator = 'agent'
          AND task_id IS NOT NULL
          AND status IN ('completed', 'failed', 'failed_parse', 'timeout')
          AND wake_state = 'none'
      `);
      db.prepare("INSERT OR REPLACE INTO audit_schema_meta (key, value) VALUES ('wake_state_backfill_v1', '1')").run();
    }
    db.exec("CREATE INDEX IF NOT EXISTS audit_runs_wake_state ON audit_runs(wake_state) WHERE wake_state = 'pending'");
    if (nested) {
      db.exec('RELEASE SAVEPOINT sidecar_audit_schema');
    } else {
      db.exec('COMMIT');
    }
  } catch (err) {
    try {
      if (nested) {
        db.exec('ROLLBACK TO SAVEPOINT sidecar_audit_schema; RELEASE SAVEPOINT sidecar_audit_schema');
      } else {
        db.exec('ROLLBACK');
      }
    } catch {}
    throw err;
  }
}

function clampText(value: unknown, maxLen: number): string {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, maxLen);
}

function tryJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Unwraps CLI JSON envelopes (Claude `--output-format json`, Gemini `agy --output-format json`)
 * or fenced markdown JSON blocks to extract the verdict object.
 */
function extractCandidateVerdictObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const unwrapEnvelope = (parsed: unknown, depth = 0): Record<string, unknown> | null => {
    if (depth > 4 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.verdict === 'string' && Array.isArray(obj.findings)) return obj;
    for (const key of ['structured_output', 'structuredOutput', 'output', 'data']) {
      if (obj[key] && typeof obj[key] === 'object') {
        const inner = unwrapEnvelope(obj[key], depth + 1);
        if (inner) return inner;
      }
    }
    for (const key of ['result', 'response', 'text', 'content', 'message']) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) {
        const inner = extractCandidateVerdictObject(val);
        if (inner) return inner;
      } else if (val && typeof val === 'object') {
        const inner = unwrapEnvelope(val, depth + 1);
        if (inner) return inner;
      }
    }
    return null;
  };

  const direct = tryJsonParse(trimmed);
  if (direct !== undefined) {
    const unwrapped = unwrapEnvelope(direct);
    if (unwrapped) return unwrapped;
  }

  // Try fenced ```json ... ``` blocks (preferring the last one in case of prose preamble)
  const fenceMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i--) {
    const candidate = tryJsonParse(fenceMatches[i][1].trim());
    if (candidate !== undefined) {
      const unwrapped = unwrapEnvelope(candidate);
      if (unwrapped) return unwrapped;
    }
  }

  // Try balanced JSON object slice from outermost { ... }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = tryJsonParse(trimmed.slice(firstBrace, lastBrace + 1));
    if (sliced !== undefined) {
      const unwrapped = unwrapEnvelope(sliced);
      if (unwrapped) return unwrapped;
    }
  }

  // Try JSONL lines from the end (e.g., stream-json / codex --json fallback)
  const lines = trimmed.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    const parsedLine = tryJsonParse(line);
    if (parsedLine !== undefined) {
      const unwrapped = unwrapEnvelope(parsedLine);
      if (unwrapped) return unwrapped;
    }
  }

  return null;
}

export type ParseAuditVerdictResult =
  | {ok: true; verdict: SidecarAuditVerdict}
  | {ok: false; error: string};

/**
 * Fail-closed server-side validation of auditor output.
 * Always recalculates P0/P1/P2 counts from accepted findings and refuses false `approved`
 * when any P0 or P1 finding exists.
 */
function extractDeniedActionsError(rawText: string): string | null {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return null;
  const candidates: unknown[] = [];
  const direct = tryJsonParse(trimmed);
  if (direct !== undefined) candidates.push(direct);
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = tryJsonParse(trimmed.slice(firstBrace, lastBrace + 1));
    if (sliced !== undefined) candidates.push(sliced);
  }
  const lines = trimmed.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    const parsedLine = tryJsonParse(line);
    if (parsedLine !== undefined) {
      candidates.push(parsedLine);
      if (
        parsedLine &&
        typeof parsedLine === 'object' &&
        !Array.isArray(parsedLine) &&
        Array.isArray((parsedLine as Record<string, unknown>).denied_actions) &&
        ((parsedLine as Record<string, unknown>).denied_actions as unknown[]).length > 0
      ) {
        break;
      }
    }
  }
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object' || Array.isArray(cand)) continue;
    const denied = (cand as Record<string, unknown>).denied_actions;
    if (!Array.isArray(denied) || denied.length === 0) continue;
    const seen = new Set<string>();
    const names: string[] = [];
    for (const item of denied) {
      const rawName =
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? String((item as Record<string, unknown>).action || (item as Record<string, unknown>).display_name || '')
            : '';
      const clean = clampText(redactAuditSecrets(rawName), 80);
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        names.push(clean);
        if (names.length >= 5) break;
      }
    }
    return `Auditor was stopped by CLI permission policy (${names.join(', ') || 'denied_actions'}).`;
  }
  return null;
}

export function parseAndValidateAuditVerdict(rawText: string): ParseAuditVerdictResult {
  if (Buffer.byteLength(rawText || '', 'utf8') > MAX_AUDIT_TEXT_BYTES * 4) {
    return {ok: false, error: 'Auditor response exceeds the maximum allowed size.'};
  }
  const obj = extractCandidateVerdictObject(rawText);
  if (!obj) {
    const deniedError = extractDeniedActionsError(rawText);
    if (deniedError) return {ok: false, error: deniedError};
    return {ok: false, error: 'Failed to parse structured JSON audit verdict.'};
  }
  const rawVerdict = String(obj.verdict || '').trim().toLowerCase();
  if (rawVerdict !== 'approved' && rawVerdict !== 'changes_requested' && rawVerdict !== 'blocked') {
    return {ok: false, error: `Invalid verdict value: ${rawVerdict || '<empty>'}`};
  }
  const summary = clampText(obj.summary, 4000);
  if (!summary) {
    return {ok: false, error: 'Audit verdict is missing summary.'};
  }
  if (!Array.isArray(obj.findings)) {
    return {ok: false, error: 'Audit verdict is missing findings array.'};
  }
  if (obj.findings.length > MAX_RAW_AUDIT_FINDINGS) {
    return {
      ok: false,
      error: `Too many findings in auditor response (${obj.findings.length} > ${MAX_RAW_AUDIT_FINDINGS}).`,
    };
  }

  // Count ALL valid findings before capping display list so P0/P1 beyond index 40 can NEVER yield `approved`.
  const allFindings: SidecarAuditFinding[] = [];
  const seenIds = new Set<string>();
  const counts: SidecarAuditCounts = {p0: 0, p1: 0, p2: 0};

  for (let i = 0; i < obj.findings.length; i++) {
    const f = obj.findings[i];
    if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
    const rec = f as Record<string, unknown>;
    const rawSev = String(rec.severity || '').trim().toUpperCase();
    const severity: SidecarAuditSeverity =
      rawSev === 'P0' || rawSev === 'P1' || rawSev === 'P2' ? rawSev : 'P2';
    const title = clampText(rec.title, 240);
    const issue = clampText(rec.issue, 2000);
    if (!title && !issue) continue;
    const rawId = clampText(rec.id, 48);
    const redactedId = redactAuditSecrets(rawId);
    // G153-P1-07 & R2-P1-04: Never persist secrets or arbitrary strings in finding.id, and resolve
    // collisions using a strictly monotonic counter guaranteed to terminate in <= seenIds.size + 1 steps.
    let id =
      redactedId &&
      redactedId === rawId &&
      !redactedId.includes('[REDACTED') &&
      /^[A-Za-z0-9._:-]{1,48}$/.test(redactedId)
        ? redactedId
        : `${severity}-${i + 1}`;
    if (seenIds.has(id)) {
      const base = id.slice(0, 38);
      let suffix = 2;
      while (seenIds.has(`${base}-${suffix}`)) {
        suffix++;
      }
      id = `${base}-${suffix}`;
    }
    seenIds.add(id);

    const file = clampText(rec.file, 300);
    const lines = clampText(rec.lines, 64);
    const evidence = clampText(rec.evidence, 1500);
    const suggestedFix = clampText(rec.suggestedFix, 1500);

    if (severity === 'P0') counts.p0++;
    else if (severity === 'P1') counts.p1++;
    else counts.p2++;

    allFindings.push({
      id,
      severity,
      title: title || issue.slice(0, 120),
      ...(file ? {file} : {}),
      ...(lines ? {lines} : {}),
      issue: issue || title,
      evidence,
      suggestedFix,
    });
  }

  // Prioritize P0, then P1, then P2 when clipping displayed findings so critical items are never dropped.
  const severityRank: Record<SidecarAuditSeverity, number> = {P0: 0, P1: 1, P2: 2};
  const findings =
    allFindings.length <= MAX_AUDIT_FINDINGS
      ? allFindings
      : [...allFindings]
          .sort((a, b) => severityRank[a.severity] - severityRank[b.severity])
          .slice(0, MAX_AUDIT_FINDINGS);

  // Server authority: never allow `approved` if any P0 or P1 finding is present!
  let verdict: SidecarAuditVerdictKind = rawVerdict;
  if (verdict === 'approved' && (counts.p0 > 0 || counts.p1 > 0)) {
    verdict = 'changes_requested';
  }
  const checksNotes = clampText(obj.checksNotes, 2000);

  return {
    ok: true,
    verdict: redactAuditVerdict({
      schemaVersion: 1,
      verdict,
      counts,
      summary,
      findings,
      ...(checksNotes ? {checksNotes} : {}),
    }),
  };
}

export function auditRecordToCard(rec: SidecarAuditRunRecord): SidecarAuditCardSummary {
  return {
    version: 1,
    auditId: rec.id,
    initiator: rec.initiator,
    round: rec.roundNumber,
    maxRounds: rec.maxRounds,
    engine: rec.engine,
    profile: rec.profile,
    model: rec.model,
    modelLabel: rec.modelLabel,
    effort: rec.effort,
    goal: rec.request.goal,
    status: rec.status,
    verdict: rec.verdictKind,
    counts: {p0: rec.countP0, p1: rec.countP1, p2: rec.countP2},
    summary: rec.verdict?.summary,
    findings: rec.verdict?.findings,
    checksNotes: rec.verdict?.checksNotes,
    gitDirtyChanged: rec.gitDirtyChanged,
    gitCanaryStatus: rec.gitCanaryStatus,
    ...(rec.workdir ? {workdir: rec.workdir} : {}),
    transcriptAttachmentId: rec.transcriptAttachmentId,
    errorMessage: rec.errorMessage,
    startedAt: rec.startedAt,
    finishedAt: rec.finishedAt,
  };
}

export function redactAuditSecrets(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_TOKEN]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, '$1[REDACTED]');
}

export function redactAuditVerdict(v: SidecarAuditVerdict): SidecarAuditVerdict {
  return {
    ...v,
    summary: redactAuditSecrets(v.summary),
    ...(v.checksNotes ? {checksNotes: redactAuditSecrets(v.checksNotes)} : {}),
    findings: v.findings.map((f) => ({
      ...f,
      id: redactAuditSecrets(f.id),
      title: redactAuditSecrets(f.title),
      ...(f.file ? {file: redactAuditSecrets(f.file)} : {}),
      ...(f.lines ? {lines: redactAuditSecrets(f.lines)} : {}),
      issue: redactAuditSecrets(f.issue),
      evidence: redactAuditSecrets(f.evidence),
      suggestedFix: redactAuditSecrets(f.suggestedFix),
    })),
  };
}
