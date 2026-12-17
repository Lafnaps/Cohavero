import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {NativeHistoryIndexes,nativeHistoryIndexes} from '../src/native-history-index.ts';
import {chatHistory} from '../src/chat-history.ts';
import type {Config} from '../src/config.ts';
import type {Conversation} from '../src/types.ts';

const at='2026-10-20T10:00:00.000Z',cutoff=Date.parse('2026-10-21T10:00:00.000Z');
const row=(text:string,phase='',timestamp=at)=>({type:'response_item',timestamp,payload:{type:'message',role:'assistant',phase,content:[{type:'output_text',text}]}});
const digest=(file:string)=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function fixture(engine:'codex'|'claude'='codex') {
  assert(process.env.AW_TEST_ROOT,'isolated test root required');
  const root=path.join(process.env.AW_TEST_ROOT,'native-index-'+randomUUID()),nativeId=randomUUID();
  const file=path.join(root,'.'+engine+'-fixture',engine==='codex'?'sessions':'projects',(engine==='codex'?'rollout-':'')+nativeId+'.jsonl');
  const cache=path.join(root,'cache');fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:nativeId}})+'\n');
  const spec={cache,file,engine,nativeId};
  return {root,file,cache,spec,add:(value:any)=>fs.appendFileSync(file,JSON.stringify(value)+'\n'),
    query:(mode:'history'|'timeline'='history',end=fs.statSync(file).size)=>({end,size:fs.statSync(file).size,cutoff,mode,budget:16*1024*1024})};
}
async function finish(index:NativeHistoryIndexes,f:ReturnType<typeof fixture>) {
  let page=await index.page(f.spec,f.query()),rounds=0;
  while(page.status.state==='indexing'){assert(await index.advance());page=await index.page(f.spec,f.query());assert(++rounds<200);}
  assert.equal(page.status.state,'ready');return page;
}
async function webAll(f:ReturnType<typeof fixture>,cache:boolean,mode:'history'|'timeline'='history') {
  const cfg={userRoot:f.root,...(cache?{cache:f.cache}:{})} as Config;
  const c={id:'conversation',profile:'.'+f.spec.engine+'-fixture',engine:f.spec.engine,nativeId:f.spec.nativeId,createdAt:new Date(cutoff).toISOString()} as Conversation;
  let cursor='',pages=0;const messages:any[]=[];
  do{const page=await chatHistory(cfg,c,cursor,4*1024*1024,mode);messages.unshift(...page.messages);cursor=page.cursor||'';assert(++pages<100);}while(cursor);
  return messages;
}
test.after(()=>nativeHistoryIndexes.close());

test('indexed history/timeline keep source IDs, order, cutoff, images and public filtering across tool gaps',async()=>{
  const f=fixture();
  f.add(row('RUN_KIT_LAUNCH:'+randomUUID()));f.add(row('<environment_context>hidden'));
  for(let n=0;n<173;n++)f.add(row('Message '+n,n%7===0?'commentary':''));
  f.add({type:'response_item',timestamp:at,payload:{type:'message',role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,YQ=='}]}});
  f.add({type:'tool',data:'x'.repeat(3*1024*1024)});
  f.add(row('current web message','',new Date(cutoff).toISOString()));
  fs.appendFileSync(f.file,JSON.stringify(row('unfinished')).slice(0,-3));
  const before=digest(f.file),history=await webAll(f,false),timeline=await webAll(f,false,'timeline');
  await webAll(f,true);let rounds=0;while(await nativeHistoryIndexes.advance())assert(++rounds<100);
  assert.deepEqual(await webAll(f,true),history);
  assert.deepEqual(await webAll(f,true,'timeline'),timeline);
  assert.equal(new Set(history.map(x=>x.id)).size,history.length);
  assert.equal(history.some(x=>x.phase==='commentary'),false);
  assert(timeline.length>history.length);assert.equal(digest(f.file),before);
  const saved=fs.readFileSync(path.join(f.cache,'native-history-index-v1',fs.readdirSync(path.join(f.cache,'native-history-index-v1'))[0]),'utf8');
  assert.equal(saved.includes('Message'),false);assert.equal(saved.includes('base64'),false);
});

test('Claude tool text remains commentary and normal finals retain identical history records',async()=>{
  const f=fixture('claude');
  f.add({type:'user',timestamp:at,message:{content:'Owner'}});
  f.add({type:'assistant',timestamp:at,message:{content:[{type:'text',text:'tool preamble'},{type:'tool_use',name:'private',input:{secret:'never public'}}]}});
  f.add({type:'assistant',timestamp:at,message:{content:[{type:'text',text:'Final'}]}});
  const history=await webAll(f,false),timeline=await webAll(f,false,'timeline');
  await webAll(f,true);while(await nativeHistoryIndexes.advance()){}
  assert.deepEqual(await webAll(f,true),history);assert.deepEqual(await webAll(f,true,'timeline'),timeline);
  assert.deepEqual(history.map(x=>x.text),['Owner','Final']);
});

test('bounded scan resumes only complete checkpoints; partial EOF survives restart and later append',async()=>{
  const f=fixture(),index=new NativeHistoryIndexes({auto:false,sliceBytes:256*1024});
  for(let n=0;n<50;n++)f.add(row('Start '+n+' '+'.'.repeat(2000)));
  f.add({type:'tool',data:'x'.repeat(900*1024)});f.add(row('Last'));
  const full=JSON.stringify(row('completed after append'));fs.appendFileSync(f.file,full.slice(0,35));
  assert.equal((await index.page(f.spec,f.query())).status.scannedBytes,0);
  assert(await index.advance());const partial=await index.page(f.spec,f.query());
  assert.equal(partial.status.state,'indexing');assert(partial.status.scannedBytes<=256*1024);
  index.close();
  const resumed=new NativeHistoryIndexes({auto:false,sliceBytes:256*1024});
  const start=await resumed.page(f.spec,f.query());assert(start.status.scannedBytes>0);assert(start.status.scannedBytes<partial.status.scannedBytes);
  const ready=await finish(resumed,f),epoch=ready.status.epoch;resumed.close();
  fs.appendFileSync(f.file,full.slice(35)+'\n');
  const appended=new NativeHistoryIndexes({auto:false,sliceBytes:256*1024});
  const fresh=await appended.page(f.spec,f.query());assert.equal(fresh.status.epoch,epoch);assert.equal(fresh.status.state,'indexing');
  const page=await finish(appended,f);assert.equal(page.status.epoch,epoch);
  const text=page.lines!.map(x=>JSON.parse(x.line).payload.content[0].text);
  assert.equal(text.filter(x=>x==='completed after append').length,1);assert.equal(text.length,52);appended.close();
});

test('rewrite, truncation and identity replacement invalidate epochs instead of trusting stale offsets',async()=>{
  const f=fixture(),index=new NativeHistoryIndexes({auto:false});
  for(let n=0;n<90;n++)f.add(row('AAA '+n+' '+'.'.repeat(2000)));
  const first=await finish(index,f);const original=fs.readFileSync(f.file,'utf8'),stat=fs.statSync(f.file);
  fs.writeFileSync(f.file,original.replace('AAA 40','BBB 40'));fs.utimesSync(f.file,stat.atime,stat.mtime);
  await assert.rejects(index.page(f.spec,{...f.query(),epoch:first.status.epoch}),/changed/i);
  const second=await finish(index,f);assert.notEqual(second.status.epoch,first.status.epoch);
  assert(second.lines!.some(x=>x.line.includes('BBB 40')));
  fs.truncateSync(f.file,100);await assert.rejects(index.page(f.spec,{...f.query(),epoch:second.status.epoch}),/changed/i);
  await finish(index,f);
  const replacement=f.file+'.replacement';fs.writeFileSync(replacement,original);fs.renameSync(replacement,f.file);
  const replaced=await index.page(f.spec,f.query());assert.equal(replaced.status.state,'indexing');await finish(index,f);index.close();
});

test('concurrent first requests and slices share one cache without duplicate offsets; corrupt cache falls back',async()=>{
  const f=fixture(),index=new NativeHistoryIndexes({auto:false,sliceBytes:256*1024});for(let n=0;n<300;n++)f.add(row('row '+n+' '.repeat(2000)));
  await Promise.all(Array.from({length:10},()=>index.page(f.spec,f.query())));
  await Promise.all([index.advance(),index.advance(),index.page(f.spec,f.query())]);
  const ready=await finish(index,f);assert.equal(ready.lines!.length,60);index.close();
  const dir=path.join(f.cache,'native-history-index-v1'),file=path.join(dir,fs.readdirSync(dir)[0]),saved=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(new Set(saved.records.map((x:any)=>x.start)).size,300);saved.checkpointTail='0'.repeat(64);fs.writeFileSync(file,JSON.stringify(saved));
  const recovery=new NativeHistoryIndexes({auto:false});assert.equal((await recovery.page(f.spec,f.query())).status.state,'indexing');await finish(recovery,f);recovery.close();
});

test('ordinary append keeps the epoch and snapshot cursor while excluding newly appended messages',async()=>{
  const f=fixture(),index=new NativeHistoryIndexes({auto:false});for(let n=0;n<90;n++)f.add(row('Original '+n));
  const first=await finish(index,f),snapshot=f.query(),end=first.resume!;
  for(let n=0;n<5;n++){
    f.add(row('Append '+n));await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal((await finish(index,f)).status.epoch,first.status.epoch);
  }
  const older=await index.page(f.spec,{...snapshot,end,epoch:first.status.epoch});
  assert.equal(older.lines!.length,30);assert.equal(older.lines!.some(x=>x.line.includes('Append ')),false);index.close();
});

test('status-only history checks binding and never run the fallback or return cached message bodies',async()=>{
  const f=fixture();f.add(row('Not returned by status'));
  const cfg={userRoot:f.root,cache:f.cache} as Config,c={id:'status-conversation',profile:'.codex-fixture',engine:'codex',nativeId:f.spec.nativeId,createdAt:new Date(cutoff).toISOString()} as Conversation;
  const first=await chatHistory(cfg,c,'',16*1024*1024,'history',{indexStatusOnly:true});
  assert.deepEqual(first.messages,[]);assert('nativeIndex' in first);assert.equal(first.nativeIndex?.state,'indexing');assert.equal(first.nativeIndex?.scannedBytes,0);
  while(await nativeHistoryIndexes.advance()){}
  const ready=await chatHistory(cfg,c,'',16*1024*1024,'history',{indexStatusOnly:true});assert('nativeIndex' in ready);assert.equal(ready.nativeIndex?.state,'ready');assert.deepEqual(ready.messages,[]);
  assert.equal((await chatHistory(cfg,c)).messages.length,1);
  await assert.rejects(chatHistory(cfg,{...c,nativeId:randomUUID()},'',undefined,'history',{indexStatusOnly:true}),/missing/i);
});

test('fallback cursor is epoch-bound before the index is ready and rejects in-place rewrite plus growth',async()=>{
  const f=fixture();f.add({type:'tool',data:'x'.repeat(3*1024*1024)});
  for(let n=0;n<90;n++)f.add(row('Original '+n));
  const cfg={userRoot:f.root,cache:f.cache} as Config,c={id:'fallback-conversation',profile:'.codex-fixture',engine:'codex',nativeId:f.spec.nativeId,createdAt:new Date(cutoff).toISOString()} as Conversation;
  const first=await chatHistory(cfg,c);assert(first.cursor);assert('nativeIndex' in first);assert.equal(first.nativeIndex?.state,'indexing');
  assert.equal(JSON.parse(Buffer.from(first.cursor,'base64url').toString('utf8')).indexEpoch,first.nativeIndex?.epoch);
  const original=fs.readFileSync(f.file,'utf8');fs.writeFileSync(f.file,original.replace('Original 40','Replaced 40')+JSON.stringify(row('New append'))+'\n');
  await assert.rejects(chatHistory(cfg,c,first.cursor),/changed/i);
});

test('append injected during each bounded read preserves prefix progress and reaches ready',async()=>{
  const f=fixture();for(let n=0;n<1000;n++)f.add(row('row '+n+' '+'.'.repeat(3000)));
  const index=new NativeHistoryIndexes({auto:false,sliceBytes:256*1024}),open=fs.promises.open;let inject=false,injections=0;
  try {
    await index.page(f.spec,f.query());
    (fs.promises as any).open=async(...args:any[])=>{
      const fd=await (open as any).apply(fs.promises,args);
      if(args[0]===f.file){const read=fd.read.bind(fd);fd.read=async(...readArgs:any[])=>{
        const answer=await read(...readArgs);
        if(inject&&readArgs[0]?.byteLength===256*1024)f.add(row('appended '+(++injections)));
        return answer;
      };}return fd;
    };
    let previous=0;
    for(let n=0;n<3;n++){
      inject=true;await index.advance();inject=false;const page=await index.page(f.spec,f.query());
      assert(page.status.scannedBytes>previous,'verified append must not discard an already-read prefix');previous=page.status.scannedBytes;
    }
    assert.equal(injections,3);const ready=await finish(index,f);
    assert(ready.lines!.some(r=>r.line.includes('appended 3')));
  }finally{inject=false;(fs.promises as any).open=open;index.close();}
});

test('selected records recheck derived timestamp and phase against raw content before serving history',async()=>{
  const f=fixture();f.add(row('historical'));f.add(row('new web','',new Date(cutoff+10000).toISOString()));f.add(row('commentary','commentary'));
  const initial=new NativeHistoryIndexes({auto:false});await finish(initial,f);initial.close();
  const dir=path.join(f.cache,'native-history-index-v1'),file=path.join(dir,fs.readdirSync(dir).find(n=>n.endsWith('.json'))!);
  for(const wrong of ['time','commentary']){
    const {checksum,...payload}=JSON.parse(fs.readFileSync(file,'utf8'));
    if(wrong==='time')payload.records[1].time=Date.parse(at);else payload.records[2].commentary=false;
    // Even internally consistent metadata cannot override the public raw record.
    fs.writeFileSync(file,JSON.stringify({...payload,checksum:createHash('sha256').update(JSON.stringify(payload)).digest('hex')}));
    const reopened=new NativeHistoryIndexes({auto:false});
    const page=await reopened.page(f.spec,f.query());assert.equal(page.status.state,'indexing');assert.equal(page.lines,undefined);
    assert.equal((await finish(reopened,f)).lines!.length,1);reopened.close();
  }
});
