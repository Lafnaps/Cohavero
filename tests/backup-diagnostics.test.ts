import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {BackupScheduler} from '../src/backup-scheduler.ts';
import {backupDiagnosticSync,backupDiagnosticAsync} from '../src/backup-diagnostics.ts';
import {startStallDiagnostics,closeStallDiagnostics,currentDiagnosticTraceId,diagnosticContext} from '../src/stall-diagnostics.ts';
import {Store} from '../src/store.ts';
import {exportBackup} from '../src/backup.ts';

const parent=process.env.AW_TEST_ROOT||path.join(os.tmpdir(),'backup-diagnostics-tests');
fs.mkdirSync(parent,{recursive:true});
const folder=(label:string)=>fs.mkdtempSync(path.join(parent,label+'-'));
const sha=(f:string)=>createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const read=(dir:string)=>fs.readdirSync(dir).filter(n=>n.endsWith('.jsonl')).flatMap(n=>fs.readFileSync(path.join(dir,n),'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)));
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));
function ended(events:any[],name:string,outcome:string){
  const end=events.find(e=>e.name===name&&e.outcome===outcome);assert(end,`${name}: ${outcome}`);
  const begin=events.find(e=>e.name===name&&e.spanId===end.spanId&&e.kind==='phase_begin');assert(begin,`${name}: start`);
  assert.equal(begin.traceId,end.traceId);assert(Number.isFinite(end.durationMs)&&end.durationMs>=0);
  assert(Date.parse(end.utc)>=Date.parse(begin.utc));return {begin,end};
}

test('scheduler records actual attempt boundaries and preserves retry, busy and business exceptions',async()=>{
  const root=folder('scheduler'),dir=path.join(root,'diagnostics'),cfg:any={runtime:root,backupRoot:path.join(root,'archives'),backupScheduleEnabled:true,testMode:false};
  const d=startStallDiagnostics({directory:dir,role:'manager'});await d.ready;
  const now=new Date(2026,10,11,6,0,0).getTime();let seen:string|undefined,calls=0;
  const scheduler=new BackupScheduler(cfg,async()=>{calls++;seen=currentDiagnosticTraceId();await pause(5);assert.equal(currentDiagnosticTraceId(),seen);throw Error('PRIVATE_SCHEDULER_ERROR');},()=>now);
  try{
    await scheduler.tick();assert.equal(calls,1);assert.equal(scheduler.busy,false);assert.equal(scheduler.retryAt,now+15*60*1000);
    assert.equal(scheduler.error,'PRIVATE_SCHEDULER_ERROR');await scheduler.tick();assert.equal(calls,1);
    const failure=new Error('PRIVATE_BUSINESS_EXCEPTION');assert.throws(()=>backupDiagnosticSync('backup.fixture.sync_error',()=>{throw failure;}),e=>e===failure);
    await assert.rejects(backupDiagnosticAsync('backup.fixture.async_error',async()=>{throw failure;}),e=>e===failure);
    fs.writeFileSync(path.join(root,'last-backup.json'),JSON.stringify({accepted:true,completedAt:new Date(now).toISOString()}));
    await scheduler.tick();assert.equal(calls,1);assert.equal(scheduler.error,'');assert.equal(scheduler.retryAt,0);
  }finally{await closeStallDiagnostics();}
  const events=read(dir),attempt=ended(events,'backup.scheduler.attempt','error');assert.equal(attempt.begin.traceId,seen);
  ended(events,'backup.fixture.sync_error','error');ended(events,'backup.fixture.async_error','error');
  assert(!JSON.stringify(events).includes('PRIVATE_'));
});

test('actual private export keeps canonical bytes while phase records share correlation and contain no payload',async()=>{
  const root=folder('export'),dir=path.join(root,'diagnostics');
  const cfg:any={testMode:true,work:path.join(root,'work'),runtime:path.join(root,'runtime'),assets:path.join(root,'assets'),userRoot:path.join(root,'users'),cache:path.join(root,'cache')};
  for(const value of Object.values(cfg))if(typeof value==='string')fs.mkdirSync(value,{recursive:true});
  fs.writeFileSync(path.join(cfg.assets,'index.html'),'fixture');
  const store=new Store(path.join(cfg.runtime,'workspace.sqlite'),{sqliteStorageWrites:false,eventBodyCompression:false});
  const c=store.create({engine:'codex',profile:'mock',cwd:root});store.event(c.id,'tool','private fixture',{text:'PRIVATE_EVENT_BODY '.repeat(3000)});
  const event:any=store.events(c.id)[0],body=store.eventBodyFile(c.id,event.body.fullBody.split('/').at(-1));
  const before={body:sha(body),db:sha(path.join(cfg.runtime,'workspace.sqlite'))};
  const d=startStallDiagnostics({directory:dir,role:'manager',queueLimit:512});await d.ready;const trace=randomUUID();let exported:any;
  try{exported=await diagnosticContext(trace,()=>exportBackup(cfg,store));}
  finally{await closeStallDiagnostics();store.close();}
  const map=JSON.parse(fs.readFileSync(path.join(exported.root,'restore-map.json'),'utf8'));
  assert.equal(map.historyCatalog.present,false);assert.equal(map.canonicalStorage.eventBodies.length,1);
  assert.equal(sha(path.join(exported.root,map.canonicalStorage.eventBodies[0].relative)),before.body);
  assert.equal(sha(body),before.body);
  const events=read(dir);for(const name of ['backup.export','backup.workspace.snapshot','backup.canonical_storage.event_bodies_copy','backup.source.copy','backup.web.copy','backup.manifest.hash']){
    const pair=ended(events,name,'ok');assert.equal(pair.begin.traceId,trace);assert(Array.isArray(pair.begin.entry_callstack));
  }
  assert(!JSON.stringify(events).includes('PRIVATE_'));assert(!JSON.stringify(events).includes(root));
});
