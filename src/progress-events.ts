import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { validateServerParams } from './server-i18n-schema.ts';
import { eventFactFingerprint, hasSystemFactsTable } from './system-facts.ts';

const eventFactUdfRegistered = new WeakSet<DatabaseSync>();

export const RUN_CONFLICT_KEY_RE = /^[A-Za-z0-9._:/-]{1,160}$/;
export const RUN_CONFLICT_KEY_SOURCES = new Set([
  'explicit',
  'explicit_hash',
  'run',
  'run_hash',
  'lock',
  'lane',
] as const);
export type RunConflictKeySource = 'explicit' | 'explicit_hash' | 'run' | 'run_hash' | 'lock' | 'lane';

export function isValidRunConflictKey(value: unknown): value is string {
  return typeof value === 'string' && RUN_CONFLICT_KEY_RE.test(value);
}

const eventTypes="type IN ('error','mail_error','recovery','task','retry','run_wait','progress')";
// Single unified conflictKey grammar across SQLite and JS (F4): printable ASCII [A-Za-z0-9._:/-],
// 1..160 chars, explicit NUL (char(0)) exclusion before length/GLOB because SQLite GLOB stops at NUL.
// Optional conflictKeySource distinguishes explicit keys from derived runId/lock/lane identities
// while keeping older v2 rows (without conflictKeySource) readable under 'legacy_key'.
const structuredRunConflict=`(type='error' AND json_valid(body) AND json_type(body)='object'
  AND json_extract(body,'$.source')='manager' AND json_extract(body,'$.code')='RUN_CONFLICT'
  AND json_type(body,'$.conflictKey')='text'
  AND instr(json_extract(body,'$.conflictKey'),char(0))=0
  AND length(json_extract(body,'$.conflictKey')) BETWEEN 1 AND 160
  AND json_extract(body,'$.conflictKey') NOT GLOB '*[^A-Za-z0-9._:/-]*'
  AND (json_type(body,'$.conflictKeySource') IS NULL
    OR (json_type(body,'$.conflictKeySource')='text'
      AND json_extract(body,'$.conflictKeySource') IN ('explicit','explicit_hash','run','run_hash','lock','lane'))))`;
const hasStructuredEnvelope=`(json_valid(body) AND json_type(body)='object' AND (
  json_extract(body,'$.source') IS NOT NULL OR json_extract(body,'$.code') IS NOT NULL
  OR json_extract(body,'$.conflictKey') IS NOT NULL OR json_type(body,'$.conflictKeySource') IS NOT NULL
  OR json_extract(body,'$.i18n') IS NOT NULL))`;
const legacyEnRunConflict=`(type='error' AND NOT ${hasStructuredEnvelope}
  AND json_extract(body,'$.message') LIKE 'Entity is already open in RUN%')`;
const signature=`CASE
  WHEN ${structuredRunConflict} THEN 'v2:RUN_CONFLICT:' || COALESCE(json_extract(body,'$.conflictKeySource'),'legacy_key') || ':' || json_extract(body,'$.conflictKey')
  WHEN ${legacyEnRunConflict} THEN 'legacy:' || title || ':' || body
  ELSE NULL END`;

// Collapse old RUN retry storms in the read projection. Raw events remain intact.
// Nonmatching errors, recovery and public progress split episodes; pagination uses
// the first stable seq of an episode, so it cannot return its individual repeats.
// Pre-English legacy RUN rows are matched strictly via Architecture A' system_fact_classifications
// using an O(1) PRIMARY KEY join (zero Russian SQL rules in product code).
export function progressEvents(db: DatabaseSync, id: string, before = 0): any[] {
  const hasFacts = hasSystemFactsTable(db);
  if (hasFacts && !eventFactUdfRegistered.has(db)) {
    db.function(
      'event_fact_fp_ok',
      {deterministic: true},
      (expectedFp: any, seq: any, conversationId: any, type: any, title: any, body: any) => {
        if (typeof expectedFp !== 'string' || expectedFp.length !== 64) return 0;
        return expectedFp ===
          eventFactFingerprint({
            seq,
            conversationId,
            type,
            title,
            body,
          })
          ? 1
          : 0;
      },
    );
    eventFactUdfRegistered.add(db);
  }
  const sfcJoin = hasFacts
    ? `LEFT JOIN system_fact_classifications sfc
         ON sfc.scope='operational' AND sfc.object_type='event'
        AND sfc.object_id=CAST(events.seq AS TEXT) AND sfc.version_or_seq=CAST(events.seq AS TEXT)
        AND sfc.fact_kind='event_kind' AND sfc.code='run_conflict_legacy'`
    : '';
  const sigExpr = hasFacts
    ? `CASE
        WHEN ${structuredRunConflict} THEN 'v2:RUN_CONFLICT:' || COALESCE(json_extract(body,'$.conflictKeySource'),'legacy_key') || ':' || json_extract(body,'$.conflictKey')
        WHEN (type='error' AND NOT ${hasStructuredEnvelope} AND sfc.code='run_conflict_legacy'
          AND event_fact_fp_ok(sfc.source_fingerprint, events.seq, events.conversation_id, events.type, events.title, events.body)=1)
          THEN 'legacy_sfc:' || COALESCE(json_extract(sfc.verified_refs_json,'$.groupKey'), title || ':' || body)
        WHEN ${legacyEnRunConflict} THEN 'legacy:' || title || ':' || body
        ELSE NULL END`
    : signature;
  // Find whole episodes from the indexed tail before doing window/group work.
  // Keep the two reads on one snapshot, including when the caller has a txn.
  db.exec('SAVEPOINT progress_events');
  try {
    let episode: {first: number; last: number; type: string; signature: string|null}|undefined;
    let first=0,last=0,count=0;
    const finish=()=>{
      if(episode && episode.type!=='progress' && (before===0 || episode.first<before)) {
        if(count===0)last=episode.last;first=episode.first;count++;
      }
    };
    for(const row of db.prepare(`SELECT events.seq,events.type,${sigExpr} AS signature FROM events ${sfcJoin}
      WHERE events.conversation_id=? AND ${eventTypes} ORDER BY events.seq DESC`).iterate(id) as Iterable<any>) {
      if(episode && episode.signature!==null && row.signature===episode.signature) {episode.first=row.seq;continue;}
      finish();if(count===61)break;
      episode={first:row.seq,last:row.seq,type:row.type,signature:row.signature};
    }
    if(count<61)finish();
    if(!count)return [];
    // The range starts/ends at complete episodes. Retain SQLite's original
    // aggregates, bare-column selection, timestamps and before-inside-run rule.
    return db.prepare(`WITH relevant AS (
    SELECT events.seq,events.type,events.title,events.body,events.created_at,${sigExpr} AS signature
    FROM events ${sfcJoin} WHERE events.conversation_id=? AND events.seq>=? AND events.seq<=? AND ${eventTypes}
  ), previous AS (
    SELECT *,lag(signature) OVER (ORDER BY seq) AS prior FROM relevant
  ), numbered AS (
    SELECT *,sum(CASE WHEN signature IS NOT NULL AND signature=prior THEN 0 ELSE 1 END)
      OVER (ORDER BY seq) AS episode FROM previous
  )
  SELECT min(seq) AS seq,max(seq) AS lastSeq,type,title,body,min(created_at) AS created_at,
    max(created_at) AS lastAt,count(*) AS repeats,signature IS NOT NULL AS runConflict
  FROM numbered GROUP BY episode
  HAVING type<>'progress' AND (?=0 OR min(seq)<?)
  ORDER BY seq DESC LIMIT 61`).all(id, first, last, before, before) as any[];
  } finally {db.exec('RELEASE progress_events');}
}

const nonEmptyString = (value: unknown) =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : '';

const CYBER_POLICY_HINT =
  'OpenAI safety filter (cyberPolicy) triggered on code or request content. You can rephrase and continue, start a new session, or temporarily switch models.';

function isCyberPolicyError(code: string, message: string): boolean {
  return code === 'cyberPolicy' || /possible cybersecurity risk/i.test(message);
}

function formatStructuredErrorDetail(title: string, errorValue: unknown): string {
  if (typeof errorValue === 'string') {
    const detail = errorValue.trim();
    if (!detail) return '';
    if (!title || detail === title || (detail.startsWith(title) && /^[\s:\u2013\u2014-]/.test(detail.slice(title.length)))) {
      return detail;
    }
    return `${title}: ${detail}`;
  }
  if (!errorValue || typeof errorValue !== 'object' || Array.isArray(errorValue)) return '';
  const err = errorValue as Record<string, unknown>;
  const msg = nonEmptyString(err.message);
  const extra = nonEmptyString(err.additionalDetails);
  const code = typeof err.codexErrorInfo === 'string' ? err.codexErrorInfo.trim() : '';
  const detail = extra && !msg.includes(extra) ? (msg ? `${msg} (${extra})` : extra) : msg;
  if (!detail && !code) return '';
  const prefix = title ? (code ? `${title} (${code})` : title) : code;
  if (isCyberPolicyError(code, detail)) {
    const head = prefix ? `${prefix}: ${CYBER_POLICY_HINT}` : CYBER_POLICY_HINT;
    return detail ? `${head}\nProvider details: ${detail}` : head;
  }
  if (!prefix) return detail;
  if (detail === prefix || (detail.startsWith(prefix) && /^[\s:\u2013\u2014-]/.test(detail.slice(prefix.length)))) {
    return detail;
  }
  return detail ? `${prefix}: ${detail}` : prefix;
}

export function formatProgressEventText(title: unknown, body: any): string {
  const direct =
    nonEmptyString(body?.text) ||
    nonEmptyString(body?.message) ||
    nonEmptyString(body?.summary);
  if (direct) return direct;
  const heading = nonEmptyString(title);
  const nestedError = formatStructuredErrorDetail(heading, body?.error);
  if (nestedError) return nestedError;
  const reason = nonEmptyString(body?.reason);
  if (reason) {
    if (!heading || reason === heading) return reason;
    if (reason.startsWith(heading) && /^[\s:\u2013\u2014-]/.test(reason.slice(heading.length))) {
      return reason;
    }
    return `${heading}: ${reason}`;
  }
  return heading || String(title || '');
}

const opaqueConflictDigest = (namespace: string, raw: string) =>
  namespace + ':' + createHash('sha256').update(namespace + '\0' + raw).digest('hex').slice(0, 32);

export interface RunConflictErrorInput {
  message?: string;
  conflictKey?: string;
  runId?: string;
  locks?: readonly string[];
}

/**
 * Derives a collision-free `(conflictKey, conflictKeySource)` pair matching `RUN_CONFLICT_KEY_RE` (F4):
 * - Already-valid explicit `conflictKey` is preserved verbatim (`_A`, `A`, `run:A` stay literal).
 * - Separate `conflictKeySource` separates explicit keys from derived `runId` / lock / lane identities
 *   so `{conflictKey: 'run:A'}` and `{runId: 'A'}` never collide in episode grouping.
 * - Non-conforming/oversized keys, lock paths, and fallback identities use prefixed SHA-256 digests
 *   so distinct conflicts never collapse and private lock paths never leak into public event bodies.
 */
function deriveRunConflictIdentity(
  conv: { id: string; nativeId?: string | null },
  error: RunConflictErrorInput,
): { conflictKey: string; conflictKeySource: RunConflictKeySource } {
  if (typeof error?.conflictKey === 'string' && error.conflictKey.length > 0) {
    return isValidRunConflictKey(error.conflictKey)
      ? { conflictKey: error.conflictKey, conflictKeySource: 'explicit' }
      : { conflictKey: opaqueConflictDigest('key', error.conflictKey), conflictKeySource: 'explicit_hash' };
  }
  if (typeof error?.runId === 'string' && error.runId.length > 0) {
    return isValidRunConflictKey(error.runId) && error.runId.length <= 155
      ? { conflictKey: 'run:' + error.runId, conflictKeySource: 'run' }
      : { conflictKey: opaqueConflictDigest('runh', error.runId), conflictKeySource: 'run_hash' };
  }
  if (Array.isArray(error?.locks)) {
    const validLocks = error.locks.filter((v): v is string => typeof v === 'string' && v.length > 0);
    if (validLocks.length > 0) {
      return { conflictKey: opaqueConflictDigest('lock', JSON.stringify(validLocks)), conflictKeySource: 'lock' };
    }
  }
  return {
    conflictKey: opaqueConflictDigest('lane', String(conv.nativeId || conv.id || '')),
    conflictKeySource: 'lane',
  };
}

export function buildRunConflictEventBody(
  conv: { id: string; nativeId?: string | null },
  error: RunConflictErrorInput,
) {
  const { conflictKey, conflictKeySource } = deriveRunConflictIdentity(conv, error);
  return {
    source: 'manager' as const,
    code: 'RUN_CONFLICT' as const,
    conflictKey,
    conflictKeySource,
    i18n: { key: 'progress.RUN_CONFLICT' as const, params: {} },
    message:
      (typeof error?.message === 'string' && error.message.trim()) ||
      'Another worker holds this session. Retry requires a new explicit command.',
  };
}

/**
 * Single trusted manager producer for structured `RUN_CONFLICT` diagnostic events (F4),
 * invoked by `holdNativeWriter` (`src/manager.ts`) when a `runBusy` writer-contention signal
 * reaches the turn engine or reconciler (note: legacy WebOnly RUN bridges remain retired).
 * Contention is a failed admission, never a background promise to take over;
 * an active owner stop (`paused_by_owner`) is always preserved with zero mutation or event.
 */
export function recordNativeWriterHold(
  deps: {
    get: (id: string) => { id: string; status: string; nativeId?: string | null };
    patch: (id: string, value: { status: 'waiting_owner'; retryAt: null; error: string }) => void;
    event: (id: string, type: string, title: string, value?: unknown) => void;
  },
  id: string,
  error: RunConflictErrorInput,
): boolean {
  const conv = deps.get(id);
  if (conv.status === 'paused_by_owner') return false;
  const body = buildRunConflictEventBody(conv, error);
  deps.patch(id, { status: 'waiting_owner', retryAt: null, error: body.message });
  deps.event(id, 'error', 'Session waiting for RUN to release the lane', body);
  return true;
}

function trustedRunConflictI18n(e: any, body: any): { key: 'progress.RUN_CONFLICT'; params: Record<string, never> } | undefined {
  if (!e?.runConflict || !body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  if (body.source !== 'manager' || body.code !== 'RUN_CONFLICT') return undefined;
  if (!isValidRunConflictKey(body.conflictKey)) return undefined;
  if (
    body.conflictKeySource !== undefined &&
    (typeof body.conflictKeySource !== 'string' ||
      !RUN_CONFLICT_KEY_SOURCES.has(body.conflictKeySource as RunConflictKeySource))
  ) {
    return undefined;
  }
  const desc = body.i18n;
  if (!desc || typeof desc !== 'object' || Array.isArray(desc) || desc.key !== 'progress.RUN_CONFLICT') return undefined;
  if (desc.params !== undefined && (!desc.params || typeof desc.params !== 'object' || Array.isArray(desc.params) || Object.keys(desc.params).length > 0)) {
    return undefined;
  }
  return { key: 'progress.RUN_CONFLICT', params: {} };
}

function trustedCyberPolicyI18n(e: any, body: any): { key: 'progress.cyberPolicy'; params: Record<string, never> } | undefined {
  if (e?.type !== 'error' || !body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const err = body.error;
  if (!err || typeof err !== 'object' || Array.isArray(err)) return undefined;
  const code = typeof err.codexErrorInfo === 'string' ? err.codexErrorInfo.trim() : '';
  const msg = nonEmptyString(err.message);
  if (!isCyberPolicyError(code, msg)) return undefined;
  return { key: 'progress.cyberPolicy', params: {} };
}

function trustedGeminiErrorI18n(
  e: any,
  body: any,
):
  | { key: 'progress.thirdPartyQuota'; params: Record<string, never> }
  | { key: 'progress.thirdPartyQuotaReset'; params: { resetIn: string } }
  | { key: 'progress.geminiApiError'; params: { summary: string } }
  | { key: 'progress.geminiApiErrorReset'; params: { summary: string; resetIn: string } }
  | undefined {
  if (e?.type !== 'error' || !body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const err = body.error;
  if (!err || typeof err !== 'object' || Array.isArray(err)) return undefined;
  const code = typeof err.code === 'string' ? err.code.trim() : '';
  const kind = typeof err.kind === 'string' ? err.kind.trim() : '';
  const summary = typeof err.summary === 'string' ? err.summary.trim() : '';
  const resetIn = typeof err.resetIn === 'string' ? err.resetIn.trim() : '';
  if (kind === 'third_party_quota' || code === 'THIRD_PARTY_QUOTA') {
    if (resetIn && validateServerParams('progress.thirdPartyQuotaReset', { resetIn })) {
      return { key: 'progress.thirdPartyQuotaReset', params: { resetIn } };
    }
    return { key: 'progress.thirdPartyQuota', params: {} };
  }
  if (summary && (kind === 'api_error' || kind === 'quota')) {
    if (resetIn && validateServerParams('progress.geminiApiErrorReset', { summary, resetIn })) {
      return { key: 'progress.geminiApiErrorReset', params: { summary, resetIn } };
    }
    if (validateServerParams('progress.geminiApiError', { summary })) {
      return { key: 'progress.geminiApiError', params: { summary } };
    }
  }
  return undefined;
}

export function progressEventEntry(e: any) {
  const body = JSON.parse(e.body);
  const identity = (value: unknown) => typeof value === 'string' && /^[\w-]{1,120}$/.test(value) ? value : undefined;
  const i18n =
    trustedRunConflictI18n(e, body) ||
    trustedCyberPolicyI18n(e, body) ||
    trustedGeminiErrorI18n(e, body);
  const lastAtIso = e.lastAt ? new Date(e.lastAt).toISOString() : '';
  return {
    id: 'event:' + e.seq, createdAt: e.created_at, source: 'event', order: [2,e.seq,0],
    role: 'system', status: 'commentary',
    taskId: identity(body?.taskId), workId: identity(body?.workId),
    nativeTurnId: identity(body?.turnId),
    title: e.runConflict ? 'Session waiting for RUN to release the lane' : e.title,
    kind: e.runConflict || e.type==='run_wait' ? 'notice' : ['error','mail_error'].includes(e.type) ? 'error' : 'notice',
    text: e.runConflict
      ? `Web session start was blocked by an active RUN. Repeats: ${e.repeats}. Last attempt: ${lastAtIso}. Original records are preserved in diagnostics.`
      : formatProgressEventText(e.title, body),
    ...(i18n ? { i18n } : {}),
    repeats: e.repeats, lastAt: e.lastAt,
  };
}
