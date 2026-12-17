import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {GeminiAgent,GeminiTurnNotSubmitted} from '../src/gemini.ts';
import {geminiState,geminiNativePath} from '../src/gemini-protocol.ts';
import {configuredGeminiProfiles,profileCanAttempt} from '../src/gemini-profiles.ts';
import type {Conversation,Profile} from '../src/types.ts';

// Actual captured handshake/config/cancel/usage shapes. Transport/service effects
// are private synthetic; end_turn and permission branches are spec-shaped only.
const fixture=JSON.parse(fs.readFileSync(new URL('./fixtures/gemini-acp-1.5.9.json',import.meta.url),'utf8'));
const sessionMetadata=JSON.parse(fs.readFileSync(new URL('./fixtures/gemini-session-metadata-8066.json',import.meta.url),'utf8').replace(/^\uFEFF/,''));
const variantMetadata=JSON.parse(fs.readFileSync(new URL('./fixtures/gemini-cli-variant-1.5.9.json',import.meta.url),'utf8').replace(/^\uFEFF/,''));
const peer=String.raw`
import readline from 'node:readline';import fs from 'node:fs';
const fixture=JSON.parse(fs.readFileSync(process.env.PRIVATE_FIXTURE,'utf8'));
const metadata=JSON.parse(process.env.PRIVATE_METADATA);
const variantMetadata=JSON.parse(process.env.PRIVATE_VARIANT_METADATA);let selected=false;
const mode=process.env.PRIVATE_MODE,sessionId=process.env.PRIVATE_SESSION;
const output=v=>process.stdout.write(JSON.stringify(v)+'\n');
const response=(id,result)=>output({jsonrpc:'2.0',id,result});
let prompt;
const update=value=>output({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:value}});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);fs.appendFileSync(process.env.PRIVATE_CALLS,JSON.stringify(m)+'\n');
 if(m.method==='initialize')return response(m.id,fixture.initialize);
 if(m.method==='session/new'||m.method==='session/load'||m.method==='session/resume'){
   if(m.params.mcpServers?.[0]?.name!=='agent_workspace')throw Error('missing scoped MCP');
   if(typeof m.params._meta?.antigravity?.systemPrompt?.append!=='string')throw Error('missing native instruction channel');
   if(m.method==='session/load')for(const u of fixture.replay)update(u);
   const state=selected&&mode!=='variant-bad-ack'?variantMetadata.loaded:fixture.session;
   response(m.id,{...state,sessionId:mode==='variant-foreign-ack'&&selected?'foreign':sessionId});
   if(mode==='session-metadata')for(const value of metadata.beforePrompt)update(value);
   return;
 }
 if(m.method==='session/set_model'){selected=true;return response(m.id,variantMetadata.setModel);}
 if(m.method==='session/set_config_option'){response(m.id,fixture.settings);if(mode==='session-metadata')update(metadata.afterConfig);return;}
 if(m.method==='session/close')return response(m.id,{});
 if(m.method==='session/prompt'){
   prompt=m;
   if(mode==='eof'){process.exit(0);return;}
   if(mode==='foreign'){output({jsonrpc:'2.0',method:'session/update',params:{sessionId:'foreign',update:{sessionUpdate:'user_message_chunk'}}});return;}
   if(mode==='session-metadata')update(metadata.afterPrompt);
   if(mode==='session-info-before-echo'){
     update({sessionUpdate:'session_info_update',title:'Read Marker File Contents'});
     setTimeout(()=>{
       update({sessionUpdate:'user_message_chunk',content:{type:'text',text:m.params.prompt[0].text}});
       update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'private marker'}});
       response(m.id,{...fixture.cancelled,stopReason:'end_turn'});
     },100);return;
   }
   if(mode.startsWith('before-echo:')){update({sessionUpdate:mode.slice('before-echo:'.length),content:{type:'text',text:'bound output'},toolCallId:'bound-tool'});response(m.id,{...fixture.cancelled,stopReason:'end_turn'});return;}
   update({sessionUpdate:'user_message_chunk',content:{type:'text',text:m.params.prompt[0].text}});
   update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'COHAVERO_'}});
   if(mode==='permission')output({jsonrpc:'2.0',id:'private-permission',method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'private-tool',title:'Private'},options:[{optionId:'allow_once',kind:'allow_once',name:'Allow once'},{optionId:'reject_once',kind:'reject_once',name:'Reject'}]}});
   if(mode==='finish'||mode==='session-metadata'||mode==='variant')setTimeout(()=>response(m.id,{...fixture.cancelled,stopReason:'end_turn'}),20);
   return;
 }
 if(m.method==='session/cancel'&&prompt){response(prompt.id,fixture.cancelled);prompt=undefined;}
});`;
function setup(t:{after:(fn:()=>Promise<void>)=>void},mode:string,existing=false){
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT||os.tmpdir(),'gemini-adapter-'));
  const profilePath=path.join(root,'profile');fs.mkdirSync(profilePath);const sessionId=randomUUID(),id=randomUUID();
  if(existing){const file=geminiNativePath({path:profilePath},sessionId);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'private fixture');}
  const cfg={gemini:'private-transport',runtime:root,work:root,cache:root,node:process.execPath,python:'private',managerPort:1} as never;
  const conversation={id,engine:'gemini',profile:'.gemini-private',cwd:root,nativeId:existing?sessionId:null,model:'gemini-4-carbon',effort:'low',bootstrap:'',entity:'',autoContinue:false} as unknown as Conversation;
  const profile={id:conversation.profile,engine:'gemini',path:profilePath} as unknown as Profile;
  const calls=path.join(root,'calls.jsonl'),fixturePath=path.join(root,'fixture.json');fs.writeFileSync(fixturePath,JSON.stringify(fixture));
  const events:Array<[string,any]>=[],questions:any[]=[],exits:string[]=[];
  const agent=new GeminiAgent(cfg,{spawn:((_exe:any,_args:any,options:any)=>spawn(process.execPath,['--input-type=module','-e',peer],{
    ...options,env:{...options.env,PRIVATE_MODE:mode,PRIVATE_SESSION:sessionId,PRIVATE_CALLS:calls,PRIVATE_FIXTURE:fixturePath,PRIVATE_METADATA:JSON.stringify(sessionMetadata),PRIVATE_VARIANT_METADATA:JSON.stringify(variantMetadata)}})) as typeof spawn,
    register:((child:any)=>({child,ready:Promise.resolve()})) as never});
  t.after(()=>agent.close());
  const callbacks={event:(method:string,params:any)=>events.push([method,params]),request:(...values:any[])=>questions.push(values),exit:(reason:string)=>exits.push(reason)};
  const input=()=>({id:randomUUID(),conversationId:id,text:'private request',attachments:[]}) as never;
  const readCalls=()=>fs.existsSync(calls)?fs.readFileSync(calls,'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x)):[];
  return {agent,conversation,profile,callbacks,input,events,questions,exits,readCalls,sessionId};
}
const settle=async(predicate:()=>boolean)=>{const until=Date.now()+2000;while(!predicate()&&Date.now()<until)await new Promise(r=>setTimeout(r,10));assert.ok(predicate());};

test('exact CLI variant uses captured set_model plus exact resume ACK before one prompt; legacy effort never overrides preset',async t=>{
 const f=setup(t,'variant');f.conversation.geminiModelSelection={kind:'cli_variant',id:'gemini-4-carbon-high'};
 await f.agent.start(f.conversation,f.profile,f.callbacks);await f.agent.send(f.input(),[]);
 await settle(()=>f.events.some(([m])=>m==='turn/completed'));
 const methods=f.readCalls().map(x=>x.method);assert.deepEqual(methods,['initialize','session/new','session/set_model','session/resume','session/prompt']);
 assert.equal(f.agent.catalog().settings?.models?.currentModelId,'gemini-4-carbon-high');
 assert.equal(f.agent.catalog().settings?.configOptions.find(o=>o.id==='thought_level')?.currentValue,'high');
 assert.equal(f.conversation.effort,'low','legacy preference is retained, not applied over the exact preset');
 assert.equal(f.agent.catalog().effectiveEffort,null);
});
for(const mode of ['variant-bad-ack','variant-foreign-ack'])test('empty set_model ACK never permits prompt without exact native readback: '+mode,async t=>{
 const f=setup(t,mode);f.conversation.geminiModelSelection={kind:'cli_variant',id:'gemini-4-carbon-high'};
 await f.agent.start(f.conversation,f.profile,f.callbacks);await assert.rejects(f.agent.send(f.input(),[]),GeminiTurnNotSubmitted);
 assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,0);
});
test('unsupported variant and a Stop admission refusal never submit prompt',async t=>{
 const f=setup(t,'variant');await f.agent.start(f.conversation,f.profile,f.callbacks);
 f.conversation.geminiModelSelection={kind:'cli_variant',id:'guessed-variant'};await assert.rejects(f.agent.send(f.input(),[]),GeminiTurnNotSubmitted);
 assert.equal(f.readCalls().filter(x=>x.method==='session/set_model').length,0);
 f.conversation.geminiModelSelection={kind:'cli_variant',id:'gemini-4-carbon-high'};f.agent.beforeTurn=()=>{throw Error('Stop');};
 await assert.rejects(f.agent.send(f.input(),[]),GeminiTurnNotSubmitted);assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,0);
 f.agent.beforeTurn=()=>{f.conversation.geminiModelSelection={kind:'cli_variant',id:'gemini-4-carbon-low'};};
 await assert.rejects(f.agent.send(f.input(),[]),GeminiTurnNotSubmitted);assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,0);
 f.conversation.agentLaneBinding={version:1} as any;f.agent.beforeTurn=undefined;
 await assert.rejects(f.agent.send(f.input(),[]),GeminiTurnNotSubmitted);assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,0);
});

test('recorded session metadata sequence before exact echo is retained without creating a turn',async t=>{
 const f=setup(t,'session-metadata');await f.agent.start(f.conversation,f.profile,f.callbacks);
 assert.equal(f.events.filter(([m])=>m==='turn/started').length,0);
 const input=f.input();assert.equal(await f.agent.send(input,[]),'gemini-'+(input as any).id);
 await settle(()=>f.events.some(([m])=>m==='turn/completed'));
 const raw=f.events.filter(([m,p])=>m==='gemini/acp'&&p.payload.params?.update?.sessionUpdate==='available_commands_update');
 assert.equal(raw.length,2);assert.deepEqual(raw[1][1].payload.params.update,sessionMetadata.afterPrompt);
 const before=f.events.indexOf(raw[1]),started=f.events.findIndex(([m])=>m==='turn/started');assert.ok(before<started);
 assert.equal(f.events.filter(([m])=>m==='turn/started').length,1);
 assert.equal(f.events.find(([m])=>m==='turn/completed')?.[1].turn.status,'completed');
 assert.equal(f.events.find(([m])=>m==='gemini/result')?.[1].nativeTurnId,null);
 assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,1);
});
test('recorded session_info_update before echo stays metadata until the exact input receipt',async t=>{
 const f=setup(t,'session-info-before-echo');await f.agent.start(f.conversation,f.profile,f.callbacks);
 const input=f.input();let settled=false;
 const sent=f.agent.send(input,[]);sent.then(()=>{settled=true;},()=>{settled=true;});
 await settle(()=>f.events.some(([m,p])=>m==='gemini/acp'&&p.payload.params?.update?.sessionUpdate==='session_info_update'));
 assert.equal(settled,false,'session metadata is neither receipt nor transport failure');
 assert.equal(f.events.filter(([m])=>m==='turn/started'||m==='turn/completed'||m==='gemini/tool'||m==='item/agentMessage/delta').length,0);
 assert.equal(await sent,'gemini-'+(input as any).id);
 await settle(()=>f.events.some(([m])=>m==='turn/completed'));
 const metadata=f.events.findIndex(([m,p])=>m==='gemini/acp'&&p.payload.params?.update?.sessionUpdate==='session_info_update');
 assert.ok(metadata<f.events.findIndex(([m])=>m==='turn/started'));
 assert.equal(f.events.filter(([m])=>m==='turn/started').length,1);
 assert.equal(f.events.find(([m])=>m==='turn/completed')?.[1].turn.status,'completed');
 assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,1);
});
for(const kind of ['agent_message_chunk','agent_thought_chunk','tool_call'])test('echo-free content binds to the outstanding prompt: '+kind,async t=>{
 const f=setup(t,'before-echo:'+kind);await f.agent.start(f.conversation,f.profile,f.callbacks);const input=f.input();
 await f.agent.send(input,[]);await settle(()=>f.events.some(([m])=>m==='turn/completed'));
 assert.equal(f.events.filter(([m])=>m==='turn/started').length,1);
 assert.equal(f.events.find(([m])=>m==='turn/started')?.[1].provenance.source,'acp_prompt_output');
 await assert.rejects(f.agent.send(input,[]));assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,1);
});

test('actual adapter pipe: configured settings are not execution; start/one prompt/cancel terminal and no resend',async t=>{
 const f=setup(t,'cancel');const native=await f.agent.start(f.conversation,f.profile,f.callbacks);
 assert.equal(native.id,f.sessionId);assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,0);
 const input=f.input(),turn=await f.agent.send(input,[]);assert.equal(turn,'gemini-'+(input as any).id);
 await f.agent.interrupt();await f.agent.interrupt();
 assert.equal(f.events.filter(([m])=>m==='turn/started').length,1);
 assert.equal(f.events.find(([m])=>m==='turn/completed')?.[1].turn.status,'interrupted');
 assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,1);
 assert.equal(f.readCalls().filter(x=>x.method==='session/cancel').length,1);
 assert.equal(f.events.find(([m])=>m==='gemini/result')?.[1].nativeTurnId,null);
 const receipt=f.events.find(([m])=>m==='gemini/result')![1].sourceOccurrence;
 const raw=f.events.find(([m,p])=>m==='gemini/acp'&&p.sequence===receipt.sequence)![1];
 assert.equal(raw.connectionId,receipt.connectionId);assert.equal(raw.payload.id,receipt.rpcId);
 assert.deepEqual(raw.payload.result,f.events.find(([m])=>m==='gemini/result')![1].payload);
 assert.equal((await f.agent.read()).thread.turns[0].status,'interrupted');
 assert.equal(f.agent.turnId,'');await assert.rejects(f.agent.send(input,[]),/no replay/);
 assert.equal(f.readCalls().find(x=>x.method==='session/prompt').params.prompt[0].text,(input as any).text);
 assert.equal(f.agent.catalog().effectiveModel,null);
});
test('exact resume requests no historical replay or invented input/terminal outcome',async t=>{
 const f=setup(t,'cancel',true);await f.agent.start(f.conversation,f.profile,f.callbacks);
 const history=await f.agent.read();assert.equal(history.nativeReplay.items.length,0);assert.equal(history.nativeReplay.requested,false);assert.equal(history.nativeReplay.turnIdentity,'unknown');
 assert.deepEqual(history.thread.turns,[]);assert.equal(f.readCalls().filter(x=>x.method==='session/new'||x.method==='session/prompt').length,0);
 assert.equal(f.readCalls().find(x=>x.method==='session/resume').params.sessionId,f.sessionId);
});
test('beforeTurn Stop/drift or unsupported settings fail NotSubmitted; ordinary later send uses one prompt',async t=>{
 const f=setup(t,'finish');await f.agent.start(f.conversation,f.profile,f.callbacks);
 f.agent.beforeTurn=()=>{throw Error('private Stop');};await assert.rejects(f.agent.send(f.input(),[]),GeminiTurnNotSubmitted);
 assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,0);
 f.agent.beforeTurn=()=>{f.conversation.model='foreign';};await assert.rejects(f.agent.send(f.input(),[]),GeminiTurnNotSubmitted);
 f.conversation.model='gemini-4-carbon';
 f.agent.beforeTurn=()=>{};f.conversation.effort='unadvertised';await assert.rejects(f.agent.send(f.input(),[]),GeminiTurnNotSubmitted);
 f.conversation.effort='low';await f.agent.send(f.input(),[]);await settle(()=>f.events.some(([m])=>m==='turn/completed'));
 assert.equal(f.events.find(([m])=>m==='turn/completed')?.[1].turn.status,'completed');
 assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,1);
});
for(const mode of ['eof','foreign'])test('after write '+mode+' remains UNKNOWN/noReplay without invented start/completion',async t=>{
 const f=setup(t,mode);await f.agent.start(f.conversation,f.profile,f.callbacks);
 await assert.rejects(f.agent.send(f.input(),[]));await assert.rejects(f.agent.send(f.input(),[]));
 assert.equal(f.readCalls().filter(x=>x.method==='session/prompt').length,1);
 assert.equal(f.events.filter(([m])=>m==='turn/started'||m==='turn/completed').length,0);
 assert.equal(await f.agent.quiescent(),false);
});
test('private spec-shaped permission callback is exact option-bound; Stop cancels it, late answer has no effect',async t=>{
 const f=setup(t,'permission');await f.agent.start(f.conversation,f.profile,f.callbacks);await f.agent.send(f.input(),[]);
 await settle(()=>f.questions.length===1);await f.agent.interrupt();f.questions[0][2]({optionId:'allow_once'});
 await new Promise(r=>setTimeout(r,30));
 const answers=f.readCalls().filter(x=>x.id==='private-permission');assert.equal(answers.length,1);
 assert.equal(answers[0].result.outcome.outcome,'cancelled');
});
test('protocol paths/catalog refuse traversal, malformed config and missing exact history',()=>{
 assert.throws(()=>geminiNativePath({path:'.'},randomUUID()));
 assert.throws(()=>geminiNativePath({path:path.resolve('.'),geminiAppDataDir:'../foreign'},randomUUID()));
 assert.throws(()=>geminiState({configOptions:[{id:'model',type:'select',currentValue:'foreign',options:[]}]}));
});
test('explicit Gemini profile inventory preserves exact data roots and unknown native cached auth, no discovery or effects',()=>{
 const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT||os.tmpdir(),'gemini-profile-'));
 const p={id:'.gemini-private',path:root,appDataDir:'antigravity-cli',model:'gemini-4-carbon',effort:'low'};
 const cfg={gemini:process.execPath,geminiProfiles:[p]};
 const before=fs.readdirSync(root),[profile]=configuredGeminiProfiles(cfg);
 assert.equal(profile.path,fs.realpathSync(root));assert.equal(profile.hasLogin,false);assert.equal(profile.authStatus,'unknown');
 assert.equal(profileCanAttempt(profile),true);assert.deepEqual(fs.readdirSync(root),before);
 assert.throws(()=>configuredGeminiProfiles({...cfg,geminiProfiles:[p,{...p,id:'.gemini-alias'}]}),/aliased/);
 assert.throws(()=>configuredGeminiProfiles({...cfg,geminiProfiles:[{...p,id:'.codex-test2'}]}),/ambiguous/);
 assert.throws(()=>configuredGeminiProfiles({...cfg,geminiProfiles:[{...p,appDataDir:'../other'}]}));
 assert.deepEqual(configuredGeminiProfiles({}),[]);assert.equal(profileCanAttempt(undefined),false);
});
