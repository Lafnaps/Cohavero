import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {CodexAgent} from '../src/codex.ts';
assert(process.env.AW_TEST_ROOT&&process.env.AW_EVIDENCE,'explicit private roots required');
const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'lifecycle-rpc-'));
for(const name of ['runtime','cache','profile','projects'])fs.mkdirSync(path.join(root,name));
fs.copyFileSync(new URL('./codex-lifecycle-peer.cjs',import.meta.url),path.join(root,'app-server'));
for(const key of Object.keys(process.env))if(/^(OPENAI|ANTHROPIC|AZURE_OPENAI|CODEX_|CLAUDE_|RUN_KIT)/.test(key))delete process.env[key];
const agent=new CodexAgent({codex:process.execPath,node:process.execPath,testMode:true,cache:path.join(root,'cache'),runtime:path.join(root,'runtime'),codexRpcTimeoutMs:3000,managerPort:1} as any);
const events:any[]=[],exits:string[]=[];
const proof:any={mode:process.argv[2]||'verify',root,passed:false,cases:[],cloudCalls:0,liveMutations:0};
const check=(name:string,passed:boolean,observed:any)=>proof.cases.push({name,passed,observed});
const emit=async(method:string,params:any)=>agent.call('fixture/emit',{events:[{method,params}]});
const input:any={id:'private-owner-input',text:'synthetic owner input'};
try{
 const native=await agent.start({id:'private-chat',engine:'codex',nativeId:null,model:'',effort:'ultra',profile:'.codex-private',cwd:root,bootstrap:'',autoContinue:false} as any,
  {id:'.codex-private',engine:'codex',path:path.join(root,'profile')} as any,
  {event:(method,p)=>events.push({method,p}),request:()=>{throw Error('Unexpected private request')},exit:error=>exits.push(error)});
 check('validated thread identity latched before returning start',agent.conversation.nativeId===native.id,agent.conversation.nativeId);
 // The manager normally also assigns the checked identity after start returns.
 agent.conversation.nativeId=native.id;
 await emit('turn/started',{threadId:'child-thread',turn:{id:'child-before-root'}});
 check('child startup cannot invent a root active turn',agent.turnId==='',agent.turnId);
 await agent.send(input,[]);assert.equal(agent.turnId,'root-turn');
 await emit('turn/started',{threadId:'child-thread',turn:{id:'child-turn'}});
 check('child started preserves root ID used by UI',agent.turnId==='root-turn',agent.turnId);
 await emit('item/agentMessage/delta',{threadId:'child-thread',turnId:'child-turn',itemId:'child-item',delta:'synthetic child output'});
 let steerError='';try{await agent.steer({id:'private-correction',text:'synthetic correction'} as any,[],agent.turnId);}catch(e){steerError=String(e)}
 check('steer after child start addresses the root once',steerError==='',steerError);
 let interruptError='';try{await agent.interrupt()}catch(e){interruptError=String(e)}
 check('interrupt after child start addresses root',interruptError==='',interruptError);
 await emit('turn/completed',{threadId:'child-thread',turn:{id:'root-turn',status:'completed'}});
 check('child completion cannot clear root even with same turn ID',agent.turnId==='root-turn',agent.turnId);
 await emit('turn/completed',{threadId:'child-thread',turn:{id:'child-turn',status:'completed'}});
 check('child completion preserves active root',agent.turnId==='root-turn',agent.turnId);
 await emit('turn/started',{turn:{id:'unscoped-turn'}});
 check('missing threadId cannot replace root',agent.turnId==='root-turn',agent.turnId);
 await emit('turn/started',{threadId:'root-thread',turn:{id:'root-turn'}});
 await emit('turn/completed',{turn:{id:'root-turn',status:'completed'}});
 check('missing threadId completion cannot clear root',agent.turnId==='root-turn',agent.turnId);
 await emit('item/completed',{threadId:'child-thread',turnId:'child-turn',item:{id:'child-item',type:'agentMessage',text:'synthetic child output',phase:'final_answer'}});
 check('child output callbacks retained',events.filter(e=>e.p.threadId==='child-thread'&&e.method.startsWith('item/')).length===2,events.filter(e=>e.p.threadId==='child-thread'&&e.method.startsWith('item/')).length);
 await emit('turn/completed',{threadId:'root-thread',turn:{id:'root-turn',status:'completed'}});
 check('root completion clears active turn',String(agent.turnId)==='',agent.turnId);
 const calls=fs.readFileSync(path.join(root,'requests.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
 const steer=calls.filter(q=>q.method==='turn/steer'),interrupt=calls.filter(q=>q.method==='turn/interrupt');
 check('one steer/interrupt with stable intent and root identity',steer.length===1&&interrupt.length===1&&steer[0].params.clientUserMessageId==='private-correction'&&steer[0].params.threadId==='root-thread'&&steer[0].params.expectedTurnId==='root-turn'&&interrupt[0].params.turnId==='root-turn',{steer:steer.map(q=>q.params),interrupt:interrupt.map(q=>q.params)});
 assert.equal(exits.length,0);proof.failed=proof.cases.filter((c:any)=>!c.passed).map((c:any)=>c.name);
 if(proof.mode==='baseline'){assert(proof.failed.includes('child started preserves root ID used by UI'));assert(proof.failed.includes('steer after child start addresses the root once'));proof.reproduced=true;}
 else {assert.deepEqual(proof.failed,[]);proof.passed=true;}
}finally{
 await agent.close();proof.closed=agent.closed;proof.pending=agent.pending.size;
 fs.mkdirSync(process.env.AW_EVIDENCE,{recursive:true});fs.writeFileSync(path.join(process.env.AW_EVIDENCE,'protocol-'+proof.mode+'.json'),JSON.stringify(proof,null,2));
}
console.log(JSON.stringify({mode:proof.mode,passed:proof.passed,reproduced:proof.reproduced,cases:proof.cases.length,failed:proof.failed,pending:proof.pending,closed:proof.closed,cloudCalls:0}));
