import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {appendNativeArchive,inspectNativeArchiveAppend,type NativeArchiveRef} from '../native-archive-storage.ts';
import {bumpStorageReferenceRevision} from '../storage-reference-revision.ts';
import type {DatabaseSync} from 'node:sqlite';

export interface NativeArchiveRegistration {
 archiveId:string;sourceId:string;generation:string;engine:string;profile:string;sessionId:string;
 file:string;confirmedBytes:number;sealed:boolean;sha256:string|null;revision:number;
 fileIdentity:{dev:string;ino:string};
}
export function installNativeArchives(db:DatabaseSync) {
 db.exec(`CREATE TABLE IF NOT EXISTS history_native_archives(
  archive_id TEXT PRIMARY KEY,source_id TEXT NOT NULL,generation TEXT NOT NULL,
  engine TEXT NOT NULL,profile TEXT NOT NULL,session_id TEXT NOT NULL,file TEXT NOT NULL,
  confirmed_bytes INTEGER NOT NULL CHECK(confirmed_bytes>=0),sealed INTEGER NOT NULL CHECK(sealed IN (0,1)),
  sha256 TEXT,revision INTEGER NOT NULL CHECK(revision>=0),file_identity_json TEXT NOT NULL CHECK(json_valid(file_identity_json)),
  CHECK(sealed=0 OR length(sha256)=64));
  CREATE UNIQUE INDEX IF NOT EXISTS history_one_active_native_archive ON history_native_archives(source_id,generation) WHERE sealed=0;
  CREATE UNIQUE INDEX IF NOT EXISTS history_native_archive_physical_identity ON history_native_archives(json_extract(file_identity_json,'$.dev'),json_extract(file_identity_json,'$.ino'));
  CREATE TABLE IF NOT EXISTS history_native_archive_appends(
   operation_id TEXT PRIMARY KEY,archive_id TEXT NOT NULL REFERENCES history_native_archives(archive_id),
   source_json TEXT NOT NULL,archive_revision INTEGER NOT NULL,before_bytes INTEGER NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,
   state TEXT NOT NULL CHECK(state IN ('prepared','committed','unknown')),ref_json TEXT,
   UNIQUE(archive_id,before_bytes));
  CREATE TABLE IF NOT EXISTS history_native_archive_ranges(
   archive_id TEXT NOT NULL REFERENCES history_native_archives(archive_id),
   before_bytes INTEGER NOT NULL CHECK(before_bytes>=0),
   bytes INTEGER NOT NULL CHECK(bytes>0),
   sha256 TEXT NOT NULL CHECK(length(sha256)=64),
   operation_id TEXT NOT NULL,
   record_count INTEGER,
   PRIMARY KEY(archive_id,before_bytes)) STRICT;
  CREATE TABLE IF NOT EXISTS history_storage_migrations(
   migration_id TEXT PRIMARY KEY,kind TEXT NOT NULL,upper_rowid INTEGER NOT NULL,cursor_rowid INTEGER NOT NULL,
   state TEXT NOT NULL CHECK(state IN ('prepared','running','complete','unknown')),counts_json TEXT NOT NULL CHECK(json_valid(counts_json)));
  CREATE INDEX IF NOT EXISTS history_event_body_url ON history_artifacts(json_extract(metadata_json,'$.path')) WHERE kind='event_body';`);
 if (!(db.prepare('PRAGMA table_info(history_native_archive_ranges)').all() as Array<{name: string}>).some((c) => c.name === 'record_count')) {
  db.exec('ALTER TABLE history_native_archive_ranges ADD COLUMN record_count INTEGER');
 }
}
function from(row:any):NativeArchiveRegistration|null {return row?{archiveId:row.archive_id,sourceId:row.source_id,generation:row.generation,engine:row.engine,profile:row.profile,sessionId:row.session_id,file:row.file,confirmedBytes:row.confirmed_bytes,sealed:!!row.sealed,sha256:row.sha256,revision:row.revision,fileIdentity:JSON.parse(row.file_identity_json)}:null;}
export function nativeArchiveForSource(db:DatabaseSync,sourceId:string,generation:string) {
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_native_archives'").get())return null;
 return from(db.prepare('SELECT * FROM history_native_archives WHERE source_id=? AND generation=? AND sealed=0').get(sourceId,generation));
}
export function registerNativeArchive(db:DatabaseSync,value:Omit<NativeArchiveRegistration,'revision'>) {
 if(!value.archiveId||!value.sourceId||!value.generation||!value.file||!Number.isSafeInteger(value.confirmedBytes)||value.confirmedBytes<0||value.sha256!==null&&!/^[a-f0-9]{64}$/.test(value.sha256)||value.sealed&&!value.sha256)throw Error('Invalid native archive registration');
 const old=from(db.prepare('SELECT * FROM history_native_archives WHERE archive_id=?').get(value.archiveId));
 if(old){if(Object.entries(value).some(([key,item])=>JSON.stringify((old as any)[key])!==JSON.stringify(item)))throw Error('Native archive registration conflict');return old;}
 db.prepare('INSERT INTO history_native_archives VALUES(?,?,?,?,?,?,?,?,?,?,0,?)').run(value.archiveId,value.sourceId,value.generation,value.engine,value.profile,value.sessionId,value.file,value.confirmedBytes,Number(value.sealed),value.sha256,JSON.stringify(value.fileIdentity));
 bumpStorageReferenceRevision(db);
 return {...value,revision:0};
}
/** Durable archive append happened before this call. Caller commits this CAS,
 * canonical records and native cursor in the same main transaction. */
export function confirmNativeArchiveAppend(db:DatabaseSync,before:NativeArchiveRegistration,confirmedBytes:number) {
 if(before.sealed||!Number.isSafeInteger(confirmedBytes)||confirmedBytes<=before.confirmedBytes)throw Error('Invalid native archive append boundary');
 const result=db.prepare('UPDATE history_native_archives SET confirmed_bytes=?,revision=revision+1 WHERE archive_id=? AND revision=? AND confirmed_bytes=? AND sealed=0 AND file=?').run(confirmedBytes,before.archiveId,before.revision,before.confirmedBytes,before.file);
 if(result.changes!==1)throw Error('Native archive/source CAS conflict; durable tail requires explicit reconciliation');
 bumpStorageReferenceRevision(db);
 return {...before,confirmedBytes,revision:before.revision+1};
}
/** No filesystem reads. An open archive is a confirmed-prefix root, not a
 * sealed object with an invented whole-file hash. Backup captures/seals it. */
export function* enumerateNativeArchives(db:DatabaseSync):Generator<NativeArchiveRegistration> {
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_native_archives'").get())return;
 for(const row of db.prepare('SELECT * FROM history_native_archives ORDER BY archive_id').iterate())yield from(row)!;
}

export type NativeArchiveAppend={operationId:string;archiveId:string;source:any;archiveRevision:number;beforeBytes:number;bytes:number;sha256:string;state:'prepared'|'committed'|'unknown';ref:NativeArchiveRef|null};
function appendRow(r:any):NativeArchiveAppend|null{return r?{operationId:r.operation_id,archiveId:r.archive_id,source:JSON.parse(r.source_json),archiveRevision:r.archive_revision,beforeBytes:r.before_bytes,bytes:r.bytes,sha256:r.sha256,state:r.state,ref:r.ref_json?JSON.parse(r.ref_json):null}:null;}
export function pendingNativeArchiveAppend(db:DatabaseSync,archiveId:string,beforeBytes:number){return appendRow(db.prepare('SELECT * FROM history_native_archive_appends WHERE archive_id=? AND before_bytes=?').get(archiveId,beforeBytes));}
export function* enumerateNativeArchiveAppends(db:DatabaseSync):Generator<NativeArchiveAppend>{
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_native_archive_appends'").get())return;
 for(const row of db.prepare("SELECT * FROM history_native_archive_appends WHERE state<>'committed' ORDER BY archive_id,before_bytes").iterate())yield appendRow(row)!;
}
const digest=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
/** Persist an immutable source cut before I/O after verifying fresh registry CAS.
 * A stale retry sees either an already-committed range proof (idempotent, 0 file I/O)
 * or a clean 409 conflict without ever writing to disk or leaking 'prepared' rows. */
export function prepareNativeArchiveAppend(db:DatabaseSync,archive:NativeArchiveRegistration,source:unknown,bytes:Buffer,deadline?:number){
 if(db.isTransaction)throw Error('Native archive publication must precede the main transaction');
 if(archive.sealed||!bytes.length)throw Error('Native archive is sealed or append is empty');
 const sourceJSON=JSON.stringify(source),sha256=digest(bytes),operationId=digest(JSON.stringify([archive.archiveId,archive.revision,archive.confirmedBytes,sourceJSON,bytes.length,sha256]));
 const expected:NativeArchiveRef={version:5,format:'cohavero-native-archive',file:archive.file,archiveId:archive.archiveId,archiveOffset:archive.confirmedBytes,archiveBytes:archive.confirmedBytes+bytes.length,sealed:false,logicalBytes:bytes.length,logicalSha256:sha256};
 const hasRanges=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_native_archive_ranges'").get();
 let fresh:NativeArchiveRegistration|null=null;
 let alreadyCommitted=false;
 db.exec('BEGIN IMMEDIATE');
 try {
  fresh=from(db.prepare('SELECT * FROM history_native_archives WHERE archive_id=?').get(archive.archiveId));
  if(!fresh)throw Object.assign(Error('Native archive registration missing'),{status:409});
  if(fresh.revision!==archive.revision || fresh.confirmedBytes!==archive.confirmedBytes) {
   const committedRange=hasRanges
    ? (db.prepare('SELECT bytes,sha256,operation_id FROM history_native_archive_ranges WHERE archive_id=? AND before_bytes=?').get(archive.archiveId,archive.confirmedBytes) as {bytes:number;sha256:string;operation_id:string}|undefined)
    : undefined;
   const committedLegacy=!committedRange
    ? (db.prepare("SELECT bytes,sha256,operation_id FROM history_native_archive_appends WHERE archive_id=? AND before_bytes=? AND state='committed'").get(archive.archiveId,archive.confirmedBytes) as {bytes:number;sha256:string;operation_id:string}|undefined)
    : undefined;
   const proof=committedRange??committedLegacy;
   if(proof && Number(proof.bytes)===bytes.length && proof.sha256===sha256 && proof.operation_id===operationId) {
    alreadyCommitted=true;
    db.exec('COMMIT');
   } else {
    throw Object.assign(Error('Native archive revision/boundary conflict against fresh registry'),{status:409});
   }
  } else {
   if(fresh.sealed)throw Object.assign(Error('Native archive is sealed'),{status:409});
   const old=pendingNativeArchiveAppend(db,archive.archiveId,archive.confirmedBytes);
   if(old&&(old.operationId!==operationId||old.state!=='prepared'))throw Object.assign(Error('Native append intent differs; explicit recovery required'),{status:409});
   if(!old)db.prepare("INSERT INTO history_native_archive_appends VALUES(?,?,?,?,?,?,?,'prepared',NULL)").run(operationId,archive.archiveId,sourceJSON,archive.revision,archive.confirmedBytes,bytes.length,sha256);
   db.exec('COMMIT');
  }
 } catch(e) {
  if(db.isTransaction)db.exec('ROLLBACK');
  throw e;
 }
 if(alreadyCommitted) {
  return {operationId,archive:fresh!,ref:expected,alreadyCommitted:true as const};
 }
 const options={deadline,expectedFileIdentity:archive.fileIdentity,expected:{bytes:bytes.length,sha256}};
 const size=fs.statSync(archive.file).size;
 if(size===archive.confirmedBytes)appendNativeArchive(archive.file,archive.archiveId,archive.confirmedBytes,bytes,options);
 else inspectNativeArchiveAppend(expected,options);
 const refJson=JSON.stringify(expected);
 db.exec('BEGIN IMMEDIATE');
 try {
  const upd=db.prepare("UPDATE history_native_archive_appends SET ref_json=? WHERE operation_id=? AND state='prepared' AND ref_json IS NULL").run(refJson,operationId);
  if(Number(upd.changes||0)>0)bumpStorageReferenceRevision(db);
  db.exec('COMMIT');
 } catch(e) {
  if(db.isTransaction)db.exec('ROLLBACK');
  throw e;
 }
 return {operationId,archive:fresh!,ref:expected,alreadyCommitted:false as const};
}
export function extractSourceRecordCount(source: any): number | null {
 if (!source || typeof source !== 'object') return null;
 if (Array.isArray(source.records)) return source.records.length;
 if (Number.isSafeInteger(source.recordCount) && source.recordCount >= 0) return Number(source.recordCount);
 return null;
}

export function recordCommittedArchiveRange(
 db: DatabaseSync,
 entry: {archiveId: string; beforeBytes: number; bytes: number; sha256: string; operationId: string; recordCount?: number | null},
) {
 if (!entry.archiveId || !Number.isSafeInteger(entry.beforeBytes) || entry.beforeBytes < 0 ||
   !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || !/^[a-f0-9]{64}$/.test(entry.sha256) || !entry.operationId) {
  throw Error('Invalid committed native archive range proof');
 }
 const existing = db.prepare(
  'SELECT bytes, sha256, operation_id, record_count FROM history_native_archive_ranges WHERE archive_id=? AND before_bytes=?',
 ).get(entry.archiveId, entry.beforeBytes) as {bytes: number; sha256: string; operation_id: string; record_count: number | null} | undefined;
 if (existing) {
  if (Number(existing.bytes) !== entry.bytes || existing.sha256 !== entry.sha256 || existing.operation_id !== entry.operationId) {
   throw Object.assign(Error(`Conflicting committed native archive range proof for ${entry.archiveId}@${entry.beforeBytes}`), {status: 409});
  }
  return;
 }
 db.prepare(
  'INSERT INTO history_native_archive_ranges(archive_id,before_bytes,bytes,sha256,operation_id,record_count) VALUES(?,?,?,?,?,?)',
 ).run(entry.archiveId, entry.beforeBytes, entry.bytes, entry.sha256, entry.operationId, entry.recordCount ?? null);
}

/**
 * Shared migration/compaction helper (P1-1): verifies every committed append intent against its
 * registered archive, bounds, SHA-256, operationId and ref_json before moving its proof into
 * `history_native_archive_ranges` and deleting the committed intent row.
 */
export function compactCommittedNativeArchiveAppends(db: DatabaseSync): {
 rangesRecorded: number;
 committedAppendsDeleted: number;
 totalRecordCount: number;
} {
 installNativeArchives(db);
 const rows = db.prepare(
  "SELECT operation_id, archive_id, source_json, archive_revision, before_bytes, bytes, sha256, ref_json FROM history_native_archive_appends WHERE state='committed' ORDER BY archive_id, before_bytes",
 ).all() as Array<{
  operation_id: string; archive_id: string; source_json: string; archive_revision: number;
  before_bytes: number; bytes: number; sha256: string; ref_json: string | null;
 }>;
 const getArchive = db.prepare('SELECT archive_id, confirmed_bytes, sealed, file FROM history_native_archives WHERE archive_id=?');
 const delAppend = db.prepare("DELETE FROM history_native_archive_appends WHERE operation_id=? AND state='committed'");
 let rangesRecorded = 0;
 let committedAppendsDeleted = 0;
 let totalRecordCount = 0;
 const ownTx = !db.isTransaction;
 if (ownTx) db.exec('BEGIN IMMEDIATE');
 try {
  for (const r of rows) {
   const arc = getArchive.get(r.archive_id) as {archive_id: string; confirmed_bytes: number; sealed: number; file: string} | undefined;
   if (!arc) throw Object.assign(Error(`Committed append references unregistered archive: ${r.archive_id}`), {status: 409});
   const beforeBytes = Number(r.before_bytes);
   const bytes = Number(r.bytes);
   if (!Number.isSafeInteger(beforeBytes) || beforeBytes < 0 || !Number.isSafeInteger(bytes) || bytes <= 0 ||
     beforeBytes + bytes > Number(arc.confirmed_bytes) || !/^[a-f0-9]{64}$/.test(r.sha256) || !r.operation_id) {
    throw Object.assign(Error(`Committed append proof bounds/hash invalid: ${r.operation_id}`), {status: 409});
   }
   if (r.ref_json) {
    const ref = JSON.parse(r.ref_json);
    if (ref.archiveId !== r.archive_id || Number(ref.archiveOffset) !== beforeBytes ||
      Number(ref.logicalBytes) !== bytes || ref.logicalSha256 !== r.sha256) {
     throw Object.assign(Error(`Committed append ref_json mismatch: ${r.operation_id}`), {status: 409});
    }
   }
   const source = r.source_json ? JSON.parse(r.source_json) : null;
   const recordCount = extractSourceRecordCount(source);
   recordCommittedArchiveRange(db, {
    archiveId: r.archive_id,
    beforeBytes,
    bytes,
    sha256: r.sha256,
    operationId: r.operation_id,
    recordCount,
   });
   rangesRecorded++;
   if (recordCount !== null) totalRecordCount += recordCount;
   committedAppendsDeleted += Number(delAppend.run(r.operation_id).changes || 0);
  }
  if (ownTx) db.exec('COMMIT');
 } catch (e) {
  if (ownTx && db.isTransaction) try { db.exec('ROLLBACK'); } catch {}
  throw e;
 }
 return {rangesRecorded, committedAppendsDeleted, totalRecordCount};
}

export function commitNativeArchiveAppend(db:DatabaseSync,prepared:ReturnType<typeof prepareNativeArchiveAppend>){
 if(!db.isTransaction)throw Error('Archive/source/records require one caller-owned transaction');
 if(prepared.alreadyCommitted)return;
 const row=pendingNativeArchiveAppend(db,prepared.archive.archiveId,prepared.archive.confirmedBytes);
 if(!row||row.operationId!==prepared.operationId||row.state!=='prepared'||JSON.stringify(row.ref)!==JSON.stringify(prepared.ref))throw Error('Native append receipt changed');
 confirmNativeArchiveAppend(db,prepared.archive,prepared.ref.archiveBytes);
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_native_archive_ranges'").get()) {
  recordCommittedArchiveRange(db,{
   archiveId:prepared.archive.archiveId,
   beforeBytes:prepared.archive.confirmedBytes,
   bytes:prepared.ref.logicalBytes,
   sha256:prepared.ref.logicalSha256,
   operationId:prepared.operationId,
   recordCount:extractSourceRecordCount(row.source),
  });
  if(db.prepare("DELETE FROM history_native_archive_appends WHERE operation_id=? AND state='prepared'").run(prepared.operationId).changes!==1)throw Error('Native append intent CAS failed');
 } else {
  if(db.prepare("UPDATE history_native_archive_appends SET state='committed' WHERE operation_id=? AND state='prepared'").run(prepared.operationId).changes!==1)throw Error('Native append intent CAS failed');
 }
}
