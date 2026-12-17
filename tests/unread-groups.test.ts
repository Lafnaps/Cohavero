import assert from 'node:assert/strict';
import test from 'node:test';
import {groupUnread, matchesUnreadFilter, resultBucket} from '../ui/unread-groups.ts';

test('the two observed residual markers are reminders and Terminal history, not new chat replies',()=>{
  const items=[
    {kind:'result',unread:true,held:true,chat:'current',topic:'result:old',seq:175},
    {kind:'result',unread:true,held:false,chat:null,topic:'native:codex:current',status:'history',seq:35},
    {kind:'result',unread:false,chat:'current',topic:'result:latest',seq:2000},
  ];
  const snapshot=JSON.stringify(items), groups=groupUnread(items);
  assert.deepEqual(Object.fromEntries(Object.entries(groups).map(([key,value])=>[key,value.length])),{unread:0,colleague:0,deferred:1,history:1});
  assert.equal(JSON.stringify(items),snapshot,'classification must never acknowledge or alter receipts');
});

test('manual holds take priority and do not double-count a native result',()=>{
  const native={kind:'result',unread:true,held:true,topic:'native:codex:one',status:'history'};
  assert.equal(resultBucket(native),'deferred');
  assert.equal(matchesUnreadFilter(native,'history'),false);
  assert.equal(matchesUnreadFilter(native,'deferred'),true);
});

test('an unlinked colleague result is not Terminal history, and non-result activity is not unread',()=>{
  assert.equal(resultBucket({kind:'result',unread:true,topic:'work:task'}),'unread');
  assert.equal(resultBucket({kind:'work',unread:true,topic:'work:task'}),null);
  assert.equal(resultBucket({kind:'question',unread:true,chat:'current'}),null);
  assert.equal(resultBucket({kind:'result',unread:false,held:true,topic:'native:one'}),null);
  assert.equal(resultBucket({kind:'result',unread:true,chat:'current',topic:'native:bound'}),'unread');
});
