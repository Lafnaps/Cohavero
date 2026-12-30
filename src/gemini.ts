import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {readLines} from './line-reader.ts';
import {laneChildEnv,rpcTimeout,type Config} from './config.ts';
import type {Agent,AgentCallbacks,Attachment,Conversation,Message,Profile,SessionSettings} from './types.ts';
import {CodexTurnNotSubmitted} from './codex-speed.ts';
import {taskServer,taskInstructions} from './task.ts';
import {harnessV2Append} from './harness-v2/resolver.ts';
import {registerDrainChild,type DrainChild} from './service-lifecycle.ts';
import {geminiState,geminiNativePath,requireGeminiHistory,geminiIdentity,geminiUnknownSetting,type GeminiSessionState} from './gemini-protocol.ts';
import {geminiProfileLaunchOptions} from './gemini-profiles.ts';
import {geminiPromptContent,geminiImageIdentity,geminiContentEvent,type GeminiContent,type ImageIdentity} from './gemini-content.ts';
import {findMessageTurn} from './native-history.ts';
import {parseGeminiBackgroundTaskListResult,readGeminiTranscriptTurns} from './gemini-transcript.ts';
import {computeGeminiToolMaxDurationMs,compareGeminiToolLiveness,sampleGeminiToolLiveness,type GeminiToolLivenessSnapshot} from './gemini-tool-liveness.ts';
import {formatGeminiToolHeartbeatSummary,type GeminiToolHeartbeatPayload,type GeminiSilenceTimeoutPayload} from './gemini-api-error.ts';
import {killProcessTree,trackChildLifecycle,waitProcessGone,type TrackedChildLifecycle} from './process-lifecycle.ts';

type RuntimeConfig=Config;
type RuntimeProfile=Profile;
type Pending={resolve:(value:any)=>void;reject:(error:Error)=>void;timer?:ReturnType<typeof setTimeout>};
type RawFrameEvent={sessionId:string|null;connectionId:string;sequence:number;payload:unknown};
type ToolCallMeta={name:string;title:string;kind:string;args:Record<string,unknown>|null;pendingBgTaskIds?:Set<string>};
type Active={inputId:string;turnId:string;text:string;acknowledged:boolean;ackTimedOut:boolean;echoSeen:boolean;cancelSent:boolean;sessionId:string;connectionId:string;
  imageEchoes:ImageIdentity[];
  startedAtMs:number;toolSilentSinceMs?:number;lastLivenessProgressMs?:number;
  livenessBaseline:GeminiToolLivenessSnapshot|null;livenessHeartbeatCount:number;livenessNote:string;silenceProbeGen:number;
  thoughtText:string;toolOrder:string[];toolLines:Map<string,string>;openTools:Set<string>;backgroundTasks:Set<string>;toolMeta:Map<string,ToolCallMeta>;progressText:string;progressEmitted:boolean;progressCompleted:boolean;lastProgressAt:number;messageSeq:number;
  rpcId:number;responseObservation?:{connectionId:string;sequence:number;rpcId:number};rawResponseFrame?:RawFrameEvent;
  resolve:(id:string)=>void;reject:(error:Error)=>void;done:Promise<void>;end:()=>void;timer?:ReturnType<typeof setTimeout>;silenceTimer?:ReturnType<typeof setTimeout>};

const TERMINAL_TOOL_STATUSES=new Set(['completed','failed','error','cancelled','canceled']);
const FAILURE_TOOL_STATUSES=new Set(['failed','error','cancelled','canceled']);
const DEFAULT_GEMINI_SILENCE_MS=600000;
const DEFAULT_GEMINI_TOOL_SILENCE_MS=1800000;
const BG_LAUNCH_START_RE=/^\s*Tool is running as a background task with task id:\s*([^\s"'<>]+)/i;
const COMMAND_EXITED_START_RE=/^\s*Command exited with code\b/i;
const TASK_STATUS_RE=/^Task:\s*([^\s"'<>]+)[\s\S]{0,160}?^Status:\s*(RUNNING|COMPLETED|FAILED|CANCELLED|CANCELED|KILLED|EXITED)\b/gim;
const TASK_KILL_RE=/^(?:Killed|Terminated|Cancelled|Canceled)\s+task[:\s]+([^\s"'<>]+)|^Task\s+([^\s"'<>]+)\s+(?:killed|terminated|cancelled|canceled)\b/gim;

function normalizeTaskId(raw:string|undefined):string {
  return raw?raw.replace(/[.,;:)\]]+$/,''):'';
}

function collectToolUpdateText(value:unknown,depth=0,out:string[]=[]):string[] {
  if(depth>6||value==null||out.length>=16)return out;
  if(typeof value==='string'){
    if(value.length)out.push(value.slice(0,4096));
    return out;
  }
  if(Array.isArray(value)){
    for(const item of value)collectToolUpdateText(item,depth+1,out);
    return out;
  }
  if(typeof value==='object'){
    const rec=value as Record<string,unknown>;
    for(const field of ['text','output','rawOutput','result','content']){
      if(field in rec)collectToolUpdateText(rec[field],depth+1,out);
    }
  }
  return out;
}

/**
 * Track open in-progress ACP tool calls and active background tasks observed within
 * the current Gemini turn so long-running commands do not trip the idle 10-minute
 * prompt silence watchdog while still remaining strictly bounded and fail-closed.
 */
export function observeGeminiToolLifecycle(
  openTools:Set<string>,
  backgroundTasks:Set<string>,
  update:any,
  key:string,
  toolMeta?:Map<string,ToolCallMeta>,
):void {
  const prevMeta=toolMeta?.get(key);
  const rawName=typeof update?.name==='string'&&update.name?update.name:prevMeta?.name||'';
  const rawTitle=typeof update?.title==='string'&&update.title?update.title:prevMeta?.title||'';
  const rawKind=typeof update?.kind==='string'&&update.kind?update.kind.toLowerCase():prevMeta?.kind||'';
  const updateArgs=update?.args&&typeof update.args==='object'&&!Array.isArray(update.args)
    ?(update.args as Record<string,unknown>)
    :update?.rawInput&&typeof update.rawInput==='object'&&!Array.isArray(update.rawInput)
      ?(update.rawInput as Record<string,unknown>)
      :null;
  const args=updateArgs??prevMeta?.args??null;
  const meta:ToolCallMeta={
    name:rawName,
    title:rawTitle,
    kind:rawKind,
    args,
    ...(prevMeta?.pendingBgTaskIds?{pendingBgTaskIds:prevMeta.pendingBgTaskIds}:{}),
  };

  const hasExplicitStatus=typeof update?.status==='string'&&update.status.trim().length>0;
  const st=hasExplicitStatus
    ?String(update.status).trim().toLowerCase()
    :update?.sessionUpdate==='tool_call'
      ?'in_progress'
      :openTools.has(key)
        ?'in_progress'
        :'completed';
  const isTerminal=TERMINAL_TOOL_STATUSES.has(st);
  const isFailure=FAILURE_TOOL_STATUSES.has(st);

  if(isTerminal){
    openTools.delete(key);
    toolMeta?.delete(key);
  } else {
    openTools.add(key);
    if(toolMeta&&(rawName||rawTitle||rawKind||args||meta.pendingBgTaskIds))toolMeta.set(key,meta);
  }

  if(isFailure)return;

  const isManageTask=rawName==='manage_task'||(!rawName&&/\bmanage_task\b/i.test(rawTitle));
  const isBackgroundLauncher=
    rawName==='run_command'||
    rawName==='schedule'||
    rawName==='invoke_subagent'||
    (!rawName&&rawKind==='execute');
  if(!isManageTask&&!isBackgroundLauncher)return;

  const textChunks=collectToolUpdateText({content:update?.content,rawOutput:update?.rawOutput,output:update?.output,result:update?.result});

  if(isBackgroundLauncher){
    const matchedIds:string[]=[];
    for(const chunk of textChunks){
      if(COMMAND_EXITED_START_RE.test(chunk))continue;
      const m=BG_LAUNCH_START_RE.exec(chunk);
      const tid=normalizeTaskId(m?.[1]);
      if(tid)matchedIds.push(tid);
    }
    if(st==='completed'){
      if(meta.pendingBgTaskIds){
        for(const tid of meta.pendingBgTaskIds)backgroundTasks.add(tid);
      }
      for(const tid of matchedIds)backgroundTasks.add(tid);
    } else if(matchedIds.length){
      if(!meta.pendingBgTaskIds)meta.pendingBgTaskIds=new Set();
      for(const tid of matchedIds)meta.pendingBgTaskIds.add(tid);
      toolMeta?.set(key,meta);
    }
    return;
  }

  // Confirmed manage_task transitions only on completed result.
  if(st!=='completed')return;
  const text=textChunks.join('\n');
  const action=typeof args?.Action==='string'?args.Action.toLowerCase():'';
  if(action==='kill'){
    if(typeof args?.TaskId==='string'&&args.TaskId){
      const killedId=normalizeTaskId(args.TaskId);
      if(killedId)backgroundTasks.delete(killedId);
    }
    if(text){
      for(const m of text.matchAll(TASK_KILL_RE)){
        const tid=normalizeTaskId(m[1]||m[2]);
        if(tid)backgroundTasks.delete(tid);
      }
    }
    return;
  }
  if(!text)return;
  if(action==='list'){
    const parsedList=parseGeminiBackgroundTaskListResult(text);
    if(parsedList.kind==='empty'){
      backgroundTasks.clear();
      return;
    }
    if(parsedList.kind==='tasks'){
      backgroundTasks.clear();
      for(const tid of parsedList.runningIds)backgroundTasks.add(tid);
    }
    return;
  }
  if(action==='status'||!action){
    for(const m of text.matchAll(TASK_STATUS_RE)){
      const tid=normalizeTaskId(m[1]);
      if(!tid)continue;
      if(m[2].toUpperCase()==='RUNNING')backgroundTasks.add(tid);
      else backgroundTasks.delete(tid);
    }
    if(!action){
      for(const m of text.matchAll(TASK_KILL_RE)){
        const tid=normalizeTaskId(m[1]||m[2]);
        if(tid)backgroundTasks.delete(tid);
      }
    }
  }
}

export function computeGeminiSilenceTimeoutMs(
  cfg:Pick<Config,'geminiPromptSilenceTimeoutMs'|'geminiToolSilenceTimeoutMs'>,
  toolActive:boolean,
):number {
  const rawSilence=cfg.geminiPromptSilenceTimeoutMs;
  const baseMs=rawSilence===0?0:rpcTimeout(rawSilence,DEFAULT_GEMINI_SILENCE_MS);
  if(!baseMs||baseMs<=0)return 0;
  if(!toolActive)return baseMs;
  const rawTool=cfg.geminiToolSilenceTimeoutMs;
  const toolMs=rawTool===0?DEFAULT_GEMINI_TOOL_SILENCE_MS:rpcTimeout(rawTool,DEFAULT_GEMINI_TOOL_SILENCE_MS);
  return Math.max(baseMs,toolMs);
}
export class GeminiTurnNotSubmitted extends CodexTurnNotSubmitted {
  constructor(error:unknown){super(error);this.name='GeminiTurnNotSubmitted';}
}
export type GeminiDispatchBusyState='ready'|'busy_other_prompt'|'already_submitted_same_input';
/** ACP v1 adapter. One outstanding prompt; no resend, latest lookup or fallback. */
export class GeminiAgent implements Agent {
  conversation!:Conversation;profile!:RuntimeProfile;cb!:AgentCallbacks;
  child?:ChildProcessWithoutNullStreams;drainChild?:DrainChild;closed=false;turnId='';
  beforeTurn?:(params:{threadId:string;clientUserMessageId:string;model:string})=>void;
  private lifecycle?:TrackedChildLifecycle;
  private next=0;private pending=new Map<number,Pending>();private reader?:{close():void};
  private state?:GeminiSessionState;private active?:Active;private unknown=false;private loading=false;private failed=false;
  private beforeBinding:any[]=[];
  private seenInputs=new Set<string>();private connectionId=randomUUID();private occurrence=0;
  private replay:any[]=[];private turns:any[]=[];private questions=new Map<string|number,()=>void>();
  private permissionMode:'manual'|'auto'='manual';
  private permissionReplies=new Set<string|number>();
  private resumeSupported=false;private sessionAttached=false;
  private imageCapability=false;
  private failure?:Error;private phase='not_started';private exitNotified=false;
  private childExited=false;private stdoutEnded=false;
  private exitCodeInfo?:{code:number|null;signal:NodeJS.Signals|null};
  private exitDrainTimer?:ReturnType<typeof setTimeout>;
  laneRunEnv?:Record<string,string>;
  turnStorageNote='';
  private deliveredAppend='';
  onChildProcessExit?:(code:number|null,signal:NodeJS.Signals|null)=>void;
  private closing=false;
  constructor(private cfg:RuntimeConfig,private io:{
    spawn:typeof spawn;register:typeof registerDrainChild;probeToolLiveness?:typeof sampleGeminiToolLiveness;
  }={spawn,register:registerDrainChild}){}
  getChildPid():number|null {
    return this.child?.pid??null;
  }
  private buildSystemAppend():string {
    const c=this.conversation;
    return [c.bootstrap,taskInstructions(c),harnessV2Append(c.harnessContext),this.turnStorageNote].filter(Boolean).join('\n');
  }
  dispatchBusyState(inputId:string):GeminiDispatchBusyState {
    if(this.seenInputs.has(inputId)||this.active?.inputId===inputId)return 'already_submitted_same_input';
    if(this.active||this.unknown)return 'busy_other_prompt';
    return 'ready';
  }
  isChildStillAlive():boolean {
    return !!this.lifecycle&&(this.lifecycle.state==='spawning'||this.lifecycle.state==='spawned');
  }
  private notifyExit(reason:string){
    if(this.closed||this.exitNotified)return;
    this.exitNotified=true;
    this.cb.exit(reason);
  }
  private safeEvent(type:string,payload:unknown){
    try{this.cb.event(type,payload);}catch(error:any){
      const msg=String(error?.message||error||'');
      if(/database is locked|SQLITE_BUSY/i.test(msg)){
        console.error('[gemini] transient sqlite busy during telemetry event',type,msg);
        return;
      }
      throw error;
    }
  }
  private raw(value:unknown):RawFrameEvent{
    const eventPayload:RawFrameEvent={sessionId:this.conversation.nativeId||null,
      connectionId:this.connectionId,sequence:++this.occurrence,payload:geminiContentEvent(value)};
    this.safeEvent('gemini/acp',eventPayload);
    return eventPayload;
  }
  private write(value:unknown){
    if(this.failure)throw this.failure;
    if(this.closed||this.failed||!this.child||this.child.exitCode!==null||this.child.stdin.destroyed||this.child.stdin.writableEnded)throw Error('Gemini transport closed; outcome unknown');
    this.child.stdin.write(JSON.stringify(value)+'\n');
  }
  private call(method:string,params:unknown,timeout=30000):Promise<any>{
    this.phase=method;
    const id=++this.next;
    return new Promise((resolve,reject)=>{
      const pending:Pending={resolve,reject};
      if(timeout)pending.timer=setTimeout(()=>{this.pending.delete(id);reject(Error('Gemini '+method+' timed out; outcome unknown'));},timeout);
      this.pending.set(id,pending);
      try{this.write({jsonrpc:'2.0',id,method,params});}catch(error){clearTimeout(pending.timer);this.pending.delete(id);reject(error as Error);}
    });
  }
  private clearSilenceWatchdog(active:Active){
    clearTimeout(active.silenceTimer);
    active.silenceTimer=undefined;
    active.silenceProbeGen+=1;
  }
  private resetSilenceTimer(active:Active){
    this.clearSilenceWatchdog(active);
    active.toolSilentSinceMs=undefined;
    active.lastLivenessProgressMs=undefined;
    active.livenessBaseline=null;
    active.livenessHeartbeatCount=0;
    active.livenessNote='';
    if(this.active!==active||this.closing||this.closed||this.failed||active.cancelSent||!active.acknowledged||this.questions.size>0||active.responseObservation)return;
    const toolActive=active.openTools.size>0||active.backgroundTasks.size>0;
    const silenceMs=computeGeminiSilenceTimeoutMs(this.cfg,toolActive);
    if(!silenceMs||silenceMs<=0)return;
    if(!toolActive){
      active.silenceTimer=setTimeout(()=>this.triggerSilenceTimeout(active,silenceMs,false),silenceMs);
      active.silenceTimer.unref?.();
      return;
    }
    const now=Date.now();
    active.toolSilentSinceMs=now;
    active.lastLivenessProgressMs=now;
    const maxDurationMs=computeGeminiToolMaxDurationMs(this.cfg,silenceMs);
    this.scheduleToolLivenessTick(active,silenceMs,maxDurationMs);
  }
  private scheduleToolLivenessTick(active:Active,silenceMs:number,maxDurationMs:number){
    const gen=active.silenceProbeGen,now=Date.now();
    const probeStepMs=Math.max(1,Math.floor(silenceMs/2));
    const remainingStallMs=Math.max(1,silenceMs-(now-active.lastLivenessProgressMs!));
    const remainingMaxMs=Math.max(1,maxDurationMs-(now-active.toolSilentSinceMs!));
    const delayMs=Math.min(probeStepMs,remainingStallMs,remainingMaxMs);
    active.silenceTimer=setTimeout(()=>{
      void this.handleToolLivenessTick(active,gen,silenceMs,maxDurationMs).catch(error=>{
        if(this.active===active&&active.silenceProbeGen===gen)this.fail(error instanceof Error?error:Error(String(error)));
      });
    },delayMs);
    active.silenceTimer.unref?.();
  }
  private async handleToolLivenessTick(active:Active,gen:number,silenceMs:number,maxDurationMs:number){
    const isStale=()=>this.active!==active||this.closed||this.closing||this.failed||active.cancelSent||this.questions.size>0||active.silenceProbeGen!==gen;
    if(isStale())return;
    const silentStart=active.toolSilentSinceMs!,lastProgress=active.lastLivenessProgressMs!;
    const nowBefore=Date.now(),elapsedBefore=Math.max(0,nowBefore-silentStart);
    if(elapsedBefore>=maxDurationMs){
      const bgIds=[...new Set([...active.backgroundTasks,...(active.livenessBaseline?.transcriptActiveTaskIds??[])])];
      return this.triggerSilenceTimeout(active,silenceMs,true,bgIds,{
        totalSilentMs:elapsedBefore,maxDurationMs,heartbeatCount:active.livenessHeartbeatCount,livenessReason:'max_duration',
      });
    }
    const probeTimeoutMs=Math.min(3000,Math.max(100,Math.floor(silenceMs/4)));
    const probe=this.io.probeToolLiveness??sampleGeminiToolLiveness;
    // Keep the outer deadline armed even while a process sample is pending.
    const deadline=new Promise<null>(resolve=>{
      active.silenceTimer=setTimeout(resolve,maxDurationMs-elapsedBefore,null);
      active.silenceTimer.unref?.();
    });
    let snap:GeminiToolLivenessSnapshot|null;
    try{
      snap=await Promise.race([probe({
        profile:this.profile,sessionId:active.sessionId,profileBinding:this.conversation.profileBinding,
        childPid:this.getChildPid(),sinceMs:active.startedAtMs,probeTimeoutMs,
      }),deadline]);
    }catch{
      snap={capturedAtMs:Date.now(),taskLogs:{},transcriptFiles:{},transcriptActiveTaskIds:[],
        process:{rootPid:0,rootCreationTime:null,descendants:[],error:'Probe failed'}};
    }
    if(isStale())return;
    clearTimeout(active.silenceTimer);
    const now=Date.now(),totalSilentMs=Math.max(0,now-silentStart);
    const transcriptIds=(snap??active.livenessBaseline)?.transcriptActiveTaskIds??[];
    const bgIds=[...new Set([...active.backgroundTasks,...transcriptIds])];
    const timing={totalSilentMs,maxDurationMs,heartbeatCount:active.livenessHeartbeatCount};
    if(!snap||totalSilentMs>=maxDurationMs){
      return this.triggerSilenceTimeout(active,silenceMs,true,bgIds,{...timing,livenessReason:'max_duration'});
    }
    const baseline=active.livenessBaseline;
    const cmp=baseline&&compareGeminiToolLiveness(baseline,snap);
    const hasFiles=Object.keys(snap.taskLogs).length>0||Object.keys(snap.transcriptFiles).length>0;
    if(!baseline){
      // An empty failed probe would make an existing recent log look newly created on recovery.
      if(hasFiles||!snap.process.error)active.livenessBaseline=snap;
    }else if(cmp?.alive){
      active.livenessBaseline=snap.process.error&&!baseline.process.error?{...snap,process:baseline.process}:snap;
      active.lastLivenessProgressMs=now;
      active.livenessHeartbeatCount+=1;
      const hb:GeminiToolHeartbeatPayload={
        sessionId:active.sessionId,inputId:active.inputId,turnId:active.turnId,silentMs:totalSilentMs,maxDurationMs,
        heartbeatCount:active.livenessHeartbeatCount,reasons:cmp.reasons,backgroundTaskIds:bgIds.slice(0,8),
        openToolCount:active.openTools.size,activeDescendantCount:cmp.activeDescendantCount,
        logDeltaBytes:cmp.logDeltaBytes,cpuDeltaMs:cmp.cpuDeltaMs,ioDeltaBytes:cmp.ioDeltaBytes,
      };
      active.livenessNote='\u2699\ufe0f '+formatGeminiToolHeartbeatSummary(hb);
      this.safeEvent('gemini/tool_heartbeat',hb);
      if(!isStale())this.emitTurnProgress(active,true);
    }else if(baseline.process.error&&!snap.process.error){
      // Keep sub-threshold deltas across the full stall window. Only fill missing counters.
      active.livenessBaseline={...baseline,process:snap.process};
    }
    if(!cmp?.alive&&now-lastProgress>=silenceMs){
      const observed=hasFiles||!snap.process.error||cmp?.processProbeOk||
        (baseline&&(Object.keys(baseline.taskLogs).length>0||Object.keys(baseline.transcriptFiles).length>0));
      return this.triggerSilenceTimeout(active,silenceMs,true,bgIds,{...timing,livenessReason:observed?'no_activity':'probe_unavailable'});
    }
    if(!isStale())this.scheduleToolLivenessTick(active,silenceMs,maxDurationMs);
  }
  private triggerSilenceTimeout(active:Active,silenceMs:number,toolActive:boolean,bgIds:string[]=[],
    details?:Pick<GeminiSilenceTimeoutPayload,'livenessReason'|'totalSilentMs'|'maxDurationMs'|'heartbeatCount'>){
    if(this.active!==active||this.closed||this.closing||this.failed||active.cancelSent||this.questions.size>0)return;
    this.unknown=true;
    const openToolIds=[...active.openTools].slice(0,8);
    const backgroundTaskIds=bgIds.slice(0,8);
    try{
      this.safeEvent('gemini/silence_timeout',{
        sessionId:active.sessionId,inputId:active.inputId,turnId:active.turnId,timeoutMs:silenceMs,
        mode:toolActive?'tool_active':'idle',openToolCount:active.openTools.size,backgroundTaskCount:bgIds.length,
        ...(openToolIds.length?{openToolIds}:{}),
        ...(backgroundTaskIds.length?{backgroundTaskIds}:{}),
        ...details,
      });
    }finally{
      this.fail(Error(`Gemini prompt silent for ${silenceMs}ms; outcome unknown`));
    }
  }
  private maybeEmitDeferredExit(){
    if(this.closed||this.failed||!this.childExited)return;
    const fireAfterDrain=()=>{
      void Promise.resolve().then(()=>{
        if(!this.closed&&!this.failed&&this.childExited){
          const info=this.exitCodeInfo;
          this.fail(Error('Gemini process exited (code='+(info?.code??null)+', signal='+(info?.signal??null)+'); native outcome must be reconciled'));
        }
      });
    };
    if(!this.stdoutEnded){
      if(!this.exitDrainTimer){
        this.exitDrainTimer=setTimeout(()=>{this.exitDrainTimer=undefined;fireAfterDrain();},250);
        this.exitDrainTimer.unref?.();
      }
      return;
    }
    if(this.exitDrainTimer){clearTimeout(this.exitDrainTimer);this.exitDrainTimer=undefined;}
    fireAfterDrain();
  }
  private fail(error:Error){
    if(this.closed||this.failed)return;
    this.failed=true;
    this.failure=error;
    const active=this.active;
    this.unknown=!!active;
    try{
      this.cb.event('gemini/transport_error',{sessionId:this.conversation.nativeId,phase:this.phase,
        inputId:active?.inputId??null,promptOutstanding:!!active,reason:error.message});
    }catch(cbErr){
      console.error('[gemini] transport_error event failed:',cbErr);
    }finally{
      if(this.exitDrainTimer){clearTimeout(this.exitDrainTimer);this.exitDrainTimer=undefined;}
      if(active){
        clearTimeout(active.timer);
        this.clearSilenceWatchdog(active);
        active.reject(error);
        active.end();
      }
      for(const cancel of [...this.questions.values()]){try{cancel();}catch{}}
      this.questions.clear();
      for(const item of this.pending.values()){clearTimeout(item.timer);item.reject(error);}
      this.pending.clear();
      try{this.reader?.close();}catch{}
      try{this.child?.stdin.end();}catch{}
      const child=this.child;
      const lc=this.lifecycle;
      if(!child||(lc&&(lc.state==='exited'||lc.state==='spawn_failed'))||child.exitCode!==null||child.signalCode!==null){
        this.notifyExit(error.message);
      }else{
        if(lc){
          void lc.waitGone().then(()=>this.notifyExit(error.message));
        }else{
          child.once('exit',()=>this.notifyExit(error.message));
        }
        void killProcessTree(child);
      }
    }
  }
  private observePrompt(active:Active,source:string,terminal=false){
    if(this.active!==active||this.failed||this.closed||this.unknown||
      active.sessionId!==this.conversation.nativeId||active.connectionId!==this.connectionId||
      (!terminal&&!this.pending.has(active.rpcId)))throw Error('Gemini: prompt observation has no exact outstanding binding');
    if(active.acknowledged)return;
    active.acknowledged=true;clearTimeout(active.timer);
    const provenance={source,connectionId:active.connectionId,rpcId:active.rpcId,sequence:terminal?active.responseObservation!.sequence:this.occurrence,nativeTurnId:null};
    // ACP has no mandatory user echo or native turn id. Observe agent evidence
    // for the sole prompt on this replay-free connection, never a local write.
    this.cb.turnAcknowledged?.(active.inputId,active.sessionId,{id:active.turnId,quality:'adapter_input_id',nativeTurnId:null,provenance});
    const options=this.state?.configOptions||[];
    const opt=(id:string)=>options.find(v=>v.id===id)?.currentValue;
    const variant=this.conversation.geminiModelSelection?.kind==='cli_variant'?this.state?.models?.currentModelId:undefined;
    const accepted=(v:string|undefined)=>v?{value:v,status:'accepted' as const,source:'turn_start_ack' as const}:geminiUnknownSetting;
    this.cb.executionSettings?.({conversationId:this.conversation.id,nativeSessionId:active.sessionId,engine:'gemini',profile:this.profile.id,
      executionHostId:null,version:1,inputId:active.inputId,turnId:active.turnId,phase:terminal?'finished':'running',
      model:accepted(variant||opt('model')),effort:variant?geminiUnknownSetting:accepted(opt('thought_level')),serviceTier:geminiUnknownSetting});
    this.cb.event('turn/started',{threadId:active.sessionId,inputId:active.inputId,turn:{id:active.turnId},provenance});
    if(!terminal)this.resetSilenceTimer(active);
    active.resolve(active.turnId);
  }
  private received(frame:any){
    if(this.closed||this.failed)return;
    if(!frame||frame.jsonrpc!=='2.0')throw Error('Gemini: malformed ACP envelope');
    const rawFrame=this.raw(frame);
    if(!frame.method&&('result'in frame||'error'in frame)){
      const pending=this.pending.get(frame.id);if(!pending)throw Error('Gemini: unbound response');
      if(this.active&&this.active.rpcId===frame.id){
        this.clearSilenceWatchdog(this.active);
        this.active.responseObservation={connectionId:this.connectionId,sequence:rawFrame.sequence,rpcId:frame.id};
        this.active.rawResponseFrame=rawFrame;
      }
      this.pending.delete(frame.id);clearTimeout(pending.timer);
      if(frame.error)pending.reject(Object.assign(Error(frame.error.message||'Gemini RPC failure'),{rpcError:frame.error}));
      else pending.resolve(frame.result);
      return;
    }
    if(frame.method==='session/update'){
      if(this.loading&&!this.conversation.nativeId){this.beforeBinding.push(frame);return;}
      if(frame.params?.sessionId!==this.conversation.nativeId)throw Error('Gemini: foreign session event');
      const update=frame.params.update;
      if(this.loading){
        if(['user_message_chunk','agent_message_chunk','agent_thought_chunk','tool_call','tool_call_update'].includes(update?.sessionUpdate))
          throw Error('Gemini: unexpected activity during replay-free session attach; outcome unknown');
        return;
      }
      const active=this.active;
      const toolUpdate=['tool_call','tool_call_update'].includes(update?.sessionUpdate);
      // Only prompt activity resets silence. Tool updates reset after applying their new state.
      if(active?.acknowledged&&!active.ackTimedOut&&!toolUpdate){
        const promptActivity=['usage_update','user_message_chunk'].includes(update?.sessionUpdate)||
          (['agent_message_chunk','agent_thought_chunk'].includes(update?.sessionUpdate)&&update.content?.type==='text')||
          (update?.sessionUpdate==='plan'&&Array.isArray(update.entries));
        if(promptActivity)this.resetSilenceTimer(active);
      }
      if(update?.sessionUpdate==='config_option_update'){this.state=geminiState(update);this.settings();return;}
      // Session metadata can arrive after prompt write but before echo.
      // It is already retained raw; it neither acknowledges nor starts a turn.
      if(['available_commands_update','session_info_update'].includes(update?.sessionUpdate))return;
      if(update?.sessionUpdate==='usage_update'){
        this.safeEvent('gemini/context',{sessionId:frame.params.sessionId,used:update.used,size:update.size,quality:'observed_session_cumulative'});return;
      }
      if(!active){
        if(['user_message_chunk','agent_message_chunk','agent_thought_chunk','tool_call','tool_call_update'].includes(update?.sessionUpdate))
          throw Error('Gemini: activity without a bound input; outcome unknown');
        return; // Session/catalog events never manufacture a native turn.
      }
      if(active.ackTimedOut){
        if(['user_message_chunk','agent_message_chunk','agent_thought_chunk','tool_call','tool_call_update','plan'].includes(update?.sessionUpdate))
          throw Error('Gemini: prompt update arrived after ack timeout; outcome unknown');
        return;
      }
      if(update?.sessionUpdate==='user_message_chunk'){
        if(update.content?.type==='image'){
          const echo=geminiImageIdentity(update.content);
          const index=echo?active.imageEchoes.findIndex(v=>v.mimeType===echo.mimeType&&v.bytes===echo.bytes&&v.sha256===echo.sha256):-1;
          if(index<0)throw Error('Gemini: input image echo mismatch or duplicate');
          active.imageEchoes.splice(index,1);this.observePrompt(active,'acp_user_echo');return;
        }
        if(active.echoSeen)throw Error('Gemini: duplicate/ambiguous user echo');
        if(update.content?.type!=='text'||update.content.text!==active.text)throw Error('Gemini: input echo mismatch');
        active.echoSeen=true;this.observePrompt(active,'acp_user_echo');return;
      }
      if(!toolUpdate&&!['agent_message_chunk','agent_thought_chunk','plan'].includes(update?.sessionUpdate))return;
      this.observePrompt(active,'acp_prompt_output');
      if(update?.sessionUpdate==='agent_thought_chunk'&&update.content?.type==='text'){
        active.thoughtText=(active.thoughtText+update.content.text).slice(-8000);
        this.emitTurnProgress(active,false);
      } else if(update?.sessionUpdate==='plan'&&Array.isArray(update.entries)){
        const current=update.entries.find((e:any)=>e?.status==='in_progress')||update.entries[0];
        if(current?.content)active.thoughtText=String(current.content);
        this.emitTurnProgress(active,true);
      } else if(toolUpdate) {
        const turn=this.turns.at(-1),openMsg=turn.items.findLast((x:any)=>x.type==='agentMessage'&&!x.turnProgress&&!x.completed);
        if(openMsg){
          openMsg.completed=true;openMsg.phase='commentary';openMsg.turnProgress=true;
          if(typeof openMsg.text==='string'&&openMsg.text.trim().length>0){
            this.cb.event('item/completed',{threadId:this.conversation.nativeId,turnId:active.turnId,item:{...openMsg,phase:'commentary',turnProgress:true}});
          }
        }
        const key=String(update.toolCallId||update.name||('tool-'+active.toolOrder.length));
        observeGeminiToolLifecycle(active.openTools,active.backgroundTasks,update,key,active.toolMeta);
        this.resetSilenceTimer(active);
        if(!active.toolLines.has(key))active.toolOrder.push(key);
        const rawLabel=String(update.args?.toolSummary||update.title||update.name||'Tool call').replace(/\s+/g,' ').trim().slice(0,160);
        const st=String(update.status||(update.sessionUpdate==='tool_call'?'in_progress':'completed'));
        const icon=st==='completed'?'\u2713':st==='failed'||st==='error'?'\u2717':'\u2699\ufe0f';
        active.toolLines.set(key,`${icon} ${rawLabel}${icon==='\u2699\ufe0f'?'\u2026':''}`);
        this.emitTurnProgress(active,true);
        this.safeEvent('gemini/tool',{threadId:this.conversation.nativeId,turnId:active.turnId,title:rawLabel,status:st,payload:update});
      } else if(update?.sessionUpdate==='agent_message_chunk'&&update.content?.type==='text'){
        this.completeTurnProgress(active);
        const turn=this.turns.at(-1);let item=turn.items.findLast((x:any)=>x.type==='agentMessage'&&!x.turnProgress&&!x.completed);
        if(!item){
          const suffix=active.messageSeq++?'-assistant-'+active.messageSeq:'-assistant';
          item={type:'agentMessage',id:active.turnId+suffix,text:'',phase:'commentary',deltaEmitted:false};turn.items.push(item);
        }
        item.text+=update.content.text;
        // Q3.5 / QF2-P2-01: Suppress empty/whitespace-only streaming deltas; emit replaceText on first non-whitespace chunk.
        if(item.text.trim().length>0){
          if(!item.deltaEmitted){
            item.deltaEmitted=true;
            this.cb.event('item/agentMessage/delta',{threadId:this.conversation.nativeId,turnId:active.turnId,itemId:item.id,replaceText:item.text});
          }else{
            this.cb.event('item/agentMessage/delta',{threadId:this.conversation.nativeId,turnId:active.turnId,itemId:item.id,delta:update.content.text});
          }
        }
      }
      return;
    }
    if(frame.method==='session/request_permission'&&frame.id!==undefined){
      const params=frame.params,active=this.active;
      const cancel=()=>{this.write({jsonrpc:'2.0',id:frame.id,result:{outcome:{outcome:'cancelled'}}});this.questions.delete(frame.id);};
      if(!active||active.cancelSent||this.unknown||this.failed||this.closed||params?.sessionId!==this.conversation.nativeId||!Array.isArray(params.options)){cancel();return;}
      this.observePrompt(active,'acp_prompt_permission');
      // Explicit trusted opt-in only. Even auto mode cannot approve a foreign,
      // unbound, cancelled or ambiguous request; no persistent grant.
      if(this.permissionMode==='auto'){
        if(this.permissionReplies.has(frame.id))throw Error('Gemini: duplicate automatic permission request; outcome unknown');
        this.permissionReplies.add(frame.id);
        const options=params.options;
        const once=options.filter((x:any)=>x?.kind==='allow_once');
        if(options.some((x:any)=>!x||typeof x.optionId!=='string'||!x.optionId)||
          new Set(options.map((x:any)=>x.optionId)).size!==options.length||once.length!==1){cancel();return;}
        this.write({jsonrpc:'2.0',id:frame.id,result:{outcome:{outcome:'selected',optionId:once[0].optionId}}});
        this.resetSilenceTimer(active);
        return;
      }
      this.clearSilenceWatchdog(active);
      this.questions.set(frame.id,cancel);
      this.cb.request('gemini/session/request_permission',{...params,threadId:this.conversation.nativeId,turnId:active.turnId},(answer:any)=>{
        if(!this.questions.has(frame.id))return;
        const option=answer?.optionId;
        if(this.active!==active||active.cancelSent||!params.options.some((x:any)=>x.optionId===option)){cancel();return;}
        this.questions.delete(frame.id);this.write({jsonrpc:'2.0',id:frame.id,result:{outcome:{outcome:'selected',optionId:option}}});
        this.resetSilenceTimer(active);
      });return;
    }
    if(frame.id!==undefined&&frame.method)this.write({jsonrpc:'2.0',id:frame.id,error:{code:-32601,message:'Unsupported client capability'}});
  }
  private settings(){
    const c=this.conversation,options=this.state?.configOptions||[];
    const value=(id:string)=>options.find(v=>v.id===id)?.currentValue;
    const setting=(v:string|undefined)=>v?{value:v,status:'confirmed' as const,source:'acp_session_config' as const}:geminiUnknownSetting;
    const result:SessionSettings={conversationId:c.id,nativeSessionId:c.nativeId!,engine:'gemini',profile:c.profile,
      executionHostId:null,version:1,revision:new Date().toISOString(),model:setting(value('model')),effort:setting(value('thought_level')),serviceTier:geminiUnknownSetting};
    this.cb.sessionSettings?.(result);
  }
  private mcp(){const server=taskServer(this.cfg,this.conversation);return [{name:'agent_workspace',command:server.command,args:server.args,
    env:Object.entries(server.env||{}).map(([name,value])=>({name,value}))}];}
  private resume(params:unknown){
    if(!this.resumeSupported)throw Error('Gemini: replay-free session/resume capability unavailable');
    return this.call('session/resume',params);
  }
  async start(c:Conversation,p:RuntimeProfile,cb:AgentCallbacks){
    if(this.child||this.closed)throw Error('Gemini: adapter connection cannot be reused');
    if(c.executionHostId||String(c.engine)!=='gemini'||String(p.engine)!=='gemini'||c.profile!==p.id||!this.cfg.gemini)
      throw Error('Gemini: exact local engine/profile/executable required');
    this.conversation=c;this.profile=p;this.cb=cb;
    const launch=geminiProfileLaunchOptions(this.cfg,p);this.permissionMode=launch.mode;
    geminiNativePath(p,c.nativeId||'00000000-0000-0000-0000-000000000000');
    if(c.nativeId)requireGeminiHistory(p,c.nativeId);
    const app=p.geminiAppDataDir||'antigravity-cli';fs.mkdirSync(p.path,{recursive:true});
    const log=path.join(this.cfg.logsPath||this.cfg.runtime,'gemini-'+c.id+'.log');
    this.child=this.io.spawn(this.cfg.gemini,['acp','--stdio','--gemini-dir',p.path,'--app-data-dir',app,'--log-file',log,
      '--disable-telemetry=true','--include-default-customizations=false',
      ...(launch.sandbox?['--sandbox=true']:[]),...launch.addDirs.flatMap(dir=>['--add-dir',dir]),
      ...(launch.mode==='auto'?['--dangerously-skip-permissions']:[])],
      {cwd:c.cwd,env:laneChildEnv(this.cfg,undefined,'gemini',this.laneRunEnv),windowsHide:true,stdio:'pipe'});
    this.lifecycle=trackChildLifecycle(this.child);
    this.drainChild=this.io.register(this.child,this.cfg.python);
    this.child.stdin.on('error',error=>this.fail(error));
    this.child.stdout.on('end',()=>{this.stdoutEnded=true;this.maybeEmitDeferredExit();});
    this.reader=readLines(
      this.child.stdout,
      line=>{
        try{this.received(JSON.parse(line));}
        catch(error){this.fail(error instanceof Error?error:Error(String(error)));}
      },
      error=>this.fail(error),
      32*1024*1024,
    );
    this.child.stderr.on('data',data=>this.safeEvent('process/log',{text:data.toString().slice(-4000)}));
    this.child.on('error',error=>this.fail(error));
    this.child.on('exit',(code,signal)=>{
      this.childExited=true;
      this.exitCodeInfo={code,signal};
      try{this.onChildProcessExit?.(code,signal);}catch{}
      this.maybeEmitDeferredExit();
    });
    try {
      const init=await this.call('initialize',{protocolVersion:1,clientInfo:{name:'cohavero',version:'1'},clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false}});
      if(init?.protocolVersion!==1||init?.agentCapabilities?.loadSession!==true)throw Error('Gemini: required ACP capabilities unavailable');
      this.imageCapability=init.agentCapabilities?.promptCapabilities?.image===true;
      if(init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append!==true)throw Error('Gemini: system instruction channel unavailable');
      const resume=init.agentCapabilities?.sessionCapabilities?.resume;
      this.resumeSupported=!!resume&&typeof resume==='object'&&!Array.isArray(resume);
      const append=this.buildSystemAppend();
      this.loading=true;
      const params={...(c.nativeId?{sessionId:c.nativeId}:{}),cwd:c.cwd,mcpServers:this.mcp(),_meta:{antigravity:{systemPrompt:{append}}}};
      // History stays in the existing native/canonical readers. Attachment must
      // not mix anonymous load replay with a later, independently admitted turn.
      const state=await (c.nativeId?this.resume(params):this.call('session/new',params));
      if(this.failure)throw this.failure;
      if(c.nativeId&&state.sessionId!==c.nativeId)throw Error('Gemini: native identity changed on resume');
      const id=c.nativeId||state.sessionId;geminiNativePath(p,id);
      this.conversation.nativeId=id;this.state=geminiState(state);
      this.deliveredAppend=append;
      this.sessionAttached=true;
      for(const frame of this.beforeBinding)this.received(frame);this.beforeBinding=[];
      this.loading=false;this.settings();
      return {id,path:geminiNativePath(p,id),model:this.state.models?.currentModelId};
    } catch(error){await this.close();throw error;}
  }
  private async configure(){
    if(this.failure)throw this.failure;
    const c=this.conversation;
    const variant=c.geminiModelSelection;
    if(variant){
      if(c.agentLaneBinding)throw Error('Gemini: exact variant requires an explicit matching lane binding');
      const advertised=this.state?.models?.availableModels;
      if(variant.kind!=='cli_variant'||!Array.isArray(advertised)||advertised.length>256||
        advertised.some(v=>!v||typeof v.modelId!=='string')||new Set(advertised.map(v=>v.modelId)).size!==advertised.length||
        !advertised.some(v=>v.modelId===variant.id))throw Error('Gemini: exact CLI variant is not advertised by this session');
      if(this.state?.models?.currentModelId!==variant.id||this.state?.sessionId!==c.nativeId){
        // agy returns {} here. Only subsequent exact-session state is ACK.
        if(!this.resumeSupported)throw Error('Gemini: replay-free session/resume capability unavailable');
        await this.call('session/set_model',{sessionId:c.nativeId,modelId:variant.id});
        const append=this.buildSystemAppend();
        this.loading=true;
        try{
          const state=await this.resume({sessionId:c.nativeId,cwd:c.cwd,mcpServers:this.mcp(),_meta:{antigravity:{systemPrompt:{append}}}});
          if(this.failure)throw this.failure;
          if(state?.sessionId!==c.nativeId||state?.models?.currentModelId!==variant.id)throw Error('Gemini: exact variant selection not acknowledged');
          this.state=geminiState(state);
          this.deliveredAppend=append;
        }finally{this.loading=false;}
      } else {
        const desiredAppend=this.buildSystemAppend();
        if(desiredAppend!==this.deliveredAppend&&this.resumeSupported&&this.sessionAttached&&c.nativeId){
          this.loading=true;
          try{
            const state=await this.resume({sessionId:c.nativeId,cwd:c.cwd,mcpServers:this.mcp(),_meta:{antigravity:{systemPrompt:{append:desiredAppend}}}});
            if(this.failure)throw this.failure;
            if(state?.sessionId!==c.nativeId)throw Error('Gemini: native identity changed on storage context refresh');
            this.state=geminiState(state);
            this.deliveredAppend=desiredAppend;
          }finally{this.loading=false;}
        }
      }
      if(this.state?.models?.currentModelId!==variant.id)throw Error('Gemini: exact variant selection not acknowledged');
      this.settings();return;
    }
    // G164-13: Refresh dynamic per-turn storage context (AI_TASK_WORK / Scratch / TEMP) on the same live ACP process via replay-free session/resume.
    const desiredAppend=this.buildSystemAppend();
    if(desiredAppend!==this.deliveredAppend&&this.resumeSupported&&this.sessionAttached&&c.nativeId){
      this.loading=true;
      try{
        const state=await this.resume({sessionId:c.nativeId,cwd:c.cwd,mcpServers:this.mcp(),_meta:{antigravity:{systemPrompt:{append:desiredAppend}}}});
        if(this.failure)throw this.failure;
        if(state?.sessionId!==c.nativeId)throw Error('Gemini: native identity changed on storage context refresh');
        this.state=geminiState(state);
        this.deliveredAppend=desiredAppend;
      }finally{this.loading=false;}
    }
    for(const [configId,value] of [['model',c.model],['thought_level',c.effort]]){
      const option=this.state?.configOptions.find(v=>v.id===configId);
      if(configId==='thought_level'&&(!option||!value))continue;
      if(!option||!option.options.some(v=>v.value===value))throw Error('Gemini: requested '+configId+' is not in the observed catalog');
      if(option.currentValue!==value)this.state=geminiState(await this.call('session/set_config_option',{sessionId:c.nativeId,configId,value}));
      if(this.state?.configOptions.find(v=>v.id===configId)?.currentValue!==value)throw Error('Gemini: setting not acknowledged');
    }
    this.settings();
  }
  private formatTurnProgress(active:Active):string {
    const parts:string[]=[];
    const cleanThought=active.thoughtText.split(/\n+/).map(s=>s.replace(/^[#>*\-\s]+/,'').trim()).filter(Boolean).at(-1)||'';
    if(cleanThought)parts.push('\u{1f4ad} '+(cleanThought.length>220?cleanThought.slice(0,217)+'\u2026':cleanThought));
    else if(!active.toolOrder.length)parts.push('\u{1f4ad} Thinking through the task...');
    if(active.toolOrder.length){
      const recent=active.toolOrder.slice(-8).map(k=>active.toolLines.get(k)!).filter(Boolean);
      if(active.toolOrder.length>8)parts.push(`_Completed steps: ${active.toolOrder.length}_`);
      parts.push(recent.join('\n'));
    }
    if(active.livenessNote)parts.push(active.livenessNote);
    return parts.join('\n\n');
  }
  private emitTurnProgress(active:Active,force:boolean){
    if(active.progressCompleted)return;
    const now=Date.now();
    if(!force&&active.progressEmitted&&now-active.lastProgressAt<450)return;
    const text=this.formatTurnProgress(active);
    if(!text||text===active.progressText)return;
    active.progressText=text;active.progressEmitted=true;active.lastProgressAt=now;
    const itemId=active.turnId+'-progress',turn=this.turns.at(-1);
    let item=turn?.items.find((x:any)=>x.id===itemId);
    if(turn&&!item){item={type:'agentMessage',id:itemId,text,phase:'commentary',turnProgress:true};turn.items.push(item);}
    else if(item)item.text=text;
    this.safeEvent('item/agentMessage/delta',{threadId:this.conversation.nativeId,turnId:active.turnId,itemId,replaceText:text,turnProgress:true});
  }
  private completeTurnProgress(active:Active){
    if(!active.progressEmitted||active.progressCompleted)return;
    active.progressCompleted=true;
    const itemId=active.turnId+'-progress',text=this.formatTurnProgress(active)||active.progressText;
    active.progressText=text;
    const item=this.turns.at(-1)?.items.find((x:any)=>x.id===itemId);
    if(item){item.text=text;item.completed=true;item.phase='commentary';}
    this.cb.event('item/completed',{threadId:this.conversation.nativeId,turnId:active.turnId,item:{type:'agentMessage',id:itemId,text,phase:'commentary',turnProgress:true}});
  }
  async send(message:Message,attachments:Attachment[]){
    // Q3.1: Pre-try separation of already-submitted same input vs busy other prompt.
    if(this.seenInputs.has(message.id)||this.active?.inputId===message.id){
      throw Error('Gemini: input already submitted (no safe terminal boundary); no replay');
    }
    if(this.active||this.unknown){
      const err=new GeminiTurnNotSubmitted(Error('Gemini: previous prompt has no safe terminal boundary'));
      (err as any).permanentPreSubmitRejection=false;
      throw err;
    }
    const identity=geminiIdentity(this.conversation);
    let prompt:GeminiContent[];
    let ackTimeoutMs:number;
    try {
      if(message.conversationId!==this.conversation.id||!message.id)throw Error('Gemini: foreign input');
      ackTimeoutMs=rpcTimeout(this.cfg.geminiPromptAckTimeoutMs,120000);
      prompt=await geminiPromptContent(message,attachments,this.imageCapability);
      await this.configure();
      if(identity!==geminiIdentity(this.conversation)||this.closed)throw Error('Gemini identity changed before send');
      this.beforeTurn?.({threadId:this.conversation.nativeId!,clientUserMessageId:message.id,model:this.conversation.model});
      if(identity!==geminiIdentity(this.conversation)||this.closed||this.failed)throw Error('Gemini binding changed at admission');
      if(this.seenInputs.has(message.id)||(this.active as Active|undefined)?.inputId===message.id)throw Error('Gemini: input already submitted (no safe terminal boundary); no replay');
      if(this.active||this.unknown)throw Error('Gemini: previous prompt has no safe terminal boundary');
    } catch(error){
      if(this.seenInputs.has(message.id)||(this.active as Active|undefined)?.inputId===message.id){
        throw error instanceof Error?error:Error(String(error));
      }
      throw new GeminiTurnNotSubmitted(error);
    }
    // Q3.1: Post-try re-check outside GeminiTurnNotSubmitted-catch (after all pre-submit awaits).
    if(this.seenInputs.has(message.id)||(this.active as Active|undefined)?.inputId===message.id){
      throw Error('Gemini: input already submitted (no safe terminal boundary); no replay');
    }
    if(this.active||this.unknown){
      const err=new GeminiTurnNotSubmitted(Error('Gemini: previous prompt has no safe terminal boundary'));
      (err as any).permanentPreSubmitRejection=false;
      throw err;
    }
    const text=message.text;
    const promptText=prompt.find((v):v is {type:'text';text:string}=>v.type==='text')?.text??'';
    this.turnId='gemini-'+message.id;
    // System context goes through the advertised native channel, never user text.
    let end!:()=>void;const done=new Promise<void>(resolve=>{end=resolve;});
    return new Promise<string>((resolve,reject)=>{
      const active:Active={inputId:message.id,turnId:this.turnId,text:promptText,imageEchoes:prompt.filter(v=>v.type==='image').map(v=>geminiImageIdentity(v)!),
        startedAtMs:Date.now(),livenessBaseline:null,livenessHeartbeatCount:0,livenessNote:'',silenceProbeGen:0,
        thoughtText:'',toolOrder:[],toolLines:new Map(),openTools:new Set(),backgroundTasks:new Set(),toolMeta:new Map(),progressText:'',progressEmitted:false,progressCompleted:false,lastProgressAt:0,messageSeq:0,
        rpcId:this.next+1,sessionId:this.conversation.nativeId!,connectionId:this.connectionId,acknowledged:false,ackTimedOut:false,echoSeen:false,cancelSent:false,resolve,reject,done,end};
      this.active=active;
      this.seenInputs.add(message.id);
      this.turns.push({id:this.turnId,status:'inProgress',items:[{type:'userMessage',id:message.id,clientId:message.id,content:[{type:'input_text',text}]}]});
      this.cb.settingsTurnStarting?.({conversationId:this.conversation.id,nativeSessionId:this.conversation.nativeId!,engine:'gemini',profile:this.profile.id,executionHostId:null},message.id);
      active.timer=setTimeout(()=>{
        if(this.active===active&&!active.acknowledged){
          active.ackTimedOut=true;
          this.unknown=true;
          this.safeEvent('gemini/prompt_ack_timeout',{sessionId:active.sessionId,inputId:active.inputId,rpcId:active.rpcId,timeoutMs:ackTimeoutMs});
          reject(Error('Gemini input acceptance unknown; no replay'));
        }
      },ackTimeoutMs);
      this.call('session/prompt',{sessionId:this.conversation.nativeId,prompt},0).then(result=>{
        clearTimeout(active.timer);
        this.clearSilenceWatchdog(active);
        const stillCurrent=()=>this.active===active&&!this.failed&&!this.closed&&!this.unknown;
        if(this.active!==active)return;
        const reason=result?.stopReason;
        if(this.failed||this.closed||this.unknown)throw this.failure||Error(active.ackTimedOut?'Gemini: terminal response arrived after ack timeout; outcome unknown':'Gemini: terminal after uncertain transport');
        if(active.responseObservation?.rpcId!==active.rpcId||active.responseObservation.connectionId!==active.connectionId||
          !['end_turn','cancelled','max_tokens','max_turn_requests','refusal'].includes(reason))throw Error('Gemini terminal response lacks exact RPC or known stop reason');
        this.observePrompt(active,'acp_prompt_response',true);
        const status=reason==='end_turn'?'completed':reason==='cancelled'?'interrupted':'failed';

        // Q3.5: Persist rawFrameEvent + gemini/result (up to 5 idempotent SQLITE_BUSY retries)
        // STRICTLY BEFORE mutating this.unknown / turnEntry.status / item/completed / turn/completed.
        // Fast path stays synchronous so no extra microtask delays normal settlement.
        const persistSteps:Array<{method:string;payload:unknown}>=[];
        if(active.rawResponseFrame){
          persistSteps.push({method:'gemini/acp',payload:active.rawResponseFrame});
        }
        persistSteps.push({
          method:'gemini/result',
          payload:{
            inputId:message.id,
            sessionId:this.conversation.nativeId,
            turnId:active.turnId,
            nativeTurnId:null,
            sourceOccurrence:active.responseObservation,
            payload:result,
          },
        });
        const isBusyError=(err:any)=>{
          const msg=String(err?.message||err||'');
          return /database is locked|SQLITE_BUSY/i.test(msg)||err?.code==='SQLITE_BUSY';
        };
        const finalizeTurn=()=>{
          // Post-delay synchronous stillCurrent check BEFORE any state mutation or publication.
          if(!stillCurrent()){
            throw this.failure||Error('Gemini transport failed during terminal result persistence; outcome unknown');
          }
          const turnEntry=this.turns.at(-1);
          const nonEmptyFinalItems=turnEntry.items.filter(
            (v:any)=>v.type==='agentMessage'&&!v.turnProgress&&!v.completed&&typeof v.text==='string'&&v.text.trim().length>0,
          );
          const emptyFinalResponse=status==='completed'&&nonEmptyFinalItems.length===0;

          this.unknown=false;
          turnEntry.status=status;
          this.completeTurnProgress(active);
          for(const item of nonEmptyFinalItems){
            item.completed=true;
            this.cb.event('item/completed',{
              threadId:this.conversation.nativeId,
              turnId:active.turnId,
              item:{...item,phase:status==='completed'?'final_answer':'commentary'},
            });
          }
          this.cb.event('turn/completed',{
            threadId:this.conversation.nativeId,
            inputId:active.inputId,
            turn:{
              id:active.turnId,
              status,
              ...(emptyFinalResponse?{emptyFinalResponse:true}:{}),
            },
            usage:result.usage,
          });
          this.active=undefined;this.turnId='';active.end();
        };
        for(let i=0;i<persistSteps.length;i++){
          if(!stillCurrent()){
            throw this.failure||Error('Gemini transport became uncertain before persisting terminal observation');
          }
          try{
            this.cb.event(persistSteps[i].method,persistSteps[i].payload);
          }catch(err:any){
            if(!isBusyError(err))throw err;
            return (async ()=>{
              const maxAttempts=5;
              for(let s=i;s<persistSteps.length;s++){
                const startAttempt=s===i?2:1;
                for(let attempt=startAttempt;attempt<=maxAttempts;attempt++){
                  if(attempt>1)await new Promise(r=>setTimeout(r,40*(attempt-1)));
                  if(!stillCurrent()){
                    throw this.failure||Error('Gemini transport failed during terminal result persistence; outcome unknown');
                  }
                  try{
                    this.cb.event(persistSteps[s].method,persistSteps[s].payload);
                    break;
                  }catch(retryErr:any){
                    if(!isBusyError(retryErr)||attempt>=maxAttempts)throw retryErr;
                  }
                }
              }
              finalizeTurn();
            })();
          }
        }
        finalizeTurn();
      }).catch(error=>{
        this.unknown=true;
        this.clearSilenceWatchdog(active);
        if(this.closed){active.reject(error);active.end();return;}
        if(!this.failed){this.fail(Error('Gemini prompt outcome unknown: '+error.message));return;}
        active.reject(error);active.end();
      });
    });
  }
  async interrupt(expectedTurnId?:string){
    const active=this.active;if(!active)return;
    // Q3.6 / R10-P1-04: Targeted interrupt checks active.turnId === expectedTurnId BEFORE any mutation or cancel.
    if(expectedTurnId!==undefined){
      if(typeof expectedTurnId!=='string'||expectedTurnId.length===0||active.turnId!==expectedTurnId){
        return;
      }
    }
    if(!active.cancelSent){
      active.cancelSent=true;
      this.clearSilenceWatchdog(active);
      for(const cancel of [...this.questions.values()])cancel();
      this.write({jsonrpc:'2.0',method:'session/cancel',params:{sessionId:this.conversation.nativeId}});
    }
    await Promise.race([active.done,new Promise<void>((_,reject)=>{const timer=setTimeout(()=>reject(Error('Gemini cancellation unconfirmed; no replay')),10000);active.done.finally(()=>clearTimeout(timer));})]);
    if(this.unknown)throw Error('Gemini cancellation outcome unknown');
  }
  async read(options?:{
    uncertainMessages?:Message[];
    attachmentsByMessageId?:ReadonlyMap<string,readonly Attachment[]>;
  }){
    let turns=this.turns;
    let transcriptFallback:ReturnType<typeof readGeminiTranscriptTurns>|undefined;
    const requested=options?.uncertainMessages;
    if(requested?.length&&this.conversation?.nativeId&&this.profile&&!this.conversation.executionHostId){
      const missing=requested.filter(m=>!findMessageTurn({turns},m.id));
      if(missing.length){
        transcriptFallback=readGeminiTranscriptTurns(this.profile,this.conversation.nativeId,missing,{
          currentExecution:this.conversation.currentExecution,
          profileBinding:this.conversation.profileBinding,
          attachmentsByMessageId:options?.attachmentsByMessageId,
        });
        if(transcriptFallback.turns.length){
          turns=[...turns,...transcriptFallback.turns];
        }
      }
    }
    return {
      thread:{id:this.conversation.nativeId,turns},
      nativeReplay:{sessionId:this.conversation.nativeId,source:'acp_replay_free_attach',requested:false,turnIdentity:'unknown',items:this.replay},
      ...(transcriptFallback?{transcriptFallback:{file:transcriptFallback.file,matchedCount:transcriptFallback.turns.length,reason:transcriptFallback.reason}}:{}),
    };
  }
  catalog(){return {engine:'gemini' as const,source:'acp_session_state' as const,sessionId:this.conversation.nativeId,profileBinding:this.conversation.profileBinding,
    settings:this.state?structuredClone(this.state):null,effectiveModel:null,effectiveEffort:null};}
  async quiescent(){return this.active||this.unknown||this.failed?false:await this.read();}
  async close(){
    if(this.closed)return;
    this.closing=true;
    if(this.active)this.clearSilenceWatchdog(this.active);
    try{if(!this.failed&&this.active)await this.interrupt();if(!this.failed&&this.sessionAttached&&this.conversation.nativeId&&this.child?.exitCode===null)await this.call('session/close',{sessionId:this.conversation.nativeId},5000);}catch(error){this.unknown=!!this.active;}
    this.closed=true;
    if(this.exitDrainTimer){clearTimeout(this.exitDrainTimer);this.exitDrainTimer=undefined;}
    if(this.active){clearTimeout(this.active.timer);this.clearSilenceWatchdog(this.active);}
    this.reader?.close();
    try{this.child?.stdin.end();}catch{}
    for(const item of this.pending.values()){clearTimeout(item.timer);item.reject(Error('Gemini adapter closed'));}this.pending.clear();
    if(this.child&&this.lifecycle){
      if(this.lifecycle.state!=='exited'&&this.lifecycle.state!=='spawn_failed'){
        try{
          await waitProcessGone(this.lifecycle,3000);
        }catch{
          await killProcessTree(this.child);
          await waitProcessGone(this.lifecycle,3000);
        }
      }
    }else if(this.child?.exitCode===null){
      const child=this.child;
      await new Promise<void>(resolve=>{
        let settled=false;
        const done=()=>{if(settled)return;settled=true;clearTimeout(timer);child.off?.('exit',done);resolve();};
        const timer=setTimeout(()=>{void killProcessTree(child).finally(done);},3000);
        timer.unref?.();
        child.once('exit',done);
      });
    }
  }
}
