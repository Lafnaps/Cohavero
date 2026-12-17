import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import path from 'node:path';import {spawn} from 'node:child_process';import {randomUUID} from 'node:crypto';
import {GeminiAgent,GeminiTurnNotSubmitted} from '../src/gemini.ts';
const fixture=JSON.parse(fs.readFileSync(new URL('./fixtures/gemini-acp-1.5.9.json',import.meta.url),'utf8'));
// ACP v1 prompt lifecycle does not require an echoed user message.
// Captured actual 1.5.10 ordering is metadata -> agent thought, without echo.
const peer=String.raw`
import readline from 'node:readline';import fs from 'node:fs';
const {fixture,sid,mode,calls,signalFile}=JSON.parse(process.env.PRIVATE_BINDING);
const out=x=>process.stdout.write(JSON.stringify(x)+'\n'),reply=(id,result)=>out({jsonrpc:'2.0',id,result});
const update=(u,id=sid)=>out({jsonrpc:'2.0',method:'session/update',params:{sessionId:id,update:u}});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);fs.appendFileSync(calls,line+'\n');
 if(m.method==='initialize')return reply(m.id,fixture.initialize);
 if(['session/new','session/resume'].includes(m.method))return reply(m.id,{...fixture.session,sessionId:sid});
 if(m.method==='session/set_config_option')return reply(m.id,fixture.settings);
 if(m.method==='session/close')return reply(m.id,{});
 if(m.method==='session/prompt'){
  if(mode==='eof')return process.exit(7);
  if(mode==='silent')return;
  update({sessionUpdate:'session_info_update',title:'Private marker read'});
  if(mode==='foreign'){update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'private thought'}},'foreign');return;}
  if(mode==='terminal-only')return reply(m.id,{stopReason:'end_turn'});
  if(mode==='terminal-metadata'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}})+'\n'+JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'session_info_update',title:'After response'}}})+'\n');return;}
  if(mode==='wrong-rpc')return reply(m.id+20,{stopReason:'end_turn'});
  if(mode==='duplicate-rpc'){const line=JSON.stringify({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}})+'\n';process.stdout.write(line+line);return;}
  if(mode==='duplicate-rpc-two-chunks'){
   reply(m.id,{stopReason:'end_turn'});
   const t=setInterval(()=>{if(signalFile&&fs.existsSync(signalFile)){clearInterval(t);reply(m.id,{stopReason:'end_turn'});}},5);
   return;
  }
  if(mode==='mismatch-echo'){update({sessionUpdate:'user_message_chunk',content:{type:'text',text:'other input'}});return;}
  if(mode==='duplicate-echo'){
   update({sessionUpdate:'user_message_chunk',content:{type:'text',text:m.params.prompt[0].text}});
   update({sessionUpdate:'user_message_chunk',content:{type:'text',text:m.params.prompt[0].text}});return;
  }
  update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'private thought'}});
  update({sessionUpdate:'tool_call',toolCallId:'private-read',kind:'read',status:'in_progress',title:'Read private marker'});
  update({sessionUpdate:'tool_call_update',toolCallId:'private-read',status:'completed',content:[{type:'content',content:{type:'text',text:'PRIVATE_MARKER'}}]});
  update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'PRIVATE_MARKER'}});
  setTimeout(()=>{reply(m.id,{stopReason:'end_turn'});if(mode==='late')setTimeout(()=>update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'late old output'}}),20);},30);
 }
});`;
function setup(t:test.TestContext,mode='normal'){
 assert.ok(process.env.AW_TEST_ROOT);const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'binding-')),sid=randomUUID();
 const c:any={id:randomUUID(),engine:'gemini',profile:'.private',nativeId:null,cwd:root,model:'gemini-4-carbon',effort:'low',entity:'',bootstrap:'',autoContinue:false};
 const p:any={id:c.profile,engine:'gemini',path:path.join(root,'profile')};fs.mkdirSync(p.path);
 const cfg:any={gemini:'private',runtime:root,work:root,cache:root,node:process.execPath,python:'private',managerPort:1};
 const calls=path.join(root,'calls.jsonl'),signalFile=path.join(root,'send-second-chunk'),events:any[]=[],exits:string[]=[],acks:any[]=[];
 const a=new GeminiAgent(cfg,{spawn:((_exe:any,_args:any,opts:any)=>spawn(process.execPath,['--input-type=module','-e',peer],{...opts,env:{SystemRoot:process.env.SystemRoot,PRIVATE_BINDING:JSON.stringify({fixture,sid,mode,calls,signalFile})}})) as typeof spawn,register:((child:any)=>({child,ready:Promise.resolve()})) as any});
 const cb={event:(name:string,data:any)=>events.push({name,data}),exit:(e:string)=>exits.push(e),request:()=>{throw Error('unexpected permission');},turnAcknowledged:(...v:any[])=>acks.push(v)};
 const input=():any=>({id:randomUUID(),conversationId:c.id,text:'Private read',attachments:[]});
 const read=()=>fs.existsSync(calls)?fs.readFileSync(calls,'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x)):[];
 t.after(async()=>{await a.close();fs.rmSync(root,{recursive:true,force:true});});return {a,c,p,cb,input,read,events,exits,acks,signalFile};
}
async function until(fn:()=>boolean){for(let n=0;n<200&&!fn();n++)await new Promise(r=>setTimeout(r,5));assert.ok(fn());}
for(const mode of ['normal','terminal-only','terminal-metadata'])test('actual adapter binds echo-free '+mode+' to one outstanding exact RPC with honest adapter provenance',async t=>{
 const f=setup(t,mode);await f.a.start(f.c,f.p,f.cb);const input=f.input();await f.a.send(input,[]);await until(()=>f.events.some(e=>e.name==='turn/completed'));
 assert.equal(f.acks.length,1);assert.equal(f.acks[0][0],input.id);assert.equal(f.acks[0][2].nativeTurnId,null);assert.equal(f.acks[0][2].quality,'adapter_input_id');
 const receipt=f.events.find(e=>e.name==='gemini/result').data;const request=f.read().find(m=>m.method==='session/prompt');
 if(mode!=='normal')assert.equal(f.acks[0][2].provenance.sequence,receipt.sourceOccurrence.sequence,'terminal ACK points to response, not later metadata');
 assert.equal(receipt.sourceOccurrence.rpcId,request.id);assert.equal(receipt.sessionId,f.c.nativeId);assert.equal(receipt.inputId,input.id);
 assert.equal(f.events.filter(e=>e.name==='turn/started').length,1);assert.equal(f.exits.length,0);
 if(mode==='normal')assert.ok(f.events.some(e=>e.name==='gemini/tool'&&JSON.stringify(e.data).includes('PRIVATE_MARKER')));
 await assert.rejects(f.a.send(input,[]),/no replay/);assert.equal(f.read().filter(m=>m.method==='session/prompt').length,1);
});
for(const mode of ['foreign','wrong-rpc','duplicate-rpc','mismatch-echo','duplicate-echo','eof'])test('exact outstanding binding rejects '+mode+' without invented completion/replay',async t=>{
 const f=setup(t,mode);await f.a.start(f.c,f.p,f.cb);const input=f.input();await f.a.send(input,[]).catch(()=>{});await until(()=>f.exits.length>0);
 await f.a.close();await new Promise(r=>setImmediate(r));
 assert.equal(f.exits.length,1,'adapter must emit exactly one exit notification after settlement');
 if(mode==='duplicate-rpc')assert.match(f.exits[0],/unbound response/);
 assert.equal(f.events.filter(e=>e.name==='turn/completed').length,0);await assert.rejects(f.a.send(input,[]));assert.equal(f.read().filter(m=>m.method==='session/prompt').length,1);
 assert.equal(await f.a.quiescent(),false);
});
test('duplicate terminal RPC in a separate later chunk fails connection as unbound without replay after initial turn completion',async t=>{
 const f=setup(t,'duplicate-rpc-two-chunks');await f.a.start(f.c,f.p,f.cb);const input=f.input();await f.a.send(input,[]).catch(()=>{});
 await until(()=>f.events.some(e=>e.name==='turn/completed'));
 assert.equal(f.exits.length,0,'first chunk completes cleanly before second chunk is delivered');
 fs.writeFileSync(f.signalFile,'go');
 await until(()=>f.exits.length>0);
 await f.a.close();await new Promise(r=>setImmediate(r));
 assert.equal(f.exits.length,1,'adapter must emit exactly one exit notification after settlement');
 assert.equal(f.events.filter(e=>e.name==='turn/completed').length,1);
 assert.match(f.exits[0],/unbound response/);
 await assert.rejects(f.a.send(input,[]));assert.equal(f.read().filter(m=>m.method==='session/prompt').length,1);
 assert.equal(await f.a.quiescent(),false);
});
test('double concurrent send admits only one prompt after asynchronous configuration',async t=>{
 const f=setup(t);await f.a.start(f.c,f.p,f.cb);const attempts=await Promise.allSettled([f.a.send(f.input(),[]),f.a.send(f.input(),[])]);
 assert.equal(attempts.filter(v=>v.status==='fulfilled').length,1);assert.equal(attempts.filter(v=>v.status==='rejected').length,1);
 await until(()=>f.events.some(e=>e.name==='turn/completed'));assert.equal(f.read().filter(m=>m.method==='session/prompt').length,1);
});
test('Stop admission writes no prompt; local write without agent observation never acknowledges input',async t=>{
 const f=setup(t,'eof');await f.a.start(f.c,f.p,f.cb);f.a.beforeTurn=()=>{throw Error('Owner Stop');};await assert.rejects(f.a.send(f.input(),[]),GeminiTurnNotSubmitted);assert.equal(f.read().filter(m=>m.method==='session/prompt').length,0);
 f.a.beforeTurn=undefined;await assert.rejects(f.a.send(f.input(),[]));assert.equal(f.acks.length,0);assert.equal(f.events.filter(e=>e.name==='turn/started'||e.name==='turn/completed').length,0);
});
test('post-terminal content is unbound; closed adapter cannot attach a new connection',async t=>{
 const f=setup(t,'late');await f.a.start(f.c,f.p,f.cb);await f.a.send(f.input(),[]);await until(()=>f.exits.length>0);
 assert.equal(f.events.filter(e=>e.name==='turn/completed').length,1);assert.equal(f.events.filter(e=>e.name==='turn/started').length,1);
 assert.ok(f.exits[0].includes('without a bound input'));await f.a.close();await assert.rejects(f.a.start(f.c,f.p,f.cb));
});
