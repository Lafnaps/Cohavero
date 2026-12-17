import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {json} from '../src/http.ts';
import {WorkspaceConnection} from '../ui/connection.ts';

test('conditional JSON sends no body for an unchanged GET; changed values and POST remain full',async t=>{
 let value={text:'Hello '.repeat(200)};
 const server=http.createServer((req,res)=>json(res,req.url==='/error'?409:200,value));
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise<void>(r=>server.close(()=>r())));
 const url='http://127.0.0.1:'+(server.address() as any).port;
 const first=await fetch(url);const tag=first.headers.get('etag')!;
 assert.match(tag,/^W\//);assert.equal(Number(first.headers.get('x-json-bytes')),Buffer.byteLength(JSON.stringify(value)));
 assert.deepEqual(await first.json(),value);
 const same=await fetch(url,{headers:{'If-None-Match':tag,'Accept-Encoding':'gzip'}});
 assert.equal(same.status,304);assert.equal((await same.arrayBuffer()).byteLength,0);assert.equal(same.headers.get('etag'),tag);
 value={text:'changed'};
 const changed=await fetch(url,{headers:{'If-None-Match':tag}});assert.equal(changed.status,200);assert.deepEqual(await changed.json(),value);
 const post=await fetch(url,{method:'POST',headers:{'If-None-Match':'*'}});assert.equal(post.status,200);assert.equal(post.headers.get('etag'),null);assert.equal(post.headers.get('cache-control'),'no-store');await post.text();
 const error=await fetch(url+'/error');assert.equal(error.headers.get('etag'),null);assert.equal(error.headers.get('cache-control'),'no-store');await error.text();
});

const value=(data:any,tag='W/"one"',bytes=100)=>Response.json(data,{headers:{ETag:tag,'X-JSON-Bytes':String(bytes)}});
test('client validates GET and reuses parsed object; exact query and POST never reuse it',async()=>{
 const calls:{url:string;method:string;tag:string|null}[]=[];
 const c=new WorkspaceConnection((async(url,init)=>{
   if(url==='/api/health')return Response.json({ok:true});
   const tag=new Headers(init?.headers).get('If-None-Match');calls.push({url:String(url),method:init?.method||'GET',tag});
   return tag?new Response(null,{status:304}):value({items:[String(url)]});
 }) as typeof fetch,null);
 await c.connect();const a=await c.json('/api/results?chat=a');
 assert.equal(await c.json('/api/results?chat=a'),a);
 const b=await c.json('/api/results?chat=b');assert.notDeepEqual(a,b);
 await c.json('/api/results?chat=a',{method:'POST'});
 assert.deepEqual(calls.map(x=>x.tag),[null,'W/"one"',null,null]);
});

test('failed GET does not replace confirmed cache or replay a request',async()=>{
 let fail=false,calls=0;
 const c=new WorkspaceConnection((async(url,init)=>{
   if(url==='/api/health')return Response.json({ok:true});calls++;
   if(fail)return Response.json({error:'busy'},{status:409});
   return new Headers(init?.headers).has('If-None-Match')?new Response(null,{status:304}):value({ok:1});
 }) as typeof fetch,null);
 await c.connect();const first=await c.json('/api/workspace');fail=true;
 await assert.rejects(c.json('/api/workspace'),/busy/);assert.equal(calls,2);
 fail=false;assert.equal(await c.json('/api/workspace'),first);assert.equal(calls,3);
});

test('cache is bounded; caller validators and oversized replies are not retained',async()=>{
 const tags:{url:string;tag:string|null}[]=[];
 const c=new WorkspaceConnection((async(url,init)=>{
   if(url==='/api/health')return Response.json({ok:true});tags.push({url:String(url),tag:new Headers(init?.headers).get('If-None-Match')});
   return value({url},'W/"one"',String(url).includes('large')?5*1024*1024:100);
 }) as typeof fetch,null);
 await c.connect();for(let i=0;i<33;i++)await c.json('/api/items/'+i);
 await c.json('/api/items/0');assert.equal(tags.at(-1)!.tag,null);
 await c.json('/api/large');await c.json('/api/large');assert.equal(tags.at(-1)!.tag,null);
 await c.json('/api/manual',{headers:{'If-None-Match':'external'}});await c.json('/api/manual');assert.equal(tags.at(-1)!.tag,null);
});

test('out-of-order GET completion cannot roll back a newer validator',async()=>{
 let resolve!:(r:Response)=>void,calls=0,last='';
 const c=new WorkspaceConnection((async(url,init)=>{
   if(url==='/api/health')return Response.json({ok:true});calls++;
   if(calls===1)return new Promise<Response>(r=>resolve=r);
   last=new Headers(init?.headers).get('If-None-Match')||'';
   return calls===2?value({version:2},'W/"two"'):new Response(null,{status:304});
 }) as typeof fetch,null);
 await c.connect();const old=c.json('/api/items');const current=await c.json('/api/items');
 resolve(value({version:1},'W/"one"'));await old;
 assert.equal(await c.json('/api/items'),current);assert.equal(last,'W/"two"');
});
