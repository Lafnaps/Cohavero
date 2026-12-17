export type RefreshWork = { list: boolean; detail: boolean; catalog?: boolean };

// One request batch in flight, bounded refresh rate even during continuous deltas.
export class RefreshQueue {
  private pending: RefreshWork = { list: false, detail: false };
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private disposed = false;
  private urgent = false;
  constructor(
    private run: (work: RefreshWork) => Promise<void>,
    private visible: () => boolean,
    private delay = 250,
  ) {}
  request(
    work: Partial<RefreshWork> = { list: true, detail: true },
    immediate = false,
  ) {
    if (this.disposed) return;
    this.pending.list ||= !!work.list;
    this.pending.detail ||= !!work.detail;
    if (work.catalog) this.pending.catalog = true;
    this.urgent ||= immediate;
    if (this.running || !this.visible()) return;
    if (this.timer) {
      if (!immediate) return;
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(
      () => void this.flush(),
      this.urgent ? 0 : this.delay,
    );
  }
  // A new navigation lane can dispatch before optional resource timers. Keep
  // the ordinary request path's visibility, disposal and in-flight checks.
  requestNow(work: Partial<RefreshWork>) {
    this.request(work, true);
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
      void this.flush();
    }
  }
  private async flush() {
    this.timer = undefined;
    if (this.disposed || !this.visible()) return;
    const work = this.pending;
    this.urgent = false;
    this.pending = { list: false, detail: false };
    this.running = true;
    try {
      await this.run(work);
    } finally {
      this.running = false;
      if (this.pending.list || this.pending.detail || this.pending.catalog)
        this.request({});
    }
  }
  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
  }
}

// Navigation must not wait for an unrelated catalog/list request. Replacing
// the detail lane drops queued work for the previous selection; the caller
// aborts its in-flight read and still validates the selection/version.
export class WorkspaceRefreshQueue {
  private general: RefreshQueue;
  private detail: RefreshQueue;
  constructor(private run: (work: RefreshWork) => Promise<void>,
    private visible: () => boolean, private delay = 250) {
    this.general = this.make();
    this.detail = this.make();
  }
  private make() { return new RefreshQueue(this.run, this.visible, this.delay); }
  request(work: Partial<RefreshWork> = {list:true, detail:true}, immediate = false) {
    if (work.list || work.catalog)
      this.general.request({list:!!work.list, catalog:work.catalog}, immediate);
    if (work.detail) this.detail.request({detail:true}, immediate);
  }
  select() {
    this.detail.dispose();
    this.detail = this.make();
    this.detail.requestNow({detail:true});
  }
  dispose() { this.general.dispose(); this.detail.dispose(); }
}
