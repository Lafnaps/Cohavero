import type {Store} from './store.ts';
import type {Conversation} from './types.ts';

export function historyPageView(store:Store,id:string,before=0,from=0) {
  const page=store.messagePage(id,before,from);
  const attachments=Object.fromEntries([...new Set(page.messages.flatMap(m=>m.attachments as string[]))].map(id=>{
    const {path,storage,...file}=store.attachment(id) as ReturnType<Store['attachment']>&{storage?:unknown};return [id,file];
  }));
  return {...page,attachments};
}

/** The native reader needs binding metadata, not messages or execution controls. */
export function nativeHistoryBinding(c:Conversation) {
  const {id,engine,profile,nativeId,createdAt,project,entity,canonicalBinding,runFile,nativePath,nativeHistoryProfiles}=c;
  return {id,engine,profile,nativeId,createdAt,project,entity,canonicalBinding,runFile,nativePath,nativeHistoryProfiles};
}
