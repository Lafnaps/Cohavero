import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {ReadQueue} from '../src/read-queue.ts';
import {dataLimits,fileDigest} from '../src/data-limits.ts';
import {Store} from '../src/store.ts';
import {QuotaRefresh} from '../src/quota-refresh.ts';
import {createHash} from 'node:crypto';
test('heavy readers queue in FIFO order, cancellation and failure release slots',async()=>{
  const q=new ReadQueue(2),started:number[]=[],release:Array<()=>void>=[],c=new AbortController();
  const run=(n:number,signal=new AbortController().signal)=>q.run(signal,async()=>{started.push(n);await new Promise<void>(r=>release.push(r));if(n===1)throw Error('read failed');});
  const a=run(1).catch(()=>{}),b=run(2),cancelled=run(3,c.signal),d=run(4);
  await Promise.resolve();assert.deepEqual(started,[1,2]);c.abort();await cancelled;
  release.shift()!();await a;await Promise.resolve();assert.deepEqual(started,[1,2,4]);
  release.forEach(r=>r());await Promise.all([b,d]);
  assert.equal(await q.run(new AbortController().signal,async()=>7),7);
});
test('data settings are positive safe values and large event previews retain a full downloadable file',async()=>{
  assert.equal(dataLimits({} as any).attachmentBytes,256*1024*1024);
  assert.equal(dataLimits({attachmentMaxMiB:100,historyReadConcurrency:7} as any).historyReadConcurrency,7);
  assert.throws(()=>dataLimits({attachmentMaxMiB:0} as any));
  const dir=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT!,'event-full-')),store=new Store(path.join(dir,'db.sqlite'),{sqliteStorageWrites:false,eventBodyCompression:false});
  try {
    const c=store.create({engine:'codex',profile:'mock',cwd:dir}),body={text:'Long output text '.repeat(6000)};
    store.event(c.id,'tool','Large',body);const e:any=store.events(c.id)[0];
    assert(e.body.truncated);const key=e.body.fullBody.split('/').at(-1),file=store.eventBodyFile(c.id,key);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),body);
    assert.equal(await fileDigest(file),createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    assert.throws(()=>store.eventBodyFile(c.id,'../outside'));
  }finally{
    store.close();
  }
});
test('stale quota refresh is a shared account-only read with cooldown, never a reset or model call',async()=>{
  const calls:string[]=[],observed:string[]=[],p={id:'.codex-fixture',engine:'codex',hasLogin:true} as any;
  let closes=0,release!:()=>void;
  const reader=new QuotaRefresh({} as any,{observe:(id:string)=>observed.push(id)} as any,async()=>({call:async method=>{calls.push(method);await new Promise<void>(r=>release=r);return {rateLimits:{}};},close:()=>{closes++;}}));
  const a=reader.refresh(p),b=reader.refresh(p);assert.equal(a,b);await Promise.resolve();release();
  assert.equal(await a,true);assert.deepEqual(calls,['account/rateLimits/read']);assert.deepEqual(observed,[p.id]);assert.equal(closes,1);
  assert.equal(await reader.refresh(p),false);assert.equal(await reader.refresh({...p,id:'local',local:true}),false);
});
