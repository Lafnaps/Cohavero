import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { nativeFile } from "./native-history.ts";
import { completedWorkspaceProgress, workspaceProgressType } from './public-progress.ts';
import { workspaceDatabase, type Config } from "./config.ts";
import {historyVersionsTable} from './harness-history/shared-content.ts';
import {hasSystemFactsTable, messageFactFingerprint, resolveMessageOriginCode} from './system-facts.ts';
import {withReadDb, type ReadDbSource} from './read-only-db.ts';

const contextUdfRegistered = new WeakSet<DatabaseSync>();

// A bounded, read-only index of public message identity and turn boundaries.
// Absence from a partial transcript is NEVER evidence of a different author.
type TurnScope = { parentTurnId?: string; nativeParentTurnId?: string; progressScopeConflict?: boolean };
type Index = { stamp: number; size: number; ino: number; birth: number; offset: number; partial: boolean; messages: Map<string, any>; tasks: Map<string, any>; turns: Map<string, TurnScope> };
const indexes = new Map<string, Index>();
const discoveries = new Map<string, { until: number; files: { file: string; author: string }[] }>();
const replies = new Map<string, { until: number; promise: Promise<any> }>();

export function chatMessageState(cfg: Config, chat: string, message: string, dbSource?: ReadDbSource) {
  if (!/^[\w-]{8,100}$/.test(message)) throw Error("Invalid message ID");
  return withReadDb(workspaceDatabase(cfg), (db) => {
    // 113-P2-01: Confirm both direct owner inputs (`role='user'`) and closing owner-task
    // service inputs (`role='system'`, no `workId`/`purpose`, non-empty `taskId`) within the
    // same chat so task-result companion linking works even when the closing input fell outside
    // the 120-message window.
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_journal'").get()
      ? "message_journal"
      : "messages";
    const row = db
      .prepare(
        `SELECT id,json_extract(data,'$.status') AS status,json_extract(data,'$.nativeTurnId') AS nativeTurnId
         FROM ${table}
         WHERE conversation_id=? AND id=?
           AND (
             json_extract(data,'$.role')='user'
             OR (
               json_extract(data,'$.role')='system'
               AND coalesce(json_extract(data,'$.workId'),'')=''
               AND coalesce(json_extract(data,'$.purpose'),'')=''
               AND coalesce(trim(json_extract(data,'$.taskId')),'')<>''
             )
           )`,
      )
      .get(chat, message);
    return { message: row || null };
  }, dbSource);
}

const identity = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,100}$/.test(value);

type TaskStart = {
  startedAt: string;
  startSource: 'native_task_started_at' | 'native_task_started_event';
  precision: 'seconds' | 'milliseconds';
};
const unavailableStart = { startedAt: null, startSource: null, precision: null };
const earliestStart = Date.UTC(2020, 0, 1);

function eventTime(value: unknown): number | undefined {
  // Native timestamps are UTC ISO, never local dates or numeric coercions.
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return;
  const ms = Date.parse(value), canonical = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, fraction) => '.' + (fraction || '').padEnd(3, '0') + 'Z');
  if (Number.isFinite(ms) && new Date(ms).toISOString() === canonical) return ms;
}

function sameStart(a: TaskStart, b: TaskStart) {
  const x = Date.parse(a.startedAt), y = Date.parse(b.startedAt);
  return a.precision === 'seconds' || b.precision === 'seconds' ? Math.floor(x / 1000) === Math.floor(y / 1000) : x === y;
}

function primaryTaskStart(row: any, session: string): { start?: TaskStart; conflict?: boolean } {
  const p = row.payload, a = p.turn_attribution;
  const roots = [p.root_turn_id, a?.root_turn_id].filter(v => v != null);
  // File binding alone does not prove a root turn: copied/child events must
  // not become primary execution timing. Incomplete old forms stay unknown.
  if (roots.some(v => !identity(v) || v !== p.turn_id)
    || a != null && (a.turn_id !== p.turn_id || a.parent_turn_id != null)
    || p.thread_id != null && p.thread_id !== session) return { conflict: true };
  if (!roots.length) return {};
  const now = Date.now(), event = eventTime(row.timestamp);
  const valid = (ms: number) => ms >= earliestStart && ms <= now;
  if (p.started_at === undefined) {
    return event !== undefined && valid(event) ? { start: { startedAt: new Date(event).toISOString(), startSource: 'native_task_started_event', precision: 'milliseconds' } } : {};
  }
  // Explicit null/invalid seconds do not masquerade as event precision.
  // An incomplete repeated event also cannot erase an earlier proven start.
  if (!Number.isSafeInteger(p.started_at) || !valid(p.started_at * 1000)) return {};
  if (event !== undefined && (!valid(event) || Math.floor(event / 1000) !== p.started_at)) return { conflict: true };
  return { start: { startedAt: new Date(p.started_at * 1000).toISOString(), startSource: 'native_task_started_at', precision: 'seconds' } };
}

// Native turn attribution is per turn: a reused child thread can later work on
// a different owner request. A thread's spawn time/path cannot establish scope.
function indexTurnScope(row: any, index: Pick<Index, "messages" | "tasks"> & Partial<Pick<Index, "turns">>) {
  const p = row.payload;
  if (!(row.type === "turn_context" || row.type === "event_msg" && p?.type === "task_started") || !identity(p?.turn_id)) return;
  const a = p.turn_attribution;
  const candidates = [p.root_turn_id, a?.root_turn_id].filter(v => v !== undefined && v !== null);
  let conflict = candidates.some(v => !identity(v)) || new Set(candidates).size > 1;
  if (a && (!identity(a.turn_id) || a.turn_id !== p.turn_id || a.parent_turn_id != null && !identity(a.parent_turn_id))) conflict = true;
  const parentTurnId = candidates.find(identity), nativeParentTurnId = identity(a?.parent_turn_id) ? a.parent_turn_id : undefined;
  // A copied parent turn_context can occur after a fork's birth timestamp.
  if (parentTurnId === p.turn_id) {
    if (index.turns?.has(p.turn_id)) index.turns.set(p.turn_id, { progressScopeConflict: true });
    return;
  }
  if (!parentTurnId && !conflict) return;
  const turns = index.turns ||= new Map(), previous = turns.get(p.turn_id);
  conflict ||= !!previous?.progressScopeConflict || !!(previous?.parentTurnId && parentTurnId && previous.parentTurnId !== parentTurnId)
    || !!(previous?.nativeParentTurnId && nativeParentTurnId && previous.nativeParentTurnId !== nativeParentTurnId);
  turns.set(p.turn_id, conflict ? { progressScopeConflict: true } : {
    parentTurnId: parentTurnId || previous?.parentTurnId,
    nativeParentTurnId: nativeParentTurnId || previous?.nativeParentTurnId,
  });
}

export function indexContextRow(row: any, index: Pick<Index, "messages" | "tasks"> & Partial<Pick<Index, "turns">>, author: string, kind: string, root: string, primaryStartAllowed = true) {
  const p = row.payload;
  if (kind === "child") indexTurnScope(row, index);
  if (row.type === "event_msg" && p?.type === "item_completed" && p.item?.type === "AgentMessage") {
    if (p.thread_id !== root) return;
    index.messages.set("native-" + p.item.id, { author, kind, turnId: p.turn_id || "", phase: p.item.phase });
  }
  if (row.type === "response_item" && p?.type === "message" && p.role === "assistant" && p.id) {
    const id = "native-" + p.id;
    const turnId = p.internal_chat_message_metadata_passthrough?.turn_id;
    // Forked histories can restamp copied response_items after child creation.
    // A child response without an independently attributed child turn is not
    // evidence of child authorship; item_completed has an explicit thread ID.
    if (kind === "child" && (!identity(turnId) || !index.turns?.has(turnId))) return;
    if (!index.messages.has(id)) index.messages.set(id, { author, kind, phase: p.phase, ...(identity(turnId) ? { turnId } : {}) });
  }
  if (kind === "primary" && row.type === "event_msg" && p?.type === "task_started" && identity(p.turn_id)) {
    const previous = index.tasks.get(p.turn_id);
    const evidence = primaryStartAllowed ? primaryTaskStart(row, root) : {};
    const startConflict = !!previous?.startConflict || !!evidence.conflict
      || !!(previous?.start && evidence.start && !sameStart(previous.start, evidence.start));
    const start = startConflict ? undefined : previous?.start?.precision === 'seconds' ? previous.start : evidence.start || previous?.start;
    index.tasks.set(p.turn_id, { id: p.turn_id, createdAt: row.timestamp, start, startConflict });
  }
}

async function readIndex(file: string, author: string, kind: string, root: string, budget?: { remaining: number }) {
  const fd = await fs.promises.open(file, "r");
  try {
    const st = await fd.stat();
    // Charge even cache hits: the same bounded lookup must stay valid cold.
    // Tail reads across children never exceed the old eight * 8 MiB ceiling.
    if (budget) {
      const cost = Math.min(st.size, 8 * 1024 * 1024);
      if (cost > budget.remaining) throw Object.assign(Error('Context read budget'), { code: 'CONTEXT_BUDGET' });
      budget.remaining -= cost;
    }
    let ix = indexes.get(file);
    if (ix && st.size === ix.size && st.mtimeMs === ix.stamp && st.ino === ix.ino && st.birthtimeMs === ix.birth) return ix;
    if (!ix || st.size < ix.size || st.ino !== ix.ino || st.birthtimeMs !== ix.birth || (st.size === ix.size && st.mtimeMs !== ix.stamp))
      ix = { size: 0, stamp: 0, ino: st.ino, birth: st.birthtimeMs, offset: 0, partial: false, messages: new Map(), tasks: new Map(), turns: new Map() };
    const header = Buffer.alloc(Math.min(st.size, 65536)); await fd.read(header, 0, header.length, 0);
    const nl = header.indexOf(10); if (nl < 0) throw Error("Incomplete session header");
    const meta = JSON.parse(header.subarray(0, nl).toString("utf8")).payload;
    if (kind === "primary" ? meta?.id !== root : meta?.source?.subagent?.thread_spawn?.parent_thread_id !== root) throw Error("Session binding changed");
    const start = Math.max(ix.offset, st.size - 8 * 1024 * 1024);
    const bytes = Buffer.alloc(st.size - start);
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, start);
    const last = bytes.lastIndexOf(10, bytesRead - 1);
    if (last >= 0) {
      let begin = 0;
      if (start > ix.offset) { begin = bytes.indexOf(10) + 1; ix.partial = true; }
      const text = bytes.subarray(begin, last).toString("utf8");
      let childBirthMs: number | undefined;
      // Keep the same decoded lines without retaining an array for the whole tail.
      for (let lineStart = 0; lineStart <= text.length;) {
        const newline = text.indexOf("\n", lineStart);
        const line = text.slice(lineStart, newline < 0 ? text.length : newline);
        lineStart = newline < 0 ? text.length + 1 : newline + 1;
        // Ignore oversized tool output without parsing its contents.
        if (line.length > 256000) {ix.partial=true;continue;}
        if (!line.includes('"event_msg"') && !line.includes('"response_item"') && !line.includes('"turn_context"')) continue;
        try {
          const row = JSON.parse(line);
          // Forks include copied parent messages. Only the child's own lifetime
          // and explicit thread ID can establish a child author's identity.
          // Initialize lazily: malformed timestamps must retain the per-row catch.
          if (kind === "child" && (!meta.timestamp || !row.timestamp || Date.parse(row.timestamp) < (childBirthMs ??= Date.parse(meta.timestamp)))) continue;
          indexContextRow(row, ix, author, kind, meta.id, !meta.source?.subagent && !meta.forked_from_id);
        } catch { /* incomplete record */ }
      }
      ix.offset = start + last + 1;
    }
    ix.size = st.size; ix.stamp = st.mtimeMs;
    for (const map of [ix.messages, ix.tasks, ix.turns]) while (map.size > 4000) { map.delete(map.keys().next().value!); ix.partial = true; }
    indexes.delete(file); indexes.set(file, ix);
    while (indexes.size > 24) indexes.delete(indexes.keys().next().value!);
    return ix;
  } finally { await fd.close(); }
}

async function childFiles(profile: string, rootId: string) {
  const key = profile + ":" + rootId;
  const cached = discoveries.get(key);
  if (cached && cached.until > Date.now()) return cached.files;
  const candidates: string[] = [];
  // Standard Codex YYYY/MM/DD layout, newest first, no junction traversal.
  async function walk(dir: string, depth: number) {
    if (candidates.length >= 128 || depth > 3) return;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const e of entries.sort((a, b) => b.name.localeCompare(a.name))) {
      if (candidates.length >= 128) break;
      if (e.isDirectory()) await walk(path.join(dir, e.name), depth + 1);
      else if (e.isFile() && e.name.endsWith(".jsonl")) candidates.push(path.join(dir, e.name));
    }
  }
  await walk(path.join(profile, "sessions"), 0);
  const files: { file: string; author: string }[] = [];
  for (const file of candidates) {
    const fd = await fs.promises.open(file, "r");
    try {
      const bytes = Buffer.alloc(65536), { bytesRead } = await fd.read(bytes, 0, bytes.length, 0), end = bytes.indexOf(10);
      if (end < 0 || end >= bytesRead) continue;
      const row = JSON.parse(bytes.subarray(0, end).toString("utf8"));
      const spawn = row.payload?.source?.subagent?.thread_spawn;
      if (row.type === "session_meta" && spawn?.parent_thread_id === rootId)
        files.push({ file, author: spawn.agent_path || spawn.agent_nickname || "Subagent" });
    } catch { /* a partial/unavailable header cannot confirm ownership */ }
    finally { await fd.close(); }
  }
  discoveries.set(key, { until: Date.now() + 60000, files });
  while (discoveries.size > 24) discoveries.delete(discoveries.keys().next().value!);
  return files;
}

export function readContextPrompts(db: DatabaseSync, id: string): any[] {
  const fields=['role','status','kind','taskId','workId','nativeTurnId','parentTurnId','authorKind','purpose','sender','completionPending','progressScopeConflict','recipient','deliveryMode','updateResumeRequest','taskDispatch','selfContinue'];
  if (!contextUdfRegistered.has(db)) {
    db.function('owner_continuation', {deterministic:true,varargs:true}, (...values:any[]) => {
      const row: any = Object.fromEntries(['id','conversationId','factCode','factFingerprint',...fields].map((field,i)=>[field,values[i]]));
      if (typeof row.factFingerprint === 'string' && row.factFingerprint.length === 64 && row.factFingerprint !== messageFactFingerprint(row)) {
        row.factCode = null;
      }
      return Number(completedWorkspaceProgress(row) && workspaceProgressType(row)==='continuation');
    });
    contextUdfRegistered.add(db);
  }
  const hasFacts = hasSystemFactsTable(db);
  const factJoin = hasFacts
    ? `LEFT JOIN system_fact_classifications sfc
         ON sfc.scope='operational' AND sfc.object_type='message'
        AND sfc.object_id=m.id AND sfc.version_or_seq='0' AND sfc.fact_kind='message_origin'`
    : '';
  const factCodeExpr = hasFacts ? 'sfc.code' : 'NULL';
  const factFpExpr = hasFacts ? 'sfc.source_fingerprint' : 'NULL';
  // The canonical view rebuilds text and attachments for every data expression,
  // including predicates. Filter on journal metadata and reconstruct only the
  // two catalog text fields. Keep the exact pinned version join before LIMIT.
  const from = `message_journal m JOIN ${historyVersionsTable(db)} v
    ON v.message_namespace=m.history_namespace AND v.message_id=m.history_id AND v.version=m.history_version
    ${factJoin}`;
  const text = `coalesce((SELECT group_concat(json_extract(b.value,'$.text'),'')
    FROM json_each(v.blocks_json) b WHERE json_extract(b.value,'$.type')='text'),'')`;
  // The first display block wins even when null/empty. Without one, the view
  // retains the metadata value; text fallback is still applied by the caller.
  const displayText = `CASE WHEN EXISTS(SELECT 1 FROM json_each(v.blocks_json) b WHERE json_extract(b.value,'$.type')='display_text')
    THEN (SELECT json_extract(b.value,'$.text') FROM json_each(v.blocks_json) b WHERE json_extract(b.value,'$.type')='display_text' LIMIT 1)
    ELSE json_extract(m.data,'$.displayText') END`;
  return db.prepare(`SELECT m.id,m.conversation_id AS conversationId,json_extract(m.data,'$.role') AS role,json_extract(m.data,'$.sender') AS sender,
    json_extract(m.data,'$.purpose') AS purpose,json_extract(m.data,'$.workId') AS workId,
    json_extract(m.data,'$.nativeTurnId') AS turnId,json_extract(m.data,'$.taskId') AS taskId,
    json_extract(m.data,'$.createdAt') AS createdAt,json_extract(m.data,'$.progressScopeConflict') AS progressScopeConflict,
    substr(${displayText},1,160) AS displayText,substr(${text},1,160) AS text
    FROM ${from} WHERE m.conversation_id=? AND
    (json_extract(m.data,'$.role')='user' OR (json_extract(m.data,'$.role')='system' AND owner_continuation(m.id,m.conversation_id,${factCodeExpr},${factFpExpr},${fields.map(field=>`json_extract(m.data,'$.${field}')`).join(',')})))
    ORDER BY m.rowid DESC LIMIT 4000`).all(id);
}

export async function chatContext(cfg: Config, id: string, requestedIds: readonly string[] = [], dbSource?: ReadDbSource) {
  const snapshot = withReadDb(workspaceDatabase(cfg), (db) => {
    const row = db.prepare("SELECT data FROM conversations WHERE id=?").get(id) as any;
    if (!row) throw Object.assign(Error("Chat not found"), { status: 404 });
    const conv = JSON.parse(row.data);
    if (conv.executionHostId || conv.engine !== "codex" || !conv.nativeId) return { early: { messages: {}, tasks: [], warning: "", partial: false } as any };
    if (!/^\.codex(?:-[\w-]+)?$/.test(conv.profile)) throw Error("Invalid profile");
    // Read the conversation on every call, but load the prompt catalog only on
    // a reply-cache miss. The cache key, lifetime and scope limits stay the same.
    const targets = new Set(requestedIds.filter(identity).slice(0, 60));
    const key = JSON.stringify([workspaceDatabase(cfg), cfg.userRoot, id, conv.profile, conv.nativeId, [...targets].sort()]);
    const cached = replies.get(key);
    if (cached && cached.until > Date.now()) return { cached: cached.promise };
    const prompts = readContextPrompts(db, id);
    for (const prompt of prompts) if (prompt.role === 'system') {
      const originCode = resolveMessageOriginCode(prompt, db);
      prompt.displayText =
        originCode === 'update_continuation'
          ? 'Continuation after update'
          : originCode === 'handover_continuation'
            ? 'Shift handover'
            : originCode === 'task_continuation'
              ? 'Task continuation'
              : originCode === 'audit_continuation'
                ? 'Audit continuation'
                : 'Continuation after colleague results';
      prompt.text = prompt.displayText;
    }
    return { c: conv, prompts, key, targets };
  }, dbSource);
  if ('early' in snapshot) return snapshot.early;
  if ('cached' in snapshot) return snapshot.cached;
  const { c, prompts, key, targets } = snapshot;
  const promise = (async () => {
    const profile = path.join(cfg.userRoot, c.profile), messages: Record<string, any> = {};
    const ownerTasks = new Map<string, {taskId?: string; progressScopeConflict?: boolean}>();
    for (const prompt of prompts) {
      if (!identity(prompt.turnId) || !identity(prompt.taskId)) continue;
      const previous = ownerTasks.get(prompt.turnId);
      ownerTasks.set(prompt.turnId, prompt.progressScopeConflict || previous?.progressScopeConflict || previous?.taskId && previous.taskId !== prompt.taskId
        ? { progressScopeConflict: true } : { taskId: prompt.taskId });
    }
    const scoped = (value: any, ix: Index) => {
      const turn = value.kind === "child" ? ix.turns.get(value.turnId) : undefined;
      const owner = ownerTasks.get(value.kind === "child" ? turn?.parentTurnId || "" : value.turnId);
      if (turn?.progressScopeConflict || owner?.progressScopeConflict) return { ...value, progressScopeConflict: true };
      return { ...value, ...turn, ...owner };
    };
    let tasks: any[] = [], warning = "", partial = false;
    try {
      const file = nativeFile({ id: c.profile, engine: "codex", path: profile, hasLogin: false, model: "", effort: "" }, c.nativeId);
      const header = await fs.promises.open(file, "r");
      try {
        const bytes = Buffer.alloc(65536); await header.read(bytes, 0, bytes.length, 0);
        const end = bytes.indexOf(10); if (end < 0) throw Error("Missing session header");
        const meta = JSON.parse(bytes.subarray(0, end).toString("utf8"));
        if (meta.type !== "session_meta" || meta.payload?.id !== c.nativeId) throw Error("History binding is not confirmed");
      } finally { await header.close(); }
      // Native task_started may have fallen outside the bounded tail. Durable
      // owner inputs retain the exact native turn for request selection. Their
      // timestamp is only a display/sort value; it never establishes ownership.
      const catalog = new Map<string, any>();
      for (const prompt of prompts) {
        if (!identity(prompt.turnId) || !Number.isFinite(Date.parse(prompt.createdAt)) || ownerTasks.get(prompt.turnId)?.progressScopeConflict) continue;
        if (!catalog.has(prompt.turnId)) catalog.set(prompt.turnId, {id: prompt.turnId, createdAt: prompt.createdAt, title: prompt.displayText || prompt.text || "", ...unavailableStart});
      }
      tasks = [...catalog.values()];
      const primary = await readIndex(file, c.entity || c.title, "primary", c.nativeId);
      for (const [mid, value] of primary.messages) messages[mid] = scoped(value, primary);
      partial = primary.partial;
      for (const task of primary.tasks.values()) {
        const existing = catalog.get(task.id);
        const createdAt = typeof task.createdAt === 'string' && Number.isFinite(Date.parse(task.createdAt)) ? task.createdAt : existing?.createdAt;
        if (!createdAt || createdAt < c.createdAt || ownerTasks.get(task.id)?.progressScopeConflict) continue;
        // Keep the legacy catalog's identity/title/order separate from timing.
        // Internal conflict evidence must not leak into progress/fold scope.
        catalog.set(task.id, {id: task.id, createdAt, title: existing?.title || "", ...(task.start || unavailableStart)});
      }
      tasks = [...catalog.values()];
      const children = await childFiles(profile, c.nativeId), budget = { remaining: 64 * 1024 * 1024 };
      let visited = 0;
      for (const child of children) {
        // File creation order does not identify a reused child's current turn.
        // Beyond the usual eight files, seek only this page's unresolved IDs.
        const targeted = visited >= 8;
        if (targeted && [...targets].every(mid => messages[mid]?.parentTurnId || messages[mid]?.progressScopeConflict)) break;
        visited++;
        try {
          const ix = await readIndex(child.file, child.author, "child", c.nativeId, budget);
          partial ||= ix.partial;
          // A child may contain a forked copy of its parent's history.
          for (const [mid, value] of ix.messages) if ((!targeted || targets.has(mid)) && !messages[mid]) messages[mid] = scoped(value, ix);
        } catch (e: any) {
          if (e.code === 'CONTEXT_BUDGET') { partial = true; break; }
          warning = "Some author metadata is temporarily unavailable.";
        }
      }
      partial ||= visited < children.length || [...targets].some(mid => !messages[mid]?.parentTurnId && !messages[mid]?.progressScopeConflict);
    } catch { warning = "Authorship for some replies is not yet confirmed by native history."; }
    return { messages, tasks: tasks.sort((a, b) => a.createdAt.localeCompare(b.createdAt)), partial, warning };
  })();
  replies.set(key, { until: Date.now() + 5000, promise });
  while (replies.size > 24) replies.delete(replies.keys().next().value!);
  return promise;
}

// Safe public metadata only. parentTurnId is the explicitly attributed root
// request turn; nativeParentTurnId retains an immediate parent when nested.
// No native text, tool arguments, database writes or current-task inference.
export async function chatProgressScope(cfg: Config, id: string, requestedIds: readonly string[] = [], dbSource?: ReadDbSource) {
  const context = await chatContext(cfg, id, requestedIds, dbSource), messages: Record<string, any> = {};
  for (const [mid, value] of Object.entries(context.messages) as [string, any][]) {
    messages[mid] = {
      authorKind: value.kind, authorPath: value.author,
      ...(value.turnId ? { nativeTurnId: value.turnId } : {}),
      ...(value.progressScopeConflict ? { progressScopeConflict: true } : {
        ...(value.parentTurnId ? { parentTurnId: value.parentTurnId } : {}),
        ...(value.nativeParentTurnId ? { nativeParentTurnId: value.nativeParentTurnId } : {}),
        ...(value.taskId ? { taskId: value.taskId } : {}),
      }),
    };
  }
  return { messages, partial: context.partial, warning: context.warning };
}
