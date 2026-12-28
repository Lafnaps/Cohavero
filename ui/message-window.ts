export type ChatWindow =
  | {direction: 'tail' | 'around' | 'before' | 'after'; anchor?: number; anchorId?: string; anchorTaskId?: string}
  | {direction: 'task'; taskId: string; before?: number};
export const tailWindow=():ChatWindow=>({direction:'tail',anchor:0});
export function savedMessageWindow(saved:any):ChatWindow {
  if(saved.follow!==false)return tailWindow();
  if(saved.anchor?.startsWith('native:'))return {direction:'around',anchor:1};
  if(Number.isSafeInteger(saved.position)&&saved.position>0)return {direction:'around',anchor:saved.position};
  // Legacy web IDs can be resolved by the server, scoped to this conversation.
  if(typeof saved.anchor==='string'&&/^[\da-f]{8}-[\da-f-]{27,}$/i.test(saved.anchor))return {direction:'around',anchorId:saved.anchor};
  return Number.isSafeInteger(saved.from)&&saved.from>0?{direction:'around',anchor:saved.from}:tailWindow();
}
export function messageWindowKey(window:ChatWindow):string {
  if(window.direction==='task')return JSON.stringify(['task-v1',window.taskId,window.before||0]);
  if(window.anchorId || window.anchorTaskId)return '';
  return JSON.stringify(['bounded-v1',window.direction,window.direction==='tail'?0:window.anchor||0]);
}
export function messageWindowRoute(chat:string,window:ChatWindow) {
  if(window.direction==='task') {
    const params=new URLSearchParams({view:'chat',window:'task',taskId:window.taskId});
    if(window.before && window.before>0)params.set('before',String(window.before));
    return '/conversations/'+chat+'?'+params;
  }
  const params=new URLSearchParams({view:'chat',window:'bounded',direction:window.direction});
  if(window.anchorId)params.set('anchorId',window.anchorId);
  else if(window.anchorTaskId)params.set('anchorTaskId',window.anchorTaskId);
  else if(window.direction!=='tail')params.set('anchor',String(window.anchor));
  return '/conversations/'+chat+'?'+params;
}
export function adjacentMessageWindow(messages:any[],direction:'before'|'after'):ChatWindow|null {
  if(!messages.length)return null;
  // Keep half the previous window, so the visible boundary survives navigation.
  const index=direction==='before'?Math.min(60,messages.length-1):Math.max(0,messages.length-61);
  return {direction,anchor:messages[index].position};
}
export type ReadingAnchor={messageId?:string;offset:number;top:number;height:number};
export function captureReadingAnchor(box:HTMLElement):ReadingAnchor {
  const top=box.getBoundingClientRect().top;
  const item=[...box.querySelectorAll<HTMLElement>('[data-message-id]')].find(e=>e.getClientRects().length&&e.getBoundingClientRect().height>0&&e.getBoundingClientRect().bottom>top);
  return {messageId:item?.dataset.messageId,offset:item?item.getBoundingClientRect().top-top:0,top:box.scrollTop,height:box.scrollHeight};
}
export function restoreReadingAnchor(box:HTMLElement,anchor:ReadingAnchor) {
  const item=[...box.querySelectorAll<HTMLElement>('[data-message-id]')].find(e=>e.dataset.messageId===anchor.messageId&&e.getClientRects().length&&e.getBoundingClientRect().height>0);
  if(!item)return false;
  box.scrollTop+=item.getBoundingClientRect().top-box.getBoundingClientRect().top-anchor.offset;
  return true;
}
