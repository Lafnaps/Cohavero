import {portableTestPath} from './portable-test-paths.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {appendNativeArchive,inspectNativeArchiveAppend,nativeArchiveIdentity,sealNativeArchive,publishNativeArchive,readNativeArchiveRange,verifyNativeArchive} from '../src/native-archive-storage.ts';
const root=fs.mkdtempSync(portableTestPath('Cache/Cohavero/native-whole-'));const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');

test('one active whole archive, range identity, same-intent tail inspect, no replay/truncate',()=>{
  const file=path.join(root,'source.jsonl'),a=Buffer.from('{"known":1}\r\n'),b=Buffer.from('{"unknown":true}\n');
  const first=appendNativeArchive(file,'generation',0,a),identity=nativeArchiveIdentity(file);
  // Simulate append durable but main CAS failure: same operation can inspect/adopt, never append again.
  assert.equal(inspectNativeArchiveAppend(first,{expectedFileIdentity:identity}).status,'EXACT_APPEND_PRESENT');
  assert.throws(()=>appendNativeArchive(file,'generation',0,a),/unconfirmed archive tail/);assert.deepEqual(fs.readFileSync(file),a);
  const next=appendNativeArchive(file,'generation',a.length,b,{expectedFileIdentity:identity});
  assert.deepEqual(readNativeArchiveRange(first,0,a.length),a);assert.deepEqual(readNativeArchiveRange(next,0,b.length),b);
  assert.throws(()=>inspectNativeArchiveAppend(first),/tail not exact/);
  assert.throws(()=>inspectNativeArchiveAppend({...next,logicalSha256:'0'.repeat(64)}),/checksum/);
  const sealed=sealNativeArchive(file,'generation',a.length+b.length);assert.equal(sealed.archiveSha256,sha(Buffer.concat([a,b])));assert.equal(verifyNativeArchive(sealed).bytes,a.length+b.length);
  assert.deepEqual(fs.readdirSync(root).filter(n=>n.startsWith('source')),['source.jsonl']);
});

test('whole exact stream publication rejects partial/cancel/collision and preserves foreign destination',async()=>{
  const b=Buffer.from('exact\r\nopaque\0bytes'),file=path.join(root,'closed.jsonl'),expected={bytes:b.length,sha256:sha(b)};
  const ref=await publishNativeArchive(file,'closed',[b.subarray(0,3),b.subarray(3)],{expected});assert.equal(ref.sealed,true);
  assert.deepEqual(await publishNativeArchive(file,'closed',[],{expected}),ref);
  const unused=fs.createReadStream(path.join(root,'unused-missing-source'));assert.deepEqual(await publishNativeArchive(file,'closed',unused,{expected}),ref);assert.equal(unused.closed,true);
  await assert.rejects(publishNativeArchive(file,'closed',[],{expected:{bytes:b.length,sha256:'0'.repeat(64)}}),/checksum/);assert.deepEqual(fs.readFileSync(file),b);
  const partial=path.join(root,'partial.jsonl');await assert.rejects(publishNativeArchive(partial,'partial',[b.subarray(0,2)],{expected}),/checksum/);assert.equal(fs.existsSync(partial),false);
  const abort=new AbortController();async function* source(){yield b.subarray(0,2);abort.abort(Error('stop'));yield b.subarray(2);}
  await assert.rejects(publishNativeArchive(path.join(root,'cancel.jsonl'),'cancel',source(),{expected,signal:abort.signal}),/stop/);
  assert.equal(fs.readdirSync(root).some(p=>p.endsWith('.partial')),false);
});
console.log(JSON.stringify({fixtureRoot:root}));
