/** Browser persistence may be denied or full. Retain drafts and intent IDs in
 * this tab, and report the loss of persistence instead of losing user input. */
export type BackingStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> &
  Partial<Pick<Storage, 'length' | 'key'>>;

export class LocalStore {
  private cache = new Map<string, string | null>();
  private pending = new Map<string, string | null>();
  private failed = false;
  private listeners = new Set<() => void>();
  constructor(private storage: () => BackingStorage) {}
  warning = () => this.failed;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private unavailable() {
    if (this.failed) return;
    this.failed = true;
    // getItem may be used during render; notify subscribers after that render.
    queueMicrotask(() => { for (const listener of this.listeners) listener(); });
  }
  getItem(key: string): string | null {
    if (this.pending.has(key)) return this.pending.get(key)!;
    try {
      const value = this.storage().getItem(key);
      this.cache.set(key, value);
      return value;
    } catch {
      this.unavailable();
      return this.cache.get(key) ?? null;
    }
  }
  /** Reads directly from underlying shared Storage (bypassing stale failed-write pending cache)
   * so cross-tab mutations committed by another tab are never overwritten on retry (R3-P1-5). */
  readLatest(key: string): { ok: boolean; value: string | null } {
    try {
      const value = this.storage().getItem(key);
      this.cache.set(key, value);
      return { ok: true, value };
    } catch {
      this.unavailable();
      return {
        ok: false,
        value: this.pending.has(key) ? this.pending.get(key)! : (this.cache.get(key) ?? null),
      };
    }
  }
  /** Match getItem's pending writes and deletions, even when only enumeration succeeds.
   * Stores without length/key still use the composer's legacy single-key format. */
  listKeys(prefix: string): { ok: boolean; supported: boolean; keys: string[] } {
    const keys = new Set<string>();
    let ok = true;
    try {
      const s = this.storage();
      if (typeof s.length !== 'number' || typeof s.key !== 'function') {
        return { ok: true, supported: false, keys: [] };
      }
      for (let i = 0; i < s.length; i++) {
        const k = s.key(i);
        if (k?.startsWith(prefix)) keys.add(k);
      }
    } catch {
      this.unavailable();
      ok = false;
      keys.clear();
      for (const [k, v] of this.cache) {
        if (k.startsWith(prefix) && v !== null) keys.add(k);
      }
    }
    for (const [k, v] of this.pending) {
      if (!k.startsWith(prefix)) continue;
      if (v === null) keys.delete(k);
      else keys.add(k);
    }
    return { ok, supported: true, keys: [...keys] };
  }
  /** Atomic storage write that NEVER pollutes pending/cache or issues compensating rollbacks
   * on QuotaExceededError / SecurityError (R4-P1-3). */
  trySetItem(key: string, value: string): boolean {
    try {
      this.storage().setItem(key, value);
      this.cache.set(key, value);
      this.pending.delete(key);
      return true;
    } catch {
      this.unavailable();
      return false;
    }
  }
  /** Atomic storage removal that NEVER pollutes pending/cache or issues compensating rollbacks
   * on storage failure (R4-P1-3). */
  tryRemoveItem(key: string): boolean {
    try {
      this.storage().removeItem(key);
      this.cache.set(key, null);
      this.pending.delete(key);
      return true;
    } catch {
      this.unavailable();
      return false;
    }
  }
  dropPending(key: string) {
    this.pending.delete(key);
  }
  setItem(key: string, value: string) { return this.write(key, value); }
  removeItem(key: string) { return this.write(key, null); }
  private write(key: string, value: string | null) {
    this.cache.set(key, value);
    try {
      if (value === null) this.storage().removeItem(key);
      else this.storage().setItem(key, value);
      this.pending.delete(key);
      return true;
    } catch {
      this.pending.set(key, value);
      this.unavailable();
      return false;
    }
  }
}

export const browserStorage = new LocalStore(() => window.localStorage);
