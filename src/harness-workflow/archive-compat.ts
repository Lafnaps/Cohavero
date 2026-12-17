import path from 'node:path';
import type {DatabaseSync, SQLInputValue} from 'node:sqlite';

type Row = Record<string, any>;
const archivePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const sessionPattern = /^[a-f0-9]{16}$/;
const imagePattern = /^([a-f0-9]{64})\.(png|jpg|webp|gif)$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const registered = new WeakSet<DatabaseSync>();
function fail(message: string, status = 400): never {throw Object.assign(new Error(message), {status});}
function parse(value: string): Row {try {return JSON.parse(value);} catch {return fail('Invalid imported archive metadata', 409);}}

export interface CanonicalArchiveImage {
  archive: string; name: string; path: string; originalRoot: string; relativePath: string;
  sha256: string; bytes: number; mime: string; artifact: {namespace: string; id: string};
}

/** Compatibility projection of the ONE canonical History database. No database/file opens,
 * operational writes, catalog fallback or native execution. Caller owns this connection.
 * Image paths are server-only metadata: caller must verify containment/symlinks/size/hash
 * against its trusted retained-artifact root before returning bytes to an HTTP client. */
export function createArchiveCompat(db: DatabaseSync) {
  const table = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const active = (tableName: string, alias: string, keys = ['namespace', 'id']) => !table('history_tombstones') ? '1=1'
    : `NOT EXISTS(SELECT 1 FROM history_tombstones t WHERE t.table_name='${tableName}' AND t.active=1 AND t.row_key_json=json_array(${keys.map(key => alias + '.' + key).join(',')}))`;
  if (!registered.has(db)) {
    // Same Unicode case folding and UTF-16 character budget as the old archive projection.
    db.function('cohavero_archive_fold_v1', {deterministic: true}, value => typeof value === 'string' ? value.toLocaleLowerCase() : '');
    db.function('cohavero_archive_chars_v1', {deterministic: true}, value => typeof value === 'string' ? value.length : 0);
    registered.add(db);
  }
  function snapshot<T>(read: () => T): T {
    if (db.isTransaction) return read();
    db.exec('BEGIN');
    try {const value = read(); db.exec('COMMIT'); return value;} catch (error) {db.exec('ROLLBACK'); throw error;}
  }
  function projectCheck(project?: string) {if (project && !uuid.test(project)) fail('Archive project must be a UUID');}
  function access(alias: string, project?: string) {
    projectCheck(project);
    return project ? {sql: ` AND (${alias}.project_id=? OR EXISTS(SELECT 1 FROM history_project_links l WHERE l.project_id=? AND l.conversation_namespace=${alias}.namespace AND l.conversation_id=${alias}.id AND ${active('history_project_links', 'l', ['project_id', 'conversation_namespace', 'conversation_id'])}))`, args: [project, project] as SQLInputValue[]}
      : {sql: '', args: [] as SQLInputValue[]};
  }
  function sessions(project?: string, archive?: string, sid?: string) {
    const scope = access('c', project), filters = [scope.sql], args = [...scope.args];
    if (archive) {filters.push(" AND json_extract(a.metadata_json,'$.legacySession.archive')=?"); args.push(archive);}
    if (sid) {filters.push(' AND c.id=?'); args.push(sid);}
    return db.prepare(`SELECT c.namespace,c.id,c.project_id,a.metadata_json,
      json_extract(a.metadata_json,'$.legacySession.archive') AS archive
      FROM history_conversations c JOIN history_artifacts a ON a.namespace=c.namespace||':sessions' AND a.id=c.id
      WHERE json_type(a.metadata_json,'$.legacySession')='object' AND ${active('history_conversations', 'c')}
        AND ${active('history_artifacts', 'a')}${filters.join('')}`).all(...args) as Row[];
  }
  function collection(base: string, archive: string) {
    const row = db.prepare(`SELECT a.* FROM history_artifacts a WHERE a.namespace=? AND a.id=? AND json_type(a.metadata_json,'$.legacyCollection')='object' AND ${active('history_artifacts', 'a')}`).get(base + ':collections', archive) as Row | undefined;
    if (!row) return null;
    const value = parse(row.metadata_json).legacyCollection;
    if (value?.id !== archive) fail('Imported collection identity mismatch', 409);
    return value as Row;
  }
  function sourceBase(session: Row) {
    const suffix = ':' + session.archive;
    if (!session.namespace.startsWith('catalog:') || !session.namespace.endsWith(suffix)) fail('Imported archive namespace mismatch', 409);
    return session.namespace.slice(0, -suffix.length);
  }
  function liveSessions(project?: string, archive?: string, sid?: string) {
    const rows: Array<Row & {collection: Row}> = [];
    for (const session of sessions(project, archive, sid)) {const c = collection(sourceBase(session), session.archive); if (c) rows.push({...session, collection: c});}
    return rows;
  }
  function uniqueSession(archive: string, sid: string, project?: string) {
    if (!archivePattern.test(archive) || !sessionPattern.test(sid)) fail('Invalid history catalog ID');
    const rows = liveSessions(project, archive, sid);
    if (rows.length > 1) fail('Archive conversation identity is ambiguous across imported sources', 409);
    if (!rows.length) fail('Archive conversation not found', 404);
    return rows[0];
  }
  function sessionMeta(session: Row, messages?: number) {
    const raw = parse(session.metadata_json), meta = raw.metadata || parse(raw.legacySession.metadata_json);
    if (meta.id !== session.id || meta.archive !== session.archive) fail('Imported session identity mismatch', 409);
    const links = db.prepare(`SELECT l.project_id FROM history_project_links l WHERE l.conversation_namespace=? AND l.conversation_id=? AND ${active('history_project_links', 'l', ['project_id', 'conversation_namespace', 'conversation_id'])} ORDER BY l.project_id`).all(session.namespace, session.id) as Row[];
    return {...meta, project: session.project_id, ...(messages === undefined ? {} : {messages}),
      ...(meta.sharedHistory ? {sharedHistory: {...meta.sharedHistory, projects: links.map(row => row.project_id)}} : {})};
  }
  function records(session: Row, query = '') {
    const namespace = session.namespace + ':records';
    // Delta inventory identifies the current source occurrence even when an edit preserves
    // the text/version. Retained evidence is not silently selected by insertion order.
    const hasCompact = table('history_archive_current_occurrences');
    const hasInventory = table('history_delta_source_rows');
    const current = hasCompact
      ? `EXISTS(SELECT 1 FROM history_archive_current_occurrences d WHERE d.source_namespace=o.source_namespace AND d.occurrence_id=o.occurrence_id)`
      : hasInventory
        ? `EXISTS(SELECT 1 FROM history_delta_source_rows d WHERE d.table_name='history_source_occurrences' AND d.row_key_json=json_array(o.source_namespace,o.occurrence_id))`
        : '0';
    // Keep only identities in the materialized sets. The unfiltered page reads raw
    // DTOs after LIMIT; only competing occurrences need whole-session byte comparison.
    const cte = `candidates AS MATERIALIZED (
      SELECT m.namespace,m.id,m.position,o.rowid AS occurrence_rowid,${current} AS is_current
      FROM history_current_messages m JOIN history_source_occurrences o ON o.message_namespace=m.namespace AND o.message_id=m.id AND o.message_version=m.version
      WHERE m.conversation_namespace=? AND m.conversation_id=? AND o.source_namespace=? AND o.source_surface='history_catalog'
        AND json_type(o.payload_json,'$.legacyRecord')='object' AND ${active('history_messages', 'm')}
        AND ${active('history_source_occurrences', 'o', ['source_namespace', 'occurrence_id'])}
    ), selected AS MATERIALIZED (SELECT * FROM candidates c WHERE c.is_current=1 OR NOT EXISTS(SELECT 1 FROM candidates newer WHERE newer.namespace=c.namespace AND newer.id=c.id AND newer.is_current=1))`;
    const q = query.trim().slice(0, 200).toLocaleLowerCase();
    const args: SQLInputValue[] = [session.namespace, session.id, namespace];
    if (q) {
      // Substring filtering must examine the selected raw DTO before pagination.
      // Preserve the old min(raw DTO) and ambiguity semantics for filtered results.
      return {metadataOnly:false, cte, args:[...args,q], sql:`WITH ${cte}, rows AS (
        SELECT s.namespace,s.id,s.position,min(json_extract(o.payload_json,'$.legacyRecord')) AS payload_json,
          count(DISTINCT json_extract(o.payload_json,'$.legacyRecord')) AS variants
        FROM selected s JOIN history_source_occurrences o ON o.rowid=s.occurrence_rowid GROUP BY s.namespace,s.id,s.position)
        SELECT *,cohavero_archive_chars_v1(json_extract(payload_json,'$.text')) AS chars FROM rows
        WHERE instr(cohavero_archive_fold_v1(json_extract(payload_json,'$.text')),?)>0`};
    }
    const grouped = `${cte}, record_ids AS MATERIALIZED (
      SELECT namespace,id,position,min(occurrence_rowid) AS occurrence_rowid,count(*) AS occurrences
      FROM selected GROUP BY namespace,id,position)`;
    return {metadataOnly:true, cte:grouped, args, sql:`WITH ${grouped}
      SELECT r.namespace,r.id,r.position,r.occurrence_rowid,
        CASE WHEN r.occurrences>1 THEN (SELECT count(DISTINCT json_extract(o.payload_json,'$.legacyRecord'))
          FROM selected s JOIN history_source_occurrences o ON o.rowid=s.occurrence_rowid
          WHERE s.namespace=r.namespace AND s.id=r.id) ELSE 1 END AS variants
      FROM record_ids r`};
  }
  function countRecords(session: Row) {
    return Number((db.prepare(`SELECT count(*) AS n FROM history_current_messages m WHERE conversation_namespace=? AND conversation_id=? AND ${active('history_messages', 'm')}`).get(session.namespace, session.id) as Row).n);
  }
  return {
    list(projectId: string) {
      return snapshot(() => {
        projectCheck(projectId);
        const rows = projectId ? liveSessions(projectId) : [], seen = new Set<string>(), coverage = new Map<string, Row>();
        const list: Row[] = [];
        for (const row of rows) {
          const key = row.archive + '/' + row.id;
          if (seen.has(key)) fail('Archive conversation identity is ambiguous across imported sources', 409);
          seen.add(key);
          const messages = countRecords(row);
          if (messages) list.push(sessionMeta(row, messages));
          if (row.collection.coverage_json) coverage.set(sourceBase(row) + '/' + row.archive, parse(row.collection.coverage_json));
        }
        if (!projectId) for (const row of db.prepare(`SELECT a.metadata_json FROM history_artifacts a WHERE json_type(a.metadata_json,'$.legacyCollection')='object' AND ${active('history_artifacts', 'a')}`).all() as Row[]) {
          const c = parse(row.metadata_json).legacyCollection; if (c.coverage_json) coverage.set(c.id, parse(c.coverage_json));
        }
        list.sort((a, b) => Number(b.kind === 'main') - Number(a.kind === 'main') || b.messages - a.messages || a.id.localeCompare(b.id));
        return {sessions: list, coverage: [...coverage.values()]};
      });
    },
    page(archive: string, sid: string, before = '', query = '', projectId?: string) {
      return snapshot(() => {
        const session = uniqueSession(archive, sid, projectId), rows = records(session, query);
        const summary = db.prepare(`SELECT count(*) AS total,max(variants) AS variants FROM (${rows.sql})`).get(...rows.args) as Row;
        if (summary.variants > 1) fail('Current archive source occurrence is ambiguous', 409);
        const total = Number(summary.total), forward = before === 'first' || before.startsWith('+'), number = before === 'first' ? 0 : Number(before);
        if (before && before !== 'first' && (!/^\+?\d+$/.test(before) || !Number.isSafeInteger(number) || number > total)) fail('Invalid archive cursor');
        let start = forward ? number : before ? number : total, end = start, chars = 0;
        const offset = forward ? start : total - end;
        const direction = forward ? 'ASC' : 'DESC';
        const pageSql = rows.metadataOnly ? `WITH ${rows.cte}, page_ids AS MATERIALIZED (
          SELECT namespace,id,position,occurrence_rowid FROM record_ids ORDER BY position ${direction} LIMIT 50 OFFSET ?)
          SELECT p.namespace,p.id,p.position,json_extract(o.payload_json,'$.legacyRecord') AS payload_json,
            cohavero_archive_chars_v1(json_extract(o.payload_json,'$.legacyRecord.text')) AS chars
          FROM page_ids p JOIN history_source_occurrences o ON o.rowid=p.occurrence_rowid ORDER BY p.position ${direction}`
          : `SELECT * FROM (${rows.sql}) ORDER BY position ${direction} LIMIT 50 OFFSET ?`;
        const candidates = db.prepare(pageSql).all(...rows.args, offset) as Row[];
        const messages: Row[] = [];
        for (const row of candidates) {
          if (messages.length && chars + row.chars > 200000) break;
          chars += row.chars; messages.push(parse(row.payload_json)); if (forward) end++; else start--;
        }
        if (!forward) messages.reverse();
        return {session: sessionMeta(session, countRecords(session)), messages, total, before: start > 0 ? String(start) : null, after: end < total ? '+' + end : null};
      });
    },
    image(archive: string, name: string, projectId?: string): CanonicalArchiveImage {
      return snapshot(() => {
        projectCheck(projectId);
        if (!archivePattern.test(archive) || !imagePattern.test(name)) fail('Invalid archive image');
        const matches = db.prepare(`SELECT a.* FROM history_artifacts a WHERE a.id=? AND json_extract(a.metadata_json,'$.legacyImage.archive')=? AND ${active('history_artifacts', 'a')}`).all(name, archive) as Row[];
        const rows = matches.map(row => ({row, image: parse(row.metadata_json).legacyImage, base: row.namespace.slice(0, -(':' + archive + ':images').length)}))
          .filter(item => item.row.namespace === item.base + ':' + archive + ':images' && collection(item.base, archive));
        if (rows.length > 1) fail('Archive image identity is ambiguous across imported sources', 409);
        if (!rows.length) fail('Archive image not found', 404);
        const {row, image, base} = rows[0], c = collection(base, archive)!;
        if (projectId && !liveSessions(projectId, archive).some(session => sourceBase(session) === base)) fail('Archive image not found', 404);
        const relative = image.relative_path;
        if (typeof c.original_root !== 'string' || !path.isAbsolute(c.original_root) || typeof relative !== 'string' || !relative || path.isAbsolute(relative) || relative.includes(':') || relative.includes('\0') || relative.split(/[\\/]/).some((part: string) => part === '..')) fail('Unsafe imported image path', 409);
        if (image.name !== name || image.sha256 !== name.slice(0, 64) || !Number.isSafeInteger(image.bytes) || image.bytes < 0 || image.bytes > 40 * 1024 * 1024) fail('Invalid imported image evidence', 409);
        const originalRoot = path.resolve(c.original_root), file = path.resolve(originalRoot, relative), within = path.relative(originalRoot, file);
        if (!within || within === '..' || within.startsWith('..' + path.sep) || path.isAbsolute(within)) fail('Unsafe imported image path', 409);
        return {archive, name, path: file, originalRoot, relativePath: relative, sha256: image.sha256, bytes: image.bytes,
          mime: ({png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif'} as Record<string, string>)[path.extname(name).slice(1)], artifact: {namespace: row.namespace, id: row.id}};
      });
    },
  };
}
