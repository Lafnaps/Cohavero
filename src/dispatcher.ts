import {canonicalPolicyKey} from './lane-identity.ts';
import {isValidAutoDispatchMeta} from './harness-workflow/manual-work.ts';
import type {Store} from './store.ts';
import type {Config} from './config.ts';
import type {EntitySpec} from './types.ts';

export type LaunchMode = 'auto' | 'paused';
export interface AutoDispatchConfig {
  enabled: boolean;
  since: number;
  cutoffWorkRowId: number;
  updatedAt: number;
}
export interface DispatchRow {
  entityId?: string;
  project: string;
  entity: string;
  title?: string;
  mode: LaunchMode;
  supported: boolean;
  state: string;
  reason: string;
  pending: number;
  backlog: number;
  messages: unknown[];
  conversationId?: string;
  profile?: string;
  checkedAt: number;
}

export class Dispatcher {
  rows = new Map<string, DispatchRow>();
  busy = false;
  stopped = false;
  error = '';
  activatedAt: number;

  constructor(
    readonly cfg: Config,
    readonly store: Store,
    readonly hooks: {
      specs(): EntitySpec[];
      changed(): void;
    },
  ) {
    const hasMeta = store.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dispatcher_meta'")
      .get();
    if (!hasMeta) {
      store.db.exec('CREATE TABLE IF NOT EXISTS dispatcher_meta(id TEXT PRIMARY KEY,data TEXT NOT NULL);');
    }
    const existingActivation = store.db
      .prepare("SELECT data FROM dispatcher_meta WHERE id='activation'")
      .get() as {data: string} | undefined;
    if (existingActivation) {
      this.activatedAt = JSON.parse(existingActivation.data).time;
    } else {
      store.db
        .prepare("INSERT OR IGNORE INTO dispatcher_meta VALUES('activation',?)")
        .run(JSON.stringify({time: Date.now()}));
      this.activatedAt = JSON.parse(
        (store.db.prepare("SELECT data FROM dispatcher_meta WHERE id='activation'").get() as any).data,
      ).time;
    }
    if (cfg.autoDispatchEnabled === true) {
      try {
        this.immediateTransaction(() => {
          const existing = store.db
            .prepare("SELECT data FROM dispatcher_meta WHERE id='auto_dispatch'")
            .get();
          if (existing) return;
          const cutoffWorkRowId = this.currentMaxWorkRowId();
          const now = Date.now();
          store.db
            .prepare("INSERT INTO dispatcher_meta(id,data) VALUES('auto_dispatch',?)")
            .run(JSON.stringify({enabled: true, since: now, cutoffWorkRowId, updatedAt: now}));
        });
      } catch (e: any) {
        this.error = `Failed to record auto-start cutoff: ${e?.message || e}`;
      }
    }
  }

  private immediateTransaction<T>(fn: () => T): T {
    return this.store.transaction(fn, true);
  }

  private currentMaxWorkRowId(): number {
    const table = this.store.db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='workspace_work'")
      .get() as {present?: number} | undefined;
    if (!table) return 0;
    const row = this.store.db
      .prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM workspace_work')
      .get() as {m?: number} | undefined;
    const maxVal = row?.m;
    if (typeof maxVal !== 'number' || !Number.isSafeInteger(maxVal) || maxVal < 0) {
      throw Error('Failed to determine current workspace_work queue cutoff');
    }
    return maxVal;
  }

  autoDispatchState(): AutoDispatchConfig {
    try {
      const row = this.store.db
        .prepare("SELECT data FROM dispatcher_meta WHERE id='auto_dispatch'")
        .get() as {data: string} | undefined;
      if (row) {
        const parsed = JSON.parse(row.data);
        if (isValidAutoDispatchMeta(parsed)) {
          return {
            enabled: true,
            since: parsed.since,
            cutoffWorkRowId: parsed.cutoffWorkRowId,
            updatedAt: Number.isSafeInteger(parsed.updatedAt) ? parsed.updatedAt! : this.activatedAt,
          };
        }
        const validCutoff = Number.isSafeInteger(parsed?.cutoffWorkRowId) && parsed.cutoffWorkRowId >= 0;
        const validSince = Number.isSafeInteger(parsed?.since);
        return {
          enabled: false,
          since: validSince ? parsed.since : this.activatedAt,
          cutoffWorkRowId: validCutoff ? parsed.cutoffWorkRowId : 0,
          updatedAt: Number.isSafeInteger(parsed?.updatedAt) ? parsed.updatedAt : this.activatedAt,
        };
      }
    } catch {}
    return {enabled: false, since: this.activatedAt, cutoffWorkRowId: 0, updatedAt: this.activatedAt};
  }

  setAutoDispatch(enabled: boolean): AutoDispatchConfig {
    let next!: AutoDispatchConfig;
    this.immediateTransaction(() => {
      const prior = this.autoDispatchState();
      const wallNow = Date.now();
      const updatedAt = Math.max(wallNow, prior.updatedAt + 1);
      const turningOn = Boolean(enabled) && !prior.enabled;
      const maxRowId = turningOn ? this.currentMaxWorkRowId() : prior.cutoffWorkRowId;
      next = {
        enabled: Boolean(enabled),
        since: turningOn ? wallNow : prior.since,
        cutoffWorkRowId: turningOn ? Math.max(maxRowId, prior.cutoffWorkRowId) : prior.cutoffWorkRowId,
        updatedAt,
      };
      this.store.db
        .prepare(
          "INSERT INTO dispatcher_meta(id,data) VALUES('auto_dispatch',?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        )
        .run(JSON.stringify(next));
    });
    this.hooks.changed();
    return next;
  }

  allowedIds(_project: string, _entity: string): string[] {
    return [];
  }

  list(): DispatchRow[] {
    return [...this.rows.values()];
  }

  async stop() {
    this.stopped = true;
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 25));
  }

  async tick() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    const before = JSON.stringify(this.list().map(({checkedAt, ...row}) => row));
    try {
      const specs = this.hooks.specs();
      const autoDispatch = this.autoDispatchState();
      this.error = '';
      const active = !this.stopped && this.cfg.dispatcherEnabled !== false && autoDispatch.enabled;
      for (const spec of specs) {
        const id = canonicalPolicyKey(spec);
        this.rows.set(id, {
          ...(spec.id ? {entityId: spec.id} : {}),
          project: spec.project,
          entity: spec.entity,
          title: spec.title,
          mode: this.stopped ? 'paused' : 'auto',
          supported: true,
          state: this.stopped ? 'paused' : active ? 'auto' : 'paused',
          reason: this.stopped
            ? 'Dispatcher is stopped'
            : active
              ? 'Auto-start for new work items is enabled'
              : 'Auto-start for new work items is disabled',
          pending: 0,
          backlog: 0,
          messages: [],
          checkedAt: Date.now(),
        });
      }
      const ids = new Set(specs.map((s) => canonicalPolicyKey(s)));
      for (const id of this.rows.keys()) if (!ids.has(id)) this.rows.delete(id);
    } catch (e: any) {
      this.error = String(e.message || e);
      for (const [id, row] of this.rows) this.rows.set(id, {...row, state: 'error', reason: this.error});
    } finally {
      this.busy = false;
      const after = JSON.stringify(this.list().map(({checkedAt, ...row}) => row));
      if (before !== after) this.hooks.changed();
    }
  }
}
