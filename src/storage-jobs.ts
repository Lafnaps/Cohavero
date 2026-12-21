import {randomBytes} from 'node:crypto';

export type StorageJobAction = 'apply' | 'restore' | 'purge';
export type StorageJobStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface StorageJobRecord<T = unknown> {
  jobId: string;
  action: StorageJobAction;
  status: StorageJobStatus;
  startedAtUtc: string;
  finishedAtUtc: string | null;
  cancelled: boolean;
  result?: T;
  error?: string;
  errorCode?: string;
  errorStatus?: number;
}

export interface StorageJobPublicView {
  jobId: string;
  action: StorageJobAction;
  status: StorageJobStatus;
  startedAtUtc: string;
  finishedAtUtc: string | null;
  cancelled: boolean;
  result?: unknown;
  error?: string;
  errorCode?: string;
}

const MAX_RETAINED_JOBS = 100;

/**
 * In-memory manager lifecycle coordinator for long-running quarantine/restore/purge operations.
 * Returns immediately with a tracked jobId (preventing proxy 30s header timeouts on large payloads),
 * supports cooperative cancellation via Stop/shutdown/cancel endpoint, and drains cleanly on shutdown.
 */
export class StorageJobManager {
  private readonly jobs = new Map<string, StorageJobRecord>();
  private readonly promises = new Map<string, Promise<void>>();

  private pruneOld(): void {
    if (this.jobs.size <= MAX_RETAINED_JOBS) return;
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= MAX_RETAINED_JOBS) break;
      if (job.status !== 'running') {
        this.jobs.delete(id);
      }
    }
  }

  activeCount(): number {
    let n = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'running') n++;
    }
    return n;
  }

  start<T>(
    action: StorageJobAction,
    runner: (ctx: {isCancelled: () => boolean}) => Promise<T>,
    hooks?: {
      onStart?: () => void;
      onFinish?: (job: StorageJobRecord<T>) => void;
    },
  ): StorageJobPublicView {
    const jobId = `sjob-${randomBytes(6).toString('hex')}`;
    const record: StorageJobRecord<T> = {
      jobId,
      action,
      status: 'running',
      startedAtUtc: new Date().toISOString(),
      finishedAtUtc: null,
      cancelled: false,
    };
    this.jobs.set(jobId, record);
    this.pruneOld();
    hooks?.onStart?.();

    const p = (async () => {
      try {
        const result = await runner({isCancelled: () => record.cancelled});
        record.result = result;
        record.status = record.cancelled && (result as any)?.stoppedEarly ? 'cancelled' : 'completed';
      } catch (err: any) {
        if (record.cancelled || err?.code === 'STOPPED') {
          record.status = 'cancelled';
          record.error = String(err?.message || 'Operation cancelled');
          record.errorCode = String(err?.code || 'STOPPED');
          record.errorStatus = Number(err?.status) || 409;
        } else {
          record.status = 'failed';
          record.error = String(err?.message || err);
          record.errorCode = String(err?.code || 'STORAGE_JOB_FAILED');
          record.errorStatus = Number(err?.status) || 500;
        }
      } finally {
        record.finishedAtUtc = new Date().toISOString();
        this.promises.delete(jobId);
        try {
          hooks?.onFinish?.(record);
        } catch {}
      }
    })();

    this.promises.set(jobId, p);
    return this.toView(record);
  }

  get(jobId: string): StorageJobPublicView | null {
    const rec = this.jobs.get(jobId);
    return rec ? this.toView(rec) : null;
  }

  list(): StorageJobPublicView[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.startedAtUtc.localeCompare(a.startedAtUtc))
      .map((r) => this.toView(r));
  }

  cancel(jobId: string): StorageJobPublicView | null {
    const rec = this.jobs.get(jobId);
    if (!rec) return null;
    if (rec.status === 'running') {
      rec.cancelled = true;
    }
    return this.toView(rec);
  }

  cancelAll(): void {
    for (const rec of this.jobs.values()) {
      if (rec.status === 'running') rec.cancelled = true;
    }
  }

  async drainAll(): Promise<void> {
    this.cancelAll();
    const pending = [...this.promises.values()];
    if (pending.length) {
      await Promise.allSettled(pending);
    }
  }

  private toView(rec: StorageJobRecord): StorageJobPublicView {
    return {
      jobId: rec.jobId,
      action: rec.action,
      status: rec.status,
      startedAtUtc: rec.startedAtUtc,
      finishedAtUtc: rec.finishedAtUtc,
      cancelled: rec.cancelled,
      ...(rec.result !== undefined ? {result: rec.result} : {}),
      ...(rec.error !== undefined ? {error: rec.error} : {}),
      ...(rec.errorCode !== undefined ? {errorCode: rec.errorCode} : {}),
    };
  }
}

const jobManagerByState = new WeakMap<object, StorageJobManager>();

export function getStorageJobManager(stateKey: object): StorageJobManager {
  let mgr = jobManagerByState.get(stateKey);
  if (!mgr) {
    mgr = new StorageJobManager();
    jobManagerByState.set(stateKey, mgr);
  }
  return mgr;
}
