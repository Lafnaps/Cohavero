import {Worker} from 'node:worker_threads';
import {currentDiagnosticTraceId,diagnosticEvent,diagnosticPhase} from './stall-diagnostics.ts';
import type {CanonicalBackup} from './storage-backup.ts';
import type {SqliteBackupClosure} from './sqlite-storage-backup.ts';

type CanonicalRequest={operation:'canonical';snapshot:string;root:string;dataRoot:string;inventory:{original:string;relative:string}[];deadline?:number};
type WorkspaceSnapshotRequest={operation:'workspace_snapshot';source:string;destination:string;deadline?:number;rate?:number;reportProgress?:boolean};
type Request=CanonicalRequest|WorkspaceSnapshotRequest;
export interface BackupExportControl {
  signal?:AbortSignal;
  timeoutMs?:number;
  deadline?:number;
  onSnapshotProgress?:(info:{remainingPages:number;totalPages:number})=>void;
}
export const BACKUP_EXPORT_BUDGET_MS=40*60*1000;
const WORKER_GRACEFUL_STOP_MS=150;
const ALLOWED_WORKER_ERROR_CODES=new Set(['BACKUP_TIMEOUT','BACKUP_ABORTED']);
const ALLOWED_WORKER_ERROR_NAMES=new Set(['AbortError','Error']);

/** A message is not completion: the owning exporter may clean up only after exit. */
export function settleBackupExportWorker<T>(
  worker:Worker,
  traceId?:string,
  primary:{error?:Error}={},
  onSnapshotProgress?:(info:{remainingPages:number;totalPages:number})=>void,
):Promise<T> {
  return new Promise((resolve,reject)=>{
    let received=false,result:T;
    const phases=new Map<string,ReturnType<typeof diagnosticPhase>>();
    worker.on('message',message=>{
      if(message?.kind==='phase'&&typeof message.id==='string'&&/^backup\.[a-z0-9_.-]{1,70}$/.test(message.name)) {
        if(message.stage==='begin'&&!phases.has(message.id)&&phases.size<64)
          phases.set(message.id,diagnosticPhase(message.name,{traceId},{entryStack:true}));
        else if(message.stage==='end') {phases.get(message.id)?.end(message.outcome==='ok'?'ok':'error');phases.delete(message.id);}
      } else if(message?.kind==='progress'&&
        ['backup.canonical_storage.copy_progress','backup.canonical_storage.copy_reuse_progress'].includes(message.name)&&
        Number.isSafeInteger(message.count)&&message.count>=0&&
        (message.bytes===undefined||Number.isSafeInteger(message.bytes)&&message.bytes>=0)&&
        Number.isFinite(message.durationMs)&&message.durationMs>=0) {
        diagnosticEvent(message.name,{traceId,count:message.count,bytes:message.bytes,durationMs:message.durationMs});
      } else if(message?.kind==='snapshot_progress'&&
        Number.isSafeInteger(message.remainingPages)&&message.remainingPages>=0&&
        Number.isSafeInteger(message.totalPages)&&message.totalPages>=0) {
        try { onSnapshotProgress?.({remainingPages:message.remainingPages,totalPages:message.totalPages}); } catch {}
      } else if(message?.kind==='result') {
        if(received)primary.error??=Error('Backup worker returned multiple results');
        received=true;result=message.value;
      } else if(message?.kind==='failure') {
        const err=Error(String(message.message||'Backup export worker failed')) as Error & {code?:string};
        if(typeof message.name==='string'&&ALLOWED_WORKER_ERROR_NAMES.has(message.name))err.name=message.name;
        if(typeof message.code==='string'&&ALLOWED_WORKER_ERROR_CODES.has(message.code))err.code=message.code;
        primary.error??=err;
      }
    });
    worker.once('error',error=>{primary.error??=error instanceof Error?error:Error(String(error));});
    worker.once('exit',code=>{
      for(const phase of phases.values())phase.end('error');
      diagnosticEvent('backup.worker.closed',{traceId,status:Math.max(0,code)});
      if(primary.error)return reject(primary.error);
      if(code!==0||!received)return reject(Error(`Backup worker exited without a complete result (code ${code})`));
      resolve(result!);
    });
  });
}
async function run<T>(request:Request,control:BackupExportControl={}) {
  const requested=control.timeoutMs??BACKUP_EXPORT_BUDGET_MS;
  if(!Number.isSafeInteger(requested)||requested<1||requested>BACKUP_EXPORT_BUDGET_MS||
      control.deadline!==undefined&&!Number.isSafeInteger(control.deadline))throw Error('Invalid backup worker timeout');
  const timeoutMs=Math.min(requested,control.deadline===undefined?requested:control.deadline-Date.now());
  if(timeoutMs<=0)throw Object.assign(Error('Backup export worker timeout'),{code:'BACKUP_TIMEOUT'});
  if(control.signal?.aborted)throw Object.assign(Error('Backup export cancelled'),{name:'AbortError',code:'BACKUP_ABORTED'});
  const traceId=currentDiagnosticTraceId();
  const cancelBuffer=new SharedArrayBuffer(4);
  const cancelFlag=new Int32Array(cancelBuffer);
  // A thread is owned by this process. Cancellation signals the worker cooperatively
  // so SQLite read transactions roll back cleanly, with worker.terminate() as a hard cap,
  // and always waits for actual exit before callers can clean up or publish a result.
  const worker=new Worker(new URL('./backup-export-worker.mjs',import.meta.url),{
    execArgv:[],workerData:{backupExport:true,request,cancelBuffer},
  });
  diagnosticEvent('backup.worker.spawned',{traceId});
  const primary:{error?:Error}={};let stopping=false;
  let forceKillTimer:ReturnType<typeof setTimeout>|undefined;
  const stop=(reason:Error)=>{
    if(stopping)return;
    stopping=true;
    primary.error??=reason;
    Atomics.store(cancelFlag,0,1);
    forceKillTimer=setTimeout(()=>{void worker.terminate().catch(()=>{});},WORKER_GRACEFUL_STOP_MS);
    forceKillTimer.unref();
  };
  const abort=()=>stop(Object.assign(Error('Backup export cancelled'),{name:'AbortError',code:'BACKUP_ABORTED'}));
  const timer=setTimeout(()=>stop(Object.assign(Error('Backup export worker timeout'),{code:'BACKUP_TIMEOUT'})),timeoutMs);
  control.signal?.addEventListener('abort',abort,{once:true});
  if(control.signal?.aborted)abort();
  try {
    return await settleBackupExportWorker<T>(worker,traceId,primary,control.onSnapshotProgress);
  }finally{
    clearTimeout(timer);
    if(forceKillTimer)clearTimeout(forceKillTimer);
    control.signal?.removeEventListener('abort',abort);
  }
}
export function exportWorkspaceSnapshotWorker(
  request:Omit<WorkspaceSnapshotRequest,'operation'>,
  control?:BackupExportControl,
) {
  return run<{destination:string;totalPages:number}>(
    {
      operation:'workspace_snapshot',
      ...request,
      ...(control?.onSnapshotProgress?{reportProgress:true}:{}),
      deadline:control?.deadline??Date.now()+(control?.timeoutMs??BACKUP_EXPORT_BUDGET_MS),
    },
    control,
  );
}
export function exportCanonicalStorageWorker(request:Omit<CanonicalRequest,'operation'>,control?:BackupExportControl) {
  return run<{canonicalStorage:CanonicalBackup;sqliteStorage:SqliteBackupClosure;inventory:CanonicalRequest['inventory']}>({operation:'canonical',...request,deadline:control?.deadline??Date.now()+(control?.timeoutMs??BACKUP_EXPORT_BUDGET_MS)},control);
}
