import test from 'node:test';
import assert from 'node:assert/strict';
import {checkedTaskInputState, missingTaskResultInputs} from '../ui/task-result-inputs.ts';

const at = Date.parse('2026-10-27T09:18:04.358Z');
const notice = {topic:'work:task',seq:2027,kind:'result',chat:'chat',taskId:'task',workId:'task',
  status:'completed',createdAt:new Date(at).toISOString(),text:'Task summary',unread:true,held:false};
const task = {id:'task',kind:'task',origin:'chat',conversationId:'chat',messageId:'input',
  status:'completed',updatedAt:at,result:'Task summary',report:{status:'completed',summary:'Task summary',messageId:'input'}};
const final = {id:'final',conversationId:'chat',taskId:'task',role:'assistant',authorKind:'primary',
  status:'completed',nativeTurnId:'turn',createdAt:'2026-10-27T09:18:01.938Z',text:'Final answer'};

test('only the missing closing input of an exact current completed notice needs public state', () => {
  const requests = missingTaskResultInputs([notice],'chat',[task],[final]);
  assert.deepEqual(requests,[{id:'input',taskId:'task',updatedAt:at,topic:'work:task',seq:2027}]);
  assert.deepEqual(missingTaskResultInputs([notice],'chat',[task],[final,{id:'input'}]),[]);
  for (const changed of [{chat:'other'},{held:true},{unread:false},{seq:0},{taskId:'other'},
    {topic:'work:other'},{createdAt:new Date(at+1).toISOString()},{text:'Different summary'}])
    assert.deepEqual(missingTaskResultInputs([{...notice,...changed}],'chat',[task],[final]),[]);
});

test('foreign tasks, incomplete reports, child or missing final never trigger input evidence reads', () => {
  for (const changed of [{origin:undefined},{conversationId:'other'},{status:'running'},
    {report:{...task.report,messageId:'other'}},{result:'Changed'}])
    assert.deepEqual(missingTaskResultInputs([notice],'chat',[{...task,...changed}],[final]),[]);
  for (const changed of [{conversationId:'other'},{taskId:'other'},{authorKind:'child'},
    {workId:'child'},{status:'commentary'},{nativeTurnId:''},{createdAt:new Date(at+1).toISOString()}])
    assert.deepEqual(missingTaskResultInputs([notice],'chat',[task],[{...final,...changed}]),[]);
});

test('only exact completed input state is accepted, including response identity', () => {
  const value={message:{id:'input',status:'completed',nativeTurnId:'turn',ignored:'extra'}};
  assert.deepEqual(checkedTaskInputState(value,'input'),{id:'input',status:'completed',nativeTurnId:'turn'});
  assert.equal(checkedTaskInputState(value,'another'),null);
  assert.equal(checkedTaskInputState({message:{...value.message,status:'running'}},'input'),null);
  assert.equal(checkedTaskInputState({message:{...value.message,nativeTurnId:''}},'input'),null);
  assert.equal(checkedTaskInputState({message:null},'input'),null);
});
