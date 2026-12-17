import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {fileURLToPath} from 'node:url';
import type {IncomingMessage,ServerResponse} from 'node:http';
import path from 'node:path';
import inspector from 'node:inspector';

export const diagnosticTraceHeader='x-cohavero-diagnostic-trace';
export type DiagnosticOutcome='ok'|'error'|'timeout'|'closed'|'unknown';
export type DiagnosticFields={traceId?:string;parentSpanId?:string;count?:number;bytes?:number;childPid?:number;status?:number;durationMs?:number;pending?:boolean;cached?:boolean;fresh?:boolean};
type Context={traceId:string;spanId?:string};
const context=new AsyncLocalStorage<Context>();
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const validDiagnosticTraceId=(value:unknown):value is string=>typeof value==='string'&&uuid.test(value);
export const diagnosticInspectorConflict=(url:string|undefined,args:readonly string[])=>!!url||args.some(v=>/^--inspect(?:-brk|-wait)?(?:=|$)/.test(v)||/^--cpu-prof(?:=|$)/.test(v));
export function currentDiagnosticTraceId(){return context.getStore()?.traceId;}
export function diagnosticContext<T>(traceId:string,fn:()=>T):T{return context.run({traceId:validDiagnosticTraceId(traceId)?traceId:randomUUID()},fn);}
const mono=()=>Number(process.hrtime.bigint()/1000n)/1000;
let sink:Diagnostics|undefined;

function fields(value:DiagnosticFields={}){
  const clean:Record<string,number|string|boolean>={};
  for(const key of ['traceId','parentSpanId'] as const)if(validDiagnosticTraceId(value[key]))clean[key]=value[key]!;
  for(const key of ['count','bytes','childPid','status','durationMs'] as const)if(Number.isFinite(value[key])&&value[key]!>=0)clean[key]=Math.min(value[key]!,Number.MAX_SAFE_INTEGER);
  for(const key of ['pending','cached','fresh'] as const)if(typeof value[key]==='boolean')clean[key]=value[key]!;
  return clean;
}
const phaseName=(name:string)=>/^[a-z][a-z0-9_.-]{0,79}$/.test(name)?name:'invalid_phase';
export function diagnosticEvent(name:string,value:DiagnosticFields={}){
  try{sink?.emit({kind:'phase_event',name:phaseName(name),...fields(value),traceId:validDiagnosticTraceId(value.traceId)?value.traceId:context.getStore()?.traceId});}catch{/* Diagnostics never changes application outcome. */}
}
export function diagnosticPhase(name:string,value:DiagnosticFields={},options:{entryStack?:boolean}={}){
  const traceId=validDiagnosticTraceId(value.traceId)?value.traceId:context.getStore()?.traceId||randomUUID(),spanId=randomUUID(),start=mono();
  const common={name:phaseName(name),traceId,spanId,parentSpanId:context.getStore()?.spanId,...fields(value)};
  try{sink?.emit({kind:'phase_begin',...common,...(options.entryStack?{entry_callstack:sink.entryStack()}:{} )});}catch{}
  let ended=false;
  return {traceId,spanId,end(outcome:DiagnosticOutcome='ok',counts:DiagnosticFields={}){if(ended)return;ended=true;try{sink?.emit({kind:'phase_end',...common,...fields(counts),durationMs:mono()-start,outcome:['ok','error','timeout','closed','unknown'].includes(outcome)?outcome:'unknown'});}catch{}}};
}
/** Preserve synchronous return/throw and async resolution; never swallow a business error. */
export function diagnosticMeasure<T>(name:string,fn:()=>T,value:DiagnosticFields={},options:{entryStack?:boolean}={}):T{
  if(!sink?.active)return fn();
  const phase=diagnosticPhase(name,value,options);
  try{return context.run({traceId:phase.traceId,spanId:phase.spanId},()=>{
    const result=fn();
    if(result&&typeof (result as any).then==='function')return (result as any).then((v:any)=>{phase.end();return v;},(e:any)=>{phase.end('error');throw e;});
    phase.end();return result;
  });}catch(e){phase.end('error');throw e;}
}
const fixedRoutes=new Set(['/api/health','/internal/health','/internal/backup','/internal/shutdown','/api/sessions','/api/catalog','/api/workspace','/api/conversations','/api/insights','/api/search','/api/search/context','/api/events']);
export function diagnosticRoute(raw:string|undefined){
  try{const u=new URL(raw||'/','http://local');if(fixedRoutes.has(u.pathname))return u.pathname;
    const match=u.pathname.match(/^\/api\/conversations\/[0-9a-f-]{36}(?:\/([a-z-]+))?$/i);
    if(match){const allowed=['native-history','history-view','history-binding','run-conflict','context','progress','tasks','messages','stop','resume','history','terminal-attachment'];return '/api/conversations/:id'+(match[1]?(allowed.includes(match[1])?'/'+match[1]:'/:action'):'');}
    return u.pathname.startsWith('/api/')?'/api/:other':'/:other';
  }catch{return '/:invalid';}
}
/** Trace transport lifetime separately from computation; a closed response does not cancel business work. */
export function diagnosticRequest<T>(role:'web'|'manager',req:IncomingMessage,res:ServerResponse,fn:()=>T):T{
  if(!sink?.active)return fn();
  const incoming=req.headers[diagnosticTraceHeader];
  const traceId=role==='manager'&&validDiagnosticTraceId(incoming)?incoming:randomUUID();
  return diagnosticContext(traceId,()=>{
    const start=mono(),route=diagnosticRoute(req.url),method=['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].includes(req.method||'')?req.method:'OTHER';
    sink?.emit({kind:'request_received',traceId,route,method});
    if(!res.headersSent)res.setHeader('X-Cohavero-Diagnostic-Trace',traceId);
    let done=false;
    const complete=(outcome:string)=>{if(done)return;done=true;sink?.emit({kind:'request_complete',traceId,route,method,status:res.statusCode,outcome,durationMs:mono()-start});};
    res.once('finish',()=>complete('ok'));res.once('close',()=>complete(res.writableFinished?'ok':'closed'));
    try{const result=fn();if(result&&typeof (result as any).then==='function')return (result as any).then((v:any)=>{diagnosticEvent('request.handler_complete',{durationMs:mono()-start});return v;},(e:any)=>{diagnosticEvent('request.handler_error',{durationMs:mono()-start});throw e;});return result;}
    catch(e){diagnosticEvent('request.handler_error',{durationMs:mono()-start});throw e;}
  });
}

export interface DiagnosticOptions {directory:string;role:'manager'|'web';enabled?:boolean;sourceRoot?:string;samplingIntervalUs?:number;segmentMs?:number;stallMs?:number;maxFileBytes?:number;retentionMs?:number;queueLimit?:number;}
export class Diagnostics {
  active=false;readonly ready:Promise<void>;
  private diagnosticReady=false;
  private cpuSampling=false;private failureReason='';
  private worker?:Worker;private timer?:NodeJS.Timeout;
  private shared=new SharedArrayBuffer(32);private heartbeat=new BigInt64Array(this.shared,0,1);private queue=new Int32Array(this.shared,8,4);
  private root:string;private resolveReady:()=>void=()=>{};
  constructor(readonly options:DiagnosticOptions){
    this.root=path.resolve(options.sourceRoot||fileURLToPath(new URL('..',import.meta.url)));
    this.ready=new Promise(r=>this.resolveReady=r);
    if(options.enabled===false){this.failureReason='disabled';this.resolveReady();return;}
    try{
      Atomics.store(this.heartbeat,0,process.hrtime.bigint()/1000000n);
      // An existing externally exposed inspector is not taken over. No open/listen/pause/evaluate.
      const profilerAllowed=!diagnosticInspectorConflict(inspector.url(),process.execArgv);
      this.worker=new Worker(new URL('./stall-diagnostics-worker.mjs',import.meta.url),{execArgv:[],workerData:{...options,sourceRoot:this.root,shared:this.shared,pid:process.pid,profilerAllowed}});
      this.worker.on('error',()=>this.failed('worker_error'));this.worker.on('exit',()=>this.failed('worker_exit'));
      this.worker.on('message',m=>{if(m?.kind==='ready'&&this.active){this.diagnosticReady=true;this.cpuSampling=m.cpuSampling===true;if(m.cpuSampling!==true)this.failureReason='cpu_sampling_unavailable';this.resolveReady();}else if(m?.kind==='cpu_unavailable'){this.cpuSampling=false;this.failureReason='cpu_sampling_unavailable';}else if(m?.kind==='disabled')this.failed(m.reason==='io_failure'?'io_failure':'startup_failure');});
      this.active=true;this.worker.unref();
      this.timer=setInterval(()=>{Atomics.store(this.heartbeat,0,process.hrtime.bigint()/1000000n);},100);this.timer.unref();
    }catch{this.failed();}
  }
  private failed(reason='startup_failure'){this.failureReason||=reason;this.active=false;this.cpuSampling=false;if(this.timer)clearInterval(this.timer);this.resolveReady();}
  status(){return {state:this.active?(this.diagnosticReady?'ready':'starting'):'unavailable',cpuSampling:this.cpuSampling,reason:this.failureReason||undefined,pendingEvents:Atomics.load(this.queue,0),droppedEvents:Atomics.load(this.queue,1)};}
  emit(event:Record<string,unknown>){
    if(!this.active||!this.worker)return;
    const limit=Math.max(16,Math.min(512,this.options.queueLimit||256));
    if(Atomics.add(this.queue,0,1)>=limit){Atomics.sub(this.queue,0,1);Atomics.add(this.queue,1,1);return;}
    try{this.worker.postMessage({kind:'event',value:{utc:new Date().toISOString(),monoMs:mono(),pid:process.pid,diagnosticReady:this.diagnosticReady,...event}});}catch{Atomics.sub(this.queue,0,1);this.failed();}
  }
  entryStack(){
    // Entry evidence only. It is never labelled as the interrupted native stack.
    try{return (new Error().stack||'').split('\n').slice(2,14).map(line=>{
      const normalized=line.replaceAll('\\','/'),root=this.root.replaceAll('\\','/');
      const at=normalized.toLowerCase().indexOf(root.toLowerCase()+'/');
      if(at>=0)return normalized.slice(at+root.length+1).replace(/[?#].*$/,'').slice(0,220);
      return normalized.includes('node:')?normalized.replace(/^.*?(node:)/,'$1').slice(0,160):'<external>';
    });}catch{return [];}
  }
  async close(){
    const worker=this.worker;this.failed();if(!worker)return;
    await new Promise<void>(resolve=>{const timeout=setTimeout(()=>{void worker.terminate();resolve();},1500);worker.once('exit',()=>{clearTimeout(timeout);resolve();});try{worker.postMessage({kind:'stop'});}catch{clearTimeout(timeout);resolve();}});
  }
}
export function startStallDiagnostics(options:DiagnosticOptions){if(!sink)sink=new Diagnostics(options);return sink;}
export async function closeStallDiagnostics(){const previous=sink;sink=undefined;await previous?.close();}
export function diagnosticStatus(){return sink?.status()||{state:'not_started',cpuSampling:false};}
