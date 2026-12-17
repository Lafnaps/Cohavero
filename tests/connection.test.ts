import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceConnection,connectionUnavailableMessage,connectionErrorText} from '../ui/connection.ts';
const ok = () => Response.json({ok:true});
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('permission gate waits for a single probe without timeout; callers cannot start API requests',async(t)=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let resolve!: (value: Response) => void, calls=0, signal:AbortSignal | undefined;
  const c=new WorkspaceConnection((async(_url,init)=>{calls++;signal=init?.signal as AbortSignal;return new Promise<Response>(r=>resolve=r);}) as typeof fetch);
  const first=c.connect();assert.equal(c.connect(),first);
  await assert.rejects(c.json('/api/catalog'),{message:connectionUnavailableMessage});
  t.mock.timers.tick(120000);await tick();assert.equal(calls,1);assert.equal(signal!.aborted,false);
  resolve(ok());await first;assert.equal(c.snapshot().phase,'ready');
});

test('denial stops all automatic polling; explicit retry recovers',async(t)=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0,denied=true;
  const c=new WorkspaceConnection((async()=>{calls++;if(denied)throw new TypeError('NetworkError');return ok();}) as typeof fetch);
  await c.connect();assert.equal(c.snapshot().phase,'paused');
  c.online();c.recover();
  for(let n=0;n<30;n++)await assert.rejects(c.json('/api/catalog'));
  t.mock.timers.tick(300000);await tick();assert.equal(calls,1);
  denied=false;await c.connect();assert.equal(calls,2);assert.equal(c.snapshot().phase,'ready');
});

test('a failed POST is ambiguous and never replayed, including after reconnect',async()=>{
  const requests:string[]=[];
  const c=new WorkspaceConnection((async(url,init)=>{requests.push((init?.method||'GET')+' '+url);if(init?.method==='POST')throw new TypeError('lost response');return ok();}) as typeof fetch);
  await c.connect();
  await assert.rejects(c.json('/api/messages',{method:'POST'}),(error:any)=>!error.notSent && !error.notAccepted);
  assert.equal(c.snapshot().phase,'ready');assert.equal(c.snapshot().everReady,true);
  await c.connect();await tick();assert.equal(requests.filter(r=>r.startsWith('POST')).length,1);
  assert.equal(requests.filter(r=>r==='GET /api/health').length,2);
});

test('caller aborts and HTTP errors do not become network permission failures',async()=>{
  let fail=false;
  const c=new WorkspaceConnection((async(url,init)=>{
    if(url==='/api/health')return ok();
    if(init?.signal?.aborted)throw new DOMException('aborted','AbortError');
    if(fail)return Response.json({error:'busy',notAccepted:true},{status:409});
    return ok();
  }) as typeof fetch);
  await c.connect();const controller=new AbortController();controller.abort();
  await assert.rejects(c.json('/api/catalog',{signal:controller.signal}));assert.equal(c.snapshot().phase,'ready');
  fail=true;await assert.rejects(c.json('/api/messages'),{notAccepted:true});assert.equal(c.snapshot().phase,'ready');
});

test('suspected interruption checks health immediately once; only failed health closes the gate',async(t)=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0;
  const c=new WorkspaceConnection((async()=>{calls++;return calls===2?Response.json({error:'starting'},{status:503}):ok();}) as typeof fetch);
  await c.connect();const first=c.recover();assert.equal(c.recover(),first);
  assert.equal(c.snapshot().phase,'ready');assert.equal(calls,2);await first;
  assert.equal(c.snapshot().phase,'recovering');await assert.rejects(c.json('/api/catalog'));
  t.mock.timers.tick(1999);await tick();
  assert.equal(calls,2);assert.equal(c.snapshot().phase,'recovering');
  t.mock.timers.tick(1);await tick();
  assert.equal(calls,3);assert.equal(c.snapshot().phase,'ready');
});

test('cancelled or obsolete responses cannot override a new connection',async()=>{
  let resolve!: (value:Response)=>void,calls=0;
  const c=new WorkspaceConnection((async()=>++calls===1?new Promise<Response>(r=>resolve=r):ok()) as typeof fetch);
  const old=c.connect();c.cancel();await c.connect();resolve(Response.json({ok:false}));await old;
  assert.equal(c.snapshot().phase,'ready');assert.equal(calls,2);
});

test('a response-body network failure does not close a healthy HTTP connection',async()=>{
  let bodyFailure=false;
  const c=new WorkspaceConnection((async(url)=>{
    if(url==='/api/health')return ok();
    return {ok:true,json:async()=>{if(bodyFailure)throw new TypeError('connection lost reading body');return {};}} as Response;
  }) as typeof fetch);
  await c.connect();bodyFailure=true;await assert.rejects(c.json('/api/catalog'));
  assert.equal(c.snapshot().phase,'ready');c.online();await tick();assert.equal(c.snapshot().phase,'ready');
});

test('persisted gate errors describe the current connection without naming an unavailable button',()=>{
  for(const error of [connectionUnavailableMessage]){
    assert.match(connectionErrorText(error,'ready'),/^Connection restored/);
    assert.match(connectionErrorText(error,'connecting'),/^Connection is recovering/);
    assert.match(connectionErrorText(error,'paused'),/^Connection paused/);
    for(const state of ['idle','connecting','recovering','paused','ready'] as const)
      assert(!/\bConnect\b/.test(connectionErrorText(error,state)));
  }
  assert.equal(connectionErrorText('Operation outcome is unknown','ready'),'Operation outcome is unknown');
});

test('pre-fetch local gate refusal marks localGateBlocked without setting notAccepted/notSent; post-fetch transport failure stays ambiguous', async () => {
  let posts = 0;
  const c = new WorkspaceConnection((async (url, init) => {
    if (url === '/api/health') return ok();
    posts++;
    throw new TypeError('connection dropped mid-flight');
  }) as typeof fetch);
  // Pre-fetch (phase === 'idle'): blocked locally before any fetch(), localGateBlocked === true, notAccepted/notSent absent
  await assert.rejects(
    c.json('/api/conversations/chat-1/messages', {method: 'POST', body: '{}'}),
    (e: any) => e.message === connectionUnavailableMessage && e.localGateBlocked === true && !e.notAccepted && !e.notSent,
  );
  assert.equal(posts, 0);
  // Post-fetch transport drop: NOT localGateBlocked, stays ambiguous unknown
  await c.connect();
  await assert.rejects(
    c.json('/api/conversations/chat-1/messages', {method: 'POST', body: '{}'}),
    (e: any) => e.requestFailure === 'transport' && !e.localGateBlocked && !e.notAccepted && !e.notSent,
  );
  assert.equal(posts, 1);
});
