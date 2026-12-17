import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {createHash} from 'node:crypto';
import {receiveAttachment} from '../src/attachment-storage.ts';import {createStorageReadStream,readStorageRange,MAX_WHOLE_BODY} from '../src/storage-codec.ts';import {isSqliteContent} from '../src/content-storage.ts';import {dataLimits} from '../src/data-limits.ts';
test('ordinary attachment above 64MiB uses bounded streaming content.sqlite path within existing 256MiB upload limit',async()=>{
 assert(process.env.AW_TEST_ROOT);const work=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'large-attachment-')),contentDb=path.join(work,'content.sqlite'),chunk=Buffer.alloc(1024*1024,88),size=65*1024*1024+17,hash=createHash('sha256');
 async function* source(){for(let left=size;left>0;left-=chunk.length){const part=chunk.subarray(0,Math.min(left,chunk.length));hash.update(part);yield part;}}
 const limit=dataLimits({} as any).attachmentBytes;assert.equal(limit,256*1024*1024);assert(size>MAX_WHOLE_BODY&&size<limit);
 const prev=process.env.COHAVERO_SQLITE_STORAGE_WRITE;process.env.COHAVERO_SQLITE_STORAGE_WRITE='1';
 try {
  const a=await receiveAttachment({addAttachment:(a:any)=>a},work,'larger-than-buffer.bin','application/octet-stream',limit,source(),undefined,contentDb);assert.equal(a.size,size);assert.equal(a.sha256,hash.digest('hex'));assert(!fs.existsSync(a.path));
  assert(isSqliteContent(a.storage));const verified=createHash('sha256');let count=0;for await(const bytes of createStorageReadStream(a.path,a.storage)){assert(bytes.length<=1024*1024);count+=bytes.length;verified.update(bytes);}assert.equal(count,size);assert.equal(verified.digest('hex'),a.sha256);
  assert.deepEqual(readStorageRange(a.path,a.storage,64*1024*1024-8,33),Buffer.alloc(33,88));assert(fs.statSync(contentDb).size<2*1024*1024);
 } finally {
  if(prev===undefined)delete process.env.COHAVERO_SQLITE_STORAGE_WRITE;else process.env.COHAVERO_SQLITE_STORAGE_WRITE=prev;
 }
});
