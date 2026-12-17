import type { Store } from "./store.ts";
import type { Message } from "./types.ts";
import { CommandRejectedError } from "./command-errors.ts";

export function deliveryMode(
  value: unknown,
): NonNullable<Message["deliveryMode"]> {
  if (value == null || value === "") return "immediate";
  if (value === "queue" || value === "after_step" || value === "after_task") return "after_step";
  if (value === "steer" || value === "immediate") return "immediate";
  throw new CommandRejectedError("INVALID_DELIVERY_MODE", "Unknown delivery mode", 400);
}

/** Complete delivery list from the existing journal, independent of history pages.
 * An accepted turn is history, not a queued instruction. Missing native evidence
 * remains visible as uncertainty and never authorizes retransmission. */
export function pendingInputs(store: Store, chat: string) {
  const ids = store.pendingInputMetadata(chat, true);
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
    return [{...m, deliveryState, reason}];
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
