type Api=(url:string,init?:RequestInit)=>Promise<any>;
const pending=new WeakMap<Api,Map<string,Promise<any>>>();
/** Only concurrent read snapshots are shared. Never cache an admission or an effect. */
export async function readPendingInputs(api:Api,chat:string,init?:RequestInit) {
  init?.signal?.throwIfAborted();
  let reads=pending.get(api);if(!reads){reads=new Map();pending.set(api,reads);}
  let result=reads.get(chat);
  if(!result){
    // Each consumer owns its cancellation; leaving one view cannot cancel its
    // sibling. The shared GET still has a bounded independent lifetime.
    result=api('/conversations/'+chat+'/pending-inputs',{...init,signal:AbortSignal.timeout(15000)});
    reads.set(chat,result);
    const clear=()=>{if(reads.get(chat)===result)reads.delete(chat);};
    void result.then(clear,clear);
  }
  const value=await result;
  init?.signal?.throwIfAborted();
  return value;
}
