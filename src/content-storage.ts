import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync, backup,type StatementSync} from 'node:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {finished} from 'node:stream/promises';
import {zstdCompressSync, zstdDecompressSync} from 'node:zlib';

/** Useful event/attachment bytes only. Full native journals belong in archive/native. */
export interface SqliteContentRef {
  version:4; format:'cohavero-sqlite'; database:string; storeId:string; objectId:string;
  logicalBytes:number; logicalSha256:string;
}
export interface ContentWriteTracker {
  storeId?: string;
  objectExistedBefore?: boolean;
  publishedObjectId?: string;
  observedObjectId?: string;
  insertedChunks: string[];
  touchedChunks: string[];
}
export interface ContentOptions {
  signal?: AbortSignal;
  deadline?: number;
  expected?: {bytes: number; sha256: string};
  expectedStoreId?: string;
  validate?: () => void;
  tracker?: ContentWriteTracker;
  /** Invoked synchronously right after publish() commits and BEFORE chunk pins are released. */
  onObjectPinned?: (release: () => void) => void;
}
export const CONTENT_CHUNK_BYTES=128*1024;
export const MAX_CONTENT_CHUNK_BYTES=1024*1024;
// Existing attachments are bounded at 256MiB. Larger explicit external exceptions remain possible.
export const MAX_CONTENT_BYTES=1_000_000_000;
const MAX_PARTS=Math.ceil(MAX_CONTENT_BYTES/(64*1024)), MAX_RANGE=64*1024*1024;
const sha=(b:Uint8Array|string)=>createHash('sha256').update(b).digest('hex');
const hex=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const uuid=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9-]{36}$/.test(s);
const integer=(n:unknown)=>Number.isSafeInteger(n)&&Number(n)>=0;
function fail(s:string):never {throw Object.assign(Error('Content storage: '+s),{status:409});}
export const isSqliteContent=(s:unknown):s is SqliteContentRef=>!!s&&typeof s==='object'&&(s as any).version===4;
export const sqliteStorageWritesEnabled=()=>process.env.COHAVERO_SQLITE_STORAGE_WRITE==='1';
export const contentDatabasePath=(workspaceFile:string)=>path.join(path.dirname(path.resolve(workspaceFile)),'content.sqlite');
export function checkContentOperation(options:ContentOptions={}) {
  if(options.signal?.aborted)throw options.signal.reason??Error('Content operation cancelled');
  if(options.deadline!==undefined&&(!Number.isFinite(options.deadline)||Date.now()>=options.deadline))fail('deadline');
  options.validate?.();
}
function noLinks(file:string,missing=false) {
  let current=path.parse(path.resolve(file)).root;
  for(const p of path.resolve(file).slice(current.length).split(path.sep).filter(Boolean)) {
    current=path.join(current,p);
    try {if(fs.lstatSync(current).isSymbolicLink())fail('linked database path');}
    catch(e:any){if(missing&&e.code==='ENOENT')return;throw e;}
  }
}
export function isValidSqliteContentRef(
  ref: unknown,
  platform: NodeJS.Platform = process.platform,
): ref is SqliteContentRef {
  if (!ref || typeof ref !== 'object') return false;
  const r = ref as Record<string, unknown>;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return (
    r.version === 4 &&
    r.format === 'cohavero-sqlite' &&
    typeof r.database === 'string' &&
    r.database.length > 0 &&
    !/[\x00-\x1f]/.test(r.database) &&
    pathApi.isAbsolute(r.database) &&
    uuid(r.storeId) &&
    hex(r.objectId) &&
    hex(r.logicalSha256) &&
    r.objectId === r.logicalSha256 &&
    integer(r.logicalBytes) &&
    (r.logicalBytes as number) <= MAX_CONTENT_BYTES
  );
}
function validateRef(ref:SqliteContentRef) {
  if(!isValidSqliteContentRef(ref))fail('invalid typed reference');
}
interface Part {ordinal:number;offset:number;bytes:number;sha256:string;}
interface ObjectRow {id:string;bytes:number;sha256:string;recipe_sha256:string;parts:number;}
const recipeHash=(parts:Part[])=>sha(JSON.stringify(parts));
const SCHEMA=`
CREATE TABLE IF NOT EXISTS content_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS content_chunks(
 sha256 TEXT PRIMARY KEY, bytes INTEGER NOT NULL CHECK(bytes>0 AND bytes<=1048576),
 codec TEXT NOT NULL CHECK(codec IN ('raw','zstd')), stored_sha256 TEXT NOT NULL,
 data BLOB NOT NULL CHECK(length(data)>0 AND length(data)<=1048576)
) STRICT;
CREATE TABLE IF NOT EXISTS content_objects(
 id TEXT PRIMARY KEY, bytes INTEGER NOT NULL CHECK(bytes>=0 AND bytes<=1000000000),
 sha256 TEXT NOT NULL CHECK(id=sha256), recipe_sha256 TEXT NOT NULL,
 parts INTEGER NOT NULL CHECK(parts>=0 AND parts<=15259)
) STRICT;
CREATE TABLE IF NOT EXISTS content_parts(
 object_id TEXT NOT NULL REFERENCES content_objects(id), ordinal INTEGER NOT NULL,
 offset INTEGER NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL REFERENCES content_chunks(sha256),
 PRIMARY KEY(object_id,ordinal), UNIQUE(object_id,offset)
) STRICT;
CREATE INDEX IF NOT EXISTS content_parts_range ON content_parts(object_id,offset);
CREATE INDEX IF NOT EXISTS content_parts_sha256 ON content_parts(sha256);
`;

/** Short-lived connection; readers never create a missing store. No GC in format1. */
export class ContentStore {
  readonly database:string;readonly db:DatabaseSync;readonly storeId:string;readonly writable:boolean;
  private chunkQuery?:StatementSync;
  constructor(database:string,options:{write?:boolean;expectedStoreId?:string}={}) {
    this.database=path.resolve(database);this.writable=!!options.write;
    const existed=fs.existsSync(this.database);
    if(options.expectedStoreId&&!existed)fail('bound store missing');
    noLinks(this.database,this.writable);
    if(this.writable){fs.mkdirSync(path.dirname(this.database),{recursive:true});noLinks(path.dirname(this.database));}
    else if(!fs.lstatSync(this.database).isFile())fail('missing database');
    this.db=new DatabaseSync(this.database,{readOnly:!this.writable});
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=25; PRAGMA cache_size=-32768; PRAGMA temp_store=MEMORY;');
      // Reject an unrelated/replaced database before any schema/journal-mode mutation.
      if(existed){
        const format=this.db.prepare("SELECT value FROM content_meta WHERE key='format'").get() as any;
        const identity=this.db.prepare("SELECT value FROM content_meta WHERE key='storeId'").get() as any;
        if(format?.value!=='1'||!uuid(identity?.value)||options.expectedStoreId&&identity.value!==options.expectedStoreId)fail('store UUID/format mismatch');
      }
      if(this.writable){
        if(!existed)this.db.exec('PRAGMA page_size=16384;');
        this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
        this.db.exec('BEGIN IMMEDIATE');
        try {
          this.db.exec(SCHEMA);
          this.db.prepare("INSERT OR IGNORE INTO content_meta VALUES('format','1')").run();
          this.db.prepare("INSERT OR IGNORE INTO content_meta VALUES('storeId',?)").run(randomUUID());
          this.db.exec('COMMIT');
        }catch(e){this.db.exec('ROLLBACK');throw e;}
      } else this.db.exec('PRAGMA query_only=ON;');
      const format=this.db.prepare("SELECT value FROM content_meta WHERE key='format'").get() as any;
      const identity=this.db.prepare("SELECT value FROM content_meta WHERE key='storeId'").get() as any;
      if(format?.value!=='1'||!uuid(identity?.value)||options.expectedStoreId&&identity.value!==options.expectedStoreId)fail('store UUID/format mismatch');
      this.storeId=identity.value;
    }catch(e){this.db.close();throw e;}
  }
  close(){this.db.close();}
  ref(id:string,bytes:number):SqliteContentRef{return {version:4,format:'cohavero-sqlite',database:this.database,storeId:this.storeId,objectId:id,logicalBytes:bytes,logicalSha256:id};}
  inspect(ref:SqliteContentRef):{object:ObjectRow;parts:Part[]} {
    validateRef(ref);if(ref.storeId!==this.storeId||path.resolve(ref.database)!==this.database)fail('foreign reference');
    const object=this.db.prepare('SELECT * FROM content_objects WHERE id=?').get(ref.objectId) as unknown as ObjectRow|undefined;
    if(!object||object.bytes!==ref.logicalBytes||object.sha256!==ref.logicalSha256||!integer(object.parts)||object.parts>MAX_PARTS)fail('object not completely published');
    const parts=this.db.prepare('SELECT ordinal,offset,bytes,sha256 FROM content_parts WHERE object_id=? ORDER BY ordinal').all(ref.objectId) as unknown as Part[];
    if(parts.length!==object.parts)fail('incomplete recipe');
    let end=0;
    for(let i=0;i<parts.length;i++){
      const p=parts[i];if(p.ordinal!==i||p.offset!==end||!integer(p.bytes)||p.bytes<1||p.bytes>MAX_CONTENT_CHUNK_BYTES||!hex(p.sha256))fail('recipe bounds');end+=p.bytes;
    }
    if(end!==object.bytes||recipeHash(parts)!==object.recipe_sha256)fail('recipe checksum');
    return {object,parts};
  }
  chunk(part:Part,provided?:any):Buffer {
    const row=provided??(this.chunkQuery??=this.db.prepare('SELECT bytes,codec,stored_sha256,data FROM content_chunks WHERE sha256=?')).get(part.sha256) as any;
    if(!row||row.bytes!==part.bytes||!(row.data instanceof Uint8Array)||row.data.length>MAX_CONTENT_CHUNK_BYTES||sha(row.data)!==row.stored_sha256)fail('chunk missing/corrupt');
    // Raw stored bytes ARE decoded bytes: one digest proves both identities, with no extra 1MiB copy.
    if(row.codec==='raw'){
      if(row.data.length!==part.bytes||row.stored_sha256!==part.sha256)fail('decoded chunk checksum');
      return Buffer.from(row.data.buffer,row.data.byteOffset,row.data.byteLength);
    }
    const b=row.codec==='zstd'?zstdDecompressSync(row.data,{maxOutputLength:MAX_CONTENT_CHUNK_BYTES}):fail('chunk codec');
    if(b.length!==part.bytes||sha(b)!==part.sha256)fail('decoded chunk checksum');return b;
  }
  *chunks(objectId:string,parts:Part[]):Generator<Buffer> {
    const query=this.db.prepare('SELECT p.ordinal,c.bytes,c.codec,c.stored_sha256,c.data FROM content_parts p JOIN content_chunks c ON c.sha256=p.sha256 WHERE p.object_id=? AND p.ordinal>=? AND p.ordinal<? ORDER BY p.ordinal');
    for(let at=0;at<parts.length;){let end=at,bytes=0;
      while(end<parts.length&&bytes+parts[end].bytes<=MAX_CONTENT_CHUNK_BYTES){bytes+=parts[end].bytes;end++;}
      if(end===at)fail('stream batch bound');
      const rows=query.all(objectId,at,end) as any[];if(rows.length!==end-at)fail('incomplete stream chunk batch');
      for(let i=0;i<rows.length;i++){if(rows[i].ordinal!==at+i)fail('stream order');yield this.chunk(parts[at+i],rows[i]);}at=end;
    }
  }
  writeChunk(bytes:Buffer,options:ContentOptions) {
    checkContentOperation(options);if(!this.writable||!bytes.length||bytes.length>CONTENT_CHUNK_BYTES)fail('write bound');
    const hash=sha(bytes),prior=this.db.prepare('SELECT bytes FROM content_chunks WHERE sha256=?').get(hash) as any;
    if(prior){
      if(prior.bytes!==bytes.length||!this.chunk({ordinal:0,offset:0,bytes:bytes.length,sha256:hash}).equals(bytes))fail('hash collision');
      if(options.tracker){
        options.tracker.storeId=this.storeId;
        options.tracker.touchedChunks.push(hash);
      }
      return hash;
    }
    const compressed=zstdCompressSync(bytes),data=compressed.length<bytes.length?compressed:bytes,codec=data===bytes?'raw':'zstd';
    // One bounded durable chunk transaction; an interrupted writer leaves only unreferenced chunks.
    const info=this.db.prepare('INSERT OR IGNORE INTO content_chunks VALUES(?,?,?,?,?)').run(hash,bytes.length,codec,sha(data),data);
    if(options.tracker){
      options.tracker.storeId=this.storeId;
      options.tracker.touchedChunks.push(hash);
      if(info.changes>0)options.tracker.insertedChunks.push(hash);
    }
    if(!this.chunk({ordinal:0,offset:0,bytes:bytes.length,sha256:hash}).equals(bytes))fail('concurrent chunk differs');
    return hash;
  }
  publish(parts:Part[],bytes:number,hash:string,options:ContentOptions):SqliteContentRef {
    checkContentOperation(options);if(options.expected&&(options.expected.bytes!==bytes||options.expected.sha256!==hash))fail('expected content differs');
    const ref=this.ref(hash,bytes);this.db.exec('BEGIN IMMEDIATE');
    try{
      checkContentOperation(options);
      const old=this.db.prepare('SELECT id FROM content_objects WHERE id=?').get(hash);
      if(options.tracker){
        options.tracker.storeId=this.storeId;
        options.tracker.objectExistedBefore=!!old;
        options.tracker.observedObjectId=hash;
      }
      if(!old){
        this.db.prepare('INSERT INTO content_objects VALUES(?,?,?,?,?)').run(hash,bytes,hash,recipeHash(parts),parts.length);
        const put=this.db.prepare('INSERT INTO content_parts VALUES(?,?,?,?,?)');
        for(const p of parts)put.run(hash,p.ordinal,p.offset,p.bytes,p.sha256);
      }
      const observed=this.inspect(ref);
      if(recipeHash(observed.parts)!==recipeHash(parts)){
        // Imported content may have older <=1MiB boundaries. A matching full logical object is reused.
        const h=createHash('sha256');for(const p of observed.parts)h.update(this.chunk(p));if(h.digest('hex')!==hash)fail('existing object checksum differs');
      }
      checkContentOperation(options);this.db.exec('COMMIT');
      if(options.tracker&&!old)options.tracker.publishedObjectId=hash;
      return ref;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
}

// 109-V8-P1-01: In-process refcount pins for chunks and objects currently held by active writers
// or uncommitted attachment registrations so rolling back one stopped upload never deletes a shared
// chunk or deduplicated object still in use by a concurrent writer in another conversation.
const activeChunkPins = new Map<string, Map<string, number>>();
const activeObjectPins = new Map<string, Map<string, number>>();

function pinDbKey(database: string): string {
  const resolved = path.resolve(database);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pinInTable(table: Map<string, Map<string, number>>, dbKey: string, key: string): void {
  let counts = table.get(dbKey);
  if (!counts) {
    counts = new Map();
    table.set(dbKey, counts);
  }
  counts.set(key, (counts.get(key) || 0) + 1);
}

function unpinInTable(table: Map<string, Map<string, number>>, dbKey: string, key: string): void {
  const counts = table.get(dbKey);
  if (!counts) return;
  const next = (counts.get(key) || 0) - 1;
  if (next <= 0) counts.delete(key);
  else counts.set(key, next);
  if (counts.size === 0) table.delete(dbKey);
}

function isPinnedInTable(table: Map<string, Map<string, number>>, dbKey: string, key: string): boolean {
  return (table.get(dbKey)?.get(key) || 0) > 0;
}

export function pinContentObject(database: string, objectId: string): () => void {
  const dbKey = pinDbKey(database);
  pinInTable(activeObjectPins, dbKey, objectId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    unpinInTable(activeObjectPins, dbKey, objectId);
  };
}

/**
 * Clean up newly inserted content_objects/content_parts/content_chunks created by an aborted
 * or rolled-back upload (109-V7-P1-01 & 109-V8-P1-01). Never removes any object or chunk
 * currently pinned by another concurrent active writer/upload, any pre-existing deduplicated
 * object (or any object referenced by committed workspace/cold rows), or any chunk still
 * referenced by content_parts.
 */
export function purgeUnreferencedContent(
  database: string,
  tracker: ContentWriteTracker,
  isObjectReferenced?: (objectId: string) => boolean,
): void {
  const dbPath = path.resolve(database);
  const dbKey = pinDbKey(dbPath);
  if (!fs.existsSync(dbPath)) return;
  const candidateObjId = isObjectReferenced
    ? tracker.observedObjectId || tracker.publishedObjectId
    : !tracker.objectExistedBefore
      ? tracker.publishedObjectId
      : undefined;
  const candidateChunks = tracker.touchedChunks.length > 0 ? tracker.touchedChunks : tracker.insertedChunks;
  if (!candidateObjId && candidateChunks.length === 0) return;
  closeContentReadStores(dbPath);
  const s = new ContentStore(dbPath, {write: true, expectedStoreId: tracker.storeId});
  try {
    s.db.exec('BEGIN IMMEDIATE');
    try {
      if (candidateObjId && !isPinnedInTable(activeObjectPins, dbKey, candidateObjId) && !isObjectReferenced?.(candidateObjId)) {
        s.db.prepare('DELETE FROM content_parts WHERE object_id=?').run(candidateObjId);
        s.db.prepare('DELETE FROM content_objects WHERE id=?').run(candidateObjId);
      }
      const delChunk = s.db.prepare(
        'DELETE FROM content_chunks WHERE sha256=? AND NOT EXISTS (SELECT 1 FROM content_parts WHERE content_parts.sha256=content_chunks.sha256)',
      );
      for (const chunkSha of new Set(candidateChunks)) {
        if (isPinnedInTable(activeChunkPins, dbKey, chunkSha)) continue;
        delChunk.run(chunkSha);
      }
      s.db.exec('COMMIT');
    } catch (e) {
      s.db.exec('ROLLBACK');
      throw e;
    }
  } finally {
    s.close();
  }
}
export function initializeContentStore(database:string,options:ContentOptions={}) {
  checkContentOperation(options);const s=new ContentStore(database,{write:true,expectedStoreId:options.expectedStoreId});
  try{return {database:s.database,storeId:s.storeId};}finally{s.close();}
}

// Reuse only idle read connections, never a read transaction or decoded payload.
// Bound handles/lifetime explicitly; restore/retirement can close them before replacing a DB.
interface IdleReader {store:ContentStore;pin:string;timer:ReturnType<typeof setTimeout>;}
const idleReaders=new Map<string,IdleReader>();
function filePin(database:string){noLinks(database);const s=fs.lstatSync(database,{bigint:true});if(!s.isFile())fail('database is not regular');return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');}
export function closeContentReadStores(database?:string){
  for(const [key,entry] of idleReaders){if(database&&key!==path.resolve(database))continue;clearTimeout(entry.timer);entry.store.close();idleReaders.delete(key);}
}
function reader(ref:SqliteContentRef):ContentStore {
  validateRef(ref);const database=path.resolve(ref.database),pin=filePin(database);let entry=idleReaders.get(database);
  if(entry&&(entry.pin!==pin||entry.store.storeId!==ref.storeId)){closeContentReadStores(database);entry=undefined;}
  if(!entry){
    while(idleReaders.size>=4)closeContentReadStores(idleReaders.keys().next().value!);
    const store=new ContentStore(database,{expectedStoreId:ref.storeId});
    if(filePin(database)!==pin){store.close();fail('database changed while opening');}
    const timer=setTimeout(()=>closeContentReadStores(database),5000);timer.unref();
    entry={store,pin,timer};idleReaders.set(database,entry);
  }
  // Each query sees current committed SQLite state. UUID is never trusted from the connection cache alone.
  const identity=entry.store.db.prepare("SELECT value FROM content_meta WHERE key='storeId'").get() as any;
  if(identity?.value!==ref.storeId){closeContentReadStores(database);fail('store UUID changed');}
  return entry.store;
}

function writer(database:string,options:ContentOptions) {
  checkContentOperation(options);
  const dbPath=path.resolve(database), dbKey=pinDbKey(dbPath);
  const store=new ContentStore(dbPath,{write:true,expectedStoreId:options.expectedStoreId}),parts:Part[]=[],hash=createHash('sha256');
  const pinnedChunks=new Set<string>();
  let size=0,tail=Buffer.alloc(0);
  const take=(bytes:Buffer)=>{
    if(size+bytes.length>MAX_CONTENT_BYTES)fail('use registered external storage for payload above 1GB');
    hash.update(bytes);
    const h=store.writeChunk(bytes,options);
    if(!pinnedChunks.has(h)){
      pinnedChunks.add(h);
      pinInTable(activeChunkPins,dbKey,h);
    }
    parts.push({ordinal:parts.length,offset:size,bytes:bytes.length,sha256:h});
    size+=bytes.length;
  };
  return {store,
    releasePins(){
      for(const h of pinnedChunks)unpinInTable(activeChunkPins,dbKey,h);
      pinnedChunks.clear();
    },
    feed(chunk:Uint8Array){checkContentOperation(options);const incoming=Buffer.from(chunk.buffer,chunk.byteOffset,chunk.byteLength);let at=0;
      if(tail.length){const n=Math.min(CONTENT_CHUNK_BYTES-tail.length,incoming.length);tail=Buffer.concat([tail,incoming.subarray(0,n)]);at=n;if(tail.length===CONTENT_CHUNK_BYTES){take(tail);tail=Buffer.alloc(0);}}
      for(;at+CONTENT_CHUNK_BYTES<=incoming.length;at+=CONTENT_CHUNK_BYTES)take(incoming.subarray(at,at+CONTENT_CHUNK_BYTES));
      if(at<incoming.length)tail=Buffer.from(incoming.subarray(at));
    },finish(){if(tail.length)take(tail);return store.publish(parts,size,hash.digest('hex'),options);}};
}
export function publishContentBuffer(database:string,bytes:Buffer,options:ContentOptions={}):SqliteContentRef {
  // Store.event already owns its serialized Buffer; iterating bounded slices adds no full copy.
  if(bytes.length>MAX_CONTENT_BYTES)fail('use registered external storage for payload above 1GB');
  const w=writer(database,options);
  try{
    w.feed(bytes);
    const ref=w.finish();
    if(options.onObjectPinned)options.onObjectPinned(pinContentObject(database,ref.objectId));
    return ref;
  }finally{w.releasePins();w.store.close();}
}
export async function publishContentStream(database:string,source:AsyncIterable<Uint8Array>|Iterable<Uint8Array>,options:ContentOptions={}):Promise<SqliteContentRef> {
  let w:ReturnType<typeof writer>|undefined;
  try{
    w=writer(database,options);
    for await(const chunk of source){w.feed(chunk);await new Promise<void>(r=>setImmediate(r));}
    const ref=w.finish();
    if(options.onObjectPinned)options.onObjectPinned(pinContentObject(database,ref.objectId));
    return ref;
  }
  catch(error){
    // A preflight failure can occur before for-await starts (e.g. bound UUID mismatch).
    // Wait for a staged file stream's close before its caller removes the owned upload file.
    if(source instanceof Readable){source.destroy();await finished(source,{cleanup:true}).catch(()=>{});}
    throw error;
  }finally{w?.releasePins();w?.store.close();}
}
export function inspectContent(ref:SqliteContentRef) {
  return reader(ref).inspect(ref);
}
export function readContentRange(ref:SqliteContentRef,offset:number,length:number):Buffer {
  validateRef(ref);if(!integer(offset)||!integer(length)||length>MAX_RANGE||offset+length>ref.logicalBytes)fail('range bounds');
  const s=reader(ref);
  const {parts}=s.inspect(ref),out=Buffer.allocUnsafe(length);let written=0;
    for(const p of parts){if(p.offset+p.bytes<=offset)continue;if(p.offset>=offset+length)break;const raw=s.chunk(p),from=Math.max(offset,p.offset)-p.offset,to=Math.min(offset+length,p.offset+p.bytes)-p.offset;raw.copy(out,written,from,to);written+=to-from;}
    if(written!==length)fail('incomplete range');return out;
}
export function createContentReadStream(ref:SqliteContentRef):Readable {
  validateRef(ref);return Readable.from((async function*(){
    const s=new ContentStore(ref.database,{expectedStoreId:ref.storeId});
    try{const {parts}=s.inspect(ref),hash=createHash('sha256');let bytes=0;
      for(const b of s.chunks(ref.objectId,parts)){hash.update(b);bytes+=b.length;for(let i=0;i<b.length;i+=65536)yield b.subarray(i,i+65536);}
      if(bytes!==ref.logicalBytes||hash.digest('hex')!==ref.logicalSha256)fail('whole content checksum');
    }finally{s.close();}
  })(),{objectMode:false,highWaterMark:65536});
}
export function verifyContent(ref:SqliteContentRef,options:ContentOptions={}) {
  validateRef(ref);const s=new ContentStore(ref.database,{expectedStoreId:ref.storeId});
  try{const {parts}=s.inspect(ref),hash=createHash('sha256');let bytes=0;for(const b of s.chunks(ref.objectId,parts)){checkContentOperation(options);hash.update(b);bytes+=b.length;}
    const sha256=hash.digest('hex');if(bytes!==ref.logicalBytes||sha256!==ref.logicalSha256)fail('whole content checksum');return {verified:true as const,bytes,sha256};
  }finally{s.close();}
}
export function verifyContentReferences(database:string,refs:SqliteContentRef[],options:ContentOptions={}) {
  const seen=new Set<string>(),s=new ContentStore(database,{expectedStoreId:options.expectedStoreId});let bytes=0;
  try{for(const ref of refs){checkContentOperation(options);const rebound={...ref,database:path.resolve(database)};s.inspect(rebound);
    if(seen.has(ref.storeId+':'+ref.objectId))continue;const result=verifyContent(rebound,options);seen.add(ref.storeId+':'+ref.objectId);bytes+=result.bytes;}
    return {verified:true as const,objects:seen.size,logicalBytes:bytes};
  }finally{s.close();}
}
export async function snapshotContentStore(database:string,destination:string,refs:SqliteContentRef[],options:ContentOptions={}) {
  checkContentOperation(options);noLinks(destination,true);if(fs.existsSync(destination))fail('snapshot destination exists');
  const s=new ContentStore(database,{expectedStoreId:options.expectedStoreId});try{
    s.db.exec('PRAGMA busy_timeout=15000;');
    // Pin a WAL read snapshot before inspecting refs and backing up so concurrent
    // writers on another connection cannot force SQLite online backup restarts.
    s.db.exec('BEGIN DEFERRED');
    try{
      s.db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      for(const ref of refs){checkContentOperation(options);s.inspect(ref);}
      await backup(s.db,destination,{rate:256,progress:()=>{checkContentOperation(options);}});
    }finally{
      try{s.db.exec('ROLLBACK');}catch{}
    }
    checkContentOperation(options);const closure=verifyContentReferences(destination,refs,options);
    return {database:path.resolve(destination),storeId:s.storeId,...closure};
  }finally{s.close();}
}
