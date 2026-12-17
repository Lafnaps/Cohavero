import type {Message} from './types.ts';

export interface PendingStreamingDelta {
  chatId: string;
  messageId: string;
  text: string;
  status: string;
  patch: Partial<Message>;
}

/**
 * Coalesces rapid `item/agentMessage/delta` token updates into bounded single-transaction
 * writes so high-frequency streaming cannot saturate SQLite `synchronous=FULL` commits on
 * the manager event loop. Authoritative lifecycle boundaries (`item/completed`, `finish`,
 * `shutdown`, and conversation detail reads) flush or supersede immediately.
 *
 * Durability invariant: a buffered delta is only removed from `pending` AFTER `onFlush`
 * succeeds. Transient write errors propagate to explicit flush callers and retain the
 * accepted text in memory for retry until persisted or superseded.
 */
export class StreamingDeltaCoalescer {
  private readonly pending = new Map<string, PendingStreamingDelta>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastFlushedAt = new Map<string, number>();

  constructor(
    private readonly flushIntervalMs: number,
    private readonly onFlush: (entry: PendingStreamingDelta) => void,
    private readonly now: () => number = () => Date.now(),
  ) {}

  peek(messageId: string): PendingStreamingDelta | undefined {
    return this.pending.get(messageId);
  }

  latestText(messageId: string): string | undefined {
    return this.pending.get(messageId)?.text;
  }

  updatePending(
    chatId: string,
    updater: (entry: PendingStreamingDelta) => PendingStreamingDelta | void,
  ): void {
    for (const [mid, entry] of this.pending.entries()) {
      if (entry.chatId !== chatId) continue;
      const updated = updater(entry);
      if (updated) this.pending.set(mid, updated);
    }
  }

  push(entry: PendingStreamingDelta): void {
    const mid = entry.messageId;
    if (this.flushIntervalMs <= 0) {
      this.clearTimer(mid);
      this.pending.set(mid, entry);
      this.flushMessage(mid);
      return;
    }
    this.pending.set(mid, entry);
    const last = this.lastFlushedAt.get(mid);
    const current = this.now();
    if (last === undefined || current - last >= this.flushIntervalMs) {
      this.flushMessage(mid);
      return;
    }
    if (!this.timers.has(mid)) {
      const wait = Math.max(1, this.flushIntervalMs - (current - last));
      this.scheduleTimer(mid, wait);
    }
  }

  flushMessage(messageId: string): boolean {
    this.clearTimer(messageId);
    const entry = this.pending.get(messageId);
    if (!entry) return false;
    this.onFlush(entry);
    if (this.pending.get(messageId) === entry) {
      this.pending.delete(messageId);
    }
    this.lastFlushedAt.set(messageId, this.now());
    return true;
  }

  discard(messageId: string): void {
    this.clearTimer(messageId);
    this.pending.delete(messageId);
    this.lastFlushedAt.delete(messageId);
  }

  discardEmptyForTurn(chatId: string, turnId: string): number {
    let removed = 0;
    for (const [mid, entry] of [...this.pending.entries()]) {
      if (
        entry.chatId === chatId &&
        entry.patch?.nativeTurnId === turnId &&
        entry.status !== 'commentary' &&
        !entry.patch?.turnProgress &&
        typeof entry.text === 'string' &&
        entry.text.trim().length === 0
      ) {
        this.discard(mid);
        removed++;
      }
    }
    return removed;
  }

  flushConversation(chatId: string): number {
    let count = 0;
    for (const [mid, entry] of [...this.pending.entries()]) {
      if (entry.chatId === chatId && this.flushMessage(mid)) count++;
    }
    return count;
  }

  flushAll(): number {
    let count = 0;
    for (const mid of [...this.pending.keys()]) {
      if (this.flushMessage(mid)) count++;
    }
    return count;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  private scheduleTimer(mid: string, wait: number): void {
    if (this.timers.has(mid)) return;
    const timer = setTimeout(() => {
      this.timers.delete(mid);
      try {
        this.flushMessage(mid);
      } catch {
        // Keep the buffered entry intact and retry on the next tick or explicit flush.
        if (this.pending.has(mid)) {
          this.scheduleTimer(mid, Math.max(1, this.flushIntervalMs));
        }
      }
    }, wait);
    timer.unref?.();
    this.timers.set(mid, timer);
  }

  private clearTimer(messageId: string): void {
    const timer = this.timers.get(messageId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(messageId);
    }
  }
}
