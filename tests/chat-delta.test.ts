import test from 'node:test';
import assert from 'node:assert/strict';
import {ChatDeltaCache} from '../src/chat-delta.ts';
import {mergeChatDelta} from '../ui/chat-delta.ts';

const message=(id:string,position:number,patch:any={})=>({id,position,text:'Text '+id,status:'streaming',attachments:[],...patch});
test('delta inserts, updates streaming/status/ACK/attachments and removes by stable ID',()=>{
  const cache=new ChatDeltaCache(),a=message('a',1),b=message('b',2),first=cache.page('chat',0,[a,b]);
  assert.deepEqual(first.messages,[a,b]);
  const changed=message('a',1,{text:'Finished',status:'completed',acked:true,attachments:['file']}),c=message('c',3);
  const delta=cache.page('chat',0,[changed,c],first.messageRevision);
  assert.equal('messages' in delta,false);assert.deepEqual(delta.messageDelta,{base:first.messageRevision,upserts:[changed,c],removed:['b']});
  const merged=mergeChatDelta(first,{conversation:{id:'chat'},files:{file:{name:'result'}},...delta});
  assert.deepEqual(merged.messages,[changed,c]);assert.equal(merged.files.file.name,'result');
});

test('no-change version reuses messages array; changed delta preserves untouched objects and position order',()=>{
  const cache=new ChatDeltaCache(),a=message('a',1),c=message('c',3),first=cache.page('chat',0,[a,c]);
  const equal=cache.page('chat',0,[{...a},{...c}],first.messageRevision);
  assert.equal(equal.messageRevision,first.messageRevision);assert.deepEqual(equal.messageDelta.upserts,[]);
  assert.strictEqual(mergeChatDelta(first,equal).messages,first.messages);
  const b=message('b',2),delta=cache.page('chat',0,[a,b,c],first.messageRevision),merged=mergeChatDelta(first,delta);
  assert.deepEqual(merged.messages.map((m:any)=>m.id),['a','b','c']);assert.strictEqual(merged.messages[0],a);assert.strictEqual(merged.messages[2],c);
  assert.strictEqual(mergeChatDelta(first,cache.page('chat',0,[{...a},{...c}])).messages,first.messages);
});

test('unknown base, other window/chat and evicted revisions return full pages without cached raw text',()=>{
  const cache=new ChatDeltaCache({maxVersions:3}),rows=[message('a',1)],first=cache.page('chat',0,rows);
  assert.strictEqual(cache.page('chat',0,rows,'unknown').messages,rows);
  assert.strictEqual(cache.page('chat',1,rows,first.messageRevision).messages,rows);
  assert.strictEqual(cache.page('other',0,rows,first.messageRevision).messages,rows);
  for(let i=0;i<3;i++)cache.page('chat',0,[message('a',1,{text:'revision '+i})]);
  assert.ok(cache.page('chat',0,rows,first.messageRevision).messages);
  const internals=(cache as any).windows as Map<string,Map<string,any>>;
  for(const versions of internals.values())for(const version of versions.values()) {
    assert.deepEqual(Object.keys(version),['fingerprints']);
    for(const [id,value] of version.fingerprints){assert.equal(id,'a');assert.match(value,/^[a-f0-9]{64}$/);}
  }
});

test('key/fingerprint budgets evict LRU and oversized pages never enlarge the cache',()=>{
  const cache=new ChatDeltaCache({maxKeys:2,maxFingerprints:4,maxVersions:3}),rows=[message('a',1),message('b',2)];
  const first=cache.page('one',0,rows);cache.page('two',0,rows);cache.page('three',0,rows);
  assert.deepEqual(cache.stats(),{keys:2,fingerprints:4,versions:2});assert.ok(cache.page('one',0,rows,first.messageRevision).messages);
  const large=Array.from({length:5},(_,i)=>message('large-'+i,i));assert.strictEqual(cache.page('large',0,large).messages,large);
  assert.ok(cache.stats().keys<=2);assert.ok(cache.stats().fingerprints<=4);
  const single=new ChatDeltaCache({maxKeys:2,maxFingerprints:3,maxVersions:3});single.page('one',0,rows);single.page('one',0,rows.map(m=>({...m,status:'completed'})));assert.deepEqual(single.stats(),{keys:1,fingerprints:2,versions:1});
});

test('client rejects stale base and scope conflicts; full fallback replaces rather than merges stale messages',()=>{
  const cache=new ChatDeltaCache(),a=message('a',1),first=cache.page('chat',0,[a]),next=cache.page('chat',0,[message('b',2)],first.messageRevision);
  for(const patch of [{messageChat:'other'},{messageWindow:2},{messageDelta:{...next.messageDelta,base:'stale'}},{conversation:{id:'other'}}])assert.equal(mergeChatDelta(first,{...next,...patch}),null);
  const full=cache.page('chat',0,[message('only',8)]);assert.strictEqual(mergeChatDelta(first,full),full);assert.deepEqual(mergeChatDelta(first,full).messages.map((m:any)=>m.id),['only']);
  const scoped=cache.page('other',0,[a]);assert.strictEqual(mergeChatDelta(first,scoped),scoped);
});

test('stable property order and ID fingerprints catch metadata-only changes while malformed IDs stay full',()=>{
  const cache=new ChatDeltaCache(),a=message('a',1),first=cache.page('chat',0,[a]);
  const reordered=Object.fromEntries(Object.entries(a).reverse());assert.equal(cache.page('chat',0,[reordered],first.messageRevision).messageRevision,first.messageRevision);
  for(const patch of [{status:'completed'},{acked:true},{attachments:['x']}]) {
    const delta=cache.page('chat',0,[{...a,...patch}],first.messageRevision);assert.equal(delta.messageDelta.upserts.length,1);
  }
  assert.ok(cache.page('chat',0,[a,a]).messages);assert.equal(cache.stats().keys,0);
});
