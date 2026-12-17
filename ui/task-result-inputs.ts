import {useEffect, useMemo, useState} from 'react';
import type {taskResultCompanions, TaskResultNotice} from './task-result-receipts';

type Evidence = Parameters<typeof taskResultCompanions>[2];
type InputState = {id: string; status: string; nativeTurnId: string};
type Request = {id: string; taskId: string; updatedAt: number; topic: string; seq: number};

// A restored tail may contain the final answer but not the input which closed
// its task. Fetch only that input's public state, never the missing transcript.
export function missingTaskResultInputs(
  items: TaskResultNotice[], chatId: string, tasks: Evidence['tasks'], messages: Evidence['messages'],
): Request[] {
  if (!chatId) return [];
  const loaded = new Set(messages.map(message => message.id));
  const requests = new Map<string, Request>();
  for (const notice of items) {
    if (notice.kind !== 'result' || notice.chat !== chatId || !notice.unread || notice.held ||
        notice.status !== 'completed' || !notice.workId || notice.taskId !== notice.workId ||
        notice.topic !== 'work:' + notice.workId || notice.messageId ||
        !Number.isSafeInteger(notice.seq) || notice.seq < 1) continue;
    const task = tasks.find(task => task.id === notice.workId);
    if (!task || task.origin !== 'chat' || task.kind !== 'task' || task.conversationId !== chatId ||
        task.status !== 'completed' || task.report?.status !== 'completed' ||
        !task.messageId || task.report.messageId !== task.messageId || loaded.has(task.messageId) ||
        !Number.isSafeInteger(task.updatedAt) || task.updatedAt! <= 0 ||
        Date.parse(notice.createdAt || '') !== task.updatedAt ||
        typeof task.result !== 'string' || !task.result.trim() || task.report.summary !== task.result ||
        notice.text !== task.result.replace(/\s+/g, ' ').trim().slice(0, 1200)) continue;
    if (!messages.some(final => final.conversationId === chatId && final.taskId === task.id &&
        !final.workId && final.role === 'assistant' && final.authorKind === 'primary' &&
        final.status === 'completed' && !!final.nativeTurnId && !!final.text?.trim() &&
        Number.isFinite(Date.parse(final.createdAt || '')) && Date.parse(final.createdAt!) <= task.updatedAt!)) continue;
    requests.set(task.messageId, {id: task.messageId, taskId: task.id, updatedAt: task.updatedAt!,
      topic: notice.topic, seq: notice.seq});
  }
  return [...requests.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function checkedTaskInputState(value: unknown, id: string): InputState | null {
  const message = (value as any)?.message;
  return message?.id === id && message.status === 'completed' &&
    typeof message.nativeTurnId === 'string' && !!message.nativeTurnId.trim()
    ? {id, status: message.status, nativeTurnId: message.nativeTurnId} : null;
}

export function useTaskResultInputs({chatId, items, tasks, messages, api}: {
  chatId: string; items: TaskResultNotice[]; tasks: Evidence['tasks']; messages: Evidence['messages'];
  api: (url: string, options?: any) => Promise<any>;
}) {
  const signature = JSON.stringify(missingTaskResultInputs(items, chatId, tasks, messages));
  const requests = useMemo<Request[]>(() => JSON.parse(signature), [signature]);
  const [snapshot, setSnapshot] = useState<{chat: string; signature: string; states: Record<string, InputState>}>(
    {chat: '', signature: '', states: {}});
  useEffect(() => {
    const controller = new AbortController();
    const states: Record<string, InputState> = {};
    const pending = new Set<string>();
    let busy = false;
    const publish = () => {
      if (!controller.signal.aborted) setSnapshot({chat: chatId, signature, states: {...states}});
    };
    publish();
    const read = async () => {
      if (!chatId || controller.signal.aborted || busy || document.visibilityState !== 'visible') return;
      busy = true;
      const remaining = requests.filter(request => !states[request.id] && !pending.has(request.id));
      let next = 0;
      try { await Promise.all(Array.from({length: Math.min(2, remaining.length)}, async () => {
        while (!controller.signal.aborted && next < remaining.length) {
          const request = remaining[next++]; pending.add(request.id);
          try {
            const value = await api(`/conversations/${encodeURIComponent(chatId)}/message-state?message=${encodeURIComponent(request.id)}`, {
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
            });
            const state = checkedTaskInputState(value, request.id);
            if (state && !controller.signal.aborted) {states[request.id] = state; publish();}
          } catch { /* Read-only evidence is unavailable; do not infer a turn. */ }
          finally {pending.delete(request.id);}
        }
      })); } finally {busy = false;}
    };
    void read();
    const refresh = () => void read();
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [chatId, signature, requests, api]);
  // Do not expose even one render of a previous chat or task revision.
  return useMemo(() => snapshot.chat === chatId && snapshot.signature === signature
    ? {chat: chatId, states: snapshot.states} : {chat: chatId, states: {}}, [snapshot, chatId, signature]);
}
