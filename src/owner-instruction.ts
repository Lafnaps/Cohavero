import type {Store} from './store.ts';

export function latestOwnerInstructionId(store: Store, chatId: string, activeTaskId?: string): string | null {
  const m = store.findLastMessageMetadata(
    chatId,
    (msg) =>
      msg.role === 'user' &&
      !msg.sender &&
      !msg.workId &&
      !msg.purpose &&
      msg.status !== 'cancelled' &&
      // 109-V2-P1-01: An in-turn steer refines its target native turn and never replaces a newer
      // standalone queued owner prompt B as the latest authorizing owner instruction.
      !msg.status.startsWith('steer') &&
      (!activeTaskId || !msg.taskId || msg.taskId === activeTaskId),
  );
  return m?.id ?? null;
}
