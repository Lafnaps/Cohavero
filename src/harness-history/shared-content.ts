import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {readColdItem} from '../cold-history.ts';

type VersionRow={message_namespace:string;message_id:string;version:number;blocks_json:string;edited_at:string|null;completeness:string};
const exists=(db:DatabaseSync,name:string)=>!!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
const normalized=(sql:string)=>sql.replace(/\s+/g,' ').trim();
function view(db:DatabaseSync,name:string,sql:string) {
  const old=db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name=?").get(name) as any;
  if(old&&normalized(old.sql)===normalized(sql))return;
  if(old)db.exec('DROP VIEW '+name);
  db.exec(sql);
}
/** DDL only: no content backfill or native file reads during startup. Physical
 * version rows, rowids, FKs and all six semantic columns keep their identities. */
export function installSharedHistoryContent(db:DatabaseSync) {
  db.exec('SAVEPOINT shared_history_schema');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS history_message_contents(id TEXT PRIMARY KEY,blocks_json TEXT NOT NULL CHECK(json_valid(blocks_json) AND json_type(blocks_json)='array'))`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS history_message_contents_immutable BEFORE UPDATE ON history_message_contents BEGIN SELECT RAISE(ABORT,'Immutable history shared content'); END`);
    if(!(db.prepare('PRAGMA table_info(history_message_versions)').all() as any[]).some(c=>c.name==='shared_content_id'))
      db.exec('ALTER TABLE history_message_versions ADD COLUMN shared_content_id TEXT REFERENCES history_message_contents(id)');
    view(db,'history_resolved_message_versions',`CREATE VIEW history_resolved_message_versions AS
      SELECT v.message_namespace,v.message_id,v.version,CASE WHEN v.shared_content_id IS NULL THEN v.blocks_json ELSE c.blocks_json END AS blocks_json,v.edited_at,v.completeness
      FROM history_message_versions v LEFT JOIN history_message_contents c ON c.id=v.shared_content_id`);
    // Keep live history_tombstones & history_message_heads in core schema so retiring history_delta_* never breaks live reads.
    if(exists(db,'history_messages')) {
      const hadHeads = exists(db,'history_message_heads');
      db.exec(`CREATE TABLE IF NOT EXISTS history_tombstones(
        migration_id TEXT NOT NULL,table_name TEXT NOT NULL,row_key_json TEXT NOT NULL,
        object_namespace TEXT,object_id TEXT,deleted_revision INTEGER NOT NULL,
        source_fingerprint TEXT NOT NULL,previous_row_sha256 TEXT NOT NULL,active INTEGER NOT NULL CHECK(active IN (0,1)),
        restored_revision INTEGER,
        PRIMARY KEY(migration_id,table_name,row_key_json)
      );
      CREATE INDEX IF NOT EXISTS history_tombstones_lookup ON history_tombstones(table_name,object_namespace,object_id,active);
      CREATE TABLE IF NOT EXISTS history_message_heads(
        message_namespace TEXT NOT NULL,message_id TEXT NOT NULL,current_version INTEGER NOT NULL,
        PRIMARY KEY(message_namespace,message_id),
        FOREIGN KEY(message_namespace,message_id,current_version) REFERENCES history_message_versions(message_namespace,message_id,version)
      );
      CREATE TRIGGER IF NOT EXISTS history_message_head_insert AFTER INSERT ON history_message_versions BEGIN
        INSERT INTO history_message_heads VALUES(NEW.message_namespace,NEW.message_id,NEW.version)
        ON CONFLICT(message_namespace,message_id) DO UPDATE SET current_version=max(current_version,excluded.current_version);
      END;`);
      if (!hadHeads) {
        db.exec(`INSERT OR IGNORE INTO history_message_heads SELECT message_namespace,message_id,max(version)
          FROM history_message_versions GROUP BY message_namespace,message_id;`);
      }
    }
    installCurrentMessageContentView(db);
    const ensureIndex=(name:string,ddl:string)=>{
      const old=db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name) as {sql?:string}|undefined;
      if(old?.sql&&normalized(old.sql)===normalized(ddl))return;
      if(old)db.exec('DROP INDEX '+name);
      db.exec(ddl);
    };
    if(exists(db,'history_messages')) {
      ensureIndex('history_messages_conv_time',"CREATE INDEX history_messages_conv_time ON history_messages(conversation_namespace, conversation_id, coalesce(source_created_at, received_at, '') DESC, namespace DESC, id DESC)");
    }
    if(exists(db,'history_artifacts')) {
      ensureIndex('history_artifacts_legacy_collection',"CREATE INDEX history_artifacts_legacy_collection ON history_artifacts(namespace, id) WHERE json_type(metadata_json,'$.legacyCollection')='object'");
    }
    db.exec('RELEASE shared_history_schema');
  } catch(error){db.exec('ROLLBACK TO shared_history_schema; RELEASE shared_history_schema');throw error;}
}
export function installCurrentMessageContentView(db:DatabaseSync) {
  if(!exists(db,'history_resolved_message_versions'))return;
  const heads=exists(db,'history_message_heads');
  view(db,'history_current_messages',`CREATE VIEW history_current_messages AS SELECT m.*,v.version,v.blocks_json,v.completeness,v.edited_at
    FROM history_messages m JOIN history_resolved_message_versions v ON v.message_namespace=m.namespace AND v.message_id=m.id
    ${heads?'JOIN history_message_heads h ON h.message_namespace=m.namespace AND h.message_id=m.id AND h.current_version=v.version':
      'WHERE v.version=(SELECT max(v2.version) FROM history_message_versions v2 WHERE v2.message_namespace=m.namespace AND v2.message_id=m.id)'}`);
}
/** Pure reader selection also supports pre-extension immutable snapshots. */
export function historyVersionsTable(db:DatabaseSync) {
  return exists(db,'history_resolved_message_versions')?'history_resolved_message_versions':'history_message_versions';
}
function retainContent(db:DatabaseSync,blocks:string) {
  const id=createHash('sha256').update(blocks).digest('hex'),old=db.prepare('SELECT blocks_json FROM history_message_contents WHERE id=?').get(id) as any;
  if(old&&old.blocks_json!==blocks)throw Error('History shared content digest conflict');
  if(!old)db.prepare('INSERT INTO history_message_contents VALUES(?,?)').run(id,blocks);
  return {id,inserted:!old};
}
/**
 * Atomically re-hydrate an immutable version from cold-history.sqlite back into
 * hot history_message_versions (inside the caller's main transaction) before
 * inserting a new FK row (occurrence, reply_link, alias, web_native_link).
 */
export function rehydrateColdVersion(db:DatabaseSync,namespace:string,id:string,version:number):boolean {
  if(db.prepare('SELECT 1 FROM history_message_versions WHERE message_namespace=? AND message_id=? AND version=?').get(namespace,id,version))return true;
  const cold=readColdItem(db,'message_version',namespace,id,String(version));
  if(!cold)return false;
  const item=cold.item;
  const blocksJson=typeof item.blocks_json==='string'?item.blocks_json:JSON.stringify(item.blocks??[]);
  const editedAt=item.edited_at??null;
  const completeness=String(item.completeness??'unknown');
  const shared=exists(db,'history_message_contents');
  if(shared) {
    const content=retainContent(db,blocksJson);
    db.prepare('INSERT OR IGNORE INTO history_message_versions(message_namespace,message_id,version,blocks_json,edited_at,completeness,shared_content_id) VALUES(?,?,?,?,?,?,?)')
      .run(namespace,id,version,'[]',editedAt,completeness,content.id);
  } else {
    db.prepare('INSERT OR IGNORE INTO history_message_versions(message_namespace,message_id,version,blocks_json,edited_at,completeness) VALUES(?,?,?,?,?,?)')
      .run(namespace,id,version,blocksJson,editedAt,completeness);
  }
  return true;
}

export function putHistoryVersion(db:DatabaseSync,row:VersionRow):'inserted'|'unchanged' {
  const old=db.prepare(`SELECT * FROM ${historyVersionsTable(db)} WHERE message_namespace=? AND message_id=? AND version=?`).get(row.message_namespace,row.message_id,row.version) as any;
  if(old) {
    if(Object.entries(row).some(([key,value])=>old[key]!==value))throw Object.assign(Error('Immutable history identity conflict: history_message_versions'),{status:409});
    return 'unchanged';
  }
  const cold=readColdItem(db,'message_version',row.message_namespace,row.message_id,String(row.version));
  if(cold) {
    const c=cold.item;
    const coldRow:VersionRow={
      message_namespace:String(c.message_namespace),
      message_id:String(c.message_id),
      version:Number(c.version),
      blocks_json:typeof c.blocks_json==='string'?c.blocks_json:JSON.stringify(c.blocks??[]),
      edited_at:c.edited_at??null,
      completeness:String(c.completeness),
    };
    if(Object.entries(row).some(([key,value])=>(coldRow as any)[key]!==value))
      throw Object.assign(Error('Immutable history identity conflict: history_message_versions'),{status:409});
    return 'unchanged';
  }
  const shared=exists(db,'history_message_contents');
  if(shared) {
    const content=retainContent(db,row.blocks_json);
    db.prepare('INSERT INTO history_message_versions(message_namespace,message_id,version,blocks_json,edited_at,completeness,shared_content_id) VALUES(?,?,?,?,?,?,?)')
      .run(row.message_namespace,row.message_id,row.version,'[]',row.edited_at,row.completeness,content.id);
  } else db.prepare('INSERT INTO history_message_versions(message_namespace,message_id,version,blocks_json,edited_at,completeness) VALUES(?,?,?,?,?,?)')
    .run(row.message_namespace,row.message_id,row.version,row.blocks_json,row.edited_at,row.completeness);
  return 'inserted';
}
/** Explicit bounded CAS migration. Equal bytes may be physically shared even
 * for separate sends; this never establishes or changes logical identity. */
export function shareHistoryContentBatch(db:DatabaseSync,options:{after?:number;limit?:number}={}) {
  const after=options.after??0,limit=options.limit??256;
  if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>4096)throw Error('Invalid history content migration bound');
  if(!exists(db,'history_message_contents'))throw Error('Shared history readers are not installed');
  const rows=db.prepare('SELECT rowid AS cursor,* FROM history_message_versions WHERE rowid>? AND shared_content_id IS NULL ORDER BY rowid LIMIT ?').all(after,limit) as any[];
  let originalBytes=0,newContentBytes=0,sharedCopies=0;
  db.exec('SAVEPOINT share_history_content');
  try {
    for(const row of rows) {
      const content=retainContent(db,row.blocks_json),bytes=Buffer.byteLength(row.blocks_json);originalBytes+=bytes;if(content.inserted)newContentBytes+=bytes;else sharedCopies++;
      const changed=db.prepare("UPDATE history_message_versions SET blocks_json='[]',shared_content_id=? WHERE rowid=? AND blocks_json=? AND shared_content_id IS NULL").run(content.id,row.cursor,row.blocks_json);
      if(changed.changes!==1)throw Error('History content migration CAS conflict');
    }
    db.exec('RELEASE share_history_content');
  } catch(error){db.exec('ROLLBACK TO share_history_content; RELEASE share_history_content');throw error;}
  return {after:rows.at(-1)?.cursor??after,complete:rows.length<limit,processed:rows.length,sharedCopies,originalBytes,newContentBytes};
}
