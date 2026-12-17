import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {exportBackup} from '../src/backup.ts';
import {publishEncodedBuffer,createStorageReadStream} from '../src/storage-codec.ts';
import {eventBodyStorage,storageExport} from '../src/storage-objects.ts';
import {exportCanonicalStorage} from '../src/storage-backup.ts';

const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const repo=fileURLToPath(new URL('..',import.meta.url));
const python=process.env.AW_TEST_PYTHON || 'C:\\Program Files\\Python314\\python.exe';
function fixture(){assert(process.env.AW_TEST_ROOT);return fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'storage-delivery-'));}
async function bytes(stream:AsyncIterable<Buffer>){const all:Buffer[]=[];for await(const part of stream)all.push(part);return Buffer.concat(all);}
test('legacy event bodies use v1 cvo when compression is enabled and fail closed on corruption',async()=>{
  for(const enabled of [false,true]) {
    const root=fixture(),store=new Store(path.join(root,'workspace.sqlite'),{sqliteStorageWrites:false,eventBodyCompression:enabled});
    try {
      const c=store.create({engine:'codex',profile:'mock',cwd:root}),body={text:'Large output 🌍 '.repeat(8000)};
      store.event(c.id,'tool','body',body);const e:any=store.events(c.id)[0];
      const raw=store.eventBodyFile(c.id,e.body.fullBody.split('/').at(-1)),storage=eventBodyStorage(raw);
      if(enabled) {
        assert.equal(storage?.version,1);assert.equal(fs.existsSync(raw),false);
        assert.deepEqual(await bytes(createStorageReadStream(raw,storage)),Buffer.from(JSON.stringify(body)));
        fs.writeFileSync(raw,'do not fall back');fs.writeFileSync(storage!.file,'broken');assert.throws(()=>eventBodyStorage(raw));
      } else {
        assert.equal(storage,undefined);assert.equal(fs.existsSync(raw),true);
        assert.deepEqual(await bytes(createStorageReadStream(raw,undefined)),Buffer.from(JSON.stringify(body)));
      }
    }finally{store.close();}
  }
});
test('an events-only dangling full body refuses a backup instead of claiming closure',()=>{
  const root=fixture(),store=new Store(path.join(root,'workspace.sqlite'),{sqliteStorageWrites:false,eventBodyCompression:true});
  try {
    const c=store.create({engine:'codex',profile:'mock',cwd:root});store.event(c.id,'tool','body',{text:'missing '.repeat(9000)});
    const e:any=store.events(c.id)[0],file=store.eventBodyFile(c.id,e.body.fullBody.split('/').at(-1));fs.unlinkSync(eventBodyStorage(file)!.file);
    assert.throws(()=>exportCanonicalStorage(store.db,path.join(root,'backup'),root,[]),/ENOENT/);
  }finally{store.close();}
});
test('backup and independent Python restore retain raw/encoded canonical files, URLs and source provenance',async()=>{
  assert(python,'AW_TEST_PYTHON must point at the installed Python 3.14 runtime');
  const root=fixture(),cfg:any={testMode:true,work:path.join(root,'work'),runtime:path.join(root,'runtime'),assets:path.join(root,'assets'),userRoot:path.join(root,'users'),projects:path.join(root,'projects'),kit:path.join(root,'kit'),python};
  for(const dir of Object.values(cfg).filter((x:any)=>typeof x==='string'&&x!==python) as string[])fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(cfg.assets,'index.html'),'fixture');
  const store=new Store(path.join(cfg.runtime,'workspace.sqlite'),{sqliteStorageWrites:false,eventBodyCompression:true});
  let backup:any;
  const content=Buffer.from('{"text":"retained"}\n'.repeat(90000));
  try {
    store.db.exec('CREATE TABLE IF NOT EXISTS history_artifacts(namespace TEXT,id TEXT,kind TEXT,metadata_json TEXT,PRIMARY KEY(namespace,id)); CREATE TABLE exact_ack(id TEXT PRIMARY KEY,state TEXT); INSERT INTO exact_ack VALUES(\'a\',\'UNKNOWN\');');
    const encoded=publishEncodedBuffer(path.join(root,'original.jsonl.cvo'),content,{codec:'zstd',mode:'chunked'});
    const rawFile=path.join(root,'legacy.sqlite');fs.writeFileSync(rawFile,'immutable snapshot bytes');
    const put=store.db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)');
    put.run('native','original','native_original',JSON.stringify({nativeSnapshot:{file:path.join(root,'original.jsonl'),sourcePath:'C:/historical/provider/session',sourceBytes:content.length,sha256:hash(content),storage:encoded}}));
    put.run('source','snapshot','source_snapshot',JSON.stringify({file:rawFile,sha256:hash(fs.readFileSync(rawFile)),kind:'workspace'}));
    const c=store.create({engine:'codex',profile:'mock',cwd:root});store.event(c.id,'tool','large',{text:'event-body '.repeat(10000)});
    // This new event intentionally has no history_artifacts row.
    const event:any=store.events(c.id)[0];assert(event.body.fullBody);
    store.event(c.id,'tool','second large body',{text:'different original body '.repeat(8000)});
    backup=await exportBackup(cfg,store);
    const download=storageExport(store.db,{namespace:'native',id:'original'},cfg.runtime);assert.equal(download.bytes,content.length);assert.deepEqual(await bytes(download.stream),content);
  }finally{store.close();}
  const script=`import sys,json,zipfile,pathlib\nsys.path.insert(0,sys.argv[1])\nfrom backup import verify\nfrom restore import restore_archive\nroot=pathlib.Path(sys.argv[2]);dest=pathlib.Path(sys.argv[3]);archive=dest.with_suffix('.zip')\nproof=verify(root)\nwith zipfile.ZipFile(archive,'x',zipfile.ZIP_STORED) as zf:\n for file in root.rglob('*'):\n  if file.is_file():zf.write(file,file.relative_to(root).as_posix())\ndest.mkdir();restore_archive(archive,dest)\nprint(json.dumps(proof))`;
  const dest=path.join(root,'restored');
  const output=execFileSync(python!,['-B','-c',script,path.join(repo,'scripts'),backup.root,dest],{encoding:'utf8',windowsHide:true});
  assert.match(output,/'canonicalStorage'|"canonicalStorage"/);
  const restored=new DatabaseSync(path.join(dest,'runtime','workspace.sqlite'),{readOnly:true});
  try {
    const row:any=restored.prepare("SELECT metadata_json FROM history_artifacts WHERE namespace='native'").get(),m=JSON.parse(row.metadata_json);
    assert.equal(m.nativeSnapshot.sourcePath,'C:/historical/provider/session');assert.equal(m.nativeSnapshot.sha256,hash(content));
    assert.equal(restored.prepare('SELECT state FROM exact_ack').get()!.state,'UNKNOWN');
    assert(!m.nativeSnapshot.storage.file.includes(path.join(root,'original')));
    assert.deepEqual(await bytes(storageExport(restored,{namespace:'native',id:'original'},path.join(dest,'runtime')).stream),content);
  }finally{restored.close();}
  const mapFile=path.join(backup.root,'restore-map.json'),originalMap=fs.readFileSync(mapFile,'utf8'),map=JSON.parse(originalMap);
  const [first,second]=map.canonicalStorage.eventBodies;
  for(const key of ['original','relative','logicalBytes','logicalSha256','storage'])first[key]=second[key];
  fs.writeFileSync(mapFile,JSON.stringify(map));
  try {
    assert.throws(()=>execFileSync(python!,['-B','-c',"import sys,pathlib;sys.path.insert(0,sys.argv[1]);from storage_backup import verify_canonical;verify_canonical(pathlib.Path(sys.argv[2]))",path.join(repo,'scripts'),backup.root],{encoding:'utf8',windowsHide:true,stdio:'pipe'}),/event URL storage binding/);
  }finally{fs.writeFileSync(mapFile,originalMap);}
});
