import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

interface PoolEntry {
  db: DatabaseSync;
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
  inUse: number;
  lastUsedAt: number;
  closeOnRelease: boolean;
}

export interface ReadOnlyDbManagerOptions {
  maxHandles?: number;
  idleMs?: number;
}

function openReadOnly(file: string): DatabaseSync {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000; PRAGMA cache_size=-32768; PRAGMA temp_store=MEMORY;');
    return db;
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}

function closeSafe(db: DatabaseSync): void {
  try {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch {}
    }
    db.close();
  } catch {}
}

/**
 * Bounded, strictly synchronous read-only SQLite handle pool for the `web` projection layer.
 * - Keyed by canonical resolved file path + filesystem identity (dev, ino, birthtimeNs).
 * - Never retains open read transactions across calls (so WAL checkpoints stay unblocked).
 * - Forbids async callbacks so handles are never held across awaits.
 * - Releases handles on idle timeout, eviction, error, file replacement, or explicit `closeAll()`.
 */
export class ReadOnlyDbManager {
  private readonly pool = new Map<string, PoolEntry>();
  private readonly maxHandles: number;
  private readonly idleMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ReadOnlyDbManagerOptions = {}) {
    this.maxHandles = Math.max(1, options.maxHandles ?? 4);
    this.idleMs = Math.max(0, options.idleMs ?? 30_000);
  }

  size(): number {
    return this.pool.size;
  }

  private ensureTimer(): void {
    if (this.timer || this.idleMs <= 0) return;
    const interval = Math.max(1000, Math.min(this.idleMs, 15_000));
    this.timer = setInterval(() => this.sweepIdle(), interval);
    this.timer.unref();
  }

  private stopTimerIfEmpty(): void {
    if (this.timer && this.pool.size === 0) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private sweepIdle(): void {
    const cutoff = Date.now() - this.idleMs;
    for (const [key, entry] of this.pool) {
      if (entry.inUse === 0 && entry.lastUsedAt <= cutoff) {
        this.pool.delete(key);
        closeSafe(entry.db);
      }
    }
    this.stopTimerIfEmpty();
  }

  private evict(key: string): void {
    const entry = this.pool.get(key);
    if (!entry) return;
    this.pool.delete(key);
    if (entry.inUse > 0) {
      entry.closeOnRelease = true;
    } else {
      closeSafe(entry.db);
    }
    this.stopTimerIfEmpty();
  }

  private evictLruIfNeeded(): void {
    if (this.pool.size < this.maxHandles) return;
    for (const [key, entry] of this.pool) {
      if (entry.inUse === 0) {
        this.pool.delete(key);
        closeSafe(entry.db);
        if (this.pool.size < this.maxHandles) return;
      }
    }
  }

  withDb<T>(file: string, fn: (db: DatabaseSync) => T): T {
    if (!file || file === ':memory:') {
      const db = openReadOnly(file || ':memory:');
      try {
        const result = fn(db);
        if (result && (typeof result === 'object' || typeof result === 'function') && typeof (result as any).then === 'function') {
          throw new Error('ReadOnlyDbManager.withDb requires a synchronous callback');
        }
        return result;
      } finally {
        closeSafe(db);
      }
    }

    const key = path.resolve(file);
    const st = fs.statSync(key, {bigint: true});
    let entry = this.pool.get(key);

    // If re-entered synchronously while in use, use an isolated ephemeral handle.
    if (entry && entry.inUse > 0) {
      const temp = openReadOnly(key);
      try {
        const result = fn(temp);
        if (result && (typeof result === 'object' || typeof result === 'function') && typeof (result as any).then === 'function') {
          throw new Error('ReadOnlyDbManager.withDb requires a synchronous callback');
        }
        return result;
      } finally {
        closeSafe(temp);
      }
    }

    // Reopen if file identity changed (backup restore / atomic file replacement).
    if (entry && (entry.dev !== st.dev || entry.ino !== st.ino || entry.birthtimeNs !== st.birthtimeNs)) {
      this.evict(key);
      entry = undefined;
    }

    if (!entry) {
      this.evictLruIfNeeded();
      const db = openReadOnly(key);
      entry = {
        db,
        dev: st.dev,
        ino: st.ino,
        birthtimeNs: st.birthtimeNs,
        inUse: 0,
        lastUsedAt: Date.now(),
        closeOnRelease: false,
      };
      this.pool.set(key, entry);
      this.ensureTimer();
    } else {
      // Touch LRU order.
      this.pool.delete(key);
      this.pool.set(key, entry);
    }

    entry.inUse++;
    let discard = false;
    try {
      const result = fn(entry.db);
      if (result && (typeof result === 'object' || typeof result === 'function') && typeof (result as any).then === 'function') {
        discard = true;
        throw new Error('ReadOnlyDbManager.withDb requires a synchronous callback');
      }
      if (entry.db.isTransaction) {
        discard = true;
      }
      return result;
    } catch (error: any) {
      if (entry.db.isTransaction || error?.code === 'ERR_SQLITE_ERROR' || typeof error?.errcode === 'number') {
        discard = true;
      }
      throw error;
    } finally {
      entry.inUse--;
      entry.lastUsedAt = Date.now();
      if (discard || entry.closeOnRelease) {
        if (this.pool.get(key) === entry) this.pool.delete(key);
        closeSafe(entry.db);
        this.stopTimerIfEmpty();
      }
    }
  }

  close(file: string): void {
    if (!file || file === ':memory:') return;
    this.evict(path.resolve(file));
  }

  closeAll(): void {
    for (const key of [...this.pool.keys()]) {
      this.evict(key);
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export type ReadDbSource = DatabaseSync | ReadOnlyDbManager;

export function withReadOnlyDb<T>(file: string, fn: (db: DatabaseSync) => T, manager?: ReadOnlyDbManager): T {
  if (manager) return manager.withDb(file, fn);
  const db = openReadOnly(file);
  try {
    const result = fn(db);
    if (result && (typeof result === 'object' || typeof result === 'function') && typeof (result as any).then === 'function') {
      throw new Error('withReadOnlyDb requires a synchronous callback');
    }
    return result;
  } finally {
    closeSafe(db);
  }
}

/**
 * Runs a synchronous read-only callback against either an already-open `DatabaseSync`
 * (e.g. manager's `store.db`) or a `ReadOnlyDbManager` / ephemeral read-only handle.
 */
export function withReadDb<T>(file: string, fn: (db: DatabaseSync) => T, source?: ReadDbSource): T {
  if (source instanceof DatabaseSync) {
    const result = fn(source);
    if (result && (typeof result === 'object' || typeof result === 'function') && typeof (result as any).then === 'function') {
      throw new Error('withReadDb requires a synchronous callback');
    }
    return result;
  }
  return withReadOnlyDb(file, fn, source);
}
