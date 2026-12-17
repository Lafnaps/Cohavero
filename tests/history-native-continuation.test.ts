import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {zstdCompressSync} from 'node:zlib';
import {prepareNativeContinuation,verifyNativeContinuation} from '../src/native-continuation.ts';
import {readableNativeFile} from '../src/native-read.ts';
import {prepareCodexNativeFile} from '../src/codex-native-write.ts';
import type {Conversation,Profile} from '../src/types.ts';

const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
function setup(t:test.TestContext,engine:'codex'|'claude'='codex') {
  assert.ok(process.env.AW_TEST_ROOT);const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'history-'));
  const a={id:'.'+engine+'-a',path:path.join(root,'a'),engine,hasLogin:true,model:'m',effort:'high'} as Profile;
  const b={...a,id:'.'+engine+'-b',path:path.join(root,'b')},id=randomUUID();
  const c={id:randomUUID(),nativeId:id,engine,cwd:root} as Conversation;
  const file=(p:Profile,sid=id)=>path.join(p.path,engine==='codex'?'sessions':'projects',engine==='codex'?'rollout-'+sid+'.jsonl':sid+'.jsonl');
  const write=(p:Profile,sid=id,parent?:string)=>{const f=file(p,sid);fs.mkdirSync(path.dirname(f),{recursive:true});
    fs.writeFileSync(f,JSON.stringify(engine==='codex'?{type:'session_meta',payload:{id:sid,cwd:root,parent_thread_id:parent}}:{type:'user',sessionId:sid,cwd:root,message:{role:'user',content:'root'}})+'\n');return f;};
  const source=write(a);fs.mkdirSync(b.path,{recursive:true});
  const work=path.join(root,'work'),guard=()=>{};
  t.after(()=>{fs.rmSync(root,{recursive:true,force:true});assert.equal(fs.existsSync(root),false);});
  return {root,a,b,c,id,file,write,source,work,guard};
}

test('History compressed source/target preserve originals, readable full order, backups and child family',async t=>{
  const f=setup(t),target=f.write(f.b),child=randomUUID(),childFile=f.write(f.a,child,f.id);
  const old=fs.readFileSync(target),original=fs.readFileSync(f.source);
  const row=JSON.stringify({type:'event_msg',payload:{type:'agent_message',message:'late-'+'x'.repeat(32768)}})+'\n';
  fs.appendFileSync(f.source,row.repeat(520));const latest=fs.readFileSync(f.source);assert.ok(latest.length>16*1024*1024);
  const compressed=zstdCompressSync(latest),oldCompressed=zstdCompressSync(old);
  fs.writeFileSync(f.source+'.zst',compressed);fs.unlinkSync(f.source);
  fs.writeFileSync(target+'.zst',oldCompressed);fs.unlinkSync(target);
  const receipt=await prepareNativeContinuation(f.c,f.a,f.b,f.work,{assertCurrent:f.guard});
  await verifyNativeContinuation(receipt,f.guard);
  assert.equal(receipt.mode,'source_prefix');assert.deepEqual(fs.readFileSync(target),latest);
  assert.deepEqual(fs.readFileSync(f.source+'.zst'),compressed);assert.equal(fs.existsSync(target+'.zst'),false);
  const retained=receipt.backups.find(s=>s.original===target+'.zst')!;
  assert.deepEqual(fs.readFileSync(retained.retainedRepresentation!),oldCompressed);
  assert.equal(prepareCodexNativeFile(f.b.path,f.id,path.join(f.root,'write-cache')),target,'actual native resume accepts writable branch');
  assert.deepEqual(fs.readFileSync(receipt.descendants[0].destination),fs.readFileSync(childFile));
  const sourceView=readableNativeFile({cache:path.join(f.root,'cache')},f.a,f.id),targetView=readableNativeFile({cache:path.join(f.root,'cache')},f.b,f.id);
  assert.deepEqual(fs.readFileSync(sourceView),latest);assert.deepEqual(fs.readFileSync(targetView),latest);
  assert.equal(fs.readFileSync(targetView).subarray(0,original.length).equals(original),true);
  for(const backup of receipt.backups)assert.equal(sha(fs.readFileSync(backup.snapshot)),backup.sha256);
  assert.ok(receipt.backups.some(s=>s.original===target+'.zst'&&fs.readFileSync(s.snapshot).equals(old)));
});

test('History full prefix proof rejects newer target and divergent child/late suffix before touching any destination',async t=>{
  for(const kind of ['newer','late','child','foreign','incomplete']){
    const f=setup(t),dest=f.write(f.b),row=JSON.stringify({type:'event_msg',payload:{message:'x'.repeat(32768)}})+'\n';
    if(kind==='late'){fs.appendFileSync(f.source,row.repeat(520)+'{"tail":"source"}\n');fs.appendFileSync(dest,row.repeat(520)+'{"tail":"target"}\n');}
    if(kind==='newer')fs.appendFileSync(dest,'{"newer":true}\n');
    if(kind==='foreign')fs.writeFileSync(dest,JSON.stringify({type:'session_meta',payload:{id:randomUUID()}})+'\n');
    if(kind==='incomplete')fs.appendFileSync(f.source,'{"partial":');
    if(kind==='child'){const child=randomUUID(),s=f.write(f.a,child,f.id),d=f.write(f.b,child,f.id);fs.appendFileSync(s,'{"a":1}\n');fs.appendFileSync(d,'{"b":1}\n');}
    const source=fs.readFileSync(f.source),target=fs.readFileSync(dest);
    await assert.rejects(prepareNativeContinuation(f.c,f.a,f.b,f.work,{assertCurrent:f.guard}),e=>(e as any).status===409,kind);
    assert.deepEqual(fs.readFileSync(f.source),source);assert.deepEqual(fs.readFileSync(dest),target);
  }
});

test('History guard yield, same-size source drift and post-prepare writer changes fail closed',async t=>{
  for(const kind of ['Stop','sourceDrift','destinationDrift']){
    const f=setup(t),dest=f.write(f.b);let calls=0,changed=false;
    fs.appendFileSync(f.source,'{"a":1}\n');const target=fs.readFileSync(dest);
    if(kind==='destinationDrift'){
      const r=await prepareNativeContinuation(f.c,f.a,f.b,f.work,{assertCurrent:f.guard});fs.appendFileSync(dest,'{"writer":1}\n');
      await assert.rejects(verifyNativeContinuation(r,f.guard),/changed|written/);continue;
    }
    await assert.rejects(prepareNativeContinuation(f.c,f.a,f.b,f.work,{assertCurrent:()=>{
      calls++;if(calls===3){changed=true;if(kind==='Stop')throw Error('fresh Stop');
        const content=fs.readFileSync(f.source);content[content.length-3]=50;fs.writeFileSync(f.source,content);}
    }}));assert.equal(changed,true);assert.deepEqual(fs.readFileSync(dest),target);
  }
});

test('History Claude sidecars preserve binary assets and refuse an independent destination branch',async t=>{
  const f=setup(t,'claude'),side=f.source.slice(0,-6),asset=path.join(side,'subagents','image.bin');
  fs.mkdirSync(path.dirname(asset),{recursive:true});fs.writeFileSync(asset,Buffer.from([0,1,2,3,255]));
  const receipt=await prepareNativeContinuation(f.c,f.a,f.b,f.work,{assertCurrent:f.guard});await verifyNativeContinuation(receipt,f.guard);
  const dest=path.join(receipt.destination.slice(0,-6),'subagents','image.bin');assert.deepEqual(fs.readFileSync(dest),fs.readFileSync(asset));
  fs.writeFileSync(dest,Buffer.from([9,8,7]));await assert.rejects(prepareNativeContinuation(f.c,f.a,f.b,f.work,{assertCurrent:f.guard}),/Histories diverge/);
  assert.deepEqual(fs.readFileSync(dest),Buffer.from([9,8,7]));
});

test('History explicit current-source quarantine retains entire independent target family and resumes the latest source',async t=>{
  for(const engine of ['codex','claude'] as const){
    const f=setup(t,engine),dest=f.write(f.b),sourceChild=randomUUID(),targetChild=randomUUID();
    fs.appendFileSync(f.source,'{"source":"fresh A"}\n');fs.appendFileSync(dest,'{"target":"independent B"}\n');
    const originals=new Map<string,Buffer>([[dest,fs.readFileSync(dest)]]);
    let extra:string;
    if(engine==='codex') {f.write(f.a,sourceChild,f.id);extra=f.write(f.b,targetChild,f.id);}
    else {const side=dest.slice(0,-6);fs.mkdirSync(side,{recursive:true});extra=path.join(side,'target-only.bin');fs.writeFileSync(extra,Buffer.from([7,8,9]));
      fs.mkdirSync(f.source.slice(0,-6),{recursive:true});fs.writeFileSync(path.join(f.source.slice(0,-6),'source-only.bin'),Buffer.from([1,2,3]));}
    originals.set(extra,fs.readFileSync(extra));const source=fs.readFileSync(f.source);
    const conflict=await prepareNativeContinuation(f.c,f.a,f.b,f.work,{assertCurrent:f.guard}).then(()=>null,e=>e);
    assert.equal(conflict.code,'NATIVE_BRANCH_CONFLICT');const choice=conflict.continuations.find((x:any)=>x.strategy==='current_source');assert.ok(choice);
    const receipt=await prepareNativeContinuation(f.c,f.a,f.b,f.work,{assertCurrent:f.guard,branchChoice:choice});
    assert.equal(receipt.mode,'source_quarantine');await verifyNativeContinuation(receipt,f.guard);
    assert.equal(receipt.sessionId,f.id);assert.deepEqual(fs.readFileSync(f.source),source);assert.deepEqual(fs.readFileSync(dest),source);
    assert.equal(fs.existsSync(extra),false,'target-only family is outside active sessions/projects');
    for(const [original,bytes] of originals){const retained=receipt.quarantined.find(x=>x.original===original)!;assert.ok(retained);
      assert.deepEqual(fs.readFileSync(retained.retained),bytes);assert.equal(retained.sha256,sha(bytes));assert.ok(retained.retained.includes('.cohavero-branches'));}
    if(engine==='codex'){assert.equal(prepareCodexNativeFile(f.b.path,f.id,path.join(f.root,'cache')),dest);assert.equal(fs.existsSync(f.file(f.b,sourceChild)),true);}
    else assert.deepEqual(fs.readFileSync(path.join(dest.slice(0,-6),'source-only.bin')),Buffer.from([1,2,3]));
    assert.deepEqual(fs.readFileSync(readableNativeFile({cache:path.join(f.root,'cache')},f.b,f.id)),source);
  }
});

test('History quarantine partial failure leaves every original recoverable and publishes no success receipt',async t=>{
  const f=setup(t),dest=f.write(f.b),child=randomUUID(),extra=f.write(f.b,child,f.id);fs.appendFileSync(dest,'{"target":1}\n');
  const originals=new Map([[dest,fs.readFileSync(dest)],[extra,fs.readFileSync(extra)]]),source=fs.readFileSync(f.source);
  const conflict=await prepareNativeContinuation(f.c,f.a,f.b,f.work,{assertCurrent:f.guard}).then(()=>null,e=>e);
  const rename=fs.renameSync;let moves=0;
  fs.renameSync=((a:fs.PathLike,b:fs.PathLike)=>{if(String(b).includes('.cohavero-branches')&&++moves===2)throw Error('private injected quarantine IO failure');rename(a,b);}) as typeof fs.renameSync;
  try {await assert.rejects(prepareNativeContinuation(f.c,f.a,f.b,f.work,{assertCurrent:f.guard,branchChoice:conflict.continuations[0]}),/injected/);}
  finally {fs.renameSync=rename;}
  assert.deepEqual(fs.readFileSync(f.source),source);assert.equal(moves,2);
  const packet=fs.readdirSync(path.join(f.work,'profile-transfers')).map(n=>path.join(f.work,'profile-transfers',n)).find(p=>fs.existsSync(path.join(p,'quarantine-plan.json')))!;
  assert.equal(fs.existsSync(path.join(packet,'receipt.json')),false);
  const plan=JSON.parse(fs.readFileSync(path.join(packet,'quarantine-plan.json'),'utf8')).plan;
  for(const [original,bytes] of originals){const row=plan.find((x:any)=>x.original===original);assert.ok(row);
    assert.deepEqual(fs.readFileSync(fs.existsSync(original)?original:row.retained),bytes);}
});

test('History quarantine refuses stale fingerprints, fresh Stop, and target child writer admission',async t=>{
  for(const kind of ['stale','Stop','childWriter']){
    const f=setup(t),dest=f.write(f.b),child=randomUUID();f.write(f.b,child,f.id);fs.appendFileSync(dest,'{"target":1}\n');
    const conflict=await prepareNativeContinuation(f.c,f.a,f.b,f.work,{assertCurrent:f.guard}).then(()=>null,e=>e),before=fs.readFileSync(dest);
    if(kind==='stale')fs.appendFileSync(f.source,'{"source":"newer after dialog"}\n');
    await assert.rejects(prepareNativeContinuation(f.c,f.a,f.b,f.work,{branchChoice:conflict.continuations[0],assertCurrent:()=>{if(kind==='Stop')throw Error('fresh Stop');},
      assertSessionsIdle:ids=>{if(kind==='childWriter'&&ids.includes(child))throw Error('child writer active');}}));
    assert.deepEqual(fs.readFileSync(dest),before);assert.equal(fs.existsSync(path.join(f.b.path,'.cohavero-branches')),false);
  }
});
