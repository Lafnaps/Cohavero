import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync, backup} from 'node:sqlite';
import {zstdCompressSync, zstdDecompressSync, constants} from 'node:zlib';
import {checkContentOperation, type ContentOptions} from './content-storage.ts';
import {installStorageReferenceRevision, bumpStorageReferenceRevision} from './storage-reference-revision.ts';

/**
 * Immutable block-compressed Cold History store (cohavero-cold-history:v1).
 *
 * Key guarantees (FINAL-PLAN-STORAGE-AND-ENTITYID.md + AUDIT-PLAN-REV2.md):
 *  - P0-1: Lossless addressable reads for non-head versions, occurrences, observations, events, gemini_raw.
 *  - P0-2 & P1-2: Two-phase main-CAS generation publication; logical locators inside immutable blocks
 *    resolved through mutable locator tables (rebased safely on restore without repacking blocks);
 *    exhaustive cold_references verified independently against decoded block JSON.
 *  - P1-1: Hot+cold immutability checks and atomic re-hydration when new main FKs target cold versions.
 *  - P2-1: Hard 4 MiB decompression bound with automatic multi-part chunking for any single item > 3.5 MiB.
 *  - Fail-closed: if storage_cold_store is bound in main, missing/corrupt/foreign cold DB throws 409.
 */

export const COLD_HISTORY_FORMAT = '1';
export const COLD_HISTORY_KIND = 'cohavero-cold-history';
export const MAX_COLD_BLOCK_RAW_BYTES = 4 * 1024 * 1024;
const MULTIPART_THRESHOLD_BYTES = 3_500_000;
const MULTIPART_CHUNK_BYTES = 2 * 1024 * 1024;
const DEFAULT_BLOCK_ITEMS = 128;
const DEFAULT_BLOCK_TARGET_BYTES = 512 * 1024;

export type ColdKind = 'message_version' | 'source_occurrence' | 'observation' | 'event' | 'gemini_raw';
export type ColdRefKind = 'v4' | 'v5' | 'artifact' | 'event_body' | 'raw_file';
export type ColdLocatorKind = 'v4_store' | 'v5_archive' | 'raw_root';

export interface MainColdBinding {
  main_uuid: string;
  cold_uuid: string;
  database_path: string;
  generation: number;
  index_sha256: string;
  updated_at: string;
}

export interface ColdReferenceRecord {
  refKind: ColdRefKind;
  refKey: string;
  refJson: string;
}

export interface ColdItemInput {
  kind: ColdKind;
  key1: string;
  key2: string;
  key3?: string;
  convNs?: string;
  convId?: string;
  auxKey?: string;
  origRowid?: number;
  payload: Record<string, unknown>;
}

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const uuidRe = /^[a-f0-9-]{36}$/i;
const hexRe = /^[a-f0-9]{64}$/;
function fail(msg: string, status = 409): never {
  throw Object.assign(Error('Cold history: ' + msg), {status});
}

export function coldDatabasePath(workspaceFile: string): string {
  return path.join(path.dirname(path.resolve(workspaceFile)), 'cold-history.sqlite');
}

function noLinks(file: string, missing = false) {
  let current = path.parse(path.resolve(file)).root;
  for (const part of path.resolve(file).slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) fail('linked database path');
    } catch (e: any) {
      if (missing && e.code === 'ENOENT') return;
      throw e;
    }
  }
}

const COLD_SCHEMA = `
CREATE TABLE IF NOT EXISTS cold_meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS cold_blocks(
  block_id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ('message_version','source_occurrence','observation','event','gemini_raw')),
  generation INTEGER NOT NULL CHECK(generation>=1),
  codec TEXT NOT NULL CHECK(codec IN ('zstd','raw')),
  item_count INTEGER NOT NULL CHECK(item_count>=1),
  raw_bytes INTEGER NOT NULL CHECK(raw_bytes>=1 AND raw_bytes<=4194304),
  raw_sha256 TEXT NOT NULL CHECK(length(raw_sha256)=64),
  stored_sha256 TEXT NOT NULL CHECK(length(stored_sha256)=64),
  refs_sha256 TEXT NOT NULL CHECK(length(refs_sha256)=64),
  data BLOB NOT NULL CHECK(length(data)>=1 AND length(data)<=4194304)
) STRICT;
CREATE TRIGGER IF NOT EXISTS cold_blocks_immutable BEFORE UPDATE ON cold_blocks BEGIN
  SELECT RAISE(ABORT, 'Immutable cold history block');
END;
CREATE TABLE IF NOT EXISTS cold_index(
  kind TEXT NOT NULL,
  key1 TEXT NOT NULL,
  key2 TEXT NOT NULL,
  key3 TEXT NOT NULL DEFAULT '',
  conv_ns TEXT NOT NULL DEFAULT '',
  conv_id TEXT NOT NULL DEFAULT '',
  aux_key TEXT NOT NULL DEFAULT '',
  orig_rowid INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL CHECK(generation>=1),
  block_id INTEGER NOT NULL REFERENCES cold_blocks(block_id),
  item_index INTEGER NOT NULL CHECK(item_index>=0),
  part_count INTEGER NOT NULL DEFAULT 1 CHECK(part_count>=1),
  item_sha256 TEXT NOT NULL CHECK(length(item_sha256)=64),
  PRIMARY KEY(kind, key1, key2, key3)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS cold_blocks_gen ON cold_blocks(generation);
CREATE INDEX IF NOT EXISTS cold_index_conv ON cold_index(kind, conv_ns, conv_id, orig_rowid) WHERE conv_id <> '';
CREATE INDEX IF NOT EXISTS cold_index_aux ON cold_index(kind, aux_key, key1, key2, key3) WHERE aux_key <> '';
CREATE TABLE IF NOT EXISTS cold_references(
  block_id INTEGER NOT NULL REFERENCES cold_blocks(block_id),
  generation INTEGER NOT NULL CHECK(generation>=1),
  ref_kind TEXT NOT NULL CHECK(ref_kind IN ('v4','v5','shared','artifact','event_body','raw_file')),
  ref_key TEXT NOT NULL,
  ref_json TEXT NOT NULL CHECK(json_valid(ref_json)),
  PRIMARY KEY(block_id, ref_kind, ref_key)
) STRICT;
CREATE INDEX IF NOT EXISTS cold_references_gen ON cold_references(generation);
CREATE TABLE IF NOT EXISTS cold_locators(
  locator_kind TEXT NOT NULL CHECK(locator_kind IN ('v4_store','v5_archive','shared_pool','raw_root')),
  logical_id TEXT NOT NULL,
  physical_path TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(metadata_json)),
  PRIMARY KEY(locator_kind, logical_id)
) STRICT;
CREATE TABLE IF NOT EXISTS cold_positions(
  table_name TEXT PRIMARY KEY,
  max_orig_rowid INTEGER NOT NULL CHECK(max_orig_rowid>=0)
) STRICT;
`;

export function installMainColdStoreTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS storage_cold_store(
    id INTEGER PRIMARY KEY CHECK(id=1),
    main_uuid TEXT NOT NULL,
    cold_uuid TEXT NOT NULL,
    database_path TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK(generation>=0),
    index_sha256 TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;`);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_reference_revision'").get()) {
    installStorageReferenceRevision(db);
  }
}

export function mainColdBinding(db: DatabaseSync): MainColdBinding | null {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_cold_store'").get();
  if (!exists) return null;
  const row = db.prepare('SELECT main_uuid,cold_uuid,database_path,generation,index_sha256,updated_at FROM storage_cold_store WHERE id=1').get() as any;
  return row ? {
    main_uuid: String(row.main_uuid),
    cold_uuid: String(row.cold_uuid),
    database_path: String(row.database_path),
    generation: Number(row.generation),
    index_sha256: String(row.index_sha256),
    updated_at: String(row.updated_at),
  } : null;
}

export function mainDatabaseUuid(db: DatabaseSync): string {
  const hasContent = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_content_store'").get();
  if (hasContent) {
    const row = db.prepare('SELECT main_uuid FROM storage_content_store WHERE id=1').get() as any;
    if (row?.main_uuid && uuidRe.test(row.main_uuid)) return String(row.main_uuid);
  }
  const hasCold = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_cold_store'").get();
  if (hasCold) {
    const row = db.prepare('SELECT main_uuid FROM storage_cold_store WHERE id=1').get() as any;
    if (row?.main_uuid && uuidRe.test(row.main_uuid)) return String(row.main_uuid);
  }
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_store_meta'").get();
  if (hasMeta) {
    const row = db.prepare("SELECT value FROM harness_store_meta WHERE key='main_uuid'").get() as any;
    if (row?.value && uuidRe.test(row.value)) return String(row.value);
  }
  return randomUUID();
}

export function canonicalJson(value: unknown): string {
  const order = (v: any): any => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (Array.isArray(v)) return v.map(order);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, order(v[k])]));
    }
    return null;
  };
  return JSON.stringify(order(value));
}

const LOCATOR_PREFIX = '@locator:';

/**
 * Strip mutable physical paths from typed storage descriptors inside immutable cold blocks,
 * replacing them with stable logical locator tokens (`@locator:<kind>:<id>`) and recording
 * the physical path in `cold_locators` so restore can rebase paths without repacking cold blocks.
 */
const JSON_TEXT_COLS = new Set(['blocks_json', 'payload_json', 'body', 'metadata_json']);

export function externalizeColdLocators(
  value: unknown,
  locators: Map<string, {kind: ColdLocatorKind; logicalId: string; physicalPath: string}>,
): unknown {
  const visit = (v: any): any => {
    if (!v || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(visit);
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v)) {
      if (JSON_TEXT_COLS.has(k) && typeof child === 'string' && child.includes('cohavero-')) {
        try {
          const parsed = JSON.parse(child);
          const next = visit(parsed);
          out[k] = JSON.stringify(next);
          continue;
        } catch {}
      }
      out[k] = visit(child);
    }
    if (out.format === 'cohavero-sqlite' && out.version === 4 && typeof out.storeId === 'string' && typeof out.database === 'string') {
      if (!out.database.startsWith(LOCATOR_PREFIX)) {
        locators.set(`v4_store:${out.storeId}`, {kind: 'v4_store', logicalId: out.storeId, physicalPath: out.database});
        out.database = `${LOCATOR_PREFIX}v4_store:${out.storeId}`;
      }
    } else if (out.format === 'cohavero-native-archive' && out.version === 5 && typeof out.archiveId === 'string' && typeof out.file === 'string') {
      if (!out.file.startsWith(LOCATOR_PREFIX)) {
        locators.set(`v5_archive:${out.archiveId}`, {kind: 'v5_archive', logicalId: out.archiveId, physicalPath: out.file});
        out.file = `${LOCATOR_PREFIX}v5_archive:${out.archiveId}`;
      }
    }
    return out;
  };
  return visit(value);
}

/**
 * Re-hydrate `@locator:` tokens back into live physical paths using `main` registries and `cold_locators`.
 */
export function resolveColdLocators(
  value: unknown,
  mainDb: DatabaseSync,
  coldDb: DatabaseSync,
): unknown {
  const resolveToken = (token: string): string => {
    if (!token.startsWith(LOCATOR_PREFIX)) return token;
    const rest = token.slice(LOCATOR_PREFIX.length);
    const colon = rest.indexOf(':');
    if (colon < 1) fail('malformed cold locator token');
    const kind = rest.slice(0, colon) as ColdLocatorKind;
    const tail = rest.slice(colon + 1);
    if (kind === 'v4_store') {
      const hasMain = mainDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_content_store'").get();
      if (hasMain) {
        const row = mainDb.prepare('SELECT database_path FROM storage_content_store WHERE id=1 AND store_id=?').get(tail) as any;
        if (row?.database_path) return String(row.database_path);
      }
      const loc = coldDb.prepare("SELECT physical_path FROM cold_locators WHERE locator_kind='v4_store' AND logical_id=?").get(tail) as any;
      if (loc?.physical_path) return String(loc.physical_path);
      fail('unresolved cold v4 locator: ' + tail);
    }
    if (kind === 'v5_archive') {
      const hasMain = mainDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_native_archives'").get();
      if (hasMain) {
        const row = mainDb.prepare('SELECT file FROM history_native_archives WHERE archive_id=?').get(tail) as any;
        if (row?.file) return String(row.file);
      }
      const loc = coldDb.prepare("SELECT physical_path FROM cold_locators WHERE locator_kind='v5_archive' AND logical_id=?").get(tail) as any;
      if (loc?.physical_path) return String(loc.physical_path);
      fail('unresolved cold v5 locator: ' + tail);
    }
    fail('unsupported cold locator kind: ' + kind);
  };

  const visit = (v: any): any => {
    if (!v || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(visit);
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v)) {
      if (JSON_TEXT_COLS.has(k) && typeof child === 'string' && child.includes(LOCATOR_PREFIX)) {
        try {
          const parsed = JSON.parse(child);
          const next = visit(parsed);
          out[k] = JSON.stringify(next);
          continue;
        } catch {}
      }
      out[k] = visit(child);
    }
    if (out.format === 'cohavero-sqlite' && out.version === 4 && typeof out.database === 'string' && out.database.startsWith(LOCATOR_PREFIX)) {
      out.database = resolveToken(out.database);
    } else if (out.format === 'cohavero-native-archive' && out.version === 5 && typeof out.file === 'string' && out.file.startsWith(LOCATOR_PREFIX)) {
      out.file = resolveToken(out.file);
    }
    return out;
  };
  return visit(value);
}

/**
 * Exhaustively extract all storage & artifact references from a decoded cold item.
 * Used identically during write, TS verification, GC reachability, and mirrored in Python verifier.
 */
export function extractColdReferencesFromObject(value: unknown): ColdReferenceRecord[] {
  const map = new Map<string, ColdReferenceRecord>();
  const add = (refKind: ColdRefKind, refKey: string, payload: unknown) => {
    const id = `${refKind}\0${refKey}`;
    if (!map.has(id)) map.set(id, {refKind, refKey, refJson: canonicalJson(payload)});
  };
  const walk = (v: any) => {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    // Check typed storage descriptors
    if (v.format === 'cohavero-sqlite' && v.version === 4 && typeof v.storeId === 'string' && typeof v.objectId === 'string') {
      add('v4', `${v.storeId}:${v.objectId}`, v);
    } else if (v.format === 'cohavero-native-archive' && v.version === 5 && typeof v.archiveId === 'string') {
      const key = `${v.archiveId}:${v.archiveOffset ?? 0}:${v.logicalBytes ?? 0}:${v.logicalSha256 ?? ''}`;
      add('v5', key, v);
    } else if (typeof v.format === 'string' && v.format.startsWith('cohavero-')) {
      add('raw_file', `${v.format}:${v.logicalSha256 ?? v.file ?? ''}`, v);
    }
    // Check nested JSON strings (e.g., blocks_json, payload_json, body)
    for (const jsonCol of ['blocks_json', 'payload_json', 'body', 'metadata_json']) {
      if (typeof v[jsonCol] === 'string' && v[jsonCol].length > 2) {
        const s = v[jsonCol] as string;
        if (s.includes('cohavero-') || s.includes('artifact') || s.includes('Artifact') || s.includes('objectId') || s.includes('fullBody')) {
          try {
            walk(JSON.parse(s));
          } catch {}
        }
      }
    }
    // Check artifact references
    for (const field of ['payloadArtifact', 'artifact', 'sourceArtifact', 'attachmentArtifact', 'rawPayloadRef']) {
      const ref = v[field];
      if (ref && typeof ref === 'object' && typeof ref.namespace === 'string' && typeof ref.id === 'string' && ref.namespace && ref.id) {
        add('artifact', JSON.stringify([ref.namespace, ref.id]), {namespace: ref.namespace, id: ref.id});
      }
    }
    // Check fullBody event URL
    if (typeof v.fullBody === 'string' && /^\/api\/conversations\/[0-9a-f-]{36}\/event-body\/[0-9a-f-]{36}$/i.test(v.fullBody)) {
      add('event_body', v.fullBody, {url: v.fullBody});
    }
    for (const child of Object.values(v)) {
      if (child && typeof child === 'object') walk(child);
    }
  };
  walk(value);
  return [...map.values()].sort((a, b) => (a.refKind + '\0' + a.refKey).localeCompare(b.refKind + '\0' + b.refKey));
}

export function computeRefsSha256(refs: ColdReferenceRecord[]): string {
  const sorted = [...refs].sort((a, b) => (a.refKind + '\0' + a.refKey).localeCompare(b.refKind + '\0' + b.refKey));
  return sha256(JSON.stringify(sorted.map(r => [r.refKind, r.refKey, r.refJson])));
}

export function computeColdIndexSha256(coldDb: DatabaseSync, maxGen: number): string {
  const h = createHash('sha256');
  for (const r of coldDb.prepare(
    'SELECT block_id, kind, generation, codec, item_count, raw_bytes, raw_sha256, stored_sha256, refs_sha256 FROM cold_blocks WHERE generation<=? ORDER BY block_id',
  ).iterate(maxGen) as Iterable<any>) {
    h.update('B:');
    h.update(JSON.stringify([r.block_id, r.kind, r.generation, r.codec, r.item_count, r.raw_bytes, r.raw_sha256, r.stored_sha256, r.refs_sha256]));
    h.update('\n');
  }
  for (const r of coldDb.prepare(
    'SELECT kind, key1, key2, key3, conv_ns, conv_id, aux_key, orig_rowid, generation, block_id, item_index, part_count, item_sha256 FROM cold_index WHERE generation<=? ORDER BY kind, key1, key2, key3',
  ).iterate(maxGen) as Iterable<any>) {
    h.update('I:');
    h.update(JSON.stringify([r.kind, r.key1, r.key2, r.key3, r.conv_ns, r.conv_id, r.aux_key, r.orig_rowid, r.generation, r.block_id, r.item_index, r.part_count, r.item_sha256]));
    h.update('\n');
  }
  return h.digest('hex');
}

function decodeColdBlock(row: {
  block_id: number;
  codec: string;
  raw_bytes: number;
  raw_sha256: string;
  stored_sha256: string;
  data: Uint8Array;
}): any[] {
  if (!(row.data instanceof Uint8Array) || row.data.length < 1 || row.data.length > MAX_COLD_BLOCK_RAW_BYTES) {
    fail('cold block physical bounds');
  }
  if (sha256(row.data) !== row.stored_sha256) fail('cold block stored checksum mismatch: ' + row.block_id);
  if (!Number.isSafeInteger(row.raw_bytes) || row.raw_bytes < 1 || row.raw_bytes > MAX_COLD_BLOCK_RAW_BYTES) {
    fail('cold block raw size exceeds 4 MiB bound');
  }
  let raw: Buffer;
  if (row.codec === 'raw') {
    raw = Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength);
  } else if (row.codec === 'zstd') {
    raw = zstdDecompressSync(row.data, {
      maxOutputLength: MAX_COLD_BLOCK_RAW_BYTES,
      params: {[constants.ZSTD_d_windowLogMax]: 26},
    });
  } else {
    fail('unsupported cold block codec');
  }
  if (raw.length !== row.raw_bytes || sha256(raw) !== row.raw_sha256) {
    fail('cold block decoded checksum mismatch: ' + row.block_id);
  }
  const parsed = JSON.parse(raw.toString('utf8'));
  if (!Array.isArray(parsed)) fail('cold block root is not an array');
  return parsed;
}

// Bounded decoded block LRU cache (never skips generation/UUID validation against main)
const coldBlockCache = new Map<string, {items: any[]; bytes: number}>();
let coldBlockCacheBytes = 0;
const MAX_COLD_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_COLD_CACHE_ENTRIES = 64;

export function clearColdHistoryCache() {
  coldBlockCache.clear();
  coldBlockCacheBytes = 0;
  closeColdReadStores();
}

interface IdleColdReader {
  db: DatabaseSync;
  coldUuid: string;
  mainUuid: string;
  pin: string;
  timer: ReturnType<typeof setTimeout>;
  maxRowidByKind: Map<string, number>;
}
const idleColdReaders = new Map<string, IdleColdReader>();

function filePin(database: string): string {
  noLinks(database);
  const s = fs.lstatSync(database, {bigint: true});
  if (!s.isFile()) fail('cold database is not regular file');
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

export function closeColdReadStores(database?: string) {
  for (const [key, entry] of idleColdReaders) {
    if (database && key !== path.resolve(database)) continue;
    clearTimeout(entry.timer);
    try { entry.db.close(); } catch {}
    idleColdReaders.delete(key);
  }
}

function canonicalPhysicalPath(file: string): string {
  const abs = path.resolve(file);
  try {
    const real = fs.realpathSync.native(abs);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    const parts: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return process.platform === 'win32' ? abs.toLowerCase() : abs;
      parts.unshift(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync.native(cur);
        const joined = path.join(realParent, ...parts);
        return process.platform === 'win32' ? joined.toLowerCase() : joined;
      } catch {}
    }
  }
}

function fileInodeId(file: string): string {
  const st = fs.lstatSync(file, {bigint: true});
  if (!st.isFile()) fail('main database is not a regular file');
  return String(st.ino);
}

/**
 * Audit R3/R4 P0-1 & P1-1: Verify single provable physical main owner AND non-missing bound cold store
 * BEFORE opening any writable cold transaction or modifying any file!
 */
export function assertWritableColdBinding(mainDb: DatabaseSync, requestedColdPath?: string): void {
  const mainFile = (mainDb.prepare('PRAGMA database_list').all() as any[]).find(r => r.name === 'main')?.file;
  const existingBinding = mainColdBinding(mainDb);
  const expectedLocalCold = mainFile ? path.resolve(coldDatabasePath(mainFile)) : null;
  const databasePath = path.resolve(requestedColdPath ?? existingBinding?.database_path ?? (expectedLocalCold ?? ''));
  if (!databasePath) return;
  if (expectedLocalCold && !samePhysicalPath(databasePath, expectedLocalCold)) {
    fail('Main/cold database path differs from local main directory; verified restore rebasing required');
  }
  if (existingBinding && !samePhysicalPath(existingBinding.database_path, databasePath)) {
    fail('Main/cold database path differs; verified restore rebasing required');
  }
  const existed = fs.existsSync(databasePath);
  if (existingBinding && existingBinding.generation > 0 && !existed) {
    fail(`Bound cold-history.sqlite missing for published generation ${existingBinding.generation}; refusing to recreate empty replacement: ${databasePath}`);
  }
  if (existed && mainFile) {
    const coldDb = new DatabaseSync(databasePath, {readOnly: true});
    try {
      coldDb.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000;');
      const hasMeta = !!coldDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cold_meta'").get();
      if (!hasMeta) fail('Existing cold-history.sqlite lacks cold_meta table');
      const meta = Object.fromEntries((coldDb.prepare('SELECT key,value FROM cold_meta').all() as any[]).map(r => [r.key, r.value]));
      if (meta.format !== COLD_HISTORY_FORMAT || meta.kind !== COLD_HISTORY_KIND) {
        fail('Existing cold-history.sqlite has incompatible format/kind');
      }
      if (existingBinding && (meta.mainUuid !== existingBinding.main_uuid || meta.coldUuid !== existingBinding.cold_uuid)) {
        fail('Existing cold-history.sqlite UUID/main binding differs from main database');
      }
      if (!meta.ownerMainPath || !samePhysicalPath(meta.ownerMainPath, mainFile)) {
        fail('Cold history database is owned by a different physical main database file; verified rebasing required');
      }
      if (!meta.ownerMainIno || meta.ownerMainIno !== fileInodeId(mainFile)) {
        fail('Cold history database main file identity (inode) differs from recorded owner; verified rebasing required');
      }
    } finally {
      coldDb.close();
    }
  }
}

/**
 * Audit R4 P0-1: Explicitly rebind a verified cold-history.sqlite to a newly relocated/compacted
 * physical main database file (refuses if cold has uncommitted generations or index_sha256 mismatch).
 */
export function rebaseColdOwner(
  mainDb: DatabaseSync,
  targetColdPath: string,
  options: {finalMainPath?: string; mainInodeFile?: string} = {},
): void {
  const mainFile = (mainDb.prepare('PRAGMA database_list').all() as any[]).find(r => r.name === 'main')?.file;
  const binding = mainColdBinding(mainDb);
  if (!binding) return;
  const absCold = path.resolve(targetColdPath);
  if (!fs.existsSync(absCold)) fail('Cannot rebase missing cold-history.sqlite: ' + absCold);
  const ownerPathSource = options.finalMainPath ? path.resolve(options.finalMainPath) : (mainFile ? path.resolve(mainFile) : '');
  const inodeSource = options.mainInodeFile ? path.resolve(options.mainInodeFile) : (mainFile ? path.resolve(mainFile) : '');
  if (!ownerPathSource || !inodeSource) fail('rebaseColdOwner requires a file-backed main database');
  const ownerPath = canonicalPhysicalPath(ownerPathSource);
  const ownerIno = fileInodeId(inodeSource);

  closeColdReadStores(absCold);
  const coldDb = new DatabaseSync(absCold);
  try {
    coldDb.exec('PRAGMA busy_timeout=15000;');
    coldDb.exec('BEGIN IMMEDIATE');
    try {
      const meta = Object.fromEntries((coldDb.prepare('SELECT key,value FROM cold_meta').all() as any[]).map(r => [r.key, r.value]));
      if (meta.format !== COLD_HISTORY_FORMAT || meta.kind !== COLD_HISTORY_KIND ||
          meta.mainUuid !== binding.main_uuid || meta.coldUuid !== binding.cold_uuid) {
        fail('rebaseColdOwner: cold_meta UUID/main binding mismatch');
      }
      if (coldDb.prepare('SELECT 1 FROM cold_blocks WHERE generation>? LIMIT 1').get(binding.generation)) {
        fail('rebaseColdOwner: refusing to rebase cold store containing uncommitted generations above main published generation');
      }
      if (binding.generation > 0) {
        const actualSha = computeColdIndexSha256(coldDb, binding.generation);
        if (actualSha !== binding.index_sha256) {
          fail('rebaseColdOwner: cold index_sha256 mismatch');
        }
      }
      coldDb.prepare("INSERT OR REPLACE INTO cold_meta(key,value) VALUES('ownerMainPath',?)").run(ownerPath);
      coldDb.prepare("INSERT OR REPLACE INTO cold_meta(key,value) VALUES('ownerMainIno',?)").run(ownerIno);
      coldDb.exec('COMMIT');
      coldDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch (err) {
      if (coldDb.isTransaction) try { coldDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
  } finally {
    coldDb.close();
  }

  const finalColdDbPath = options.finalMainPath
    ? path.resolve(coldDatabasePath(options.finalMainPath))
    : absCold;
  mainDb.prepare('UPDATE storage_cold_store SET database_path=? WHERE id=1').run(finalColdDbPath);
  bumpStorageReferenceRevision(mainDb);
}

export function openBoundColdStore(mainDb: DatabaseSync): {binding: MainColdBinding; coldDb: DatabaseSync} | null {
  const binding = mainColdBinding(mainDb);
  if (!binding) return null;
  const database = path.resolve(binding.database_path);
  if (!fs.existsSync(database)) fail('bound cold-history.sqlite missing: ' + database);
  const pin = filePin(database);
  let entry = idleColdReaders.get(database);
  if (entry && (entry.pin !== pin || entry.coldUuid !== binding.cold_uuid || entry.mainUuid !== binding.main_uuid)) {
    closeColdReadStores(database);
    entry = undefined;
  }
  if (!entry) {
    while (idleColdReaders.size >= 4) closeColdReadStores(idleColdReaders.keys().next().value!);
    const db = new DatabaseSync(database, {readOnly: true});
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000; PRAGMA cache_size=-16384; PRAGMA temp_store=MEMORY;');
      const meta = Object.fromEntries((db.prepare('SELECT key,value FROM cold_meta').all() as any[]).map(r => [r.key, r.value]));
      if (meta.format !== COLD_HISTORY_FORMAT || meta.kind !== COLD_HISTORY_KIND ||
          meta.coldUuid !== binding.cold_uuid || meta.mainUuid !== binding.main_uuid) {
        fail('cold-history.sqlite UUID/format/main binding mismatch');
      }
      if (filePin(database) !== pin) fail('cold-history.sqlite changed while opening');
      const timer = setTimeout(() => closeColdReadStores(database), 5000);
      timer.unref();
      entry = {db, coldUuid: binding.cold_uuid, mainUuid: binding.main_uuid, pin, timer, maxRowidByKind: new Map()};
      idleColdReaders.set(database, entry);
    } catch (err) {
      db.close();
      throw err;
    }
  }
  // Always re-verify committed coldUuid against SQLite state (never trust cache alone)
  const metaUuid = (entry.db.prepare("SELECT value FROM cold_meta WHERE key='coldUuid'").get() as any)?.value;
  if (metaUuid !== binding.cold_uuid) {
    closeColdReadStores(database);
    fail('cold-history.sqlite UUID changed');
  }
  return {binding, coldDb: entry.db};
}

function readBlockItemsCached(coldDb: DatabaseSync, coldUuid: string, blockId: number, maxGen: number): any[] {
  const row = coldDb.prepare(
    'SELECT block_id, generation, codec, raw_bytes, raw_sha256, stored_sha256, data FROM cold_blocks WHERE block_id=? AND generation<=?',
  ).get(blockId, maxGen) as any;
  if (!row) fail('cold block missing or unpublished: ' + blockId);
  const cacheKey = `${coldUuid}:${blockId}:${row.raw_sha256}`;
  const cached = coldBlockCache.get(cacheKey);
  if (cached) {
    coldBlockCache.delete(cacheKey);
    coldBlockCache.set(cacheKey, cached);
    return cached.items;
  }
  const items = decodeColdBlock(row);
  if (row.raw_bytes <= 2 * 1024 * 1024) {
    while ((coldBlockCacheBytes + row.raw_bytes > MAX_COLD_CACHE_BYTES || coldBlockCache.size >= MAX_COLD_CACHE_ENTRIES) && coldBlockCache.size) {
      const oldest = coldBlockCache.keys().next().value!;
      coldBlockCacheBytes -= coldBlockCache.get(oldest)!.bytes;
      coldBlockCache.delete(oldest);
    }
    coldBlockCache.set(cacheKey, {items, bytes: row.raw_bytes});
    coldBlockCacheBytes += row.raw_bytes;
  }
  return items;
}

function unwrapColdItemEnvelope(entry: any): Record<string, any> {
  if (entry && typeof entry === 'object' && Array.isArray(entry.__coldMeta) && entry.payload && typeof entry.payload === 'object') {
    return entry.payload as Record<string, any>;
  }
  return entry as Record<string, any>;
}

function readIndexedItem(
  mainDb: DatabaseSync,
  coldDb: DatabaseSync,
  binding: MainColdBinding,
  idxRow: {block_id: number; item_index: number; part_count: number; item_sha256: string; orig_rowid: number},
): Record<string, any> {
  if (idxRow.part_count === 1) {
    const items = readBlockItemsCached(coldDb, binding.cold_uuid, idxRow.block_id, binding.generation);
    const rawEntry = items[idxRow.item_index];
    if (!rawEntry || typeof rawEntry !== 'object') fail('cold item index out of bounds');
    const item = unwrapColdItemEnvelope(rawEntry);
    const serialized = canonicalJson(item);
    if (sha256(serialized) !== idxRow.item_sha256) fail('cold item checksum mismatch');
    return resolveColdLocators(item, mainDb, coldDb) as Record<string, any>;
  }
  // Multi-part item (> 3.5 MiB serialized): reassemble parts across sequential blocks
  const parts: Buffer[] = new Array(idxRow.part_count);
  for (let p = 0; p < idxRow.part_count; p++) {
    const items = readBlockItemsCached(coldDb, binding.cold_uuid, idxRow.block_id + p, binding.generation);
    const entry = items[p === 0 ? idxRow.item_index : 0];
    if (!entry?._multipart || entry._multipart.partIndex !== p || entry._multipart.totalParts !== idxRow.part_count || entry._multipart.itemSha256 !== idxRow.item_sha256) {
      fail('cold multipart chunk sequence mismatch');
    }
    parts[p] = Buffer.from(entry._multipart.chunkBase64, 'base64');
  }
  const full = Buffer.concat(parts);
  if (sha256(full) !== idxRow.item_sha256) fail('cold multipart whole item checksum mismatch');
  const item = JSON.parse(full.toString('utf8'));
  return resolveColdLocators(item, mainDb, coldDb) as Record<string, any>;
}

// ---------- Point & Range Readers (2-layer hot+cold support) ----------

export function readColdItem(
  mainDb: DatabaseSync,
  kind: ColdKind,
  key1: string,
  key2: string,
  key3 = '',
): {item: Record<string, any>; origRowid: number; itemSha256: string} | null {
  const opened = openBoundColdStore(mainDb);
  if (!opened) return null;
  const {binding, coldDb} = opened;
  const idx = coldDb.prepare(
    'SELECT block_id, item_index, part_count, item_sha256, orig_rowid FROM cold_index WHERE kind=? AND key1=? AND key2=? AND key3=? AND generation<=?',
  ).get(kind, key1, key2, key3, binding.generation) as any;
  if (!idx) return null;
  const item = readIndexedItem(mainDb, coldDb, binding, idx);
  return {item, origRowid: Number(idx.orig_rowid), itemSha256: String(idx.item_sha256)};
}

export function queryColdByAuxKey(
  mainDb: DatabaseSync,
  kind: ColdKind,
  auxKey: string,
  limitOrOptions: number | {limit?: number; afterKey1?: string; afterKey2?: string; afterKey3?: string} = 10000,
): Array<{item: Record<string, any>; origRowid: number; key1: string; key2: string; key3: string}> {
  const opened = openBoundColdStore(mainDb);
  if (!opened) return [];
  const {binding, coldDb} = opened;
  const opts = typeof limitOrOptions === 'number' ? {limit: limitOrOptions} : limitOrOptions;
  const limit = opts.limit ?? 10000;
  let rows: any[];
  if (opts.afterKey1 !== undefined) {
    const k1 = opts.afterKey1;
    const k2 = opts.afterKey2 ?? '';
    const k3 = opts.afterKey3;
    if (k3 !== undefined) {
      rows = coldDb.prepare(
        "SELECT key1, key2, key3, block_id, item_index, part_count, item_sha256, orig_rowid FROM cold_index WHERE kind=? AND aux_key=? AND aux_key<>'' AND generation<=? AND (key1>? OR (key1=? AND key2>?) OR (key1=? AND key2=? AND key3>?)) ORDER BY key1, key2, key3 LIMIT ?",
      ).all(kind, auxKey, binding.generation, k1, k1, k2, k1, k2, k3, limit) as any[];
    } else {
      rows = coldDb.prepare(
        "SELECT key1, key2, key3, block_id, item_index, part_count, item_sha256, orig_rowid FROM cold_index WHERE kind=? AND aux_key=? AND aux_key<>'' AND generation<=? AND (key1>? OR (key1=? AND key2>?)) ORDER BY key1, key2, key3 LIMIT ?",
      ).all(kind, auxKey, binding.generation, k1, k1, k2, limit) as any[];
    }
  } else {
    rows = coldDb.prepare(
      "SELECT key1, key2, key3, block_id, item_index, part_count, item_sha256, orig_rowid FROM cold_index WHERE kind=? AND aux_key=? AND aux_key<>'' AND generation<=? ORDER BY key1, key2, key3 LIMIT ?",
    ).all(kind, auxKey, binding.generation, limit) as any[];
  }
  return rows.map(r => ({
    key1: r.key1,
    key2: r.key2,
    key3: r.key3,
    origRowid: Number(r.orig_rowid),
    item: readIndexedItem(mainDb, coldDb, binding, r),
  }));
}

export function queryColdByConversation(
  mainDb: DatabaseSync,
  kind: ColdKind,
  convNs: string,
  convId: string,
  options: {beforeRowid?: number | bigint; afterRowid?: number | bigint; order?: 'ASC' | 'DESC'; limit?: number} = {},
): Array<{item: Record<string, any>; origRowid: number}> {
  const opened = openBoundColdStore(mainDb);
  if (!opened) return [];
  const {binding, coldDb} = opened;
  const order = options.order === 'ASC' ? 'ASC' : 'DESC';
  const limit = options.limit ?? 200;
  const conds = ['kind=?', 'conv_ns=?', 'conv_id=?', "conv_id<>''", 'generation<=?'];
  const args: any[] = [kind, convNs, convId, binding.generation];
  if (options.beforeRowid !== undefined) { conds.push('orig_rowid<?'); args.push(options.beforeRowid); }
  if (options.afterRowid !== undefined) { conds.push('orig_rowid>?'); args.push(options.afterRowid); }
  const rows = coldDb.prepare(
    `SELECT block_id, item_index, part_count, item_sha256, orig_rowid FROM cold_index WHERE ${conds.join(' AND ')} ORDER BY orig_rowid ${order} LIMIT ?`,
  ).all(...args, limit) as any[];
  return rows.map(r => ({
    origRowid: Number(r.orig_rowid),
    item: readIndexedItem(mainDb, coldDb, binding, r),
  }));
}

export function coldMaxOrigRowid(mainDb: DatabaseSync, tableName: 'history_observations' | 'events'): number {
  const opened = openBoundColdStore(mainDb);
  if (!opened) return 0;
  const row = opened.coldDb.prepare('SELECT max_orig_rowid FROM cold_positions WHERE table_name=?').get(tableName) as any;
  return row ? Number(row.max_orig_rowid) : 0;
}

/**
 * Exact maximum published `orig_rowid` in `cold_index` for `kind` (0 if none),
 * cached per committed `(generation, index_sha256, kind)` while preserving full
 * fail-closed `openBoundColdStore` verification on every call.
 */
export function coldMaxKindOrigRowid(mainDb: DatabaseSync, kind: ColdKind): number {
  const opened = openBoundColdStore(mainDb);
  if (!opened) return 0;
  const {binding, coldDb} = opened;
  const database = path.resolve(binding.database_path);
  const entry = idleColdReaders.get(database);
  const cacheKey = `${binding.generation}:${binding.index_sha256}:${kind}`;
  const cached = entry?.maxRowidByKind.get(cacheKey);
  if (cached !== undefined) return cached;
  const row = coldDb.prepare(
    'SELECT coalesce(max(orig_rowid), 0) AS m FROM cold_index WHERE kind=? AND generation<=?',
  ).get(kind, binding.generation) as {m?: number} | undefined;
  const maxRowid = Number(row?.m ?? 0);
  entry?.maxRowidByKind.set(cacheKey, maxRowid);
  return maxRowid;
}

/**
 * Query cold `event` items belonging to an operational conversation (`key1 = conversationId`),
 * supporting both `conv_ns='workspace:main', conv_id=<id>` and legacy `conv_ns=<id>, conv_id=''` rows.
 */
export function queryColdEventsByConversation(
  mainDb: DatabaseSync,
  conversationId: string,
  options: {afterRowid?: number | bigint; order?: 'ASC' | 'DESC'; limit?: number} = {},
): Array<{item: Record<string, any>; origRowid: number}> {
  const opened = openBoundColdStore(mainDb);
  if (!opened) return [];
  const {binding, coldDb} = opened;
  const order = options.order === 'ASC' ? 'ASC' : 'DESC';
  const limit = options.limit ?? 300;
  const conds = ["kind='event'", 'key1=?', 'generation<=?'];
  const args: any[] = [conversationId, binding.generation];
  if (options.afterRowid !== undefined) { conds.push('orig_rowid>?'); args.push(options.afterRowid); }
  const rows = coldDb.prepare(
    `SELECT block_id, item_index, part_count, item_sha256, orig_rowid FROM cold_index WHERE ${conds.join(' AND ')} ORDER BY orig_rowid ${order} LIMIT ?`,
  ).all(...args, limit) as any[];
  return rows.map(r => ({
    origRowid: Number(r.orig_rowid),
    item: readIndexedItem(mainDb, coldDb, binding, r),
  }));
}

/**
 * Enumerate all published cold references from `cold_references` (with resolved physical paths
 * for `v4`/`v5`) for transitive GC and backup closure.
 */
export function enumerateColdReferences(mainDb: DatabaseSync): Array<{
  blockId: number;
  generation: number;
  refKind: ColdRefKind;
  refKey: string;
  ref: Record<string, unknown>;
}> {
  const opened = openBoundColdStore(mainDb);
  if (!opened) return [];
  const {binding, coldDb} = opened;
  const rows = coldDb.prepare(
    'SELECT block_id, generation, ref_kind, ref_key, ref_json FROM cold_references WHERE generation<=? ORDER BY block_id, ref_kind, ref_key',
  ).all(binding.generation) as any[];
  return rows.map(r => ({
    blockId: Number(r.block_id),
    generation: Number(r.generation),
    refKind: r.ref_kind as ColdRefKind,
    refKey: String(r.ref_key),
    ref: resolveColdLocators(JSON.parse(r.ref_json), mainDb, coldDb) as Record<string, unknown>,
  }));
}

// ---------- Two-Phase Writer (cold write generation G+1 -> main CAS publish) ----------

export interface ColdPublishResult {
  coldUuid: string;
  databasePath: string;
  generation: number;
  indexSha256: string;
  blocksWritten: number;
  itemsWritten: number;
  referencesRecorded: number;
}

function samePhysicalPath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const abs = path.resolve(p);
    let real = abs;
    try {
      real = fs.existsSync(abs)
        ? fs.realpathSync.native(abs)
        : path.join(fs.realpathSync.native(path.dirname(abs)), path.basename(abs));
    } catch {}
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  return norm(a) === norm(b);
}

/**
 * Initialize or open cold-history.sqlite for writing under OS-kernel enforced mutual exclusion
 * directly on the physical `mainDb` (`BEGIN IMMEDIATE` held across reading `publishedGen`,
 * trimming any uncommitted rows `> publishedGen` from a prior crashed attempt, committing
 * immutable blocks at `generation = publishedGen + 1` in `cold-history.sqlite`, and committing
 * the main CAS update in `main.storage_cold_store`).
 *
 * P0-1 guarantee: completely independent of `TEMP`/`TMP`, user account, or open path aliases;
 * automatically released and rolled back by SQLite/OS on process crash or SIGKILL.
 */
export function publishColdBatch(
  mainDb: DatabaseSync,
  items: ColdItemInput[],
  options: {
    coldPath?: string;
    zstdLevel?: number;
    maxItemsPerBlock?: number;
    targetBlockBytes?: number;
    positionFloors?: Partial<Record<'history_observations' | 'events', number>>;
    /** Test-only hook invoked inside the exclusive lock after reading publishedGen and before cold tx. */
    _testBeforeColdTx?: () => void;
    /** Test-only hook invoked right after cold commit and before main CAS commit to verify crash recovery. */
    _testAfterColdCommit?: () => void;
  } = {},
): ColdPublishResult {
  if (mainDb.isTransaction) fail('Cold publication must precede/wrap main CAS cleanly; caller must not hold an outer main transaction across cold I/O');
  mainDb.exec('PRAGMA busy_timeout=60000;');
  const mainFile = (mainDb.prepare('PRAGMA database_list').all() as any[]).find(r => r.name === 'main')?.file;
  const requestedPath = options.coldPath ? path.resolve(options.coldPath) : null;

  const zstdLevel = options.zstdLevel ?? 6;
  const maxItemsPerBlock = options.maxItemsPerBlock ?? DEFAULT_BLOCK_ITEMS;
  const targetBlockBytes = options.targetBlockBytes ?? DEFAULT_BLOCK_TARGET_BYTES;

  // P0-1: Serialize ALL writers across processes/users/TEMP dirs/path aliases via physical mainDb BEGIN IMMEDIATE!
  mainDb.exec('BEGIN IMMEDIATE');
  try {
    installMainColdStoreTable(mainDb);
    const existingBinding = mainColdBinding(mainDb);
    const expectedLocalCold = mainFile ? path.resolve(coldDatabasePath(mainFile)) : null;
    const databasePath = path.resolve(requestedPath ?? existingBinding?.database_path ?? (expectedLocalCold ?? ''));
    if (!databasePath) fail('Cold history requires a file-backed database path');
    // Audit R3 P0-1: Enforce physical main/cold pair co-location (matching storage-main-binding.ts) so an
    // unrebased file copy of mainDb can NEVER open or mutate the original installation's cold-history.sqlite!
    if (expectedLocalCold && !samePhysicalPath(databasePath, expectedLocalCold)) {
      fail('Main/cold database path differs from local main directory; verified restore rebasing required');
    }
    if (existingBinding && !samePhysicalPath(existingBinding.database_path, databasePath)) {
      fail('Main/cold database path differs; verified restore rebasing required');
    }
    noLinks(databasePath, true);
    fs.mkdirSync(path.dirname(databasePath), {recursive: true});
    noLinks(path.dirname(databasePath));

    const mainUuid = existingBinding?.main_uuid ?? mainDatabaseUuid(mainDb);
    const existed = fs.existsSync(databasePath);
    const publishedGen = existingBinding?.generation ?? 0;
    const nextGen = publishedGen + 1;
    // Audit R4 P1-1: Never silently recreate an empty replacement when main ALREADY has a published generation!
    if (existingBinding && publishedGen > 0 && !existed) {
      fail(`Bound cold-history.sqlite missing for published generation ${publishedGen}; refusing to recreate empty replacement: ${databasePath}`);
    }
    const currentMainPath = mainFile ? canonicalPhysicalPath(mainFile) : null;
    const currentMainIno = mainFile ? fileInodeId(mainFile) : null;

    if (options._testBeforeColdTx) options._testBeforeColdTx();

    // Close any cached read handles before writing so Windows file pinning stays clean
    closeColdReadStores(databasePath);

    const coldDb = new DatabaseSync(databasePath);
    let coldUuid: string;
    let blocksWritten = 0;
    let refsRecorded = 0;
    let nextIndexSha = '';
    let itemsWritten = 0;
    try {
      if (!existed) coldDb.exec('PRAGMA page_size=16384;');
      coldDb.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=60000; PRAGMA temp_store=MEMORY;');
      coldDb.exec('BEGIN IMMEDIATE');
      try {
        coldDb.exec(COLD_SCHEMA);
        if (existed) {
          const meta = Object.fromEntries((coldDb.prepare('SELECT key,value FROM cold_meta').all() as any[]).map(r => [r.key, r.value]));
          if (meta.format !== COLD_HISTORY_FORMAT || meta.kind !== COLD_HISTORY_KIND || meta.mainUuid !== mainUuid) {
            fail('Existing cold-history.sqlite belongs to another main database');
          }
          if (existingBinding && meta.coldUuid !== existingBinding.cold_uuid) {
            fail('Existing cold-history.sqlite UUID differs from main binding');
          }
          // Audit R4 P0-1: Single provable physical main owner (path + inode) MUST match BEFORE trimming or writing!
          if (mainFile) {
            if (!meta.ownerMainPath || !samePhysicalPath(meta.ownerMainPath, mainFile)) {
              fail('Existing cold-history.sqlite is owned by a different physical main database file; refusing to trim or overwrite');
            }
            if (!meta.ownerMainIno || meta.ownerMainIno !== currentMainIno) {
              fail('Existing cold-history.sqlite main file identity (inode) differs from owner; refusing to trim or overwrite');
            }
          }
          if (existingBinding && publishedGen > 0) {
            const actualPublishedSha = computeColdIndexSha256(coldDb, publishedGen);
            if (actualPublishedSha !== existingBinding.index_sha256) {
              fail('Existing cold-history.sqlite index_sha256 mismatch at published generation; refusing to trim or overwrite');
            }
          }
          coldUuid = meta.coldUuid;
        } else {
          coldUuid = existingBinding?.cold_uuid ?? randomUUID();
          coldDb.prepare('INSERT INTO cold_meta VALUES(?,?)').run('format', COLD_HISTORY_FORMAT);
          coldDb.prepare('INSERT INTO cold_meta VALUES(?,?)').run('kind', COLD_HISTORY_KIND);
          coldDb.prepare('INSERT INTO cold_meta VALUES(?,?)').run('coldUuid', coldUuid);
          coldDb.prepare('INSERT INTO cold_meta VALUES(?,?)').run('mainUuid', mainUuid);
          if (currentMainPath) coldDb.prepare('INSERT INTO cold_meta VALUES(?,?)').run('ownerMainPath', currentMainPath);
          if (currentMainIno) coldDb.prepare('INSERT INTO cold_meta VALUES(?,?)').run('ownerMainIno', currentMainIno);
        }

        // P0-1 / P1-2 crash recovery under exclusive pubLock: remove uncommitted rows (> publishedGen) from any prior crashed attempt.
        if (coldDb.prepare('SELECT 1 FROM cold_blocks WHERE generation>? LIMIT 1').get(publishedGen)) {
          coldDb.prepare('DELETE FROM cold_references WHERE generation>?').run(publishedGen);
          coldDb.prepare('DELETE FROM cold_index WHERE generation>?').run(publishedGen);
          coldDb.prepare('DELETE FROM cold_blocks WHERE generation>?').run(publishedGen);
        }

        const locators = new Map<string, {kind: ColdLocatorKind; logicalId: string; physicalPath: string}>();
        const insertBlock = coldDb.prepare(
          'INSERT INTO cold_blocks(kind,generation,codec,item_count,raw_bytes,raw_sha256,stored_sha256,refs_sha256,data) VALUES(?,?,?,?,?,?,?,?,?)',
        );
        const insertIndex = coldDb.prepare(
          'INSERT INTO cold_index(kind,key1,key2,key3,conv_ns,conv_id,aux_key,orig_rowid,generation,block_id,item_index,part_count,item_sha256) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        );
        const insertRef = coldDb.prepare(
          'INSERT OR IGNORE INTO cold_references(block_id,generation,ref_kind,ref_key,ref_json) VALUES(?,?,?,?,?)',
        );
        const findExistingIdx = coldDb.prepare(
          'SELECT item_sha256 FROM cold_index WHERE kind=? AND key1=? AND key2=? AND key3=? AND generation<=?',
        );

        const writeBlock = (kind: ColdKind, blockItems: unknown[], blockRefs: ColdReferenceRecord[]) => {
          const raw = Buffer.from(JSON.stringify(blockItems), 'utf8');
          if (raw.length > MAX_COLD_BLOCK_RAW_BYTES) fail('cold block exceeds 4 MiB raw bound');
          const rawSha = sha256(raw);
          const compressed = zstdCompressSync(raw, {
            params: {[constants.ZSTD_c_compressionLevel]: zstdLevel, [constants.ZSTD_c_checksumFlag]: 1},
          });
          const useZstd = compressed.length < raw.length;
          const stored = useZstd ? compressed : raw;
          const codec = useZstd ? 'zstd' : 'raw';
          const storedSha = sha256(stored);
          const refsSha = computeRefsSha256(blockRefs);
          const res = insertBlock.run(kind, nextGen, codec, blockItems.length, raw.length, rawSha, storedSha, refsSha, stored);
          const blockId = Number(res.lastInsertRowid);
          for (const r of blockRefs) {
            insertRef.run(blockId, nextGen, r.refKind, r.refKey, r.refJson);
            refsRecorded++;
          }
          blocksWritten++;
          return blockId;
        };

        // Group items by kind for best zstd dictionary locality
        const byKind = new Map<ColdKind, ColdItemInput[]>();
        for (const item of items) {
          let list = byKind.get(item.kind);
          if (!list) { list = []; byKind.set(item.kind, list); }
          list.push(item);
        }

        for (const [kind, kindItems] of byKind) {
          let pendingMeta: Array<{item: ColdItemInput; itemSha: string; refs: ColdReferenceRecord[]}> = [];
          let pendingPayloads: unknown[] = [];
          let pendingBytes = 2;

          const flushPending = () => {
            if (!pendingPayloads.length) return;
            const allRefsMap = new Map<string, ColdReferenceRecord>();
            for (const entry of pendingMeta) {
              for (const r of entry.refs) allRefsMap.set(r.refKind + '\0' + r.refKey, r);
            }
            const blockId = writeBlock(kind, pendingPayloads, [...allRefsMap.values()]);
            for (let i = 0; i < pendingMeta.length; i++) {
              const {item, itemSha} = pendingMeta[i];
              insertIndex.run(
                item.kind, item.key1, item.key2, item.key3 ?? '',
                item.convNs ?? '', item.convId ?? '', item.auxKey ?? '',
                item.origRowid ?? 0, nextGen, blockId, i, 1, itemSha,
              );
              itemsWritten++;
            }
            pendingMeta = [];
            pendingPayloads = [];
            pendingBytes = 2;
          };

          for (const item of kindItems) {
            const externalized = externalizeColdLocators(item.payload, locators) as Record<string, unknown>;
            const canonicalStr = canonicalJson(externalized);
            const canonicalBuf = Buffer.from(canonicalStr, 'utf8');
            const itemSha = sha256(canonicalBuf);
            const existing = findExistingIdx.get(item.kind, item.key1, item.key2, item.key3 ?? '', nextGen) as any;
            if (existing) {
              if (existing.item_sha256 !== itemSha) {
                fail(`Immutable cold identity conflict: ${item.kind} ${item.key1}/${item.key2}/${item.key3 ?? ''}`);
              }
              continue;
            }
            const refs = extractColdReferencesFromObject(externalized);
            const coldMeta: [string, string, string, string, string, string, number] = [
              item.key1,
              item.key2,
              item.key3 ?? '',
              item.convNs ?? '',
              item.convId ?? '',
              item.auxKey ?? '',
              item.origRowid ?? 0,
            ];
            if (canonicalBuf.length > MULTIPART_THRESHOLD_BYTES) {
              // P2-1: Multi-part chunking for > 3.5 MiB single items (each chunk <= 2 MiB raw -> always under 4 MiB decompression bound)
              flushPending();
              const totalParts = Math.ceil(canonicalBuf.length / MULTIPART_CHUNK_BYTES);
              const itemKey = `${item.kind}:${item.key1}:${item.key2}:${item.key3 ?? ''}`;
              let firstBlockId = 0;
              for (let p = 0; p < totalParts; p++) {
                const slice = canonicalBuf.subarray(p * MULTIPART_CHUNK_BYTES, Math.min(canonicalBuf.length, (p + 1) * MULTIPART_CHUNK_BYTES));
                const wrapper = {
                  _multipart: {
                    itemKey,
                    partIndex: p,
                    totalParts,
                    itemSha256: itemSha,
                    ...(p === 0 ? {coldMeta} : {}),
                    chunkBase64: slice.toString('base64'),
                  },
                };
                const bid = writeBlock(kind, [wrapper], p === 0 ? refs : []);
                if (p === 0) firstBlockId = bid;
              }
              insertIndex.run(
                item.kind, item.key1, item.key2, item.key3 ?? '',
                item.convNs ?? '', item.convId ?? '', item.auxKey ?? '',
                item.origRowid ?? 0, nextGen, firstBlockId, 0, totalParts, itemSha,
              );
              itemsWritten++;
              continue;
            }
            const envelope = {__coldMeta: coldMeta, payload: JSON.parse(canonicalStr)};
            const envBytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
            if (pendingPayloads.length >= maxItemsPerBlock || (pendingPayloads.length > 0 && pendingBytes + envBytes + 1 > targetBlockBytes)) {
              flushPending();
            }
            pendingPayloads.push(envelope);
            pendingMeta.push({item, itemSha, refs});
            pendingBytes += envBytes + 1;
          }
          flushPending();
        }

        // Persist locators (mutable table rebased safely on restore)
        const upsertLocator = coldDb.prepare(
          'INSERT INTO cold_locators(locator_kind,logical_id,physical_path,metadata_json) VALUES(?,?,?,?) ON CONFLICT(locator_kind,logical_id) DO UPDATE SET physical_path=excluded.physical_path',
        );
        for (const loc of locators.values()) {
          upsertLocator.run(loc.kind, loc.logicalId, loc.physicalPath, '{}');
        }

        // Record monotonic position floors (P1-4)
        if (options.positionFloors) {
          const upsertPos = coldDb.prepare(
            'INSERT INTO cold_positions(table_name,max_orig_rowid) VALUES(?,?) ON CONFLICT(table_name) DO UPDATE SET max_orig_rowid=max(max_orig_rowid, excluded.max_orig_rowid)',
          );
          for (const [tbl, floor] of Object.entries(options.positionFloors)) {
            if (Number.isSafeInteger(floor) && Number(floor) > 0) upsertPos.run(tbl, floor);
          }
        }

        nextIndexSha = computeColdIndexSha256(coldDb, nextGen);
        coldDb.exec('COMMIT');
      } catch (err) {
        if (coldDb.isTransaction) try { coldDb.exec('ROLLBACK'); } catch {}
        throw err;
      }
    } finally {
      coldDb.close();
    }

    if (options._testAfterColdCommit) options._testAfterColdCommit();

    // Phase 2: Atomic CAS publish in main DB (inside the SAME exclusive mainDb BEGIN IMMEDIATE transaction!)
    const nowIso = new Date().toISOString();
    if (!existingBinding) {
      mainDb.prepare('INSERT INTO storage_cold_store VALUES(1,?,?,?,?,?,?)').run(
        mainUuid, coldUuid, databasePath, nextGen, nextIndexSha, nowIso,
      );
    } else {
      const upd = mainDb.prepare(
        'UPDATE storage_cold_store SET generation=?, index_sha256=?, updated_at=? WHERE id=1 AND generation=? AND cold_uuid=? AND main_uuid=?',
      ).run(nextGen, nextIndexSha, nowIso, publishedGen, coldUuid, mainUuid);
      if (upd.changes !== 1) fail('Main/cold publication CAS conflict');
    }
    bumpStorageReferenceRevision(mainDb);
    mainDb.exec('COMMIT');

    return {
      coldUuid,
      databasePath,
      generation: nextGen,
      indexSha256: nextIndexSha,
      blocksWritten,
      itemsWritten,
      referencesRecorded: refsRecorded,
    };
  } catch (err) {
    try { if (mainDb.isTransaction) mainDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

function validateColdMetaTuple(meta: unknown): [string, string, string, string, string, string, number] {
  if (
    !Array.isArray(meta) ||
    meta.length !== 7 ||
    typeof meta[0] !== 'string' ||
    typeof meta[1] !== 'string' ||
    typeof meta[2] !== 'string' ||
    typeof meta[3] !== 'string' ||
    typeof meta[4] !== 'string' ||
    typeof meta[5] !== 'string' ||
    !Number.isSafeInteger(meta[6])
  ) {
    fail('cold item missing or malformed __coldMeta logical key tuple');
  }
  return meta as [string, string, string, string, string, string, number];
}

/**
 * Full independent verification of a cold-history.sqlite against its main binding:
 *  - Verifies UUID/format/mainUuid match
 *  - Verifies index_sha256 matches committed generation (covering BOTH cold_blocks AND cold_index)
 *  - Decodes EVERY committed block under the 4 MiB bound and verifies raw_sha256 & stored_sha256
 *  - Re-extracts EVERY reference from decoded block JSON (including multi-part items) and verifies
 *    exact equality with `cold_references` AND `refs_sha256`
 *  - P1-3: Verifies exact 1:1 bidirectional bijection between ALL decoded items/multiparts and `cold_index`
 *    (kind, key1, key2, key3, conv_ns, conv_id, aux_key, orig_rowid, generation, block_id, item_index, part_count, item_sha256)
 */
export function verifyColdHistoryStore(
  coldDatabase: string,
  expected: {mainUuid: string; coldUuid: string; generation: number; indexSha256: string},
  options: ContentOptions = {},
) {
  checkContentOperation(options);
  noLinks(coldDatabase);
  const db = new DatabaseSync(coldDatabase, {readOnly: true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000;');
    const integrity = db.prepare('PRAGMA integrity_check').all() as any[];
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') fail('cold SQLite integrity check failed');
    if (db.prepare('PRAGMA foreign_key_check').all().length) fail('cold SQLite FK check failed');
    const meta = Object.fromEntries((db.prepare('SELECT key,value FROM cold_meta').all() as any[]).map(r => [r.key, r.value]));
    if (meta.format !== COLD_HISTORY_FORMAT || meta.kind !== COLD_HISTORY_KIND ||
        meta.coldUuid !== expected.coldUuid || meta.mainUuid !== expected.mainUuid) {
      fail('cold snapshot UUID/main binding mismatch');
    }
    const observedIndexSha = computeColdIndexSha256(db, expected.generation);
    if (observedIndexSha !== expected.indexSha256) fail('cold snapshot index_sha256 mismatch');

    const blocks = db.prepare(
      'SELECT block_id, kind, generation, codec, item_count, raw_bytes, raw_sha256, stored_sha256, refs_sha256, data FROM cold_blocks WHERE generation<=? ORDER BY block_id',
    ).all(expected.generation) as any[];
    const refsStmt = db.prepare('SELECT ref_kind, ref_key, ref_json FROM cold_references WHERE block_id=? ORDER BY ref_kind, ref_key');
    const lookupIdx = db.prepare(
      'SELECT conv_ns, conv_id, aux_key, orig_rowid, generation, block_id, item_index, part_count, item_sha256 FROM cold_index WHERE kind=? AND key1=? AND key2=? AND key3=? AND generation<=?',
    );
    const assertIndexRow = (
      kind: string,
      coldMeta: [string, string, string, string, string, string, number],
      generation: number,
      blockId: number,
      itemIndex: number,
      partCount: number,
      itemSha: string,
    ) => {
      const row = lookupIdx.get(kind, coldMeta[0], coldMeta[1], coldMeta[2], expected.generation) as any;
      if (
        !row ||
        row.conv_ns !== coldMeta[3] ||
        row.conv_id !== coldMeta[4] ||
        row.aux_key !== coldMeta[5] ||
        Number(row.orig_rowid) !== coldMeta[6] ||
        Number(row.generation) !== generation ||
        Number(row.block_id) !== blockId ||
        Number(row.item_index) !== itemIndex ||
        Number(row.part_count) !== partCount ||
        row.item_sha256 !== itemSha
      ) {
        fail(`cold_index completeness/binding mismatch for ${kind} ${coldMeta[0]}/${coldMeta[1]}/${coldMeta[2]}`);
      }
    };

    let totalItems = 0;
    let totalRefs = 0;
    const multiparts = new Map<string, {
      kind: string;
      generation: number;
      firstBlockId: number;
      totalParts: number;
      itemSha256: string;
      coldMeta?: [string, string, string, string, string, string, number];
      parts: Array<{blockId: number; generation: number; buf: Buffer} | undefined>;
    }>();

    for (const b of blocks) {
      checkContentOperation(options);
      const decoded = decodeColdBlock(b);
      if (decoded.length !== b.item_count) fail('cold block item_count mismatch: ' + b.block_id);
      const recordedRefs: ColdReferenceRecord[] = (refsStmt.all(b.block_id) as any[]).map(r => ({
        refKind: r.ref_kind as ColdRefKind,
        refKey: String(r.ref_key),
        refJson: String(r.ref_json),
      }));
      if (computeRefsSha256(recordedRefs) !== b.refs_sha256) fail('cold block refs_sha256 mismatch: ' + b.block_id);

      const isMultipartBlock = decoded.length === 1 && decoded[0]?._multipart;
      if (isMultipartBlock) {
        const mp = decoded[0]._multipart;
        let state = multiparts.get(mp.itemKey);
        if (!state) {
          state = {
            kind: String(b.kind),
            generation: Number(b.generation),
            firstBlockId: Number(b.block_id),
            totalParts: mp.totalParts,
            itemSha256: mp.itemSha256,
            parts: new Array(mp.totalParts),
          };
          multiparts.set(mp.itemKey, state);
        }
        if (mp.partIndex === 0) {
          state.firstBlockId = Number(b.block_id);
          state.generation = Number(b.generation);
          state.coldMeta = validateColdMetaTuple(mp.coldMeta);
        }
        if (mp.partIndex < 0 || mp.partIndex >= state.totalParts || state.parts[mp.partIndex]) {
          fail('duplicate or out-of-range cold multipart chunk: ' + mp.itemKey);
        }
        state.parts[mp.partIndex] = {blockId: Number(b.block_id), generation: Number(b.generation), buf: Buffer.from(mp.chunkBase64, 'base64')};
        if (mp.partIndex > 0 && recordedRefs.length !== 0) fail('unexpected refs on non-first multipart chunk');
      } else {
        const extractedMap = new Map<string, ColdReferenceRecord>();
        for (let i = 0; i < decoded.length; i++) {
          const entry = decoded[i];
          const coldMeta = validateColdMetaTuple(entry?.__coldMeta);
          const payload = unwrapColdItemEnvelope(entry);
          const itemSha = sha256(canonicalJson(payload));
          assertIndexRow(String(b.kind), coldMeta, Number(b.generation), Number(b.block_id), i, 1, itemSha);
          for (const r of extractColdReferencesFromObject(payload)) extractedMap.set(r.refKind + '\0' + r.refKey, r);
          totalItems++;
        }
        const expectedRefs = [...extractedMap.values()].sort((x, y) => (x.refKind + '\0' + x.refKey).localeCompare(y.refKind + '\0' + y.refKey));
        if (JSON.stringify(recordedRefs) !== JSON.stringify(expectedRefs)) {
          fail('cold_references completeness mismatch for block ' + b.block_id);
        }
      }
      totalRefs += recordedRefs.length;
    }

    // Verify reassembled multi-part items, their cold_index entries, and their references
    for (const [itemKey, state] of multiparts) {
      if (!state.coldMeta || state.parts.some(p => !p)) fail('incomplete cold multipart item: ' + itemKey);
      for (let p = 0; p < state.totalParts; p++) {
        const part = state.parts[p]!;
        if (part.blockId !== state.firstBlockId + p || part.generation !== state.generation) {
          fail('non-contiguous cold multipart block sequence: ' + itemKey);
        }
      }
      const full = Buffer.concat(state.parts.map(p => p!.buf));
      if (sha256(full) !== state.itemSha256) fail('corrupt cold multipart item: ' + itemKey);
      const obj = JSON.parse(full.toString('utf8'));
      assertIndexRow(state.kind, state.coldMeta, state.generation, state.firstBlockId, 0, state.totalParts, state.itemSha256);
      const expectedRefs = extractColdReferencesFromObject(obj);
      const recordedRefs: ColdReferenceRecord[] = (refsStmt.all(state.firstBlockId) as any[]).map(r => ({
        refKind: r.ref_kind as ColdRefKind,
        refKey: String(r.ref_key),
        refJson: String(r.ref_json),
      }));
      if (JSON.stringify(recordedRefs) !== JSON.stringify(expectedRefs)) {
        fail('cold_references completeness mismatch for multipart item: ' + itemKey);
      }
      totalItems++;
    }

    // Bijection cardinality check: since every verified decoded item maps to a unique (block_id, item_index),
    // matching row count in cold_index proves 1:1 exact equality (zero missing and zero phantom rows!).
    const indexRowCount = Number((db.prepare('SELECT count(*) AS n FROM cold_index WHERE generation<=?').get(expected.generation) as any).n);
    if (indexRowCount !== totalItems) {
      fail(`cold_index row count mismatch: expected ${totalItems}, got ${indexRowCount}`);
    }

    return {verified: true as const, blocks: blocks.length, items: totalItems, references: totalRefs, coldUuid: expected.coldUuid};
  } finally {
    db.close();
  }
}

export async function snapshotColdHistoryStore(
  source: string,
  destination: string,
  expected: {mainUuid: string; coldUuid: string; generation: number; indexSha256: string},
  options: ContentOptions = {},
) {
  checkContentOperation(options);
  noLinks(source);
  noLinks(destination, true);
  if (fs.existsSync(destination)) fail('cold snapshot destination already exists');
  const db = new DatabaseSync(source, {readOnly: true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=15000;');
    const pc = Number((db.prepare('PRAGMA page_count').get() as any).page_count || 0);
    await backup(db, destination, {
      rate: Math.max(pc + 10000, 1_000_000),
      progress: () => { checkContentOperation(options); },
    });
  } finally {
    db.close();
  }
  const proof = verifyColdHistoryStore(destination, expected, options);
  return {database: path.resolve(destination), ...proof};
}
