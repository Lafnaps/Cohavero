import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs';import path from 'node:path';import {spawn} from 'node:child_process';import {createHash,randomUUID} from 'node:crypto';
import {GeminiAgent,GeminiTurnNotSubmitted} from '../src/gemini.ts';
import {GEMINI_IMAGE_BYTES} from '../src/gemini-content.ts';
import {jpeg,samsungTail} from './fixtures/samsung-capture.ts';
const fixture=JSON.parse(fs.readFileSync(new URL('./fixtures/gemini-acp-1.5.9.json',import.meta.url),'utf8'));
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
// Real pipes and JSON RPC, synthetic agent. Journal only identities, not media.
const peer=String.raw`
import readline from 'node:readline';import fs from 'node:fs';import {createHash} from 'node:crypto';
const {fixture,sid,mode,calls}=JSON.parse(process.env.PRIVATE_IMAGES);
const out=x=>process.stdout.write(JSON.stringify(x)+'\n'),reply=(id,result)=>out({jsonrpc:'2.0',id,result});
const update=(u,id=sid)=>out({jsonrpc:'2.0',method:'session/update',params:{sessionId:id,update:u}});
let pending;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),p=m.params;
 fs.appendFileSync(calls,JSON.stringify({id:m.id,method:m.method,sessionId:p?.sessionId,prompt:p?.prompt?.map(c=>c.type==='image'?{type:c.type,mimeType:c.mimeType,bytes:Buffer.from(c.data,'base64').length,sha256:createHash('sha256').update(Buffer.from(c.data,'base64')).digest('hex'),keys:Object.keys(c)}:c)})+'\n');
 if(m.method==='initialize'){if(mode==='cap-off')fixture.initialize.agentCapabilities.promptCapabilities.image=false;if(mode==='cap-missing')delete fixture.initialize.agentCapabilities.promptCapabilities;return reply(m.id,fixture.initialize);}
 if(['session/new','session/resume'].includes(m.method))return reply(m.id,{...fixture.session,sessionId:sid});
 if(m.method==='session/set_config_option')return reply(m.id,fixture.settings);
 if(m.method==='session/close')return reply(m.id,{});
 if(m.method==='session/prompt'){
  pending=m;if(mode==='eof')return process.exit(6);
  if(mode==='foreign'){update({sessionUpdate:'user_message_chunk',content:p.prompt.at(-1)},'foreign');return;}
  if(mode==='bad-echo'){update({sessionUpdate:'user_message_chunk',content:{...p.prompt.at(-1),mimeType:'image/jpeg'}});return;}
  if(mode==='echo'||mode==='duplicate-echo')for(const content of p.prompt)update({sessionUpdate:'user_message_chunk',content});
  if(mode==='duplicate-echo'){update({sessionUpdate:'user_message_chunk',content:p.prompt.at(-1)});return;}
  update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'synthetic image observation'}});
  if(mode==='cancel')return;
  update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'synthetic completion, not vision proof'}});
  setTimeout(()=>reply(m.id,{stopReason:'end_turn'}),15);
 }
 if(m.method==='session/cancel'&&pending){reply(pending.id,{stopReason:'cancelled'});pending=null;}
});`;
function setup(t:test.TestContext,mode='normal'){
 assert.ok(process.env.AW_TEST_ROOT);const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'images-')),sid=randomUUID();
 const c:any={id:randomUUID(),engine:'gemini',profile:'.private',nativeId:null,cwd:root,model:'gemini-4-carbon',effort:'low',entity:'',bootstrap:'',autoContinue:false};
 const p:any={id:c.profile,engine:'gemini',path:path.join(root,'profile')};fs.mkdirSync(p.path);
 const cfg:any={gemini:'private',runtime:root,work:root,cache:root,node:process.execPath,python:'private',managerPort:1};
 const calls=path.join(root,'calls.jsonl'),events:any[]=[],exits:string[]=[],acks:any[]=[];
 const a=new GeminiAgent(cfg,{spawn:((_exe:any,_args:any,opts:any)=>spawn(process.execPath,['--input-type=module','-e',peer],{...opts,env:{SystemRoot:process.env.SystemRoot,PRIVATE_IMAGES:JSON.stringify({fixture,sid,mode,calls})}})) as typeof spawn,register:((child:any)=>({child,ready:Promise.resolve()})) as any});
 const cb={event:(name:string,data:any)=>events.push({name,data}),exit:(e:string)=>exits.push(e),request:()=>{throw Error('unexpected permission');},turnAcknowledged:(...v:any[])=>acks.push(v)};
 const attachment=()=>{const id=randomUUID(),file=path.join(root,id+'.png');fs.writeFileSync(file,png);return {id,path:file,name:'private.png',mime:'image/png',size:png.length,sha256:sha(png),createdAt:new Date().toISOString()};};
 const input=(attachments:any[],text='Inspect private fixture'):any=>({id:randomUUID(),conversationId:c.id,text,attachments:attachments.map(v=>v.id)});
 const read=()=>fs.existsSync(calls)?fs.readFileSync(calls,'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x)):[];
 t.after(async()=>{await a.close();fs.rmSync(root,{recursive:true,force:true});});return {a,c,p,cb,attachment,input,read,events,exits,acks};
}
async function until(fn:()=>boolean){for(let n=0;n<200&&!fn();n++)await new Promise(r=>setTimeout(r,5));assert.ok(fn());}
test('Samsung Capture JPEG retains exact image identity through actual ACP prompt, echo, ACK and terminal',async t=>{
 const f=setup(t,'echo');await f.a.start(f.c,f.p,f.cb);
 const file=f.attachment(),bytes=Buffer.concat([jpeg,samsungTail().bytes]);
 fs.writeFileSync(file.path,bytes);Object.assign(file,{name:'anonymous.jpg',mime:'image/jpeg',size:bytes.length,sha256:sha(bytes)});
 const input=f.input([file]);await f.a.send(input,[file]);await until(()=>f.events.some(x=>x.name==='turn/completed'));
 const calls=f.read().filter(x=>x.method==='session/prompt');assert.equal(calls.length,1);assert.equal(calls[0].sessionId,f.c.nativeId);
 assert.deepEqual(calls[0].prompt.filter((c:any)=>c.type==='image'),[{type:'image',mimeType:file.mime,bytes:file.size,sha256:file.sha256,keys:['type','mimeType','data']}]);
 assert.equal(f.acks.length,1);assert.equal(f.acks[0][0],input.id);assert.equal(f.acks[0][1],f.c.nativeId);
 const receipt=f.events.find(x=>x.name==='gemini/result').data;assert.equal(receipt.inputId,input.id);assert.equal(receipt.sourceOccurrence.rpcId,calls[0].id);
 assert.equal(JSON.stringify(f.events).includes(bytes.toString('base64')),false);assert.equal(f.exits.length,0);
 assert(fs.readFileSync(file.path).equals(bytes));await assert.rejects(f.a.send(input,[file]),/no replay/);
 assert.equal(f.read().filter(x=>x.method==='session/prompt').length,1);
});
for(const [mode,count,text] of [['normal',1,'Inspect'],['echo',1,''],['echo',2,'Two images'],['normal',0,'Text only']] as const)test('actual adapter image wire '+mode+'/'+count,async t=>{
 const f=setup(t,mode);await f.a.start(f.c,f.p,f.cb);const files=Array.from({length:count},f.attachment),input=f.input(files,text);
 await f.a.send(input,files);await until(()=>f.events.some(x=>x.name==='turn/completed'));
 const calls=f.read().filter(x=>x.method==='session/prompt');assert.equal(calls.length,1);const call=calls[0];assert.equal(call.sessionId,f.c.nativeId);
 assert.deepEqual(call.prompt.filter((x:any)=>x.type==='image'),files.map(v=>({type:'image',mimeType:v.mime,bytes:v.size,sha256:v.sha256,keys:['type','mimeType','data']})));
 assert.equal(f.acks.length,1);assert.equal(f.acks[0][0],input.id);assert.equal(f.acks[0][1],f.c.nativeId);
 const receipt=f.events.find(x=>x.name==='gemini/result').data;assert.equal(receipt.sourceOccurrence.rpcId,call.id);assert.equal(receipt.inputId,input.id);
 assert.equal(JSON.stringify(f.events).includes(png.toString('base64')),false);assert.equal(f.exits.length,0);
 await assert.rejects(f.a.send(input,files),/no replay/);assert.equal(f.read().filter(x=>x.method==='session/prompt').length,1);
});
for(const mode of ['cap-off','cap-missing','bad-hash','MIME','truncated','oversize','missing','binding','storage-mismatch','foreign-input','Stop','changed-at-admission'])test('pre-submit '+mode+' has zero outbound prompts/ACKs',async t=>{
 const f=setup(t,mode);await f.a.start(f.c,f.p,f.cb);const file=f.attachment(),input=f.input([file]);
 if(mode==='bad-hash')file.sha256='0'.repeat(64);
 if(mode==='MIME')file.mime='image/jpeg';
 if(mode==='truncated'){const cut=png.subarray(0,-3);fs.writeFileSync(file.path,cut);file.sha256=sha(cut);file.size=cut.length;}
 if(mode==='oversize')file.size=GEMINI_IMAGE_BYTES+1;
 if(mode==='missing')fs.unlinkSync(file.path);
 if(mode==='binding')input.attachments=['foreign-attachment'];
 if(mode==='storage-mismatch')(file as any).storage={logicalBytes:file.size,logicalSha256:'0'.repeat(64)};
 if(mode==='foreign-input')input.conversationId='foreign';
 if(mode==='Stop')f.a.beforeTurn=()=>{throw Error('Owner Stop');};
 if(mode==='changed-at-admission')f.a.beforeTurn=()=>{f.c.nativeId='foreign';};
 await assert.rejects(f.a.send(input,[file]),GeminiTurnNotSubmitted);
 assert.equal(f.read().filter(x=>x.method==='session/prompt').length,0);assert.equal(f.acks.length,0);
});
for(const mode of ['eof','foreign','bad-echo','duplicate-echo'])test('post-write '+mode+' stays unknown/noReplay',async t=>{
 const f=setup(t,mode);await f.a.start(f.c,f.p,f.cb);const file=f.attachment(),input=f.input([file]);
 await f.a.send(input,[file]).catch(()=>{});await until(()=>f.exits.length>0);
 assert.equal(f.events.filter(x=>x.name==='turn/completed').length,0);await assert.rejects(f.a.send(input,[file]));assert.equal(f.read().filter(x=>x.method==='session/prompt').length,1);
 assert.equal(await f.a.quiescent(),false);
 assert.equal(JSON.stringify(f.events).includes(png.toString('base64')),false);
});
test('confirmed Stop cancels sole image prompt once and cannot replay',async t=>{
 const f=setup(t,'cancel');await f.a.start(f.c,f.p,f.cb);const file=f.attachment(),input=f.input([file]);await f.a.send(input,[file]);await f.a.interrupt();
 assert.equal(f.read().filter(x=>x.method==='session/cancel').length,1);assert.equal(f.events.find(x=>x.name==='turn/completed').data.turn.status,'interrupted');await assert.rejects(f.a.send(input,[file]));
});
test('multi-megabyte (>2 MiB, <=20 MiB) JPEG prompt and echo succeed over 32 MiB ACP line reader',async t=>{
 const f=setup(t,'echo');await f.a.start(f.c,f.p,f.cb);
 const pad=Buffer.alloc(60_000,0x41);
 const com=Buffer.concat([Buffer.from([0xff,0xfe,(pad.length+2)>>8,(pad.length+2)&0xff]),pad]);
 // Build a valid ~2.4 MiB JPEG by inserting COM segments right after SOI (FF D8).
 const bigJpeg=Buffer.concat([jpeg.subarray(0,2),...Array.from({length:42},()=>com),jpeg.subarray(2)]);
 assert.ok(bigJpeg.length > 2*1024*1024 && bigJpeg.length < GEMINI_IMAGE_BYTES);
 const file=f.attachment();fs.writeFileSync(file.path,bigJpeg);
 Object.assign(file,{name:'large.jpg',mime:'image/jpeg',size:bigJpeg.length,sha256:sha(bigJpeg)});
 const input=f.input([file],'Inspect large JPEG');await f.a.send(input,[file]);
 await until(()=>f.events.some(x=>x.name==='turn/completed'));
 const calls=f.read().filter(x=>x.method==='session/prompt');assert.equal(calls.length,1);
 assert.deepEqual(calls[0].prompt.filter((c:any)=>c.type==='image'),[{type:'image',mimeType:'image/jpeg',bytes:bigJpeg.length,sha256:file.sha256,keys:['type','mimeType','data']}]);
 assert.equal(f.exits.length,0);
});
test('non-image and mixed file attachments succeed through actual ACP echo, ACK and no-replay',async t=>{
 for(const [mode,withImage,text] of [['echo',false,'Here are the settings'],['cap-off',false,'File without image capability'],['echo',false,''],['echo',true,'Mixed attachments']] as const){
  const f=setup(t,mode);await f.a.start(f.c,f.p,f.cb);
  const txtBytes=Buffer.from('dns=127.0.0.1\n','utf8');
  const txtId=randomUUID(),txtPath=path.join(path.dirname(f.c.cwd),path.basename(f.c.cwd),txtId+'.txt');
  fs.writeFileSync(txtPath,txtBytes);
  const txt={id:txtId,path:txtPath,name:'config-notes.txt',mime:'text/plain',size:txtBytes.length,sha256:sha(txtBytes),createdAt:new Date().toISOString()};
  const img=withImage?f.attachment():null;
  const files=img?[txt,img]:[txt];
  const input=f.input(files,text);
  await f.a.send(input,files);await until(()=>f.events.some(x=>x.name==='turn/completed'));
  const calls=f.read().filter(x=>x.method==='session/prompt');assert.equal(calls.length,1);
  assert.equal(calls[0].prompt[0].type,'text');
  assert(calls[0].prompt[0].text.includes('"config-notes.txt"')&&calls[0].prompt[0].text.includes(txt.sha256));
  assert.equal(calls[0].prompt.filter((c:any)=>c.type==='image').length,withImage?1:0);
  assert.equal(f.acks.length,1);assert.equal(f.exits.length,0);
  await assert.rejects(f.a.send(input,files),/no replay/);
  assert.equal(f.read().filter(x=>x.method==='session/prompt').length,1);
 }
 // Corrupted non-image attachment fails pre-submit with zero outbound prompts
 {
  const f=setup(t,'echo');await f.a.start(f.c,f.p,f.cb);
  const txtBytes=Buffer.from('ok','utf8');
  const txtId=randomUUID(),txtPath=path.join(f.c.cwd,txtId+'.txt');
  fs.writeFileSync(txtPath,txtBytes);
  const bad={id:txtId,path:txtPath,name:'bad.txt',mime:'text/plain',size:txtBytes.length,sha256:'0'.repeat(64),createdAt:new Date().toISOString()};
  await assert.rejects(f.a.send(f.input([bad]),[bad]),(err:any)=>err instanceof GeminiTurnNotSubmitted&&/Gemini attachment not submitted:/.test(err.message));
  assert.equal(f.read().filter(x=>x.method==='session/prompt').length,0);assert.equal(f.acks.length,0);
 }
});
