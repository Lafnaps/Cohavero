import {geminiStoredVariant,sameGeminiSelection} from './gemini-cli-catalog';
export const engineLabel=(engine:string)=>({codex:'Codex',claude:'Claude',gemini:'Gemini'}[engine] || engine);
export function selectableProfile(p:any):boolean {
  return p?.engine==='gemini' ? text(p.id) && p.available!==false && p.canAttempt!==false &&
    !['required','unavailable'].includes(p.authStatus) : p?.hasLogin===true;
}
type Choice={value:string;name:string};
const text=(v:any):v is string=>typeof v==='string'&&!!v.trim();
const requested=(v:any)=>v===null||text(v);
function option(options:any,id:string) {
  if(!Array.isArray(options))return null;
  const matches=options.filter(x=>x?.id===id&&x.type==='select');
  return matches.length===1?matches[0]:null;
}
function choices(value:any):Choice[] {
  if(!Array.isArray(value))return [];
  const valid=value.filter(x=>text(x?.value)&&text(x?.name));
  return valid.length===value.length && new Set(valid.map(x=>x.value)).size===valid.length?valid:[];
}
/** A cached ACP observation, never a model catalogue inferred from names. */
export function geminiChoices(profile:any,model:string) {
  const c=profile?.geminiCatalog;
  const valid=c?.schemaVersion===1&&c.engine==='gemini'&&c.profileId===profile.id&&
    c.source==='acp_session_state'&&Number.isFinite(Date.parse(c.observedAt));
  const base=valid?c.configOptions:null,modelOption=option(base,'model');
  const candidate=modelOption?.currentValue===model?base:valid?c.byModel?.[model]:null;
  const exact=option(candidate,'model')?.currentValue===model;
  const models=choices(modelOption?.options),efforts=exact?choices(option(candidate,'thought_level')?.options):[];
  return {models,efforts,catalogKnown:models.length>0,effortKnown:efforts.length>0};
}
export function boundGeminiSettings(chat:any,value:any) {
  return chat?.engine==='gemini' && text(chat.id) && text(chat.profile) &&
    (chat.nativeId==null||text(chat.nativeId)) && (chat.executionHostId==null||text(chat.executionHostId)) &&
    value?.schemaVersion===1 && value.engine==='gemini' &&
    value.conversationId===chat.id && value.profile===chat.profile &&
    value.nativeSessionId===(chat.nativeId||null) && value.executionHostId===(chat.executionHostId||null) &&
    text(value.revision) && requested(value.requested?.model) && requested(value.requested?.effort) &&
    (value.requested?.modelSelection==null||geminiStoredVariant(value.requested.modelSelection)&&value.requested.model===null&&value.requested.effort===null) ? value : null;
}
export function geminiSessionAck(chat:any,value:any) {
  const bound=boundGeminiSettings(chat,value),observed=bound?.observedSession;
  return text(chat?.nativeId)&&observed?.sessionId===chat.nativeId&&Number.isFinite(Date.parse(observed.observedAt))
    ? {model:text(observed.configValues?.model)?observed.configValues.model:null,effort:text(observed.configValues?.thought_level)?observed.configValues.thought_level:null,variant:text(observed.modelVariant)?observed.modelVariant:null}
    : {model:null,effort:null,variant:null};
}
export function geminiSavedReceipt(chat:any,before:any,response:any,changes:Record<string,any>) {
  const value=boundGeminiSettings(chat,response?.geminiSettings);
  return response?.ok===true&&response.applies==='next_turn'&&value&&value.revision!==before?.revision&&
    Object.entries(changes).every(([key,v])=>key==='modelSelection'?sameGeminiSelection(value.requested.modelSelection,v):value.requested[key]===v)&&
    (!('model'in changes)||!value.requested.modelSelection)?value:null;
}
