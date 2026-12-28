import {completedWorkspaceProgress, publicProgressKind, workspaceProgressType} from '../src/public-progress';

type Stage = {id:string;title:string;status:string;startedAt:number;completedAt?:number;startMessageId?:string;endMessageId?:string;branch?:string;turnIds?:string[]};
type TaskState = {id: string; status: string; createdAt?: number | string; updatedAt?: number | string; stages?: Stage[]};
const scope = (message: any): string => message.progressScopeConflict ? '' : message.taskId || message.workId || '';
const time = (value: unknown) => typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
const turnIdOf = (message: any): string =>
  typeof message?.nativeTurnId === 'string' && message.nativeTurnId.length > 0
    ? message.nativeTurnId
    : typeof message?.adapterTurnId === 'string' && message.adapterTurnId.length > 0
      ? message.adapterTurnId
      : '';

export function completedStage(message:any,tasks:readonly TaskState[]|null) {
  if (message.progressScopeConflict) return;
  const stamp=time(message.createdAt);
  if (!Number.isFinite(stamp)) return;
  const stages=tasks?.find(t=>t.id===scope(message))?.stages;
  const turn = message.parentTurnId || turnIdOf(message);
  return stages?.find(s=>s.status==='completed' && !!s.endMessageId &&
    (s.branch || !stages.some(other=>other.branch && other.turnIds?.includes(turn))) &&
    (!s.branch || (!!turn && s.turnIds?.includes(turn))) &&
    Number.isFinite(s.startedAt) && Number.isFinite(s.completedAt) && stamp>=s.startedAt && stamp<s.completedAt!);
}

export interface CompletedProgressGroups {
  folds: Map<string, number>;
  headByMember: Map<string, string>;
  countByHead: Map<string, number>;
}

// Task completion is separate from the end of an assistant turn. Null means the
// task snapshot is loading/unavailable; missing identities never prove completion.
// This is a presentation map only: every entry stays in Work progress.
export function completedProgressGroups(
  messages: any[],
  enabled = true,
  tasks: readonly TaskState[] | null = [],
  availableIds?: ReadonlySet<string>,
  expandedHeads?: ReadonlySet<string>,
): CompletedProgressGroups {
  const folds = new Map<string, number>();
  const headByMember = new Map<string, string>();
  const countByHead = new Map<string, number>();
  if (!enabled) return {folds, headByMember, countByHead};
  const recordGroup = (group: any[]) => {
    if (!group.length) return;
    const headId = group[0].id;
    countByHead.set(headId, group.length);
    for (const member of group) headByMember.set(member.id, headId);
    if (!expandedHeads?.has(headId)) {
      group.forEach((m, n) => folds.set(m.id, n === 0 ? group.length : 0));
    }
  };
  const finishedTurns = new Set(messages.filter(m =>
    m.role === 'assistant' && m.status === 'completed' && m.authorKind === 'primary' &&
    turnIdOf(m).length > 0).map(turnIdOf));
  const isFinishedTurnContinuation = (m: any, kind: ReturnType<typeof publicProgressKind>): boolean => {
    if (m.role !== 'system' || kind !== 'notice' || m.kind === 'question' || m.progressScopeConflict ||
        m.attachments?.length || m.attachmentCount > 0) return false;
    if (availableIds && !availableIds.has(m.id)) return false;
    const turn = turnIdOf(m);
    if (!turn || !finishedTurns.has(turn)) return false;
    if (workspaceProgressType(m) === 'continuation' && completedWorkspaceProgress(m)) return true;
    return m.source === 'database' && m.progressType === 'continuation' && m.status === 'completed' && !m.completionPending;
  };
  if (tasks === null) {
    const turnGroups = new Map<string, any[]>();
    for (const m of messages) {
      const kind = publicProgressKind(m);
      const turn = turnIdOf(m);
      const isFinishedTurnProgress = m.turnProgress === true && kind === 'commentary' &&
        turn.length > 0 && finishedTurns.has(turn);
      if (isFinishedTurnProgress || isFinishedTurnContinuation(m, kind)) {
        const key = 'turn:' + turn, group = turnGroups.get(key) || [];
        group.push(m); turnGroups.set(key, group);
      }
    }
    for (const group of turnGroups.values()) recordGroup(group);
    return {folds, headByMember, countByHead};
  }
  const completed = new Map(tasks.filter(t=>t.status === 'completed').map(t=>[t.id,t]));
  for (const m of messages) {
    const task = completed.get(scope(m));
    if (!task) continue;
    // Message and task requests are independent. A resumed turn can arrive
    // before the next task poll: keep the entire reopened task visible already.
    if (['accepted','sending','streaming'].includes(m.status) || time(m.createdAt) > time(task.updatedAt)) completed.delete(task.id);
  }
  const firstTask = tasks.length ? Math.min(...tasks.map(t=>Number.isFinite(time(t.createdAt)) ? time(t.createdAt) : -Infinity)) : Infinity;
  // Only pre-task history can use the old final-answer rule. Do not guess the
  // owner of unbound modern events or borrow a final from another task.
  const legacy = (m: any) => !scope(m) && (!tasks.length || time(m.createdAt) < firstTask);
  const finals = messages.filter(m=>legacy(m) && m.role === "assistant" && m.status === "completed" && m.authorKind === "primary");
  const order = new Map(messages.map((m,index)=>[m.id,index]));
  const dated = finals.filter(m=>Number.isFinite(Date.parse(m.createdAt))).sort((a,b)=>Date.parse(a.createdAt)-Date.parse(b.createdAt) || order.get(a.id)!-order.get(b.id)!);
  const groups = new Map<string, any[]>();
  for(const m of messages) {
    const kind = publicProgressKind(m);
    const turn = turnIdOf(m);
    const isFinishedTurnProgress = m.turnProgress === true && kind === 'commentary' &&
      turn.length > 0 && finishedTurns.has(turn);
    const isFinishedContinuation = isFinishedTurnContinuation(m, kind);
    if (!kind || kind === 'error' || m.kind === 'question' || m.progressScopeConflict || m.attachments?.length || m.attachmentCount > 0 ||
      (!isFinishedTurnProgress && availableIds && !availableIds.has(m.id))) continue;
    if (isFinishedTurnProgress || isFinishedContinuation) {
      const stage = scope(m) ? completedStage(m, tasks) : undefined;
      const key = stage ? 'stage:' + scope(m) + ':' + stage.id : scope(m) && completed.has(scope(m)) ? 'task:' + scope(m) : 'turn:' + turn;
      const group = groups.get(key) || [];
      group.push(m); groups.set(key, group);
      continue;
    }
    // A helper's completed answer is work for its proven parent request. An
    // unbound helper final cannot borrow task ownership from nearby timestamps.
    if (kind === 'helper_result' && (!scope(m) || !m.parentTurnId)) continue;
    const task = scope(m);
    if (task) {
      const stage = completedStage(m,tasks);
      if (stage || completed.has(task)) {
        const key = stage ? 'stage:' + task + ':' + stage.id : 'task:' + task, group = groups.get(key) || [];
        group.push(m);groups.set(key,group);
      }
      continue;
    }
    if (!legacy(m)) continue;
    const stamp = Date.parse(m.createdAt);
    // A shared millisecond does not make a newer step part of an earlier final.
    // The caller's timeline already resolves timestamp ties by message position.
    const final = dated.find(f=>Date.parse(f.createdAt)>stamp || (Date.parse(f.createdAt)===stamp && order.get(f.id)!>order.get(m.id)!)) ||
      (!Number.isFinite(stamp) && m.role === "assistant" && m.authorKind === "primary" && m.nativeTurnId ? finals.find(f=>f.nativeTurnId===m.nativeTurnId) : undefined);
    if(!final) continue;
    const key = 'legacy:' + final.id, group = groups.get(key) || [];group.push(m);groups.set(key,group);
  }
  for(const group of groups.values()) recordGroup(group);
  return {folds, headByMember, countByHead};
}

export function completedProgress(messages: any[], enabled = true, tasks: readonly TaskState[] | null = [], availableIds?: ReadonlySet<string>) {
  return completedProgressGroups(messages, enabled, tasks, availableIds).folds;
}
