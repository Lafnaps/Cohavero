import {execFile, type ExecFileOptionsWithStringEncoding} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {rpcTimeout} from './config.ts';
import {
  readActiveGeminiBackgroundTasksFromTranscript,
  resolveSafeGeminiSessionGeneratedDir,
} from './gemini-transcript.ts';
import type {GeminiProfileBinding, Profile} from './types.ts';

export {resolveSafeGeminiSessionGeneratedDir};

export const DEFAULT_GEMINI_TOOL_MAX_DURATION_MS = 14_400_000;

export function computeGeminiToolMaxDurationMs(
  cfg: {geminiToolMaxDurationMs?: number},
  toolSilenceMs: number,
): number {
  if (!Number.isFinite(toolSilenceMs) || toolSilenceMs <= 0) return 0;
  const maxMs = cfg.geminiToolMaxDurationMs === 0
    ? DEFAULT_GEMINI_TOOL_MAX_DURATION_MS
    : rpcTimeout(cfg.geminiToolMaxDurationMs, DEFAULT_GEMINI_TOOL_MAX_DURATION_MS);
  return Math.max(toolSilenceMs, maxMs);
}

type FileObservations = Record<string, {size: number; mtimeMs: number}>;
const taskLogPattern = /^task-[A-Za-z0-9._-]{1,120}\.log$/i;
const transcriptNames = ['transcript.jsonl', 'transcript_full.jsonl'];

function checkedStat(file: string, directory: boolean) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())) return null;
    // The session resolver returns a physical path. Reject redirected ancestors as well.
    return path.relative(file, fs.realpathSync(file)) === '' ? stat : null;
  } catch {
    return null;
  }
}

export function observeGeminiSessionFiles(generatedDir: string) {
  const taskLogs: FileObservations = {};
  const transcriptFiles: FileObservations = {};
  if (!path.isAbsolute(generatedDir) || !checkedStat(generatedDir, true)) return {taskLogs, transcriptFiles};

  const tasks = path.join(generatedDir, 'tasks');
  if (checkedStat(tasks, true)) {
    let dir: fs.Dir | undefined;
    try {
      dir = fs.opendirSync(tasks);
      let count = 0;
      while (count < 512) {
        const entry = dir.readSync();
        if (!entry) break;
        if (!entry.isFile() || !taskLogPattern.test(entry.name)) continue;
        const stat = checkedStat(path.join(tasks, entry.name), false);
        if (!stat) continue;
        taskLogs[entry.name] = {size: stat.size, mtimeMs: stat.mtimeMs};
        count++;
      }
    } catch {
      // The tasks directory may rotate independently of the transcript.
    } finally {
      try { dir?.closeSync(); } catch {}
    }
  }

  const logs = path.join(generatedDir, 'logs');
  if (checkedStat(logs, true)) {
    for (const name of transcriptNames) {
      const stat = checkedStat(path.join(logs, name), false);
      if (stat) transcriptFiles[name] = {size: stat.size, mtimeMs: stat.mtimeMs};
    }
  }
  return {taskLogs, transcriptFiles};
}

export interface DescendantProcessActivity {
  pid: number;
  parentPid: number;
  name: string;
  creationTime: string;
  cpuMs: number;
  readBytes: number;
  writeBytes: number;
  otherBytes: number;
}

export interface DescendantProcessActivitySample {
  rootPid: number;
  rootCreationTime: string | null;
  descendants: DescendantProcessActivity[];
  error: string | null;
}

// Keep the root and verified parents open through the walk. Recheck parentage on
// each live handle in case a snapshot PID was recycled before OpenProcess.
export const WIN32_DESCENDANT_ACTIVITY_PY = String.raw`
import ctypes as c, json, os, sys
from collections import defaultdict, deque
from contextlib import ExitStack
from ctypes import wintypes as w

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
STILL_ACTIVE = 259
TH32CS_SNAPPROCESS = 2
ERROR_NO_MORE_FILES = 18

class PROCESSENTRY32W(c.Structure):
    _fields_ = [("dwSize", w.DWORD), ("cntUsage", w.DWORD), ("th32ProcessID", w.DWORD),
                ("th32DefaultHeapID", c.c_size_t), ("th32ModuleID", w.DWORD), ("cntThreads", w.DWORD),
                ("th32ParentProcessID", w.DWORD), ("pcPriClassBase", w.LONG), ("dwFlags", w.DWORD),
                ("szExeFile", w.WCHAR * 260)]

class IO_COUNTERS(c.Structure):
    _fields_ = [(name, c.c_uint64) for name in
                ("readOps", "writeOps", "otherOps", "readBytes", "writeBytes", "otherBytes")]

class PROCESS_BASIC_INFORMATION(c.Structure):
    _fields_ = [("reserved", c.c_void_p * 4), ("pid", c.c_size_t), ("parent", c.c_size_t)]

k = c.WinDLL("kernel32", use_last_error=True)
k.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]
k.OpenProcess.restype = w.HANDLE
k.CloseHandle.argtypes = [w.HANDLE]
k.GetExitCodeProcess.argtypes = [w.HANDLE, c.POINTER(w.DWORD)]
k.GetProcessTimes.argtypes = [w.HANDLE] + [c.POINTER(c.c_uint64)] * 4
k.GetProcessIoCounters.argtypes = [w.HANDLE, c.POINTER(IO_COUNTERS)]
k.CreateToolhelp32Snapshot.argtypes = [w.DWORD, w.DWORD]
k.CreateToolhelp32Snapshot.restype = w.HANDLE
for step in (k.Process32FirstW, k.Process32NextW):
    step.argtypes = [w.HANDLE, c.POINTER(PROCESSENTRY32W)]
query = c.WinDLL("ntdll").NtQueryInformationProcess
query.argtypes = [w.HANDLE, w.ULONG, c.c_void_p, w.ULONG, c.POINTER(w.ULONG)]
query.restype = w.LONG

def check_active(handle):
    code = w.DWORD()
    return k.GetExitCodeProcess(handle, c.byref(code)) and code.value == STILL_ACTIVE

def active_times(handle):
    ct, exited, kt, ut = (c.c_uint64() for _ in range(4))
    if not k.GetProcessTimes(handle, c.byref(ct), c.byref(exited), c.byref(kt), c.byref(ut)):
        return None
    if exited.value or not check_active(handle):
        return None
    return ct.value, (kt.value + ut.value) // 10000

def inspect_child(pid, parent, parent_ct, stack):
    handle = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        # A stale snapshot link can point to an inaccessible or already exited process.
        return None
    with ExitStack() as pending:
        pending.callback(k.CloseHandle, handle)
        times = active_times(handle)
        if not times:
            return None
        child_ct, cpu = times
        if child_ct < parent_ct:
            return None
        info = PROCESS_BASIC_INFORMATION()
        if query(handle, 0, c.byref(info), c.sizeof(info), None) != 0:
            return None
        if info.pid != pid or info.parent != parent:
            return None
        io = IO_COUNTERS()
        if not k.GetProcessIoCounters(handle, c.byref(io)) or not check_active(handle):
            return None
        # Keep only verified parents open for the remainder of the walk.
        stack.enter_context(pending.pop_all())
        return child_ct, cpu, io

def snapshot():
    snap = k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or snap == w.HANDLE(-1).value:
        raise SystemExit("Process snapshot failed")
    try:
        children, parents = defaultdict(list), {}
        entry = PROCESSENTRY32W()
        entry.dwSize = c.sizeof(entry)
        ok = k.Process32FirstW(snap, c.byref(entry))
        while ok:
            pid, parent = entry.th32ProcessID, entry.th32ParentProcessID
            if pid:
                children[parent].append((pid, entry.szExeFile))
                parents[pid] = parent
            c.set_last_error(0)
            ok = k.Process32NextW(snap, c.byref(entry))
        if c.get_last_error() != ERROR_NO_MORE_FILES:
            raise SystemExit("Incomplete snapshot")
        return children, parents
    finally:
        k.CloseHandle(snap)

root_pid = int(sys.argv[1])
with ExitStack() as stack:
    root = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, root_pid)
    if not root:
        raise SystemExit("Cannot open root")
    stack.callback(k.CloseHandle, root)
    initial = active_times(root)
    if not initial:
        raise SystemExit("Root unavailable")
    root_ct = initial[0]
    children, parents = snapshot()
    probe = os.getpid()
    if probe not in parents or root_pid not in parents or probe == root_pid:
        raise SystemExit("Missing process")
    excluded = {root_pid}
    while probe and probe not in excluded:
        excluded.add(probe)
        probe = parents.get(probe)
    queue = deque([(root_pid, root_ct)])
    descendants = []
    while queue:
        parent, parent_ct = queue.popleft()
        for pid, name in children[parent]:
            if pid in excluded:
                continue
            excluded.add(pid)
            child = inspect_child(pid, parent, parent_ct, stack)
            if not child:
                continue
            child_ct, cpu, io = child
            descendants.append(dict(pid=pid, parentPid=parent, name=name, creationTime=str(child_ct),
                                    cpuMs=cpu, readBytes=io.readBytes, writeBytes=io.writeBytes,
                                    otherBytes=io.otherBytes))
            queue.append((pid, child_ct))
    final = active_times(root)
    if not final or final[0] != root_ct:
        raise SystemExit("Root changed")
    print(json.dumps(dict(rootPid=root_pid, rootCreationTime=str(root_ct), descendants=descendants),
                     ensure_ascii=True, separators=(",", ":")))
`;

function probeFailure(rootPid: number, error: string): DescendantProcessActivitySample {
  return {rootPid, rootCreationTime: null, descendants: [], error};
}

function isPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
}

function isCreationTime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
}

function isCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isActivity(row: unknown): row is DescendantProcessActivity {
  if (!row || typeof row !== 'object') return false;
  const r = row as Record<string, unknown>;
  return isPid(r.pid) && isPid(r.parentPid) && typeof r.name === 'string' && isCreationTime(r.creationTime)
    && isCounter(r.cpuMs) && isCounter(r.readBytes) && isCounter(r.writeBytes) && isCounter(r.otherBytes);
}

export function parseWindowsDescendantActivity(rawStdout: string): DescendantProcessActivitySample {
  let rootPid = 0;
  try {
    const data: Record<string, unknown> = JSON.parse(rawStdout);
    if (!isPid(data.rootPid)) throw new Error();
    rootPid = data.rootPid;
    const {rootCreationTime, descendants} = data;
    if (!isCreationTime(rootCreationTime) || !Array.isArray(descendants) || data.error) throw new Error();
    // The native probe emits parents first. Reject incomplete trees and duplicate PIDs.
    const times = new Map([[rootPid, BigInt(rootCreationTime)]]);
    for (const row of descendants) {
      if (!isActivity(row) || times.has(row.pid) || row.pid === process.pid) throw new Error();
      const parent = times.get(row.parentPid);
      if (parent === undefined || BigInt(row.creationTime) < parent) throw new Error();
      times.set(row.pid, BigInt(row.creationTime));
    }
    return {rootPid, rootCreationTime, descendants, error: null};
  } catch {
    return probeFailure(rootPid, 'Invalid Win32 process sample');
  }
}

async function readProcFile(pid: number, entry: 'stat' | 'io') {
  try {
    return await fs.promises.readFile('/proc/' + pid + '/' + entry, 'utf8');
  } catch (error) {
    // Processes can exit or be hidden by procfs permissions. Both root reads require a live row.
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH'
      || error.code === 'EACCES' || error.code === 'EPERM')) return null;
    throw error;
  }
}

async function linuxStat(pid: number) {
  const raw = await readProcFile(pid, 'stat');
  if (raw === null) return null;
  const end = raw.lastIndexOf(')');
  const prefix = pid + ' (';
  if (!raw.startsWith(prefix) || end < prefix.length) throw new Error('Invalid stat');
  // The portion after comm starts at field 3 (state). Linux exports USER_HZ = 100.
  const fields = raw.slice(end + 1).trim().split(/\s+/);
  if (['Z', 'X', 'x'].includes(fields[0])) return null;
  const parentPid = Number(fields[1]);
  const user = Number(fields[11]);
  const system = Number(fields[12]);
  const creationTime = fields[19];
  if (!isCounter(parentPid) || !isCounter(user) || !isCounter(system) || !isCreationTime(creationTime)) {
    throw new Error('Invalid stat');
  }
  return {pid, parentPid, name: raw.slice(prefix.length, end), creationTime, cpuMs: (user + system) * 10};
}

async function linuxIo(pid: number) {
  const raw = await readProcFile(pid, 'io');
  if (raw === null) return null;
  const counters = new Map<string, number>();
  for (const [, name, value] of raw.matchAll(/^(read_bytes|write_bytes|rchar|wchar):\s+(\d+)$/gm)) {
    counters.set(name, Number(value));
  }
  function counter(name: string) {
    const value = counters.get(name);
    if (!isCounter(value)) throw new Error('Invalid IO');
    return value;
  }
  return {
    readBytes: counter('read_bytes'),
    writeBytes: counter('write_bytes'),
    // Apply the higher noise threshold to logical IO, including pipes and cached reads.
    otherBytes: counter('rchar') + counter('wchar'),
  };
}

async function sampleLinux(rootPid: number, deadline: number): Promise<DescendantProcessActivitySample> {
  const root = await linuxStat(rootPid);
  if (!root) throw new Error('Missing root');
  const entries = await fs.promises.readdir('/proc');
  const pids = entries.filter(name => /^\d+$/.test(name)).map(Number)
    .filter(pid => pid !== rootPid && pid !== process.pid);
  const children = new Map<number, Array<typeof root>>();
  for (let i = 0; i < pids.length; i += 32) {
    if (performance.now() > deadline) throw new Error('Timeout');
    const batch = await Promise.all(pids.slice(i, i + 32).map(linuxStat));
    for (const row of batch) {
      if (!row) continue;
      const siblings = children.get(row.parentPid) ?? [];
      siblings.push(row);
      children.set(row.parentPid, siblings);
    }
  }

  const queue = [root];
  const descendants: DescendantProcessActivity[] = [];
  for (const parent of queue) {
    for (const row of children.get(parent.pid) ?? []) {
      if (performance.now() > deadline) throw new Error('Timeout');
      if (BigInt(row.creationTime) < BigInt(parent.creationTime)) continue;
      const io = await linuxIo(row.pid);
      if (!io) continue;
      const live = await linuxStat(row.pid);
      if (!live || live.creationTime !== row.creationTime || live.parentPid !== row.parentPid) continue;
      descendants.push({...live, ...io});
      queue.push(live);
    }
  }
  if ((await linuxStat(rootPid))?.creationTime !== root.creationTime) throw new Error('Root changed');
  return {rootPid, rootCreationTime: root.creationTime, descendants, error: null};
}

const execFileAsync = promisify(execFile);
type ProbeRunner = (
  file: string, args: string[], options: ExecFileOptionsWithStringEncoding,
) => Promise<{stdout: string}>;
type ProbeOptions = {timeoutMs?: number};

async function sampleWindows(rootPid: number, run: ProbeRunner, deadline: number) {
  const args = ['-B', '-I', '-c', WIN32_DESCENDANT_ACTIVITY_PY, String(rootPid)];
  for (const file of ['python', 'py']) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    try {
      const {stdout} = await run(file, file === 'python' ? args : ['-3', ...args], {
        timeout: file === 'python' ? Math.max(1, Math.floor(remaining / 2)) : remaining,
        maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
        env: {...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1'},
      });
      const sample = parseWindowsDescendantActivity(stdout);
      if (sample.error || sample.rootPid !== rootPid) continue;
      return sample;
    } catch {
      // Retry with the launcher without exposing command lines from execFile errors.
    }
  }
  return probeFailure(rootPid, 'Win32 process query failed');
}

export async function sampleDescendantProcessActivityWithRunner(
  platform: NodeJS.Platform,
  rootPid: number,
  run: ProbeRunner,
  options: ProbeOptions = {},
): Promise<DescendantProcessActivitySample> {
  if (!isPid(rootPid)) return probeFailure(rootPid, 'Invalid root PID');
  if (platform !== 'win32' && platform !== 'linux') return probeFailure(rootPid, 'Unsupported process probe');
  const requested = options.timeoutMs ?? 3000;
  const budget = Number.isFinite(requested) ? Math.min(15_000, Math.max(1, Math.floor(requested))) : 3000;
  const deadline = performance.now() + budget;
  const timeout = probeFailure(rootPid, 'Process query timed out');
  let timer: NodeJS.Timeout | undefined;
  try {
    const sample = await Promise.race([
      new Promise<DescendantProcessActivitySample>(resolve => { timer = setTimeout(resolve, budget, timeout); }),
      platform === 'win32' ? sampleWindows(rootPid, run, deadline) : sampleLinux(rootPid, deadline),
    ]);
    return performance.now() > deadline ? timeout : sample;
  } catch {
    return probeFailure(rootPid, 'Process query failed');
  } finally {
    clearTimeout(timer);
  }
}

export function sampleDescendantProcessActivity(rootPid: number, options?: ProbeOptions) {
  return sampleDescendantProcessActivityWithRunner(process.platform, rootPid, execFileAsync, options);
}

export interface GeminiToolLivenessSnapshot {
  capturedAtMs: number;
  taskLogs: FileObservations;
  transcriptFiles: FileObservations;
  transcriptActiveTaskIds: string[];
  process: DescendantProcessActivitySample;
}

export async function sampleGeminiToolLiveness(options: {
  profile?: (Pick<Profile, 'path'> & {geminiAppDataDir?: string}) | null;
  sessionId?: string | null;
  profileBinding?: GeminiProfileBinding | null;
  childPid?: number | null;
  sinceMs?: number;
  probeTimeoutMs?: number;
  nowMs?: number;
  processSampler?: typeof sampleDescendantProcessActivity;
}): Promise<GeminiToolLivenessSnapshot> {
  const {profile, sessionId, profileBinding, sinceMs, processSampler = sampleDescendantProcessActivity} = options;
  const capturedAtMs = options.nowMs ?? Date.now();
  const generated = profile && sessionId && resolveSafeGeminiSessionGeneratedDir(profile, sessionId, profileBinding);
  const files = generated ? observeGeminiSessionFiles(generated) : {taskLogs: {}, transcriptFiles: {}};
  const transcriptActiveTaskIds = generated && profile && sessionId
    ? readActiveGeminiBackgroundTasksFromTranscript(profile, sessionId, {profileBinding, sinceMs})
    : [];
  const rootPid = options.childPid ?? 0;
  let sample = probeFailure(rootPid, 'Missing child PID');
  if (isPid(rootPid)) {
    try {
      sample = await processSampler(rootPid, {timeoutMs: options.probeTimeoutMs});
      if (sample.rootPid !== rootPid) sample = probeFailure(rootPid, 'Unexpected root PID');
    } catch {
      sample = probeFailure(rootPid, 'Process query failed');
    }
  }
  return {capturedAtMs, ...files, transcriptActiveTaskIds, process: sample};
}

export interface GeminiToolLivenessComparison {
  alive: boolean;
  reasons: Array<'task_log' | 'transcript' | 'process_cpu' | 'process_io'>;
  logDeltaBytes: number;
  cpuDeltaMs: number;
  ioDeltaBytes: number;
  activeDescendantCount: number;
  activeTaskIds: string[];
  changedLogFiles: string[];
  processProbeOk: boolean;
}

function processDeltas(base: DescendantProcessActivitySample, current: DescendantProcessActivitySample) {
  const totals = {cpuDeltaMs: 0, rwIoDeltaBytes: 0, otherIoDeltaBytes: 0, activeDescendantCount: 0};
  if (base.error || current.error || !isPid(base.rootPid) || base.rootPid !== current.rootPid
    || !isCreationTime(base.rootCreationTime) || base.rootCreationTime !== current.rootCreationTime
    || !base.descendants.every(isActivity) || !current.descendants.every(isActivity)) {
    return {...totals, processProbeOk: false};
  }

  const rootTime = BigInt(base.rootCreationTime);
  const previous = new Map(base.descendants.map(row => [row.pid, row]));
  for (const row of current.descendants) {
    if (row.pid === current.rootPid || row.pid === process.pid || BigInt(row.creationTime) < rootTime
      || /^(?:conhost|openconsole)\.exe$/i.test(path.win32.basename(row.name))) continue;
    const match = previous.get(row.pid);
    // A new identity starts at zero. Never subtract counters from a different generation.
    const before = match?.creationTime === row.creationTime ? match : undefined;
    const cpu = Math.max(0, row.cpuMs - (before?.cpuMs ?? 0));
    const read = Math.max(0, row.readBytes - (before?.readBytes ?? 0));
    const write = Math.max(0, row.writeBytes - (before?.writeBytes ?? 0));
    const other = Math.max(0, row.otherBytes - (before?.otherBytes ?? 0));
    if (cpu || read || write || other) totals.activeDescendantCount++;
    totals.cpuDeltaMs += cpu;
    totals.rwIoDeltaBytes += read + write;
    totals.otherIoDeltaBytes += other;
  }
  return {...totals, processProbeOk: true};
}

export function compareGeminiToolLiveness(
  baseline: GeminiToolLivenessSnapshot,
  current: GeminiToolLivenessSnapshot,
  thresholds: {minCpuDeltaMs?: number; minIoDeltaBytes?: number; minOtherIoDeltaBytes?: number} = {},
): GeminiToolLivenessComparison {
  const reasons: GeminiToolLivenessComparison['reasons'] = [];
  const changedLogFiles: string[] = [];
  let logDeltaBytes = 0;
  for (const [name, file] of Object.entries(current.taskLogs)) {
    const before = baseline.taskLogs[name];
    const advanced = before
      ? file.size > before.size || file.mtimeMs > before.mtimeMs + 1
      : file.mtimeMs >= baseline.capturedAtMs - 2000;
    if (!advanced) continue;
    logDeltaBytes += Math.max(0, file.size - (before?.size ?? 0));
    changedLogFiles.push(name);
  }
  if (changedLogFiles.length) reasons.push('task_log');
  const taskCount = changedLogFiles.length;
  for (const [name, file] of Object.entries(current.transcriptFiles)) {
    const before = baseline.transcriptFiles[name];
    if (!before || file.size <= before.size) continue;
    logDeltaBytes += file.size - before.size;
    changedLogFiles.push(name);
  }
  if (changedLogFiles.length > taskCount) reasons.push('transcript');

  const {cpuDeltaMs, rwIoDeltaBytes, otherIoDeltaBytes, activeDescendantCount, processProbeOk} =
    processDeltas(baseline.process, current.process);
  if (processProbeOk) {
    if (cpuDeltaMs >= (thresholds.minCpuDeltaMs ?? 100)) reasons.push('process_cpu');
    if (rwIoDeltaBytes >= (thresholds.minIoDeltaBytes ?? 4096)
      || otherIoDeltaBytes >= (thresholds.minOtherIoDeltaBytes ?? 65536)) reasons.push('process_io');
  }
  return {
    alive: reasons.length > 0, reasons, logDeltaBytes, cpuDeltaMs, ioDeltaBytes: rwIoDeltaBytes + otherIoDeltaBytes,
    activeDescendantCount, activeTaskIds: current.transcriptActiveTaskIds, changedLogFiles, processProbeOk,
  };
}
