import type {Store} from './store.ts';
import type {Conversation} from './types.ts';
import {projectStopKey, stopRevision as computeStopRevision, validOwnerStop} from './lane-availability.ts';
import {isLaneEffectivelyStopped} from './owner-stop-store.ts';
import {eventFactFingerprint, hasSystemFactsTable} from './system-facts.ts';

export interface AuditStopMeta {
  stopRevision: string | null;
  startedAt: string;
  projectId: string;
}

export function readProjectStopRow(
  store: Store,
  projectId: string,
): {exists: boolean; record: any; invalid: boolean} {
  if (!projectId) return {exists: false, record: null, invalid: false};
  let row: {data: string} | undefined;
  try {
    row = store.db.prepare('SELECT data FROM dispatcher_meta WHERE id = ?').get(projectStopKey(projectId)) as
      | {data: string}
      | undefined;
  } catch (err: any) {
    if (/no such table:\s*dispatcher_meta/i.test(String(err?.message || err))) {
      return {exists: false, record: null, invalid: false};
    }
    return {exists: true, record: null, invalid: true};
  }
  if (!row) return {exists: false, record: null, invalid: false};
  try {
    const parsed = JSON.parse(row.data);
    return {exists: true, record: parsed, invalid: !validOwnerStop(parsed)};
  } catch {
    return {exists: true, record: null, invalid: true};
  }
}

export function computeFallbackStopRevision(store: Store, c: Conversation): string | null {
  const effectiveProject = c.project || `personal:${c.id}`;
  const proj = readProjectStopRow(store, effectiveProject);
  if (proj.invalid) return null;
  const laneControl = c.released ? 'released' : c.status === 'paused_by_owner' ? 'paused' : 'open';
  const projectControl = proj.record?.stopped ? 'paused' : 'open';
  return computeStopRevision({
    laneId: c.id,
    projectId: effectiveProject,
    lane: c.ownerStop ?? null,
    project: proj.record ?? null,
    laneControl,
    projectControl,
  });
}

/**
 * Verifies whether a legacy G152 audit row (`stop_revision IS NULL`) can safely auto-wake its
 * parent task after migration (R3-P1-02, R5-P1-01).
 *
 * Checks lane & project Stop records, Stop audit history (`events` and `dispatcher_meta` `:audit:*`),
 * and the active task's `continuationAuth`. Fails closed whenever an intervening Stop/Resume occurred
 * OR freshness cannot be confirmed.
 */
export function verifyLegacyWakeFreshness(
  store: Store,
  chat: Conversation,
  activeTask: {continuationAuth?: {stopRevision?: string | null; revokedReason?: string}} | undefined,
  auditMeta: Pick<AuditStopMeta, 'startedAt' | 'projectId'>,
  currentStopRev: string | null,
): {ok: true} | {ok: false; reason: string} {
  if (!currentStopRev) {
    return {ok: false, reason: 'legacy_stop_state_unconfirmed'};
  }
  const auth = activeTask?.continuationAuth;
  if (auth?.revokedReason && ['stop', 'project_stop', 'owner_stop'].includes(auth.revokedReason)) {
    return {ok: false, reason: 'legacy_task_stop_revoked'};
  }
  if (auth?.stopRevision && auth.stopRevision !== currentStopRev) {
    return {ok: false, reason: 'legacy_task_stop_revision_changed'};
  }
  const auditStartMs = Date.parse(auditMeta.startedAt);
  if (!Number.isFinite(auditStartMs)) {
    return {ok: false, reason: 'legacy_invalid_started_at'};
  }

  let hasAnyStopHistory = false;

  // 1. Check lane OwnerStopRecord & lane owner_stop / status-pause events
  if (chat.ownerStop !== undefined && chat.ownerStop !== null) {
    hasAnyStopHistory = true;
    if (!validOwnerStop(chat.ownerStop) || chat.ownerStop.stopped) {
      return {ok: false, reason: 'legacy_lane_stop_active_or_invalid'};
    }
    const laneAtMs = Date.parse(chat.ownerStop.at);
    if (!Number.isFinite(laneAtMs) || laneAtMs >= auditStartMs) {
      return {ok: false, reason: 'legacy_lane_stop_after_audit'};
    }
  }
  try {
    const hasFacts = hasSystemFactsTable(store.db);
    const rawLaneEvents = (
      hasFacts
        ? store.db
            .prepare(
              `SELECT e.seq, e.type, e.title, e.created_at, e.body, sfc.source_fingerprint AS fact_fp
               FROM events e
               LEFT JOIN system_fact_classifications sfc
                 ON sfc.scope='operational' AND sfc.object_type='event'
                AND sfc.object_id=CAST(e.seq AS TEXT) AND sfc.version_or_seq=CAST(e.seq AS TEXT)
                AND sfc.fact_kind='event_kind' AND sfc.code='owner_pause_legacy'
               WHERE e.conversation_id = ?
                 AND (
                   e.type = 'owner_stop'
                   OR (e.type = 'status' AND (
                     json_extract(e.body, '$.code') = 'OWNER_PAUSE'
                     OR e.title LIKE '%Paused by owner%'
                     OR sfc.code = 'owner_pause_legacy'
                   ))
                 )`,
            )
            .all(chat.id)
        : store.db
            .prepare(
              `SELECT seq, type, title, created_at, body, NULL AS fact_fp FROM events
               WHERE conversation_id = ?
                 AND (type = 'owner_stop' OR (type = 'status' AND (
                   json_extract(body, '$.code') = 'OWNER_PAUSE'
                   OR title LIKE '%Paused by owner%'
                 )))`,
            )
            .all(chat.id)
    ) as Array<{seq: number; type: string; title: string; created_at: string; body: string; fact_fp: string | null}>;
    const laneEvents = rawLaneEvents.filter((ev) => {
      if (ev.type === 'owner_stop') return true;
      if (ev.title.includes('Paused by owner')) return true;
      try {
        if (JSON.parse(ev.body || '{}')?.code === 'OWNER_PAUSE') return true;
      } catch {}
      return (
        typeof ev.fact_fp === 'string' &&
        ev.fact_fp === eventFactFingerprint({seq: ev.seq, conversationId: chat.id, type: ev.type, title: ev.title, body: ev.body})
      );
    });
    if (laneEvents.length > 0) hasAnyStopHistory = true;
    for (const ev of laneEvents) {
      const createdMs = Date.parse(ev.created_at);
      if (!Number.isFinite(createdMs) || createdMs >= auditStartMs) {
        return {ok: false, reason: 'legacy_lane_stop_event_after_audit'};
      }
      if (ev.type === 'owner_stop') {
        try {
          const parsed = JSON.parse(ev.body) as {next?: {at?: string}};
          const nextAtMs = parsed?.next?.at ? Date.parse(parsed.next.at) : NaN;
          if (parsed?.next && (!Number.isFinite(nextAtMs) || nextAtMs >= auditStartMs)) {
            return {ok: false, reason: 'legacy_lane_stop_audit_after_audit'};
          }
        } catch {
          return {ok: false, reason: 'legacy_lane_stop_event_corrupt'};
        }
      }
    }
  } catch {
    return {ok: false, reason: 'legacy_lane_stop_events_unreadable'};
  }

  // 2. Check project OwnerStopRecord & project :audit:* history in dispatcher_meta
  const projectIds = new Set<string>();
  const effectiveProject = chat.project || `personal:${chat.id}`;
  if (effectiveProject) projectIds.add(effectiveProject);
  if (auditMeta.projectId && auditMeta.projectId !== effectiveProject) projectIds.add(auditMeta.projectId);

  for (const pid of projectIds) {
    const proj = readProjectStopRow(store, pid);
    if (proj.exists) {
      hasAnyStopHistory = true;
      if (proj.invalid || proj.record?.stopped) {
        return {ok: false, reason: 'legacy_project_stop_active_or_invalid'};
      }
      const projAtMs = Date.parse(proj.record.at);
      if (!Number.isFinite(projAtMs) || projAtMs >= auditStartMs) {
        return {ok: false, reason: 'legacy_project_stop_after_audit'};
      }
    }
    try {
      const escapedPrefix = `${projectStopKey(pid)}:audit:`.replace(/[\\%_]/g, '\\$&') + '%';
      const auditRows = store.db
        .prepare("SELECT data FROM dispatcher_meta WHERE id LIKE ? ESCAPE '\\'")
        .all(escapedPrefix) as Array<{data: string}>;
      if (auditRows.length > 0) hasAnyStopHistory = true;
      for (const row of auditRows) {
        let parsed: {next?: {at?: string}};
        try {
          parsed = JSON.parse(row.data);
        } catch {
          return {ok: false, reason: 'legacy_project_stop_audit_corrupt'};
        }
        const nextAtMs = parsed?.next?.at ? Date.parse(parsed.next.at) : NaN;
        if (!Number.isFinite(nextAtMs) || nextAtMs >= auditStartMs) {
          return {ok: false, reason: 'legacy_project_stop_audit_after_audit'};
        }
      }
    } catch (err: any) {
      if (!/no such table:\s*dispatcher_meta/i.test(String(err?.message || err))) {
        return {ok: false, reason: 'legacy_project_stop_audit_unreadable'};
      }
    }
  }

  // 3. Fail closed when Stop history exists on the lane/project and neither the legacy audit row
  //    nor the task's continuationAuth recorded a stopRevision baseline to prove ordering.
  if (hasAnyStopHistory && !auth?.stopRevision) {
    return {ok: false, reason: 'legacy_stop_history_unconfirmed'};
  }

  return {ok: true};
}

/**
 * Single SSOT Stop-freshness predicate shared by `SidecarAuditService` and `manual-self-continue`
 * admission/retirement (`R5-P1-01`). Ensures a queued `audit_resume` (even with `wake_state='delivered'`
 * or migrated from G152) can NEVER pass admission after an intervening lane or project Stop+Resume.
 */
export function isAuditWakeFreshAgainstStop(
  store: Store,
  chat: Conversation,
  activeTask: {continuationAuth?: {stopRevision?: string | null; revokedReason?: string}} | undefined,
  auditMeta: AuditStopMeta,
  currentStopRev: string | null = computeFallbackStopRevision(store, chat),
): {ok: true} | {ok: false; reason: string} {
  if (isLaneEffectivelyStopped(store.db, chat)) {
    return {ok: false, reason: 'stop_active'};
  }
  if (auditMeta.stopRevision !== null && auditMeta.stopRevision.startsWith('["owner-stop-v1",')) {
    if (!currentStopRev || currentStopRev !== auditMeta.stopRevision) {
      return {ok: false, reason: 'stop_revision_changed'};
    }
    return {ok: true};
  }
  return verifyLegacyWakeFreshness(store, chat, activeTask, auditMeta, currentStopRev);
}
