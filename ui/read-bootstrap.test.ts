import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceConnection, workspaceEvents} from './connection.ts';
import {ResourceRefresh} from './resource-refresh.ts';
import {TaskRefresh} from './task-refresh.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
class Stream {
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  close() { this.closed = true; }
  send(data: unknown) { this.onmessage?.({data: JSON.stringify(data)} as MessageEvent); }
}

test('early detail subscription gap retains catch-up and observes a newly arrived answer',async()=>{
 let revision=1;
 const route='/api/conversations/A?view=chat&window=bounded&direction=tail';
 const c=new WorkspaceConnection((async url=>url==='/api/health'?Response.json({ok:true,eventSeq:1}):
  Response.json({messages:[{id:'answer-'+revision}]})) as typeof fetch,null);
 c.prefetchChat(route); // Snapshot1 captured before a subscriber exists.
 revision=2; // New native answer arrives in the uncovered gap; no SSE was delivered.
 await c.connect();const stream=new Stream();let catchUp=false;
 const close=workspaceEvents(()=>{},(online,needed)=>{if(online)catchUp=!!needed;},c,()=>stream as unknown as EventSource);
 const early=c.json(route);let observedBeforeConnect='';void early.then(data=>{observedBeforeConnect=data.messages[0].id;});
 await tick();const beforeConnect=observedBeforeConnect;
 stream.send({connected:true,seq:2});assert.equal(catchUp,true);
 assert.equal((await early).messages[0].id,'answer-1');
 assert.equal((await c.json(route)).messages[0].id,'answer-2');
 close();c.pause();
 assert.equal(beforeConnect,'answer-1');
});

for(const earlyFirst of [true,false])test(`catch-up fetches a fresh snapshot when ${earlyFirst?'initial':'catch-up'} completes first`,async()=>{
 const route='/api/conversations/A?view=chat&window=bounded';let reads=0,finish!:(response:Response)=>void;
 const initialResponse=new Promise<Response>(resolve=>{finish=resolve;});
 const snapshot=(revision:number)=>Response.json({revision},{headers:{etag:`"${revision}"`,'x-json-bytes':'20'}});
 const c=new WorkspaceConnection((async(url,init)=>{
  if(url==='/api/health')return Response.json({ok:true,eventSeq:1});
  if(url!==route)return Response.json({messages:[]});
  reads++;if(reads===1)return initialResponse;
  if(reads===2)return snapshot(2);
  assert.equal(new Headers(init?.headers).get('If-None-Match'),'"2"');
  return new Response(null,{status:304});
 }) as typeof fetch,null);
 c.prefetchChat(route);await c.connect();const stream=new Stream();let fresh:Promise<any>|undefined;
 const close=workspaceEvents(()=>{},(online,catchUp)=>{if(online&&catchUp)fresh=c.json(route);},c,()=>stream as unknown as EventSource);
 const initial=c.json(route);
 if(earlyFirst){finish(snapshot(1));assert.equal((await initial).revision,1);}
 stream.send({connected:true,seq:2});assert(fresh);
 assert.equal((await fresh).revision,2);assert.equal(reads,2);
 if(!earlyFirst){finish(snapshot(1));assert.equal((await initial).revision,1);}
 // A late initial completion must not replace the newer cache used by a 304.
 assert.equal((await c.json(route)).revision,2);assert.equal(reads,3);
 close();c.pause();
});

test('monotonic SSE seq skips redundant catch-up on clean boot/reconnect and catches up on seq gap or advance', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const c = new WorkspaceConnection((async url => {
    if (url === '/api/health') return Response.json({ok:true, eventSeq: 10, managerEpoch: 'ep-1'});
    return Response.json({ok:true});
  }) as typeof fetch, null);
  await c.connect();
  const streams: Stream[] = [], online: unknown[] = [];
  const close = workspaceEvents(() => {}, (yes, catchUp) => online.push([yes, catchUp]), c, () => {
    const stream = new Stream(); streams.push(stream); return stream as unknown as EventSource;
  });
  // Clean boot: health eventSeq=10 matches connected seq=10 with no pre-stream reads -> no redundant catchUp!
  streams[0].send({connected:true, seq: 10, managerEpoch: 'ep-1'});
  assert.deepEqual(online, [[true, false]]);
  // Normal sequential event 11 -> no gap catchUp
  streams[0].send({seq: 11, topics: ['chat:A'], ids: ['A'], list: false});
  assert.deepEqual(online, [[true, false]]);
  // Skipped sequence gap (11 -> 14) -> triggers immediate catchUp!
  streams[0].send({seq: 14, topics: ['chat:A'], ids: ['A'], list: false});
  assert.deepEqual(online, [[true, false], [true, true]]);
  // Disconnect and reconnect with SAME seq 14 -> no redundant catchUp!
  streams[0].onerror?.(); await tick(); t.mock.timers.tick(2000); await tick();
  streams[1].send({connected:true, seq: 14, managerEpoch: 'ep-1'});
  assert.deepEqual(online.filter(x => (x as boolean[])[0]), [[true, false], [true, true], [true, false]]);
  // Disconnect and reconnect with ADVANCED seq 16 -> catchUp required! (backoff doubled 2000 -> 4000ms)
  streams[1].onerror?.(); await tick(); t.mock.timers.tick(4000); await tick();
  streams[2].send({connected:true, seq: 16, managerEpoch: 'ep-1'});
  assert.deepEqual(online.filter(x => (x as boolean[])[0]), [[true, false], [true, true], [true, false], [true, true]]);
  close(); c.pause();
});

test('actual SSE reconnect after a failed initial load triggers catch-up and never replays the GET', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let reads = 0;
  const c = new WorkspaceConnection((async url => {
    if (url === '/api/health') return Response.json({ok:true});
    reads++; return reads === 1 ? Response.json({error:'fixture failed'}, {status:409}) : Response.json({ok:true});
  }) as typeof fetch, null);
  await c.connect(); const streams: Stream[] = [], online: unknown[] = [];
  const close = workspaceEvents(() => {}, (yes, catchUp) => online.push([yes,catchUp]), c, () => {
    const stream = new Stream(); streams.push(stream); return stream as unknown as EventSource;
  });
  const first = c.json('/api/catalog');
  await assert.rejects(first, {message:'fixture failed'}); assert.equal(reads,1);
  streams[0].send({connected:true});
  streams[0].onerror?.(); await tick(); t.mock.timers.tick(2000); await tick();
  assert.equal(streams.length, 2); streams[1].send({connected:true});
  assert.deepEqual(online.filter(x => (x as boolean[])[0]), [[true,true],[true,true]]);
  assert.equal(reads,1); // Only the consumer chooses a new read.
  assert.deepEqual(await c.json('/api/catalog'), {ok:true}); close(); c.pause();
});

test('resource first handshake adds no second GET; real changes during GET and reconnect remain invalidations', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const target = new EventTarget(), visibility = new EventTarget();
  let reads = 0, finish!: () => void;
  const resource = new ResourceRefresh(async () => {
    reads++; if (reads === 1) await new Promise<void>(resolve => {finish = resolve;});
  }, {target,visibility,visible:()=>true,poll:false,minGap:0,online:false,chat:'B',topics:['chat:B']});
  t.mock.timers.tick(0); await tick(); assert.equal(reads,1);
  target.dispatchEvent(new CustomEvent('aw-resource-stream', {detail:{online:true,catchUp:false}}));
  finish(); await tick(); t.mock.timers.tick(0); await tick(); assert.equal(reads,1);
  target.dispatchEvent(new CustomEvent('aw-resource', {detail:{topics:['chat:A'],ids:['A'],list:false}}));
  t.mock.timers.tick(0); await tick(); assert.equal(reads,1);
  target.dispatchEvent(new CustomEvent('aw-resource', {detail:{topics:['chat:B'],ids:['B'],list:false}}));
  t.mock.timers.tick(0); await tick(); assert.equal(reads,2);
  target.dispatchEvent(new CustomEvent('aw-resource-stream', {detail:{online:true,catchUp:true}}));
  t.mock.timers.tick(0); await tick(); assert.equal(reads,3); resource.dispose();
});

test('task invalidations before dispatch are covered, changes after dispatch still get a follow-up', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let reads = 0, releaseGate!: () => void, finishGet!: () => void;
  const gate = new Promise<void>(resolve => {releaseGate = resolve;});
  const queue = new TaskRefresh(async () => {
    if (reads === 0) await gate;
    queue.coverPending(); reads++;
    if (reads === 1) await new Promise<void>(resolve => {finishGet = resolve;});
  }, () => true, () => 0, 0);
  queue.request(); t.mock.timers.tick(0); await tick();
  queue.request(); queue.request(); releaseGate(); await tick(); assert.equal(reads,1);
  queue.request(); finishGet(); await tick(); t.mock.timers.tick(0); await tick();
  assert.equal(reads,2); queue.dispose();
});

test('prefetchChat with matching X-Event-Seq skips redundant cold-boot catchUp, while newer seq still catches up', async () => {
  const route = '/api/conversations/A?view=chat&window=bounded&direction=tail';
  // Case 1: prefetchChat returns X-Event-Seq: 7, health returns eventSeq: 7, SSE handshake returns seq: 7 -> catchUp = false!
  const c1 = new WorkspaceConnection((async (url) => {
    if (url === '/api/health') return Response.json({ok: true, eventSeq: 7, managerEpoch: 'ep-1'});
    return Response.json({messages: []}, {headers: {'x-event-seq': '7', 'x-manager-epoch': 'ep-1'}});
  }) as typeof fetch, null);
  c1.prefetchChat(route);
  await c1.connect();
  await c1.json(route);
  const s1 = new Stream();
  let catchUp1: boolean | undefined;
  const close1 = workspaceEvents(() => {}, (online, needed) => { if (online) catchUp1 = needed; }, c1, () => s1 as unknown as EventSource);
  s1.send({connected: true, seq: 7, managerEpoch: 'ep-1'});
  assert.equal(catchUp1, false);
  close1(); c1.pause();

  // Case 2: prefetchChat returned X-Event-Seq: 7, then SSE handshake arrives with seq: 8 -> catchUp = true!
  const c2 = new WorkspaceConnection((async (url) => {
    if (url === '/api/health') return Response.json({ok: true, eventSeq: 8, managerEpoch: 'ep-1'});
    return Response.json({messages: []}, {headers: {'x-event-seq': '7', 'x-manager-epoch': 'ep-1'}});
  }) as typeof fetch, null);
  c2.prefetchChat(route);
  await c2.connect();
  await c2.json(route);
  const s2 = new Stream();
  let catchUp2: boolean | undefined;
  const close2 = workspaceEvents(() => {}, (online, needed) => { if (online) catchUp2 = needed; }, c2, () => s2 as unknown as EventSource);
  s2.send({connected: true, seq: 8, managerEpoch: 'ep-1'});
  assert.equal(catchUp2, true);
  close2(); c2.pause();
});
