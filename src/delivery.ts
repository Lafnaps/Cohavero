import type { Store } from "./store.ts";
import type { Message } from "./types.ts";
import { CommandRejectedError } from "./command-errors.ts";
import { parseWorkRow, type RawWorkRow } from "./workflow/work-row.ts";
import { checkUnstartedDispatchedWork } from "./workflow/unstarted-dispatched.ts";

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
  externalActive?: boolean;
}

/**
 * Fast synchronous pre-check (SQLite-only, zero filesystem/process calls) to decide
 * whether a conversation has any queued `workspace_work` item that could qualify for
 * `canCancelWork` in pending-input projections.
 */
export function hasQueuedDispatchedWorkCandidate(store: Store, chat: string): boolean {
  const ids = store.pendingInputMetadata(chat, true);
  if (ids.length === 0) return false;
  for (const meta of ids) {
    if (meta.role !== "system" || meta.status !== "queued") continue;
    const m = store.message(meta.id);
    if (!m || m.status !== "queued" || m.role !== "system" || m.purpose !== "workspace_work" || !m.workId) {
      continue;
    }
    try {
      const row = store.db
        .prepare("SELECT status, data FROM workspace_work WHERE id=?")
        .get(m.workId) as RawWorkRow | undefined;
      if (!row) continue;
      const w = parseWorkRow(row);
      if (w.conversationId === chat && w.messageId === m.id && checkUnstartedDispatchedWork(store, w).ok) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

function unstartedQueuedWorkMeta(
  store: Store,
  chatId: string,
  m: Message,
  options?: PendingInputsOptions,
): { canCancelWork: true; workUpdatedAt: number } | null {
  if (
    options?.conversationBusy ||
    options?.historical ||
    options?.externalActive ||
    m.status !== "queued" ||
    m.role !== "system" ||
    m.purpose !== "workspace_work" ||
    !m.workId
  ) {
    return null;
  }
  try {
    const row = store.db
      .prepare("SELECT status, data FROM workspace_work WHERE id=?")
      .get(m.workId) as RawWorkRow | undefined;
    if (!row) return null;
    const w = parseWorkRow(row);
    if (w.conversationId !== chatId || w.messageId !== m.id) return null;
    if (!checkUnstartedDispatchedWork(store, w).ok) return null;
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
        ? unstartedQueuedWorkMeta(store, chat, m, options)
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
