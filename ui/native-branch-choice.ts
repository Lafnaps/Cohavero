import {currentSessionForChat} from './current-session-state';
export type NativeBranchStrategy='current_source'|'existing_target';
export type NativeBranchContinuation={strategy:NativeBranchStrategy;fingerprint:string;profile:string;sessionId:string};
export function nativeBranchContinuation(value:any):NativeBranchContinuation|null {
  return ['current_source','existing_target'].includes(value?.strategy)&&['fingerprint','profile','sessionId'].every(key=>typeof value[key]==='string'&&value[key].length>0)
    ?{strategy:value.strategy,fingerprint:value.fingerprint,profile:value.profile,sessionId:value.sessionId}:null;
}
export function nativeBranchChoices(error:any,profile:string,resumeInputId?:string):NativeBranchContinuation[]{
  const source:unknown[]=Array.isArray(error?.continuations)?error.continuations:[error?.continuation];
  const valid=source.map(nativeBranchContinuation).filter((item):item is NativeBranchContinuation=>!!item&&item.profile===profile&&(!resumeInputId||item.strategy==='current_source'));
  return valid.filter(item=>valid.filter(other=>other.strategy===item.strategy).length===1);
}
export function modelChoiceBinding(chat:any){
  const current=currentSessionForChat(chat);
  return JSON.stringify([chat.id,chat.engine,chat.profile,chat.nativeId,chat.executionHostId||null,current?.controlRevision]);
}
export function branchChoiceAllowed(chat:any,binding:string,strategy:NativeBranchStrategy='existing_target',resumeInputId?:string,selection?:any){
  const current=currentSessionForChat(chat);
  const resumeCurrent=!!resumeInputId&&strategy==='current_source'&&accountResumeInput(chat,selection)===resumeInputId;
  return !!current&&binding===modelChoiceBinding(chat)&&current.identity.conversationId===chat.id&&
    current.identity.profile===chat.profile&&current.identity.nativeSessionId===chat.nativeId&&
    (!resumeInputId||resumeCurrent)&&(current.policy.control.state==='open'||resumeCurrent)&&current.execution.kind!=='external_run'&&
    !['unknown','running'].includes(current.execution.state);
}
export function accountResumeInput(chat:any,selection:any):string|null {
  const current=currentSessionForChat(chat),control=current?.policy.control;
  return !!current&&chat.status==='waiting_quota'&&selection?.conversationId===chat.id&&
    selection?.controlRevision===current.controlRevision&&selection?.resumeAllowed===true&&
    current.identity.conversationId===chat.id&&current.identity.profile===chat.profile&&current.identity.nativeSessionId===chat.nativeId&&
    current.execution.kind!=='external_run'&&!['running','unknown'].includes(current.execution.state)&&
    (control?.state==='open'||control?.state==='held'&&control.code==='QUOTA_WAIT')&&
    typeof selection.currentInput?.workId==='string'&&!!selection.currentInput.workId&&
    typeof selection.currentInput?.inputId==='string'&&!!selection.currentInput.inputId?selection.currentInput.inputId:null;
}
