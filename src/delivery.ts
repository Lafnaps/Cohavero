import type { Store } from "./store.ts";
import type { Conversation, Message } from "./types.ts";
import { CommandRejectedError } from "./command-errors.ts";
import { parseWorkRow, type RawWorkRow } from "./workflow/work-row.ts";

export function deliveryMode(
  value: unknown,
): NonNullable<Message["deliveryMode"]> {
  if (value == null || value === "") return "immediate";
  if (value === "queue" || value === "after_step" || value === "after_task") return "after_step";
  if (value === "steer" || value === "immediate") return "immediate";
  throw new CommandRejectedError("INVALID_DELIVERY_MODE", "Unknown delivery mode", 400);
}

export interface PendingInputsOptions {
  conversationBusy?: boolean;
  historical?: boolean;
}

function unstartedQueuedWorkMeta(
  store: Store,
  chat: Conversation | undefined,
  hasActiveNonQueued: boolean,
  m: Message,
  options?: PendingInputsOptions,
): { canCancelWork: true; workUpdatedAt: number } | null {
  if (
    options?.conversationBusy ||
    options?.historical ||
    !chat ||
    ["running", "reconciling"].includes(chat.status) ||
    hasActiveNonQueued ||
    m.status !== "queued" ||
    m.purpose !== "workspace_work" ||
    !m.workId ||
    !!m.nativeTurnId ||
    !!m.turnIdentity ||
    m.completionPending === true ||
    chat.executionBinding?.pendingInputId === m.id ||
    chat.currentExecution?.inputId === m.id
  ) {
    return null;
  }
  try {
    const row = store.db
      .prepare("SELECT status, data FROM workspace_work WHERE id=?")
      .get(m.workId) as RawWorkRow | undefined;
    if (!row) return null;
    const w = parseWorkRow(row);
    if (
      w.origin === "chat" ||
      w.status !== "dispatched" ||
      w.conversationId !== chat.id ||
      w.messageId !== m.id
    ) {
      return null;
    }
    const attemptRow = store.db
      .prepare("SELECT data FROM workspace_attempts WHERE id=? AND work_id=?")
      .get(m.id, w.id) as { data: string } | undefined;
    if (attemptRow) {
      const attemptData = JSON.parse(attemptRow.data);
      if (
        attemptData?.status !== "queued" ||
        attemptData?.startedAt != null ||
        attemptData?.finishedAt != null ||
        attemptData?.nativeTurnId != null
      ) {
        return null;
      }
    }
    return { canCancelWork: true, workUpdatedAt: w.updatedAt };
  } catch {
    return null;
  }
}

/** Complete delivery list from the existing journal, independent of history pages.
 * An accepted turn is history, not a queued instruction. Missing native evidence
 * remains visible as uncertainty and never authorizes retransmission. */
export function pendingInputs(store: Store, chat: string, options?: PendingInputsOptions) {
  const ids = store.pendingInputMetadata(chat, true);
  if (ids.length === 0) return [];
  let conv: Conversation | undefined;
  try {
    conv = store.get(chat);
  } catch {
    conv = undefined;
  }
  const hasActiveNonQueued = ids.some(
    (meta) =>
      meta.role !== "assistant" &&
      (meta.status !== "queued" || meta.completionPending === true),
  );
  return ids.flatMap(meta => {
    const m = store.message(meta.id);
    if (!m || m.role === 'assistant') return [];
    const deliveryState = m.status === 'queued' ? 'queued'
      : ['sending','steering'].includes(m.status) ? 'sending'
      : m.status === 'steer_uncertain' || m.status === 'accepted' && !m.nativeTurnId ? 'uncertain' : null;
    if (!deliveryState) return [];
    const reason = deliveryState === 'uncertain' ? 'Delivery is unconfirmed; resending is blocked until reconciliation.'
      : deliveryState === 'sending' ? 'Sending to engine; acknowledgement not yet received.'
      : m.deliveryMode === 'immediate' ? 'Waiting for the current runner to become available.' : 'Queued after the current turn.';
    const cancelMeta =
      deliveryState === "queued"
        ? unstartedQueuedWorkMeta(store, conv, hasActiveNonQueued, m, options)
        : null;
    return [{...m, deliveryState, reason, ...(cancelMeta || {})}];
  });
}
export function deliveryReady(_store: Store, _m: Message) {
  return true;
}
export function nextQueued(store: Store, chat: string): Message | undefined {
  const ready = store
    .queuedMessages(chat)
    .filter((m) => m.role !== "assistant" && store.inputDispatchAllowed(m) && deliveryReady(store, m));
  return ready.find((m) => m.deliveryMode === "immediate") || ready[0];
}
export function interruptedByInput(store: Store, chat: string, turn: string) {
  return store
    .queuedMessages(chat)
    .find((m) => store.inputDispatchAllowed(m) && m.deliveryMode === "immediate" && m.interruptTurnId === turn);
}
