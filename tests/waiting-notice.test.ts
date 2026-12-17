import test from 'node:test';
import assert from 'node:assert/strict';
import {waitingExcerpt, laneActivity, taskWaitNotice, canResumeChat} from '../ui/activity-state';

test('waiting preview quotes the blocker after a completed subtask, without rewriting execution',()=>{
  const cause='Overall diagnostics remain waiting for active access or operator reply, without new login attempts.';
  const summary='Requested measurements completed. Got 61.9/35.12 Mbps. Table attached. '+cause;
  const chat={status:'waiting_owner',error:summary,taskState:JSON.stringify({status:'waiting_owner',summary,turnId:'one'})};
  assert.equal(waitingExcerpt(summary),cause);
  assert.equal(laneActivity(chat).detail,summary);
  assert.equal(laneActivity(chat).label,'Waiting for you');
  assert.equal(taskWaitNotice(chat),true);
  assert.equal(canResumeChat(chat),false);
});
test('a reason without waiting keywords remains available verbatim',()=>{
  for(const message of ['','Unconfirmed handoff. State preserved.','Plain text without punctuation'])assert.equal(waitingExcerpt(message),message);
});
test('line breaks and punctuation preserve the exact reported reason',()=>{
  assert.equal(waitingExcerpt('Done!\nAccess to the testbed is required.\nAll temporary processes stopped.'),'Access to the testbed is required.');
});
test('a preview does not restore obsolete instructions or fabricate a resume control',()=>{
  const error='RUN handoff was not confirmed. Click Resume to check saved history before continuing.';
  assert.equal(waitingExcerpt(error),'Checking saved state is required before continuing.');
  assert.equal(canResumeChat({status:'waiting_owner',error},1),false);
});
