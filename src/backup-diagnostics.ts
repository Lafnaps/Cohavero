import { diagnosticMeasure,diagnosticEvent } from './stall-diagnostics.ts';
import {isMainThread,parentPort,workerData} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';

/** Rare aggregate copy progress only; the existing parent remains the sole writer. */
export function backupCopyProgress(count:number,bytes:number,reused:number,durationMs:number) {
  for(const [name,value] of [['backup.canonical_storage.copy_progress',{count,bytes,durationMs}],
    ['backup.canonical_storage.copy_reuse_progress',{count:reused,durationMs}]] as const) {
    try {
      if(!isMainThread&&workerData?.backupExport===true&&parentPort)parentPort.postMessage({kind:'progress',name,...value});
      else diagnosticEvent(name,value);
    }catch{/* Diagnostics must not replace the copy outcome. */}
  }
}

// Export threads forward bounded phase metadata to the existing single writer.
// No file paths, payloads, errors, credentials or second diagnostic file writer.
function workerMeasure<T>(name:string,action:()=>T):T {
  if(isMainThread||workerData?.backupExport!==true||!parentPort)return action();
  const id=randomUUID();
  const send=(stage:string,outcome?:string)=>{try{parentPort!.postMessage({kind:'phase',id,name,stage,outcome});}catch{}};
  send('begin');
  try {
    const value=action();
    if(value&&typeof (value as any).then==='function')return (value as any).then((result:any)=>{send('end','ok');return result;},(error:any)=>{send('end','error');throw error;});
    send('end','ok');return value;
  }catch(error){send('end','error');throw error;}
}

/** A diagnostic boundary only: retain the exact return value and business exception. */
export function backupDiagnosticSync<T>(name:string,action:()=>T):T {
  return workerMeasure(name,()=>diagnosticMeasure(name,action,undefined,{entryStack:true}));
}

/** Async waits are recorded as waits, not proof that they occupied the event loop. */
export async function backupDiagnosticAsync<T>(name:string,action:()=>Promise<T>):Promise<T> {
  return workerMeasure(name,()=>diagnosticMeasure(name,action,undefined,{entryStack:true}));
}
