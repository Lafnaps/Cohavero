import test from 'node:test';
import assert from 'node:assert/strict';
import {automaticChatReceipts, chatUnread, resetAutomaticReceiptAttempts, sendReadReceipts} from '../ui/chat-read-receipt.ts';
import {connectionUnavailableMessage} from '../ui/connection.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';

const item = (topic:string, extra:any = {}) => ({topic,seq:1,chat:'current',kind:'result',unread:true,
  held:false,createdAt:'2026-10-27T09:00:00Z',...extra});
const eventWindow = new EventTarget();
(globalThis as any).window = eventWindow;

test('read watermark consumes accumulated answers only in this confirmed chat', () => {
  const items = [item('old'),item('held',{held:true}),item('foreign',{chat:'other'}),
    item('native',{chat:undefined}),item('question',{kind:'question'}),item('work',{kind:'work'}),
    item('future',{createdAt:'2026-10-27T10:00:00Z'}),item('invalid',{createdAt:'unknown'}),item('read',{unread:false})];
  assert.deepEqual(chatUnread(items,'current').map(x=>x.topic),['old','held','future','invalid']);
  assert.deepEqual(automaticChatReceipts(items,'current','2026-10-27T09:30:00Z').map(x=>x.topic),['old']);
  assert.deepEqual(automaticChatReceipts(items,'current',''),[]);
  assert.deepEqual(automaticChatReceipts(items,'other','2026-10-27T09:30:00Z').map(x=>x.topic),['foreign']);
});

test('batch API retains held versions, newer results and unresolved questions', async () => {
  const store = new Store(':memory:');
  const insights = new WorkspaceInsights(store,new WorkspaceMail(store));
  try {
    for(let i=0;i<650;i++)insights.notice('batch:'+i,{...item('batch:'+i)},i);
    insights.notice('batch:question',{...item('batch:question',{kind:'question'})},1);
    let all = insights.attention();
    const held = all.find(x=>x.topic==='batch:5')!;
    insights.acknowledge([held],true);
    const snapshot = automaticChatReceipts(insights.attention(),'current','2026-10-27T09:30:00Z');
    const stale = snapshot.find(x=>x.topic==='batch:9')!;
    // A newer version arrives after the visible snapshot was captured.
    insights.notice(stale.topic,{...item(stale.topic)},'new version');
    const calls:any[]=[];
    await sendReadReceipts(async(url,data)=>{
      assert.equal(url,'/insights/read');calls.push(data);
      insights.acknowledge(data.items,data.unread,data.automatic);return {ok:true};
    },snapshot,{automatic:true});
    assert.deepEqual(calls.map(x=>x.items.length),[500,149]);
    all=insights.attention();
    assert.deepEqual(all.filter(x=>x.kind==='result'&&x.unread).map(x=>x.topic).sort(),['batch:5','batch:9']);
    assert.equal(all.find(x=>x.topic==='batch:question')!.kind,'question');
    assert.equal(all.find(x=>x.topic==='batch:question')!.unread,true);
    await sendReadReceipts(async(_url,data)=>insights.acknowledge(data.items,data.unread,data.automatic),chatUnread(all,'current'));
    assert.deepEqual(insights.attention().filter(x=>x.kind==='result'&&x.unread).map(x=>x.topic),['batch:5']);
    await sendReadReceipts(async(_url,data)=>insights.acknowledge(data.items,data.unread,data.automatic,data.clearReminders),
      [held],{clearReminders:true});
    assert.equal(insights.attention().filter(x=>x.kind==='result'&&x.unread).length,0);
    assert.equal(insights.attention().find(x=>x.topic==='batch:5')!.held,false);
  } finally {store.close();}
});

test('unknown automatic receipt is not replayed, while a new version and explicit manual read are independent', async () => {
  let calls=0;
  const post=async()=>{calls++;throw Error('lost acknowledgement');};
  await assert.rejects(()=>sendReadReceipts(post,[{topic:'unknown',seq:1}],{automatic:true}));
  assert.equal(await sendReadReceipts(post,[{topic:'unknown',seq:1}],{automatic:true}),0);
  assert.equal(calls,1);
  await assert.rejects(()=>sendReadReceipts(post,[{topic:'unknown',seq:2}],{automatic:true}));
  assert.equal(calls,2);
  assert.equal(await sendReadReceipts(async()=>{calls++;},[{topic:'unknown',seq:1}]),1);
  assert.equal(calls,3);
});

test('moving away stops subsequent batches and sends only topic/version fields', async () => {
  let active=true;const calls:any[]=[];
  await sendReadReceipts(async(_url,data)=>{calls.push(data);active=false;},
    Array.from({length:700},(_,i)=>item('switch:'+i)),{automatic:true,canContinue:()=>active});
  assert.equal(calls.length,1);assert.equal(calls[0].items.length,500);
  assert.deepEqual(Object.keys(calls[0].items[0]),['topic','seq']);
  assert.equal(calls[0].automatic,true);assert.equal(calls[0].unread,false);
});

test('explicit bulk read is independent of automatic attempts and preserves a concurrent manual hold', async () => {
  const store=new Store(':memory:');
  const insights=new WorkspaceInsights(store,new WorkspaceMail(store));
  try {
    insights.notice('bulk:held-later',item('bulk:held-later'),1);
    insights.notice('bulk:newer',item('bulk:newer'),1);
    const snapshot=insights.attention();
    const held=snapshot.find(i=>i.topic==='bulk:held-later')!;
    await assert.rejects(()=>sendReadReceipts(async()=>{throw Error('old automatic uncertainty');},[held],{automatic:true}));
    insights.acknowledge([held],true);
    insights.notice('bulk:newer',item('bulk:newer'),'new version');
    const calls:any[]=[],events:any[]=[];
    const listener=(event:Event)=>events.push((event as CustomEvent).detail);
    eventWindow.addEventListener('aw-insights-read',listener);
    try {
      await sendReadReceipts(async(_url,data)=>{calls.push(data);insights.acknowledge(data.items,data.unread,data.automatic);},snapshot,{preserveHeld:true});
    } finally {eventWindow.removeEventListener('aw-insights-read',listener);}
    assert.equal(calls.length,1);assert.equal(calls[0].items.length,2);
    assert.equal(calls[0].automatic,false,'the bulk action is an explicit user request');
    assert.equal(events[0].automatic,true,'the browser preserves concurrent holds in its read projection');
    const after=insights.attention();
    assert(after.find(i=>i.topic===held.topic)!.held);
    assert(after.find(i=>i.topic==='bulk:newer')!.unread);
    assert(after.find(i=>i.topic==='bulk:newer')!.seq!==snapshot.find(i=>i.topic==='bulk:newer')!.seq);
  } finally {store.close();}
});

test('gateway restart (502/503) and offline gate failures release automatic lock for safe retry', async () => {
  let calls = 0;
  const gateway503 = async () => {
    calls++;
    throw Object.assign(new Error('Service Unavailable'), {status: 503});
  };
  await assert.rejects(() => sendReadReceipts(gateway503, [{topic: 'restart:503', seq: 10}], {automatic: true}));
  assert.equal(calls, 1);
  assert.equal(await sendReadReceipts(async () => { calls++; return {ok: true}; }, [{topic: 'restart:503', seq: 10}], {automatic: true}), 1);
  assert.equal(calls, 2);

  const offlineGate = async () => {
    calls++;
    throw new Error(connectionUnavailableMessage);
  };
  await assert.rejects(() => sendReadReceipts(offlineGate, [{topic: 'restart:offline', seq: 11}], {automatic: true}));
  assert.equal(calls, 3);
  assert.equal(await sendReadReceipts(async () => { calls++; return {ok: true}; }, [{topic: 'restart:offline', seq: 11}], {automatic: true}), 1);
  assert.equal(calls, 4);
});

test('recovery reset clears stuck automatic lock after confirmed reconnect while ordinary unknown errors remain non-replayed', async () => {
  let calls = 0;
  const lost = async () => {
    calls++;
    throw new Error('ambiguous transport failure');
  };
  await assert.rejects(() => sendReadReceipts(lost, [{topic: 'recover:1', seq: 20}], {automatic: true}));
  assert.equal(await sendReadReceipts(lost, [{topic: 'recover:1', seq: 20}], {automatic: true}), 0);
  assert.equal(calls, 1);
  resetAutomaticReceiptAttempts();
  assert.equal(await sendReadReceipts(async () => { calls++; return {ok: true}; }, [{topic: 'recover:1', seq: 20}], {automatic: true}), 1);
  assert.equal(calls, 2);
});
