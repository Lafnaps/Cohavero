import { createHash } from "node:crypto";
import type { Store } from "./store.ts";
import type { WorkspaceMail, Work } from "./workspace-mail.ts";
import { installInsightsRevisions } from "./history-revision.ts";
import { parseWorkRow, type RawWorkRow } from "./workflow/work-row.ts";
import { isChildWaitOwnedByActiveParent } from "./owner-attention.ts";

const digest = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");

const short = (v: string, n = 220) =>
  String(v || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, n);

function liveSeq(topic: string, revision: unknown): number {
  const h = createHash("sha256")
    .update(topic + "\0" + JSON.stringify(revision))
    .digest();
  return ((h.readUInt32BE(0) >>> 1) % 2_000_000_000) + 1;
}

const ACTIVE_KINDS = new Set(["work", "question", "blocked"]);
const LIVE_CHAT_BLOCKED = new Set([
  "waiting_owner",
  "failed",
  "reconciling",
  "waiting_quota",
  "retry_wait",
]);
const LIVE_CHAT_WORK = new Set(["running", "queued"]);

/**
 * Unread/attention tracker:
 * - `ux_attention` stores durable user receipts (`read_seq`, `hold_seq`) for completed results
 *   (`result:*`, completed `work:*`, legacy `native:*` / `chat:*` results, and custom notices).
 * - Live operational states (`work`, `question`, `blocked`) are projected synchronously on read
 *   from live `conversations`, indexed `workspace_work`, `steer_uncertain` inputs, and in-memory
 *   `pendingRequests` with zero 30-second lag and zero SQLite writes on GET.
 * - Optional acknowledgements of live notices are recorded in `ux_live_receipts` without bumping
 *   `ux_attention.seq` autoincrement.
 */
export class UnreadTracker {
  private pendingRequestsProvider?: () => Map<string, any>;
  private lastPendingRequests = new Map<string, any>();

  constructor(
    readonly store: Store,
    readonly mail: WorkspaceMail,
  ) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS ux_attention(seq INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL, data TEXT NOT NULL, read_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS ux_live_receipts(topic TEXT PRIMARY KEY, seq INTEGER NOT NULL, read_seq INTEGER NOT NULL DEFAULT 0, hold_seq INTEGER NOT NULL DEFAULT 0);
    `);
    if (
      !(store.db.prepare("PRAGMA table_info(ux_attention)").all() as any[]).some(
        (c) => c.name === "hold_seq",
      )
    ) {
      store.db.exec(
        "ALTER TABLE ux_attention ADD COLUMN hold_seq INTEGER NOT NULL DEFAULT 0",
      );
    }
    installInsightsRevisions(store.db);
    this.migrateLegacyInsights();
  }

  /**
   * Read-first, idempotent upgrade migration from legacy SEQ 111 (`ux_insights_changes` queue +
   * ephemeral `work`/`question`/`blocked` rows in `ux_attention`):
   * 1) Preserves explicit user `read_seq`/`hold_seq` marks for still-active cards into `ux_live_receipts` (112-P2-01).
   * 2) Drains pending `ux_insights_changes` items into durable `result:*` / completed `work:*` receipts before dropping the queue (112-P1-01).
   * 3) Removes legacy ephemeral `work`/`question`/`blocked` rows (including ghost cancelled works) from `ux_attention`.
   * 4) Drops retired `ux_insights_changes` / `ux_insights_projection` tables.
   * Performs 0 SQLite writes (0 WAL bytes) on already-migrated databases.
   */
  private migrateLegacyInsights() {
    const db = this.store.db;
    const hasLegacyQueue = !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ux_insights_changes'")
      .get();
    const hasLegacyProjection = !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ux_insights_projection'")
      .get();
    const hasLegacyEphemeral = !!db
      .prepare(
        `SELECT 1 FROM ux_attention WHERE (topic LIKE 'work:%' OR topic LIKE 'chat:%') AND json_extract(data,'$.kind') IN ('work','question','blocked') LIMIT 1`,
      )
      .get();
    if (!hasLegacyQueue && !hasLegacyProjection && !hasLegacyEphemeral) {
      return;
    }

    this.store.transaction(() => {
      // 1) Migrate explicit user receipts (read/hold) for still-active cards BEFORE removing ephemeral rows.
      if (hasLegacyEphemeral) {
        const markedRows = db
          .prepare(
            `SELECT topic, seq, read_seq, hold_seq, data FROM ux_attention
             WHERE (topic LIKE 'work:%' OR topic LIKE 'chat:%')
               AND json_extract(data,'$.kind') IN ('work','question','blocked')
               AND (read_seq >= seq OR hold_seq = seq)`,
          )
          .all() as Array<{ topic: string; seq: number; read_seq: number; hold_seq: number; data: string }>;
        if (markedRows.length) {
          const liveByTopic = new Map(this.liveNotices().map((item) => [item.topic, item]));
          const upsertLive = db.prepare(
            `INSERT INTO ux_live_receipts(topic, seq, read_seq, hold_seq)
             VALUES(?,?,?,?)
             ON CONFLICT(topic) DO UPDATE SET
               seq=excluded.seq,
               read_seq=CASE WHEN ux_live_receipts.seq=excluded.seq THEN max(ux_live_receipts.read_seq, excluded.read_seq) ELSE excluded.read_seq END,
               hold_seq=CASE WHEN excluded.hold_seq>0 THEN excluded.hold_seq WHEN ux_live_receipts.seq=excluded.seq THEN ux_live_receipts.hold_seq ELSE 0 END`,
          );
          for (const r of markedRows) {
            const live = liveByTopic.get(r.topic);
            if (!live) continue;
            let oldData: any;
            try {
              oldData = JSON.parse(r.data);
            } catch {
              continue;
            }
            if (
              oldData.kind === live.kind &&
              (oldData.status ?? "") === (live.status ?? "") &&
              (oldData.text ?? "") === (live.text ?? "")
            ) {
              const migratedRead = r.read_seq >= r.seq ? live.seq : 0;
              const migratedHold = r.hold_seq === r.seq ? live.seq : 0;
              upsertLive.run(r.topic, live.seq, migratedRead, migratedHold);
            }
          }
        }
      }

      // 2) Drain any pending legacy queue rows into durable result:* / completed work:* receipts BEFORE dropping the queue.
      if (hasLegacyQueue) {
        const projRow = hasLegacyProjection
          ? (db.prepare("SELECT version FROM ux_insights_projection WHERE id=1").get() as { version?: number } | undefined)
          : undefined;
        if (projRow?.version !== 1) {
          for (const c of this.store.conversations()) {
            for (const m of this.store.messages(c.id)) {
              if (m.role === "assistant" && m.status === "completed" && m.authorKind === "primary") {
                this.syncMessageAttention(m, c);
              }
            }
            this.syncLegacyChatResult(c);
          }
          for (const w of this.mail.list()) {
            if (w.status === "completed" && !w.parent) {
              this.syncWorkResultReceipt(w);
            }
          }
        } else {
          const pendingRows = db
            .prepare("SELECT kind, id FROM ux_insights_changes")
            .all() as Array<{ kind: string; id: string }>;
          const msgIds = new Set<string>();
          const workIds = new Set<string>();
          const chatIds = new Set<string>();
          const metaChatIds = new Set<string>();
          const entityIds = new Set<string>();
          for (const row of pendingRows) {
            if (row.kind === "message") msgIds.add(row.id);
            else if (row.kind === "work") workIds.add(row.id);
            else if (row.kind === "chat") chatIds.add(row.id);
            else if (row.kind === "metadata") {
              chatIds.add(row.id);
              metaChatIds.add(row.id);
            } else if (row.kind === "entity") entityIds.add(row.id);
          }
          for (const mid of msgIds) {
            this.syncMessageById(mid);
          }
          for (const cid of chatIds) {
            const cRow = db
              .prepare("SELECT data FROM conversations WHERE id=?")
              .get(cid) as { data: string } | undefined;
            if (!cRow) {
              this.removeChatNotices(cid);
              continue;
            }
            const c = JSON.parse(cRow.data);
            if (metaChatIds.has(cid)) {
              for (const m of this.store.messages(cid)) {
                if (m.role === "assistant" && m.status === "completed" && m.authorKind === "primary") {
                  this.syncMessageAttention(m, c);
                }
              }
            } else {
              const unsyncedMsgs = db
                .prepare(
                  `SELECT id FROM message_journal
                   WHERE conversation_id=?
                     AND json_extract(data,'$.role')='assistant'
                     AND json_extract(data,'$.status')='completed'
                     AND json_extract(data,'$.authorKind')='primary'
                     AND NOT EXISTS(SELECT 1 FROM ux_attention WHERE topic='result:'||message_journal.id)`,
                )
                .all(cid) as Array<{ id: string }>;
              for (const row of unsyncedMsgs) {
                this.syncMessageById(row.id);
              }
            }
            this.syncLegacyChatResult(c);
          }
          for (const wid of workIds) {
            this.syncWorkById(wid);
          }
          for (const eid of entityIds) {
            const doneWorks = db
              .prepare("SELECT status, data FROM workspace_work WHERE target=? AND status='completed' AND parent IS NULL")
              .all(eid) as unknown as RawWorkRow[];
            for (const row of doneWorks) {
              this.syncWorkResultReceipt(parseWorkRow(row));
            }
          }
        }
      }

      // 3) Remove remaining legacy ephemeral work/question/blocked rows (including ghost cancelled works).
      if (hasLegacyEphemeral || hasLegacyQueue) {
        db.exec(
          `DELETE FROM ux_attention WHERE (topic LIKE 'work:%' OR topic LIKE 'chat:%') AND json_extract(data,'$.kind') IN ('work','question','blocked')`,
        );
      }

      // 4) Drop retired legacy queue/projection tables.
      if (hasLegacyQueue) db.exec("DROP TABLE IF EXISTS ux_insights_changes");
      if (hasLegacyProjection) db.exec("DROP TABLE IF EXISTS ux_insights_projection");
    }, true);
  }

  setPendingRequestsProvider(provider: () => Map<string, any>) {
    this.pendingRequestsProvider = provider;
  }

  setLastPendingRequests(pending: Map<string, any>) {
    this.lastPendingRequests = new Map(pending);
  }

  private resolvePendingRequests(explicit?: Map<string, any>): Map<string, any> {
    return explicit ?? this.pendingRequestsProvider?.() ?? this.lastPendingRequests;
  }

  notice(topic: string, data: any, revision: unknown): boolean {
    const fp = digest(revision);
    const old = this.store.db
      .prepare("SELECT seq,fingerprint,read_seq,data FROM ux_attention WHERE topic=?")
      .get(topic) as any;
    const encoded = JSON.stringify(data);
    if (old?.fingerprint === fp) {
      if (old.data === encoded) return false;
      const r = this.store.db
        .prepare("UPDATE ux_attention SET data=? WHERE topic=? AND data<>?")
        .run(encoded, topic, encoded);
      return Number(r.changes || 0) > 0;
    }
    // A changed item receives a new monotonic sequence. A delayed read from another
    // device can acknowledge only the version that device actually displayed.
    this.store.db.exec("SAVEPOINT ux_insights_notice");
    try {
      this.store.db.prepare("DELETE FROM ux_attention WHERE topic=?").run(topic);
      this.store.db
        .prepare(
          "INSERT INTO ux_attention(topic,fingerprint,data,read_seq) VALUES(?,?,?,?)",
        )
        .run(topic, fp, encoded, old?.read_seq || 0);
      this.store.db.exec("RELEASE ux_insights_notice");
      return true;
    } catch (e) {
      this.store.db.exec("ROLLBACK TO ux_insights_notice; RELEASE ux_insights_notice");
      throw e;
    }
  }

  removeNotice(topic: string): boolean {
    const r = this.store.db
      .prepare("DELETE FROM ux_attention WHERE topic=?")
      .run(topic);
    return Number(r.changes || 0) > 0;
  }

  removeChatNotices(chatId: string) {
    this.store.db
      .prepare(
        "DELETE FROM ux_attention WHERE (topic LIKE 'result:%' OR topic LIKE 'chat:%') AND json_extract(data,'$.chat')=?",
      )
      .run(chatId);
    this.store.db
      .prepare("DELETE FROM ux_live_receipts WHERE topic=?")
      .run("chat:" + chatId);
  }

  pruneStaleNotices() {
    // Only topics owned by these projections; preserve native/custom notices.
    this.store.db.exec(`DELETE FROM ux_attention WHERE
      (topic LIKE 'chat:%' AND (json_extract(data,'$.kind') IN ('work','question','blocked') OR NOT EXISTS(SELECT 1 FROM conversations WHERE id=substr(topic,6)))) OR
      (topic LIKE 'result:%' AND NOT EXISTS(SELECT 1 FROM messages WHERE id=substr(topic,8) AND json_extract(data,'$.role')='assistant' AND json_extract(data,'$.status')='completed' AND json_extract(data,'$.authorKind')='primary')) OR
      (topic LIKE 'work:%' AND (json_extract(data,'$.kind') IN ('work','question','blocked') OR NOT EXISTS(SELECT 1 FROM workspace_work WHERE id=substr(topic,6) AND status='completed' AND parent IS NULL)));`);
    this.store.db.exec(`DELETE FROM ux_live_receipts WHERE
      (topic LIKE 'chat:%' AND NOT EXISTS(SELECT 1 FROM conversations WHERE id=substr(topic,6))) OR
      (topic LIKE 'work:%' AND NOT EXISTS(SELECT 1 FROM workspace_work WHERE id=substr(topic,6) AND status NOT IN ('completed','cancelled')));`);
  }

  acknowledge(
    items: { topic: string; seq: number }[],
    unread = false,
    automatic = false,
    clearReminders = false,
  ) {
    if (clearReminders && (automatic || unread))
      throw Error("Clearing a deferred reminder must be a separate action");
    if (!Array.isArray(items) || items.length > 500)
      throw Error("Invalid read acknowledgement list");
    for (const item of items) {
      if (
        !item ||
        typeof item.topic !== "string" ||
        !Number.isSafeInteger(item.seq) ||
        item.seq < 1
      )
        throw Error("Invalid read acknowledgement entry");
    }
    let changed = 0;
    let liveByTopic: Map<string, any> | null = null;
    for (const item of items) {
      const result = unread
        ? this.store.db
            .prepare(
              "UPDATE ux_attention SET read_seq=0,hold_seq=? WHERE topic=? AND seq=? AND (read_seq<>0 OR hold_seq<>?)",
            )
            .run(item.seq, item.topic, item.seq, item.seq)
        : !clearReminders
          ? this.store.db
              .prepare(
                "UPDATE ux_attention SET read_seq=max(read_seq,?) WHERE topic=? AND seq=? AND hold_seq<>seq AND read_seq<?",
              )
              .run(item.seq, item.topic, item.seq, item.seq)
          : this.store.db
              .prepare(
                "UPDATE ux_attention SET read_seq=max(read_seq,?),hold_seq=0 WHERE topic=? AND seq=? AND (read_seq<? OR hold_seq<>0)",
              )
              .run(item.seq, item.topic, item.seq, item.seq);
      const rowChanges = Number(result.changes || 0);
      if (rowChanges > 0) {
        changed += rowChanges;
        continue;
      }
      if (item.topic.startsWith("chat:") || item.topic.startsWith("work:")) {
        const existsDurable = this.store.db
          .prepare("SELECT 1 FROM ux_attention WHERE topic=?")
          .get(item.topic);
        if (existsDurable) continue;
        if (!liveByTopic) {
          liveByTopic = new Map(this.liveNotices().map((n) => [n.topic, n]));
        }
        const live = liveByTopic.get(item.topic);
        if (!live || live.seq !== item.seq) continue;
        const old = this.store.db
          .prepare("SELECT seq,read_seq,hold_seq FROM ux_live_receipts WHERE topic=?")
          .get(item.topic) as { seq: number; read_seq: number; hold_seq: number } | undefined;
        const curRead = old && old.seq === item.seq ? old.read_seq : 0;
        const curHold = old && old.seq === item.seq ? old.hold_seq : 0;
        let nextRead = curRead;
        let nextHold = curHold;
        if (unread) {
          nextRead = 0;
          nextHold = item.seq;
        } else if (!clearReminders) {
          if (curHold === item.seq) continue;
          nextRead = Math.max(curRead, item.seq);
        } else {
          nextRead = Math.max(curRead, item.seq);
          nextHold = 0;
        }
        if (old && old.seq === item.seq && curRead === nextRead && curHold === nextHold) {
          continue;
        }
        this.store.db
          .prepare(
            `INSERT INTO ux_live_receipts(topic,seq,read_seq,hold_seq) VALUES(?,?,?,?)
             ON CONFLICT(topic) DO UPDATE SET seq=excluded.seq,read_seq=excluded.read_seq,hold_seq=excluded.hold_seq`,
          )
          .run(item.topic, item.seq, nextRead, nextHold);
        changed++;
      }
    }
    return changed;
  }

  resolveResultAudience(m: any, c: any): "owner" | "colleague" {
    const db = this.store.db;
    const workOrigin = (workId: string | undefined | null) => {
      if (!workId) return null;
      const row = db
        .prepare("SELECT data FROM workspace_work WHERE id=?")
        .get(workId) as { data: string } | undefined;
      if (!row) return null;
      try {
        return JSON.parse(row.data)?.origin || null;
      } catch {
        return null;
      }
    };
    const directTaskId = m.taskId || m.publicationBinding?.taskId;
    const directOrigin = workOrigin(directTaskId);
    if (directOrigin) return directOrigin === "chat" ? "owner" : "colleague";

    const inputId = m.publicationBinding?.inputId;
    if (inputId) {
      const inp = this.store.message(inputId);
      if (inp?.workId) {
        const o = workOrigin(inp.workId);
        if (o) return o === "chat" ? "owner" : "colleague";
      }
      if (inp?.role === "user" || inp?.selfContinue || inp?.taskDispatch) return "owner";
    }

    // Fallback: inspect nearest preceding non-assistant input in this conversation.
    const selfRow = db
      .prepare(`SELECT rowid FROM message_journal WHERE id=? AND conversation_id=?`)
      .get(m.id, c.id) as { rowid: number } | undefined;
    if (selfRow) {
      const prevRow = db
        .prepare(
          `SELECT data FROM message_journal WHERE conversation_id=? AND rowid < ? AND json_extract(data,'$.role') IS NOT 'assistant' AND json_extract(data,'$.status') NOT IN ('cancelled','commentary') ORDER BY rowid DESC LIMIT 1`,
        )
        .get(c.id, selfRow.rowid) as { data: string } | undefined;
      if (prevRow) {
        try {
          const prev = JSON.parse(prevRow.data);
          if (prev?.workId) {
            const o = workOrigin(prev.workId);
            if (o) return o === "chat" ? "owner" : "colleague";
            return "colleague";
          }
          if (prev?.role === "user" || prev?.selfContinue || prev?.taskDispatch) return "owner";
        } catch {}
      }
    }
    return "owner";
  }

  private lastNonAssistantInputWorkId(chatId: string): string | undefined {
    const row = this.store.db
      .prepare(
        `SELECT json_extract(data,'$.workId') AS workId FROM message_journal WHERE conversation_id=?
         AND json_extract(data,'$.role') IS NOT 'assistant' AND json_extract(data,'$.status') IS NOT 'cancelled'
         AND json_extract(data,'$.status') IS NOT 'commentary' ORDER BY rowid DESC LIMIT 1`,
      )
      .get(chatId) as { workId?: string | null } | undefined;
    return row?.workId || undefined;
  }

  private latestUserTaskForChat(chatId: string) {
    const row = this.store.db
      .prepare(
        `SELECT id FROM message_journal WHERE conversation_id=?
         AND json_extract(data,'$.role')='user'
         AND coalesce(json_extract(data,'$.purpose'),0) IN (0,'')
         AND json_extract(data,'$.sender') IS NULL
         AND json_extract(data,'$.selfContinue') IS NULL
         AND json_extract(data,'$.taskDispatch') IS NULL
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(chatId) as { id: string } | undefined;
    return row ? this.store.message(row.id) : undefined;
  }

  chatSummary(id: string, messages?: any[]) {
    if (messages) {
      return {
        lastResult: messages.findLast(
          (m) =>
            m.role === "assistant" &&
            m.status === "completed" &&
            m.authorKind !== "child",
        ),
        lastTask: messages.findLast(
          (m) => m.role === "user" && !m.sender && !m.purpose && !m.selfContinue && !m.taskDispatch,
        ),
        lastInput: messages.findLast(
          (m) =>
            m.role !== "assistant" &&
            !["cancelled", "commentary"].includes(m.status),
        ),
        uncertainIds: messages
          .filter((m) => m.status === "steer_uncertain")
          .map((m) => m.id as string),
      };
    }
    const uncertain = this.store.db
      .prepare(
        `SELECT id FROM message_journal INDEXED BY message_journal_status
         WHERE conversation_id=? AND json_extract(data,'$.status')='steer_uncertain' ORDER BY rowid`,
      )
      .all(id) as { id: string }[];
    const workId = this.lastNonAssistantInputWorkId(id);
    return {
      lastResult: this.latestResultForChat(id),
      lastTask: this.latestUserTaskForChat(id),
      lastInput: workId ? { workId } : undefined,
      uncertainIds: uncertain.map((row) => row.id),
    };
  }

  private latestResultForChat(chatId: string) {
    const row = this.store.db
      .prepare(
        `SELECT id FROM message_journal WHERE conversation_id=?
         AND json_extract(data,'$.role')='assistant' AND json_extract(data,'$.status')='completed'
         AND json_extract(data,'$.authorKind') IS NOT 'child'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(chatId) as { id: string } | undefined;
    return row ? this.store.message(row.id) : undefined;
  }

  syncMessageAttention(m: any, c: any): boolean {
    let changed = false;
    if (m.role === "assistant" && m.status === "completed" && m.authorKind === "primary") {
      const result = m;
      const audience = this.resolveResultAudience(result, c);
      const topic = "result:" + result.id;
      if (
        this.notice(
          topic,
          {
            kind: "result",
            audience,
            text: short(result.text, 1200),
            title: c.entity || c.title,
            project: c.project,
            entity: c.entity,
            ...(c.entityId ? { entityId: c.entityId } : {}),
            chat: c.id,
            messageId: result.id,
            taskId: result.taskId,
            status: "completed",
            createdAt: result.createdAt,
          },
          [result.id, result.text],
        )
      ) {
        changed = true;
      }
      // 112-V2-P2-01: Only remove a legacy `chat:<id>` result notice when the chat's
      // latest result is actually primary (or shadowed by a work input). Otherwise,
      // re-syncing an older primary message during chat-rename/metadata migration would
      // delete a still-valid newer legacy `chat:<id>` result and reset its seq/read_seq/hold_seq.
      const latest = this.latestResultForChat(c.id);
      if (!latest || latest.authorKind === "primary" || this.lastNonAssistantInputWorkId(c.id)) {
        if (this.removeNotice("chat:" + c.id)) changed = true;
      }
    } else {
      if (this.removeNotice("result:" + m.id)) changed = true;
      if (this.syncLegacyChatResult(c)) changed = true;
    }
    return changed;
  }

  /**
   * Preserves durable read receipts for legacy non-primary completed assistant answers
   * (where `authorKind` is unset rather than `'primary'`, so no `result:<id>` row is created).
   */
  syncLegacyChatResult(c: any): boolean {
    const lastResult = this.latestResultForChat(c.id);
    if (
      !lastResult ||
      lastResult.authorKind === "primary" ||
      this.lastNonAssistantInputWorkId(c.id)
    ) {
      return this.removeNotice("chat:" + c.id);
    }
    const lastTask = this.latestUserTaskForChat(c.id);
    return this.notice(
      "chat:" + c.id,
      {
        kind: "result",
        text: short(lastResult.text, 1200),
        title: c.entity || c.title,
        task: short(lastTask?.text || c.task),
        project: c.project,
        entity: c.entity,
        ...(c.entityId ? { entityId: c.entityId } : {}),
        chat: c.id,
        messageId: lastResult.id,
        questions: [],
        status: c.status,
        retryAt: c.retryAt,
        createdAt: lastResult.createdAt || c.updatedAt,
      },
      ["result", lastResult.id, lastResult.text],
    );
  }

  syncMessageById(id: string): boolean {
    const m = this.store.message(id);
    if (!m) return this.removeNotice("result:" + id);
    const row = this.store.db
      .prepare("SELECT data FROM conversations WHERE id=?")
      .get(m.conversationId) as { data: string } | undefined;
    if (!row) return this.removeNotice("result:" + id);
    return this.syncMessageAttention(m, JSON.parse(row.data));
  }

  private safeLabel(addressId: string): string {
    try {
      return this.mail.label(addressId);
    } catch {
      return addressId;
    }
  }

  private resolveWorkTarget(w: Work, convById?: Map<string, any>) {
    try {
      return this.mail.entity(w.to);
    } catch {
      let conv = w.conversationId ? convById?.get(w.conversationId) : undefined;
      if (!conv && w.conversationId && !convById) {
        try {
          conv = this.store.get(w.conversationId);
        } catch {}
      }
      return {
        id: w.to,
        project: conv?.project || "",
        entity: conv?.entity || w.to,
      };
    }
  }

  syncWorkResultReceipt(w: Work): boolean {
    // Only completed root/standalone works hold durable result receipts.
    // Active works (queued/running/waiting/uncertain) are projected live on read;
    // cancelled works and completed child works never enter ux_attention.
    if (w.status !== "completed" || w.parent) {
      return this.removeNotice("work:" + w.id);
    }
    if (w.origin === "chat") {
      const row = this.store.db
        .prepare("SELECT data FROM conversations WHERE id=?")
        .get(w.conversationId!) as { data: string } | undefined;
      if (!row) return this.removeNotice("work:" + w.id);
      const c = JSON.parse(row.data);
      let createdAt = new Date(w.updatedAt).toISOString();
      const lastMsgRow = this.store.db
        .prepare(
          `SELECT max(json_extract(data,'$.createdAt')) AS cat FROM message_journal WHERE conversation_id=? AND json_extract(data,'$.createdAt') IS NOT NULL`,
        )
        .get(c.id) as { cat?: string } | undefined;
      if (
        lastMsgRow?.cat &&
        Number.isFinite(Date.parse(lastMsgRow.cat)) &&
        Date.parse(lastMsgRow.cat) < Date.parse(createdAt)
      ) {
        createdAt = lastMsgRow.cat;
      }
      return this.notice(
        "work:" + w.id,
        {
          kind: "result",
          audience: "owner" as const,
          title: w.title || c.title,
          task: w.title,
          text: short(w.result || w.reason || w.text, 1200),
          project: c.project,
          entity: c.entity,
          ...(c.entityId ? { entityId: c.entityId } : {}),
          chat: c.id,
          workId: w.id,
          taskId: w.id,
          status: w.status,
          createdAt,
        },
        [w.status, w.result, w.reason],
      );
    }
    const target = this.resolveWorkTarget(w);
    const text = w.result || w.report?.summary || w.reason || w.text;
    const audience: "owner" | "colleague" =
      w.from === "owner" || String(w.from || "").startsWith("chat:")
        ? "owner"
        : "colleague";
    let createdAt = new Date(w.updatedAt).toISOString();
    if (audience === "owner" && w.conversationId) {
      const lastMsgRow = this.store.db
        .prepare(
          `SELECT max(json_extract(data,'$.createdAt')) AS cat FROM message_journal WHERE conversation_id=? AND json_extract(data,'$.createdAt') IS NOT NULL`,
        )
        .get(w.conversationId) as { cat?: string } | undefined;
      if (
        lastMsgRow?.cat &&
        Number.isFinite(Date.parse(lastMsgRow.cat)) &&
        Date.parse(lastMsgRow.cat) < Date.parse(createdAt)
      ) {
        createdAt = lastMsgRow.cat;
      }
    }
    return this.notice(
      "work:" + w.id,
      {
        kind: "result",
        audience,
        questions: [],
        title: this.safeLabel(w.to),
        task: short(w.text),
        text: short(text, 1200),
        project: target.project,
        entity: target.entity,
        ...(target.id ? { entityId: target.id } : {}),
        chat: w.conversationId,
        workId: w.id,
        from: this.safeLabel(w.from),
        to: this.safeLabel(w.to),
        status: w.status,
        createdAt,
        children: this.mail.children(w.id).map((child) => ({
          id: child.id,
          to: this.safeLabel(child.to),
          status: child.status,
          reason: child.reason,
        })),
      },
      [w.status, w.result, w.report?.summary, w.reason, []],
    );
  }

  syncWorkById(workId: string): boolean {
    const row = this.store.db
      .prepare("SELECT status, data FROM workspace_work WHERE id=?")
      .get(workId) as RawWorkRow | undefined;
    if (!row) return this.removeNotice("work:" + workId);
    return this.syncWorkResultReceipt(parseWorkRow(row));
  }

  /**
   * Synchronously project live `work`/`question`/`blocked` notices from live tables
   * and in-memory `pendingRequests`. Pure read-only (0 SQLite writes).
   */
  liveNotices(explicitPending?: Map<string, any>): any[] {
    const db = this.store.db;
    const pending = this.resolvePendingRequests(explicitPending);
    const receipts = new Map<string, { seq: number; read_seq: number; hold_seq: number }>();
    try {
      for (const row of db
        .prepare("SELECT topic,seq,read_seq,hold_seq FROM ux_live_receipts")
        .all() as Array<{ topic: string; seq: number; read_seq: number; hold_seq: number }>) {
        receipts.set(row.topic, row);
      }
    } catch {
      // Read-only fixture DBs created before ux_live_receipts existed simply have 0 live receipts.
    }

    const reqByChat = new Map<string, string[]>();
    for (const [rid, req] of pending) {
      if (typeof req?.conversationId !== "string" || !req.conversationId) continue;
      let list = reqByChat.get(req.conversationId);
      if (!list) {
        list = [];
        reqByChat.set(req.conversationId, list);
      }
      list.push(rid);
    }

    const conversations = this.store.conversations();
    const convById = new Map(conversations.map((c) => [c.id, c]));
    const uncertainByChat = new Map<string, string[]>();
    const uncertainStmt = db.prepare(
      `SELECT id FROM message_journal
        WHERE conversation_id=? AND json_extract(data,'$.status')='steer_uncertain'
        ORDER BY rowid`,
    );
    for (const c of conversations) {
      const rows = uncertainStmt.all(c.id) as Array<{ id: string }>;
      if (rows.length) {
        uncertainByChat.set(
          c.id,
          rows.map((r) => r.id),
        );
      }
    }

    const items: any[] = [];
    const applyReceipt = (topic: string, data: any, revision: unknown) => {
      const seq = liveSeq(topic, revision);
      const r = receipts.get(topic);
      const unread = !(r && r.seq === seq && r.read_seq >= seq);
      const held = Boolean(r && r.seq === seq && r.hold_seq === seq);
      return { ...data, topic, seq, unread, held };
    };

    for (const c of conversations) {
      const reqIds = reqByChat.get(c.id) || [];
      const questions = reqIds.length
        ? this.store.activitySummary(c.id, reqIds).questions
        : [];
      const uncertainIds = uncertainByChat.get(c.id) || [];
      let kind = "";
      let text = "";
      let revision: unknown = "";
      let lastTask: any;
      if (questions.length) {
        kind = "question";
        text = questions
          .map(
            (q) =>
              (q.body.params?.questions || [])
                .map((v: any) => v.question || v.header || "Response needed")
                .join("\n") || q.title,
          )
          .join("\n");
        revision = [kind, questions.map((q) => q.seq)];
      } else if (uncertainIds.length) {
        kind = "blocked";
        text = "Clarification sent without confirmation. Native history reconciliation required.";
        revision = [kind, uncertainIds];
      } else if (LIVE_CHAT_BLOCKED.has(c.status)) {
        kind = "blocked";
        text = c.error || "Work waiting to continue";
        revision = [kind, c.status, text];
      } else if (LIVE_CHAT_WORK.has(c.status)) {
        kind = "work";
        lastTask = this.latestUserTaskForChat(c.id);
        text = lastTask?.text || c.task || "Task in progress";
        revision = [kind, c.status, lastTask?.id];
      }
      if (!kind) continue;
      if (this.lastNonAssistantInputWorkId(c.id)) continue;
      if (!lastTask) lastTask = this.latestUserTaskForChat(c.id);
      const lastResult = this.latestResultForChat(c.id);
      const topic = "chat:" + c.id;
      items.push(
        applyReceipt(
          topic,
          {
            kind,
            text: short(text, 1200),
            title: c.entity || c.title,
            task: short(lastTask?.text || c.task),
            project: c.project,
            entity: c.entity,
            ...(c.entityId ? { entityId: c.entityId } : {}),
            chat: c.id,
            messageId: lastResult?.id,
            questions,
            status: c.status,
            retryAt: c.retryAt,
            createdAt: lastResult?.createdAt || c.updatedAt,
          },
          revision,
        ),
      );
    }

    for (const w of this.mail.activeWorks()) {
      const topic = "work:" + w.id;
      if (w.origin === "chat") {
        const c = w.conversationId ? convById.get(w.conversationId) : undefined;
        if (!c) continue;
        const kind = ["waiting_owner", "uncertain"].includes(w.status) ? "blocked" : "work";
        items.push(
          applyReceipt(
            topic,
            {
              kind,
              title: w.title || c.title,
              task: w.title,
              text: short(w.result || w.reason || w.text, 1200),
              project: c.project,
              entity: c.entity,
              ...(c.entityId ? { entityId: c.entityId } : {}),
              chat: c.id,
              workId: w.id,
              taskId: w.id,
              status: w.status,
              createdAt: new Date(w.updatedAt).toISOString(),
            },
            [w.status, w.result, w.reason],
          ),
        );
        continue;
      }
      const target = this.resolveWorkTarget(w, convById);
      const reqIds = w.conversationId ? reqByChat.get(w.conversationId) || [] : [];
      const questions =
        w.conversationId && reqIds.length
          ? this.store.activitySummary(w.conversationId, reqIds).questions
          : [];
      // Delegated child works waiting_owner escalate to their active parent task; skip duplicate live blocked notice on child lane.
      if (isChildWaitOwnedByActiveParent(this.store.db, w) && !questions.length) continue;
      const kind = questions.length
        ? "question"
        : ["waiting_owner", "uncertain"].includes(w.status)
          ? "blocked"
          : "work";
      const text = w.result || w.report?.summary || w.reason || w.text;
      items.push(
        applyReceipt(
          topic,
          {
            kind,
            questions,
            title: this.safeLabel(w.to),
            task: short(w.text),
            text: short(text, 1200),
            project: target.project,
            entity: target.entity,
            ...(target.id ? { entityId: target.id } : {}),
            chat: w.conversationId,
            workId: w.id,
            from: this.safeLabel(w.from),
            to: this.safeLabel(w.to),
            status: w.status,
            createdAt: new Date(w.updatedAt).toISOString(),
            children: this.mail.children(w.id).map((child) => ({
              id: child.id,
              to: this.safeLabel(child.to),
              status: child.status,
              reason: child.reason,
            })),
          },
          [
            w.status,
            w.result,
            w.report?.summary,
            w.reason,
            questions.map((q) => q.seq),
          ],
        ),
      );
    }

    items.sort(
      (a, b) =>
        String(b.createdAt || "").localeCompare(String(a.createdAt || "")) ||
        String(a.topic).localeCompare(String(b.topic)),
    );
    return items;
  }

  /**
   * Single-pass live snapshot sharing liveNotices + activeWorks + stale-close computation across
   * ETag validation, attentionSummary, and response enrichment on GET /api/insights?view=summary.
   */
  captureLiveSnapshot(
    isConversationRuntimeBusy?: (cid: string) => boolean,
    explicitPending?: Map<string, any>,
  ) {
    const live = this.liveNotices(explicitPending);
    const activeWorkById = new Map(this.mail.activeWorks().map((w) => [w.id, w]));
    const staleClosableIds = new Set<string>();
    const signature = live.map((item) => {
      const w = item.workId ? activeWorkById.get(item.workId) : undefined;
      const canCloseStale =
        w && item.status === "running" && this.mail.canCloseStaleRunning(w, isConversationRuntimeBusy)
          ? 1
          : 0;
      if (canCloseStale && item.workId) staleClosableIds.add(item.workId);
      return [
        item.topic,
        item.seq,
        item.kind,
        item.status ?? "",
        item.unread ? 1 : 0,
        item.held ? 1 : 0,
        canCloseStale,
        item.title ?? "",
        item.task ?? "",
        item.text ?? "",
        item.project ?? "",
        item.entity ?? "",
        item.retryAt ?? "",
        item.createdAt ?? "",
        item.from ?? "",
        item.to ?? "",
        item.children ?? null,
        Array.isArray(item.questions) ? item.questions.map((q: any) => [q?.seq ?? null, q?.title ?? ""]) : null,
      ];
    });
    return { live, signature, staleClosableIds };
  }

  /**
   * Read-only signature of live attention items + canCloseStale runtime state for HTTP ETag validation.
   */
  liveStateSignature(
    isConversationRuntimeBusy?: (cid: string) => boolean,
    explicitPending?: Map<string, any>,
  ) {
    return this.captureLiveSnapshot(isConversationRuntimeBusy, explicitPending).signature;
  }

  private mapDurableRow(r: any) {
    return {
      ...JSON.parse(r.data),
      topic: r.topic,
      seq: r.seq,
      unread: r.read_seq < r.seq,
      held: r.hold_seq === r.seq,
    };
  }

  attentionSummary(chat = "", from?: number, explicitPending?: Map<string, any>, precomputedLive?: any[]) {
    const db = this.store.db;
    const cursor = typeof from === "number" && Number.isSafeInteger(from) && from > 0 ? from : null;
    const active = "json_extract(a.data,'$.kind') IN ('work','question','blocked')";
    // Preserve exact messages-VIEW visibility (inner join on history_message_versions PK)
    // without materializing 6x json_each content projections per row.
    const opFrom =
      "message_journal m JOIN history_message_versions v ON v.message_namespace=m.history_namespace AND v.message_id=m.history_id AND v.version=m.history_version";
    const durableRows = db
      .prepare(
        `SELECT a.* FROM ux_attention a WHERE ${active} OR a.read_seq<a.seq OR a.hold_seq=a.seq
      OR (?<>'' AND json_extract(a.data,'$.chat')=? AND (a.topic LIKE 'work:%' OR json_extract(a.data,'$.messageId') IN (
        SELECT m.id FROM ${opFrom} WHERE m.conversation_id=? AND m.rowid>=COALESCE(?,(SELECT min(position) FROM (SELECT m.rowid AS position FROM ${opFrom} WHERE m.conversation_id=? ORDER BY m.rowid DESC LIMIT 60)))
      ))) ORDER BY a.seq DESC`,
      )
      .all(chat, chat, chat, cursor, chat) as any[];
    const durableCounts = db
      .prepare(
        `SELECT count(*) AS total,coalesce(sum(${active}),0) AS active,coalesce(sum(a.read_seq<a.seq),0) AS unread,coalesce(sum(a.hold_seq=a.seq),0) AS held,coalesce(sum(NOT(${active}) AND a.read_seq>=a.seq AND a.hold_seq<>a.seq),0) AS history FROM ux_attention a`,
      )
      .get() as { total: number; active: number; unread: number; held: number; history: number };

    const live = precomputedLive ?? this.liveNotices(explicitPending);
    const liveTopics = new Set(live.map((item) => item.topic));
    const filteredDurable = durableRows
      .filter((r) => !liveTopics.has(r.topic))
      .map((r) => this.mapDurableRow(r));

    // Subtract any durable rows shadowed by a live topic (rare: legacy chat:<id> result shadowed by live status).
    let shadowTotal = 0;
    let shadowActive = 0;
    let shadowUnread = 0;
    let shadowHeld = 0;
    let shadowHistory = 0;
    if (liveTopics.size) {
      const shadowed = db
        .prepare(
          `SELECT data, seq, read_seq, hold_seq FROM ux_attention WHERE topic IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify([...liveTopics])) as any[];
      for (const r of shadowed) {
        const parsed = JSON.parse(r.data);
        const isAct = ACTIVE_KINDS.has(parsed.kind);
        const isUnread = r.read_seq < r.seq;
        const isHeld = r.hold_seq === r.seq;
        shadowTotal++;
        if (isAct) shadowActive++;
        if (isUnread) shadowUnread++;
        if (isHeld) shadowHeld++;
        if (!isAct && !isUnread && !isHeld) shadowHistory++;
      }
    }

    let liveActive = 0;
    let liveUnread = 0;
    let liveHeld = 0;
    let liveHistory = 0;
    for (const item of live) {
      const isAct = ACTIVE_KINDS.has(item.kind);
      if (isAct) liveActive++;
      if (item.unread) liveUnread++;
      if (item.held) liveHeld++;
      if (!isAct && !item.unread && !item.held) liveHistory++;
    }

    return {
      items: [...live, ...filteredDurable],
      counts: {
        total: Number(durableCounts.total) - shadowTotal + live.length,
        active: Number(durableCounts.active) - shadowActive + liveActive,
        unread: Number(durableCounts.unread) - shadowUnread + liveUnread,
        held: Number(durableCounts.held) - shadowHeld + liveHeld,
        history: Number(durableCounts.history) - shadowHistory + liveHistory,
      },
    };
  }

  attention(project = "", explicitPending?: Map<string, any>) {
    const live = this.liveNotices(explicitPending).filter(
      (r) => !project || r.project === project,
    );
    const liveTopics = new Set(live.map((r) => r.topic));
    const durable = (
      this.store.db.prepare("SELECT * FROM ux_attention ORDER BY seq DESC").all() as any[]
    )
      .filter((r) => !liveTopics.has(r.topic))
      .map((r) => this.mapDurableRow(r))
      .filter((r) => !project || r.project === project);
    return [...live, ...durable];
  }

  attentionPage(
    options: { project?: string; kind?: string; limit?: number; beforeSeq?: number; cursor?: string } = {},
    explicitPending?: Map<string, any>,
  ) {
    const project = options.project ? String(options.project) : "";
    const kind = options.kind ? String(options.kind) : "";
    const limit = options.limit ?? 150;
    const liveAll = this.liveNotices(explicitPending).filter(
      (item) => (!project || item.project === project) && (!kind || item.kind === kind),
    );
    const liveTopics = new Set(liveAll.map((item) => item.topic));
    const baseConditions: string[] = [];
    const baseParams: any[] = [];
    if (project) {
      baseConditions.push("json_extract(data,'$.project')=?");
      baseParams.push(project);
    }
    if (kind) {
      baseConditions.push("json_extract(data,'$.kind')=?");
      baseParams.push(kind);
    }
    if (liveTopics.size) {
      baseConditions.push("topic NOT IN (SELECT value FROM json_each(?))");
      baseParams.push(JSON.stringify([...liveTopics]));
    }
    const baseWhere = baseConditions.length ? " WHERE " + baseConditions.join(" AND ") : "";
    const durableTotal = Number(
      (
        this.store.db.prepare("SELECT count(*) AS n FROM ux_attention" + baseWhere).get(...baseParams) as any
      )?.n || 0,
    );
    const total = liveAll.length + durableTotal;

    // Parse cursor:
    // - undefined / ""           -> live offset 0, then durable from start
    // - "live:<offset>" (n >= 1) -> live starting at <offset>, then durable from start
    // - "durable"                -> skip live, durable from start
    // - "<positive-int>" / beforeSeq -> skip live, durable WHERE seq < beforeSeq
    let mode: "live" | "durable_start" | "durable_before" = "live";
    let liveOffset = 0;
    let beforeSeq: number | undefined = options.beforeSeq;
    const rawCursor = options.cursor !== undefined ? String(options.cursor).trim() : "";
    if (rawCursor) {
      if (rawCursor === "durable") {
        mode = "durable_start";
      } else if (rawCursor.startsWith("live:")) {
        const n = Number(rawCursor.slice(5));
        if (!Number.isSafeInteger(n) || n < 1) {
          throw Object.assign(Error("Invalid page cursor"), { status: 400 });
        }
        mode = "live";
        liveOffset = n;
      } else {
        const n = Number(rawCursor);
        if (!Number.isSafeInteger(n) || n < 1) {
          throw Object.assign(Error("Invalid page cursor"), { status: 400 });
        }
        mode = "durable_before";
        beforeSeq = n;
      }
    } else if (beforeSeq !== undefined) {
      if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1) {
        throw Object.assign(Error("Invalid page cursor"), { status: 400 });
      }
      mode = "durable_before";
    }

    const liveSlice = mode === "live" ? liveAll.slice(liveOffset, liveOffset + limit) : [];
    const nextLiveOffset = liveOffset + liveSlice.length;
    const remainingLive = mode === "live" ? Math.max(0, liveAll.length - nextLiveOffset) : 0;
    const durableBudget = Math.max(0, limit - liveSlice.length);

    const pageConditions = [...baseConditions];
    const pageParams = [...baseParams];
    if (mode === "durable_before" && beforeSeq !== undefined) {
      pageConditions.push("seq<?");
      pageParams.push(beforeSeq);
    }
    const pageWhere = pageConditions.length ? " WHERE " + pageConditions.join(" AND ") : "";
    const durableRows =
      durableBudget > 0
        ? (this.store.db
            .prepare("SELECT * FROM ux_attention" + pageWhere + " ORDER BY seq DESC LIMIT ?")
            .all(...pageParams, durableBudget + 1) as any[])
        : [];
    const hasMoreDurable = durableRows.length > durableBudget;
    const durableSlice = durableRows.slice(0, durableBudget).map((r) => this.mapDurableRow(r));
    const items = [...liveSlice, ...durableSlice];

    let hasMore = false;
    let nextCursor: string | null = null;
    if (mode === "live" && remainingLive > 0) {
      hasMore = true;
      nextCursor = "live:" + nextLiveOffset;
    } else if (durableBudget === 0) {
      // Page filled purely with the final live items; continue into durable history if any exists.
      hasMore = durableTotal > 0;
      nextCursor = hasMore ? "durable" : null;
    } else {
      hasMore = hasMoreDurable;
      nextCursor = hasMore && durableSlice.length ? String(durableSlice.at(-1).seq) : null;
    }
    return { items, total, hasMore, nextCursor };
  }
}
