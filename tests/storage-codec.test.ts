import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {publishEncodedBuffer,publishEncodedFile,inspectEncodedFile,verifyEncodedFile,
  readStorageRange,createStorageReadStream,clearStorageReadCache,MAX_STORAGE_RANGE,MAX_WHOLE_BODY,type EncodedStorage,type EncodedBlockStorage} from '../src/storage-codec.ts';
import {readNativeSourcePayload} from '../src/harness-workflow/artifact-read.ts';

const sha=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
function fixture(){
  assert(process.env.AW_TEST_ROOT,'An explicit private test output root is required');
  return fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'storage-codec-'));
}
async function all(stream:AsyncIterable<Buffer>){const parts:Buffer[]=[];for await(const p of stream)parts.push(p);return Buffer.concat(parts);}
function rewriteIndex(storage:EncodedBlockStorage,change:(index:any)=>void):EncodedBlockStorage {
  const file=fs.readFileSync(storage.file),footer=file.subarray(-56),offset=Number(footer.readBigUInt64LE(8));
  const index=JSON.parse(file.subarray(offset,-56).toString('utf8'));change(index);
  const encoded=Buffer.from(JSON.stringify(index)),nextFooter=Buffer.from(footer);
  nextFooter.writeBigUInt64LE(BigInt(encoded.length),16);Buffer.from(sha(encoded),'hex').copy(nextFooter,24);
  fs.writeFileSync(storage.file,Buffer.concat([file.subarray(0,offset),encoded,nextFooter]));
  return {...storage,logicalBytes:index.logicalBytes,logicalSha256:index.logicalSha256,indexSha256:sha(encoded),storedBytes:offset+encoded.length+56};
}

test('whole gzip roundtrip preserves arbitrary bytes, zero bytes and UTF8 exactly',async()=>{
  const root=fixture();
  for(const [i,raw] of [Buffer.alloc(0),Buffer.from('{"x":"Hello Café 🌍\\r\\n"}\n'),randomBytes(32769)].entries()){
    const stored=publishEncodedBuffer(path.join(root,i+'.cvo'),raw,{codec:'gzip',mode:'whole',expected:{bytes:raw.length,sha256:sha(raw)}});
    assert.equal(stored.logicalSha256,sha(raw));assert.equal(stored.logicalBytes,raw.length);
    assert.deepEqual(inspectEncodedFile(stored.file),stored);
    assert.deepEqual(readStorageRange('missing-raw',stored,0,raw.length),raw);
    assert.deepEqual(await all(createStorageReadStream('missing-raw',stored)),raw);
    assert.deepEqual(verifyEncodedFile(stored),{verified:true,bytes:raw.length,sha256:sha(raw)});
  }
});

test('independent zstd blocks preserve boundary, tail and random ranges without opening raw path',async()=>{
  const root=fixture(),raw=Buffer.concat([randomBytes(1100000),Buffer.from('hello\n'.repeat(300000)),randomBytes(128)]);
  const input=path.join(root,'source.jsonl');fs.writeFileSync(input,raw);
  const stored=publishEncodedFile(input,path.join(root,'original.cvo'),{codec:'zstd',mode:'chunked',expected:{bytes:raw.length,sha256:sha(raw)}});
  fs.unlinkSync(input); // This is the test's private input, not any installed data.
  for(const [offset,length] of [[0,0],[0,1],[1048570,32],[1048576,1048576],[raw.length-57,57],[raw.length,0]]){
    assert.deepEqual(readStorageRange(input,stored,offset,length),raw.subarray(offset,offset+length));
  }
  assert.deepEqual(await all(createStorageReadStream(input,stored)),raw);
  assert.throws(()=>readStorageRange(input,stored,raw.length,1),/range outside/);
  for(const [offset,length] of [[-1,1],[0,MAX_STORAGE_RANGE+1],[Number.MAX_SAFE_INTEGER,2],[0,0.5]]){
    assert.throws(()=>readStorageRange(input,stored,offset,length),/logical range/);
  }
});

test('raw dual reader retains byte range and bounded stream compatibility',async()=>{
  const root=fixture(),input=path.join(root,'old.jsonl'),raw=Buffer.from('old\r\nraw bytes\0');fs.writeFileSync(input,raw);
  assert.deepEqual(readStorageRange(input,undefined,3,7),raw.subarray(3,10));
  assert.deepEqual(await all(createStorageReadStream(input)),raw);
  assert.throws(()=>readStorageRange(input,undefined,raw.length-1,2),/outside/);
});

test('published object is immutable; retries inspect its identity; errors leave no final or owned temp',()=>{
  const root=fixture(),destination=path.join(root,'a.cvo'),raw=Buffer.from('a'.repeat(8192));
  const first=publishEncodedBuffer(destination,raw,{codec:'gzip',mode:'whole'}),before=fs.statSync(destination);
  const second=publishEncodedBuffer(destination,raw,{codec:'gzip',mode:'whole'});
  assert.deepEqual(second,first);assert.equal(fs.statSync(destination).ino,before.ino);assert.equal(fs.statSync(destination).mtimeMs,before.mtimeMs);
  assert.throws(()=>publishEncodedBuffer(destination,Buffer.from('different'),{codec:'gzip',mode:'whole'}),/conflicts/);
  const failed=path.join(root,'fail.cvo');
  assert.throws(()=>publishEncodedBuffer(failed,raw,{codec:'zstd',mode:'chunked',expected:{bytes:raw.length,sha256:'0'.repeat(64)}}),/digest mismatch/);
  assert(!fs.existsSync(failed));assert(!fs.readdirSync(root).some(f=>f.endsWith('.partial')));
  assert.deepEqual(readStorageRange('not-present',first,0,raw.length),raw);
});

test('truncated or modified frame/index fails closed despite a valid raw alternative',()=>{
  const root=fixture(),raw=Buffer.from('original raw alternative'.repeat(5000)),input=path.join(root,'raw');fs.writeFileSync(input,raw);
  for(const kind of ['frame','index','truncated']){
    const stored=publishEncodedBuffer(path.join(root,kind+'.cvo'),raw,{codec:'zstd',mode:'chunked'}),encoded=fs.readFileSync(stored.file);
    if(kind==='frame')encoded[10]^=1;
    if(kind==='index')encoded[Number(encoded.readBigUInt64LE(encoded.length-48))+10]^=1;
    fs.writeFileSync(stored.file,kind==='truncated'?encoded.subarray(0,-2):encoded);
    assert.throws(()=>readStorageRange(input,stored,0,8));assert.throws(()=>verifyEncodedFile(stored));
  }
  const incomplete=path.join(root,'incomplete.cvo');fs.writeFileSync(incomplete,Buffer.from('CVOB0001partial'));
  assert.throws(()=>inspectEncodedFile(incomplete),/header|footer/);
});

test('index enforces contiguous safe logical and physical bounds and allocation caps',()=>{
  const root=fixture(),raw=Buffer.from('x'.repeat(8192));
  const changes=[(i:any)=>i.blocks[0].rawOffset=1,(i:any)=>i.blocks[0].offset=0,
    (i:any)=>i.blocks[0].rawBytes=Number.MAX_SAFE_INTEGER+1,(i:any)=>i.blocks[0].bytes=Number.MAX_SAFE_INTEGER,
    (i:any)=>i.logicalBytes=Number.MAX_SAFE_INTEGER+1,(i:any)=>i.blocks.push(i.blocks[0]),
    (i:any)=>i.blocks[0].rawSha256='bad',(i:any)=>i.blockBytes=MAX_WHOLE_BODY+1];
  for(const [n,change] of changes.entries()){
    const stored=publishEncodedBuffer(path.join(root,n+'.cvo'),raw,{codec:'gzip',mode:'whole'});
    const modified=rewriteIndex(stored,change);assert.throws(()=>verifyEncodedFile(modified));
  }
  const stored=publishEncodedBuffer(path.join(root,'indexcap.cvo'),raw,{codec:'gzip',mode:'whole'});
  const encoded=fs.readFileSync(stored.file);encoded.writeBigUInt64LE(17n*1024n*1024n,encoded.length-40);fs.writeFileSync(stored.file,encoded);
  assert.throws(()=>inspectEncodedFile(stored.file),/index bounds/);
});

test('decompression has a declared output cap and checks the decoded block hash',()=>{
  const root=fixture(),raw=Buffer.from('x'.repeat(8192));
  for(const codec of ['gzip','zstd'] as const){
    let stored=publishEncodedBuffer(path.join(root,codec+'.cvo'),raw,{codec,mode:'whole'});
    stored=rewriteIndex(stored,i=>{i.logicalBytes=1;i.logicalSha256=sha(Buffer.from('x'));i.blocks[0].rawBytes=1;i.blocks[0].rawSha256=i.logicalSha256;});
    assert.throws(()=>readStorageRange('missing',stored,0,1));
    let badHash=publishEncodedBuffer(path.join(root,codec+'-sha.cvo'),raw,{codec,mode:'whole'});
    badHash=rewriteIndex(badHash,i=>i.blocks[0].rawSha256='0'.repeat(64));
    assert.throws(()=>readStorageRange('missing',badHash,0,1),/logical block checksum/);
  }
});

test('source proof, append offsets and native logical identity are unchanged across formats',()=>{
  const root=fixture(),raw=Buffer.from('padding\n{"type":"event","text":"Hello Café"}\n'),input=path.join(root,'source');fs.writeFileSync(input,raw);
  const storage=publishEncodedBuffer(path.join(root,'native.cvo'),raw,{codec:'zstd',mode:'chunked',blockBytes:16});
  const db=new DatabaseSync(':memory:');
  try{
    db.exec('CREATE TABLE history_artifacts(namespace TEXT,id TEXT,metadata_json TEXT);CREATE TABLE history_source_occurrences(source_namespace TEXT,occurrence_id TEXT,payload_json TEXT);CREATE TABLE history_observations(namespace TEXT,id TEXT,payload_json TEXT);');
    const offset=8,length=raw.length-offset-1,proof={artifact:{namespace:'a',id:'same-original'},byteOffset:1000+offset,byteLength:length,sha256:sha(raw.subarray(offset,offset+length))};
    db.prepare('INSERT INTO history_artifacts VALUES(?,?,?)').run('a','same-original',JSON.stringify({nativeAppend:{file:input,bytes:raw.length,sha256:sha(raw),sourceStartOffset:1000}}));
    db.prepare('INSERT INTO history_source_occurrences VALUES(?,?,?)').run('p','same-proof',JSON.stringify(proof));
    const before=readNativeSourcePayload(db,{namespace:'p',id:'same-proof'});
    db.prepare('UPDATE history_artifacts SET metadata_json=?').run(JSON.stringify({nativeAppend:{file:input,bytes:raw.length,sha256:sha(raw),sourceStartOffset:1000,storage}}));
    fs.unlinkSync(input);
    const after=readNativeSourcePayload(db,{namespace:'p',id:'same-proof'});assert.deepEqual(after,before);
    db.prepare('UPDATE history_artifacts SET metadata_json=?').run(JSON.stringify({nativeAppend:{file:input,bytes:raw.length,sha256:'0'.repeat(64),sourceStartOffset:1000,storage}}));
    assert.throws(()=>readNativeSourcePayload(db,{namespace:'p',id:'same-proof'}),/identity mismatch/);
  }finally{db.close();}
});

test('bounded decoded cache never masks current encoded corruption or exposes mutable cached bytes',()=>{
  clearStorageReadCache();const root=fixture(),raw=Buffer.from('verified block\n'.repeat(10000));
  const stored=publishEncodedBuffer(path.join(root,'cached.cvo'),raw,{codec:'zstd',mode:'chunked'});
  const first=readStorageRange('missing',stored,0,raw.length);first.fill(0);
  assert.deepEqual(readStorageRange('missing',stored,0,raw.length),raw);
  const encoded=fs.readFileSync(stored.file);encoded[10]^=1;fs.writeFileSync(stored.file,encoded);
  assert.throws(()=>readStorageRange('missing',stored,0,raw.length),/encoded block checksum mismatch/);
  clearStorageReadCache();
});

test('an explicitly malformed storage descriptor cannot silently select the raw alternative',()=>{
  const root=fixture(),file=path.join(root,'raw');fs.writeFileSync(file,'raw');
  assert.throws(()=>readStorageRange(file,null as any,0,1),/invalid storage descriptor/);
  assert.throws(()=>createStorageReadStream(file,null as any),/invalid storage descriptor/);
});
