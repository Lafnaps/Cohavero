import assert from 'node:assert/strict';
import test from 'node:test';
import type {LaneView} from '../src/lane-view';
import {cancellationLabel} from '../ui/deferred-delivery';
import {groupUnread, readyForOwner} from '../ui/unread-groups';

test('result and standalone Work notices use the supplied audience; holds and legacy history keep their buckets', () => {
  const notice = {kind:'result', unread:true};
  const items = [
    {...notice,topic:'result:a',audience:'owner'}, {...notice,topic:'work:b',audience:'colleague'},
    {...notice,topic:'result:c',audience:'colleague'}, {...notice,topic:'work:d',audience:'owner'},
    {...notice,topic:'result:legacy',chat:'lane'}, {...notice,topic:'result:held',audience:'colleague',held:true},
    {...notice,topic:'native:saved',status:'history'}, {...notice,topic:'work:read',audience:'colleague',unread:false},
  ];
  const {unread,colleague,deferred,history} = groupUnread(items);
  assert.deepEqual(unread.map(i=>i.topic),['result:a','work:d','result:legacy']);
  assert.deepEqual(colleague.map(i=>i.topic),['work:b','result:c']);
  assert.deepEqual(deferred.map(i=>i.topic),['result:held']);
  assert.deepEqual(history.map(i=>i.topic),['native:saved']);
});

test('the ready highlight requires an owner result and an idle, active web lane', () => {
  const idle = {runState:'idle',paused:false,historical:false,externalTerminal:false} as LaneView;
  assert.equal(readyForOwner(1,idle,'idle',false),true);
  assert.equal(readyForOwner(0,idle,'idle',false),false);
  for (const patch of [{paused:true},{historical:true},{externalTerminal:true},...['running','waiting_input','waiting_children','needs_check'].map(runState=>({runState}))])
    assert.equal(readyForOwner(2,{...idle,...patch} as LaneView,'idle',false),false);
  assert.equal(readyForOwner(1,undefined,'idle',false),true);
  assert.equal(readyForOwner(1,undefined,'idle',true),false);
  assert.equal(readyForOwner(1,undefined,'checking',false),false);
});

test('cancellation with a clear-check marker or a native turn keeps the former outcome unknown', () => {
  const cleared = {previousStatus:'sending',hadNativeTurn:false,clearedAt:'2026-11-21T01:00:00Z'};
  const caption = 'Stuck input cleared by owner · previous turn outcome is unconfirmed';
  assert.equal(cancellationLabel({status:'cancelled',nativeTurnId:null,clearCheckCancelled:cleared}),caption);
  assert.equal(cancellationLabel({status:'cancelled',nativeTurnId:'old-turn'}),caption);
  assert.equal(cancellationLabel({status:'cancelled',nativeTurnId:null}),'Cancelled before delivery to engine');
  assert.equal(cancellationLabel({status:'completed',nativeTurnId:'turn'}),null);
});
