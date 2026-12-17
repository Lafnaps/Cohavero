import test from 'node:test';
import assert from 'node:assert/strict';
import {taskResultCompanions} from '../ui/task-result-receipts.ts';

const inputTime = '2026-10-27T09:00:00.000Z';
const finalTime = '2026-10-27T09:18:01.938Z';
const finishedTime = '2026-10-27T09:18:04.358Z';
function fixture() {
  const task = {id:'task',origin:'chat',kind:'task',conversationId:'chat',messageId:'input',
    status:'completed',updatedAt:Date.parse(finishedTime),result:'Task result.\nAll checked.',
    report:{status:'completed',messageId:'input',summary:'Task result.\nAll checked.'}};
  const input = {id:'input',conversationId:'chat',taskId:'task',role:'user',status:'completed',
    nativeTurnId:'turn',createdAt:inputTime};
  const final = {id:'final',conversationId:'chat',taskId:'task',role:'assistant',status:'completed',
    authorKind:'primary',nativeTurnId:'turn',createdAt:finalTime,text:'Done.\nCheck the result.'};
  const own = {topic:'result:final',seq:2026,kind:'result',chat:'chat',taskId:'task',messageId:'final',
    status:'completed',createdAt:finalTime,text:'Done. Check the result.',unread:false,held:false};
  const work = {topic:'work:task',seq:2027,kind:'result',chat:'chat',taskId:'task',workId:'task',
    status:'completed',createdAt:finishedTime,text:'Task result. All checked.',unread:true,held:false};
  const identities = {final:{kind:'primary',phase:'final',turnId:'turn'}};
  return {task,input,final,own,work,identities};
}
const linked = (f:ReturnType<typeof fixture>, extra:any={}) => taskResultCompanions([f.own,f.work], 'chat',
  {tasks:[f.task],messages:[f.input,f.final],identities:f.identities,...extra});

test('links the completion published 2420 ms after its already-read final without changing the watermark', () => {
  const f=fixture();
  assert.equal(Date.parse(f.work.createdAt)-Date.parse(f.final.createdAt),2420);
  assert.deepEqual(linked(f).get('final'),[f.work]);
  f.own.unread=true;
  assert.deepEqual(linked(f).get('final'),[f.work]); // Caller observes the actual marker before either receipt.
});

test('missing or contradictory closing-input evidence never borrows an earlier final of the same task', () => {
  const f=fixture();
  assert.equal(linked(f,{messages:[f.final]}).size,0);
  f.input.nativeTurnId='new-turn';
  assert.equal(linked(f).size,0);
  f.input.nativeTurnId='turn';f.task.report.messageId='other-input';
  assert.equal(linked(f).size,0);
});

test('a changed result version must match both task timestamp and exact published result preview', () => {
  const f=fixture(); f.work.createdAt='2026-10-27T09:18:04.359Z';
  assert.equal(linked(f).size,0);
  f.work.createdAt=finishedTime;f.work.text='New result';
  assert.equal(linked(f).size,0);
  f.work.text='Task result. All checked.';f.task.report.summary='Another report';
  assert.equal(linked(f).size,0);
});

test('manual holds on either final or task result are retained', () => {
  const f=fixture();f.own.held=true;
  assert.equal(linked(f).size,0);
  f.own.held=false;f.work.held=true;
  assert.equal(linked(f).size,0);
  f.work.held=false;f.work.unread=false;
  assert.equal(linked(f).size,0);
});

test('unconfirmed output, child, comment, attachment and interrupted input cannot prove a final', () => {
  const mutations = [
    (f:ReturnType<typeof fixture>)=>{f.final.authorKind='child';},
    (f:ReturnType<typeof fixture>)=>{f.final.status='commentary';},
    (f:ReturnType<typeof fixture>)=>{f.final.nativeTurnId='';},
    (f:ReturnType<typeof fixture>)=>{f.input.status='interrupted';},
    (f:ReturnType<typeof fixture>)=>{f.identities.final.phase='commentary';},
    (f:ReturnType<typeof fixture>)=>{f.identities.final.turnId='another-turn';},
    (f:ReturnType<typeof fixture>)=>{f.own.text='A different final revision';},
    (f:ReturnType<typeof fixture>)=>{f.final.createdAt='2026-10-27T09:19:00.000Z';},
  ];
  for(const mutate of mutations){const f=fixture();mutate(f);assert.equal(linked(f).size,0);}
});

test('foreign chat, external work and unfinished tasks cannot enter a companion receipt', () => {
  const mutations = [
    (f:ReturnType<typeof fixture>)=>{f.task.conversationId='other';},
    (f:ReturnType<typeof fixture>)=>{f.work.chat='other';},
    (f:ReturnType<typeof fixture>)=>{f.final.conversationId='other';},
    (f:ReturnType<typeof fixture>)=>{f.task.origin='mail';},
    (f:ReturnType<typeof fixture>)=>{f.task.status='running';},
    (f:ReturnType<typeof fixture>)=>{f.task.report.status='continue';},
    (f:ReturnType<typeof fixture>)=>{f.work.seq=NaN;},
    (f:ReturnType<typeof fixture>)=>{f.work.workId='other-task';},
  ];
  for(const mutate of mutations){const f=fixture();mutate(f);assert.equal(linked(f).size,0);}
});

test('authoritative stored input/final turn binding also works when local native context is unavailable', () => {
  const f=fixture();assert.deepEqual(linked(f,{identities:{}}).get('final'),[f.work]);
  assert.equal(linked(f,{identities:{final:{kind:'child'}}}).size,0);
});

test('server preview whitespace normalization and truncation are exact', () => {
  const f=fixture();f.task.result='  '+('Result\n'.repeat(250));f.task.report.summary=f.task.result;
  f.work.text=f.task.result.replace(/\s+/g,' ').trim().slice(0,1200);
  assert.deepEqual(linked(f).get('final'),[f.work]);
  f.work.text+=' ';
  assert.equal(linked(f).size,0);
});

test('a tail window may use exact chat-scoped input metadata without reading historical contents', () => {
  const f=fixture();
  const states={chat:'chat',states:{input:{id:'input',status:'completed',nativeTurnId:'turn'}}};
  assert.deepEqual(linked(f,{messages:[f.final],inputStates:states}).get('final'),[f.work]);
  assert.equal(linked(f,{messages:[f.final],inputStates:{...states,chat:'other'}}).size,0);
  for(const wrong of [{id:'other',status:'completed',nativeTurnId:'turn'},
    {id:'input',status:'accepted',nativeTurnId:'turn'},
    {id:'input',status:'completed',nativeTurnId:'old-turn'}]) {
    assert.equal(linked(f,{messages:[f.final],inputStates:{chat:'chat',states:{input:wrong}}}).size,0);
  }
  f.input.status='accepted';
  assert.equal(linked(f,{inputStates:states}).size,0); // Explicit current contradiction wins over cached evidence.
});
