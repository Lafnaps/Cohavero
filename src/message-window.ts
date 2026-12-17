import type {Store} from './store.ts';

export type WindowDirection='tail'|'around'|'before'|'after';
export function messageWindow(store:Store,chat:string,anchor=0,direction:WindowDirection='tail') {
  if(!Number.isSafeInteger(anchor)||anchor<0||!['tail','around','before','after'].includes(direction)||
    (direction!=='tail'&&!anchor))throw Error('Invalid history window');
  const query=(condition:string,args:number[],order:'ASC'|'DESC',limit:number)=>store.db.prepare(
    `SELECT rowid AS position,data FROM messages WHERE conversation_id=? ${condition} ORDER BY rowid ${order} LIMIT ?`
  ).all(chat,...args,limit) as {position:number;data:string}[];
  let rows:{position:number;data:string}[];
  if(direction==='around') {
    const left=query('AND rowid<?',[anchor],'DESC',60),right=query('AND rowid>=?',[anchor],'ASC',60);
    // Near an edge, use the rest of the window on the available side.
    rows=left.length<60?query('AND rowid>=?',[left.at(-1)?.position||anchor],'ASC',120)
      :right.length<60?query('AND rowid<=?',[right.at(-1)?.position||anchor],'DESC',120)
      :[...left,...right];
  } else rows=query(direction==='tail'?'':direction==='before'?'AND rowid<?':'AND rowid>?',direction==='tail'?[]:[anchor],direction==='after'?'ASC':'DESC',120);
  rows.sort((a,b)=>a.position-b.position);
  const oldestCursor=rows[0]?.position||null,newestCursor=rows.at(-1)?.position||null;
  const exists=(comparison:string,value:number|null)=>!!store.db.prepare(`SELECT 1 FROM message_journal WHERE conversation_id=? ${value?`AND rowid${comparison}?`:''} LIMIT 1`).get(chat,...(value?[value]:[]));
  return {messages:rows.map(r=>({...JSON.parse(r.data),position:r.position})),oldestCursor,newestCursor,
    hasMore:oldestCursor!==null&&exists('<',oldestCursor),hasNewer:newestCursor!==null&&exists('>',newestCursor),
    windowKey:JSON.stringify(['bounded-v1',direction,direction==='tail'?0:anchor]),windowDirection:direction,windowAnchor:anchor};
}
