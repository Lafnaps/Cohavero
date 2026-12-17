import {checkedCurrentSession,currentCapability} from './current-session-state';
import {getActiveI18n} from './i18n/index.ts';
export type NativePageBinding={conversationId:string;engine:'codex'|'claude'|'gemini';profile:string;nativeSessionId:string;executionHostId:string|null};
const text=(value:unknown):value is string=>typeof value==='string'&&!!value.trim();
const fields=['conversationId','engine','profile','nativeSessionId','executionHostId'] as const;
export function nativePageBinding(chat:any):NativePageBinding|null {
  if(!text(chat?.id)||!['codex','claude','gemini'].includes(chat.engine)||!text(chat.profile)||!text(chat.nativeId)||
    chat.executionHostId!=null&&!text(chat.executionHostId))return null;
  return {conversationId:chat.id,engine:chat.engine,profile:chat.profile,nativeSessionId:chat.nativeId,executionHostId:chat.executionHostId??null};
}
export function sameNativePageBinding(value:any,expected:NativePageBinding):boolean {
  return !!value&&typeof value==='object'&&Object.keys(value).length===fields.length&&fields.every(field=>value[field]===expected[field]);
}
export function nativeReaderKey(chat:any,endpoint=''):string {
  return JSON.stringify([chat.id,chat.engine,chat.profile,chat.nativeId,chat.executionHostId??null,endpoint]);
}
export function nativeRequestCurrent(key:string,sequence:number,activeKey:string,activeSequence:number):boolean {
  return key===activeKey&&sequence===activeSequence;
}
/** History identity is usable even while process ownership is still unknown. */
export function selectedNativeTail(chat:any):boolean {
  const binding=nativePageBinding(chat),current=checkedCurrentSession(chat?.currentSession);
  if(!binding || chat.executionHostId || !current || current.identity.conversationId!==binding.conversationId ||
    current.identity.engine!==binding.engine || current.identity.profile!==binding.profile ||
    current.identity.nativeSessionId!==binding.nativeSessionId)return false;
  return current.execution.kind==='external_run' || current.execution.kind==='unknown' && currentCapability(current,'history').allowed;
}
/** Display staging only: the reader, cursor, readiness and ACK watermark keep the full page. */
export function initialNativeRows<T>(messages:T[],deferLeading:boolean,restoreTarget=''):T[] {
  return deferLeading && !restoreTarget && messages.length>6?messages.slice(-6):messages;
}
export type NativePrefetch={conversationId:string;key:string;take:(chat?:any)=>Promise<{data:any;error?:unknown}>|undefined;cancel:()=>void};
/** A speculative page stays private until the selected detail confirms all five fields. */
export function prefetchNativePage(api:any,chat:any):NativePrefetch|null {
  const binding=nativePageBinding(chat);if(!text(chat?.id) || chat.executionHostId || !binding&&('nativeId'in chat||'engine'in chat))return null;
  const controller=new AbortController(),signal=AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]);
  const result=(binding?readBoundNativePage((route:string)=>api(route,{signal}),binding,{},()=>!signal.aborted)
    :api('/conversations/'+chat.id+'/native-history?progress=1&view=page',{signal}))
    .then((data:any)=>({data}), (error:unknown)=>({data:null,error}));
  let claimed=false;
  return {conversationId:chat.id,key:binding?nativeReaderKey(chat):'',take:(confirmed=chat)=>{
    if(claimed)return;claimed=true;
    return result.then((value:{data:any;error?:unknown})=>{
      const expected=nativePageBinding(confirmed);
      if(signal.aborted || !expected || expected.conversationId!==chat.id)return {data:null};
      // Unknown/unavailable or rebound speculative reads use the ordinary bound
      // reader. A bound response mismatch remains an explicit error.
      if(!binding && (value.error || !sameNativePageBinding(value.data?.pageBinding,expected)))return {data:null};
      return value;
    });
  },cancel:()=>controller.abort()};
}
/** Read-only page protocol. A legacy fallback remains bound to the same tuple. */
export async function readBoundNativePage(api:any,binding:NativePageBinding,params:{cursor?:string;indexStatus?:boolean},current:()=>boolean):Promise<any|null> {
  const query=new URLSearchParams({progress:'1',binding:JSON.stringify(binding),...(params.cursor?{cursor:params.cursor}:{}),...(params.indexStatus?{indexStatus:'1'}:{})});
  const route='/conversations/'+binding.conversationId+'/native-history?'+query;
  let page;
  try {page=await api(route+'&view=page');}
  catch(error:any) {
    if(!current())return null;
    if(error.bindingChanged===true||error.pageOnlyUnavailable!==true)throw error;
    // One explicit protocol fallback, never a retry of an action. The server
    // validates and echoes this same saved binding on the full response too.
    page=await api(route);
  }
  if(!current())return null;
  if(!sameNativePageBinding(page?.pageBinding,binding))throw Error(getActiveI18n().t('nativeReader.bindingMismatch'));
  return page;
}
