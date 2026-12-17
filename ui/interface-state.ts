import {currentSessionForChat,currentCapability,checkedCurrentSession} from './current-session-state';
import {ownerAttention} from './attention-state';
import {getActiveI18n} from './i18n/index.ts';

/** Presentation only: all effects are still admitted by the server descriptor. */
export function composerPrimary(chat:any,recipient='',sendAllowed=false) {
  const {t}=getActiveI18n();
  const current=currentSessionForChat(chat);
  const external=!!current && current.identity.conversationId===chat?.id && current.execution.kind==='external_run';
  return {kind:'send',label:t('composer.send'),allowed:!external && (!!recipient || sendAllowed),
    reason:external?t('composer.externalRunBlocked',{reason:currentCapability(current,'send').reason}):
      recipient || sendAllowed?'':current?.policy.control.state!=='open' && current?.policy.control.reason ||
        currentCapability(current,'send').reason} as const;
}

export function requiresOwnerDecision(value:any):boolean {
  // Manual mode, an open terminal and an old pause alone are not a question.
  if(!value)return false;
  if(value.schemaVersion===1)return checkedCurrentSession(value)?.attention?.ownerAction==='required';
  if(Object.hasOwn(value,'currentSession'))return currentSessionForChat(value)?.attention?.ownerAction==='required';
  if(value.kind==='question')return Array.isArray(value.questions) && value.questions.length>0;
  return ownerAttention(value,value.uiPendingOwner===true).required;
}

export function isPersonalConversation(chat:any):boolean {
  if(!chat?.id)return false;
  if(Object.hasOwn(chat,'currentSession'))return currentSessionForChat(chat)?.identity.scope==='personal_conversation';
  // Legacy conversation identity defines an empty entity as personal. Catalog
  // loading or a missing catalog entry never changes an entity lane's scope.
  return chat.entity==='' && typeof chat.project==='string';
}

export function localCalendarBounds(after:string,before:string) {
  const midnight=(value:string,next=false)=>{
    if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return '';
    const [y,m,d]=value.split('-').map(Number),date=new Date(y,m-1,d+(next?1:0));
    return Number.isFinite(date.getTime())?date.toISOString():'';
  };
  return {afterUtc:midnight(after),beforeUtcExclusive:midnight(before,true)};
}
