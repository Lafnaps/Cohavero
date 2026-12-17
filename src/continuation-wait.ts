import {createHash} from 'node:crypto';
import type {Store} from './store.ts';
import type {Work} from './workspace-mail.ts';
import type {Conversation, Message, ContinuationWait} from './types.ts';
import {settingsIdentity, sameSettingsIdentity} from './execution-settings.ts';
import {parseWorkRow, parseWorkRows, type RawWorkRow} from './workflow/work-row.ts';
import {resolveMessageOriginCode} from './system-facts.ts';

// Read-only diagnostics, never admission, a persisted deadline or a retry budget.
const noticeAfterMs = 120000 as const;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export function childrenWakeMessageId(
  parentId: string,
  works: readonly Pick<Work, 'id' | 'status' | 'updatedAt'>[],
): string {
  return 'children-' + hash(parentId + works.map((w) => w.id + w.status + w.updatedAt).join(':')).slice(0, 40);
}

function verifyImmediatePriorParentTurn(
  store: Store,
  c: Conversation,
  p: Work,
  wakeMessage: Message,
  sourceInputId: string,
  sourceTurnId: string,
): boolean {
  const prev = sourceInputId ? store.message(sourceInputId) : null;
  if (
    !prev ||
    prev.conversationId !== c.id ||
    prev.taskId !== p.id ||
    !['user', 'system'].includes(prev.role) ||
    prev.workId ||
    prev.purpose ||
    prev.status !== 'completed' ||
    prev.completionPending ||
    !prev.nativeTurnId ||
    prev.nativeTurnId !== sourceTurnId
  ) {
    return false;
  }
  const between = store.db
    .prepare(
      `SELECT j.rowid, coalesce(d.data_json,j.data) AS data
       FROM message_journal j
       LEFT JOIN message_streaming_drafts d ON d.id=j.id
       WHERE j.conversation_id=?
         AND j.rowid > (SELECT rowid FROM message_journal WHERE id=?)
         AND j.rowid <= (SELECT rowid FROM message_journal WHERE id=?)
       ORDER BY j.rowid
       LIMIT 101`,
    )
    .all(c.id, prev.id, wakeMessage.id) as {rowid: number; data: string}[];
  if (between.length === 0 || between.length > 100) return false;
  let sawWake = false;
  for (const x of between) {
    const q: Message = JSON.parse(x.data);
    if (q.id === wakeMessage.id) {
      sawWake = true;
      continue;
    }
    if (
      q.role === 'assistant' ||
      q.purpose === 'workspace_result' ||
      q.status === 'cancelled' ||
      (q.role === 'user' &&
        !q.sender &&
        !q.workId &&
        !q.purpose &&
        q.deliveryMode === 'immediate' &&
        q.status === 'steered_completed' &&
        q.taskId === p.id &&
        q.nativeTurnId === prev.nativeTurnId)
    ) {
      continue;
    }
    return false;
  }
  return sawWake;
}

function matchesChildrenWakeId(
  store: Store,
  c: Conversation,
  p: Work,
  m: Message,
  children: readonly Work[],
  expectedSource?: {inputId: string; turnId: string},
): boolean {
  const pw = m.parentWake;
  // Genuine pre-parentWake legacy message (no parentWake receipt present)
  if (!pw) {
    return m.id === childrenWakeMessageId(p.id, children);
  }
  // When parentWake receipt IS present, ALWAYS verify every binding field - never short-circuit on legacy ID!
  if (pw.version !== 1 || pw.taskId !== p.id || !pw.sourceInputId || !pw.sourceTurnId) return false;
  if (expectedSource) {
    if (pw.sourceInputId !== expectedSource.inputId || pw.sourceTurnId !== expectedSource.turnId) return false;
  } else if (!verifyImmediatePriorParentTurn(store, c, p, m, pw.sourceInputId, pw.sourceTurnId)) {
    return false;
  }
  if (pw.inputHash !== hash(JSON.stringify([m.id, m.text, m.attachments, m.deliveryMode]))) return false;
  const colleagueEvents = (pw.events || []).filter((e) => !e.source);
  if (!colleagueEvents.length) return false;
  const eventByChildId = new Map<string, (typeof colleagueEvents)[number]>();
  for (const ev of colleagueEvents) {
    if (ev.event !== 'completed' || !ev.childId || eventByChildId.has(ev.childId)) return false;
    eventByChildId.set(ev.childId, ev);
  }
  const deltaChildren = children.filter((w) => {
    const ev = eventByChildId.get(w.id);
    return !!ev && w.status === 'completed' && w.messageId === ev.inputId && w.report?.turnId === ev.turnId;
  });
  if (deltaChildren.length !== colleagueEvents.length) return false;
  return m.id === childrenWakeMessageId(p.id, deltaChildren) || m.id === childrenWakeMessageId(p.id, children);
}
function time(s: unknown): number {
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s)) return NaN;
  const n=Date.parse(s);return Number.isFinite(n) && n>=Date.UTC(2000,0,1) && new Date(n).toISOString()===s ? n : NaN;
}
export function continuationWait(store: Store, c: Conversation, m: Message, now: number): ContinuationWait | undefined {
  if (!Number.isSafeInteger(now) || now<Date.UTC(2000,0,1) || now>8640000000000000) return;
  if (m.role!=='system' || resolveMessageOriginCode(m, store.db)!=='owner_continuation' || m.workId || m.purpose ||
      m.status!=='queued' || !m.taskId || m.conversationId!==c.id) return;
  const base={inputId:m.id,taskId:m.taskId,sampledAt:new Date(now).toISOString(),noticeAfterMs};
  const unknown=(reason: 'binding'|'time'): ContinuationWait => ({...base,state:'unknown',reason});
  const row=store.db.prepare('SELECT status, data FROM workspace_work WHERE id=?').get(m.taskId) as RawWorkRow|undefined;
  const p:Work|undefined=row && parseWorkRow(row), r=p?.report;
  const prior=p?.messageId ? store.message(p.messageId) : null, e=c.currentExecution;
  if (!p || p.origin!=='chat' || p.kind!=='task' || p.status!=='running' || p.conversationId!==c.id || c.activeTaskId!==p.id ||
      !r || !['waiting_children','continue','completed'].includes(r.status) || r.messageId!==prior?.id || prior?.taskId!==p.id || prior.conversationId!==c.id ||
      !['user','system'].includes(prior.role) || prior.workId || prior.purpose ||
      prior.status!=='completed' || prior.completionPending || !prior.nativeTurnId || r.turnId!==prior.nativeTurnId ||
      !r.settingsIdentity || !sameSettingsIdentity(settingsIdentity(c),r.settingsIdentity) ||
      !c.executionBinding || c.executionBinding.nativeSessionId!==c.nativeId || c.executionBinding.engine!==c.engine ||
      c.executionBinding.profile!==c.profile || c.executionBinding.executionHostId!==(c.executionHostId||null) || c.executionBinding.pendingInputId ||
      !e || e.version!==1 || e.phase!=='finished' || e.conversationId!==c.id || e.nativeSessionId!==c.nativeId || e.inputId!==prior.id || e.turnId!==r.turnId ||
      m.nativeTurnId || m.completionPending) return unknown('binding');
  const journal=store.db.prepare(`SELECT j.rowid,coalesce(d.data_json,j.data) AS data FROM message_journal j LEFT JOIN message_streaming_drafts d ON d.id=j.id WHERE j.conversation_id=? AND j.rowid>(SELECT rowid FROM message_journal WHERE id=?) ORDER BY j.rowid LIMIT 101`)
    .all(c.id,prior.id) as {rowid:number,data:string}[];
  if (journal.length>100 || !journal.some(x=>JSON.parse(x.data).id===m.id)) return unknown('binding');
  for (const x of journal) {
    const q:Message=JSON.parse(x.data);
    if (q.id===m.id || q.role==='assistant' || q.purpose==='workspace_result' || q.status==='cancelled' ||
        q.role==='user' && !q.sender && !q.workId && !q.purpose && q.deliveryMode==='immediate' &&
        q.status==='steered_completed' && q.taskId===p.id && q.nativeTurnId===prior.nativeTurnId) continue;
    return unknown('binding');
  }
  const children=parseWorkRows(store.db.prepare('SELECT status, data FROM workspace_work WHERE parent=? ORDER BY rowid LIMIT 101').all(p.id) as unknown as RawWorkRow[]);
  if (!children.length || children.length>100 || children.some(w=>w.parent!==p.id || w.root!==p.root || w.status==='uncertain')) return unknown('binding');
  const committed=(w:Work) => {
    if (w.status==='cancelled') return true;
    if (!['completed','waiting_owner'].includes(w.status)) return true;
    const report=w.report, input=w.messageId ? store.message(w.messageId) : null;
    const chat=input && store.db.prepare('SELECT data FROM conversations WHERE id=?').get(input.conversationId) as {data:string}|undefined;
    return !!report && report.status===w.status && report.messageId===input?.id && input?.workId===w.id &&
      input.conversationId===w.conversationId && input.status==='completed' && !input.completionPending &&
      !!report.turnId && input.nativeTurnId===report.turnId && !!report.settingsIdentity &&
      !!chat && sameSettingsIdentity(settingsIdentity(JSON.parse(chat.data)),report.settingsIdentity);
  };
  if (!children.every(committed)) return unknown('binding');
  if (children.every(w=>['completed','cancelled'].includes(w.status))) {
    if (!matchesChildrenWakeId(store, c, p, m, children, {inputId: prior.id, turnId: prior.nativeTurnId})) return unknown('binding');
  } else {
    // Reconstruct only the full currently proven ledger group. Earlier partial
    // groups cannot be inferred from text or guessed subsets: remain unknown.
    const blocked=children.filter(w=>w.status==='waiting_owner').map(w=>({w,key:hash(JSON.stringify([w.id,w.messageId,w.status,w.reason,w.report?.status,w.report?.waitFor]))}));
    const done=children.filter(w=>w.status==='completed').map(w=>({w,key:hash(JSON.stringify([w.id,w.messageId,w.result||w.reason,w.resultAttachments||[]]))}));
    if (blocked.some(n=>p.blockedChildNotices?.[n.w.id]!==n.key) || done.some(n=>p.completedChildNotices?.[n.w.id]!==n.key)) return unknown('binding');
    const receipt=store.db.prepare(`SELECT 1 FROM message_journal j LEFT JOIN message_streaming_drafts d ON d.id=j.id WHERE j.id=? AND j.conversation_id=? AND json_extract(coalesce(d.data_json,j.data),'$.purpose')='workspace_result' AND json_extract(coalesce(d.data_json,j.data),'$.status')='completed' AND j.rowid>(SELECT rowid FROM message_journal WHERE id=?) AND j.rowid<(SELECT rowid FROM message_journal WHERE id=?)`);
    if (done.some(n=>!receipt.get('work-result-'+n.w.id,c.id,prior.id,m.id)) || !blocked.length && !done.length) return unknown('binding');
    const expected=(done.length?'child-update-':'child-blocked-')+hash(p.id+[...blocked,...done].map(n=>n.key).join(':')).slice(0,40);
    if (m.id!==expected) return unknown('binding');
  }
  const at=time(m.createdAt), start=time(prior.createdAt);
  if (!Number.isSafeInteger(now) || !Number.isFinite(at) || !Number.isFinite(start) || at<start || at>now ||
      children.some(w=>!Number.isSafeInteger(w.updatedAt) || w.updatedAt>at)) return unknown('time');
  return {...base,state:'known',priorInputId:prior.id,priorTurnId:prior.nativeTurnId,queuedAt:m.createdAt,ageMs:now-at,overdue:now-at>=noticeAfterMs};
}

// A separate observation outside the queue. Never reconstruct a historical
// parent report from input text: OwnerTasks.bind clears it at the next start.
// Even an exact current report is not a receipt for handling a child revision.
export function resultHandlingWait(store: Store, c: Conversation, now: number,
  blocks:{stopped:boolean;registry:boolean;projectPaused:boolean}): import('./types.ts').ChatActivity['resultHandlingWait'] {
  if (!Number.isSafeInteger(now) || now<Date.UTC(2000,0,1) || now>8640000000000000 || !c.activeTaskId) return;
  const row=store.db.prepare('SELECT status, data FROM workspace_work WHERE id=?').get(c.activeTaskId) as RawWorkRow|undefined;
  const p:Work|undefined=row && parseWorkRow(row), m=p?.messageId ? store.message(p.messageId) : null;
  if (!p || p.origin!=='chat' || p.kind!=='task' || p.conversationId!==c.id || !m || m.taskId!==p.id ||
      m.conversationId!==c.id || m.workId || m.purpose || !['user','system'].includes(m.role) || !m.nativeTurnId) return;
  const before=p.status==='waiting_children' && m.status==='completed';
  const after=p.status==='running' && ['sending','accepted'].includes(m.status) &&
    m.role==='system' && resolveMessageOriginCode(m, store.db)==='owner_continuation';
  if (!before && !after) return;
  const children=parseWorkRows(store.db.prepare('SELECT status, data FROM workspace_work WHERE parent=? ORDER BY rowid LIMIT 101').all(p.id) as unknown as RawWorkRow[]);
  if (!children.some(w=>w.status==='completed')) return;
  const base={taskId:p.id,inputId:m.id,turnId:m.nativeTurnId,sampledAt:new Date(now).toISOString(),handling:'unknown' as const,reportObserved:false};
  const unknown=(reason:'binding'|'time') => ({...base,phase:'unknown' as const,reason});
  const b=c.executionBinding,e=c.currentExecution,r=p.report;
  if (!b || b.pendingInputId || b.nativeSessionId!==c.nativeId || b.engine!==c.engine || b.profile!==c.profile ||
      b.executionHostId!==(c.executionHostId||null) || !e || e.version!==1 || e.conversationId!==c.id ||
      e.nativeSessionId!==c.nativeId || e.inputId!==m.id || e.turnId!==m.nativeTurnId ||
      e.phase!==(before?'finished':'running') || m.completionPending || children.length>100 ||
      children.some(w=>w.parent!==p.id || w.root!==p.root || w.status==='uncertain')) return unknown('binding');
  const exactReport=!!r && r.messageId===m.id && r.turnId===m.nativeTurnId && !!r.settingsIdentity &&
    sameSettingsIdentity(settingsIdentity(c),r.settingsIdentity);
  if (before && (!exactReport || !['waiting_children','continue','completed'].includes(r!.status)) || after && r && !exactReport) return unknown('binding');
  const journal=(store.db.prepare('SELECT coalesce(d.data_json,j.data) AS data FROM message_journal j LEFT JOIN message_streaming_drafts d ON d.id=j.id WHERE j.conversation_id=? AND j.rowid>(SELECT rowid FROM message_journal WHERE id=?) ORDER BY j.rowid LIMIT 101')
    .all(c.id,m.id) as {data:string}[]).map(x=>JSON.parse(x.data) as Message);
  if (journal.length>100 || journal.some(q=>!(q.role==='assistant' || q.purpose==='workspace_result' || q.status==='cancelled' ||
      q.role==='user' && !q.sender && !q.workId && !q.purpose &&
      q.deliveryMode==='immediate' && q.status==='steered_completed' && q.taskId===p.id && q.nativeTurnId===m.nativeTurnId))) return unknown('binding');
  for (const w of children.filter(w=>['completed','waiting_owner'].includes(w.status))) {
    const cr=w.report, input=w.messageId ? store.message(w.messageId) : null;
    const chat=input && store.db.prepare('SELECT data FROM conversations WHERE id=?').get(input.conversationId) as {data:string}|undefined;
    if (!cr || cr.status!==w.status || cr.messageId!==input?.id || input?.workId!==w.id || input.conversationId!==w.conversationId ||
        input.status!=='completed' || input.completionPending || !cr.turnId || input.nativeTurnId!==cr.turnId ||
        !chat || !cr.settingsIdentity || !sameSettingsIdentity(settingsIdentity(JSON.parse(chat.data)),cr.settingsIdentity)) return unknown('binding');
  }
  const done=children.filter(w=>w.status==='completed').map(w=>({w,key:hash(JSON.stringify([w.id,w.messageId,w.result||w.reason,w.resultAttachments||[]]))}));
  if (before) {
    // Match the existing revision ledger and journal order. Receipt time means
    // arrival in this chat, not child completion or first eligibility to run.
    const fresh=done.filter(n=>p.completedChildNotices?.[n.w.id]!==n.key);
    if (!fresh.length) return;
    const receipt=store.db.prepare("SELECT coalesce(d.data_json,j.data) AS data FROM message_journal j LEFT JOIN message_streaming_drafts d ON d.id=j.id WHERE j.id=? AND j.conversation_id=? AND j.rowid>(SELECT rowid FROM message_journal WHERE id=?)");
    const receipts=fresh.map(n=>{
      const row=receipt.get('work-result-'+n.w.id,c.id,m.id) as {data:string}|undefined;
      const q:Message|undefined=row && JSON.parse(row.data);
      return {w:n.w,q};
    });
    if (receipts.some(({q})=>!q || q.taskId!==p.id || q.role!=='system' || q.purpose!=='workspace_result' || q.status!=='completed' || q.conversationId!==c.id)) return unknown('binding');
    const times=receipts.map(({w,q})=>({at:time(q!.createdAt),updated:w.updatedAt}));
    if (times.some(t=>!Number.isFinite(t.at) || t.at>now || !Number.isSafeInteger(t.updated) || t.updated>t.at || t.at<time(m.createdAt)) || !Number.isFinite(time(m.createdAt))) return unknown('time');
    const at=Math.min(...times.map(t=>t.at));
    const reason=c.status==='paused_by_owner' ? 'owner_pause' : blocks.stopped ? 'dispatcher_stopped' : blocks.registry ? 'registry'
      : blocks.projectPaused ? 'project_paused' : 'unverified';
    return {...base,phase:'before_enqueue',reason,age:{source:'result_receipt',since:new Date(at).toISOString(),elapsedMs:now-at}};
  }
  // Full current revision group + durable ledgers + exact native tuple, never
  // an ID prefix or the instruction text. Partial/history groups stay unknown.
  if (children.every(w=>['completed','cancelled'].includes(w.status))) {
    if (!matchesChildrenWakeId(store, c, p, m, children)) return unknown('binding');
  } else {
    const blocked=children.filter(w=>w.status==='waiting_owner').map(w=>({w,key:hash(JSON.stringify([w.id,w.messageId,w.status,w.reason,w.report?.status,w.report?.waitFor]))}));
    if (blocked.some(n=>p.blockedChildNotices?.[n.w.id]!==n.key) || done.some(n=>p.completedChildNotices?.[n.w.id]!==n.key)) return unknown('binding');
    const expected='child-update-'+hash(p.id+[...blocked,...done].map(n=>n.key).join(':')).slice(0,40);
    if (m.id!==expected) return unknown('binding');
  }
  const receipt=store.db.prepare("SELECT coalesce(d.data_json,j.data) AS data FROM message_journal j LEFT JOIN message_streaming_drafts d ON d.id=j.id WHERE j.id=? AND j.conversation_id=? AND j.rowid<(SELECT rowid FROM message_journal WHERE id=?)");
  for (const n of done) {
    const row=receipt.get('work-result-'+n.w.id,c.id,m.id) as {data:string}|undefined, q:Message|undefined=row && JSON.parse(row.data);
    if (!q || q.taskId!==p.id || q.role!=='system' || q.purpose!=='workspace_result' || q.status!=='completed') return unknown('binding');
  }
  const at=time(e.startedAt), enqueued=time(m.createdAt);
  const seconds=['native_turn_started_at','native_task_started_at'].includes(e.startSource||'') && e.precision==='seconds' && at%1000===0;
  const milliseconds=e.startSource==='native_task_started_event' && e.precision==='milliseconds';
  if (e.startStatus!=='known' || !(seconds || milliseconds) || !Number.isFinite(at) || !Number.isFinite(enqueued) ||
      at>now || enqueued>now || at+(seconds?999:0)<enqueued || children.some(w=>!Number.isSafeInteger(w.updatedAt) || w.updatedAt>enqueued)) return unknown('time');
  return {...base,phase:'after_start',reason:'unverified',reportObserved:exactReport,age:{source:'native_start',since:e.startedAt!,elapsedMs:now-at}};
}
