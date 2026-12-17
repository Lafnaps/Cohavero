import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceConnection} from './connection.ts';

const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));

test('ordinary display GETs dispatch immediately without artificial FirstContent/ReadBootstrap delays',async()=>{
  const calls:string[]=[];
  const client=new WorkspaceConnection((async(url)=>{
    calls.push(String(url));
    return Response.json({ok:true,url:String(url),eventSeq:5});
  }) as typeof fetch,null);
  await client.connect();
  const [catalog,summary,tasks]=await Promise.all([
    client.json('/api/catalog'),
    client.json('/api/workspace?view=summary'),
    client.json('/api/conversations/a/tasks'),
  ]);
  assert.equal(catalog.url,'/api/catalog');
  assert.equal(summary.url,'/api/workspace?view=summary');
  assert.equal(tasks.url,'/api/conversations/a/tasks');
  assert.deepEqual(calls,['/api/health','/api/catalog','/api/workspace?view=summary','/api/conversations/a/tasks']);
  client.pause();
});

test('early detail and bounded native page overlap health without duplicate reads or bypassing readiness/catch-up',async()=>{
 const calls:string[]=[],route='/api/conversations/A?view=chat&window=bounded&direction=tail';
 let answer!:(response:Response)=>void;
 const response=new Promise<Response>(resolve=>{answer=resolve;});
 const native='/api/conversations/A/native-history?progress=1&view=page';
 const client=new WorkspaceConnection((async(url)=>{calls.push(String(url));return url==='/api/health'?Response.json({ok:true,eventSeq:1}):url===native?Response.json({pageBinding:{conversationId:'A'},messages:[]}):response;}) as typeof fetch,null);
 client.prefetchChat(route);assert.deepEqual(calls,[route,native]);
 await assert.rejects(client.json('/api/conversations/A/messages',{method:'POST'}));
 assert.equal(calls.length,2);
 await client.connect();assert.equal(client.observeStreamHandshake(1),true,'Early prefetch before subscribe must trigger catch-up');
 const read=client.json(route);answer(Response.json({conversation:{id:'A',currentSession:null},messages:[]}));
 assert.equal((await read).conversation.id,'A');assert.equal(calls.filter(x=>x===route).length,1);
 assert.equal((await client.json(native)).pageBinding.conversationId,'A');assert.equal(calls.filter(x=>x===native).length,1);
 client.pause();
});

test('cancelled connection discards early data and never primes an effectful route',async()=>{
 let earlySignal:AbortSignal|undefined;const calls:string[]=[];
 const client=new WorkspaceConnection((async(url,init)=>{calls.push(String(url));earlySignal=init?.signal as AbortSignal;return Response.json({old:true});}) as typeof fetch,null);
 client.prefetchChat('/api/conversations/A/run-conflict');assert.equal(calls.length,0);
 client.prefetchChat('/api/conversations/A?view=chat&window=bounded');assert.equal(calls.length,2);
 client.pause();assert.equal(earlySignal?.aborted,true);
 await assert.rejects(client.json('/api/conversations/A?view=chat&window=bounded'));
});

test('concurrent consumer cannot claim the same early response',async()=>{
 const route='/api/conversations/A?view=chat&window=bounded';let reads=0,finish!:(response:Response)=>void;
 const first=new Promise<Response>(resolve=>{finish=resolve;});
 const c=new WorkspaceConnection((async url=>url==='/api/health'?Response.json({ok:true}):url===route?++reads===1?first:Response.json({revision:reads}):Response.json({messages:[]})) as typeof fetch,null);
 c.prefetchChat(route);await c.connect();let consumed=false;
 const initial=c.json(route).then(data=>{consumed=true;return data;});
 const concurrent=c.json(route);finish(Response.json({revision:1}));
 await tick();
 assert.equal((await initial).revision,1);assert.equal((await concurrent).revision,2);assert.equal(consumed,true);c.pause();
});

test('already aborted consumer cannot claim the saved response',async()=>{
 const route='/api/conversations/A?view=chat&window=bounded';let reads=0;
 const c=new WorkspaceConnection((async url=>url==='/api/health'?Response.json({ok:true}):Response.json({revision:++reads})) as typeof fetch,null);
 c.prefetchChat(route);await c.connect();const cancel=new AbortController();cancel.abort();
 await assert.rejects(c.json(route,{signal:cancel.signal}),{name:'AbortError'});
 const read=c.json(route);
 assert.equal((await read).revision,1);assert.equal(reads,2);c.pause();
});

for(const pause of [false,true])test(`${pause?'pause':'consumer cancellation'} discards claimed prefetches and permits no stale publish`,async()=>{
 const route='/api/conversations/A?view=chat&window=bounded',native='/api/conversations/A/native-history?progress=1&view=page';
 const signals:AbortSignal[]=[];
 const c=new WorkspaceConnection((async(url,init)=>{
  if(url==='/api/health')return Response.json({ok:true});
  if(signals.length>=2)return Response.json({fresh:true});
  const signal=init!.signal!;signals.push(signal);
  return new Promise<Response>((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
 }) as typeof fetch,null);
 c.prefetchChat(route);await c.connect();const cancel=new AbortController();
 const a=c.json(route,{signal:cancel.signal}),b=c.json(native);
 const rejected=Promise.all([assert.rejects(a,{name:'AbortError'}),assert.rejects(b,{name:'AbortError'})]);
 await tick();if(pause)c.pause();else cancel.abort();
 await rejected;
 assert(signals.every(signal=>signal.aborted));
 if(pause)await assert.rejects(c.json(route));else assert.equal((await c.json(route)).fresh,true);
 c.pause();
});

for(const pause of [false,true])test(`${pause?'pause/reconnect':'consumer abort'} during the early body read cannot publish or cache it`,async()=>{
 const route='/api/conversations/A?view=chat&window=bounded';let finish!:(data:unknown)=>void,reading=false;
 const body=new Promise(resolve=>{finish=resolve;}),response=Response.json({old:true});
 response.json=()=>{reading=true;return body;};
 const c=new WorkspaceConnection((async url=>url==='/api/health'?Response.json({ok:true}):url===route?response:Response.json({messages:[]})) as typeof fetch,null);
 c.prefetchChat(route);await c.connect();const cancel=new AbortController();
 const read=c.json(route,{signal:cancel.signal}),rejected=assert.rejects(read,{name:'AbortError'});
 await tick();assert.equal(reading,true);
 if(pause){c.pause();await c.connect();}else cancel.abort();
 finish({old:true});await rejected;c.pause();
});
