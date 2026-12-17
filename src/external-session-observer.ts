/**
 * Live OS process observer for detecting external terminal RUN sessions
 * (e.g. `codex resume <uuid>`, `claude --resume <uuid>`, `gemini --resume <uuid>`,
 * or `Emergency-Run.ps1`) that are NOT managed child processes of this Cohavero manager.
 *
 * Fail-closed: if OS process inspection fails or times out, returns a RunSnapshot with
 * `error` set so destructive operations (session rotation, hygiene compression) keep
 * the original native file untouched rather than guessing the session is idle.
 */
import {execFile} from 'node:child_process';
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

function execFileAsync(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<{stdout: string; stderr: string}> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({stdout: String(stdout ?? ''), stderr: String(stderr ?? '')});
      },
    );
  });
}

function parseWindowsProcesses(rawStdout: string): ExternalProcessInfo[] {
  const trimmed = rawStdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const out: ExternalProcessInfo[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const pid = Number((row as any).ProcessId);
    const parentPid = Number((row as any).ParentProcessId ?? 0);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    out.push({
      pid,
      parentPid: Number.isSafeInteger(parentPid) && parentPid >= 0 ? parentPid : 0,
      name: String((row as any).Name ?? ''),
      commandLine: String((row as any).CommandLine ?? ''),
    });
  }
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

export async function observeExternalProcesses(options?: {
  timeoutMs?: number;
}): Promise<ExternalProcessSample> {
  const checkedAt = new Date().toISOString();
  const timeoutMs = Math.max(1000, Math.min(15_000, Number(options?.timeoutMs ?? 5000)));
  if (process.platform === 'win32') {
    const script =
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';
    const shells = ['powershell.exe', 'pwsh.exe'];
    let lastError = 'unknown process query failure';
    for (const shell of shells) {
      try {
        const {stdout} = await execFileAsync(
          shell,
          ['-NoProfile', '-NonInteractive', '-Command', script],
          timeoutMs,
        );
        return {checkedAt, processes: parseWindowsProcesses(stdout), error: null};
      } catch (err: any) {
        lastError = String(err?.message || err);
      }
    }
    return {
      checkedAt,
      processes: [],
      error: `Failed to inspect external session processes: ${lastError}`,
    };
  }

  try {
    const {stdout} = await execFileAsync('ps', ['-eo', 'pid=,ppid=,comm=,args='], timeoutMs);
    return {checkedAt, processes: parsePosixProcesses(stdout), error: null};
  } catch (err: any) {
    return {
      checkedAt,
      processes: [],
      error: `Failed to inspect external session processes: ${String(err?.message || err)}`,
    };
  }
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
