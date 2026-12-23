import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import http from 'node:http';
import readline from 'node:readline';

const root=process.env.AW_DEVICE_REMOVAL_ROOT || fileURLToPath(new URL('..',import.meta.url));
const {taskInstructions}=await import(pathToFileURL(path.join(root,'src/task.ts')).href);
const instructionTools=['update_task','report_task','list_entities','send_work','get_work','report_work','publish_result','start_audit','start_workers','get_workers','cancel_worker'].sort();
const expected=[...instructionTools,'allocate_work_dir','cancel_work','get_audit','start_worker'].sort();

test('ordinary owner and colleague instructions contain no mandatory phone transport',()=>{
  for(const autoContinue of [false,true]) for(const dispatchActivation of [undefined,{workId:'work'}]) {
    const text=taskInstructions({entity:'Fixture',autoContinue,dispatchActivation,task:'Ordinary work'},true);
    assert.doesNotMatch(text,/device_|phone|laptop|serial|adb|\bsu\b/i);
    for(const name of instructionTools) assert.ok(text.includes(name),name);
    assert.match(text,/Handoff\/Memory/);
  }
});

test('real MCP advertises only project tools; removed calls never reach HTTP; supported calls still work',async()=>{
  const calls:any[]=[];
  const server=http.createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    calls.push({url:req.url,body:JSON.parse(body),token:req.headers['x-aw-task-token']});
    res.setHeader('content-type','application/json');res.end(JSON.stringify({recorded:true}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=(server.address() as any).port;
  const child=spawn(process.execPath,[path.join(root,'scripts/task-mcp.mjs'),String(port),'synthetic-chat'],{
    windowsHide:true,stdio:'pipe',env:{...process.env,AW_TASK_PROXY_TOKEN:'synthetic-token'}
  });
  const lines=readline.createInterface({input:child.stdout});
  let next=0;
  const pending=new Map<number,{resolve:(v:any)=>void,reject:(e:Error)=>void,timer:ReturnType<typeof setTimeout>}>();
  lines.on('line',line=>{const value=JSON.parse(line),p=pending.get(value.id);if(p){pending.delete(value.id);clearTimeout(p.timer);p.resolve(value);}});
  const send=(method:string,params:any={})=>new Promise<any>((resolve,reject)=>{
    const id=++next,timer=setTimeout(()=>{pending.delete(id);reject(Error('MCP response timeout'));},5000);
    pending.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  });
  try {
    await send('initialize',{protocolVersion:'2024-11-05'});
    assert.deepEqual((await send('tools/list')).result.tools.map((t:any)=>t.name).sort(),expected);
    for(const name of ['device_status','device_command','device_transfer','device_result']) {
      const result=await send('tools/call',{name,arguments:{key:'old-client-key',args:['get-state']}});
      assert.ok(result.error,name);assert.match(result.error.message,/Unknown tool/);
    }
    assert.equal(calls.length,0);
    const result=await send('tools/call',{name:'update_task',arguments:{title:'Unchanged task tool'}});
    assert.equal(result.error,undefined);assert.equal(calls.length,1);
    assert.deepEqual(calls[0],{url:'/internal/conversations/synthetic-chat/update_task',body:{title:'Unchanged task tool'},token:'synthetic-token'});
    assert.equal(JSON.parse(result.result.content[0].text).recorded,true);
  } finally {
    for(const p of pending.values())clearTimeout(p.timer);
    child.stdin.end();
    await new Promise<void>(resolve=>{if(child.exitCode!==null)resolve();else child.once('exit',()=>resolve());});
    lines.close();await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});
