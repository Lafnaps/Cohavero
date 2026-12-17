import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {exportBackup} from '../src/backup.ts';
import {publishMainContent,mainContentBinding} from '../src/storage-main-binding.ts';
import {createStorageReadStream} from '../src/storage-codec.ts';
import {enumerateStorageReferences} from '../src/storage-references.ts';
import {appendNativeArchive,inspectNativeArchiveAppend,type NativeArchiveRef} from '../src/native-archive-storage.ts';
import {installNativeArchives,registerNativeArchive,prepareNativeArchiveAppend,enumerateNativeArchives,enumerateNativeArchiveAppends} from '../src/harness-history/native-archive-registry.ts';
import {exportSqliteStorage} from '../src/sqlite-storage-backup.ts';

const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
const scripts=fileURLToPath(new URL('../scripts',import.meta.url));
const enabled=!!process.env.AW_TEST_ROOT&&!!process.env.AW_TEST_PYTHON;
const python=(code:string,args:string[])=>execFileSync(process.env.AW_TEST_PYTHON!,['-B','-c',code,scripts,...args],{encoding:'utf8',windowsHide:true,timeout:120000,stdio:'pipe'});
const verifyCode="import sys,pathlib,json,sqlite3;sys.path.insert(0,sys.argv[1]);from sqlite_storage_backup import verify_sqlite_storage;p=pathlib.Path(sys.argv[2]);d=sqlite3.connect((p/'workspace.sqlite').as_uri()+'?mode=ro&immutable=1',uri=True);print(json.dumps(verify_sqlite_storage(p,json.loads((p/'restore-map.json').read_text(encoding='utf-8'))['sqliteStorage'],d)));d.close()";

test('one main cut exports content superset and exact pending archive prefix; independent nested restore has no old-path fallback',{skip:!enabled},async()=>{
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT!,'sqlite-closure-'));
  const cfg:any={testMode:true,sqliteStorageWrites:true,work:path.join(root,'work'),runtime:path.join(root,'data'),assets:path.join(root,'assets'),userRoot:path.join(root,'users'),projects:path.join(root,'projects'),kit:path.join(root,'kit'),cache:path.join(root,'cache'),python:process.env.AW_TEST_PYTHON};
  for(const k of ['work','runtime','assets','userRoot','projects','kit','cache'])fs.mkdirSync(cfg[k],{recursive:true});
  fs.writeFileSync(path.join(cfg.assets,'index.html'),'SQLite closure fixture');
  const file=path.join(cfg.runtime,'workspace.sqlite'),store=new Store(file,{sqliteStorageWrites:true});
  HistoryRepository.initialize(store.db,fs.readFileSync(new URL('../src/harness-history/schema.sql',import.meta.url),'utf8'));
  installNativeArchives(store.db);const repo=new HistoryRepository(store.db);
  const bytes=Buffer.from('Exact useful attachment bytes.\n'.repeat(17000)),ref=publishMainContent(store.db,bytes);
  const attachment=(id:string,storage:any)=>({id,name:'same.bin',mime:'application/octet-stream',size:storage.logicalBytes,sha256:storage.logicalSha256,path:path.join(cfg.work,'attachments',id,'same.bin'),storage,createdAt:'2026-11-14T00:00:00Z'});
  for(const id of ['one','two'])store.addAttachment(attachment(id,ref));
  const raw=Buffer.from('legacy exact bytes'),rawFile=path.join(cfg.work,'legacy.bin');fs.writeFileSync(rawFile,raw);
  store.addAttachment({id:'legacy',name:'legacy.bin',mime:'application/octet-stream',size:raw.length,sha256:sha(raw),path:rawFile,createdAt:'2026-11-14T00:00:00Z'});
  const chat=store.create({title:'private closure',cwd:root,engine:'codex',model:'fixture'} as any);
  store.event(chat.id,'tool','closure',{text:'event-body-'.repeat(6000)});
  const header=Buffer.from('{"header":"exact"}\n'),tail=Buffer.from('{"pending":"exact unfinished append"}\n');
  const archiveFile=path.join(root,'archive','native','codex','fixture','one.jsonl');
  const archiveRef=appendNativeArchive(archiveFile,'archive-one',0,header),stat=fs.statSync(archiveFile,{bigint:true});
  const registration=registerNativeArchive(store.db,{archiveId:'archive-one',sourceId:'source-one',generation:'generation-one',engine:'codex',profile:'.fixture',sessionId:'session-one',file:archiveFile,confirmedBytes:header.length,sealed:false,sha256:null,fileIdentity:{dev:String(stat.dev),ino:String(stat.ino)}});
  repo.artifact({namespace:'fixture',id:'native-original'},'native_original',{nativeAppend:{file:archiveFile,bytes:header.length,sha256:sha(header),sourceStartOffset:0,storage:archiveRef}});
  const pending=prepareNativeArchiveAppend(store.db,registration,{file:'producer-not-copied',offset:header.length,bytes:tail.length,sha256:sha(tail)},tail);
  // Exact physical tail exists, but no durable receipt/main confirmation yet.
  store.db.prepare('UPDATE history_native_archive_appends SET ref_json=NULL WHERE operation_id=?').run(pending.operationId);
  const snapshot=store.snapshot.bind(store);let late=false;
  store.snapshot=async(destination:string)=>{const result=await snapshot(destination);const incoming=publishMainContent(store.db,Buffer.from('late incoming distinct content'));store.addAttachment(attachment('late',incoming));fs.appendFileSync(archiveFile,'later bytes outside the frozen operation\n');late=true;return result;};
  let exported:any;
  try{exported=await exportBackup(cfg,store);assert(late);assert(store.db.prepare("SELECT 1 FROM attachments WHERE id='late'").get());}finally{store.close();}
  const map=JSON.parse(fs.readFileSync(path.join(exported.root,'restore-map.json'),'utf8'));
  assert.equal(map.sqliteStorage.stores.length,1);assert.equal(map.sqliteStorage.archives.length,1);
  assert.equal(map.sqliteStorage.archives[0].bytes,header.length+tail.length);
  assert.deepEqual(map.sqliteStorage.pendingCaptures,[{operationId:pending.operationId,status:'captured'}]);
  assert.equal(map.sqliteStorage.references.filter((r:any)=>r.table==='attachments').length,2);
  assert.equal(map.canonicalStorage.attachments.length,1);
  fs.renameSync(path.join(cfg.runtime,'content.sqlite'),path.join(cfg.runtime,'content.sqlite.unavailable'));
  fs.renameSync(path.join(root,'archive'),path.join(root,'archive-unavailable'));
  fs.renameSync(rawFile,rawFile+'.unavailable');
  const dest=path.join(cfg.work,'nested-restored');
  const code="import sys,pathlib,zipfile;sys.path.insert(0,sys.argv[1]);from restore import restore_archive;p=pathlib.Path(sys.argv[2]);d=pathlib.Path(sys.argv[3]);zfile=d.with_suffix('.zip');\nwith zipfile.ZipFile(zfile,'x',zipfile.ZIP_STORED) as z:\n for f in p.rglob('*'):\n  if f.is_file():z.write(f,f.relative_to(p).as_posix())\nd.mkdir();restore_archive(zfile,d)";
  python(code,[exported.root,dest]);
  const restored=new DatabaseSync(path.join(dest,'runtime','workspace.sqlite'),{readOnly:true});
  try{
    assert.equal(restored.prepare("SELECT count(*) AS n FROM attachments WHERE id='late'").get()!.n,0);
    assert.equal(mainContentBinding(restored)!.store_id,ref.storeId);
    assert.equal(mainContentBinding(restored)!.database_path,path.join(dest,'runtime','content.sqlite'));
    for(const row of restored.prepare('SELECT id,data FROM attachments').all() as any[]){const a=JSON.parse(row.data),chunks:Buffer[]=[];for await(const chunk of createStorageReadStream(a.path,a.storage))chunks.push(chunk);assert.deepEqual(Buffer.concat(chunks),a.id==='legacy'?raw:bytes);if(a.storage)assert.equal(a.storage.database,path.join(dest,'runtime','content.sqlite'));}
    for(const item of enumerateStorageReferences(restored)){if(item.ref.version!==4&&item.ref.version!==5)continue;const chunks:Buffer[]=[];for await(const b of createStorageReadStream('unused',item.ref as any))chunks.push(b);assert.equal(sha(Buffer.concat(chunks)),item.ref.logicalSha256);}
    const registered=[...enumerateNativeArchives(restored)][0],operation=[...enumerateNativeArchiveAppends(restored)][0];
    assert.equal(registered.confirmedBytes,header.length);assert.equal(operation.state,'prepared');assert.equal(operation.ref,null);
    assert.equal(fs.statSync(registered.file).size,header.length+tail.length);
    const rebound:NativeArchiveRef={...pending.ref,file:registered.file};assert.equal(inspectNativeArchiveAppend(rebound,{expectedFileIdentity:registered.fileIdentity}).status,'EXACT_APPEND_PRESENT');
    assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{restored.close();}
  const packageDb=new DatabaseSync(path.join(exported.root,'workspace.sqlite'),{readOnly:true});try{assert.equal(mainContentBinding(packageDb)!.database_path,ref.database);}finally{packageDb.close();}
  fs.writeFileSync(path.join(root,'RESULT.json'),JSON.stringify({status:'TYPED_BACKUP_RESTORE_PASS',root,exported:exported.root,dest,contentReferences:map.sqliteStorage.references.length,archiveBytes:header.length+tail.length,pendingState:'prepared',lateIncomingPreserved:true,oldSourcesUnavailable:true},null,2));
});

test('bound empty content store is required; missing/wrong UUID and malformed descriptor fail closed',{skip:!enabled},async()=>{
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT!,'sqlite-empty-')),data=path.join(root,'data');fs.mkdirSync(data);
  const store=new Store(path.join(data,'workspace.sqlite'),{sqliteStorageWrites:true});
  const packageRoot=path.join(root,'package');fs.mkdirSync(packageRoot);await store.snapshot(path.join(packageRoot,'workspace.sqlite'));store.close();
  const snapshot=new DatabaseSync(path.join(packageRoot,'workspace.sqlite'),{readOnly:true});let closure:any;
  try{closure=await exportSqliteStorage(snapshot,packageRoot,data,Date.now()+30000);}finally{snapshot.close();}
  assert.equal(closure.references.length,0);assert.equal(closure.stores.length,1);
  fs.writeFileSync(path.join(packageRoot,'restore-map.json'),JSON.stringify({sqliteStorage:closure}));
  assert.equal(JSON.parse(python(verifyCode,[packageRoot])).contentStores,1);
  const content=path.join(packageRoot,closure.stores[0].relative);fs.renameSync(content,content+'.missing');
  assert.throws(()=>python(verifyCode,[packageRoot]),/missing content snapshot/);fs.renameSync(content+'.missing',content);
  const db=new DatabaseSync(content);db.prepare("UPDATE content_meta SET value=? WHERE key='storeId'").run('00000000-0000-4000-8000-000000000000');db.close();
  assert.throws(()=>python(verifyCode,[packageRoot]),/content UUID/);
  const m=new DatabaseSync(path.join(data,'workspace.sqlite'));m.exec('CREATE TABLE IF NOT EXISTS fixture_unused(id)');
  m.prepare('INSERT INTO attachments VALUES(?,?)').run('bad',JSON.stringify({id:'bad',storage:{version:4,format:'cohavero-sqlite',database:path.join(data,'content.sqlite'),storeId:closure.binding.store_id,objectId:'a'.repeat(64),logicalBytes:1,logicalSha256:'b'.repeat(64)}}));
  const invalid=path.join(root,'invalid');fs.mkdirSync(invalid);try{await assert.rejects(exportSqliteStorage(m,invalid,data,Date.now()+30000),/Malformed content/);}finally{m.close();}
});
