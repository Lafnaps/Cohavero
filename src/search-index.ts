import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.ts";
import type { WorkspaceMail } from "./workspace-mail.ts";
import type { EntitySpec, Profile } from "./types.ts";
import { allDurableMessageRevisions } from "./history-revision.ts";
import { parseWorkRow, type RawWorkRow } from "./workflow/work-row.ts";
import { CanonicalSearchProjection } from "./harness-workflow/canonical-search.ts";
import {
  canonicalMessageContext,
  canonicalEventContext,
  messageSemantic,
  searchSemanticSQL,
} from "./harness-workflow/conversation-history-view.ts";

const digest = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");

export function publicMessage(text: string) {
  // A resumed RUN may prepend its bootstrap to the owner's actual message.
  text = text.replace(/^[\s\S]*?\[AgentWorkspace message_id=[^\]]+\]\r?\n/, "");
  if (
    /^<(environment_context|permissions instructions|system-reminder)>/.test(
      text,
    )
  )
    return "";
  if (text.includes("RUN_KIT_LAUNCH:") && text.length > 1000) return "";
  return text;
}

export function transcriptMessage(row: any, includeImages = false) {
  let role = "",
    text = "",
    phase = "";
  if (row.type === "response_item" && row.payload?.type === "message") {
    role = row.payload.role;
    phase = row.payload.phase || "";
    text = (row.payload.content || [])
      .filter((x: any) =>
        ["input_text", "output_text", "text"].includes(x.type),
      )
      .map((x: any) => x.text || "")
      .join("\n");
  } else if (["assistant", "user"].includes(row.type) && row.message) {
    role = row.type;
    const content = row.message.content;
    text =
      typeof content === "string"
        ? content
        : (content || [])
            .filter((x: any) => x.type === "text")
            .map((x: any) => x.text)
            .join("\n");
    if (
      Array.isArray(content) &&
      content.some((x: any) => x.type === "tool_use")
    )
      phase = "commentary";
  }
  const originalText = text;
  text = publicMessage(text);
  const images: string[] = [];
  if (includeImages && (!originalText || text)) {
    const content = row.payload?.content || row.message?.content;
    for (const block of Array.isArray(content) ? content : []) {
      const src =
        block.type === "input_image"
          ? block.image_url
          : block.type === "image" && block.source?.type === "base64"
            ? "data:" + block.source.media_type + ";base64," + block.source.data
            : "";
      if (
        typeof src === "string" &&
        /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\r\n]+$/.test(src) &&
        src.length <= 4 * 1024 * 1024 &&
        images.length < 16
      )
        images.push(src);
    }
  }
  return ["user", "assistant"].includes(role) && (text || images.length)
    ? { role, text, phase, createdAt: row.timestamp || "", ...(includeImages ? { images } : {}) }
    : null;
}

/**
 * FTS5 search index (`ux_documents` + `ux_search`) and context/entry lookup,
 * supporting both standalone `search-index.sqlite` and embedded `workspace.sqlite`.
 */
export class SearchIndex {
  indexing = false;
  indexErrors: Record<string, string> = {};
  indexWarnings: Record<string, string> = {};
  canonicalSearch?: CanonicalSearchProjection;
  readonly searchDb: DatabaseSync;
  readonly externalContentFts: boolean;

  constructor(
    readonly store: Store,
    readonly searchDatabasePath = "",
  ) {
    if (searchDatabasePath && searchDatabasePath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(searchDatabasePath)), { recursive: true });
      const existed = fs.existsSync(searchDatabasePath);
      this.searchDb = new DatabaseSync(searchDatabasePath);
      if (!existed) this.searchDb.exec("PRAGMA page_size=16384;");
      this.searchDb.exec(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA cache_size=-32768; PRAGMA temp_store=MEMORY;",
      );
    } else {
      this.searchDb = store.db;
    }

    const existingDocs = !!this.searchDb
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ux_documents'")
      .get();
    if (!existingDocs) {
      // Fresh search store: External Content FTS5 (eliminates duplicate text storage & shadow rowid table).
      this.externalContentFts = true;
      this.searchDb.exec(`
        CREATE TABLE ux_documents(
          doc_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT UNIQUE NOT NULL,
          scope TEXT NOT NULL,
          project TEXT NOT NULL,
          entity TEXT NOT NULL,
          entity_id TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL,
          created_at TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          text TEXT NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX ux_documents_scope ON ux_documents(scope);
        CREATE INDEX ux_documents_entity_id ON ux_documents(entity_id);
        CREATE INDEX ux_documents_search_lookup ON ux_documents(doc_rowid,id,created_at,project,entity,entity_id,kind);
        CREATE VIRTUAL TABLE ux_search USING fts5(text, content='ux_documents', content_rowid='doc_rowid', tokenize='unicode61');
        CREATE TRIGGER ux_documents_ai AFTER INSERT ON ux_documents BEGIN
          INSERT INTO ux_search(rowid, text) VALUES(new.doc_rowid, new.text);
        END;
        CREATE TRIGGER ux_documents_ad AFTER DELETE ON ux_documents BEGIN
          INSERT INTO ux_search(ux_search, rowid, text) VALUES('delete', old.doc_rowid, old.text);
        END;
        CREATE TRIGGER ux_documents_au AFTER UPDATE OF text ON ux_documents WHEN old.text IS NOT new.text BEGIN
          INSERT INTO ux_search(ux_search, rowid, text) VALUES('delete', old.doc_rowid, old.text);
          INSERT INTO ux_search(rowid, text) VALUES(new.doc_rowid, new.text);
        END;
        CREATE TABLE IF NOT EXISTS ux_native_cursor(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      `);
    } else {
      const cols = (
        this.searchDb.prepare("PRAGMA table_info(ux_documents)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      const ftsRow = this.searchDb
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='ux_search'")
        .get() as { sql?: string } | undefined;
      this.externalContentFts =
        cols.includes("doc_rowid") &&
        cols.includes("text") &&
        !!ftsRow?.sql?.includes("content='ux_documents'");
      if (!this.externalContentFts) {
        throw Error("Legacy ux_documents search schema (without external-content FTS5) is no longer supported; rebuild search-index.sqlite");
      }
      if (!cols.includes("entity_id")) {
        this.searchDb.exec("ALTER TABLE ux_documents ADD COLUMN entity_id TEXT NOT NULL DEFAULT ''");
      }
      this.searchDb.exec(`
        CREATE INDEX IF NOT EXISTS ux_documents_scope ON ux_documents(scope);
        CREATE INDEX IF NOT EXISTS ux_documents_entity_id ON ux_documents(entity_id);
        CREATE INDEX IF NOT EXISTS ux_documents_search_lookup ON ux_documents(doc_rowid,id,created_at,project,entity,entity_id,kind);
        CREATE TRIGGER IF NOT EXISTS ux_documents_ai AFTER INSERT ON ux_documents BEGIN
          INSERT INTO ux_search(rowid, text) VALUES(new.doc_rowid, new.text);
        END;
        CREATE TRIGGER IF NOT EXISTS ux_documents_ad AFTER DELETE ON ux_documents BEGIN
          INSERT INTO ux_search(ux_search, rowid, text) VALUES('delete', old.doc_rowid, old.text);
        END;
        CREATE TRIGGER IF NOT EXISTS ux_documents_au AFTER UPDATE OF text ON ux_documents WHEN old.text IS NOT new.text BEGIN
          INSERT INTO ux_search(ux_search, rowid, text) VALUES('delete', old.doc_rowid, old.text);
          INSERT INTO ux_search(rowid, text) VALUES(new.doc_rowid, new.text);
        END;
        CREATE TABLE IF NOT EXISTS ux_native_cursor(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      `);
    }

    const searchMetaDdl =
      "CREATE INDEX ux_documents_search_meta ON ux_documents(doc_rowid,id,created_at,project,entity,entity_id,kind,scope,CASE WHEN json_valid(data) THEN json_extract(data,'$.canonicalRef.namespace') END,CASE WHEN json_valid(data) THEN json_extract(data,'$.canonicalRef.id') END,CASE WHEN json_valid(data) THEN json_extract(data,'$.canonicalRef.version') END)";
    const normSql = (s: string) => s.replace(/\s+/g, " ").trim();
    const oldMetaIdx = this.searchDb
      .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='ux_documents_search_meta'")
      .get() as { sql?: string } | undefined;
    if (!oldMetaIdx?.sql || normSql(oldMetaIdx.sql) !== normSql(searchMetaDdl)) {
      if (oldMetaIdx) this.searchDb.exec("DROP INDEX ux_documents_search_meta");
      this.searchDb.exec(searchMetaDdl);
    }

    this.canonicalSearch = new CanonicalSearchProjection(
      store.db,
      (id, value) => this.document(id, value),
      (id) => this.removeDocument(id),
    );
  }

  close() {
    if (this.searchDb !== this.store.db) {
      try {
        this.searchDb.close();
      } catch {}
    }
  }

  document(id: string, data: any) {
    const rawText = publicMessage(data.text || "");
    if (!rawText) {
      this.removeDocument(id);
      return;
    }
    const text =
      this.searchDb !== this.store.db && id.startsWith("native-event:")
        ? rawText.slice(0, 4096)
        : rawText;
    const fp = digest({ ...data, text });
    const old = this.searchDb
      .prepare("SELECT fingerprint, text FROM ux_documents WHERE id=?")
      .get(id) as { fingerprint: string; text: string } | undefined;
    if (old?.fingerprint === fp) return;
    const { text: _omittedText, ...metaOnly } = data;
    const encodedMeta = JSON.stringify({ ...metaOnly, id });
    const entityId = String(data.entityId || "");
    this.searchDb.exec("SAVEPOINT ux_document_write");
    try {
      if (old && old.text === text) {
        // Metadata-only update: avoid rewriting text so FTS5 trigger stays idle.
        this.searchDb
          .prepare(
            "UPDATE ux_documents SET scope=?, project=?, entity=?, entity_id=?, kind=?, created_at=?, fingerprint=?, data=? WHERE id=?",
          )
          .run(
            data.scope,
            data.project || "",
            data.entity || "",
            entityId,
            data.kind,
            data.createdAt || "",
            fp,
            encodedMeta,
            id,
          );
      } else {
        this.searchDb
          .prepare(
            `INSERT INTO ux_documents(id,scope,project,entity,entity_id,kind,created_at,fingerprint,text,data)
             VALUES(?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET
               scope=excluded.scope, project=excluded.project, entity=excluded.entity,
               entity_id=excluded.entity_id, kind=excluded.kind, created_at=excluded.created_at,
               fingerprint=excluded.fingerprint, text=excluded.text, data=excluded.data`,
          )
          .run(
            id,
            data.scope,
            data.project || "",
            data.entity || "",
            entityId,
            data.kind,
            data.createdAt || "",
            fp,
            text,
            encodedMeta,
          );
      }
      this.searchDb.exec("RELEASE ux_document_write");
    } catch (e) {
      this.searchDb.exec("ROLLBACK TO ux_document_write; RELEASE ux_document_write");
      throw e;
    }
  }

  removeDocument(id: string) {
    this.searchDb.prepare("DELETE FROM ux_documents WHERE id=?").run(id);
  }

  removeChatDocuments(chatId: string) {
    for (const row of this.searchDb.prepare("SELECT id FROM ux_documents WHERE scope=?").all("chat:" + chatId) as any[]) {
      this.removeDocument(row.id);
    }
  }

  pruneStaleDocuments() {
    const db = this.store.db;
    if (this.searchDb === db) {
      for (const row of db
        .prepare(
          "SELECT id FROM ux_documents WHERE (id LIKE 'message:%' AND NOT EXISTS(SELECT 1 FROM messages WHERE messages.id=substr(ux_documents.id,9))) OR (id LIKE 'work:%' AND NOT EXISTS(SELECT 1 FROM workspace_work WHERE workspace_work.id=substr(ux_documents.id,6)))",
        )
        .all() as any[]) {
        this.removeDocument(row.id);
      }
      return;
    }
    const validMessages = new Set(
      (db.prepare("SELECT 'message:'||id AS k FROM messages").all() as any[]).map((r) => r.k),
    );
    const validWorks = new Set(
      (db.prepare("SELECT 'work:'||id AS k FROM workspace_work").all() as any[]).map((r) => r.k),
    );
    for (const row of this.searchDb
      .prepare("SELECT id FROM ux_documents WHERE id LIKE 'message:%' OR id LIKE 'work:%'")
      .all() as any[]) {
      if (
        (row.id.startsWith("message:") && !validMessages.has(row.id)) ||
        (row.id.startsWith("work:") && !validWorks.has(row.id))
      ) {
        this.removeDocument(row.id);
      }
    }
  }

  search(query: string, filters: Record<string, string> = {}) {
    return this.searchPage(query, filters).items;
  }

  searchPage(query: string, filters: Record<string, string> = {}) {
    const terms = query.trim().match(/[\p{L}\p{N}_-]+/gu)?.slice(0, 16) || [];
    const limit = filters.limit ? Number(filters.limit) : 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw Object.assign(Error("Invalid page size"), { status: 400 });
    const searchCoverage =
      typeof this.searchProjectionStatus === "function"
        ? this.searchProjectionStatus()
        : { contentSource: "legacy_native", upToDate: false };
    if (!terms.length) return { searchCoverage, items: [], hasMore: false, nextCursor: null };
    const explicit = (value: string | undefined) => {
      if (!value) return "";
      if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value)))
        throw Object.assign(Error("Date must include a timezone"), { status: 400 });
      return new Date(value).toISOString();
    };
    const after = explicit(filters.afterUtc) || filters.after || "";
    const before =
      explicit(filters.beforeUtcExclusive) ||
      (filters.before ? new Date(Date.parse(filters.before + "T00:00:00Z") + 86400000).toISOString() : "");
    if (after && before && Date.parse(after) >= Date.parse(before))
      throw Object.assign(Error("Invalid date range"), { status: 400 });
    const scope = digest({
      terms,
      project: filters.project || "",
      entity: filters.entity || "",
      entityId: filters.entityId || "",
      kind: filters.kind || "",
      after,
      before,
    });
    const sdb = this.searchDb ?? this.store.db;
    const rowCol = this.externalContentFts ? "doc_rowid" : "rowid";
    const ftsJoin = this.externalContentFts ? "ON d.doc_rowid=ux_search.rowid" : "ON d.id=ux_search.id";
    let maxRow = Number((sdb.prepare(`SELECT coalesce(max(${rowCol}),0) AS n FROM ux_documents`).get() as any).n);
    let last: string[] | null = null;
    if (filters.cursor) {
      let c: any;
      try {
        if (filters.cursor.length > 4096) throw Error();
        c = JSON.parse(Buffer.from(filters.cursor, "base64url").toString());
      } catch {
        throw Object.assign(Error("Invalid search cursor"), { status: 400 });
      }
      if (
        c.v !== 1 ||
        c.scope !== scope ||
        !Number.isSafeInteger(c.maxRow) ||
        c.maxRow < 0 ||
        !Array.isArray(c.last) ||
        c.last.length !== 2 ||
        !c.last.every((x: any) => typeof x === "string")
      )
        throw Object.assign(Error("Cursor belongs to a different search"), { status: 400 });
      maxRow = c.maxRow;
      last = c.last;
    }
    const expression = terms.map((t) => '"' + t.replaceAll('"', '""') + '"*').join(" AND ");
    const conditions = ["ux_search MATCH ?", `d.${rowCol}<=?`];
    const params: any[] = [expression, maxRow];
    for (const key of ["project", "entity"] as const)
      if (filters[key]) {
        conditions.push("d." + key + "=?");
        params.push(filters[key]);
      }
    if (filters.entityId) {
      conditions.push(this.externalContentFts ? "d.entity_id=?" : "json_extract(d.data,'$.entityId')=?");
      params.push(filters.entityId);
    }
    if (filters.kind) {
      conditions.push("(" + searchSemanticSQL + ")=?");
      params.push(filters.kind);
    }
    if (after) {
      conditions.push("d.created_at>=?");
      params.push(after);
    }
    if (before) {
      conditions.push("d.created_at<?");
      params.push(before);
    }
    const aliases =
      sdb === this.store.db &&
      !!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_message_aliases'").get();
    const externalAliases =
      sdb !== this.store.db &&
      !!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_message_aliases'").get();
    const pageCondition = last ? " AND (d.created_at<? OR (d.created_at=? AND d.id<?))" : "";
    const pageParams = last ? [last[0], last[0], last[1]] : [];
    // Rank only proved copies within the requested project/entity/query. The
    // cursor applies afterwards: applying it before grouping would expose the
    // second profile on the next page. Different raw variants remain visible.
    let rows: Array<{ data: string; text?: string; id: string; created_at: string }>;
    const textCol = this.externalContentFts ? ", d.text" : "";
    if (externalAliases) {
      const hasMetaIdx =
        !filters.kind &&
        !!sdb.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='ux_documents_search_meta'").get();
      const metaJoinHint = hasMetaIdx ? " INDEXED BY ux_documents_search_meta" : "";
      const nsExpr = "CASE WHEN json_valid(d.data) THEN json_extract(d.data,'$.canonicalRef.namespace') END";
      const cidExpr = "CASE WHEN json_valid(d.data) THEN json_extract(d.data,'$.canonicalRef.id') END";
      const verExpr = "CASE WHEN json_valid(d.data) THEN json_extract(d.data,'$.canonicalRef.version') END";
      const candidates = sdb
        .prepare(
          `SELECT d.id, d.created_at, d.scope, (${nsExpr}) AS ns, (${cidExpr}) AS cid, (${verExpr}) AS ver
           FROM ux_search JOIN ux_documents d${metaJoinHint} ${ftsJoin}
           WHERE ${conditions.join(" AND ")}`,
        )
        .all(...params) as Array<{
        id: string;
        created_at: string;
        scope: string;
        ns: string | null;
        cid: string | null;
        ver: number | null;
      }>;

      const refs: Array<{ k: string; ns: string; id: string; v: number }> = [];
      const seenRefs = new Set<string>();
      for (const r of candidates) {
        if (r.ns == null || r.cid == null || r.ver == null) continue;
        const k = `${r.ns}\0${r.cid}\0${r.ver}`;
        if (seenRefs.has(k)) continue;
        seenRefs.add(k);
        refs.push({ k, ns: r.ns, id: r.cid, v: r.ver });
      }
      const aliasByRef = new Map<string, { logical_id: string; variant_id: string | null }>();
      if (refs.length) {
        const aliasStmt = this.store.db.prepare(`
          SELECT json_extract(q.value,'$.k') AS k,
                 a.logical_id,
                 coalesce(wa.variant_id, a.variant_id) AS variant_id
          FROM json_each(?) q
          JOIN history_message_aliases a
            ON a.message_namespace=json_extract(q.value,'$.ns')
           AND a.message_id=json_extract(q.value,'$.id')
           AND a.message_version=json_extract(q.value,'$.v')
          LEFT JOIN history_web_native_links l
            ON l.native_namespace=a.message_namespace
           AND l.native_id=a.message_id
           AND l.native_version=a.message_version
          LEFT JOIN history_message_aliases wa
            ON wa.message_namespace=l.web_namespace
           AND wa.message_id=l.web_id
           AND wa.message_version=l.web_version
        `);
        for (let off = 0; off < refs.length; off += 2000) {
          for (const hit of aliasStmt.all(JSON.stringify(refs.slice(off, off + 2000))) as any[]) {
            if (!aliasByRef.has(hit.k))
              aliasByRef.set(hit.k, { logical_id: hit.logical_id, variant_id: hit.variant_id });
          }
        }
      }
      const compareSqliteBinary = (a: string, b: string): number => {
        if (a === b) return 0;
        const len = Math.min(a.length, b.length);
        for (let i = 0; i < len; i++) {
          const ca = a.charCodeAt(i),
            cb = b.charCodeAt(i);
          if (ca !== cb) {
            return ca < 0xd800 && cb < 0xd800
              ? ca - cb
              : Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
          }
        }
        return a.length - b.length;
      };
      const best = new Map<string, { id: string; created_at: string; scope: string }>();
      for (const r of candidates) {
        const hit =
          r.ns != null && r.cid != null && r.ver != null
            ? aliasByRef.get(`${r.ns}\0${r.cid}\0${r.ver}`)
            : undefined;
        const k = hit ? `${hit.logical_id}\0${hit.variant_id || r.id}` : r.id;
        const prev = best.get(k);
        const rRank = String(r.scope || "").startsWith("chat:") ? 0 : 1;
        const pRank = prev ? (String(prev.scope || "").startsWith("chat:") ? 0 : 1) : 2;
        const cmpCreated = prev ? compareSqliteBinary(r.created_at, prev.created_at) : 1;
        const cmpId = prev && cmpCreated === 0 ? compareSqliteBinary(r.id, prev.id) : 0;
        if (
          !prev ||
          rRank < pRank ||
          (rRank === pRank && (cmpCreated > 0 || (cmpCreated === 0 && cmpId > 0)))
        ) {
          best.set(k, r);
        }
      }
      const filtered: Array<{ id: string; created_at: string }> = [];
      for (const item of best.values()) {
        if (!last) {
          filtered.push(item);
        } else {
          const cmpCreated = compareSqliteBinary(item.created_at, last[0]);
          if (cmpCreated < 0 || (cmpCreated === 0 && compareSqliteBinary(item.id, last[1]) < 0)) {
            filtered.push(item);
          }
        }
      }
      filtered.sort(
        (a, b) => compareSqliteBinary(b.created_at, a.created_at) || compareSqliteBinary(b.id, a.id),
      );
      const pageIds = filtered.slice(0, limit + 1).map((x) => x.id);
      rows = pageIds.length
        ? (sdb
            .prepare(
              `SELECT d.data${textCol}, d.id, d.created_at FROM ux_documents d WHERE d.id IN (SELECT value FROM json_each(?)) ORDER BY d.created_at DESC, d.id DESC`,
            )
            .all(JSON.stringify(pageIds)) as any[])
        : [];
    } else {
      const searchJoinHint =
        !aliases &&
        !filters.kind &&
        !!sdb.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='ux_documents_search_lookup'").get()
          ? " INDEXED BY ux_documents_search_lookup"
          : "";
      rows = (
        aliases
          ? sdb.prepare(`WITH matching AS MATERIALIZED (
        SELECT d.id,d.created_at,row_number() OVER (
          PARTITION BY coalesce(a.logical_id,d.id),coalesce(wa.variant_id,a.variant_id,d.id)
          ORDER BY CASE WHEN d.scope LIKE 'chat:%' THEN 0 ELSE 1 END,d.created_at DESC,d.id DESC) AS copy_rank
        FROM ux_search JOIN ux_documents d ${ftsJoin}
        LEFT JOIN history_message_aliases a ON a.message_namespace=json_extract(d.data,'$.canonicalRef.namespace') AND a.message_id=json_extract(d.data,'$.canonicalRef.id') AND a.message_version=json_extract(d.data,'$.canonicalRef.version')
        LEFT JOIN history_web_native_links l ON l.native_namespace=a.message_namespace AND l.native_id=a.message_id AND l.native_version=a.message_version
        LEFT JOIN history_message_aliases wa ON wa.message_namespace=l.web_namespace AND wa.message_id=l.web_id AND wa.message_version=l.web_version
        WHERE ${conditions.join(" AND ")}
      ), shortlist AS MATERIALIZED (SELECT d.id,d.created_at FROM matching d WHERE copy_rank=1${pageCondition} ORDER BY d.created_at DESC,d.id DESC LIMIT ?)
        SELECT d.data${textCol},s.id,s.created_at FROM shortlist s JOIN ux_documents d ON d.id=s.id ORDER BY s.created_at DESC,s.id DESC`)
          : sdb.prepare(`WITH shortlist AS MATERIALIZED (
        SELECT d.id,d.created_at FROM ux_search JOIN ux_documents d${searchJoinHint} ${ftsJoin}
        WHERE ${conditions.join(" AND ")}${pageCondition} ORDER BY d.created_at DESC,d.id DESC LIMIT ?
      ) SELECT d.data${textCol},s.id,s.created_at FROM shortlist s JOIN ux_documents d ON d.id=s.id ORDER BY s.created_at DESC,s.id DESC`)
      ).all(...params, ...pageParams, limit + 1) as any[];
    }
    const hasMore = rows.length > limit,
      page = rows.slice(0, limit);
    const items = page.map((r) => {
      const d = JSON.parse(r.data),
        fullText = this.externalContentFts ? String(r.text ?? d.text ?? "") : String(d.text ?? "");
      const pos = fullText.toLocaleLowerCase().indexOf(terms[0].toLocaleLowerCase());
      return {
        ...d,
        kind: messageSemantic(d),
        semanticKind: messageSemantic(d),
        ...(this.canonicalSearch ? { searchCoverage } : {}),
        ...(d.scope?.startsWith("native:") && !d.canonicalRef
          ? { legacyProjection: true, mapping: "unresolved_retained_original_link" }
          : {}),
        text: undefined,
        excerpt: fullText.slice(Math.max(0, pos - 100), Math.max(0, pos - 100) + 700),
      };
    });
    return {
      searchCoverage,
      items,
      hasMore,
      nextCursor: hasMore
        ? Buffer.from(
            JSON.stringify({ v: 1, scope, maxRow, last: [page.at(-1)!.created_at, page.at(-1)!.id] }),
          ).toString("base64url")
        : null,
    };
  }

  context(id: string, radius = 5) {
    if (!Number.isSafeInteger(radius) || radius < 0 || radius > 25)
      throw Object.assign(Error("Invalid context size"), { status: 400 });
    const entry = this.entry(id),
      repo = this.store.canonical?.history;
    if (entry.canonicalObservation && repo)
      return { ...canonicalEventContext(repo, entry.canonicalObservation, radius), entryId: id };
    if (entry.canonicalRef && repo)
      return { ...canonicalMessageContext(repo, entry.canonicalRef, radius), entryId: id };
    // The journal is the only operational-to-canonical mapping authority.
    if (
      entry.chat &&
      entry.messageId &&
      this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='message_journal'").get()
    ) {
      const j = this.store.db
        .prepare("SELECT history_namespace,history_id,history_version FROM message_journal WHERE id=? AND conversation_id=?")
        .get(entry.messageId, entry.chat) as any;
      if (j && repo)
        return {
          ...canonicalMessageContext(
            repo,
            { namespace: j.history_namespace, id: j.history_id, version: j.history_version },
            radius,
          ),
          entryId: id,
        };
    }
    if (entry.chat && entry.messageId) {
      const target = this.store.db
        .prepare("SELECT rowid AS position,data FROM messages WHERE id=? AND conversation_id=?")
        .get(entry.messageId, entry.chat) as any;
      if (target) {
        const read = (r: any) => ({ ...JSON.parse(r.data), position: r.position, source: "operational" });
        const before = this.store.db
          .prepare("SELECT rowid AS position,data FROM messages WHERE conversation_id=? AND rowid<? ORDER BY rowid DESC LIMIT ?")
          .all(entry.chat, target.position, radius + 1) as any[];
        const after = this.store.db
          .prepare("SELECT rowid AS position,data FROM messages WHERE conversation_id=? AND rowid>? ORDER BY rowid ASC LIMIT ?")
          .all(entry.chat, target.position, radius + 1) as any[];
        const c = this.store.get(entry.chat);
        return {
          mapping: "operational_exact",
          entryId: id,
          target: read(target),
          conversation: { id: c.id, project: c.project, entity: c.entity, title: c.title },
          items: [...before.slice(0, radius).reverse(), target, ...after.slice(0, radius)].map(read),
          beforeAvailable: before.length > radius,
          afterAvailable: after.length > radius,
          sources: null,
        };
      }
    }
    return {
      mapping: "legacy_unresolved",
      entryId: id,
      target: entry,
      conversation: null,
      items: [],
      beforeAvailable: false,
      afterAvailable: false,
      sources: null,
      reason: "Exact source conversation for this saved record is not confirmed. Record is available without a synthetic link.",
    };
  }

  entry(id: string) {
    const row = this.searchDb
      .prepare(
        this.externalContentFts
          ? "SELECT data, text FROM ux_documents WHERE id=?"
          : "SELECT data FROM ux_documents WHERE id=?",
      )
      .get(id) as any;
    if (!row) throw Object.assign(Error("Entry not found"), { status: 404 });
    const parsed = JSON.parse(row.data);
    const value = this.externalContentFts ? { ...parsed, text: row.text } : parsed;
    return this.canonicalSearch && value.scope?.startsWith("native:") && !value.canonicalRef
      ? { ...value, legacyProjection: true, mapping: "unresolved_retained_original_link" }
      : value;
  }

  searchProjectionStatus() {
    return this.canonicalSearch?.status() ?? { contentSource: "legacy_native", upToDate: false };
  }

  async indexNative(specs: EntitySpec[], _allProfiles?: Profile[] | (() => Profile[])) {
    if (this.indexing) return;
    this.indexing = true;
    try {
      this.canonicalSearch?.step(specs);
    } finally {
      this.indexing = false;
    }
  }

  private indexMessageDoc(
    m: any,
    c: any,
    journalRef?: { history_namespace: string; history_id: string; history_version: number } | null,
  ) {
    const j =
      journalRef !== undefined
        ? journalRef
        : (this.store.db
            .prepare(
              "SELECT history_namespace,history_id,history_version FROM message_journal WHERE id=? AND conversation_id=?",
            )
            .get(m.id, c.id) as any);
    this.document("message:" + m.id, {
      ...m,
      ...(j
        ? { canonicalRef: { namespace: j.history_namespace, id: j.history_id, version: j.history_version } }
        : {}),
      text: m.displayText || m.text,
      scope: "chat:" + c.id,
      project: c.project,
      entity: c.entity,
      entityId: c.entityId || "",
      title: c.title,
      kind: messageSemantic(m),
      chat: c.id,
      messageId: m.id,
    });
  }

  private indexWorkDoc(w: any, mail: WorkspaceMail) {
    if (w.origin === "chat" || (w.parent && w.status === "completed")) {
      this.removeDocument("work:" + w.id);
      return;
    }
    let target: { id?: string; project: string; entity: string };
    try {
      target = mail.entity(w.to);
    } catch {
      target = { id: w.to, project: "", entity: w.to };
    }
    let title: string;
    try {
      title = mail.label(w.to);
    } catch {
      title = w.to;
    }
    this.document("work:" + w.id, {
      scope: "work:" + w.id,
      project: target.project,
      entity: target.entity,
      entityId: target.id || "",
      kind: "work",
      title,
      text: w.text + (w.result ? "\n\nResult:\n" + w.result : ""),
      chat: w.conversationId,
      workId: w.id,
      status: w.status,
      createdAt: new Date(w.updatedAt).toISOString(),
    });
  }

  private checkedMsgRev = new Map<string, number>();

  /**
   * Decoupled FTS5 incremental synchronization driven by `history_read_revisions`,
   * conversation metadata hashes, work signatures, and optional in-process dirty hints.
   * Never takes a write lock on `workspace.sqlite` when `searchDb !== store.db`.
   */
  syncFromStore(
    mail: WorkspaceMail,
    hint?: { messages?: Set<string>; chats?: Set<string>; works?: Set<string> },
  ) {
    const cursorKey = "__search_sync_v2__";
    const journalCursorPrefix = "__journal_sig__:";
    const db = this.store.db;
    const selectCursorStmt = this.searchDb.prepare("SELECT data FROM ux_native_cursor WHERE id=?");
    const upsertCursorStmt = this.searchDb.prepare(
      "INSERT INTO ux_native_cursor(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
    );
    const deleteCursorStmt = this.searchDb.prepare("DELETE FROM ux_native_cursor WHERE id=?");
    const hasDraftsTable = !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_streaming_drafts'")
      .get();
    let selectJournalByChatStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
    const isDraftByIdStmt = hasDraftsTable
      ? db.prepare("SELECT 1 FROM message_streaming_drafts WHERE id=?")
      : null;
    const selectWorkByIdStmt = db.prepare("SELECT status, data FROM workspace_work WHERE id=?");
    const selectDocIdsByScopeStmt = this.searchDb.prepare(
      "SELECT id FROM ux_documents WHERE scope=? AND id LIKE 'message:%'",
    );

    const readJournalMap = (cid: string) => {
      if (!selectJournalByChatStmt) {
        selectJournalByChatStmt = db.prepare(
          hasDraftsTable
            ? `SELECT j.id, j.history_namespace, j.history_id, j.history_version, j.data, (d.id IS NOT NULL) AS is_draft
               FROM message_journal j
               LEFT JOIN message_streaming_drafts d ON d.id=j.id
               WHERE j.conversation_id=?
               ORDER BY j.rowid`
            : `SELECT id, history_namespace, history_id, history_version, data, 0 AS is_draft
               FROM message_journal
               WHERE conversation_id=?
               ORDER BY rowid`,
        );
      }
      const rows = selectJournalByChatStmt.all(cid) as Array<{
        id: string;
        history_namespace: string;
        history_id: string;
        history_version: number;
        data: string;
        is_draft: number;
      }>;
      const refs = new Map<string, { history_namespace: string; history_id: string; history_version: number }>();
      const draftIds = new Set<string>();
      const sigs: Record<string, string> = {};
      for (const r of rows) {
        if (r.is_draft) {
          draftIds.add(r.id);
          continue;
        }
        refs.set(r.id, {
          history_namespace: r.history_namespace,
          history_id: r.history_id,
          history_version: r.history_version,
        });
        sigs[r.id] = createHash("sha256")
          .update(`${r.history_namespace}\0${r.history_id}\0${r.history_version}\0${r.data}`)
          .digest("hex")
          .slice(0, 16);
      }
      return { refs, draftIds, sigs };
    };

    const readPrevJournalSigs = (cid: string): Record<string, string> | null => {
      const row = selectCursorStmt.get(journalCursorPrefix + cid) as { data: string } | undefined;
      if (!row?.data) return null;
      try {
        const parsed = JSON.parse(row.data);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch {}
      return null;
    };

    const rawPrev = selectCursorStmt.get(cursorKey) as { data: string } | undefined;
    let prev: {
      version: number;
      revKind?: "journal" | "messages";
      chatMsgRev: Record<string, number>;
      chatMetaHash: Record<string, string>;
      workSig: Record<string, string>;
    } | null = null;
    if (rawPrev?.data) {
      try {
        const parsed = JSON.parse(rawPrev.data);
        if (parsed?.version === 2) prev = parsed;
      } catch {}
    }

    const { durable, revisions: msgRevs } = allDurableMessageRevisions(db);
    const nextRevKind: "journal" | "messages" = durable ? "journal" : "messages";
    const conversations = this.store.conversations();
    const convById = new Map(conversations.map((c) => [c.id, c]));
    const nextChatMsgRev: Record<string, number> = {};
    const nextChatMetaHash: Record<string, string> = {};
    for (const c of conversations) {
      nextChatMsgRev[c.id] = msgRevs.get(c.id) || 0;
      nextChatMetaHash[c.id] = digest([c.title, c.project, c.entity, c.entityId || ""]);
    }

    const workRows = db
      .prepare(
        `SELECT id, status, json_extract(data,'$.updatedAt') AS updatedAt, json_extract(data,'$.origin') AS origin, parent
         FROM workspace_work`,
      )
      .all() as Array<{ id: string; status: string; updatedAt: number | null; origin: string | null; parent: string | null }>;
    const nextWorkSig: Record<string, string> = {};
    for (const row of workRows) {
      if (row.origin === "chat" || (row.parent && row.status === "completed")) continue;
      nextWorkSig[row.id] = `${row.status}:${row.updatedAt ?? 0}`;
    }

    if (!prev) {
      this.searchDb.exec("BEGIN IMMEDIATE");
      try {
        for (const c of conversations) {
          const { refs, draftIds, sigs } = readJournalMap(c.id);
          for (const m of this.store.messages(c.id)) {
            if (draftIds.has(m.id)) continue;
            this.indexMessageDoc(m, c, refs.get(m.id) ?? null);
          }
          upsertCursorStmt.run(journalCursorPrefix + c.id, JSON.stringify(sigs));
          this.checkedMsgRev.set(c.id, nextChatMsgRev[c.id] || 0);
        }
        for (const id of Object.keys(nextWorkSig)) {
          const row = selectWorkByIdStmt.get(id) as RawWorkRow | undefined;
          if (row) this.indexWorkDoc(parseWorkRow(row), mail);
        }
        this.pruneStaleDocuments();
        upsertCursorStmt.run(
          cursorKey,
          JSON.stringify({
            version: 2,
            revKind: nextRevKind,
            chatMsgRev: nextChatMsgRev,
            chatMetaHash: nextChatMetaHash,
            workSig: nextWorkSig,
          }),
        );
        this.searchDb.exec("COMMIT");
      } catch (error) {
        try {
          this.searchDb.exec("ROLLBACK");
        } catch {}
        throw error;
      }
      return;
    }

    const prevRevKind: "journal" | "messages" = prev.revKind === "journal" ? "journal" : "messages";
    const revKindChanged = prevRevKind !== nextRevKind;
    const metaChangedChats = new Set<string>();
    const deletedChats = new Set<string>();
    const revChangedChats = new Set<string>();
    for (const c of conversations) {
      if (prev.chatMetaHash[c.id] !== nextChatMetaHash[c.id]) metaChangedChats.add(c.id);
      const nextRev = nextChatMsgRev[c.id] || 0;
      const prevRev = revKindChanged ? -1 : (prev.chatMsgRev[c.id] || 0);
      if (prevRev !== nextRev && this.checkedMsgRev.get(c.id) !== nextRev) {
        revChangedChats.add(c.id);
      }
    }
    for (const oldId of Object.keys(prev.chatMetaHash)) {
      if (!convById.has(oldId)) deletedChats.add(oldId);
    }

    const changedWorkIds = new Set<string>(hint?.works || []);
    const removedWorkIds = new Set<string>();
    for (const [id, sig] of Object.entries(nextWorkSig)) {
      if (prev.workSig[id] !== sig) changedWorkIds.add(id);
    }
    for (const oldId of Object.keys(prev.workSig)) {
      if (!(oldId in nextWorkSig)) removedWorkIds.add(oldId);
    }

    // Diff rev-changed chats against lightweight message_journal metadata FIRST so live streaming
    // draft churn (message_streaming_drafts) never triggers full chat scans or searchDb writes.
    const incrementalPlans = new Map<
      string,
      {
        fullScan: boolean;
        refs: Map<string, { history_namespace: string; history_id: string; history_version: number }>;
        draftIds: Set<string>;
        sigs: Record<string, string>;
        changedIds: string[];
        removedIds: string[];
      }
    >();
    const effectiveRevChats = new Set<string>();
    for (const cid of revChangedChats) {
      if (metaChangedChats.has(cid)) continue;
      const { refs, draftIds, sigs } = readJournalMap(cid);
      const prevSigs = readPrevJournalSigs(cid);
      if (!prevSigs) {
        incrementalPlans.set(cid, { fullScan: true, refs, draftIds, sigs, changedIds: [], removedIds: [] });
        effectiveRevChats.add(cid);
        continue;
      }
      const changedIds: string[] = [];
      const removedIds: string[] = [];
      for (const [mid, sig] of Object.entries(sigs)) {
        if (prevSigs[mid] !== sig) changedIds.push(mid);
      }
      for (const oldMid of Object.keys(prevSigs)) {
        if (!(oldMid in sigs)) removedIds.push(oldMid);
      }
      if (changedIds.length || removedIds.length) {
        incrementalPlans.set(cid, { fullScan: false, refs, draftIds, sigs, changedIds, removedIds });
        effectiveRevChats.add(cid);
      } else {
        // Remember this verified revision in memory so quiet subsequent syncs read 0 rows
        // without opening a write transaction on searchDb (115-V2-P2-04).
        this.checkedMsgRev.set(cid, nextChatMsgRev[cid] || 0);
      }
    }

    const hintMessages = new Set<string>(hint?.messages || []);
    const hintedMsgsLoaded = new Map<string, any>();
    for (const mid of hintMessages) {
      if (isDraftByIdStmt?.get(mid)) continue;
      const m = this.store.message(mid);
      if (m && (metaChangedChats.has(m.conversationId) || revChangedChats.has(m.conversationId))) continue;
      hintedMsgsLoaded.set(mid, m);
    }

    if (
      !revKindChanged &&
      !metaChangedChats.size &&
      !deletedChats.size &&
      !effectiveRevChats.size &&
      !changedWorkIds.size &&
      !removedWorkIds.size &&
      !hintedMsgsLoaded.size
    ) {
      return;
    }

    this.searchDb.exec("BEGIN IMMEDIATE");
    try {
      for (const cid of deletedChats) {
        this.removeChatDocuments(cid);
        deleteCursorStmt.run(journalCursorPrefix + cid);
      }
      for (const cid of metaChangedChats) {
        const c = convById.get(cid);
        if (!c) continue;
        const { refs, draftIds, sigs } = readJournalMap(cid);
        const validIds = new Set<string>();
        for (const m of this.store.messages(cid)) {
          if (draftIds.has(m.id)) continue;
          validIds.add("message:" + m.id);
          this.indexMessageDoc(m, c, refs.get(m.id) ?? null);
        }
        for (const row of selectDocIdsByScopeStmt.all("chat:" + cid) as Array<{ id: string }>) {
          if (!validIds.has(row.id)) this.removeDocument(row.id);
        }
        upsertCursorStmt.run(journalCursorPrefix + cid, JSON.stringify(sigs));
      }
      for (const cid of effectiveRevChats) {
        const c = convById.get(cid);
        const plan = incrementalPlans.get(cid);
        if (!c || !plan) continue;
        if (plan.fullScan) {
          const validIds = new Set<string>();
          for (const m of this.store.messages(cid)) {
            if (plan.draftIds.has(m.id)) continue;
            validIds.add("message:" + m.id);
            this.indexMessageDoc(m, c, plan.refs.get(m.id) ?? null);
          }
          for (const row of selectDocIdsByScopeStmt.all("chat:" + cid) as Array<{ id: string }>) {
            if (!validIds.has(row.id)) this.removeDocument(row.id);
          }
        } else {
          for (const mid of plan.changedIds) {
            const m = this.store.message(mid);
            if (m) this.indexMessageDoc(m, c, plan.refs.get(mid) ?? null);
            else this.removeDocument("message:" + mid);
          }
          for (const mid of plan.removedIds) {
            this.removeDocument("message:" + mid);
          }
        }
        upsertCursorStmt.run(journalCursorPrefix + cid, JSON.stringify(plan.sigs));
      }
      for (const [mid, m] of hintedMsgsLoaded) {
        if (!m) {
          this.removeDocument("message:" + mid);
        } else {
          const c = convById.get(m.conversationId);
          if (c) this.indexMessageDoc(m, c);
        }
      }
      for (const wid of removedWorkIds) {
        this.removeDocument("work:" + wid);
      }
      for (const wid of changedWorkIds) {
        const row = selectWorkByIdStmt.get(wid) as RawWorkRow | undefined;
        if (row) this.indexWorkDoc(parseWorkRow(row), mail);
        else this.removeDocument("work:" + wid);
      }
      // Only advance chatMsgRev for chats we actually synced cleanly (streaming-only rev bumps stay
      // harmlessly pending until the draft settles in message_journal).
      const persistedChatMsgRev: Record<string, number> = revKindChanged ? {} : { ...prev.chatMsgRev };
      for (const cid of deletedChats) {
        delete persistedChatMsgRev[cid];
        this.checkedMsgRev.delete(cid);
      }
      for (const c of conversations) {
        if (revKindChanged || !revChangedChats.has(c.id) || metaChangedChats.has(c.id) || effectiveRevChats.has(c.id)) {
          persistedChatMsgRev[c.id] = nextChatMsgRev[c.id];
          this.checkedMsgRev.set(c.id, nextChatMsgRev[c.id] || 0);
        }
      }
      upsertCursorStmt.run(
        cursorKey,
        JSON.stringify({
          version: 2,
          revKind: nextRevKind,
          chatMsgRev: persistedChatMsgRev,
          chatMetaHash: nextChatMetaHash,
          workSig: nextWorkSig,
        }),
      );
      this.searchDb.exec("COMMIT");
    } catch (error) {
      try {
        this.searchDb.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }
}
