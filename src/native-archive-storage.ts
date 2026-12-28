import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Readable} from 'node:stream';
import {finished} from 'node:stream/promises';
import {checkContentOperation,type ContentOptions} from './content-storage.ts';
import {inspectEncodedFile,readStorageRange} from './storage-codec.ts';

/** Artifact/range identity is separate from its whole archive's identity. */
export interface NativeArchiveRef {
  version:5;format:'cohavero-native-archive';file:string;archiveId:string;
  archiveOffset:number;archiveBytes:number;archiveSha256?:string;sealed:boolean;
  logicalBytes:number;logicalSha256:string;
}
export const isNativeArchive=(s:unknown):s is NativeArchiveRef=>!!s&&typeof s==='object'&&(s as any).version===5;
export const nativeArchiveRoot=(workspaceFile:string)=>path.resolve(path.dirname(workspaceFile),'../archive/native');
export interface ArchiveAppendOptions extends ContentOptions {expectedFileIdentity?:{dev:string;ino:string};}
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const hex=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const integer=(n:unknown)=>Number.isSafeInteger(n)&&Number(n)>=0;
const fail=(s:string):never=>{throw Object.assign(Error('Native archive: '+s),{status:409});};
const same=(a:fs.Stats,b:fs.Stats)=>a.dev===b.dev&&a.ino===b.ino;
const exactStat=(a:fs.Stats,b:fs.Stats)=>same(a,b)&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;

/**
 * On Windows, Python 3.14 records the 64-bit extended volume serial in `file_identity_json.dev`
 * while Node/libuv exposes the low 32-bit `dwVolumeSerialNumber` (`scripts/backup_recovery.py:51-54`).
 * Compare low 32 bits ONLY on win32 when strictly one side is > 32-bit and the other <= 32-bit.
 */
export function sameFileDev(a:string|bigint|number,b:string|bigint|number,platform:string=process.platform):boolean {
  const sa=String(a??''),sb=String(b??'');
  if(!sa||!sb)return false;
  if(sa===sb)return true;
  if(platform==='win32'&&/^\d+$/.test(sa)&&/^\d+$/.test(sb)){
    const ba=BigInt(sa),bb=BigInt(sb),MAX_U32=0xffffffffn;
    if((ba>MAX_U32)!==(bb>MAX_U32))return (ba&MAX_U32)===(bb&MAX_U32);
  }
  return false;
}
export function sameFileIdentity(
  actual:{dev:string|bigint|number;ino:string|bigint|number},
  expected:{dev:string;ino:string},
  platform:string=process.platform,
):boolean {
  if(typeof expected?.dev!=='string'||typeof expected?.ino!=='string'||!expected.dev||!expected.ino)return false;
  return sameFileDev(actual.dev,expected.dev,platform)&&String(actual.ino)===expected.ino;
}
function noLinks(file:string,missing=false){let p=path.parse(path.resolve(file)).root;for(const part of path.resolve(file).slice(p.length).split(path.sep).filter(Boolean)){p=path.join(p,part);try{if(fs.lstatSync(p).isSymbolicLink())fail('linked path');}catch(e:any){if(missing&&e.code==='ENOENT')return;throw e;}}}
export function isValidNativeArchiveRef(
  ref: unknown,
  platform: NodeJS.Platform = process.platform,
): ref is NativeArchiveRef {
  if (!ref || typeof ref !== 'object') return false;
  const r = ref as Record<string, unknown>;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return (
    r.version === 5 &&
    r.format === 'cohavero-native-archive' &&
    typeof r.file === 'string' &&
    r.file.length > 0 &&
    !/[\x00-\x1f]/.test(r.file) &&
    pathApi.isAbsolute(r.file) &&
    typeof r.archiveId === 'string' &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(r.archiveId) &&
    typeof r.sealed === 'boolean' &&
    integer(r.archiveOffset) &&
    integer(r.archiveBytes) &&
    integer(r.logicalBytes) &&
    hex(r.logicalSha256) &&
    Number.isSafeInteger((r.archiveOffset as number) + (r.logicalBytes as number)) &&
    (r.archiveOffset as number) + (r.logicalBytes as number) <= (r.archiveBytes as number) &&
    (!r.sealed || hex(r.archiveSha256)) &&
    (r.archiveSha256 === undefined || hex(r.archiveSha256))
  );
}
function validate(ref:NativeArchiveRef) {
  if(!isValidNativeArchiveRef(ref))fail('invalid typed reference');
}
function open(ref:NativeArchiveRef) {
  validate(ref);noLinks(ref.file);const fd=fs.openSync(ref.file,'r');
  try{const s=fs.fstatSync(fd);if(!s.isFile()||!exactStat(s,fs.statSync(ref.file))||(ref.sealed?s.size!==ref.archiveBytes:s.size<ref.archiveBytes))fail('archive identity/size');return {fd,stat:s};}catch(e){fs.closeSync(fd);throw e;}
}
function stable(ref:NativeArchiveRef,o:{fd:number;stat:fs.Stats}) {
  noLinks(ref.file);const s=fs.fstatSync(o.fd),p=fs.statSync(ref.file);
  if(ref.sealed?(!exactStat(s,o.stat)||!exactStat(p,o.stat)):(!same(s,o.stat)||!same(p,o.stat)||s.size<o.stat.size||p.size<s.size))fail('archive changed during read');
}
function read(fd:number,offset:number,length:number){const b=Buffer.allocUnsafe(length);let n=0;while(n<length){const got=fs.readSync(fd,b,n,length-n,offset+n);if(!got)fail('short archive read');n+=got;}return b;}
function write(fd:number,bytes:Uint8Array,offset:number){let n=0;while(n<bytes.length){const put=fs.writeSync(fd,bytes,n,bytes.length-n,offset+n);if(!put)fail('short archive write');n+=put;}}
const activeArchiveLocks = new Set<string>();
const ARCHIVE_LOCK_ROLE = 'cohavero-native-archive-lock-v1';
const RECLAIM_GUARD_ROLE = 'cohavero-native-archive-reclaim-v1';
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');
const LEGACY_SQLITE_APP_ID = 0x4348414c; // 'CHAL': legacy SEQ <=113 SQLite archive lock
const LEGACY_SQLITE_TABLE = 'cohavero_archive_lock_v1';

interface ArchiveLockPayload {
  version: 1;
  role: string;
  target: string;
  pid: number;
  token: string;
  acquiredAt: string;
}

function toSqliteOpenPath(file: string): string {
  return process.platform === 'win32' && !file.startsWith('\\\\?\\')
    ? (file.startsWith('\\\\') ? '\\\\?\\UNC\\' + file.slice(2) : '\\\\?\\' + file)
    : file;
}

function normalizeLegacyLockSql(sql: string): string {
  return String(sql || '')
    .trim()
    .replace(/;+\s*$/, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),=])\s*/g, '$1')
    .toLowerCase();
}

const EXPECTED_LEGACY_LOCK_SQL = normalizeLegacyLockSql(
  `CREATE TABLE ${LEGACY_SQLITE_TABLE}(id INTEGER PRIMARY KEY CHECK(id=1), role TEXT NOT NULL, target_path TEXT NOT NULL, pid INTEGER NOT NULL, acquired_at TEXT NOT NULL) STRICT`,
);

function isPidDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e: any) {
    return e?.code === 'ESRCH';
  }
}

function parseOwnedLockPayload(raw: Buffer, expectedRole: string, expectedTarget?: string): ArchiveLockPayload | null {
  if (!raw.length || raw.length > 4096) return null;
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      parsed.role !== expectedRole ||
      typeof parsed.target !== 'string' ||
      !parsed.target ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.token !== 'string' ||
      !parsed.token
    ) {
      return null;
    }
    if (expectedTarget && path.resolve(parsed.target).toLowerCase() !== path.resolve(expectedTarget).toLowerCase()) {
      return null;
    }
    return parsed as ArchiveLockPayload;
  } catch {
    return null;
  }
}

/**
 * Read-only legacy SEQ <=113 SQLite lock verification (114-P1-01):
 * Triggered ONLY when an existing `.append-lock` starts with `SQLite format 3\0` + `CHAL` app_id.
 * Acquires `BEGIN EXCLUSIVE` (so any live SEQ 113 holder immediately reports `'busy'`), verifies
 * sole table `cohavero_archive_lock_v1`, `role`, and `target_path`, and ALWAYS rolls back (0 writes).
 */
function inspectLegacySqliteArchiveLock(
  lockPath: string,
  hdr: Buffer,
  expectedTarget?: string,
): 'missing' | 'owned' | 'busy' | 'foreign' {
  if (hdr.length < 72 || !hdr.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) return 'foreign';
  if (hdr[18] !== 1 || hdr[19] !== 1 || hdr.readUInt32BE(68) !== LEGACY_SQLITE_APP_ID) return 'foreign';
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(toSqliteOpenPath(lockPath));
    db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY;');
    db.exec('BEGIN EXCLUSIVE');
    const appIdRow = db.prepare('PRAGMA application_id').get() as {application_id?: number} | undefined;
    if (Number(appIdRow?.application_id) !== LEGACY_SQLITE_APP_ID) return 'foreign';
    const objects = (
      db.prepare('SELECT type, name, sql FROM sqlite_master').all() as Array<{type: string; name: string; sql?: string}>
    ).filter((o) => !String(o.name || '').toLowerCase().startsWith('sqlite_'));
    if (objects.length !== 1 || objects[0].type !== 'table' || objects[0].name !== LEGACY_SQLITE_TABLE) return 'foreign';
    if (normalizeLegacyLockSql(String(objects[0].sql || '')) !== EXPECTED_LEGACY_LOCK_SQL) return 'foreign';
    const countRow = db.prepare(`SELECT count(*) AS cnt FROM ${LEGACY_SQLITE_TABLE}`).get() as {cnt?: number} | undefined;
    if (Number(countRow?.cnt) !== 1) return 'foreign';
    const row = db
      .prepare(`SELECT id, role, target_path FROM ${LEGACY_SQLITE_TABLE} WHERE id=1`)
      .get() as {id?: number; role?: string; target_path?: string} | undefined;
    if (!row || Number(row.id) !== 1 || row.role !== ARCHIVE_LOCK_ROLE) return 'foreign';
    if (expectedTarget && path.resolve(String(row.target_path || '')).toLowerCase() !== path.resolve(expectedTarget).toLowerCase()) {
      return 'foreign';
    }
    return 'owned';
  } catch (e: any) {
    if (e?.code === 'ENOENT') return 'missing';
    const msg = String(e?.message || '');
    if (/locked|busy|unable to open database file/i.test(msg)) return 'busy';
    return 'foreign';
  } finally {
    if (db) {
      try { if (db.isTransaction) db.exec('ROLLBACK'); } catch {}
      try { db.close(); } catch {}
    }
  }
}

/**
 * Read-only inspection of an `<archive>.append-lock` file (supports both SEQ 114 JSON `O_EXCL` locks
 * and orphaned legacy SEQ <=113 SQLite archive locks for crash-safe rolling upgrades).
 * - `'missing'`: no lock file present
 * - `'owned'`: valid owned lock whose holder is proven dead/released (eligible for stale reclaim)
 * - `'busy'`: valid owned lock held by a live holder (or transiently inaccessible)
 * - `'foreign'`: 0-byte, non-regular, or non-owned file (never modified or unlinked)
 */
export function inspectArchiveLockHeader(
  lockPath: string,
  expectedTarget?: string,
): 'missing' | 'owned' | 'busy' | 'foreign' {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(lockPath);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return 'missing';
    return 'busy';
  }
  if (!st.isFile() || st.size === 0) return 'foreign';
  if (st.size >= 72) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(lockPath, 'r');
      const hdr = Buffer.alloc(72);
      const n = fs.readSync(fd, hdr, 0, 72, 0);
      fs.closeSync(fd);
      fd = undefined;
      if (n >= 16 && hdr.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) {
        return inspectLegacySqliteArchiveLock(lockPath, hdr.subarray(0, n), expectedTarget);
      }
    } catch (e: any) {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
      if (e?.code === 'ENOENT') return 'missing';
      if (e?.code === 'EBUSY' || e?.code === 'EACCES' || e?.code === 'EPERM') return 'busy';
      return 'foreign';
    }
  }
  if (st.size > 4096) return 'foreign';
  let raw: Buffer;
  try {
    raw = fs.readFileSync(lockPath);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return 'missing';
    if (e?.code === 'EBUSY' || e?.code === 'EACCES' || e?.code === 'EPERM') return 'busy';
    return 'foreign';
  }
  const payload = parseOwnedLockPayload(raw, ARCHIVE_LOCK_ROLE, expectedTarget);
  if (!payload) return 'foreign';
  return isPidDead(payload.pid) ? 'owned' : 'busy';
}

/** Atomically publish a complete JSON lock file via exclusive hardlink (ZERO 0-byte window on disk). */
function publishAtomicJsonFile(destPath: string, payload: ArchiveLockPayload): {created: boolean; owner: fs.BigIntStats | null} {
  const bytes = Buffer.from(JSON.stringify(payload) + '\n', 'utf8');
  const stageTmp = `${destPath}.init-${process.pid}-${randomUUID().slice(0, 8)}`;
  const fd = fs.openSync(stageTmp, 'wx');
  let closed = false;
  let owner: fs.BigIntStats | null = null;
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    owner = fs.fstatSync(fd, {bigint: true});
    fs.closeSync(fd);
    closed = true;
    try {
      fs.linkSync(stageTmp, destPath);
      return {created: true, owner};
    } catch (e: any) {
      if (e?.code === 'EEXIST') return {created: false, owner: null};
      throw e;
    }
  } finally {
    if (!closed) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(stageTmp); } catch {}
  }
}

/** Serialize stale lock reclaim across competing processes so a winner never unlinks a fresh live lock. */
function withReclaimGuard<T>(lockPath: string, resolved: string, fn: () => T): T {
  const guardPath = lockPath + '.reclaim';
  const payload: ArchiveLockPayload = {
    version: 1,
    role: RECLAIM_GUARD_ROLE,
    target: resolved,
    pid: process.pid,
    token: randomUUID(),
    acquiredAt: new Date().toISOString(),
  };
  let guardOwner: fs.BigIntStats | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    noLinks(guardPath, true);
    const pub = publishAtomicJsonFile(guardPath, payload);
    if (pub.created && pub.owner) {
      guardOwner = pub.owner;
      break;
    }
    try {
      const st = fs.lstatSync(guardPath, {bigint: true});
      const raw = st.isFile() && st.size > 0 && st.size <= 4096 ? fs.readFileSync(guardPath) : null;
      const existing = raw ? parseOwnedLockPayload(raw, RECLAIM_GUARD_ROLE, resolved) : null;
      if (existing && isPidDead(existing.pid)) {
        const verify = fs.lstatSync(guardPath, {bigint: true});
        if (verify.dev === st.dev && verify.ino === st.ino) {
          try { fs.unlinkSync(guardPath); } catch {}
          continue;
        }
      }
    } catch (e: any) {
      if (e?.code === 'ENOENT') continue;
    }
    throw Object.assign(Error('Native archive: append lock busy'), {status: 409, code: 'EBUSY', lockPath});
  }
  if (!guardOwner) {
    throw Object.assign(Error('Native archive: append lock busy'), {status: 409, code: 'EBUSY', lockPath});
  }
  try {
    return fn();
  } finally {
    try {
      if (fs.existsSync(guardPath)) {
        const cur = fs.lstatSync(guardPath, {bigint: true});
        if (cur.dev === guardOwner.dev && cur.ino === guardOwner.ino) fs.unlinkSync(guardPath);
      }
    } catch {}
  }
}

/**
 * Atomic `O_EXCL` JSON per-archive lock (`<file>.append-lock`, SEQ 114 Phase 3C / 114-P1-01).
 * Automatically reclaims proven-dead locks (both SEQ 114 JSON locks and legacy SEQ <=113 SQLite locks)
 * under a serialized reclaim guard while always failing closed (`409 EBUSY`) on live holders or foreign files.
 */
function lock(file: string) {
  const resolved = path.resolve(file);
  noLinks(resolved, true);
  fs.mkdirSync(path.dirname(resolved), {recursive: true});
  noLinks(path.dirname(resolved));
  const name = resolved + '.append-lock';
  noLinks(name, true);
  const key = name.toLowerCase();
  if (activeArchiveLocks.has(key)) {
    throw Object.assign(Error('Native archive: append lock busy'), {status: 409, code: 'EBUSY', lockPath: name});
  }
  activeArchiveLocks.add(key);
  let owner: fs.BigIntStats | null = null;
  try {
    const payload: ArchiveLockPayload = {
      version: 1,
      role: ARCHIVE_LOCK_ROLE,
      target: resolved,
      pid: process.pid,
      token: randomUUID(),
      acquiredAt: new Date().toISOString(),
    };
    for (let attempt = 0; attempt < 4; attempt++) {
      noLinks(name, true);
      const pub = publishAtomicJsonFile(name, payload);
      if (pub.created && pub.owner) {
        owner = pub.owner;
        break;
      }
      const state = inspectArchiveLockHeader(name, resolved);
      if (state === 'missing') continue;
      if (state === 'foreign') {
        throw Object.assign(Error('Native archive: legacy/foreign append lock present'), {status: 409, code: 'EBUSY', lockPath: name});
      }
      if (state === 'busy') {
        throw Object.assign(Error('Native archive: append lock busy'), {status: 409, code: 'EBUSY', lockPath: name});
      }
      // Proven dead holder (JSON dead PID or unheld legacy SEQ <=113 SQLite lock bound to resolved):
      // serialize unlink + fresh atomic lock creation under `.reclaim` so no live lock is ever unlinked.
      const reclaimedOwner = withReclaimGuard(name, resolved, () => {
        noLinks(name, true);
        const inner = inspectArchiveLockHeader(name, resolved);
        if (inner === 'foreign') {
          throw Object.assign(Error('Native archive: legacy/foreign append lock present'), {status: 409, code: 'EBUSY', lockPath: name});
        }
        if (inner === 'busy') {
          throw Object.assign(Error('Native archive: append lock busy'), {status: 409, code: 'EBUSY', lockPath: name});
        }
        if (inner === 'owned') {
          const beforeStat = fs.lstatSync(name, {bigint: true});
          const verifyStat = fs.lstatSync(name, {bigint: true});
          if (verifyStat.dev !== beforeStat.dev || verifyStat.ino !== beforeStat.ino) return null;
          try { fs.unlinkSync(name); } catch (e: any) { if (e?.code !== 'ENOENT') throw e; }
        }
        const replaced = publishAtomicJsonFile(name, payload);
        return replaced.created ? replaced.owner : null;
      });
      if (reclaimedOwner) {
        owner = reclaimedOwner;
        break;
      }
    }
    if (!owner) {
      throw Object.assign(Error('Native archive: append lock busy'), {status: 409, code: 'EBUSY', lockPath: name});
    }
  } catch (e) {
    activeArchiveLocks.delete(key);
    throw e;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeArchiveLocks.delete(key);
    try {
      if (owner && fs.existsSync(name)) {
        const cur = fs.lstatSync(name, {bigint: true});
        if (cur.dev === owner.dev && cur.ino === owner.ino) fs.unlinkSync(name);
      }
    } catch {}
  };
}

/** Acquire the exact same atomic `O_EXCL` per-archive `.append-lock` used by `appendNativeArchive` / `sealNativeArchive`. */
export function withNativeArchiveLock<T>(file: string, fn: () => T): T {
  const unlock = lock(path.resolve(file));
  try {
    return fn();
  } finally {
    unlock();
  }
}

/**
 * Reclaim a stale `.append-lock` (either SEQ 114 JSON with dead PID or orphaned legacy SEQ <=113 SQLite lock)
 * ONLY after proving ownership bound to `resolved` and (unless `allowMissingArchive: true`) that the archive exists.
 * Live holders, 0-byte locks, and foreign files fail closed `409 EBUSY` with ZERO bytes modified.
 */
export function reclaimStaleArchiveLock(
  file: string,
  options: {allowMissingArchive?: boolean} = {},
): {hadLockFile: boolean; reclaimed: boolean} {
  const resolved = path.resolve(file);
  const lockPath = resolved + '.append-lock';
  if (!fs.existsSync(lockPath)) return {hadLockFile: false, reclaimed: false};
  noLinks(lockPath);
  const key = lockPath.toLowerCase();
  if (activeArchiveLocks.has(key)) {
    throw Object.assign(Error(`Native archive: append lock busy: ${lockPath}`), {
      status: 409,
      code: 'EBUSY',
      lockPath,
    });
  }
  return withReclaimGuard(lockPath, resolved, () => {
    if (!fs.existsSync(lockPath)) return {hadLockFile: false, reclaimed: false};
    noLinks(lockPath);
    const beforeStat = fs.lstatSync(lockPath, {bigint: true});
    const hdrState = inspectArchiveLockHeader(lockPath, resolved);
    if (hdrState === 'missing') return {hadLockFile: false, reclaimed: false};
    if (hdrState !== 'owned') {
      throw Object.assign(
        Error(`Native archive: refusing to remove ${hdrState === 'busy' ? 'active' : 'foreign/legacy'} lock file ${lockPath}`),
        {status: 409, code: 'EBUSY', lockPath},
      );
    }
    if (!options.allowMissingArchive && (!fs.existsSync(resolved) || !fs.lstatSync(resolved).isFile())) {
      throw Object.assign(
        Error(`Native archive: refusing to remove lock file without associated archive: ${lockPath}`),
        {status: 409, code: 'EBUSY', lockPath},
      );
    }
    const verifyStat = fs.lstatSync(lockPath, {bigint: true});
    if (verifyStat.dev !== beforeStat.dev || verifyStat.ino !== beforeStat.ino) {
      throw Object.assign(Error(`Native archive: lock file changed during reclaim: ${lockPath}`), {
        status: 409,
        code: 'EBUSY',
        lockPath,
      });
    }
    fs.unlinkSync(lockPath);
    return {hadLockFile: true, reclaimed: true};
  });
}

function inspectCompressedArchive(ref:NativeArchiveRef) {
  validate(ref);
  if(!ref.sealed||!ref.archiveSha256)fail('compressed archive must be sealed with whole checksum');
  const encoded=inspectEncodedFile(ref.file);
  if(encoded.logicalBytes!==ref.archiveBytes||encoded.logicalSha256!==ref.archiveSha256)fail('compressed archive logical identity differs');
  return encoded;
}

export function readNativeArchiveRange(ref:NativeArchiveRef,offset:number,length:number):Buffer {
  if(!integer(offset)||!integer(length)||length>64*1024*1024||offset+length>ref.logicalBytes)fail('range bounds');
  if(ref.sealed&&ref.file.endsWith('.cvo')){
    const encoded=inspectCompressedArchive(ref);
    if(length===0)return Buffer.alloc(0);
    const bytes=readStorageRange(ref.file,encoded,ref.archiveOffset+offset,length);
    if(offset===0&&length===ref.logicalBytes&&hash(bytes)!==ref.logicalSha256)fail('range checksum');
    return bytes;
  }
  const o=open(ref);try{const bytes=read(o.fd,ref.archiveOffset+offset,length);stable(ref,o);
    if(offset===0&&length===ref.logicalBytes&&hash(bytes)!==ref.logicalSha256)fail('range checksum');return bytes;
  }finally{fs.closeSync(o.fd);}
}
export function createNativeArchiveReadStream(ref:NativeArchiveRef):Readable {
  if(ref.sealed&&ref.file.endsWith('.cvo')){
    return Readable.from((async function*(){
      const encoded=inspectCompressedArchive(ref),h=createHash('sha256');
      for(let at=0;at<ref.logicalBytes;at+=65536){
        const b=readStorageRange(ref.file,encoded,ref.archiveOffset+at,Math.min(65536,ref.logicalBytes-at));
        h.update(b);yield b;
      }
      if(h.digest('hex')!==ref.logicalSha256)fail('archive range checksum');
    })(),{objectMode:false,highWaterMark:65536});
  }
  return Readable.from((async function*(){const o=open(ref),h=createHash('sha256');try{
    for(let at=0;at<ref.logicalBytes;at+=65536){const b=read(o.fd,ref.archiveOffset+at,Math.min(65536,ref.logicalBytes-at));h.update(b);yield b;}
    stable(ref,o);if(h.digest('hex')!==ref.logicalSha256)fail('archive range checksum');
  }finally{fs.closeSync(o.fd);}})(),{objectMode:false,highWaterMark:65536});
}
export function verifyNativeArchive(ref:NativeArchiveRef,options:ContentOptions={}) {
  if(ref.sealed&&ref.file.endsWith('.cvo')){
    const encoded=inspectCompressedArchive(ref),h=createHash('sha256');
    for(let at=0;at<ref.logicalBytes;at+=1024*1024){
      checkContentOperation(options);
      h.update(readStorageRange(ref.file,encoded,ref.archiveOffset+at,Math.min(1024*1024,ref.logicalBytes-at)));
    }
    const sha256=h.digest('hex');if(sha256!==ref.logicalSha256)fail('archive range checksum');
    return {verified:true as const,bytes:ref.logicalBytes,sha256};
  }
  const o=open(ref),h=createHash('sha256');try{for(let at=0;at<ref.logicalBytes;at+=1024*1024){checkContentOperation(options);h.update(read(o.fd,ref.archiveOffset+at,Math.min(1024*1024,ref.logicalBytes-at)));}
    stable(ref,o);const sha256=h.digest('hex');if(sha256!==ref.logicalSha256)fail('archive range checksum');return {verified:true as const,bytes:ref.logicalBytes,sha256};
  }finally{fs.closeSync(o.fd);}
}

/** One durable append, then caller CASes registry/cursor/records in main. Unexpected tail is NEVER truncated/replayed. */
export function appendNativeArchive(file:string,archiveId:string,expectedArchiveBytes:number,bytes:Buffer,options:ArchiveAppendOptions={}):NativeArchiveRef {
  checkContentOperation(options);if(!integer(expectedArchiveBytes)||bytes.length>64*1024*1024)fail('append bounds');
  const sha256=hash(bytes);if(options.expected&&(options.expected.bytes!==bytes.length||options.expected.sha256!==sha256))fail('append expected checksum');
  const ref:NativeArchiveRef={version:5,format:'cohavero-native-archive',file:path.resolve(file),archiveId,archiveOffset:expectedArchiveBytes,archiveBytes:expectedArchiveBytes+bytes.length,sealed:false,logicalBytes:bytes.length,logicalSha256:sha256};validate(ref);
  const unlock=lock(ref.file);let fd:number|undefined;
  try{checkContentOperation(options);
    try{fd=fs.openSync(ref.file,'r+');}catch(e:any){if(e.code!=='ENOENT'||expectedArchiveBytes!==0)throw e;fd=fs.openSync(ref.file,'wx+');}
    const before=fs.fstatSync(fd);if(!before.isFile()||before.nlink!==1||before.size!==expectedArchiveBytes||!exactStat(before,fs.statSync(ref.file)))fail('unconfirmed archive tail/prefix mismatch');
    if(options.expectedFileIdentity){const big=fs.fstatSync(fd,{bigint:true});if(!sameFileIdentity(big,options.expectedFileIdentity))fail('archive file identity differs');}
    // Full bounded source batch is already in memory in native ingress; no raw fragment file is created.
    write(fd,bytes,expectedArchiveBytes);fs.fsyncSync(fd);checkContentOperation(options);
    const after=fs.fstatSync(fd);if(!same(before,after)||after.size!==ref.archiveBytes||!exactStat(after,fs.statSync(ref.file)))fail('archive publication changed');
    if(hash(read(fd,expectedArchiveBytes,bytes.length))!==sha256)fail('append readback checksum');return ref;
  }finally{if(fd!==undefined)fs.closeSync(fd);unlock();}
}

export function nativeArchiveIdentity(file:string) {
  noLinks(file);const s=fs.lstatSync(file,{bigint:true});if(!s.isFile()||s.nlink!==1n)fail('archive identity must be a single regular file');
  return {dev:String(s.dev),ino:String(s.ino)};
}
/** Recovery is an RO proof for the SAME persisted intent. Caller alone may CAS its old registry/cursor. */
export function inspectNativeArchiveAppend(ref:NativeArchiveRef,options:ArchiveAppendOptions={}) {
  validate(ref);checkContentOperation(options);
  if(ref.sealed||ref.logicalBytes>64*1024*1024||ref.archiveOffset+ref.logicalBytes!==ref.archiveBytes)fail('not an append receipt');
  const identity=nativeArchiveIdentity(ref.file);if(options.expectedFileIdentity&&!sameFileIdentity(identity,options.expectedFileIdentity))fail('reconcile file identity differs');
  if(fs.statSync(ref.file).size!==ref.archiveBytes)fail('reconcile tail not exact');
  verifyNativeArchive(ref,options);if(fs.statSync(ref.file).size!==ref.archiveBytes)fail('reconcile changed');
  return {status:'EXACT_APPEND_PRESENT' as const,ref,identity};
}

/** Stream one complete native original to one immutable file; no SQLite/BLOB or fragment publication. */
export async function publishNativeArchive(destination:string,archiveId:string,source:AsyncIterable<Uint8Array>|Iterable<Uint8Array>,options:ContentOptions&{expected:{bytes:number;sha256:string}}):Promise<NativeArchiveRef> {
  try{return await writeNativeArchive(destination,archiveId,source,options);}
  finally{if(source instanceof Readable&&!source.readableEnded){source.destroy();await finished(source,{cleanup:true}).catch(()=>{});}}
}
async function writeNativeArchive(destination:string,archiveId:string,source:AsyncIterable<Uint8Array>|Iterable<Uint8Array>,options:ContentOptions&{expected:{bytes:number;sha256:string}}):Promise<NativeArchiveRef> {
  checkContentOperation(options);const expected=options.expected;
  if(!integer(expected?.bytes)||!hex(expected?.sha256))fail('expected whole identity required');
  const file=path.resolve(destination),ref:NativeArchiveRef={version:5,format:'cohavero-native-archive',file,archiveId,archiveOffset:0,archiveBytes:expected.bytes,archiveSha256:expected.sha256,sealed:true,logicalBytes:expected.bytes,logicalSha256:expected.sha256};validate(ref);
  noLinks(file,true);fs.mkdirSync(path.dirname(file),{recursive:true});noLinks(path.dirname(file));
  if(fs.existsSync(file)){verifyNativeArchive(ref,options);return ref;}
  const temp=path.join(path.dirname(file),'.'+path.basename(file)+'.'+randomUUID()+'.partial'),fd=fs.openSync(temp,'wx');const owner=fs.fstatSync(fd);let count=0;
  try{const h=createHash('sha256');
    for await(const chunk of source){checkContentOperation(options);if(count+chunk.length>expected.bytes)fail('whole source exceeds identity');
      // The upstream reader is block bounded. Slice any foreign iterable chunk before file I/O.
      for(let at=0;at<chunk.length;at+=1024*1024){const b=chunk.subarray(at,at+1024*1024);write(fd,b,count);h.update(b);count+=b.length;}await new Promise<void>(r=>setImmediate(r));}
    if(count!==expected.bytes||h.digest('hex')!==expected.sha256)fail('whole original checksum');fs.fsyncSync(fd);checkContentOperation(options);
    if(!same(owner,fs.statSync(temp))||fs.fstatSync(fd).size!==count)fail('archive temporary replaced');
    noLinks(path.dirname(file));try{fs.linkSync(temp,file);}catch(e:any){if(e.code!=='EEXIST')throw e;verifyNativeArchive(ref,options);}
    return ref;
  }finally{fs.closeSync(fd);if(fs.existsSync(temp)&&same(owner,fs.lstatSync(temp)))fs.unlinkSync(temp);}
}

/** Caller seals registry by exact revision CAS; no new full copy, rename or producer action. */
export function sealNativeArchive(file:string,archiveId:string,expectedArchiveBytes:number,options:ContentOptions={}):NativeArchiveRef {
  checkContentOperation(options);const resolved=path.resolve(file),unlock=lock(resolved);let fd:number|undefined;
  try{fd=fs.openSync(resolved,'r');const before=fs.fstatSync(fd);if(!integer(expectedArchiveBytes)||before.size!==expectedArchiveBytes||!exactStat(before,fs.statSync(resolved)))fail('seal prefix mismatch');
    const h=createHash('sha256');for(let at=0;at<before.size;at+=1024*1024){checkContentOperation(options);h.update(read(fd,at,Math.min(1024*1024,before.size-at)));}
    if(!exactStat(before,fs.fstatSync(fd))||!exactStat(before,fs.statSync(resolved)))fail('changed during seal');const digest=h.digest('hex');
    const ref:NativeArchiveRef={version:5,format:'cohavero-native-archive',file:resolved,archiveId,archiveOffset:0,archiveBytes:before.size,archiveSha256:digest,sealed:true,logicalBytes:before.size,logicalSha256:digest};validate(ref);return ref;
  }finally{if(fd!==undefined)fs.closeSync(fd);unlock();}
}
