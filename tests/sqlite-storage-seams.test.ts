import {portableTestPath} from './portable-test-paths.ts';
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';
import {publishContentBuffer} from '../src/content-storage.ts';
import {resolveEventBodyStorage,storageExport,eventBodyPath} from '../src/storage-objects.ts';
const root=fs.mkdtempSync(portableTestPath('Cache/Cohavero/content-seams-'));
async function collect(stream:AsyncIterable<any>){const parts:Buffer[]=[];for await(const p of stream)parts.push(Buffer.from(p));return Buffer.concat(parts);}
test('old event URL resolves main v4 and malformed committed main mapping cannot fall back',()=>{
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE history_artifacts(namespace TEXT,id TEXT,kind TEXT,metadata_json TEXT);');
  const url='/api/conversations/00000000-0000-0000-0000-000000000001/event-body/00000000-0000-0000-0000-000000000002',bytes=Buffer.from('{"text":"old URL exact"}'),ref=publishContentBuffer(path.join(root,'content.sqlite'),bytes);
  db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run('events','event','event_body',JSON.stringify({path:url,storage:ref}));
  assert.deepEqual(resolveEventBodyStorage(db,root,url),ref);
  const legacy=eventBodyPath(root,url);fs.mkdirSync(path.dirname(legacy),{recursive:true});fs.writeFileSync(legacy,'stale raw');
  db.prepare('UPDATE history_artifacts SET metadata_json=?').run(JSON.stringify({path:url,storage:{version:4}}));
  assert.throws(()=>resolveEventBodyStorage(db,root,url),/Invalid main/);assert.equal(fs.readFileSync(legacy,'utf8'),'stale raw');db.close();
});
test('eventPayload and nativeImage old artifact-content export routes use content bytes',async()=>{
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE history_artifacts(namespace TEXT,id TEXT,kind TEXT,metadata_json TEXT);');
  for(const [id,key,mime] of [['event','eventPayload','application/json'],['image','nativeImage','image/png']]){
    const bytes=Buffer.from(id==='event'?' {"opaque":"☃"}\r\n':'\u0000image bytes'),storage=publishContentBuffer(path.join(root,'export.sqlite'),bytes);
    db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run('fixture',id,'event_body',JSON.stringify({[key]:{storage,bytes:bytes.length,sha256:storage.logicalSha256,mime}}));
    const result=storageExport(db,{namespace:'fixture',id},root);assert.equal(result.mime,mime);assert.deepEqual(await collect(result.stream),bytes);
  }db.close();
});
console.log(JSON.stringify({fixtureRoot:root}));

test('legacy image export uses typed content while original collection path is absent',async()=>{
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE history_artifacts(namespace TEXT,id TEXT,kind TEXT,metadata_json TEXT);');
  const bytes=Buffer.from('legacy image exact bytes'),storage=publishContentBuffer(path.join(root,'legacy-image.sqlite'),bytes),put=db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)');
  put.run('catalog:fixture:collections','old','native_original',JSON.stringify({legacyCollection:{original_root:path.join(root,'absent-original')}}));
  put.run('catalog:fixture:old:images','image','image',JSON.stringify({legacyImage:{archive:'old',relative_path:'images/image.bin',name:'image.bin',bytes:bytes.length,sha256:storage.logicalSha256,storage}}));
  assert.deepEqual(await collect(storageExport(db,{namespace:'catalog:fixture:old:images',id:'image'},root).stream),bytes);assert(!fs.existsSync(path.join(root,'absent-original')));db.close();
});
