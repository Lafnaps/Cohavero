import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {childEnv, type Config} from "./config.ts";
import {diagnosticPhase,diagnosticContext,currentDiagnosticTraceId} from './stall-diagnostics.ts';

export function resolveBackupConfigPath(cfg: Config): string {
  if (process.env.AW_CONFIG) return process.env.AW_CONFIG;
  const inRuntime = path.join(cfg.runtime, "config.json");
  if (fs.existsSync(inRuntime)) return inRuntime;
  const inSiblingConfig = path.join(path.dirname(cfg.runtime), "config", "config.json");
  if (fs.existsSync(inSiblingConfig)) return inSiblingConfig;
  return inRuntime;
}

// The Windows daily task remains useful when this process is down. While it is
// running, this independent catch-up also covers missed/failed scheduled starts.
export class BackupScheduler {
  busy=false;
  stopped=false;
  retryAt=0;
  error="";
  completedAt:string|null=null;
  constructor(readonly cfg:Config,readonly run=async()=>{
    const env=childEnv(cfg),traceId=currentDiagnosticTraceId();
    env.COHAVERO_BACKUP_DEADLINE_EPOCH_MS=String(Date.now()+40*60*1000);
    if(traceId)env.COHAVERO_DIAGNOSTIC_TRACE_ID=traceId;
    await promisify(execFile)(cfg.python,["-B",fileURLToPath(new URL("../scripts/backup.py",import.meta.url)),"--config",resolveBackupConfigPath(cfg),"--managed"],{windowsHide:true,env,timeout:40*60*1000,maxBuffer:1024*1024});
  },readonly clock=Date.now){}
  satisfied(now:number){
    const due=new Date(now);due.setHours(4,35,0,0);
    if(now<due.getTime())return true;
    try{
      const receipt=JSON.parse(fs.readFileSync(path.join(this.cfg.runtime,"last-backup.json"),"utf8"));
      const completed=Date.parse(receipt.completedAt);
      this.completedAt=receipt.accepted===true&&Number.isFinite(completed)&&completed<=now?receipt.completedAt:null;
      return receipt.accepted===true&&Number.isFinite(completed)&&completed>=due.getTime()&&completed<=now;
    }catch{return false;}
  }
  async tick(now=this.clock()){
    if(this.stopped||this.busy||this.cfg.testMode||this.cfg.backupScheduleEnabled!==true||!this.cfg.backupRoot)return;
    if(this.satisfied(now)){this.error="";this.retryAt=0;return;}
    if(now<this.retryAt)return;
    this.busy=true;
    const phase=diagnosticPhase('backup.scheduler.attempt');let outcome:'ok'|'error'='error';
    try{await diagnosticContext(phase.traceId,()=>this.run());if(!this.satisfied(this.clock()))throw Error("Backup did not confirm a completed copy");this.error="";this.retryAt=0;outcome='ok';}
    catch(e:any){this.error=String(e.message||e).slice(0,1000);this.retryAt=this.clock()+15*60*1000;}
    finally{this.busy=false;phase.end(outcome);}
  }
  async stop(){this.stopped=true;while(this.busy)await new Promise(r=>setTimeout(r,25));}
}
