import test from 'node:test';import assert from 'node:assert/strict';
import {nativePageBinding,nativeReaderKey,nativeRequestCurrent,readBoundNativePage,sameNativePageBinding,prefetchNativePage,selectedNativeTail,initialNativeRows} from './native-reader';
import {mergeNativePage} from './native-history-state';import {WorkspaceConnection} from './connection';
const chat={id:'11111111-1111-4111-8111-111111111111',engine:'codex',profile:'.fixture-a',nativeId:'22222222-2222-4222-8222-222222222222'},binding=nativePageBinding(chat)!;
const page=(extra:any={})=>({pageBinding:binding,messages:[{id:'native:tail',position:2,text:'exact tail',role:'assistant'}],source:{sourceId:'source-a',state:'partial',revision:'source-revision'},snapshot:{source:'source-a',size:20,stamp:1},hasMore:true,cursor:'opaque-cursor',sourceProfile:'.prior-source-profile',...extra});
const deferred=()=>{let resolve!:(value:any)=>void,reject!:(error:any)=>void;const promise=new Promise<any>((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
test('tail staging preserves complete last messages and full page identity; saved anchor never truncates',()=>{
 const rows=Array.from({length:19},(_,i)=>({id:'native:'+i,text:'complete message '+i,position:i}));
 const first=initialNativeRows(rows,true);assert.equal(first.length,6);assert.equal(first.at(-1),rows.at(-1));
 assert.deepEqual(first,rows.slice(-6));assert.equal(rows.length,19);
 assert.equal(initialNativeRows(rows,false),rows);
 assert.equal(initialNativeRows(rows,true,'native:2'),rows);
 assert.equal(initialNativeRows(rows.slice(-3),true).length,3);
});

test('unobserved processes do not hide exact selected history or grant action admission',()=>{
 const observation:any={schemaVersion:1,revision:'display-1',controlRevision:'control-1',observedAt:'2026-11-15T00:00:00Z',
  identity:{projectId:'project',entityId:'entity',entityName:'Lane',conversationId:chat.id,engine:chat.engine,profile:chat.profile,nativeSessionId:chat.nativeId,runId:null},
  execution:{kind:'unknown',state:'unknown',reason:'No process sample'},ownership:{mode:'unknown'},
  policy:{control:{state:'unknown',title:'Checking',reason:'No sample'},task:{items:[]}},
  capabilities:Object.fromEntries(['history','send','steer','interrupt','pauseQueue','resume','transfer'].map(key=>[key,{status:key==='history'?'supported':'unknown',allowed:key==='history'?true:null,reason:'Display only'}]))};
 assert.equal(selectedNativeTail({...chat,currentSession:observation}),true);
 assert.equal(observation.capabilities.send.allowed,null);
 for(const changed of [{nativeId:'other'},{profile:'.other'},{id:'other'},{executionHostId:'remote'}])
  assert.equal(selectedNativeTail({...chat,...changed,currentSession:observation}),false);
 assert.equal(selectedNativeTail({...chat,currentSession:{...observation,capabilities:{...observation.capabilities,history:{status:'unknown',allowed:null,reason:'Unavailable'}}}}),false);
});
test('bound prefetch starts before reader mount and is consumed once without a duplicate GET',async()=>{
 const calls:any[]=[],pending=deferred();
 const prefetch=prefetchNativePage((url:string,init:any)=>{calls.push({url,init});return pending.promise;},chat)!;
 assert.equal(calls.length,1);assert.equal(prefetch.key,nativeReaderKey(chat));
 const first=prefetch.take()!;assert.equal(prefetch.take(),undefined);
 pending.resolve(page());assert.deepEqual((await first).data,page());
 assert.deepEqual(JSON.parse(new URL(calls[0].url,'http://fixture').searchParams.get('binding')!),binding);
});
test('cancelled prefetch cannot publish a late old binding or start fallback',async()=>{
 const pending=deferred();let count=0;
 const prefetch=prefetchNativePage(()=>{count++;return pending.promise;},chat)!;
 const first=prefetch.take()!;prefetch.cancel();pending.reject(Object.assign(Error('obsolete'),{pageOnlyUnavailable:true}));
 assert.equal((await first).data,null);assert.equal(count,1);
 const wrong=prefetchNativePage(async()=>page({pageBinding:{...binding,profile:'other'}}),chat)!;
 assert((await wrong.take()!).error);assert.equal(prefetchNativePage(()=>{}, {...chat,nativeId:''}),null);
});

test('saved binding is exact and never guessed from source profile or missing fields',()=>{
 assert.deepEqual(binding,{conversationId:chat.id,engine:'codex',profile:chat.profile,nativeSessionId:chat.nativeId,executionHostId:null});
 for(const changes of [{id:''},{engine:'unknown'},{profile:''},{nativeId:null},{executionHostId:''}])assert.equal(nativePageBinding({...chat,...changes}),null);
 assert.equal(nativePageBinding({...chat,executionHostId:'remote-host'})?.executionHostId,'remote-host');
 assert.equal(sameNativePageBinding({...binding,profile:'.prior-source-profile'},binding),false);
 assert.equal(sameNativePageBinding({...binding,executionHostId:undefined},binding),false);
});
test('cold page overlaps unresolved detail and is usable only after exact five-field confirmation',async()=>{
 const native=deferred(),detail=deferred(),calls:string[]=[];
 const early=prefetchNativePage((url:string)=>{calls.push(url);return native.promise;},{id:chat.id})!;
 assert.equal(calls.length,1);assert.equal(new URL(calls[0],'http://fixture').searchParams.has('binding'),false);
 native.resolve(page());let published=false;
 const consume=detail.promise.then(confirmed=>early.take(confirmed)!).then(value=>{published=true;return value;});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(published,false);
 detail.resolve(chat);assert.deepEqual((await consume).data,page());assert.equal(early.take(chat),undefined);
});
test('speculative stale binding, unavailable page and cancelled navigation cannot supply any rows',async()=>{
 for(const wrong of [{profile:'.other'},{engine:'claude'},{nativeId:'other'},{id:'other'},{executionHostId:'other'}]){
  const early=prefetchNativePage(async()=>page(),{id:chat.id})!;
  assert.equal((await early.take({...chat,...wrong})!).data,null);
 }
 const unavailable=prefetchNativePage(async()=>{throw Error('unavailable');},{id:chat.id})!;
 assert.equal((await unavailable.take(chat)!).data,null);
 const late=deferred(),cancelled=prefetchNativePage(()=>late.promise,{id:chat.id})!;
 const read=cancelled.take(chat)!;cancelled.cancel();late.resolve(page());assert.equal((await read).data,null);
});
test('reader scope and sequence reject engine/profile/native/chat/host/endpoint changes and superseded reads',()=>{
 const key=nativeReaderKey(chat);assert(nativeRequestCurrent(key,3,key,3));assert(!nativeRequestCurrent(key,2,key,3));
 for(const changes of [{id:'other'},{engine:'claude'},{profile:'.b'},{nativeId:'other'},{executionHostId:'remote'}]){
  const next=nativeReaderKey({...chat,...changes});assert.notEqual(next,key);assert(!nativeRequestCurrent(key,3,next,3));
 }
 assert.notEqual(nativeReaderKey(chat,'/entities/history?a'),nativeReaderKey(chat,'/entities/history?b'));
});
test('page request preserves rows, coverage, cursor and sourceProfile without requesting current observation',async()=>{
 const calls:string[]=[],expected=page();const result=await readBoundNativePage(async(url:string)=>{calls.push(url);return expected;},binding,{cursor:'older + /',indexStatus:true},()=>true);
 assert.equal(result,expected);const query=new URL(calls[0],'http://fixture').searchParams;assert.equal(query.get('view'),'page');assert.equal(query.get('cursor'),'older + /');assert.equal(query.get('indexStatus'),'1');assert.deepEqual(JSON.parse(query.get('binding')!),binding);assert.equal(calls.length,1);
});
test('unavailable source takes exactly one bound full fallback; paging and partial warning survive',async()=>{
 const calls:string[]=[],expected=page({warning:'partial source',nativeIngest:{status:'partial'}});const result=await readBoundNativePage(async(url:string)=>{calls.push(url);if(calls.length===1)throw Object.assign(Error('unavailable'),{pageOnlyUnavailable:true});return expected;},binding,{cursor:'cursor-a'},()=>true);
 assert.equal(calls.length,2);assert.equal(new URL(calls[1],'http://fixture').searchParams.get('view'),null);assert.deepEqual(JSON.parse(new URL(calls[1],'http://fixture').searchParams.get('binding')!),binding);assert.equal(result,expected);
 const merged=mergeNativePage({messages:[{id:'native:later',position:3}],snapshot:expected.snapshot},result,true);assert.deepEqual(merged.messages.map((m:any)=>m.id),['native:tail','native:later']);assert.equal(merged.cursor,expected.cursor);assert.equal(merged.warning,expected.warning);assert.deepEqual(merged.source,expected.source);
});
test('bindingChanged never falls back or applies even if unavailable is also present',async()=>{
 let calls=0;await assert.rejects(readBoundNativePage(async()=>{calls++;throw Object.assign(Error('changed'),{bindingChanged:true,pageOnlyUnavailable:true});},binding,{},()=>true),/changed/);assert.equal(calls,1);
});
test('rebind during full fallback remains an explicit failure with no third request',async()=>{
 let calls=0;await assert.rejects(readBoundNativePage(async()=>{calls++;throw Object.assign(Error(calls===1?'unavailable':'rebound'),calls===1?{pageOnlyUnavailable:true}:{bindingChanged:true});},binding,{},()=>true),/rebound/);assert.equal(calls,2);
});
test('missing or wrong echoed tuple cannot apply a plausible page',async()=>{
 for(const echo of [undefined,null,{...binding,profile:'.b'},{...binding,engine:'claude'},{...binding,nativeSessionId:'other'},{...binding,conversationId:'other'},{...binding,executionHostId:'remote'}])await assert.rejects(readBoundNativePage(async()=>page({pageBinding:echo}),binding,{},()=>true),/was not confirmed/);
});
test('late response after switch/rebind or newer read is discarded before payload application',async()=>{
 for(const next of [{key:nativeReaderKey({...chat,profile:'.b'}),sequence:4},{key:nativeReaderKey(chat),sequence:5}]){
  const request=deferred(),key=nativeReaderKey(chat);let active={key,sequence:4};const reading=readBoundNativePage(()=>request.promise,binding,{},()=>nativeRequestCurrent(key,4,active.key,active.sequence));active=next;request.resolve(page());assert.equal(await reading,null);
 }
});
test('obsolete unavailable response cannot start the legacy fallback',async()=>{
 const request=deferred();let current=true,calls=0;const reading=readBoundNativePage(()=>{calls++;return request.promise;},binding,{},()=>current);current=false;request.reject(Object.assign(Error('unavailable'),{pageOnlyUnavailable:true}));assert.equal(await reading,null);assert.equal(calls,1);
});
test('connection preserves only the two bounded native-read409 flags; other errors keep prior semantics',async()=>{
 const root='/api/conversations/'+chat.id+'/native-history';
 for(const {url,method,status,allowed} of [
  {url:root+'?binding=exact&view=page',method:'GET',status:409,allowed:true},
  {url:root+'?binding=exact',method:'GET',status:409,allowed:true},
  {url:root+'?view=page',method:'GET',status:409,allowed:false},
  {url:root+'?binding=exact',method:'POST',status:409,allowed:false},
  {url:'/api/messages?binding=exact',method:'GET',status:409,allowed:false},
  {url:root+'?binding=exact',method:'GET',status:500,allowed:false},
 ]){
  const client=new WorkspaceConnection((async(url)=>url==='/api/health'?Response.json({ok:true}):Response.json({error:'test',notAccepted:true,pageOnlyUnavailable:true,bindingChanged:true},{status})) as typeof fetch,null);await client.connect();
  await assert.rejects(client.json(url,{method}),(error:any)=>error.notAccepted===true&&(allowed?error.pageOnlyUnavailable===true&&error.bindingChanged===true:!('pageOnlyUnavailable'in error)&&!('bindingChanged'in error)));
 }
});
