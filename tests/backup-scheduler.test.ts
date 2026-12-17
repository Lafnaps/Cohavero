import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {BackupScheduler} from "../src/backup-scheduler.ts";
function fixture(){
 const runtime=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT||os.tmpdir(),"backup-scheduler-"));
 const cfg:any={runtime,backupRoot:path.join(runtime,"archives"),backupScheduleEnabled:true,testMode:false};
 let now=new Date(2026,9,18,5,0,0).getTime(),calls=0;
 const write=(receipt:any)=>fs.writeFileSync(path.join(runtime,"last-backup.json"),JSON.stringify(receipt));
 const run=async()=>{calls++;write({accepted:true,completedAt:new Date(now).toISOString()});};
 const d=new BackupScheduler(cfg,run,()=>now);
 return {cfg,d,write,run,get calls(){return calls;},get now(){return now;},advance:(ms:number)=>now+=ms};
}
test("missed daily backup catches up once; copied/touched or future receipts never count",async()=>{
 const f=fixture();f.write({accepted:true});await f.d.tick();assert.equal(f.calls,1);await f.d.tick();assert.equal(f.calls,1);
 f.write({accepted:true,completedAt:new Date(f.now+86400000).toISOString()});await f.d.tick();assert.equal(f.calls,2);
 f.write({accepted:true,completedAt:new Date(f.now-86400000).toISOString()});await f.d.tick();assert.equal(f.calls,3);
 assert(f.d.satisfied(new Date(2026,9,19,3,0,0).getTime()));
});
test("backup failure backs off; successful competing task satisfies retry",async()=>{
 const f=fixture();let attempts=0;const d=new BackupScheduler(f.cfg,async()=>{attempts++;throw Error("Lease held by scheduled backup");},()=>f.now);
 await d.tick();assert.equal(attempts,1);assert(d.error);await d.tick();assert.equal(attempts,1);
 f.write({accepted:true,completedAt:new Date(f.now).toISOString()});await d.tick();assert.equal(attempts,1);assert.equal(d.error,"");assert.equal(d.retryAt,0);
});
test("one backup owns shutdown until completion; restored/disabled instances never publish",async()=>{
 const f=fixture();let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 const d=new BackupScheduler(f.cfg,async()=>{await gate;await f.run();},()=>f.now);
 const p=d.tick();await d.tick();assert(d.busy);let stopped=false;const stop=d.stop().then(()=>stopped=true);
 await new Promise(r=>setTimeout(r,10));assert.equal(stopped,false);release();await Promise.all([p,stop]);assert.equal(f.calls,1);await d.tick();assert.equal(f.calls,1);
 const disabled=new BackupScheduler({...f.cfg,backupScheduleEnabled:false},async()=>{throw Error("Must not run")});await disabled.tick();assert.equal(disabled.error,"");
});
