import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {Store} from '../src/store.ts';
import {eventBodyStorage} from '../src/storage-objects.ts';
import {exportBackup} from '../src/backup.ts';
import {exportCanonicalStorageWorker,settleBackupExportWorker,BACKUP_EXPORT_BUDGET_MS} from '../src/backup-export-worker.ts';

const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');

test('encoded backup corruption, cancellation and finite worker timeout do not publish a completed result',async()=>{
  assert(process.env.AW_TEST_ROOT);const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'lossless-failure-'));
  const cfg:any={testMode:true,work:path.join(root,'work'),runtime:path.join(root,'runtime'),assets:path.join(root,'assets'),userRoot:path.join(root,'users'),cache:path.join(root,'cache')};
  for(const value of Object.values(cfg))if(typeof value==='string')fs.mkdirSync(value,{recursive:true});fs.writeFileSync(path.join(cfg.assets,'index.html'),'private');
  const accepted=path.join(root,'previous-accepted.bin');fs.writeFileSync(accepted,'previous independent backup');const acceptedSha=sha(fs.readFileSync(accepted));
  const store=new Store(path.join(cfg.runtime,'workspace.sqlite'),{sqliteStorageWrites:false,eventBodyCompression:true});const c=store.create({engine:'codex',profile:'mock',cwd:root});store.event(c.id,'tool','encoded',{text:'preserve '.repeat(20000)});
  const e:any=store.events(c.id)[0],file=store.eventBodyFile(c.id,e.body.fullBody.split('/').at(-1)),storage=eventBodyStorage(file)!;
  const exact=fs.readFileSync(storage.file),broken=Buffer.from(exact);broken[10]^=1;fs.writeFileSync(storage.file,broken);
  try{await assert.rejects(exportBackup(cfg,store),/checksum|hash|incorrect|invalid/i);assert.deepEqual(fs.readdirSync(path.join(cfg.work,'backup-exports')),[]);}finally{fs.writeFileSync(storage.file,exact);}
  const snapshot=path.join(root,'snapshot.sqlite');await store.snapshot(snapshot);let beats=0;const timer=setInterval(()=>beats++,1);
  try {
    const request=(name:string)=>({snapshot,root:path.join(root,name),dataRoot:cfg.runtime,inventory:[]});
    assert.equal(BACKUP_EXPORT_BUDGET_MS,40*60*1000);
    await assert.rejects(exportCanonicalStorageWorker(request('expired'),{deadline:Date.now()-1}),/timeout/);assert(!fs.existsSync(path.join(root,'expired')));
    await assert.rejects(exportCanonicalStorageWorker(request('timeout'),{timeoutMs:1}),/timeout/);
    const controller=new AbortController();const stopped=exportCanonicalStorageWorker(request('cancel'),{signal:controller.signal});setTimeout(()=>controller.abort(),1);await assert.rejects(stopped,/cancel/i);
    assert(beats>0);assert.equal(sha(fs.readFileSync(accepted)),acceptedSha);
    assert.equal((store.db.prepare('SELECT count(*) AS n FROM events').get() as any).n,1);
    for(const name of ['timeout','cancel'])assert(!fs.existsSync(path.join(root,name,'manifest.json')));
  }finally{clearInterval(timer);store.close();}
  fs.writeFileSync(path.join(process.env.AW_TEST_ROOT,'FAILURE-CONTROL.json'),JSON.stringify({corruptionRejected:true,previousAcceptedPreserved:true,timeoutRejected:true,cancellationRejected:true,publishedCompleted:false,controlTimerTicks:beats,workerExitBeforeSettlement:true},null,2));
});

test('a worker failure remains primary when a later deadline terminates its delayed exit',async()=>{
  const worker=new Worker("const {parentPort}=require('node:worker_threads');parentPort.postMessage({kind:'failure',message:'primary codec failure'});setInterval(()=>{},1000);",{eval:true,execArgv:[]});
  const primary:{error?:Error}={};const outcome=settleBackupExportWorker(worker,undefined,primary);let closed=false;worker.once('exit',()=>{closed=true;});
  worker.once('message',()=>{primary.error??=Error('secondary timeout');void worker.terminate();});
  await assert.rejects(outcome,/primary codec failure/);assert(closed);
});
