import type {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {publishContentBuffer,initializeContentStore,type SqliteContentRef,type ContentOptions} from './content-storage.ts';
import {bumpStorageReferenceRevision} from './storage-reference-revision.ts';

export function installMainContentBinding(db:DatabaseSync,enabled?:boolean) {
 db.exec(`CREATE TABLE IF NOT EXISTS storage_content_store(id INTEGER PRIMARY KEY CHECK(id=1),main_uuid TEXT NOT NULL,database_path TEXT NOT NULL,store_id TEXT,writer_enabled INTEGER NOT NULL CHECK(writer_enabled IN (0,1)))`);
 const file=(db.prepare('PRAGMA database_list').all() as any[]).find(row=>row.name==='main')?.file;
 const database=file?path.join(path.dirname(file),'content.sqlite'):'';
 const active=enabled??process.env.COHAVERO_SQLITE_STORAGE_WRITE==='1';
 db.prepare('INSERT OR IGNORE INTO storage_content_store VALUES(1,?,?,NULL,?)').run(randomUUID(),database,Number(active));
 if(enabled!==undefined||process.env.COHAVERO_SQLITE_STORAGE_WRITE!==undefined)db.prepare('UPDATE storage_content_store SET writer_enabled=? WHERE id=1').run(Number(active));
 const binding=mainContentBinding(db);if(binding&&binding.database_path!==database)throw Error('Main content path requires verified restore rebasing');if(binding?.writer_enabled&&database){const ready=initializeContentStore(database,{...(binding.store_id?{expectedStoreId:binding.store_id}:{})});if(db.prepare('UPDATE storage_content_store SET store_id=? WHERE id=1 AND (store_id IS NULL OR store_id=?)').run(ready.storeId,ready.storeId).changes!==1)throw Error('Content UUID binding changed at activation');if(!binding.store_id)bumpStorageReferenceRevision(db);}
}
export function mainContentBinding(db:DatabaseSync) {
 const installed=db.prepare("SELECT 1 FROM sqlite_master WHERE name='storage_content_store'").get();
 return installed?db.prepare('SELECT * FROM storage_content_store WHERE id=1').get() as {main_uuid:string;database_path:string;store_id:string|null;writer_enabled:number}|undefined:undefined;
}
export const sqliteStorageWriterEnabled=(db:DatabaseSync)=>mainContentBinding(db)?.writer_enabled===1;
export function publishMainContent(db:DatabaseSync,bytes:Buffer,options:ContentOptions={}):SqliteContentRef {
 if(db.isTransaction)throw Error('Useful content publication must precede the main transaction');
 const binding=mainContentBinding(db);if(!binding?.writer_enabled||!binding.database_path)throw Error('SQLite content writer is not explicitly enabled on a file-backed main database');
 const ref=publishContentBuffer(binding.database_path,bytes,{...options,...(binding.store_id?{expectedStoreId:binding.store_id}:{})});
 const result=db.prepare('UPDATE storage_content_store SET store_id=? WHERE id=1 AND database_path=? AND (store_id IS NULL OR store_id=?)').run(ref.storeId,ref.database,ref.storeId);
 if(result.changes!==1)throw Error('Main content store UUID changed');
 if(!binding.store_id)bumpStorageReferenceRevision(db);
 return ref;
}
