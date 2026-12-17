import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chatHistory } from "./chat-history.ts";
import { progressOrder } from "./progress-order.ts";
import { workspaceDatabase, type Config } from "./config.ts";
import { progressEvents, progressEventEntry } from './progress-events.ts';
import { chatProgressScope } from './chat-context.ts';
import { mergePublicProgress, publicProgressKind, completedWorkspaceProgress, workspaceProgressType } from './public-progress.ts';
import { hasStreamingDraftsTable } from './harness-workflow/canonical-store.ts';
import {historyVersionsTable} from './harness-history/shared-content.ts';
import {chatProgressVersion} from './history-revision.ts';
import {hasSystemFactsTable, messageFactFingerprint} from './system-facts.ts';
import {withReadDb, type ReadDbSource} from './read-only-db.ts';

const progressUdfRegistered = new WeakSet<DatabaseSync>();

export function readProgressRows(db: DatabaseSync, id: string, before = 0): any[] {
  // Match the public classifier before LIMIT, on metadata rather than rebuilt
  // canonical bodies. The exact version PK join still excludes missing references
  // before LIMIT 61, while content blocks are resolved ONLY for the final <= 61 rows.
  const fields = ['role','status','kind','authorKind','authorPath','taskId','workId',
    'nativeTurnId','parentTurnId','purpose','sender','recipient','completionPending','progressScopeConflict','deliveryMode','updateResumeRequest','turnProgress','taskDispatch','selfContinue'];
  if (!progressUdfRegistered.has(db)) {
    const hydrateVerifiedRow = (values: any[]) => {
      const row: any = Object.fromEntries(['id','conversationId','factCode','factFingerprint',...fields].map((field,i)=>[field,values[i]]));
      if (
        typeof row.factCode !== 'string' ||
        !row.factCode ||
        typeof row.factFingerprint !== 'string' ||
        row.factFingerprint.length !== 64 ||
        row.factFingerprint !== messageFactFingerprint(row)
      ) {
        row.factCode = null;
      }
      return row;
    };
    db.function('public_progress_kind', {deterministic:true, varargs:true}, (...values: any[]) => {
      return publicProgressKind(hydrateVerifiedRow(values));
    });
    db.function('verified_message_fact_code', {deterministic:true, varargs:true}, (...values: any[]) => {
      return hydrateVerifiedRow(values).factCode;
    });
    progressUdfRegistered.add(db);
  }
  const hasDrafts = hasStreamingDraftsTable(db);
  const hasFacts = hasSystemFactsTable(db);
  const dataExpr = hasDrafts ? 'coalesce(d.data_json,m.data)' : 'm.data';
  const draftJoin = hasDrafts ? 'LEFT JOIN message_streaming_drafts d ON d.id=m.id' : '';
  const factJoin = hasFacts
    ? `LEFT JOIN system_fact_classifications sfc
         ON sfc.scope='operational' AND sfc.object_type='message'
        AND sfc.object_id=m.id AND sfc.version_or_seq='0' AND sfc.fact_kind='message_origin'`
    : '';
  const factCodeExpr = hasFacts ? 'sfc.code' : 'NULL';
  const factFpExpr = hasFacts ? 'sfc.source_fingerprint' : 'NULL';
  const fieldExprs = fields.map(field => `json_extract(${dataExpr},'$.${field}')`).join(',');
  const fieldSelect = fields.map(field => `json_extract(${dataExpr},'$.${field}') AS ${field}`).join(',');
  const versions = historyVersionsTable(db);
  const blocksExpr = hasDrafts ? 'coalesce(matched.draft_blocks_json,v.blocks_json)' : 'v.blocks_json';
  return db.prepare(`WITH matched AS MATERIALIZED (
      SELECT m.rowid AS position, m.id,
        m.history_namespace, m.history_id, m.history_version,
        ${hasDrafts ? 'd.blocks_json AS draft_blocks_json,' : ''}
        json_extract(${dataExpr},'$.createdAt') AS createdAt,
        verified_message_fact_code(m.id,m.conversation_id,${factCodeExpr},${factFpExpr},${fieldExprs}) AS factCode,
        ${fieldSelect}
      FROM message_journal m
      JOIN history_message_versions hv
        ON hv.message_namespace=m.history_namespace AND hv.message_id=m.history_id AND hv.version=m.history_version
      ${draftJoin}
      ${factJoin}
      WHERE m.conversation_id=? ${before ? 'AND m.rowid<?' : ''}
        AND public_progress_kind(m.id,m.conversation_id,${factCodeExpr},${factFpExpr},${fieldExprs}) IS NOT NULL
      ORDER BY m.rowid DESC LIMIT 61
    ), resolved AS (
      SELECT matched.position, matched.id, matched.createdAt, matched.factCode,
        ${fields.map(field => `matched.${field}`).join(',')},
        coalesce((SELECT group_concat(json_extract(b.value,'$.text'),'')
          FROM json_each(${blocksExpr}) b WHERE json_extract(b.value,'$.type')='text'),'') AS fullText,
        (SELECT count(*) FROM json_each(${blocksExpr}) b WHERE json_extract(b.value,'$.type')='attachment') AS attachmentCount
      FROM matched
      JOIN ${versions} v
        ON v.message_namespace=matched.history_namespace AND v.message_id=matched.history_id AND v.version=matched.history_version
    )
    SELECT position, id, substr(fullText,1,64000) AS text, length(fullText) AS characters,
      createdAt, factCode, ${fields.join(',')}, attachmentCount
    FROM resolved
    ORDER BY position DESC`).all(id, ...(before ? [before] : []));
}

// Read projection only: the manager remains the sole writer of application state.
export async function chatProgress(cfg: Config, id: string, encoded = "", dbSource?: ReadDbSource) {
  const {c, rows, events, cursor, source, progressVersion} = withReadDb(workspaceDatabase(cfg), (db) => {
    const row = db
      .prepare("SELECT data FROM conversations WHERE id=?")
      .get(id) as any;
    if (!row) throw Object.assign(Error("Chat not found"), { status: 404, errorKey: "progress.missing", errorParams: {} });
    const conv = JSON.parse(row.data);
    const src = createHash("sha256")
      .update(
        JSON.stringify(['progress-v7', id, conv.engine, conv.profile, conv.nativeId, conv.createdAt]),
      )
      .digest("hex");
    let parsedCursor: any;
    if (encoded) {
      try {
        if (encoded.length > 8192) throw Error();
        parsedCursor = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
        if (
          parsedCursor.source !== src ||
          !(
            parsedCursor.db === null ||
            (Number.isSafeInteger(parsedCursor.db) && parsedCursor.db > 0)
          ) ||
          !(
            parsedCursor.event === null ||
            (Number.isSafeInteger(parsedCursor.event) && parsedCursor.event > 0)
          ) ||
          !(parsedCursor.native === null || typeof parsedCursor.native === "string")
        )
          throw Error();
      } catch {
        throw Object.assign(Error("Invalid progress cursor"), {
          status: 400,
          code: "INVALID_PROGRESS_CURSOR",
          errorKey: "progress.INVALID_PROGRESS_CURSOR",
          errorParams: {},
        });
      }
    }
    const dbRows = parsedCursor?.db === null ? [] : readProgressRows(db, id, parsedCursor?.db || 0);
    const evRows =
      parsedCursor?.event === null
        ? []
        : progressEvents(db, id, parsedCursor?.event || 0);
    const ver = chatProgressVersion(db, id);
    return {c: conv, rows: dbRows, events: evRows, cursor: parsedCursor, source: src, progressVersion: ver};
  }, dbSource);
  const dbMore = rows.length > 60;
  // Both readers are bounded and read-only. Native identity enriches saved rows;
  // an unavailable transcript never invents a parent task for a helper.
  const scopePromise = chatProgressScope(cfg, id, rows.slice(0, 60).filter(r => r.authorKind === 'child').map(r => r.id), dbSource)
    .catch(() => ({messages: {}}));
  const records = rows
    .slice(0, 60)
    .reverse()
    .map((r) => ({
      ...r,
      position: r.position,
      source: "database",
    }));
  let native: any = { messages: [], cursor: null, hasMore: false },
    warning = "";
  if (cursor?.native !== null && c.nativeId) {
    try {
      native = await chatHistory(
        cfg,
        c,
        cursor?.native || "",
        undefined,
        "progress",
      );
    } catch (e: any) {
      if (cursor?.native) throw e; // Keep the older-page cursor retryable after a transient failure.
      warning =
        "Native progress is unavailable: " +
        e.message +
        ". Showing saved chat entries.";
    }
  }
  const entries = new Map<string, any>();
  // Common native item IDs join streaming Codex messages with their transcript records.
  for (const m of records) {
    const wsCompleted = completedWorkspaceProgress(m);
    const wsType = wsCompleted ? workspaceProgressType(m) : null;
    entries.set(m.id, {
      id: m.id,
      text: m.text,
      createdAt: m.createdAt,
      source: m.source,
      role: m.role, status: m.status, kind: m.kind || (wsCompleted ? 'notice' : m.kind),
      ...(wsType ? {progressType: wsType} : {}),
      ...(m.factCode ? {factCode: m.factCode} : {}),
      authorKind: m.authorKind, authorPath: m.authorPath,
      taskId: m.taskId, workId: m.workId, nativeTurnId: m.nativeTurnId,
      parentTurnId: m.parentTurnId, purpose:m.purpose, sender:m.sender, recipient:m.recipient,
      completionPending:m.completionPending, progressScopeConflict:m.progressScopeConflict || undefined,
      turnProgress:m.turnProgress ? true : undefined,
      attachmentCount: m.attachmentCount || 0,
      truncated:m.characters>64000,
      fullText:m.characters>64000 ? `/api/conversations/${id}/message-text/${encodeURIComponent(m.id)}` : undefined,
      order: [1, m.position, 0],
    });
  }
  for (const m of native.messages)
    entries.set(m.id, mergePublicProgress(entries.get(m.id), {
      id: m.id,
      text: m.text,
      createdAt: m.createdAt,
      source: "native",
      role: 'assistant', status: 'commentary',
      order: m.order,
    }));
  for (const e of events.slice(0, 60)) {
    entries.set("event:" + e.seq, progressEventEntry(e));
  }
  const scope = await scopePromise;
  for (const [mid, entry] of entries) {
    const identity = (scope.messages as Record<string, any>)[mid];
    if (identity) entries.set(mid, mergePublicProgress(entry, {id: mid, ...identity}));
  }
  const eventMore = events.length > 60;
  const next = {
    source,
    db: dbMore ? rows[59].position : null,
    native: native.cursor,
    event: eventMore ? events[59].seq : null,
  };
  return {
    source,
    progressVersion,
    entries: [...entries.values()]
      .filter(entry => publicProgressKind(entry))
      .sort(progressOrder)
      .map(({factCode, ...publicEntry}) => (factCode ? {...publicEntry, originCode: factCode} : publicEntry)),
    warning:warning || native.warning || '',
    nativeAvailable: !warning && !!c.nativeId,
    hasMore: dbMore || eventMore || native.hasMore,
    cursor:
      dbMore || eventMore || native.hasMore
        ? Buffer.from(JSON.stringify(next)).toString("base64url")
        : null,
  };
}
