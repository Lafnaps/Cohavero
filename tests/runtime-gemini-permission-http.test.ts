import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {CanonicalMessageStore} from '../src/harness-workflow/canonical-store.ts';
import {observeCurrentSession} from '../src/current-session.ts';
import {projectCurrentPolicy} from '../src/current-session.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';

test('actual manager GET permission: local Gemini send supported; Stop/unknown/active/remote guarded; Codex/Claude unchanged',{timeout:20000},async()=>{
  assert.ok(process.env.AW_TEST_ROOT);const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'permission-'));
  const listener=net.createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));
  const port=(listener.address() as net.AddressInfo).port;await new Promise<void>(r=>listener.close(()=>r()));
  const cfg:any={testMode:false,manualMode:true,automaticIntervention:false,engineUpdatesEnabled:false,backupScheduleEnabled:false,
    dispatcherEnabled:false,node:process.execPath,gemini:process.execPath,codex:'NO-NATIVE',claude:'NO-NATIVE',powershell:'NO-PWSh',python:'NO-PYTHON',managerPort:port,port:0,host:'127.0.0.1'};
  for(const key of ['runtime','work','cache','projects','userRoot','kit','assets','engineRoot']){cfg[key]=path.join(root,key);fs.mkdirSync(cfg[key]);}
  const profileRoot=path.join(root,'profile');fs.mkdirSync(profileRoot);
  cfg.geminiProfiles=[{id:'.gemini-private',path:profileRoot,appDataDir:'antigravity-cli',model:'gemini-4-carbon',effort:'low'}];
  fs.writeFileSync(path.join(root,'config.json'),JSON.stringify(cfg));
  const file=path.join(cfg.runtime,'workspace.sqlite'),store=new Store(file,{namespace:'workspace:permission-private'}),project=randomUUID();
  new HistoryRepository(store.db).project({projectId:project,name:'Private',description:'',manifestRevision:'1',manifestSource:'fixture',manifestSourceHash:null});
  const chats=new Map<string,string>();
  for(const kind of ['gemini','codex','claude','Stop','unknown','active','remote']){
    const engine=['codex','claude'].includes(kind)?kind:'gemini';
    const c=store.create({project,entity:'',engine:engine as 'gemini',profile:engine==='gemini'?'.gemini-private':'.'+engine,
      cwd:root,nativeId:randomUUID(),status:kind==='Stop'?'paused_by_owner':kind==='unknown'?'reconciling':kind==='active'?'running':'idle',autoContinue:false,
      ...(kind==='remote'?{executionHostId:'unavailable-remote'}:{})});
    if(kind==='active'){const m=store.enqueue(c.id,randomUUID(),'accepted private input',[]).message;store.patchMessage(m.id,{status:'accepted'});}
    if(kind==='unknown'){const m=store.enqueue(c.id,randomUUID(),'unconfirmed private input',[]).message;store.patchMessage(m.id,{status:'sending'});}
    chats.set(kind,c.id);
  }
  store.close();
  const attempts=path.join(root,'unexpected-process.txt'),preload=path.join(root,'forbid-native.mjs');
  fs.writeFileSync(preload,`import cp from 'node:child_process';import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
for(const name of ['spawn','execFile','exec','execFileSync','spawnSync'])cp[name]=()=>{fs.appendFileSync(${JSON.stringify(attempts)},name+'\\n');throw Error('Private native/process IO forbidden');};syncBuiltinESMExports();`);
  const env={...process.env,AW_ROOT:root,AW_CONFIG:path.join(root,'config.json'),TEMP:cfg.cache,TMP:cfg.cache,TSX_DISABLE_CACHE:'1'};
  for(const key of Object.keys(env))if(/^(OPENAI|ANTHROPIC|AZURE_OPENAI|CODEX_|CLAUDE_|GEMINI_|GOOGLE_|RUN_KIT)/.test(key))delete env[key as keyof typeof env];
  let log='';const child=spawn(process.execPath,['--import','tsx','--import',pathToFileURL(preload).href,'src/manager.ts'],{cwd:process.cwd(),env,windowsHide:true,stdio:'pipe'});
  child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
  try {
    const until=Date.now()+10000;while(!log.includes('"service":"manager"')){if(child.exitCode!==null||Date.now()>until)throw Error(log);await new Promise(r=>setTimeout(r,25));}
    const facts:Record<string,any>={};
    for(const [kind,id] of chats){
      const r=await fetch(`http://127.0.0.1:${port}/api/conversations/${id}/permission`);assert.equal(r.status,200);
      const v=await r.json() as any;assert.equal(v.currentSession.identity.conversationId,id);facts[kind]=v.currentSession;
    }
    if(process.env.G62_PERMISSION_REPORT)fs.writeFileSync(process.env.G62_PERMISSION_REPORT,JSON.stringify(facts,null,2));
    for(const kind of ['gemini','codex','claude']){assert.equal(facts[kind].capabilities.send.status,'supported',kind);assert.equal(facts[kind].capabilities.send.allowed,true,kind);}
    for(const kind of ['Stop','unknown','active','remote'])assert.notEqual(facts[kind].capabilities.send.allowed,true,kind);
    assert.equal(facts.gemini.capabilities.steer.status,'unsupported');assert.equal(facts.gemini.capabilities.transfer.allowed,false);
    assert.equal(fs.existsSync(attempts),false,'GET never starts any adapter/bridge');
  } finally {
    child.kill();if(child.exitCode===null)await new Promise<void>(r=>child.once('exit',()=>r()));
    fs.rmSync(root,{recursive:true,force:true});assert.equal(fs.existsSync(root),false);
  }
});

test('Gemini saved identity, external RUN and unsupported adapter remain observations, not grants',()=>{
  const c:any={id:'chat',project:'project',entity:'Lane',entityId:'entity',engine:'gemini',profile:'.gemini-private',nativeId:'native',status:'idle',autoContinue:false};
  const spec:any={id:'entity',project:'project',entity:'Lane',lastEngine:'gemini',engines:{gemini:{profile:c.profile,sessionId:c.nativeId}}};
  const observe=(extra:any={})=>observeCurrentSession({spec,conversation:c,active:null,managed:false,observedAt:new Date().toISOString(),localHostId:'private',
    policy:projectCurrentPolicy(c,eligibilityDecision('READY')),allowed:{send:true,resume:true,interrupt:true},...extra});
  const saved=observe({conversation:undefined});assert.equal(saved.identity.profile,c.profile);assert.equal(saved.identity.nativeSessionId,c.nativeId);assert.notEqual(saved.capabilities.send.allowed,true);
  for(const extra of [
    {active:{engine:'gemini',profile:c.profile,sessionId:c.nativeId,runId:'external',pid:1}},
    {discoveryError:'writer unknown'},
    {conversation:{...c,engine:'unsupported'}},
  ]){const v=observe(extra);assert.notEqual(v.capabilities.send.allowed,true);}
  const valid=observe();assert.equal(valid.capabilities.send.allowed,true);
});
