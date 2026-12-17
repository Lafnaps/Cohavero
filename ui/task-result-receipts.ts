// A task-completion notice is published after the final answer. Link it to that
// answer by the closing input/turn, never by a time allowance or task ID alone.
// This helper proves identity only; the caller must still observe actual reading.
export type TaskResultNotice = {
  topic: string; seq: number; kind?: string; chat?: string; taskId?: string;
  workId?: string; messageId?: string; status?: string; createdAt?: string;
  text?: string; unread?: boolean; held?: boolean;
};
type MessageEvidence = {
  id: string; conversationId?: string; taskId?: string; workId?: string;
  role?: string; status?: string; authorKind?: string; nativeTurnId?: string | null;
  createdAt?: string; text?: string;
};
type TaskEvidence = {
  id: string; origin?: string; kind?: string; conversationId?: string;
  messageId?: string; status?: string; updatedAt?: number; result?: string;
  report?: {status?: string; summary?: string; messageId?: string};
};
type IdentityEvidence = {kind?: string; phase?: string; turnId?: string};
export type TaskResultInputStates = {
  chat: string;
  states: Record<string, {id: string; status?: string; nativeTurnId?: string | null}>;
};
const stamp = (value: unknown) => typeof value === 'string' ? Date.parse(value) : NaN;
// Match the existing server's notice preview, including whitespace and truncation.
const preview = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, 1200);

export function taskResultCompanions(
  items: TaskResultNotice[], chatId: string,
  evidence: {tasks: TaskEvidence[]; messages: MessageEvidence[]; identities?: Record<string, IdentityEvidence>;
    inputStates?: TaskResultInputStates},
): Map<string, TaskResultNotice[]> {
  const links = new Map<string, TaskResultNotice[]>();
  if (!chatId) return links;
  const messages = new Map(evidence.messages.map(message => [message.id, message]));
  const tasks = new Map(evidence.tasks.map(task => [task.id, task]));
  for (const notice of items) {
    if (notice.kind !== 'result' || notice.chat !== chatId || !notice.unread || notice.held ||
        notice.status !== 'completed' || !notice.workId || notice.taskId !== notice.workId ||
        notice.topic !== 'work:' + notice.workId || notice.messageId ||
        !Number.isSafeInteger(notice.seq) || notice.seq <= 0) continue;
    const task = tasks.get(notice.workId);
    if (!task || task.origin !== 'chat' || task.kind !== 'task' || task.conversationId !== chatId ||
        task.status !== 'completed' || task.report?.status !== 'completed' ||
        !task.messageId || task.report.messageId !== task.messageId ||
        typeof task.result !== 'string' || !task.result.trim() || task.report.summary !== task.result ||
        !Number.isSafeInteger(task.updatedAt) || task.updatedAt! <= 0 ||
        stamp(notice.createdAt) !== task.updatedAt || notice.text !== preview(task.result)) continue;
    const input = messages.get(task.messageId);
    if (input && (input.conversationId !== chatId || input.taskId !== task.id || input.workId ||
        !['user', 'system'].includes(input.role || '') || input.status !== 'completed' ||
        !input.nativeTurnId || !Number.isFinite(stamp(input.createdAt)))) continue;
    // The existing message-state endpoint confirms an omitted input's identity
    // within this chat without fetching or rendering its historical contents.
    const inputState = !input && evidence.inputStates?.chat === chatId
      ? evidence.inputStates.states[task.messageId] : undefined;
    if (!input && (!inputState || inputState.id !== task.messageId ||
        inputState.status !== 'completed' || !inputState.nativeTurnId)) continue;
    const closingTurn = input?.nativeTurnId || inputState?.nativeTurnId;
    for (const final of evidence.messages) {
      if (final.conversationId !== chatId || final.taskId !== task.id || final.workId ||
          final.role !== 'assistant' || final.authorKind !== 'primary' || final.status !== 'completed' ||
          !final.nativeTurnId || final.nativeTurnId !== closingTurn ||
          !final.text?.trim() || !Number.isFinite(stamp(final.createdAt)) ||
          (input && stamp(final.createdAt) < stamp(input.createdAt)) || stamp(final.createdAt) > task.updatedAt!) continue;
      const identity = evidence.identities?.[final.id];
      // Missing native context is normal for LAN/other engines. Conflicting
      // positive evidence must never be overridden by the stored message.
      if (identity && (identity.kind !== 'primary' ||
          (identity.phase && !['final_answer', 'final'].includes(identity.phase)) ||
          (identity.turnId && identity.turnId !== final.nativeTurnId))) continue;
      const ownNotice = items.find(item => item.topic === 'result:' + final.id &&
        item.messageId === final.id && item.chat === chatId && item.kind === 'result');
      if (!ownNotice || ownNotice.held || ownNotice.taskId !== task.id ||
          stamp(ownNotice.createdAt) !== stamp(final.createdAt) || ownNotice.text !== preview(final.text)) continue;
      const linked = links.get(final.id) || [];
      if (!linked.some(item => item.topic === notice.topic && item.seq === notice.seq)) linked.push(notice);
      links.set(final.id, linked);
    }
  }
  return links;
}
