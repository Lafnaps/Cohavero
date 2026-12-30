/**
 * Live OS process observer for detecting external terminal RUN sessions
 * (e.g. `codex resume <uuid>`, `claude --resume <uuid>`, `gemini --resume <uuid>`,
 * or `Emergency-Run.ps1`) that are NOT managed child processes of this Cohavero manager.
 *
 * Fail-closed: if OS process inspection fails or times out, returns a RunSnapshot with
 * `error` set so destructive operations (session rotation, hygiene compression) keep
 * the original native file untouched rather than guessing the session is idle.
 */
import {execFile, type ExecFileOptionsWithStringEncoding} from 'node:child_process';
import {promisify} from 'node:util';
import type {Engine} from './types.ts';
import type {RunProcess, RunSnapshot} from './entity-session.ts';

export interface ExternalProcessInfo {
  pid: number;
  parentPid: number;
  name: string;
  commandLine: string;
}

export interface ExternalProcessSample {
  checkedAt: string;
  processes: ExternalProcessInfo[];
  error: string | null;
}

const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export const WIN32_PROCESS_ENUM_PY = String.raw`
import ctypes as c, json, os
from ctypes import wintypes as w

TH32CS_SNAPPROCESS = 2
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
ProcessCommandLineInformation = 60
INVALID_HANDLE_VALUE = w.HANDLE(-1).value
ERROR_NO_MORE_FILES = 18
STATUS_INFO_LENGTH_MISMATCH = 0xC0000004
STATUS_BUFFER_TOO_SMALL = 0xC0000023
STATUS_BUFFER_OVERFLOW = 0x80000005
MAX_BUFFER = 1024 * 1024

class PROCESSENTRY32W(c.Structure):
    _fields_ = [("dwSize", w.DWORD), ("cntUsage", w.DWORD), ("th32ProcessID", w.DWORD),
                ("th32DefaultHeapID", c.c_size_t), ("th32ModuleID", w.DWORD), ("cntThreads", w.DWORD),
                ("th32ParentProcessID", w.DWORD), ("pcPriClassBase", w.LONG), ("dwFlags", w.DWORD),
                ("szExeFile", w.WCHAR * 260)]

class UNICODE_STRING(c.Structure):
    _fields_ = [("Length", w.USHORT), ("MaximumLength", w.USHORT), ("Buffer", c.c_void_p)]

k = c.WinDLL("kernel32", use_last_error=True)
k.CreateToolhelp32Snapshot.argtypes = [w.DWORD, w.DWORD]
k.CreateToolhelp32Snapshot.restype = w.HANDLE
for step in (k.Process32FirstW, k.Process32NextW):
    step.argtypes = [w.HANDLE, c.POINTER(PROCESSENTRY32W)]
    step.restype = w.BOOL
k.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]
k.OpenProcess.restype = w.HANDLE
k.CloseHandle.argtypes = [w.HANDLE]
k.CloseHandle.restype = w.BOOL
query = c.WinDLL("ntdll").NtQueryInformationProcess
query.argtypes = [w.HANDLE, w.ULONG, c.c_void_p, w.ULONG, c.POINTER(w.ULONG)]
query.restype = w.ULONG

def command_line(pid):
    h = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        if c.get_last_error() in (5, 87):  # Access denied or process gone.
            return ""
        raise SystemExit("OpenProcess failed")
    try:
        size = 1024
        while True:
            buf = c.create_string_buffer(size)
            needed = w.ULONG()
            status = query(h, ProcessCommandLineInformation, buf, size, c.byref(needed))
            if status in (STATUS_INFO_LENGTH_MISMATCH, STATUS_BUFFER_TOO_SMALL, STATUS_BUFFER_OVERFLOW):
                if size == MAX_BUFFER or needed.value > MAX_BUFFER:
                    raise SystemExit("Command line exceeds buffer limit")
                size = min(MAX_BUFFER, max(size * 2, needed.value))
                continue
            if status in (0xC0000022, 0xC000010A):  # Access denied or terminating.
                return ""
            if status:
                raise SystemExit("Command line query failed")
            value = UNICODE_STRING.from_buffer(buf)
            if not value.Length:
                return ""
            start = c.addressof(buf)
            if (value.Length % 2 or value.Length > value.MaximumLength or not value.Buffer
                    or value.Buffer < start + c.sizeof(value)
                    or value.Buffer + value.Length > start + min(needed.value, size)):
                raise SystemExit("Invalid command line buffer")
            return c.wstring_at(value.Buffer, value.Length // 2)
    finally:
        k.CloseHandle(h)

snap = k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
if not snap or snap == INVALID_HANDLE_VALUE:
    raise SystemExit("Process snapshot failed")
try:
    entry = PROCESSENTRY32W()
    entry.dwSize = c.sizeof(entry)
    if not k.Process32FirstW(snap, c.byref(entry)):
        raise SystemExit("Process enumeration failed")
    rows = []
    self_pid = os.getpid()
    verified = False
    while True:
        pid = entry.th32ProcessID
        if pid:
            line = command_line(pid)
            if pid == self_pid:
                verified = bool(line)  # Detect unavailable command line queries.
            rows.append(dict(ProcessId=pid, ParentProcessId=entry.th32ParentProcessID,
                             Name=entry.szExeFile, CommandLine=line))
        c.set_last_error(0)
        if not k.Process32NextW(snap, c.byref(entry)):
            if c.get_last_error() != ERROR_NO_MORE_FILES or not verified:
                raise SystemExit("Incomplete process observation")
            break
finally:
    k.CloseHandle(snap)
print(json.dumps(rows, ensure_ascii=True, separators=(",", ":")))
`;

export function parseWindowsProcesses(rawStdout: string, native = false): ExternalProcessInfo[] {
  const trimmed = rawStdout.trim();
  if (!trimmed) return [];
  const parsed: unknown = JSON.parse(trimmed);
  if (native && !Array.isArray(parsed)) throw new Error('Expected process array');
  const rows: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const out: ExternalProcessInfo[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const {ProcessId, ParentProcessId, Name, CommandLine} = row as Record<string, unknown>;
    if (typeof ProcessId !== 'number' && typeof ProcessId !== 'string') continue;
    const pid = Number(ProcessId);
    const parentPid = typeof ParentProcessId === 'string' ? Number(ParentProcessId) : ParentProcessId;
    const validParent = typeof parentPid === 'number' && Number.isSafeInteger(parentPid) && parentPid >= 0;
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (native && (!validParent || typeof Name !== 'string' || typeof CommandLine !== 'string')) continue;
    out.push({
      pid,
      parentPid: validParent ? parentPid : 0,
      name: typeof Name === 'string' ? Name : '',
      commandLine: typeof CommandLine === 'string' ? CommandLine : '',
    });
  }
  if (native && out.length !== rows.length) throw new Error('Incomplete process array');
  return out;
}

function parsePosixProcesses(rawStdout: string): ExternalProcessInfo[] {
  const out: ExternalProcessInfo[] = [];
  for (const line of rawStdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/.exec(trimmed);
    if (!m) continue;
    const pid = Number(m[1]);
    const parentPid = Number(m[2]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    out.push({
      pid,
      parentPid: Number.isSafeInteger(parentPid) && parentPid >= 0 ? parentPid : 0,
      name: m[3] || '',
      commandLine: m[4] || '',
    });
  }
  return out;
}

const execFileAsync = promisify(execFile);
const cimArgs = [
  '-NoProfile', '-NonInteractive', '-Command',
  '$ErrorActionPreference = "Stop"; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress',
];

export async function observeExternalProcesses(options?: {
  timeoutMs?: number;
}): Promise<ExternalProcessSample> {
  return observeExternalProcessesWithRunner(process.platform, execFileAsync, options?.timeoutMs);
}

export async function observeExternalProcessesWithRunner(
  platform: NodeJS.Platform,
  run: (file: string, args: string[], options: ExecFileOptionsWithStringEncoding) => Promise<{stdout: string}>,
  timeoutMs = 5000,
  now = () => performance.now(),
): Promise<ExternalProcessSample> {
  const checkedAt = new Date().toISOString();
  const windows = platform === 'win32';
  const probes = windows ? [
    {file: 'python', args: ['-B', '-I', '-c', WIN32_PROCESS_ENUM_PY], native: true},
    {file: 'py', args: ['-3', '-B', '-I', '-c', WIN32_PROCESS_ENUM_PY], native: true},
    {file: 'powershell.exe', args: cimArgs, native: false},
    {file: 'pwsh.exe', args: cimArgs, native: false},
  ] : [{file: 'ps', args: ['-eo', 'pid=,ppid=,comm=,args='], native: false}];
  const deadline = now() + Math.max(windows ? 1 : 1000, Math.min(15_000, timeoutMs));
  let lastError = 'process query timed out';
  for (const [index, {file, args, native}] of probes.entries()) {
    // Reserve time for fallback and redistribute unused time after fast failures.
    const remaining = Math.floor(deadline - now());
    if (!(remaining > 0)) {
      lastError = 'process query timed out';
      break;
    }
    const timeout = Math.max(1, Math.floor(remaining / (probes.length - index)));
    try {
      const {stdout} = await run(file, args, {
        timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
        env: native ? {...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1'} : undefined,
      });
      const processes = windows ? parseWindowsProcesses(stdout, native) : parsePosixProcesses(stdout);
      if (now() > deadline) throw new Error('process query timed out');
      if (!processes.length || (windows && !processes.some(p => p.commandLine))) {
        throw new Error('Empty process observation');
      }
      return {checkedAt, processes, error: null};
    } catch (err) {
      // Avoid exposing command lines from JSON excerpts or the inline helper in execFile errors.
      if (err instanceof SyntaxError) lastError = 'invalid process JSON';
      else if (native) lastError = 'Win32 process query failed';
      else lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return {checkedAt, processes: [], error: `Failed to inspect external session processes: ${lastError}`};
}

function inferEnginesFromProcess(name: string, commandLine: string): Engine[] {
  const combined = `${name} ${commandLine}`.toLowerCase();
  const matched: Engine[] = [];
  if (/\bcodex(?:\.exe|\.cmd|\.js)?\b|\.codex|rollout-/.test(combined)) matched.push('codex');
  if (/\bclaude(?:\.exe|\.cmd|\.js)?\b|\.claude/.test(combined)) matched.push('claude');
  if (/\bgemini(?:\.exe|\.cmd|\.js)?\b|\.gemini/.test(combined)) matched.push('gemini');
  return matched;
}

function looksLikeSessionHolder(name: string, commandLine: string, engines: Engine[]): boolean {
  if (engines.length > 0) return true;
  const combined = `${name} ${commandLine}`.toLowerCase();
  return /emergency-run|--resume|\bresume\b|--session-id|\bsession[-_]?id\b|sessions[\\/]/.test(combined);
}

/**
 * Converts a raw OS process sample into a RunSnapshot containing only processes
 * outside the Cohavero manager's own process subtree (`managerPid`) that reference
 * an active native session UUID.
 */
export function buildExternalRunSnapshot(
  sample: ExternalProcessSample,
  managerPid: number = process.pid,
): RunSnapshot {
  if (sample.error) {
    return {
      processes: [],
      checkedAt: sample.checkedAt,
      error: sample.error,
    };
  }
  // Build manager process subtree so managed child agents / sidecar audits / probes are excluded.
  const managerSubtree = new Set<number>();
  if (Number.isSafeInteger(managerPid) && managerPid > 0) {
    managerSubtree.add(managerPid);
    let grew = true;
    while (grew) {
      grew = false;
      for (const proc of sample.processes) {
        if (!managerSubtree.has(proc.pid) && managerSubtree.has(proc.parentPid)) {
          managerSubtree.add(proc.pid);
          grew = true;
        }
      }
    }
  }

  const runProcesses: RunProcess[] = [];
  const seen = new Set<string>();
  for (const proc of sample.processes) {
    if (managerSubtree.has(proc.pid)) continue;
    const cmd = proc.commandLine || '';
    if (!cmd) continue;
    const uuids = cmd.match(UUID_GLOBAL_RE);
    if (!uuids || uuids.length === 0) continue;
    const engines = inferEnginesFromProcess(proc.name, cmd);
    if (!looksLikeSessionHolder(proc.name, cmd, engines)) continue;
    const targetEngines: Engine[] = engines.length > 0 ? engines : ['codex', 'claude', 'gemini'];
    for (const rawUuid of uuids) {
      const sessionId = rawUuid.toLowerCase();
      for (const engine of targetEngines) {
        const key = `${proc.pid}\0${engine}\0${sessionId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        runProcesses.push({
          pid: proc.pid,
          engine,
          runId: `external-pid-${proc.pid}`,
          sessionId,
          startedAt: sample.checkedAt,
          executable: proc.name || undefined,
        });
      }
    }
  }

  return {
    processes: runProcesses,
    checkedAt: sample.checkedAt,
    error: null,
  };
}
