import test from 'node:test';import assert from 'node:assert/strict';
import {observeCurrentSession} from '../src/current-session';
import {projectCurrentPolicy} from '../src/current-session';
import {eligibilityDecision} from '../src/lane-availability';
import {nativeBranchContinuation,nativeBranchChoices,modelChoiceBinding,branchChoiceAllowed,accountResumeInput} from '../ui/native-branch-choice';
function fixture(){
 const spec:any={id:'entity',project:'project',entity:'Lane',lastEngine:'codex',defaultEngine:'codex',engines:{codex:{sessionId:'native',profile:'account-a'}}};
 const chat:any={id:'chat',project:spec.project,entity:spec.entity,engine:'codex',profile:'account-a',nativeId:'native',status:'idle',autoContinue:false};
 chat.currentSession=observeCurrentSession({spec,conversation:chat,active:null,managed:false,observedAt:'2026-11-17T12:00:00Z',localHostId:'private',policy:projectCurrentPolicy(chat,eligibilityDecision('READY'))});
 return chat;
}
test('branch choice validates DTO and exact identity/revision; Stop and unknown remain blockers',()=>{
 const chat=fixture(),binding=modelChoiceBinding(chat);assert(branchChoiceAllowed(chat,binding));
 const choice={strategy:'existing_target',profile:'account-b',sessionId:'native',fingerprint:'full-fingerprint'};
 assert.deepEqual(nativeBranchContinuation(choice),choice);for(const invalid of [null,{}, {...choice,strategy:'source'}, {...choice,fingerprint:''}])assert.equal(nativeBranchContinuation(invalid),null);
 for(const mutate of [(c:any)=>c.currentSession.controlRevision+='drift',(c:any)=>c.currentSession.identity.profile='foreign',(c:any)=>c.currentSession.identity.nativeSessionId='foreign',(c:any)=>c.currentSession.policy.control.state='held',(c:any)=>c.currentSession.execution.state='unknown',(c:any)=>c.currentSession.execution.state='running',(c:any)=>c.currentSession.execution.kind='external_run']){
  const changed=structuredClone(chat);mutate(changed);assert(!branchChoiceAllowed(changed,binding));
 }
});
test('quota resume requires exact authoritative current input; old queue and other holds do not qualify',()=>{
 const chat=fixture();chat.status='waiting_quota';chat.currentSession.policy.control={...chat.currentSession.policy.control,state:'held',code:'QUOTA_WAIT'};
 const selection={conversationId:chat.id,controlRevision:chat.currentSession.controlRevision,currentInput:{inputId:'current-input',workId:'current-work'},resumeAllowed:true};
 assert.equal(accountResumeInput(chat,selection),'current-input');
 for(const wrong of [null,{...selection,conversationId:'foreign'},{...selection,controlRevision:'old'},{...selection,resumeAllowed:false},{...selection,currentInput:null},{...selection,currentInput:{inputId:'old-queue'}}])assert.equal(accountResumeInput(chat,wrong),null);
 for(const mutate of [(c:any)=>c.status='idle',(c:any)=>c.currentSession.policy.control.code='OWNER_LANE_STOP',(c:any)=>c.currentSession.identity.conversationId='another',(c:any)=>c.currentSession.execution.state='unknown']){
  const changed=structuredClone(chat);mutate(changed);assert.equal(accountResumeInput(changed,selection),null);
 }
});

test('current source and existing target are explicit alternatives; queued input only keeps current source',()=>{
 const target={strategy:'existing_target',profile:'account-b',sessionId:'native',fingerprint:'full-fingerprint'};
 const source={...target,strategy:'current_source'},error={continuations:[source,target],continuation:target};
 assert.deepEqual(nativeBranchChoices(error,'account-b'),[source,target]);
 assert.deepEqual(nativeBranchChoices(error,'account-b','current-input'),[source]);
 assert.deepEqual(nativeBranchChoices(error,'foreign'),[]);
 assert.deepEqual(nativeBranchChoices({continuation:target},'account-b'),[target]);
 assert.deepEqual(nativeBranchChoices({continuations:[source,source]},'account-b'),[]);
 const chat=fixture();chat.status='waiting_quota';chat.currentSession.policy.control={...chat.currentSession.policy.control,state:'held',code:'QUOTA_WAIT'};
 const selection={conversationId:chat.id,controlRevision:chat.currentSession.controlRevision,currentInput:{inputId:'current-input',workId:'current-work'},resumeAllowed:true},binding=modelChoiceBinding(chat);
 assert(branchChoiceAllowed(chat,binding,'current_source','current-input',selection));
 assert(!branchChoiceAllowed(chat,binding,'existing_target','current-input',selection));
 assert(!branchChoiceAllowed(chat,binding,'current_source','other-input',selection));
 chat.currentSession.policy.control.code='OWNER_LANE_STOP';assert(!branchChoiceAllowed(chat,binding,'current_source','current-input',selection));
});
