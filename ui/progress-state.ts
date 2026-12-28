import type { Status } from '../src/types';
import { progressOrder } from '../src/progress-order';
import { mergePublicProgress } from '../src/public-progress';
export { mergeProgressMessage } from '../src/public-progress';

export type ProgressVersion = {
  messages: number;
  events: number;
  facts?: number;
};

export function validProgressVersion(v: unknown): v is ProgressVersion {
  const facts = (v as any)?.facts;
  return (
    !!v &&
    typeof v === 'object' &&
    Number.isSafeInteger((v as any).messages) &&
    (v as any).messages >= 0 &&
    Number.isSafeInteger((v as any).events) &&
    (v as any).events >= 0 &&
    (facts === undefined || (Number.isSafeInteger(facts) && facts >= 0))
  );
}

export function mergeProgressVersion(
  a: ProgressVersion | null | undefined,
  b: ProgressVersion | null | undefined,
): ProgressVersion | null {
  if (!validProgressVersion(a)) return validProgressVersion(b) ? { ...b } : null;
  if (!validProgressVersion(b)) return { ...a };
  const hasFacts = a.facts !== undefined || b.facts !== undefined;
  return {
    messages: Math.max(a.messages, b.messages),
    events: Math.max(a.events, b.events),
    ...(hasFacts ? { facts: Math.max(a.facts ?? 0, b.facts ?? 0) } : {}),
  };
}

/**
 * Returns true only when `confirmed` proves that the messages, events, and (when present)
 * system-facts revisions carried by `wanted` have already been read by `/progress` (111-V2-P2-01, P2-02).
 */
export function isProgressVersionCovered(
  confirmed: ProgressVersion | null | undefined,
  wanted: ProgressVersion | null | undefined,
): boolean {
  if (!validProgressVersion(confirmed) || !validProgressVersion(wanted)) return false;
  if (confirmed.messages < wanted.messages || confirmed.events < wanted.events) return false;
  if (wanted.facts !== undefined) {
    return confirmed.facts !== undefined && confirmed.facts >= wanted.facts;
  }
  return true;
}

export function isLiveProgressStatus(status: Status | string | null | undefined): boolean {
  return status === 'running' || status === 'reconciling';
}

export function shouldPollProgress(visible: boolean, live: boolean): boolean {
  return Boolean(visible || live);
}

/**
 * Coordinates head `/progress` fetches for one chat so durable invalidations
 * (detail revision changes, panel opening, live transitions) that arrive while
 * a request is in flight, inside the minGap throttle window, or while the tab
 * is hidden are coalesced into exactly one deferred catch-up fetch.
 */
export class ProgressHeadScheduler {
  private pending = false;
  private loading = false;
  private lastStartedAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly run: () => Promise<void> | void,
    private readonly isVisible: () => boolean = () =>
      typeof document === 'undefined' || document.visibilityState === 'visible',
    private readonly now: () => number = () => Date.now(),
    private readonly minGapMs = 1500,
  ) {}

  request(durable = false) {
    if (this.disposed) return;
    if (durable) this.pending = true;
    this.maybeStart();
  }

  onVisible() {
    if (this.disposed || !this.pending) return;
    this.maybeStart();
  }

  setExternalBusy(busy: boolean) {
    this.loading = busy;
    if (!busy && !this.disposed && this.pending) this.maybeStart();
  }

  resetThrottle() {
    this.lastStartedAt = 0;
  }

  clearPending() {
    this.pending = false;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  dispose() {
    this.disposed = true;
    this.pending = false;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private maybeStart() {
    if (this.disposed || this.loading || !this.isVisible()) return;
    const elapsed = this.lastStartedAt ? this.now() - this.lastStartedAt : this.minGapMs;
    const wait = Math.max(0, this.minGapMs - elapsed);
    if (wait > 0) {
      if (this.pending && this.timer === undefined) {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          if (!this.disposed && this.pending) this.maybeStart();
        }, wait);
      }
      return;
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending = false;
    this.loading = true;
    this.lastStartedAt = this.now();
    Promise.resolve(this.run()).finally(() => {
      this.loading = false;
      if (!this.disposed && this.pending) this.maybeStart();
    });
  }
}

// Retain confirmed native content and references when a poll brings no change.
export function mergeProgress(previous: any[], incoming: any[], reset = false) {
  const merged = new Map((reset ? [] : previous).map(e => [e.id, e]));
  let changed = reset;
  for (const entry of incoming) {
    const old = merged.get(entry.id);
    const next = mergePublicProgress(old, entry);
    if (!old || JSON.stringify(old) !== JSON.stringify(next)) {
      merged.set(entry.id, next);
      changed = true;
    }
  }
  return changed ? [...merged.values()].sort(progressOrder) : previous;
}

// Fetch only as far as the chat currently displays. Older progress is still
// available explicitly, including timestamps missing from legacy records.
export function needsProgressPage(entries: any[], cursor: string | null, from?: string) {
  if (!cursor || !from || entries.length >= 5000) return false;
  const boundary = Date.parse(from);
  if (!Number.isFinite(boundary)) return false;
  // The response merges independent database, event and native pages. One old
  // native row cannot prove that recent database/event progress is exhausted.
  // Without per-source exhaustion metadata, prefer an extra page to a gap.
  const sources = new Map<string, boolean>();
  for (const entry of entries) {
    const source = entry.source || 'unknown', stamp = Date.parse(entry.createdAt);
    sources.set(source, !!sources.get(source) || (Number.isFinite(stamp) && stamp <= boundary));
  }
  return !sources.size || [...sources.values()].some(covered => !covered);
}
