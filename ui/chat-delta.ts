const chatOf=(value:any)=>value?.messageChat || value?.conversation?.id || value?.chat;
const validScope=(value:any)=>!value?.messageChat || !value?.conversation?.id || value.messageChat===value.conversation.id;
const sameScope=(a:any,b:any)=>!!chatOf(a)&&chatOf(a)===chatOf(b)&&a?.messageWindow===b?.messageWindow;

/** null means a single full read is required; never apply a delta to another scope/base. */
export function mergeChatDelta(previous:any,incoming:any):any|null {
  if(!incoming || !validScope(incoming))return null;
  if(Array.isArray(incoming.messages)) {
    if(incoming.messageDelta)return null;
    const reuse=sameScope(previous,incoming) && !!incoming.messageRevision && incoming.messageRevision===previous?.messageRevision && Array.isArray(previous?.messages);
    return reuse?{...incoming,messages:previous.messages}:incoming;
  }
  const delta=incoming.messageDelta;
  if(!delta || !validScope(previous) || !sameScope(previous,incoming) || !Array.isArray(previous?.messages) ||
    typeof incoming.messageRevision!=='string' || !incoming.messageRevision || typeof delta.base!=='string' || !delta.base || delta.base!==previous.messageRevision ||
    !Array.isArray(delta.upserts)||!Array.isArray(delta.removed))return null;
  if(incoming.messageRevision===previous.messageRevision) {
    if(delta.upserts.length||delta.removed.length)return null;
    return {...incoming,messages:previous.messages};
  }
  const removed=new Set<string>(),upserts=new Map<string,any>();
  for(const id of delta.removed){if(typeof id!=='string'||!id||removed.has(id))return null;removed.add(id);}
  for(const message of delta.upserts){if(typeof message?.id!=='string'||!message.id||upserts.has(message.id)||removed.has(message.id))return null;upserts.set(message.id,message);}
  const rows=new Map<string,any>();
  for(const message of previous.messages){if(typeof message?.id!=='string'||rows.has(message.id))return null;rows.set(message.id,message);}
  for(const id of removed)rows.delete(id);
  for(const [id,message] of upserts)rows.set(id,message);
  const messages=[...rows.values()].sort((a,b)=>(a.position||0)-(b.position||0));
  return {...incoming,messages};
}
