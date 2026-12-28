import type {Store} from '../store.ts';
import type {EntitySpec} from '../types.ts';
import {taskLimits, type TaskLimits} from '../task-limits.ts';
import type {Address, Work} from '../workspace-mail.ts';
import {parseWorkRow, parseWorkRows, type RawWorkRow} from './work-row.ts';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const address = (s: Pick<EntitySpec, 'project' | 'entity'>) => s.project + '/' + s.entity;
const norm = (s: string) => s.toLowerCase();
const terminal = (w: Work) => ['completed', 'cancelled'].includes(w.status);
const bad = (message: string, status = 409) => Object.assign(Error(message), {status});

export interface WorkUsage {
  depth: number;
  openTasks: number;
  createdLastMinute: number;
  dispatches: number;
  stages: number;
  repeated: number;
  failures: number;
}

export interface WorkExecutionView {
  state: string;
  reason: string;
  inputId: string | null;
  nativeTurnId: string | null;
  recipientStatus: string | null;
  profile: string | null;
  workStatus: Work['status'];
}

/** Pure read-only projections for WorkspaceMail directory, lookup, usage statistics, and execution view. Never writes to SQLite. */
export function readWorkDirectory(store: Store): Address[] {
  if (store.readInputs.active) {
    return store.readInputs.memo('work-directory', () =>
      store.readInputs.rows('workspace_entities').map((r) => JSON.parse(r.data as string)),
    );
  }
  return store.db
    .prepare('SELECT data FROM workspace_entities')
    .all()
    .map((r: any) => JSON.parse(r.data));
}

export function readWorkEntity(store: Store, id: string): Address {
  const row = store.db.prepare('SELECT data FROM workspace_entities WHERE id=?').get(id) as any;
  if (!row) throw bad('Recipient not found', 404);
  return JSON.parse(row.data);
}

export function resolveWorkAddress(store: Store, value: string, project?: string): Address {
  if (uuid.test(value)) return readWorkEntity(store, value);
  const name = value.includes('/') ? value : project ? project + '/' + value : value;
  const row = store.db.prepare('SELECT entity_id FROM workspace_aliases WHERE address=?').get(norm(name)) as any;
  if (!row) throw bad('Specify an existing project/entity address', 404);
  return readWorkEntity(store, row.entity_id);
}

export function formatWorkLabel(store: Store, id: string): string {
  return id === 'owner' || id.startsWith('chat:') ? 'Owner' : address(readWorkEntity(store, id));
}

export function readWorkReceipt(store: Store, from: string, key: string): Work | null {
  const row = store.db
    .prepare('SELECT status, data FROM workspace_work WHERE source=? AND intent_key=?')
    .get(from, key) as RawWorkRow | undefined;
  return row ? parseWorkRow(row) : null;
}

export function readWorkRow(store: Store, id: string): Work {
  const row = store.db.prepare('SELECT status, data FROM workspace_work WHERE id=?').get(id) as RawWorkRow | undefined;
  if (!row) throw bad('Work not found', 404);
  return parseWorkRow(row);
}

/** Relevant global recipient fences remain shared; terminal bodies are read
 * only when an exact input/task reference needs them. No status inference. */
export function readActiveWorks(store: Store): Work[] {
  return store.readInputs.memo('work-active', () =>
    parseWorkRows(
      store.db
        .prepare("SELECT status, data FROM workspace_work WHERE status NOT IN ('completed','cancelled') ORDER BY +rowid")
        .all() as unknown as RawWorkRow[],
    ),
  );
}

/** Active works bound to one conversation. Always returns a fresh array copy so callers
 * may append terminal provenance without mutating any shared read-scope Map.
 * Both read-scope and direct calls share the same indexed readActiveWorks() predicate. */
export function readActiveWorksForConversation(store: Store, conversationId: string): Work[] {
  if (store.readInputs.active) {
    const byConv = store.readInputs.once('work-active-by-conv', () => {
      const map = new Map<string, Work[]>();
      for (const work of readActiveWorks(store)) {
        if (!work.conversationId) continue;
        let list = map.get(work.conversationId);
        if (!list) {
          list = [];
          map.set(work.conversationId, list);
        }
        list.push(work);
      }
      return map;
    });
    return [...(byConv.get(conversationId) || [])];
  }
  return readActiveWorks(store).filter((work) => work.conversationId === conversationId);
}

/** Fresh direct SQL read of incoming uncertain/waiting_owner works for one conversation.
 * Used on write/admission paths; never memoized across ticks or requests. */
export function readBlockingIncomingWorks(store: Store, conversationId: string): Work[] {
  return parseWorkRows(
    store.db
      .prepare(
        "SELECT status, data FROM workspace_work WHERE status IN ('uncertain','waiting_owner') AND (NOT json_valid(data) OR json_extract(data,'$.conversationId')=?) ORDER BY rowid",
      )
      .all(conversationId) as unknown as RawWorkRow[],
  ).filter((w) => w.origin !== 'chat' && w.conversationId === conversationId && ['uncertain', 'waiting_owner'].includes(w.status));
}

export function readWork(store: Store, id: string): Work {
  if (store.readInputs.active) {
    const active = readActiveWorks(store).find((w) => w.id === id);
    if (active) return active;
    return store.readInputs.memo('work:' + id, () => readWorkRow(store, id));
  }
  return readWorkRow(store, id);
}

export function listWorks(store: Store, entityId?: string): Work[] {
  const rows = entityId
    ? store.db
        .prepare('SELECT status, data FROM workspace_work WHERE target=? OR source=? ORDER BY rowid')
        .all(entityId, entityId)
    : store.db.prepare('SELECT status, data FROM workspace_work ORDER BY rowid').all();
  return parseWorkRows(rows as unknown as RawWorkRow[]);
}

export function readWorkLimits(store: Store, w: Work): TaskLimits {
  return taskLimits((w.root === w.id ? w : readWork(store, w.root)).limits);
}

// Exact ECMAScript String.prototype.trim() whitespace + line-terminator code points (25 chars),
// kept in pure ASCII via SQLite char(...) so index DDL, SQL probes, and JS trim() agree 100%.
const SQLITE_JS_TRIM_CHARS =
  'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';

export const WORK_ROOT_INDEX_EXPR = `CASE WHEN json_valid(data) AND json_type(data,'$.root')='text' AND trim(json_extract(data,'$.root'),${SQLITE_JS_TRIM_CHARS})<>'' THEN json_extract(data,'$.root') END`;

export function readWorkUsage(store: Store, w: Work): WorkUsage {
  return readWorkUsageBatch(store, [w])[0];
}

/** One response's usage, in input order. Nothing is retained between calls. */
export function readWorkUsageBatch(store: Store, works: readonly Work[]): WorkUsage[] {
  if (!works.length) return [];
  const roots = new Map(
    works.map((w) => [w.root, {maxDepth: 0, openTasks: 0, createdLastMinute: 0, mailDispatches: 0, ownerDispatches: 0}]),
  );
  // Fail closed if any workspace_work record has invalid JSON or a missing/empty/non-string root.
  const corruptWork = store.db
    .prepare(`SELECT id FROM workspace_work WHERE (${WORK_ROOT_INDEX_EXPR}) IS NULL LIMIT 1`)
    .get() as {id: string} | undefined;
  if (corruptWork) {
    throw bad('Unreadable or incomplete workspace_work record; cannot verify task budget usage');
  }
  const rootsJson = JSON.stringify([...roots.keys()]);
  const matchedWorks = parseWorkRows(
    store.db
      .prepare(
        `SELECT status, data FROM workspace_work WHERE (${WORK_ROOT_INDEX_EXPR}) IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
      )
      .all(rootsJson) as unknown as RawWorkRow[],
  );
  for (const row of store.db
    .prepare(
      `SELECT (${WORK_ROOT_INDEX_EXPR}) AS root, count(*) AS n FROM workspace_attempts WHERE (${WORK_ROOT_INDEX_EXPR}) IN (SELECT value FROM json_each(?)) AND coalesce(CASE WHEN json_valid(data) THEN json_extract(data,'$.unstartedStopRelease') END, 0) != 1 GROUP BY (${WORK_ROOT_INDEX_EXPR})`,
    )
    .all(rootsJson) as any[]) {
    const usage = roots.get(String(row.root));
    if (usage) usage.mailDispatches += Number(row.n || 0);
  }
  // Indexed probe for workspace_attempts rows without a valid non-empty string root
  // (broken JSON, missing/null/empty/whitespace/non-string root): attribute via relational
  // work_id -> workspace_work.root, or fail closed if ownership cannot be proven.
  // Explicit valid non-empty string roots take priority and never enter this probe.
  const nullRootAttempts = store.db
    .prepare(`SELECT id, work_id FROM workspace_attempts WHERE (${WORK_ROOT_INDEX_EXPR}) IS NULL`)
    .all() as Array<{id: string; work_id: string}>;
  if (nullRootAttempts.length) {
    const workById = new Map<string, string>();
    for (const w of matchedWorks) workById.set(w.id, w.root);
    const lookupWork = store.db.prepare('SELECT data FROM workspace_work WHERE id=?');
    for (const attempt of nullRootAttempts) {
      let ownerRoot = workById.get(attempt.work_id);
      if (ownerRoot === undefined) {
        const wRow = lookupWork.get(attempt.work_id) as {data: string} | undefined;
        if (!wRow) {
          throw bad('Unreadable workspace_attempts record without a verified work item; admission paused');
        }
        let parsed: any;
        try {
          parsed = JSON.parse(wRow.data);
        } catch {
          throw bad('Unreadable work record for corrupted attempt; admission paused');
        }
        if (typeof parsed?.root !== 'string' || !parsed.root.trim()) {
          throw bad('Could not resolve task chain for corrupted attempt; admission paused');
        }
        const resolvedRoot: string = parsed.root;
        ownerRoot = resolvedRoot;
        workById.set(attempt.work_id, resolvedRoot);
      }
      const usage = roots.get(ownerRoot);
      if (usage) usage.mailDispatches++;
    }
  }
  // Use one strict rolling-minute boundary for this synchronous response.
  const since = Date.now() - 60000;
  for (const work of matchedWorks) {
    const usage = roots.get(work.root);
    if (!usage) continue;
    if (typeof work.depth === 'number' && Number.isFinite(work.depth) && work.depth > usage.maxDepth) {
      usage.maxDepth = work.depth;
    }
    if (work.kind === 'task' && !terminal(work)) usage.openTasks++;
    if (work.kind !== 'reply' && work.createdAt > since) usage.createdLastMinute++;
    usage.ownerDispatches += work.taskDisposition?.dispatches || 0;
  }
  return works.map((w) => {
    const usage = roots.get(w.root)!;
    return {
      depth: usage.maxDepth,
      openTasks: usage.openTasks,
      createdLastMinute: usage.createdLastMinute,
      dispatches: usage.mailDispatches + usage.ownerDispatches,
      stages: (w.stages || []).length,
      repeated: w.progressGuard?.repeated || 0,
      failures: w.progressGuard?.failures || 0,
    };
  });
}

export function readWorkChildren(store: Store, id: string): Work[] {
  return parseWorkRows(
    store.db
      .prepare('SELECT status, data FROM workspace_work WHERE parent=? ORDER BY rowid')
      .all(id) as unknown as RawWorkRow[],
  );
}

export function readWorkExecution(store: Store, w: Work): WorkExecutionView {
  const m = w.messageId ? store.message(w.messageId) : undefined;
  let c;
  try {
    c = w.conversationId ? store.get(w.conversationId) : undefined;
  } catch (error: any) {
    if (error.status !== 404) throw error;
    return {
      state: terminal(w) ? 'finished' : 'unknown',
      reason: 'Recipient chat is unavailable',
      inputId: m?.id || null,
      nativeTurnId: m?.nativeTurnId || null,
      recipientStatus: null,
      profile: null,
      workStatus: w.status,
    };
  }
  const run = c?.currentExecution;
  let state = 'queued',
    reason = 'Waiting for delivery';
  if (terminal(w)) {
    state = 'finished';
    reason = w.reason;
  } else if (w.status === 'uncertain') {
    state = 'unknown';
    reason = w.reason;
  } else if (
    m &&
    run?.phase === 'running' &&
    run.inputId === m.id &&
    run.turnId === m.nativeTurnId &&
    run.nativeSessionId === c?.nativeId &&
    run.startStatus === 'known' &&
    ['sending', 'accepted'].includes(m.status)
  ) {
    state = 'started';
    reason = 'Native turn started';
  } else if (m && ['sending', 'accepted'].includes(m.status)) {
    state = 'dispatching';
    reason = 'Sent; native turn start is not yet confirmed';
  } else if (
    w.status === 'waiting_owner' ||
    (m?.status === 'queued' &&
      c &&
      [
        'waiting_quota',
        'retry_wait',
        'paused_by_owner',
        'waiting_owner',
        'failed',
        'reconciling',
      ].includes(c.status))
  ) {
    state = 'blocked';
    reason = c?.error || w.reason || 'Recipient is waiting for admission';
  } else if (m?.status === 'queued') reason = 'Message is queued for recipient';
  else if (m?.status === 'completed') {
    state = 'finished';
    reason = w.reason;
  }
  return {
    state,
    reason,
    inputId: m?.id || null,
    nativeTurnId: m?.nativeTurnId || null,
    recipientStatus: c?.status || null,
    profile: c?.profile || null,
    workStatus: w.status,
  };
}

export function readCurrentWork(store: Store, conversationId: string): Work | undefined {
  const activeMsgIds = store.sendingOrAcceptedMessageIds(conversationId);
  if (!activeMsgIds.length) return undefined;
  const activeSet = new Set(activeMsgIds);
  for (const w of readActiveWorksForConversation(store, conversationId)) {
    if (w.origin !== 'chat' && w.messageId && activeSet.has(w.messageId)) return w;
  }
  const placeholders = activeMsgIds.map(() => '?').join(',');
  const row = store.db
    .prepare(
      `SELECT status, data FROM workspace_work
       WHERE json_extract(data,'$.conversationId')=?
         AND coalesce(json_extract(data,'$.origin'),'')<>'chat'
         AND json_extract(data,'$.messageId') IN (${placeholders})
       ORDER BY rowid
       LIMIT 1`,
    )
    .get(conversationId, ...activeMsgIds) as RawWorkRow | undefined;
  return row ? parseWorkRow(row) : undefined;
}
