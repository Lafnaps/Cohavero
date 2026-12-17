/** Refresh large task snapshots on meaningful changes, with a slow safety poll.
 * One read at a time; changes during a read get one follow-up, never get lost.
 */
export class TaskRefresh {
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private pending = false;
  private disposed = false;
  private lastStart = -Infinity;
  constructor(private read: () => Promise<void>, private visible: () => boolean,
    private interval: () => number, private minGap = 1000) {}
  request = () => {
    if (this.disposed) return;
    this.pending = true;
    if (this.running || !this.visible()) return;
    this.schedule(Math.max(0, this.minGap - (Date.now() - this.lastStart)));
  };
  // Only call immediately before the actual GET, after any dependency wait.
  // Invalidations already received are covered by that upcoming snapshot;
  // notifications after dispatch still request the ordinary follow-up.
  coverPending() { if (this.running) this.pending = false; }
  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), delay);
  }
  private async flush() {
    this.timer = undefined;
    if (this.disposed || !this.visible()) return;
    this.pending = false;
    this.running = true;
    this.lastStart = Date.now();
    try { await this.read(); }
    finally {
      this.running = false;
      if (!this.disposed) {
        if (this.pending) this.request();
        else if (this.visible()) {
          const delay = this.interval();
          if (delay > 0) this.schedule(delay);
        }
      }
    }
  }
  dispose() { this.disposed = true; clearTimeout(this.timer); }
}

// Text deltas / elapsed clocks do not invalidate task metadata.
export function taskRefreshKey(conversation: any): string {
  return JSON.stringify([conversation?.id, conversation?.activeTaskId,
    conversation?.taskState, conversation?.status, conversation?.autoContinue,
    conversation?.task]);
}
