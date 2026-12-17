import type {Store} from './store.ts';
import type {Conversation, WaitingLanes, WaitFor} from './types.ts';
import type {WorkState} from './workspace-mail.ts';
import type {LaneDelegation, LaneRunOrigin, LaneWaitingPeer} from './lane-view.ts';

const states = new Set<WorkState>(['queued', 'dispatched', 'running', 'waiting_children', 'waiting_owner', 'completed', 'cancelled', 'uncertain']);
const MAX_LANES = 100;
type Input = {id: string; conversationId: string; workId: string | null; taskId: string | null; status: string};
type Parent = {id: string; origin: string | null; conversationId: string | null; messageId: string | null; status: string};
type ActiveChildRow = {
  workId: string;
  entityId: string;
  conversationId: string | null;
  messageId: string | null;
  status: WorkState;
  reason: string | null;
  project: string | null;
  entity: string | null;
};

// Only execution inputs establish the current task. Model-free colleague results
// can be newer than the parent's final, but never replace its execution binding.
function currentInput(store: Store, conversationId: string): Input | undefined {
  return store.db.prepare(`SELECT id, conversation_id AS conversationId,
    json_extract(data,'$.workId') AS workId, json_extract(data,'$.taskId') AS taskId,
    json_extract(data,'$.status') AS status FROM message_journal
    WHERE conversation_id=? AND json_extract(data,'$.role') IN ('user','system')
      AND coalesce(json_extract(data,'$.purpose'),'')<>'workspace_result'
      AND json_extract(data,'$.status') IN ('sending','accepted','completed','interrupted','failed')
    ORDER BY CASE WHEN json_extract(data,'$.status') IN ('sending','accepted') THEN 0 ELSE 1 END, rowid DESC LIMIT 1`)
    .get(conversationId) as Input | undefined;
}

/** Shared read-only recipient resolution for both waitingLanes and laneDelegation. */
function resolveWaitingPeer(store: Store, row: ActiveChildRow): {
  conversationId: string | null;
  executionStatus: string | null;
  waitFor?: WaitFor;
  reason: string;
} {
  let executionStatus: string | null = null;
  let verifiedConversationId: string | null = null;
  let waitFor: WaitFor | undefined;
  if (row.conversationId && row.project && row.entity) {
    const recipient = store.db.prepare(`SELECT json_extract(data,'$.project') AS project,
      json_extract(data,'$.entity') AS entity, json_extract(data,'$.entityId') AS entityId,
      json_extract(data,'$.status') AS status FROM conversations WHERE id=?`).get(row.conversationId) as
      {project: string; entity: string; entityId: string | null; status: string} | undefined;
    const matchesRecipient = !!recipient && recipient.project === row.project &&
      (recipient.entityId ? recipient.entityId.toLowerCase() === row.entityId.toLowerCase() : recipient.entity === row.entity);
    if (matchesRecipient) {
      verifiedConversationId = row.conversationId;
      if (row.messageId) {
        const actual = currentInput(store, row.conversationId);
        if (actual?.id === row.messageId && actual.workId === row.workId &&
            (recipient.status !== 'running' || ['sending', 'accepted'].includes(actual.status))) {
          executionStatus = recipient.status;
        } else if (row.status === 'dispatched' && ['waiting_quota', 'retry_wait', 'paused_by_owner'].includes(recipient.status)) {
          const queuedRow = store.db.prepare(`SELECT json_extract(data,'$.workId') AS workId, json_extract(data,'$.status') AS status
            FROM message_journal WHERE id=? AND conversation_id=?`)
            .get(row.messageId, row.conversationId) as {workId: string | null; status: string | null} | undefined;
          if (queuedRow?.workId === row.workId && queuedRow.status === 'queued') {
            executionStatus = recipient.status;
          }
        }
        if (row.status === 'waiting_owner' && executionStatus && ['completed', 'idle', 'waiting_owner'].includes(executionStatus)) {
          // Reuse the committed report's existing input/turn/settings/final fence directly
          // (delegated child lanes suppress duplicate ownerAction on themselves while preserving
          // proven waitFor metadata for their parent's waitingLanes view).
          waitFor = store.ownerAttention.verifiedReportWaitFor(store.get(row.conversationId), row.workId);
        }
      }
    }
  }
  const rawReason = typeof row.reason === 'string' ? row.reason : '';
  return {
    conversationId: verifiedConversationId,
    executionStatus,
    ...(waitFor ? {waitFor} : {}),
    reason: rawReason.length > 512 ? rawReason.slice(0, 511) + '…' : rawReason,
  };
}

function activeChildCounts(store: Store, parentId: string): {completedCount: number; unknownCount: number} {
  const counts = store.db.prepare(`SELECT
    coalesce(sum(CASE WHEN status='completed' THEN 1 ELSE 0 END), 0) AS completedCount,
    coalesce(sum(CASE WHEN status='uncertain' THEN 1 ELSE 0 END), 0) AS unknownCount
    FROM workspace_work WHERE parent=?`).get(parentId) as {completedCount: number; unknownCount: number} | undefined;
  return {
    completedCount: Number(counts?.completedCount || 0),
    unknownCount: Number(counts?.unknownCount || 0),
  };
}

/** A bounded, read-only projection. Undefined means the current wait is unproven. */
export function waitingLanes(store: Store, c: Conversation): WaitingLanes | undefined {
  const input = currentInput(store, c.id);
  const parentId = input?.workId || (input?.taskId === c.activeTaskId ? input?.taskId : undefined);
  if (!input || !parentId) return;
  const parent = store.db.prepare(`SELECT id, json_extract(data,'$.origin') AS origin,
    json_extract(data,'$.conversationId') AS conversationId, json_extract(data,'$.messageId') AS messageId,
    status FROM workspace_work WHERE id=?`).get(parentId) as Parent | undefined;
  if (!parent || !['waiting_children', 'running'].includes(parent.status) || parent.conversationId !== c.id || parent.messageId !== input.id ||
      (parent.origin === 'chat' ? input.workId || c.activeTaskId !== parent.id : input.workId !== parent.id)) return;

  const rows = store.db.prepare(`SELECT w.id AS workId, json_extract(w.data,'$.to') AS entityId,
    json_extract(w.data,'$.conversationId') AS conversationId, json_extract(w.data,'$.messageId') AS messageId,
    w.status AS status, json_extract(w.data,'$.reason') AS reason,
    json_extract(e.data,'$.project') AS project, json_extract(e.data,'$.entity') AS entity
    FROM workspace_work w LEFT JOIN workspace_entities e ON e.id=json_extract(w.data,'$.to')
    WHERE w.parent=?
      AND w.status NOT IN ('completed','cancelled')
      AND (w.status <> 'queued'
           OR json_extract(w.data,'$.autoDispatch') IS NOT NULL)
    ORDER BY w.rowid LIMIT ?`).all(parent.id, MAX_LANES + 1) as ActiveChildRow[];
  if (rows.length > MAX_LANES || rows.some(row => !states.has(row.status) || !row.entityId)) return;
  if (parent.status === 'running' && rows.length === 0) return;
  const lanes = rows.map(row => {
    const peer = resolveWaitingPeer(store, row);
    return {
      workId: row.workId,
      entityId: row.entityId,
      project: row.project || '',
      entity: row.entity || '',
      conversationId: peer.conversationId,
      status: row.status,
      reason: peer.reason,
      executionStatus: peer.executionStatus,
      ...(peer.waitFor ? {waitFor: peer.waitFor} : {}),
    };
  });
  const {completedCount, unknownCount} = activeChildCounts(store, parent.id);
  const activeCount = lanes.length;
  return {taskId: parent.id, summary: {completedCount, activeCount, totalCount: completedCount + activeCount, unknownCount}, lanes};
}

/** Read-only delegation context for LaneView: who started the current work
 * (owner vs colleague) and which active delegated peers this lane awaits.
 * Never grants action authority or changes admission/Stop guards. */
export function laneDelegation(
  store: Store,
  c: Conversation,
  catalog?: {
    projects?: ReadonlyArray<{id: string; name?: string}>;
    entities?: ReadonlyArray<{project: string; entity: string}>;
  },
): LaneDelegation | undefined {
  const projectNames = new Map((catalog?.projects || []).map((p) => [p.id, p.name?.trim() || p.id]));
  const entityCounts = new Map<string, number>();
  for (const e of catalog?.entities || []) {
    const k = (e.entity || '').toLowerCase();
    if (k) entityCounts.set(k, (entityCounts.get(k) || 0) + 1);
  }
  try {
    const input = currentInput(store, c.id);
    let runOrigin: LaneRunOrigin | undefined;

    if (input?.workId) {
      const work = store.db.prepare(`SELECT w.id, json_extract(w.data,'$.from') AS fromId,
        json_extract(w.data,'$.parent') AS parentId, json_extract(w.data,'$.root') AS rootId,
        json_extract(w.data,'$.depth') AS depth, w.status AS status,
        json_extract(w.data,'$.manualActivation.ownerConversationId') AS ownerConvId
        FROM workspace_work w WHERE w.id=?`).get(input.workId) as {
          id: string; fromId: string | null; parentId: string | null; rootId: string | null;
          depth: number | null; status: string | null; ownerConvId: string | null;
        } | undefined;
      const activeIncoming = !!work && (
        (c.status === 'running' && ['sending', 'accepted'].includes(input.status)) ||
        ['queued', 'dispatched', 'running', 'waiting_children', 'waiting_owner', 'uncertain'].includes(work.status || '')
      );
      if (activeIncoming && work) {
        if (work.fromId === 'owner') {
          runOrigin = {kind: 'owner', depth: Number(work.depth ?? 0), workId: work.id};
        } else {
          const sender = work.fromId ? store.db.prepare(`SELECT json_extract(data,'$.entity') AS entity,
            json_extract(data,'$.project') AS project FROM workspace_entities WHERE id=?`).get(work.fromId) as
            {entity: string | null; project: string | null} | undefined : undefined;
          const parentRow = work.parentId ? store.db.prepare(`SELECT json_extract(data,'$.conversationId') AS conversationId
            FROM workspace_work WHERE id=?`).get(work.parentId) as {conversationId: string | null} | undefined : undefined;
          const rootRow = work.rootId && !work.ownerConvId ? store.db.prepare(`SELECT json_extract(data,'$.conversationId') AS conversationId
            FROM workspace_work WHERE id=?`).get(work.rootId) as {conversationId: string | null} | undefined : undefined;
          let verifiedFromConversationId: string | null = null;
          if (parentRow?.conversationId) {
            if (sender?.project && sender?.entity) {
              const parentConv = store.db.prepare(`SELECT json_extract(data,'$.project') AS project,
                json_extract(data,'$.entity') AS entity, json_extract(data,'$.entityId') AS entityId
                FROM conversations WHERE id=?`).get(parentRow.conversationId) as
                {project: string; entity: string; entityId: string | null} | undefined;
              if (parentConv && parentConv.project === sender.project &&
                  (parentConv.entityId && work.fromId ? parentConv.entityId.toLowerCase() === work.fromId.toLowerCase() : parentConv.entity === sender.entity)) {
                verifiedFromConversationId = parentRow.conversationId;
              }
            } else if (work.fromId && work.fromId === 'chat:' + parentRow.conversationId) {
              if (store.db.prepare(`SELECT id FROM conversations WHERE id=?`).get(parentRow.conversationId)) {
                verifiedFromConversationId = parentRow.conversationId;
              }
            }
          }
          const fromEntity = sender?.entity || (work.fromId && !work.fromId.startsWith('chat:') ? work.fromId : undefined);
          runOrigin = {
            kind: 'colleague',
            depth: Number(work.depth ?? 1),
            workId: work.id,
            ...(fromEntity ? {fromEntity} : {}),
            ...(sender?.project ? {fromProject: sender.project} : {}),
            fromConversationId: verifiedFromConversationId,
            rootConversationId: work.ownerConvId || rootRow?.conversationId || null,
          };
        }
      }
    } else if (c.status === 'running' && input && ['sending', 'accepted'].includes(input.status)) {
      runOrigin = {kind: 'owner', depth: 0, ...(c.activeTaskId ? {workId: c.activeTaskId} : {})};
    }

    let waitingOn: LaneDelegation['waitingOn'];
    const parentId = input?.workId || (input?.taskId === c.activeTaskId ? input?.taskId : c.activeTaskId);
    if (parentId) {
      const parent = store.db.prepare(`SELECT id, json_extract(data,'$.origin') AS origin,
        json_extract(data,'$.conversationId') AS conversationId, status
        FROM workspace_work WHERE id=?`).get(parentId) as {
          id: string; origin: string | null; conversationId: string | null; status: string | null;
        } | undefined;
      if (parent && parent.conversationId === c.id && !['completed', 'cancelled'].includes(parent.status || '') &&
          (parent.origin === 'chat' ? c.activeTaskId === parent.id : input?.workId === parent.id)) {
        const activeRows = store.db.prepare(`SELECT w.id AS workId, json_extract(w.data,'$.to') AS entityId,
          json_extract(w.data,'$.conversationId') AS conversationId, json_extract(w.data,'$.messageId') AS messageId,
          w.status AS status, json_extract(w.data,'$.reason') AS reason,
          json_extract(e.data,'$.project') AS project, json_extract(e.data,'$.entity') AS entity
          FROM workspace_work w LEFT JOIN workspace_entities e ON e.id=json_extract(w.data,'$.to')
          WHERE w.parent=?
            AND w.status NOT IN ('completed','cancelled')
            AND (w.status <> 'queued'
                 OR json_extract(w.data,'$.manualActivation') IS NOT NULL)
          ORDER BY w.rowid LIMIT ?`).all(parent.id, MAX_LANES + 1) as ActiveChildRow[];
        if (activeRows.length > 0 && activeRows.length <= MAX_LANES &&
            activeRows.every(row => states.has(row.status) && !!row.entityId)) {
          const lanes: LaneWaitingPeer[] = activeRows.map(row => {
            const peer = resolveWaitingPeer(store, row);
            const resolvedProjectName = row.project ? projectNames.get(row.project)?.trim() : undefined;
            const isDupEntity = !!(row.entity && (entityCounts.get(row.entity.toLowerCase()) || 0) > 1);
            return {
              workId: row.workId,
              entityId: row.entityId,
              project: row.project || '',
              ...(resolvedProjectName ? {projectName: resolvedProjectName} : {}),
              ...(isDupEntity ? {duplicateEntity: true} : {}),
              entity: row.entity || '',
              conversationId: peer.conversationId,
              status: row.status as LaneWaitingPeer['status'],
              reason: peer.reason,
              executionStatus: peer.executionStatus,
              ...(peer.waitFor ? {waitFor: peer.waitFor} : {}),
            };
          });
          const {completedCount: completed, unknownCount: unknown} = activeChildCounts(store, parent.id);
          waitingOn = {taskId: parent.id, completed, active: lanes.length, total: completed + lanes.length, unknown, lanes};
        }
      }
    }

    if (!runOrigin && !waitingOn) return undefined;
    return {
      ...(runOrigin ? {runOrigin} : {}),
      ...(waitingOn ? {waitingOn} : {}),
    };
  } catch {
    return undefined;
  }
}
