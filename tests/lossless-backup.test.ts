import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {Store} from '../src/store.ts';
import {eventBodyStorage} from '../src/storage-objects.ts';
import {exportBackup} from '../src/backup.ts';
import {
  exportCanonicalStorageWorker,
  exportWorkspaceSnapshotWorker,
  settleBackupExportWorker,
  BACKUP_EXPORT_BUDGET_MS,
} from '../src/backup-export-worker.ts';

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

test('abort after worker result but before worker exit still rejects after actual exit',async()=>{
  const worker=new Worker("const {parentPort}=require('node:worker_threads');parentPort.postMessage({kind:'result',value:{ok:true}});setInterval(()=>{},1000);",{eval:true,execArgv:[]});
  const primary:{error?:Error}={};const outcome=settleBackupExportWorker(worker,undefined,primary);let closed=false;worker.once('exit',()=>{closed=true;});
  worker.once('message',()=>{
    primary.error??=Object.assign(Error('Backup export cancelled'),{name:'AbortError',code:'BACKUP_ABORTED'});
    void worker.terminate();
  });
  await assert.rejects(outcome,/cancel/i);
  assert.equal(closed,true);
});

test('workspace snapshot worker and exportBackup honor pre-start abort, mid-copy abort, and deadline without leaked files or WAL locks',async()=>{
  assert(process.env.AW_TEST_ROOT);
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'lossless-workspace-cancel-'));
  const cfg:any={testMode:true,work:path.join(root,'work'),runtime:path.join(root,'runtime'),assets:path.join(root,'assets'),userRoot:path.join(root,'users'),cache:path.join(root,'cache')};
  for(const value of Object.values(cfg))if(typeof value==='string')fs.mkdirSync(value,{recursive:true});
  fs.writeFileSync(path.join(cfg.assets,'index.html'),'fixture');
  const dbPath=path.join(cfg.runtime,'workspace.sqlite');
  const store=new Store(dbPath,{sqliteStorageWrites:false,eventBodyCompression:false});
  const c=store.create({engine:'codex',profile:'mock',cwd:root});
  // Seed ~12 MB of WAL data so mid-copy cancellation exercises real backup steps.
  const payload='w'.repeat(4000);
  store.db.exec('BEGIN');
  try{
    const ins=store.db.prepare('INSERT INTO events(conversation_id,type,title,body,created_at) VALUES(?,?,?,?,?)');
    for(let i=0;i<3000;i++)ins.run(c.id,'tool','bulk',JSON.stringify({text:payload,i}),'2026-12-19T00:00:00.000Z');
    store.db.exec('COMMIT');
  }catch(err){store.db.exec('ROLLBACK');throw err;}

  try{
    // 1. Pre-start abort creates no snapshot file.
    const preAbort=new AbortController();
    preAbort.abort();
    const preDest=path.join(root,'pre-aborted.sqlite');
    await assert.rejects(exportWorkspaceSnapshotWorker({source:dbPath,destination:preDest},{signal:preAbort.signal}),/cancel/i);
    assert.equal(fs.existsSync(preDest),false);

    // 2. Expired deadline before start creates no snapshot file.
    const expDest=path.join(root,'expired.sqlite');
    await assert.rejects(exportWorkspaceSnapshotWorker({source:dbPath,destination:expDest},{deadline:Date.now()-1}),/timeout/i);
    assert.equal(fs.existsSync(expDest),false);

    // 3. Mid-copy abort exits worker cleanly, leaves no locked handles, and releases WAL reader mark.
    const midDir=path.join(root,'mid-cancel');
    fs.mkdirSync(midDir,{recursive:true});
    const midDest=path.join(midDir,'workspace.sqlite');
    const midAbort=new AbortController();
    const midTask=exportWorkspaceSnapshotWorker({source:dbPath,destination:midDest,rate:16},{signal:midAbort.signal});
    setTimeout(()=>midAbort.abort(),15);
    await assert.rejects(midTask,/cancel/i);
    // Must be immediately removable on Windows (proves worker exited and closed file handles).
    fs.rmSync(midDir,{recursive:true,force:true});
    assert.equal(fs.existsSync(midDir),false);
    // WAL checkpoint must succeed with busy=0 (proves read transaction was rolled back).
    const ckpt=store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as any;
    assert.equal(ckpt.busy,0);

    // 4. Full exportBackup aborted via AbortSignal cleans up backup-exports completely.
    const exportAbort=new AbortController();
    const exportTask=exportBackup(cfg,store,undefined,exportAbort.signal);
    setTimeout(()=>exportAbort.abort(),25);
    await assert.rejects(exportTask,/abort|cancel/i);
    assert.deepEqual(fs.readdirSync(path.join(cfg.work,'backup-exports')),[]);
  }finally{
    store.close();
  }
});
