import {portableTestPath} from './portable-test-paths.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {publishContentBuffer,publishContentStream,readContentRange,verifyContent,snapshotContentStore,CONTENT_CHUNK_BYTES} from '../src/content-storage.ts';
import {readStorageRange,createStorageReadStream} from '../src/storage-codec.ts';
import {receiveAttachment,materializeAttachment} from '../src/attachment-storage.ts';
const root=fs.mkdtempSync(portableTestPath('Cache/Cohavero/sqlite-content-'));
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
async function collect(source:AsyncIterable<any>){const out:Buffer[]=[];for await(const b of source)out.push(Buffer.from(b));return Buffer.concat(out);}

test('durable chunks, cross-boundary range, deterministic stream reuse and portable snapshot',async()=>{
  const db=path.join(root,'content.sqlite'),bytes=Buffer.alloc(CONTENT_CHUNK_BYTES*2+137);for(let i=0;i<bytes.length;i++)bytes[i]=(i*31+(i>>>9))&255;
  const ref=await publishContentStream(db,[bytes.subarray(0,17),bytes.subarray(17,700000),bytes.subarray(700000)],{expected:{bytes:bytes.length,sha256:sha(bytes)}});
  const reused=publishContentBuffer(db,bytes);assert.deepEqual(ref,reused);
  assert.deepEqual(readStorageRange('absent',ref,CONTENT_CHUNK_BYTES-31,79),bytes.subarray(CONTENT_CHUNK_BYTES-31,CONTENT_CHUNK_BYTES+48));
  assert.deepEqual(await collect(createStorageReadStream('absent',ref)),bytes);
  const raw=new DatabaseSync(db,{readOnly:true});assert.equal((raw.prepare('SELECT count(*) n FROM content_objects').get() as any).n,1);
  assert.equal((raw.prepare('SELECT max(length(data)) n FROM content_chunks').get() as any).n<=1048576,true);raw.close();
  const copy=path.join(root,'snapshot.sqlite');await snapshotContentStore(db,copy,[ref]);assert.equal(verifyContent({...ref,database:copy}).sha256,sha(bytes));
  assert.throws(()=>readContentRange({...ref,storeId:'00000000-0000-0000-0000-000000000000'},0,1),/UUID/);
  assert.throws(()=>readContentRange({...ref,database:path.join(root,'missing.sqlite')},0,1));assert.equal(fs.existsSync(path.join(root,'missing.sqlite')),false);
  const corrupt=new DatabaseSync(copy);corrupt.prepare('UPDATE content_chunks SET data=zeroblob(length(data)) WHERE sha256=(SELECT sha256 FROM content_chunks LIMIT 1)').run();corrupt.close();
  assert.throws(()=>verifyContent({...ref,database:copy}),/chunk missing\/corrupt/);
});

test('cancellation and expected-hash failure never publish incomplete objects',async()=>{
  const db=path.join(root,'cancel.sqlite'),abort=new AbortController();
  async function* partial(){yield Buffer.alloc(CONTENT_CHUNK_BYTES,7);abort.abort(Error('author cancellation'));yield Buffer.from('late');}
  await assert.rejects(publishContentStream(db,partial(),{signal:abort.signal}),/author cancellation/);
  assert.throws(()=>publishContentBuffer(db,Buffer.from('wrong'),{expected:{bytes:5,sha256:'0'.repeat(64)}}),/expected content/);
  const check=new DatabaseSync(db,{readOnly:true});assert.equal((check.prepare('SELECT count(*) n FROM content_objects').get() as any).n,0);assert.equal((check.prepare('SELECT count(*) n FROM content_chunks').get() as any).n>0,true);check.close();
});

test('actual attachment seam preserves IDs/names, shares payload and materializes exact bytes',async()=>{
  const work=path.join(root,'uploads'),contentDb=path.join(work,'content.sqlite');fs.mkdirSync(work,{recursive:true});process.env.COHAVERO_SQLITE_STORAGE_WRITE='1';
  let bound:string|undefined;const store={addAttachment:(a:any)=>a,getContentStoreId:()=>bound,bindContentStore:(ref:{storeId:string})=>{if(bound)assert.equal(ref.storeId,bound);bound=ref.storeId;}},bytes=Buffer.from('same upload bytes\r\n\u0000');
  try{const a=await receiveAttachment(store,work,'one.txt','text/plain',256*1024*1024,[bytes] as any,undefined,contentDb);
    const b=await receiveAttachment(store,work,'two.bin','application/octet-stream',256*1024*1024,[bytes] as any,undefined,contentDb);
    const aStorage = a.storage as any, bStorage = b.storage as any;
    assert.notEqual(a.id,b.id);assert.notEqual(a.name,b.name);assert.equal(aStorage.objectId,bStorage.objectId);assert.equal(aStorage.version,4);assert.equal(bound,aStorage.storeId);
    assert.equal(fs.existsSync(path.dirname(a.path)),false);assert.equal(fs.existsSync(path.dirname(b.path)),false);
    assert.deepEqual(await collect(createStorageReadStream(a.path,a.storage)),bytes);
    assert.deepEqual(fs.readFileSync(materializeAttachment(a).path),bytes);
    bound='00000000-0000-0000-0000-000000000000';await assert.rejects(receiveAttachment(store,work,'foreign.txt','text/plain',256*1024*1024,[bytes] as any,undefined,contentDb),/UUID/);
  }finally{delete process.env.COHAVERO_SQLITE_STORAGE_WRITE;}
});

console.log(JSON.stringify({fixtureRoot:root}));
