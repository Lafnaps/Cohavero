import fs from 'node:fs';
import path from 'node:path';
import {parentPort,workerData as cfg} from 'node:worker_threads';
import {Session} from 'node:inspector';
const heartbeat=new BigInt64Array(cfg.shared,0,1),queue=new Int32Array(cfg.shared,8,4);
const now=()=>Number(process.hrtime.bigint()/1000000n),role=cfg.role==='web'?'web':'manager';
const limit=Math.max(4096,Math.min(2*1024*1024,cfg.maxFileBytes||2*1024*1024));
const directory=path.resolve(cfg.directory),base=path.join(directory,role+'.jsonl'),previous=path.join(directory,role+'.1.jsonl');
const retention=Math.max(1000,Math.min(7*86400000,cfg.retentionMs||7*86400000));
let bytes=0,ioFailed=false,stopping=false,profiler,profileBusy=false,profileIndex=0,lastProfile,stall=false,stallStart=0,lastGap=0;
const phases=new Map();let reportedDrops=0;
const ownedFiles=[base,previous,path.join(directory,role+'-profile-0.json'),path.join(directory,role+'-profile-1.json')];
let retentionChecked=0;
function retain(){retentionChecked=now();for(const file of ownedFiles)try{const stat=fs.statSync(file);if(Date.now()-stat.mtimeMs>retention||stat.size>limit){fs.unlinkSync(file);if(file===base)bytes=0;}}catch{}}
function log(value){if(ioFailed)return;try{const line=JSON.stringify({utc:new Date().toISOString(),monoMs:now(),role,pid:cfg.pid,...value})+'\n';if(Buffer.byteLength(line)>4096)return;
  if(bytes+Buffer.byteLength(line)>limit){if(fs.existsSync(previous))fs.unlinkSync(previous);if(fs.existsSync(base))fs.renameSync(base,previous);bytes=0;}
  fs.appendFileSync(base,line,{encoding:'utf8',mode:0o600});bytes+=Buffer.byteLength(line);
}catch{ioFailed=true;parentPort.postMessage({kind:'disabled',reason:'io_failure'});void stop();}}
function safeFrame(frame){const raw=String(frame.url||'').replaceAll('\\','/'),root=cfg.sourceRoot.replaceAll('\\','/');let url='<external>',name='<external>';
  const local=raw.toLowerCase().indexOf(root.toLowerCase()+'/');
  if(local>=0){url=raw.slice(local+root.length+1).split(/[?#]/)[0].slice(0,220);name=/^[\w$ .<>()[\]-]{0,160}$/.test(frame.functionName||'')?frame.functionName:'<redacted>';}
  else if(raw.startsWith('node:')||!raw){url=raw.startsWith('node:')?raw.slice(0,160):'';name=/^[\w$ .<>()[\]-]{0,160}$/.test(frame.functionName||'')?frame.functionName:'<redacted>';}
  return {functionName:name,url,lineNumber:frame.lineNumber,columnNumber:frame.columnNumber};
}
function cleanProfile(profile,requested,completed){
  // Keep every retained sample's original time. Missing nodes and the capped
  // tail get explicit unknown samples, never the next real frame's CPU weight.
  const nodes=profile.nodes.slice(0,2047),ids=new Set(nodes.map(n=>n.id)),samples=[],deltas=[];
  const unknownId=Math.max(0,...ids)+1;let unattributedSamples=0,omittedSamples=0,tailDelta=0;
  for(let i=0;i<(profile.samples?.length||0);i++){
    const delta=Math.max(0,Number(profile.timeDeltas?.[i])||0);
    if(i>=19999){tailDelta+=delta;omittedSamples++;continue;}
    const known=ids.has(profile.samples[i]);samples.push(known?profile.samples[i]:unknownId);deltas.push(delta);if(!known)unattributedSamples++;
  }
  if(omittedSamples){samples.push(unknownId);deltas.push(tailDelta);unattributedSamples+=omittedSamples;}
  const cleaned=nodes.map(n=>({id:n.id,callFrame:safeFrame(n.callFrame),hitCount:n.hitCount,children:n.children?.filter(i=>ids.has(i))}));
  if(unattributedSamples){cleaned.push({id:unknownId,callFrame:{functionName:'(unattributed: truncated)',url:'',lineNumber:-1,columnNumber:-1},hitCount:unattributedSamples});if(cleaned[0])cleaned[0].children=[...(cleaned[0].children||[]),unknownId];}
  return {schemaVersion:1,evidence:'sampled_cpu_profile',samplingIntervalUs:Math.max(1000,cfg.samplingIntervalUs||10000),requestedMonoMs:requested,completedMonoMs:completed,
    nativeLimit:'Native symbol stack unavailable; samples may show the JavaScript caller/native bridge or (program). Delayed inspector replies do not imply a callback stack is the blocker.',
    profile:{startTime:profile.startTime,endTime:profile.endTime,nodes:cleaned,samples,timeDeltas:deltas},
    truncated:profile.nodes.length>nodes.length||!!omittedSamples,unattributedSamples,omittedSamples,timeCoverage:'explicit_unknown_samples'};
}
function saveProfile(value){if(!value||ioFailed)return;try{const body=JSON.stringify(value);if(Buffer.byteLength(body)>limit){log({kind:'profile_dropped',reason:'output_limit'});return;}
  const file=path.join(directory,role+'-profile-'+profileIndex+'.json');profileIndex=(profileIndex+1)%2;fs.writeFileSync(file,body,{mode:0o600});log({kind:'profile_saved',file:path.basename(file),samples:value.profile.samples.length,truncated:value.truncated});
}catch{ioFailed=true;parentPort.postMessage({kind:'disabled',reason:'io_failure'});void stop();}}
const post=(method,params={})=>new Promise((resolve,reject)=>profiler.post(method,params,(e,r)=>e?reject(e):resolve(r)));
async function rotate(final=false){if(profileBusy||!profiler)return;profileBusy=true;const requested=now(),preserve=stall||lastGap>=Math.max(250,cfg.stallMs||1000);try{const {profile}=await post('Profiler.stop');const value=cleanProfile(profile,requested,now());if(preserve||stall)saveProfile(value);lastProfile=value;if(!final&&!stopping)await post('Profiler.start');}catch{log({kind:'profiler_unavailable',reason:'protocol_failure'});parentPort.postMessage({kind:'cpu_unavailable'});try{profiler.disconnect();}catch{}profiler=undefined;}finally{profileBusy=false;}}
const watchdog=setInterval(()=>{const gap=now()-Number(Atomics.load(heartbeat,0));lastGap=gap;
  if(now()-retentionChecked>=60000)retain();
  if(gap>=Math.max(250,cfg.stallMs||1000)&&!stall){stall=true;stallStart=now()-gap;log({kind:'stall_detected',gapMs:gap,phaseCoverage:Atomics.load(queue,1)?'incomplete_dropped_events':'observed',activePhases:[...phases.values()].slice(-12)});saveProfile(lastProfile);}
  if(stall&&gap<250){log({kind:'stall_recovered',durationMs:now()-stallStart});void rotate();stall=false;}
  const dropped=Atomics.load(queue,1);if(dropped!==reportedDrops){log({kind:'queue_dropped',count:dropped-reportedDrops,total:dropped});reportedDrops=dropped;}
},100);
let rotation;
parentPort.on('message',message=>{if(message?.kind==='event'){
  Atomics.sub(queue,0,1);const event=message.value;
  if(event.kind==='phase_begin'){if(phases.size>=256)phases.delete(phases.keys().next().value);phases.set(event.spanId,{name:event.name,traceId:event.traceId,spanId:event.spanId,monoMs:event.monoMs});}
  if(event.kind==='phase_end')phases.delete(event.spanId);log(event);
}else if(message?.kind==='stop'){void stop();}});
async function stop(){if(stopping)return;stopping=true;clearInterval(watchdog);clearInterval(rotation);await rotate(true);try{profiler?.disconnect();}catch{}log({kind:'diagnostics_stopped'});parentPort.close();}
try{
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  retain();
  try{bytes=fs.statSync(base).size;}catch{}
  log({kind:'diagnostics_started',queueLimit:cfg.queueLimit||256,segmentMs:cfg.segmentMs||5000,profilerAllowed:cfg.profilerAllowed,profileRetentionFiles:2,logRetentionFiles:2,fileBytes:limit});
  if(cfg.profilerAllowed){profiler=new Session();profiler.connectToMainThread();await post('Profiler.enable');await post('Profiler.setSamplingInterval',{interval:Math.max(1000,cfg.samplingIntervalUs||10000)});await post('Profiler.start');rotation=setInterval(()=>void rotate(),Math.max(500,cfg.segmentMs||5000));}
  else log({kind:'profiler_unavailable',reason:'existing_inspector'});
  log({kind:'diagnostics_ready',cpuSampling:!!profiler});parentPort.postMessage({kind:'ready',cpuSampling:!!profiler});
}catch{log({kind:'diagnostics_unavailable',reason:'startup_failure'});parentPort.postMessage({kind:'disabled'});await stop();}
