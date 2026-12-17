import type {Conversation} from '../types.ts';

export type NativePageBinding={conversationId:string;engine:'codex'|'claude'|'gemini';profile:string;nativeSessionId:string;executionHostId:string|null};
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const text=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=512&&!/[\x00-\x1f]/.test(v);
function failure(error:string,status:number,flag?:'bindingChanged'|'pageOnlyUnavailable'):never {
  throw Object.assign(Error(error),{status,...(flag?{[flag]:true}:{})});
}
/** Saved read identity only. It neither observes a process nor grants control. */
export function savedNativePageBinding(c:Conversation):NativePageBinding {
  if(!uuid.test(c.id)||!['codex','claude','gemini'].includes(c.engine)||!text(c.profile)||!c.nativeId||!uuid.test(c.nativeId)||
    !(c.executionHostId===undefined||c.executionHostId===null||text(c.executionHostId)))
    failure('Saved source binding is not confirmed.',409,'pageOnlyUnavailable');
  return {conversationId:c.id,engine:c.engine,profile:c.profile,nativeSessionId:c.nativeId,executionHostId:c.executionHostId??null};
}
/** A supplied client identity stays mandatory and exact outside page-only discovery. */
export function checkedNativePageBinding(c:Conversation,raw:string|null):NativePageBinding {
  let value:any;
  try{if(!raw||raw.length>4096)throw Error();value=JSON.parse(raw);}catch{failure('An exact history page binding is required.',400);}
  const keys=['conversationId','engine','profile','nativeSessionId','executionHostId'];
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==keys.sort().join(',')||
    !uuid.test(value.conversationId)||!['codex','claude','gemini'].includes(value.engine)||!text(value.profile)||!uuid.test(value.nativeSessionId)||
    !(value.executionHostId===null||text(value.executionHostId)))failure('History page binding is incomplete.',400);
  // Absence of executionHostId is the existing local-conversation convention.
  // The request must spell that scope explicitly as null, never omit the field.
  const actual=savedNativePageBinding(c);
  if(keys.some(key=>value[key]!==actual[key as keyof NativePageBinding]))
    failure('The source of this chat has changed. Refresh context before reading history.',409,'bindingChanged');
  return actual;
}
