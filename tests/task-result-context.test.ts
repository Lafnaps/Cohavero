import test from 'node:test';
import assert from 'node:assert/strict';
import {indexContextRow} from '../src/chat-context.ts';
import {taskResultCompanions} from '../ui/task-result-receipts.ts';

// Exercise the actual native-context parser rather than inventing the UI's
// phase spelling. The protocol's final_answer is intentionally kept verbatim.
function fixture() {
  const input={id:'owner-input',conversationId:'chat',taskId:'task',role:'user',
    status:'completed',nativeTurnId:'turn',createdAt:'2026-10-27T09:23:33.304Z'};
  const final={id:'native-result',conversationId:'chat',taskId:'task',role:'assistant',
    status:'completed',authorKind:'primary',nativeTurnId:'turn',
    createdAt:'2026-10-27T09:56:46.672Z',text:'Checked final answer.'};
  const task={id:'task',origin:'chat',kind:'task',conversationId:'chat',messageId:input.id,
    status:'completed',updatedAt:Date.parse('2026-10-27T09:56:54.165Z'),result:'Checked task result.',
    report:{status:'completed',messageId:input.id,summary:'Checked task result.'}};
  const result={topic:'result:'+final.id,seq:2044,kind:'result',chat:'chat',taskId:'task',messageId:final.id,
    status:'completed',createdAt:final.createdAt,text:final.text,unread:false,held:false};
  const work={topic:'work:task',seq:2045,kind:'result',chat:'chat',taskId:'task',workId:'task',
    status:'completed',createdAt:new Date(task.updatedAt).toISOString(),text:task.result,unread:true,held:false};
  const index={messages:new Map<string,any>(),tasks:new Map<string,any>()};
  const linked=()=>taskResultCompanions([result,work],'chat',{
    tasks:[task],messages:[input,final],identities:Object.fromEntries(index.messages),
  });
  return {index,linked,work,final};
}

test('response_item final_answer metadata links an already-read final to later completion',()=>{
  const f=fixture();
  indexContextRow({type:'response_item',payload:{type:'message',role:'assistant',id:'result',
    phase:'final_answer'}},f.index,'Agent','primary','thread');
  assert.equal(f.index.messages.get(f.final.id).phase,'final_answer');
  assert.deepEqual(f.linked().get(f.final.id),[f.work]);
});

test('item_completed preserves final_answer and confirmed native turn',()=>{
  const f=fixture();
  indexContextRow({type:'event_msg',payload:{type:'item_completed',thread_id:'thread',turn_id:'turn',
    item:{type:'AgentMessage',id:'result',phase:'final_answer'}}},f.index,'Agent','primary','thread');
  assert.equal(f.index.messages.get(f.final.id).turnId,'turn');
  assert.deepEqual(f.linked().get(f.final.id),[f.work]);
  f.index.messages.get(f.final.id).turnId='different-turn';
  assert.equal(f.linked().size,0);
});

test('native commentary or unknown phase cannot acknowledge task completion',()=>{
  for(const phase of ['commentary','analysis','unknown']) {
    const f=fixture();
    indexContextRow({type:'response_item',payload:{type:'message',role:'assistant',id:'result',phase}},
      f.index,'Agent','primary','thread');
    assert.equal(f.linked().size,0,phase);
  }
});

test('legacy explicit final phase remains supported but child authorship is rejected',()=>{
  const f=fixture();
  indexContextRow({type:'response_item',payload:{type:'message',role:'assistant',id:'result',phase:'final'}},
    f.index,'Agent','primary','thread');
  assert.deepEqual(f.linked().get(f.final.id),[f.work]);
  f.index.messages.get(f.final.id).kind='child';
  assert.equal(f.linked().size,0);
});
