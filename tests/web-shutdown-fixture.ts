import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
assert(process.env.AW_TEST_ROOT);
const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'web-shutdown-'));
let writes=0;
const upstream=http.createServer((req,res)=>{
  req.on('error',()=>{});
  if(req.url==='/api/hold') {writes++;res.once('close',()=>writes--);req.resume();return;}
  if(req.url==='/api/stream'){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: ready\n\n');return;}
  res.end('private');
});
await new Promise<void>(r=>upstream.listen(0,'127.0.0.1',r));
const reserved=http.createServer();await new Promise<void>(r=>reserved.listen(0,'127.0.0.1',r));
const port=(reserved.address() as any).port;await new Promise<void>(r=>reserved.close(()=>r()));
const cfg:any={testMode:true,port,managerPort:(upstream.address() as any).port,host:'127.0.0.1',node:process.execPath};
for(const key of ['runtime','work','cache','projects','userRoot','kit','assets']){cfg[key]=path.join(root,key);fs.mkdirSync(cfg[key]);}
fs.writeFileSync(path.join(cfg.assets,'index.html'),'fixture');
const config=path.join(root,'config.json');fs.writeFileSync(config,JSON.stringify(cfg));
const python=process.env.AW_TEST_PYTHON||(process.platform==='win32'?'C:\\Program Files\\Python314\\python.exe':'python3');
const child=spawn(python,['-B',path.resolve('scripts/guardian.py'),'--config',config,'--role','web'],{windowsHide:true,stdio:'pipe'});
let logs='';child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);
const exit=new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
const base='http://127.0.0.1:'+port;
const proof:any={accepted:false,checks:[],cloudCalls:0};
const request=(route:string,options:RequestInit={})=>fetch(base+route,{...options,signal:AbortSignal.timeout(5000)});
async function until(fn:()=>any){for(let i=0;i<150;i++){if(await fn())return;await new Promise(r=>setTimeout(r,20));}throw Error('fixture timed out '+logs);}
let hold:http.ClientRequest|undefined,stream:http.ClientRequest|undefined;
try {
  await until(async()=>{try{return (await request('/')).status===200;}catch{return false;}});
  assert.equal((await request('/internal/shutdown')).status,405);proof.checks.push('GET rejected');
  assert.equal((await request('/internal/shutdown',{method:'POST',headers:{Origin:'http://other.invalid'},body:'{}'})).status,403);proof.checks.push('foreign Origin rejected');
  assert.equal((await request('/internal/shutdown',{method:'POST',body:'[]'})).status,400);proof.checks.push('invalid body rejected');
  hold=http.request(base+'/api/hold',{method:'POST'});hold.on('error',()=>{});hold.write('partial');
  await until(()=>writes===1);
  assert.equal((await request('/internal/shutdown',{method:'POST',body:'{}'})).status,409);proof.checks.push('active upload preserved');
  assert.equal((await request('/')).status,200);
  hold.destroy();await until(()=>writes===0);
  await new Promise<void>((resolve,reject)=>{stream=http.get(base+'/api/stream',res=>{res.once('data',()=>resolve());res.on('error',()=>{});});stream.on('error',reject);});
  const response=await request('/internal/shutdown',{method:'POST',body:'{}'});assert.equal(response.status,200);
  const ack:any=await response.json();const metadata=JSON.parse(fs.readFileSync(path.join(cfg.runtime,'web-process.json'),'utf8'));
  assert.equal(ack.pid,metadata.pid);assert.equal(metadata.guardianPid,child.pid);proof.checks.push('ack identifies owned web');
  proof.guardianExit=await Promise.race([exit,new Promise((_,reject)=>setTimeout(()=>reject(Error('guardian remained alive')),7000).unref())]);
  assert.equal(proof.guardianExit,0);assert.throws(()=>process.kill(metadata.pid,0));proof.checks.push('SSE closed and both owned processes exited');
  proof.accepted=true;
} finally {
  hold?.destroy();stream?.destroy();upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));
  if(child.exitCode===null && child.signalCode===null){child.kill();await exit;}
}
if(process.env.AW_EVIDENCE){fs.mkdirSync(process.env.AW_EVIDENCE,{recursive:true});fs.writeFileSync(path.join(process.env.AW_EVIDENCE,'web-shutdown.json'),JSON.stringify(proof,null,2));}
console.log(JSON.stringify(proof));
