import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {GeminiAgent,GeminiTurnNotSubmitted} from '../src/gemini.ts';
import {geminiLaunchOptions,configuredGeminiProfiles} from '../src/gemini-profiles.ts';
import type {Config} from '../src/config.ts';
import type {Conversation,Message} from '../src/types.ts';

const protocol=JSON.parse(fs.readFileSync(new URL('./fixtures/gemini-acp-1.5.9.json',import.meta.url),'utf8'));
// Actual adapter and stdio; peer permissions/tools/model are deliberately synthetic.
const peer=String.raw`
import readline from 'node:readline';import fs from 'node:fs';
const {protocol,sessionId,scenario,calls}=JSON.parse(process.env.PRIVATE_G62);
const out=x=>process.stdout.write(JSON.stringify(x)+'\n'),reply=(id,result)=>out({jsonrpc:'2.0',id,result});
const update=x=>out({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:x}});
let prompt;const options=[{optionId:'one',kind:'allow_once',name:'Once'},{optionId:'all',kind:'allow_always',name:'Always'},{optionId:'no',kind:'reject_once',name:'No'}];
const permission=()=>out({jsonrpc:'2.0',id:'permission1',method:'session/request_permission',params:{sessionId:scenario==='foreign'?'foreign':sessionId,
 toolCall:{toolCallId:'private-tool',title:'Private synthetic'},options:scenario==='ambiguous'?[...options,options[0]]:scenario==='noOnce'?options.slice(1):options}});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);fs.appendFileSync(calls,line+'\n');
 if(m.method==='initialize')return reply(m.id,protocol.initialize);
 if(m.method==='session/new'&&scenario==='unbound'){reply(m.id,{...protocol.session,sessionId});setTimeout(permission,20);return;}
 if(m.method==='session/new')return scenario==='rpcError'?out({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'private start failure'}}):reply(m.id,{...protocol.session,sessionId});
 if(m.method==='session/set_config_option')return reply(m.id,protocol.settings);
 if(m.method==='session/close')return reply(m.id,{});
 if(m.method==='session/prompt'){
   prompt=m;if(scenario==='eof')return process.exit(0);
   if(scenario==='beforeEcho')permission();
   update({sessionUpdate:'user_message_chunk',content:{type:'text',text:m.params.prompt[0].text}});
   if(scenario!=='beforeEcho')permission();return;
 }
 if(m.method==='session/cancel'){if(scenario==='stopLate')permission();if(prompt)reply(prompt.id,{...protocol.cancelled,stopReason:'cancelled'});prompt=null;return;}
 if(m.id==='permission1'&&m.result){
   if(scenario==='stopLate')return;
   if(scenario==='duplicate'&&m.result.outcome.outcome==='selected'){permission();return;}
   if(prompt)reply(prompt.id,{...protocol.cancelled,stopReason:m.result.outcome.outcome==='selected'?'end_turn':'cancelled'});prompt=null;
 }
});`;
const wait=async(fn:()=>boolean)=>{const until=Date.now()+2000;while(!fn()&&Date.now()<until)await new Promise(r=>setTimeout(r,5));assert.ok(fn(),'bounded private event');};
function setup(t:test.TestContext,options:Record<string,unknown>={},scenario='normal') {
  assert.ok(process.env.AW_TEST_ROOT);const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'gemini-options-'));
  const profileRoot=path.join(root,'profile'),extra=path.join(root,'extra dir');fs.mkdirSync(profileRoot);fs.mkdirSync(extra);
  const entry:NonNullable<Config['geminiProfiles']>[number]={id:'.gemini-private',path:profileRoot,appDataDir:'antigravity-cli',model:'gemini-4-carbon',effort:'low',...options};
  const cfg={gemini:process.execPath,geminiProfiles:[entry],runtime:root,work:root,cache:root,node:process.execPath,python:'private',managerPort:1} as Config;
  const profile=configuredGeminiProfiles(cfg)[0];const c={id:randomUUID(),engine:'gemini',profile:profile.id,cwd:root,nativeId:null,
    model:entry.model,effort:entry.effort,bootstrap:'',entity:'',autoContinue:false} as Conversation;
  const sessionId=randomUUID(),calls=path.join(root,'calls.jsonl'),events:any[]=[],questions:any[]=[],exits:string[]=[],argv:string[][]=[];
  const agent=new GeminiAgent(cfg,{spawn:((exe,args,opts)=>{
    assert.equal(exe,process.execPath);argv.push(args as string[]);assert.equal(opts!.cwd,root);
    return spawn(process.execPath,['--input-type=module','-e',peer],{cwd:root,windowsHide:true,stdio:'pipe',
      env:{SystemRoot:process.env.SystemRoot,PRIVATE_G62:JSON.stringify({protocol,sessionId,scenario,calls})}});
  }) as typeof spawn,register:((child:unknown)=>({child,ready:Promise.resolve()})) as never});
  const cb={event:(name:string,value:unknown)=>events.push([name,value]),request:(...values:any[])=>questions.push(values),exit:(message:string)=>exits.push(message)};
  const input=():Message=>({id:randomUUID(),conversationId:c.id,text:'private synthetic request',attachments:[],
    role:'user',status:'queued',nativeTurnId:null,createdAt:new Date().toISOString()});
  const read=()=>fs.existsSync(calls)?fs.readFileSync(calls,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)):[];
  t.after(async()=>{await agent.close();if(agent.child){assert.ok(agent.child.exitCode!==null||agent.child.signalCode!==null,'owned peer exited');}
    fs.rmSync(root,{recursive:true,force:true});assert.equal(fs.existsSync(root),false);});
  return {root,extra,cfg,entry,profile,c,agent,cb,input,events,questions,exits,argv,read};
}

test('Gemini strict default/manual and explicit sandbox false/auto use exact argv and permission responses',async t=>{
  for(const variant of ['default','manual','auto','sandboxTrue','sandboxFalseManual'] as const){
    const f=setup(t,variant==='auto'?{sandbox:false,mode:'auto'}:variant==='manual'?{mode:'manual'}:variant==='sandboxTrue'?{sandbox:true}:variant==='sandboxFalseManual'?{sandbox:false}:{});
    const second=path.join(f.root,'second');fs.mkdirSync(second);f.entry.addDirs=[f.extra,second];
    await f.agent.start(f.c,f.profile,f.cb);const args=f.argv[0];
    assert.equal(args.includes('--sandbox=true'),!['auto','sandboxFalseManual'].includes(variant));assert.equal(args.includes('--dangerously-skip-permissions'),variant==='auto');
    assert.deepEqual(args.slice(args.indexOf('--add-dir'),args.indexOf('--add-dir')+2),['--add-dir',fs.realpathSync(f.extra)]);
    assert.deepEqual(args.flatMap((x,i)=>x==='--add-dir'?[args[i+1]]:[]),[fs.realpathSync(f.extra),fs.realpathSync(second)]);
    assert.equal(args[args.indexOf('--gemini-dir')+1],f.profile.path);assert.equal(f.c.cwd,f.root);
    await f.agent.send(f.input(),[]);
    if(variant==='auto'){await wait(()=>f.events.some(([n])=>n==='turn/completed'));assert.equal(f.questions.length,0);}
    else {await wait(()=>f.questions.length===1);assert.equal(f.read().some(x=>x.id==='permission1'),false);f.questions[0][2]({optionId:'one'});await wait(()=>f.events.some(([n])=>n==='turn/completed'));}
    const replies=f.read().filter(x=>x.id==='permission1');assert.equal(replies.length,1);assert.equal(replies[0].result.outcome.optionId,'one');
    assert.equal(f.read().filter(x=>x.method==='session/prompt').length,1);assert.equal(f.c.autoContinue,false);
  }
});

test('Gemini new options validate path/type/profile before spawn; no implicit opt-in',async t=>{
  const f=setup(t);assert.deepEqual(geminiLaunchOptions(),{addDirs:[],sandbox:true,mode:'manual'});
  const file=path.join(f.root,'not-dir');fs.writeFileSync(file,'private');
  for(const opts of [{sandbox:'false'},{sandbox:null},{mode:'AUTO'},{mode:'auto '},{addDirs:'x'},{addDirs:['relative']},
    {addDirs:[file]},{addDirs:[path.join(f.root,'missing')]},{addDirs:[f.extra,f.extra]},{addDirs:[f.extra+'\0']},{addDirs:[23]}])
    assert.throws(()=>geminiLaunchOptions(opts as never),JSON.stringify(opts));
  f.entry.path=path.join(f.root,'foreign');await assert.rejects(f.agent.start(f.c,f.profile,f.cb),/binding changed/);assert.equal(f.argv.length,0);
});

test('Gemini auto refuses foreign/unbound/ambiguous permissions and persistent-only grants',async t=>{
  for(const scenario of ['foreign','ambiguous','noOnce']){
    const f=setup(t,{mode:'auto'},scenario);await f.agent.start(f.c,f.profile,f.cb);await f.agent.send(f.input(),[]);
    await wait(()=>f.read().some(x=>x.id==='permission1'));
    assert.equal(f.read().filter(x=>x.id==='permission1').at(-1).result.outcome.outcome,'cancelled',scenario);assert.equal(f.questions.length,0);
  }
});

test('Gemini exact outstanding permission can precede optional echo; no active prompt still denies',async t=>{
  const f=setup(t,{mode:'auto'},'beforeEcho');await f.agent.start(f.c,f.profile,f.cb);await f.agent.send(f.input(),[]);
  await wait(()=>f.events.some(([n])=>n==='turn/completed'));
  assert.equal(f.read().filter(x=>x.id==='permission1').length,1);assert.equal(f.read().find(x=>x.id==='permission1').result.outcome.optionId,'one');
  assert.equal(f.events.filter(([n])=>n==='turn/started').length,1);
  const u=setup(t,{mode:'auto'},'unbound');await u.agent.start(u.c,u.profile,u.cb);
  await wait(()=>u.read().some(x=>x.id==='permission1'));
  assert.equal(u.read().find(x=>x.id==='permission1').result.outcome.outcome,'cancelled');
  assert.equal(u.events.filter(([n])=>n==='turn/started'||n==='turn/completed').length,0);
  assert.equal(u.read().filter(x=>x.method==='session/prompt').length,0);
});

test('Gemini Stop cancels pending manual permission and rejects late answer; auto Stop-before-send submits nothing',async t=>{
  const f=setup(t,{},'stopLate');await f.agent.start(f.c,f.profile,f.cb);await f.agent.send(f.input(),[]);await wait(()=>f.questions.length===1);
  await f.agent.interrupt();f.questions[0][2]({optionId:'one'});
  assert.equal(f.read().filter(x=>x.method==='session/cancel').length,1);
  assert.equal(f.read().filter(x=>x.id==='permission1'&&x.result.outcome.outcome==='selected').length,0);
  const auto=setup(t,{mode:'auto'});await auto.agent.start(auto.c,auto.profile,auto.cb);auto.agent.beforeTurn=()=>{throw Error('private owner Stop');};
  await assert.rejects(auto.agent.send(auto.input(),[]),GeminiTurnNotSubmitted);assert.equal(auto.read().filter(x=>x.method==='session/prompt').length,0);
});

test('Gemini duplicate auto request and transport/RPC errors preserve UNKNOWN/noReplay',async t=>{
  for(const scenario of ['duplicate','eof','rpcError']){
    const f=setup(t,{mode:'auto'},scenario);
    if(scenario==='rpcError'){await assert.rejects(f.agent.start(f.c,f.profile,f.cb),/private start failure/);assert.equal(f.read().filter(x=>x.method==='session/prompt').length,0);continue;}
    await f.agent.start(f.c,f.profile,f.cb);const input=f.input();
    if(scenario==='eof')await assert.rejects(f.agent.send(input,[]),/outcome|exited/);else await f.agent.send(input,[]);
    await wait(()=>f.exits.length>0);await assert.rejects(f.agent.send(input,[]));
    assert.equal(f.read().filter(x=>x.method==='session/prompt').length,1);
    assert.equal(f.read().filter(x=>x.id==='permission1'&&x.result?.outcome?.outcome==='selected').length,scenario==='duplicate'?1:0);
  }
});
