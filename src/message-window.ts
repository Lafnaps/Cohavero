import type {Store} from './store.ts';
import {resolveVerifiedTaskOrigin} from './delivery.ts';
import type {Work} from './workspace-mail.ts';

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

type TaskAnchor = {id: string; position: number};
const taskMatch = "(json_extract(data,'$.taskId') = ? OR json_extract(data,'$.workId') = ?)";

export function resolveTaskAnchorMessage(
  store: Store,
  chat: string,
  taskId: string,
  originOrWork?: string | Pick<Work, 'originMessageId' | 'key'>,
): TaskAnchor | null {
  const workLike = typeof originOrWork === 'string'
    ? {originMessageId: originOrWork, key: ''}
    : originOrWork;
  if (workLike) {
    const verified = resolveVerifiedTaskOrigin(store, chat, workLike);
    if (verified) {
      const position = store.messageRowid(chat, verified.id);
      if (position !== null) return {id: verified.id, position};
    }
  }
  const first = store.db.prepare(
    `SELECT id, rowid AS position FROM message_journal
     WHERE conversation_id=? AND ${taskMatch}
     ORDER BY CASE WHEN json_extract(data,'$.role')='user'
                    AND json_extract(data,'$.sender') IS NULL
                    AND json_extract(data,'$.workId') IS NULL
                    AND json_extract(data,'$.purpose') IS NULL
                   THEN 0 ELSE 1 END, rowid ASC LIMIT 1`,
  ).get(chat, taskId, taskId) as TaskAnchor | undefined;
  return first ? {...first} : null;
}

export function taskMessageWindow(store: Store, chat: string, taskId: string, before = 0, limit = 120) {
  if (!Number.isSafeInteger(before) || before < 0) throw Object.assign(Error('Invalid history cursor'), {status: 400});
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw Object.assign(Error('Page size must be between 1 and 200'), {status: 400});
  }
  const rows = store.db.prepare(
    `SELECT rowid AS position, data FROM messages
     WHERE conversation_id=? AND ${taskMatch} ${before ? 'AND rowid < ?' : ''}
     ORDER BY rowid DESC LIMIT ?`,
  ).all(chat, taskId, taskId, ...(before ? [before] : []), limit + 1) as {position: number; data: string}[];
  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  rows.reverse();
  return {
    messages: rows.map(r => ({...JSON.parse(r.data), position: r.position})),
    oldestCursor: rows[0]?.position ?? null,
    newestCursor: rows.at(-1)?.position ?? null,
    hasMore,
    hasNewer: false,
    windowKey: JSON.stringify(['task-v1', taskId, before]),
    windowDirection: 'task' as const,
    windowAnchor: before,
    taskFilterId: taskId,
  };
}
