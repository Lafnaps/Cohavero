import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {GeminiAgent,GeminiTurnNotSubmitted} from '../src/gemini.ts';
import type {Config} from '../src/config.ts';
import type {Conversation,Profile,Message} from '../src/types.ts';

const fixture=JSON.parse(fs.readFileSync(new URL('./fixtures/gemini-acp-1.5.9.json',import.meta.url),'utf8'));
// Captured 1.5.10 ordering: load response precedes more anonymous history.
// All transcript text/tool arguments here are synthetic; no owner native is loaded.
const peer=String.raw`
import readline from 'node:readline';import fs from 'node:fs';
const {fixture,sid,scenario,calls}=JSON.parse(process.env.PRIVATE_RESUME);
const out=x=>process.stdout.write(JSON.stringify(x)+'\n'),reply=(id,result)=>out({jsonrpc:'2.0',id,result});
const update=u=>out({jsonrpc:'2.0',method:'session/update',params:{sessionId:sid,update:u}});
let state={...fixture.session,sessionId:sid},prompt;
state.configOptions.find(x=>x.id==='thought_level').currentValue='medium';
const late=()=>update({sessionUpdate:'tool_call',toolCallId:'old-private-tool',title:'Retained history',status:'completed',content:[]});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);fs.appendFileSync(calls,line+'\n');
 if(m.method==='initialize'){
  if(scenario==='noResume')delete fixture.initialize.agentCapabilities.sessionCapabilities.resume;
  if(scenario==='badResumeCap')fixture.initialize.agentCapabilities.sessionCapabilities.resume=true;
  return reply(m.id,fixture.initialize);
 }
 if(['session/new','session/load','session/resume'].includes(m.method)){
  if(scenario==='badReplay'&&m.method==='session/resume')late();
  reply(m.id,scenario==='foreign'?{...state,sessionId:'foreign'}:state);
  if(m.method==='session/load'||scenario==='lateUnknown')setTimeout(late,20);
  return;
 }
 if(m.method==='session/set_model'){state.models.currentModelId=m.params.modelId;state.configOptions.find(x=>x.id==='thought_level').currentValue='high';return reply(m.id,{});}
 if(m.method==='session/set_config_option'){
  state.configOptions.find(x=>x.id===m.params.configId).currentValue=m.params.value;return reply(m.id,state);
 }
 if(m.method==='session/close')return reply(m.id,{});
 if(m.method==='session/prompt'){
  prompt=m;if(scenario==='eof')return process.exit(9);
  update({sessionUpdate:'user_message_chunk',content:{type:'text',text:m.params.prompt[0].text}});
  if(scenario==='cancel')return;
  update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Private completion'}});
  return reply(m.id,{stopReason:'end_turn'});
 }
 if(m.method==='session/cancel'&&prompt){reply(prompt.id,{stopReason:'cancelled'});prompt=null;}
});`;
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function until(fn:()=>boolean){for(let i=0;i<200&&!fn();i++)await sleep(5);assert.ok(fn(),'private event observed');}
function setup(t:test.TestContext,scenario='normal'){
 assert.ok(process.env.AW_TEST_ROOT);const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'resume-'));
 const sid=randomUUID(),profileRoot=path.join(root,'profile');fs.mkdirSync(path.join(profileRoot,'antigravity-cli','conversations'),{recursive:true});
 fs.writeFileSync(path.join(profileRoot,'antigravity-cli','conversations',sid+'.db'),'synthetic existence fixture');
 const c={id:randomUUID(),engine:'gemini',profile:'.gemini-private',nativeId:sid,cwd:root,model:'gemini-4-carbon',effort:'high',bootstrap:'',entity:'',autoContinue:false} as Conversation;
 const cfg={gemini:process.execPath,runtime:root,work:root,cache:root,node:process.execPath,python:'private',managerPort:1} as Config;
 const profile={id:c.profile,engine:'gemini',path:profileRoot} as Profile;
 const calls=path.join(root,'calls.jsonl'),events:Array<[string,any]>=[],exits:string[]=[];
 const agent=new GeminiAgent(cfg,{spawn:((_exe,args,opts)=>{
  assert.ok(args?.includes('--sandbox=true'));assert.ok(!args?.includes('--dangerously-skip-permissions'));
  return spawn(process.execPath,['--input-type=module','-e',peer],{...opts,env:{SystemRoot:process.env.SystemRoot,PRIVATE_RESUME:JSON.stringify({fixture,sid,scenario,calls})}});
 }) as typeof spawn,register:((child:unknown)=>({child,ready:Promise.resolve()})) as never});
 const cb={event:(name:string,value:unknown)=>events.push([name,value]),exit:(e:string)=>exits.push(e),request:()=>{throw Error('No permission expected');}};
 const input=():Message=>({id:randomUUID(),conversationId:c.id,role:'user',status:'queued',text:'Private new input',attachments:[],nativeTurnId:null,createdAt:new Date().toISOString()});
 const read=()=>fs.existsSync(calls)?fs.readFileSync(calls,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)):[];
 t.after(async()=>{await agent.close();assert.ok(agent.child?.exitCode!==null||agent.child?.signalCode!==null);fs.rmSync(root,{recursive:true,force:true});});
 return {agent,c,profile,cb,input,read,events,exits};
}

test('late historical load stream cannot close replay-free attach before high setting and one prompt',async t=>{
 const f=setup(t);await f.agent.start(f.c,f.profile,f.cb);await sleep(55);
 try{await f.agent.send(f.input(),[]);}finally{
  if(process.env.AW_RESUME_RESULT)fs.writeFileSync(process.env.AW_RESUME_RESULT,JSON.stringify({methods:f.read().map(x=>x.method),exits:f.exits,events:f.events.map(([n])=>n)},null,2));
 }
 await until(()=>f.events.some(([n])=>n==='turn/completed'));
 assert.deepEqual(f.read().map(x=>x.method),['initialize','session/resume','session/set_config_option','session/prompt']);
 assert.equal(f.read()[2].params.value,'high');assert.equal(f.exits.length,0);
 const h=await f.agent.read();assert.equal(h.nativeReplay.items.length,0);assert.equal(h.thread.turns.length,1);
});
test('first unbound activity reason survives failed transport; no prompt or synthetic success',async t=>{
 const f=setup(t,'lateUnknown');f.c.effort='medium';await f.agent.start(f.c,f.profile,f.cb);await until(()=>f.exits.length===1);
 await assert.rejects(f.agent.send(f.input(),[]),/activity without a bound input/);
 assert.equal(f.read().filter(x=>x.method==='session/prompt').length,0);
 assert.equal(f.events.filter(([n])=>n==='gemini/transport_error').length,1);
});
test('resume absent/malformed, foreign identity and replay-on-resume fail closed without fallback',async t=>{
 for(const scenario of ['noResume','badResumeCap','foreign','badReplay']){
  const f=setup(t,scenario);await assert.rejects(f.agent.start(f.c,f.profile,f.cb));
  assert.equal(f.read().some(x=>x.method==='session/load'||x.method==='session/prompt'),false);
  if(scenario==='noResume'||scenario==='badResumeCap')assert.deepEqual(f.read().map(x=>x.method),['initialize']);
 }
});
test('Stop before effect, confirmed cancel and unknown EOF never replay',async t=>{
 const f=setup(t);await f.agent.start(f.c,f.profile,f.cb);f.agent.beforeTurn=()=>{throw Error('Owner Stop');};
 await assert.rejects(f.agent.send(f.input(),[]),GeminiTurnNotSubmitted);assert.equal(f.read().some(x=>x.method==='session/prompt'),false);
 const cancel=setup(t,'cancel');await cancel.agent.start(cancel.c,cancel.profile,cancel.cb);await cancel.agent.send(cancel.input(),[]);await cancel.agent.interrupt();
 assert.equal(cancel.read().filter(x=>x.method==='session/cancel').length,1);
 assert.equal(cancel.events.find(([n])=>n==='turn/completed')?.[1].turn.status,'interrupted');
 const eof=setup(t,'eof');await eof.agent.start(eof.c,eof.profile,eof.cb);const m=eof.input();await assert.rejects(eof.agent.send(m,[]));
 await assert.rejects(eof.agent.send(m,[]));assert.equal(eof.read().filter(x=>x.method==='session/prompt').length,1);
});
test('exact model variant ACK also uses resume without historical load',async t=>{
 const f=setup(t);f.c.geminiModelSelection={kind:'cli_variant',id:'gemini-4-carbon-high'};
 await f.agent.start(f.c,f.profile,f.cb);await f.agent.send(f.input(),[]);await until(()=>f.events.some(([n])=>n==='turn/completed'));
 assert.deepEqual(f.read().map(x=>x.method),['initialize','session/resume','session/set_model','session/resume','session/prompt']);
 assert.equal(f.agent.catalog().settings?.models?.currentModelId,'gemini-4-carbon-high');
});
