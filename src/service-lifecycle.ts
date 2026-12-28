import fs from 'node:fs';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {execFile, type ChildProcess} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {registerChildIdentity, registerPendingChildIdentity} from './process-lifecycle.ts';

// A watchdog must not turn an accepted maintenance stop into a crash restart.
// The guardian gives each child generation a new token; old records cannot stop it.
export function markServiceStopping(runtime:string,role:'manager'|'web') {
  const token=process.env.AW_SUPERVISION_TOKEN;
  if(!token)return;
  const file=path.join(runtime,role+'-stopping.json'),temporary=file+'.'+randomUUID()+'.next';
  let owned=false;
  try {
    const fd=fs.openSync(temporary,'wx');owned=true;
    try{fs.writeFileSync(fd,JSON.stringify({pid:process.pid,token}));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    fs.renameSync(temporary,file);owned=false;
  } catch(error) {
    console.error('Cannot record service shutdown:',error);
  } finally {
    if(owned){try{fs.unlinkSync(temporary);}catch{}}
  }
}

// A record belongs to the actual ChildProcess which the existing close() drains.
// This is not a PID/ancestry allowlist. Failure to observe is never permission.
export type DrainIdentity = {pid:number; created:string; exe:string};
export type DrainChild = {child:ChildProcess; registration:string; identity:DrainIdentity|null; ready:Promise<void>};
export type DrainMember = {kind:'agent'|'mailbox'|'sidecar_audit'|'worker_pool'; id:string; owner:object; registration:DrainChild};
const processQuery = promisify(execFile);
export async function drainIdentities(python:string,pids:number[]):Promise<DrainIdentity[]> {
  if (!pids.length || pids.length>4097 || new Set(pids).size!==pids.length || pids.some(p=>!Number.isSafeInteger(p)||p<=0))
    throw Error('Invalid drain process set');
  const script=fileURLToPath(new URL('../scripts/recovery_process.py',import.meta.url));
  const code="import sys,json;sys.path.insert(0,sys.argv[1]);from recovery_process import identity;print(json.dumps([identity(int(p)) for p in sys.argv[2:]]))";
  const {stdout}=await processQuery(python,['-B','-I','-c',code,path.dirname(script),...pids.map(String)],{windowsHide:true,timeout:5000,maxBuffer:1024*1024,encoding:'utf8'});
  const rows:unknown=JSON.parse(stdout);
  if (!Array.isArray(rows) || rows.length!==pids.length || rows.some((r,i)=>!r || Object.keys(r).sort().join(',')!=='created,exe,pid' || r.pid!==pids[i] || typeof r.created!=='string' || !/^[1-9][0-9]*$/.test(r.created) || typeof r.exe!=='string' || !path.win32.isAbsolute(r.exe) || /[\0\r\n]/.test(r.exe)))
    throw Error('Drain process identity not verified');
  return rows as DrainIdentity[];
}
const alive=(child:ChildProcess)=>!!child.pid && child.exitCode===null && child.signalCode===null;
const sameIdentity=(a:DrainIdentity,b:DrainIdentity)=>a.pid===b.pid && a.created===b.created && a.exe.toLowerCase()===b.exe.toLowerCase();
export function registerDrainChild(child:ChildProcess,python:string):DrainChild {
  // Only manager-owned agents opt in. A failed observation does not alter the
  // normal send/close path, but the guarded maintenance request will refuse it.
  const record:DrainChild={child,registration:randomUUID(),identity:null,ready:Promise.resolve()};
  record.ready=(async()=>{
    if(!alive(child))return;
    const [value]=await drainIdentities(python,[child.pid!]);
    if(alive(child) && value.pid===child.pid){
      record.identity=value;
      registerChildIdentity(child,value.created);
    }
  })().catch(()=>{});
  registerPendingChildIdentity(child,record.ready);
  return record;
}
export function registeredDrainRevision(members:DrainMember[]) {
  const seen=new Set<number>();
  const records=members.map(m=>{
    const value=m.registration.identity;
    if(!value || !alive(m.registration.child) || m.registration.child.pid!==value.pid || seen.has(value.pid))
      throw Error('Drain identity registration not verified');
    seen.add(value.pid);
    return {kind:m.kind,id:m.id,registration:m.registration.registration,process:value};
  });
  const revision=createHash('sha256').update(JSON.stringify({version:1,managerPid:process.pid,members:records})).digest('hex');
  return {members:records,revision};
}
export async function inspectRegisteredDrain(python:string, members:()=>DrainMember[], probe=drainIdentities) {
  const before=members();
  if(before.length>4096)throw Error('Drain set exceeds limit');
  const assertCurrent=()=>{
    const now=members();
    if(now.length!==before.length || now.some((v,i)=>v.kind!==before[i].kind || v.id!==before[i].id || v.owner!==before[i].owner || v.registration!==before[i].registration || !alive(v.registration.child)))
      throw Error('Drain set changed');
  };
  await Promise.all(before.map(m=>m.registration.ready));assertCurrent();
  const registered=registeredDrainRevision(before);
  const expected=registered.members.map(m=>m.process);
  const pids=[process.pid,...expected.map(v=>v.pid)];
  const actual=await probe(python,pids);assertCurrent();
  if(actual.length!==pids.length || actual.some((v,i)=>!v || v.pid!==pids[i]) || expected.some((v,i)=>!sameIdentity(v!,actual[i+1])))
    throw Error('Drain identity changed');
  const snapshot={version:1,manager:actual[0],...registered};
  return {snapshot,assertCurrent};
}
