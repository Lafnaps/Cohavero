import test from 'node:test';
import assert from 'node:assert/strict';
import {observeCurrentSession} from '../src/current-session';
import {projectCurrentPolicy} from '../src/current-session';
import {eligibilityDecision} from '../src/lane-availability';
import {conversationControlState} from './lane-status-view';
import {canCancelPendingWork, pendingDeliverySnapshot, pendingWorkCancelPayload} from './pending-delivery-state';
import {composerPrimary} from './interface-state';
import {queuedDeliveryLabel} from './deferred-delivery';
import {resumeAction} from './activity-state';

function fixture(code:any='READY',status='idle',running=false) {
  const chat:any={id:'chat',project:'project',entity:'Lane',status,engine:'codex',profile:'one',nativeId:'native'};
  const spec:any={id:'entity',project:'project',entity:'Lane',lastEngine:'codex',engines:{codex:{profile:'one',sessionId:'native'}}};
  chat.currentSession=observeCurrentSession({spec,conversation:chat,active:null,managed:true,managedRunning:running,
    localHostId:'fixture',observedAt:'2026-11-14T10:00:00Z',policy:projectCurrentPolicy(chat,eligibilityDecision(code)),
    allowed:{send:code==='READY',resume:code==='OWNER_LANE_STOP',interrupt:true}});
  return chat;
}
test('a status string never claims that the owner stopped the lane',()=>{
  const chat=fixture('LEGACY_PAUSE_UNKNOWN','paused_by_owner');
  assert.equal(conversationControlState(chat).label,'Needs check');
  assert.equal(queuedDeliveryLabel({role:'user',status:'queued',deliveryMode:'immediate'},chat.status),'Queued · delivery paused');
  const stopped=fixture('OWNER_LANE_STOP','paused_by_owner');
  stopped.currentSession.policy.control.stopRevision='confirmed-owner-stop';
  assert.equal(conversationControlState(stopped).label,'Stopped');
  const stopping=fixture('OWNER_LANE_STOP','paused_by_owner',true);
  stopping.currentSession.policy.control.stopRevision='confirmed-owner-stop';
  assert.equal(conversationControlState(stopping).kind,'running');
  assert.equal(conversationControlState(stopping).label,'Stopping');
  assert.match(conversationControlState(stopping).reason,/Stop requested/i);
});
test('send action is stable while capability and external ownership control availability',()=>{
  const chat=fixture();
  assert.deepEqual(composerPrimary(chat,'',true),{kind:'send',label:'Send',allowed:true,reason:''});
  chat.currentSession.execution.kind='external_run';
  assert.equal(composerPrimary(chat,'',true).allowed,false);
  assert.equal(composerPrimary(chat,'other-lane',true).allowed,false);
  assert.match(composerPrimary(chat,'',true).reason,/view-only/);
});
test('history identity mismatch never looks ready',()=>{
  const chat=fixture();chat.currentSession.identity.conversationId='old-chat';
  assert.equal(conversationControlState(chat).label,'Archived chat');
});
test('confirmed continuation after queue preparation needs no fabricated error',()=>{
  const chat=fixture('READY','waiting_owner');chat.currentSession.capabilities.resume.allowed=true;
  assert.equal(resumeAction(chat)?.kind,'resume');
  assert.equal(resumeAction(chat,1),undefined,'a live owner question still blocks continuation');
  chat.currentSession.capabilities.resume.allowed=false;
  assert.equal(resumeAction(chat),undefined);
});
test('full queue rejects partial or cross-chat data and preserves uncertain delivery',()=>{
  const items=[{id:'old-outside-window',deliveryState:'queued'},{id:'unknown',deliveryState:'uncertain'}];
  assert.deepEqual(pendingDeliverySnapshot({conversationId:'chat',items,complete:true},'chat'),items);
  for(const data of [{conversationId:'other',items,complete:true},{conversationId:'chat',items,complete:false},
    {conversationId:'chat',items:[{id:'accepted',deliveryState:'accepted'}],complete:true}])
    assert.throws(()=>pendingDeliverySnapshot(data,'chat'));
});

test('PendingDelivery only exposes work cancellation for server-verified queued workspace_work items and builds CAS payload',()=>{
  const queuedWork = {
    id: 'msg-1',
    deliveryState: 'queued',
    purpose: 'workspace_work',
    workId: 'work-1',
    canCancelWork: true,
    workUpdatedAt: 1797780889276,
  };
  assert.equal(canCancelPendingWork(queuedWork), true);
  assert.deepEqual(pendingWorkCancelPayload('chat-1', queuedWork), {
    reason: 'Cancelled by owner in lane chat',
    expectedConversationId: 'chat-1',
    expectedStatus: 'dispatched',
    expectedMessageId: 'msg-1',
    expectedUpdatedAt: 1797780889276,
  });

  // Fail closed when server confirmation is missing, state moved past queued, or message is user-authored
  assert.equal(canCancelPendingWork({...queuedWork, canCancelWork: undefined}), false);
  assert.equal(canCancelPendingWork({...queuedWork, deliveryState: 'sending'}), false);
  assert.equal(canCancelPendingWork({...queuedWork, deliveryState: 'uncertain'}), false);
  assert.equal(canCancelPendingWork({...queuedWork, purpose: undefined}), false);
  assert.equal(canCancelPendingWork({...queuedWork, workId: ''}), false);
});
