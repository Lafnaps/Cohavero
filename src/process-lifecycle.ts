import type {ChildProcess} from 'node:child_process';

export type ChildLifecycleState = 'spawning' | 'spawned' | 'spawn_failed' | 'exited';

export interface TrackedChildLifecycle {
  readonly state: ChildLifecycleState;
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly spawnError: Error | null;
  waitGone(timeoutMs?: number): Promise<ChildLifecycleState>;
}

/**
 * Unified child-process lifecycle tracker for GeminiAgent and RunBridge.ps1.
 * On Windows, a failed spawn (e.g. ENOENT) emits `error` + `close` with neither `spawn`
 * nor `exit` and transitions to `spawn_failed`. For any spawned process, `waitProcessGone`
 * strictly waits for a confirmed OS `exit` event (never settling early on `close`).
 */
export function trackChildLifecycle(child: ChildProcess): TrackedChildLifecycle {
  let state: ChildLifecycleState =
    child.exitCode !== null || child.signalCode !== null
      ? 'exited'
      : typeof child.pid === 'number' && child.pid > 0
        ? 'spawned'
        : 'spawning';
  let exitCode: number | null = child.exitCode ?? null;
  let signalCode: NodeJS.Signals | null = child.signalCode ?? null;
  let spawnError: Error | null = null;
  const waiters = new Set<(finalState: ChildLifecycleState) => void>();

  const settle = (next: 'spawn_failed' | 'exited') => {
    if (state === 'exited' || state === 'spawn_failed') return;
    state = next;
    for (const resolve of waiters) resolve(state);
    waiters.clear();
  };

  if (state !== 'exited') {
    child.once('spawn', () => {
      if (state === 'spawning') state = 'spawned';
    });
    child.once('exit', (code, signal) => {
      exitCode = code;
      signalCode = signal;
      settle('exited');
    });
    child.once('error', (err) => {
      spawnError = err instanceof Error ? err : new Error(String(err));
      if (state === 'spawning' && typeof child.pid !== 'number') {
        settle('spawn_failed');
      }
    });
    child.once('close', () => {
      if (state === 'spawning' && typeof child.pid !== 'number') {
        settle('spawn_failed');
      }
    });
  }

  return {
    get state() {
      return state;
    },
    get pid() {
      return child.pid;
    },
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    get spawnError() {
      return spawnError;
    },
    waitGone(timeoutMs?: number): Promise<ChildLifecycleState> {
      if (state === 'exited' || state === 'spawn_failed') {
        return Promise.resolve(state);
      }
      return new Promise<ChildLifecycleState>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onSettled = (finalState: ChildLifecycleState) => {
          if (timer) clearTimeout(timer);
          waiters.delete(onSettled);
          resolve(finalState);
        };
        waiters.add(onSettled);
        if (typeof timeoutMs === 'number' && timeoutMs > 0) {
          timer = setTimeout(() => {
            waiters.delete(onSettled);
            reject(new Error(`Timed out waiting for child process to exit (state=${state})`));
          }, timeoutMs);
          timer.unref();
        }
      });
    },
  };
}

export function waitProcessGone(
  lifecycle: TrackedChildLifecycle,
  timeoutMs?: number,
): Promise<ChildLifecycleState> {
  return lifecycle.waitGone(timeoutMs);
}
