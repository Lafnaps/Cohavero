import {spawn, type ChildProcess} from 'node:child_process';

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

export const WINDOWS_TREE_KILL_TIMEOUT_MS = 3_000;
export const WINDOWS_TASKKILL_TIMEOUT_MS = 10_000;

export interface KillProcessTreeOptions {
  /** Optional total teardown budget in milliseconds across Windows stages. */
  timeoutMs?: number;
  /** Optional verified Windows 100-ns FILETIME creation timestamp for the root child. */
  expectedCreationTime?: string;
}

// Fast, WMI-free Windows process-tree terminator using kernel32 Toolhelp32,
// GetProcessTimes, WaitForSingleObject, and ntdll NtQueryInformationProcess.
// Retains verified handles across enumeration and termination so Windows cannot
// recycle PIDs mid-traversal, and preserves the full ancestry of any unresolved
// descendant so taskkill fallback can still reach it.
// Exit codes:
//   0: root and all verified descendants confirmed terminated (or already exited)
//   2: API/enumeration/termination failure (ancestry of unresolved nodes kept alive for fallback)
//   3: root identity mismatch (reused/unrelated PID; refuse termination and skip taskkill fallback)
export const WIN32_TREE_KILL_PY = [
  'import ctypes, os, sys',
  'from ctypes import wintypes',
  'k32 = ctypes.WinDLL("kernel32", use_last_error=True)',
  'nt = ctypes.WinDLL("ntdll", use_last_error=True)',
  'TH32CS_SNAPPROCESS = 0x2',
  'PROCESS_TERMINATE = 0x1',
  'PROCESS_QUERY_LIMITED_INFORMATION = 0x1000',
  'SYNCHRONIZE = 0x00100000',
  'OPEN_FLAGS = PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE',
  'INVALID_HANDLE_VALUE = wintypes.HANDLE(-1).value',
  'ERROR_NO_MORE_FILES = 18',
  'ERROR_INVALID_PARAMETER = 87',
  'STILL_ACTIVE = 259',
  'WAIT_OBJECT_0 = 0',
  'class FILETIME(ctypes.Structure):',
  '    _fields_ = [("lo", wintypes.DWORD), ("hi", wintypes.DWORD)]',
  'class PE32W(ctypes.Structure):',
  '    _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),',
  '                ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),',
  '                ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", wintypes.LONG), ("dwFlags", wintypes.DWORD),',
  '                ("szExeFile", wintypes.WCHAR * 260)]',
  'class PBI(ctypes.Structure):',
  '    _fields_ = [("ExitStatus", ctypes.c_void_p), ("PebBaseAddress", ctypes.c_void_p),',
  '                ("AffinityMask", ctypes.c_size_t), ("BasePriority", ctypes.c_void_p),',
  '                ("UniqueProcessId", ctypes.c_size_t), ("InheritedFromUniqueProcessId", ctypes.c_size_t)]',
  'k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]',
  'k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE',
  'k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PE32W)]',
  'k32.Process32FirstW.restype = wintypes.BOOL',
  'k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PE32W)]',
  'k32.Process32NextW.restype = wintypes.BOOL',
  'k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]',
  'k32.OpenProcess.restype = wintypes.HANDLE',
  'k32.GetProcessTimes.argtypes = [wintypes.HANDLE, ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME)]',
  'k32.GetProcessTimes.restype = wintypes.BOOL',
  'k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]',
  'k32.GetExitCodeProcess.restype = wintypes.BOOL',
  'k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]',
  'k32.WaitForSingleObject.restype = wintypes.DWORD',
  'k32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]',
  'k32.TerminateProcess.restype = wintypes.BOOL',
  'k32.CloseHandle.argtypes = [wintypes.HANDLE]',
  'k32.CloseHandle.restype = wintypes.BOOL',
  'nt.NtQueryInformationProcess.argtypes = [wintypes.HANDLE, wintypes.ULONG, ctypes.c_void_p, wintypes.ULONG, ctypes.POINTER(wintypes.ULONG)]',
  'nt.NtQueryInformationProcess.restype = ctypes.c_long',
  'def handle_ct(h):',
  '    c, e, k, u = FILETIME(), FILETIME(), FILETIME(), FILETIME()',
  '    if not k32.GetProcessTimes(h, ctypes.byref(c), ctypes.byref(e), ctypes.byref(k), ctypes.byref(u)):',
  '        return None',
  '    return (c.hi << 32) | c.lo',
  'def handle_ppid(h):',
  '    pbi = PBI()',
  '    ret = wintypes.ULONG(0)',
  '    if nt.NtQueryInformationProcess(h, 0, ctypes.byref(pbi), ctypes.sizeof(pbi), ctypes.byref(ret)) != 0:',
  '        return None',
  '    return int(pbi.InheritedFromUniqueProcessId)',
  'def handle_exited(h):',
  '    code = wintypes.DWORD(0)',
  '    if not k32.GetExitCodeProcess(h, ctypes.byref(code)):',
  '        return False',
  '    return code.value != STILL_ACTIVE',
  'def confirm_terminated(h):',
  '    if handle_exited(h):',
  '        return True',
  '    k32.TerminateProcess(h, 1)',
  '    if handle_exited(h):',
  '        return True',
  '    return k32.WaitForSingleObject(h, 500) == WAIT_OBJECT_0 or handle_exited(h)',
  'def snap_children():',
  '    snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)',
  '    if snap == INVALID_HANDLE_VALUE:',
  '        return None, False',
  '    children = {}',
  '    enum_ok = False',
  '    try:',
  '        pe = PE32W()',
  '        pe.dwSize = ctypes.sizeof(PE32W)',
  '        ctypes.set_last_error(0)',
  '        ok = k32.Process32FirstW(snap, ctypes.byref(pe))',
  '        while ok:',
  '            children.setdefault(pe.th32ParentProcessID, []).append(pe.th32ProcessID)',
  '            ctypes.set_last_error(0)',
  '            ok = k32.Process32NextW(snap, ctypes.byref(pe))',
  '        err = ctypes.get_last_error()',
  '        enum_ok = (err == ERROR_NO_MORE_FILES)',
  '    finally:',
  '        k32.CloseHandle(snap)',
  '    return children, enum_ok',
  'root = int(sys.argv[1])',
  'owner = int(sys.argv[2])',
  'expected_ct = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else None',
  'self_pid = os.getpid()',
  'if root <= 0 or owner <= 0 or root == self_pid or root == owner:',
  '    sys.exit(3)',
  'h_owner = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, owner)',
  'if not h_owner:',
  '    sys.exit(2)',
  'handles = {}',
  'try:',
  '    owner_ct = handle_ct(h_owner)',
  '    if owner_ct is None:',
  '        sys.exit(2)',
  '    ctypes.set_last_error(0)',
  '    h_root = k32.OpenProcess(OPEN_FLAGS, False, root)',
  '    if not h_root:',
  '        err = ctypes.get_last_error()',
  '        sys.exit(0 if err == ERROR_INVALID_PARAMETER else 2)',
  '    handles[root] = (h_root, 0)',
  '    if handle_exited(h_root):',
  '        sys.exit(0)',
  '    root_ct = handle_ct(h_root)',
  '    root_ppid = handle_ppid(h_root)',
  '    if root_ct is None or root_ppid is None:',
  '        sys.exit(2)',
  '    if root_ppid != owner or root_ct < owner_ct or (expected_ct is not None and root_ct != expected_ct):',
  '        sys.exit(3)',
  '    handles[root] = (h_root, root_ct)',
  '    parent_of = {}',
  '    terminated = set()',
  '    protected = set()',
  '    had_error = False',
  '    def protect_chain(node):',
  '        cur = node',
  '        seen_c = set()',
  '        while cur is not None and cur not in seen_c:',
  '            seen_c.add(cur)',
  '            protected.add(cur)',
  '            if cur == root:',
  '                break',
  '            cur = parent_of.get(cur)',
  '    for _ in range(2):',
  '        children, enum_ok = snap_children()',
  '        if not enum_ok or children is None:',
  '            had_error = True',
  '            break',
  '        stack = list(handles.keys())',
  '        visited = set(handles.keys())',
  '        newly_found = False',
  '        while stack:',
  '            p = stack.pop()',
  '            _hp, p_ct = handles[p]',
  '            for c in children.get(p, ()):',
  '                if c in visited or c <= 0 or c == self_pid or c == owner:',
  '                    continue',
  '                ctypes.set_last_error(0)',
  '                h_c = k32.OpenProcess(OPEN_FLAGS, False, c)',
  '                if not h_c:',
  '                    err = ctypes.get_last_error()',
  '                    if err != ERROR_INVALID_PARAMETER:',
  '                        had_error = True',
  '                        protect_chain(p)',
  '                    continue',
  '                c_ct = handle_ct(h_c)',
  '                c_ppid = handle_ppid(h_c)',
  '                if c_ct is None or c_ppid is None:',
  '                    if not handle_exited(h_c):',
  '                        had_error = True',
  '                        protect_chain(p)',
  '                    k32.CloseHandle(h_c)',
  '                    continue',
  '                if c_ppid != p or c_ct < p_ct:',
  '                    k32.CloseHandle(h_c)',
  '                    continue',
  '                handles[c] = (h_c, c_ct)',
  '                parent_of[c] = p',
  '                visited.add(c)',
  '                stack.append(c)',
  '                newly_found = True',
  '        # Build strict bottom-up descendant order from root; skip protected ancestors.',
  '        adj = {}',
  '        for pid_k in handles:',
  '            if pid_k == root:',
  '                continue',
  '            pp = parent_of.get(pid_k)',
  '            if pp in handles:',
  '                adj.setdefault(pp, []).append(pid_k)',
  '        order = []',
  '        dfs = [root]',
  '        seen_ord = {root}',
  '        while dfs:',
  '            cur = dfs.pop()',
  '            if cur != root and cur not in terminated:',
  '                order.append(cur)',
  '            for ch in adj.get(cur, ()):',
  '                if ch not in seen_ord:',
  '                    seen_ord.add(ch)',
  '                    dfs.append(ch)',
  '        pass_failed = False',
  '        for dpid in reversed(order):',
  '            if dpid in protected:',
  '                continue',
  '            hd, _ = handles[dpid]',
  '            if confirm_terminated(hd):',
  '                terminated.add(dpid)',
  '            else:',
  '                pass_failed = True',
  '                protect_chain(dpid)',
  '        if pass_failed:',
  '            had_error = True',
  '        elif not newly_found:',
  '            break',
  '    if had_error or protected:',
  '        sys.exit(2)',
  '    if not confirm_terminated(h_root):',
  '        sys.exit(2)',
  '    sys.exit(0)',
  'finally:',
  '    for h, _ in handles.values():',
  '        k32.CloseHandle(h)',
  '    k32.CloseHandle(h_owner)',
].join('\n');

const WIN32_CAPTURE_CT_PY = [
  'import ctypes, sys',
  'from ctypes import wintypes',
  'k32 = ctypes.WinDLL("kernel32", use_last_error=True)',
  'class FILETIME(ctypes.Structure):',
  '    _fields_ = [("lo", wintypes.DWORD), ("hi", wintypes.DWORD)]',
  'k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]',
  'k32.OpenProcess.restype = wintypes.HANDLE',
  'k32.GetProcessTimes.argtypes = [wintypes.HANDLE, ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME)]',
  'k32.GetProcessTimes.restype = wintypes.BOOL',
  'k32.CloseHandle.argtypes = [wintypes.HANDLE]',
  'k32.CloseHandle.restype = wintypes.BOOL',
  'h = k32.OpenProcess(0x1000, False, int(sys.argv[1]))',
  'if not h: sys.exit(1)',
  'try:',
  '    c, e, k, u = FILETIME(), FILETIME(), FILETIME(), FILETIME()',
  '    if not k32.GetProcessTimes(h, ctypes.byref(c), ctypes.byref(e), ctypes.byref(k), ctypes.byref(u)): sys.exit(1)',
  '    print((c.hi << 32) | c.lo)',
  'finally:',
  '    k32.CloseHandle(h)',
].join('\n');

const teardowns = new WeakMap<ChildProcess, Promise<void>>();
const registeredCreationTimes = new WeakMap<ChildProcess, string>();
const pendingIdentityObservations = new WeakMap<ChildProcess, Promise<void>>();
const activeTeardowns = new Set<Promise<void>>();

/**
 * Bind an OS-observed Windows FILETIME creation timestamp (100-ns integer string)
 * to a managed child process so Windows process-tree teardown refuses termination
 * if the PID was recycled before teardown ran.
 */
export function registerChildIdentity(child: ChildProcess, creationTime: string): void {
  if (!child || typeof creationTime !== 'string' || !/^[1-9][0-9]*$/.test(creationTime)) return;
  registeredCreationTimes.set(child, creationTime);
}

/**
 * Register an in-flight asynchronous identity observation (e.g. from `registerDrainChild`)
 * so early teardown waits briefly for the verified creation timestamp before running.
 */
export function registerPendingChildIdentity(child: ChildProcess, pending: Promise<void>): void {
  if (!child) return;
  const wrapped = pending.then(() => undefined, () => undefined);
  pendingIdentityObservations.set(child, wrapped);
  void wrapped.finally(() => {
    if (pendingIdentityObservations.get(child) === wrapped) {
      pendingIdentityObservations.delete(child);
    }
  });
}

/**
 * Non-blocking best-effort capture of a long-lived Windows child's exact FILETIME
 * creation timestamp right after spawn, coordinated with early teardown.
 */
export function captureChildIdentityAsync(child: ChildProcess): void {
  if (process.platform !== 'win32' || !child || isChildExited(child)) return;
  const pid = child.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return;
  if (registeredCreationTimes.has(child) || pendingIdentityObservations.has(child)) return;
  const pending = new Promise<void>((resolve) => {
    let helper: ChildProcess;
    try {
      helper = spawn('python', ['-B', '-I', '-c', WIN32_CAPTURE_CT_PY, String(pid)], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve();
      return;
    }
    let out = '';
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const trimmed = out.trim();
      if (!isChildExited(child) && child.pid === pid && /^[1-9][0-9]*$/.test(trimmed)) {
        registerChildIdentity(child, trimmed);
      }
      resolve();
    };
    const timer = setTimeout(() => {
      try { helper.kill('SIGKILL'); } catch {}
      done();
    }, 1500);
    timer.unref?.();
    helper.stdout?.on('data', (chunk) => {
      if (out.length < 64) out += chunk.toString('utf8');
    });
    helper.once('error', done);
    helper.once('close', done);
  });
  registerPendingChildIdentity(child, pending);
}

/**
 * Wait up to `timeoutMs` for all in-flight `killProcessTree` and scheduled graceful
 * teardown operations to settle before process exit.
 */
export async function drainOutstandingProcessTreeKills(timeoutMs = 15_000): Promise<void> {
  if (activeTeardowns.size === 0) return;
  const deadline = Date.now() + Math.max(50, timeoutMs);
  while (activeTeardowns.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const snapshot = [...activeTeardowns];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(snapshot),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function isChildExited(child: ChildProcess): boolean {
  return child.exitCode != null || child.signalCode != null;
}

/**
 * Wait up to `timeoutMs` for confirmed OS `exit` (or spawn-failure `error` without a PID).
 * Returns `true` if exit was confirmed, `false` if timed out while still alive.
 */
export function waitForChildExitConfirmation(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (isChildExited(child)) {
      resolve(true);
      return;
    }
    let settled = false;
    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off?.('exit', onExit);
      child.off?.('error', onError);
      resolve(confirmed);
    };
    const onExit = () => finish(true);
    const onError = () => {
      // Only treat `error` as exit confirmation when spawn failed before a PID existed.
      if (typeof child.pid !== 'number' || child.pid <= 0 || isChildExited(child)) {
        finish(true);
      }
    };
    const timer = setTimeout(() => finish(isChildExited(child)), Math.max(1, timeoutMs));
    timer.unref?.();
    child.once?.('exit', onExit);
    child.on?.('error', onError);
    if (isChildExited(child)) finish(true);
  });
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (isChildExited(child)) {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (timedOut: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off?.('exit', onGone);
      child.off?.('error', onGone);
      resolve(timedOut);
    };
    const onGone = () => finish(false);
    const timer = setTimeout(() => finish(true), timeoutMs);
    timer.unref?.();
    child.once?.('exit', onGone);
    child.once?.('error', onGone);
    if (isChildExited(child)) onGone();
  });
}

async function runWin32TreeHelper(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<'ok' | 'failed' | 'timed_out' | 'identity_mismatch'> {
  if (timeoutMs <= 0) return 'timed_out';
  let killer: ChildProcess;
  try {
    killer = spawn(command, args, {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    return 'failed';
  }
  let errored = false;
  killer.on?.('error', () => {
    errored = true;
  });
  const timedOut = await waitForChildExit(killer, timeoutMs);
  if (timedOut || !isChildExited(killer)) {
    try { killer.kill('SIGKILL'); } catch {}
    return timedOut ? 'timed_out' : 'failed';
  }
  if (errored) return 'failed';
  if (killer.exitCode === 0) return 'ok';
  if (killer.exitCode === 3) return 'identity_mismatch';
  return 'failed';
}

async function terminateProcessTree(
  child: ChildProcess,
  pid: number,
  options?: KillProcessTreeOptions,
): Promise<void> {
  if (process.platform === 'win32') {
    const startedAt = Date.now();
    const totalBudget =
      typeof options?.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : WINDOWS_TREE_KILL_TIMEOUT_MS + WINDOWS_TASKKILL_TIMEOUT_MS;

    // Coordinate with any in-flight asynchronous identity registration before probing the PID.
    if (!options?.expectedCreationTime && !registeredCreationTimes.has(child)) {
      const pendingId = pendingIdentityObservations.get(child);
      if (pendingId) {
        let idTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            pendingId,
            new Promise<void>((resolve) => {
              idTimer = setTimeout(resolve, Math.min(500, Math.max(50, Math.floor(totalBudget / 4))));
              idTimer.unref?.();
            }),
          ]);
        } finally {
          if (idTimer) clearTimeout(idTimer);
        }
        if (isChildExited(child)) return;
      }
    }

    const expectedCt = options?.expectedCreationTime ?? registeredCreationTimes.get(child) ?? '';
    const pyArgs = ['-B', '-I', '-c', WIN32_TREE_KILL_PY, String(pid), String(process.pid)];
    if (expectedCt) pyArgs.push(expectedCt);

    // Keep the root PID alive until verified tree enumeration discovers all descendants.
    const remainingBeforeFast = totalBudget - (Date.now() - startedAt);
    const fastBudget = Math.min(WINDOWS_TREE_KILL_TIMEOUT_MS, Math.max(100, remainingBeforeFast));
    const fastResult = await runWin32TreeHelper('python', pyArgs, fastBudget);
    if (fastResult === 'identity_mismatch') {
      // Root PID no longer matches our owned process generation; never invoke numeric-PID taskkill.
      return;
    }
    if ((fastResult === 'failed' || fastResult === 'timed_out') && !isChildExited(child)) {
      const remaining = totalBudget - (Date.now() - startedAt);
      const taskkillBudget = Math.min(WINDOWS_TASKKILL_TIMEOUT_MS, Math.max(0, remaining));
      if (taskkillBudget > 0) {
        await runWin32TreeHelper(
          'taskkill',
          ['/PID', String(pid), '/T', '/F'],
          taskkillBudget,
        );
      }
    }
  } else {
    try { child.kill('SIGTERM'); } catch {}
    await waitForChildExit(child, 1200);
  }
  if (!isChildExited(child)) {
    try { child.kill('SIGKILL'); } catch {}
  }
}

/**
 * Terminate a child process and its descendant process tree safely.
 * On Windows, verifies process ownership/generation with retained kernel handles
 * via fast WMI-free kernel32 Toolhelp32 + NtQueryInformationProcess (preserving
 * full ancestry of unresolved descendants and falling back to bounded `taskkill /T /F`
 * if the helper fails or times out, never on identity mismatch) before falling back
 * to `child.kill('SIGKILL')`. Deduplicates in-flight calls per child and permits retry
 * if the child remains alive after teardown.
 */
export function killProcessTree(
  child: ChildProcess | null | undefined,
  options?: KillProcessTreeOptions,
): Promise<void> {
  if (!child || isChildExited(child)) return Promise.resolve();
  const pid = child.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    try { child.kill('SIGTERM'); } catch {}
    return Promise.resolve();
  }
  const pending = teardowns.get(child);
  if (pending) return pending;
  const teardown = terminateProcessTree(child, pid, options).finally(() => {
    activeTeardowns.delete(teardown);
    // Allow subsequent retry if termination did not result in a confirmed child exit.
    if (!isChildExited(child) && teardowns.get(child) === teardown) {
      teardowns.delete(child);
    }
  });
  teardowns.set(child, teardown);
  activeTeardowns.add(teardown);
  return teardown;
}

/**
 * Register a graceful EOF exit window followed by `killProcessTree` immediately
 * inside `activeTeardowns` so `drainOutstandingProcessTreeKills()` covers the
 * entire grace-plus-termination lifecycle during manager shutdown.
 */
export function scheduleGracefulProcessTreeKill(
  child: ChildProcess | null | undefined,
  graceMs = 500,
): Promise<void> {
  if (!child || isChildExited(child)) return Promise.resolve();
  const existing = teardowns.get(child);
  if (existing) return existing;
  const op = (async () => {
    const confirmed = await waitForChildExitConfirmation(child, graceMs);
    if (!confirmed && !isChildExited(child)) {
      await killProcessTree(child);
    }
  })().finally(() => {
    activeTeardowns.delete(op);
  });
  activeTeardowns.add(op);
  return op;
}

export interface PostExitCloseGuard {
  onTeardown(teardownPromise: Promise<void>): void;
  dispose(): void;
}

/**
 * Guards callers waiting on a child process's `close` event against descendants
 * holding inherited stdio pipes open after the root process has exited.
 * Never destroys pipes or claims closure before confirmed OS exit. If teardown
 * completes without confirming root exit within `confirmExitTimeoutMs`, reports
 * `onUnconfirmedExit` while keeping the `exit` listener armed so a delayed exit
 * still destroys inherited pipes cleanly.
 */
export function guardPostExitPipeClose(
  child: ChildProcess,
  options: {
    graceMs?: number;
    confirmExitTimeoutMs?: number;
    onForcedClose: (code: number | null, signal: NodeJS.Signals | null) => void;
    onUnconfirmedExit: () => void;
  },
): PostExitCloseGuard {
  const graceMs = options.graceMs ?? 500;
  const confirmExitTimeoutMs = options.confirmExitTimeoutMs ?? 2000;
  let disposed = false;
  let unconfirmedReported = false;
  let rootExited = isChildExited(child);
  let exitCode: number | null = child.exitCode ?? null;
  let signalCode: NodeJS.Signals | null = child.signalCode ?? null;
  let postExitTimer: ReturnType<typeof setTimeout> | undefined;
  let confirmExitTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = () => {
    if (postExitTimer) {
      clearTimeout(postExitTimer);
      postExitTimer = undefined;
    }
    if (confirmExitTimer) {
      clearTimeout(confirmExitTimer);
      confirmExitTimer = undefined;
    }
  };

  const destroyPipes = () => {
    try { child.stdin?.destroy(); } catch {}
    try { child.stdout?.destroy(); } catch {}
    try { child.stderr?.destroy(); } catch {}
  };

  const startPostExitTimer = () => {
    if (disposed || postExitTimer) return;
    postExitTimer = setTimeout(() => {
      if (disposed) return;
      disposed = true;
      clearTimers();
      child.off?.('exit', onExit);
      destroyPipes();
      if (!unconfirmedReported) {
        options.onForcedClose(exitCode, signalCode);
      }
    }, graceMs);
    postExitTimer.unref?.();
  };

  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    rootExited = true;
    exitCode = code;
    signalCode = signal;
    if (confirmExitTimer) {
      clearTimeout(confirmExitTimer);
      confirmExitTimer = undefined;
    }
    startPostExitTimer();
  };

  if (rootExited) {
    startPostExitTimer();
  } else {
    child.once?.('exit', onExit);
  }

  return {
    onTeardown(teardownPromise: Promise<void>) {
      void teardownPromise.finally(() => {
        if (disposed) return;
        if (rootExited || isChildExited(child)) {
          rootExited = true;
          exitCode = child.exitCode ?? exitCode;
          signalCode = child.signalCode ?? signalCode;
          startPostExitTimer();
          return;
        }
        if (confirmExitTimer || unconfirmedReported) return;
        confirmExitTimer = setTimeout(() => {
          confirmExitTimer = undefined;
          if (disposed) return;
          if (rootExited || isChildExited(child)) {
            rootExited = true;
            exitCode = child.exitCode ?? exitCode;
            signalCode = child.signalCode ?? signalCode;
            startPostExitTimer();
            return;
          }
          // Do NOT destroy pipes or detach `onExit` while the root is still alive:
          // report unconfirmed exit and keep `onExit` armed to clean up pipes if exit arrives later.
          unconfirmedReported = true;
          options.onUnconfirmedExit();
        }, confirmExitTimeoutMs);
        confirmExitTimer.unref?.();
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimers();
      child.off?.('exit', onExit);
    },
  };
}
