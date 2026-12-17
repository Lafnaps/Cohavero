import {portableTestPath} from './portable-test-paths.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {publishContentStream,publishContentBuffer,verifyContentReferences,createContentReadStream,CONTENT_CHUNK_BYTES,readContentRange,closeContentReadStores} from '../src/content-storage.ts';
const root=fs.mkdtempSync(portableTestPath('Cache/Cohavero/sqlite-boundary-'));
test('stream >64MiB keeps supported attachment range, bounded chunks and full identity',async()=>{
  const database=path.join(root,'large.sqlite'),chunk=Buffer.alloc(CONTENT_CHUNK_BYTES,73),hash=createHash('sha256');
  const count=Math.ceil(65*1024*1024/chunk.length);
  async function* source(){for(let i=0;i<count;i++){hash.update(chunk);yield chunk;}}
  const ref=await publishContentStream(database,source());assert.equal(ref.logicalBytes,count*chunk.length);assert.equal(ref.logicalSha256,hash.digest('hex'));
  const full=createHash('sha256');let length=0;for await(const b of createContentReadStream(ref)){assert.equal(b.length<=65536,true);length+=b.length;full.update(b);}
  assert.equal(length,ref.logicalBytes);assert.equal(full.digest('hex'),ref.logicalSha256);assert.deepEqual(readContentRange(ref,ref.logicalBytes-7,7),chunk.subarray(0,7));
});
test('already serialized event Buffer above64MiB stays in SQLite without whole-file fallback',()=>{
  const bytes=Buffer.alloc(64*1024*1024+17,91),database=path.join(root,'large-buffer.sqlite');
  const ref=publishContentBuffer(database,bytes);assert.equal(ref.logicalBytes,bytes.length);assert.equal(ref.logicalSha256,createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(readContentRange(ref,bytes.length-31,31),bytes.subarray(bytes.length-31));
  const db=new DatabaseSync(database,{readOnly:true});assert.equal((db.prepare('SELECT max(bytes) n FROM content_chunks').get() as any).n<=1048576,true);db.close();closeContentReadStores(database);
});
test('idle reader sees committed corruption; bound writer cannot create or modify foreign store',()=>{
  const database=path.join(root,'reader.sqlite'),ref=publishContentBuffer(database,Buffer.from('fresh'));
  assert.equal(readContentRange(ref,0,5).toString(),'fresh');
  const db=new DatabaseSync(database);db.exec('UPDATE content_chunks SET data=zeroblob(length(data))');db.close();
  assert.throws(()=>readContentRange(ref,0,5),/chunk missing\/corrupt/);closeContentReadStores(database);
  const moved=database+'.moved';fs.renameSync(database,moved);assert.throws(()=>publishContentBuffer(database,Buffer.from('x'),{expectedStoreId:ref.storeId}),/bound store missing/);assert.equal(fs.existsSync(database),false);
  const foreign=path.join(root,'foreign.sqlite'),f=new DatabaseSync(foreign);f.exec('CREATE TABLE owner(value TEXT);');f.close();
  assert.throws(()=>publishContentBuffer(foreign,Buffer.from('x'),{expectedStoreId:ref.storeId}));
  const ro=new DatabaseSync(foreign,{readOnly:true});assert.equal((ro.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'content_%'").get() as any).n,0);assert.equal((ro.prepare('PRAGMA journal_mode').get() as any).journal_mode,'delete');ro.close();
});
test('closure checks every reference even duplicates; empty and different bytes stay distinct',()=>{
  const database=path.join(root,'refs.sqlite'),a=publishContentBuffer(database,Buffer.from('a')),b=publishContentBuffer(database,Buffer.from('b')),empty=publishContentBuffer(database,Buffer.alloc(0));
  assert.notEqual(a.objectId,b.objectId);assert.equal(readContentRange(empty,0,0).length,0);
  assert.throws(()=>verifyContentReferences(database,[a,{...a,logicalBytes:2}]),/not completely published/);
  assert.equal(verifyContentReferences(database,[a,b,empty,a]).objects,3);
});
console.log(JSON.stringify({fixtureRoot:root}));
