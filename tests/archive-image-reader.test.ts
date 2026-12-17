import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {createHash} from 'node:crypto';import {DatabaseSync} from 'node:sqlite';
import {publishContentBuffer,closeContentReadStores} from '../src/content-storage.ts';import {readArchiveImage} from '../src/archive-image-reader.ts';
test('unchanged legacy image URL reads SQLite when raw is absent and refuses a corrupt present descriptor',{skip:!process.env.AW_TEST_ROOT},()=>{
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT!,'legacy-image-route-')),db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE history_artifacts(namespace TEXT,id TEXT,kind TEXT,metadata_json TEXT,PRIMARY KEY(namespace,id))');
  const bytes=Buffer.from('exact legacy image bytes'),sha=createHash('sha256').update(bytes).digest('hex'),name=sha+'.png',file=path.join(root,name),database=path.join(root,'content.sqlite');fs.writeFileSync(file,bytes);
  const put=(ns:string,id:string,value:any)=>db.prepare('INSERT OR REPLACE INTO history_artifacts VALUES(?,?,?,?)').run(ns,id,'image',JSON.stringify(value));
  const image={archive:'old',name,relative_path:name,bytes:bytes.length,sha256:sha,mime:'image/png'};
  put('catalog:fixture:collections','old',{legacyCollection:{id:'old',original_root:root}});put('catalog:fixture:old:images',name,{legacyImage:image});
  try{
    assert.deepEqual(readArchiveImage(db,'old',name).content,bytes);
    const storage=publishContentBuffer(database,bytes);put('catalog:fixture:old:images',name,{legacyImage:{...image,storage}});fs.renameSync(file,file+'.unavailable');
    assert.deepEqual(readArchiveImage(db,'old',name).content,bytes);
    fs.renameSync(file+'.unavailable',file);put('catalog:fixture:old:images',name,{legacyImage:{...image,storage:{...storage,storeId:'00000000-0000-4000-8000-000000000000'}}});
    assert.throws(()=>readArchiveImage(db,'old',name),/UUID|foreign/);
  }finally{db.close();closeContentReadStores(database);}
});
