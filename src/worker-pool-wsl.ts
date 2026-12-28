import fs from 'node:fs';
import path from 'node:path';
import {spawn, type ChildProcess} from 'node:child_process';
import {killProcessTree} from './process-lifecycle.ts';
import {applyNonInteractiveGitEnv, type WorkerPoolConfig} from './config.ts';
import {assertNoReparseInChain} from './storage-routing.ts';
import type {WorkerEngineExecInput, WorkerEngineExecOutput} from './worker-pool-exec.ts';
import type {WorkerVerifyExecutionResult} from './worker-pool-git.ts';
import {DEFAULT_WSL_CODEX_PATH, isWslDistro, redactWorkerSecrets, type WorkerLiveTelemetry} from './worker-pool-schema.ts';
import {sanitizeTelemetryLabel} from './worker-stream-telemetry.ts';

// Keep the host, WSL job header and independent Linux validation on one policy.
const envKeyPattern = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const forbiddenEnvKeys = new Set([
  '__PROTO__', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PATH', 'WSLENV',
  'USER', 'LOGNAME', 'SHELL', 'LANG', 'PYTHONUTF8', 'PYTHONDONTWRITEBYTECODE', 'PYTHONPYCACHEPREFIX',
  'PYTHONIOENCODING', 'AW_TASK_PROXY_TOKEN', 'CODEX_HOME', 'CODEX_SQLITE_HOME', 'CLAUDE_CONFIG_DIR',
  'GEMINI_CLI_HOME', 'ANTIGRAVITY_CLI_HOME', 'GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE', 'NODE_OPTIONS',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'OPENSSL_CONF', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_SSH', 'GIT_CONFIG', 'GIT_DIR', 'GIT_WORK_TREE',
  'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_EXEC_PATH',
  'PYTHONHOME', 'PYTHONPATH', 'NODE_PATH', 'LD_AUDIT', 'BASH_ENV', 'ENV', 'COMSPEC', 'SYSTEMROOT',
  'WINDIR', 'PATHEXT', 'PSMODULEPATH', 'NPM_CONFIG_OFFLINE', 'NPM_CONFIG_AUDIT',
]);
const forbiddenEnvPrefixes = ['COHAVERO_', 'CLAUDE_CODE_', 'DYLD_', 'SSL_CERT_', 'GIT_CONFIG_'];

export function safeWorkerExtraEnv(extraEnv?: Record<string, string>): Record<string, string> {
  if (!extraEnv || typeof extraEnv !== 'object' || Array.isArray(extraEnv)) return {};
  return Object.fromEntries(Object.entries(extraEnv).filter(([key, value]) => {
    const upper = key.toUpperCase();
    return envKeyPattern.test(key) && typeof value === 'string' && !value.includes('\0') &&
      !forbiddenEnvKeys.has(upper) && !forbiddenEnvPrefixes.some(prefix => upper.startsWith(prefix));
  }));
}

export function assignWorkerEnv(env: NodeJS.ProcessEnv, values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    // On Windows spawn keeps only the first case variant in lexicographic order.
    if (process.platform === 'win32') {
      const upper = key.toUpperCase();
      for (const old of Object.keys(env)) if (old.toUpperCase() === upper) delete env[old];
    }
    env[key] = value;
  }
}

export function winPathToWslPath(value: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z]:[\\/]/.test(value) || /[\x00-\x1f\x7f:]/.test(value.slice(2))) {
    throw new Error('WSL requires a local absolute Windows path');
  }
  const parts = value.slice(3).split(/[\\/]+/).filter(Boolean);
  if (parts.some(p => p === '.' || p === '..')) throw new Error('WSL path must be canonical');
  return '/mnt/' + value[0].toLowerCase() + '/' + parts.join('/');
}

export function assertWslAllowed(pool: WorkerPoolConfig | undefined, distro: string, platform = process.platform) {
  if (platform !== 'win32' || !isWslDistro(distro) || !pool?.allowedWslDistros?.includes(distro)) {
    throw Object.assign(new Error('WSL requires Windows and an allowed distribution'), {
      status: 400, code: 'WORKER_REQUEST_INVALID',
    });
  }
}

// Kept independently executable so the permission and unlink order can be
// tested on development hosts without a registered WSL distribution.
export const wslCleanupScript = String.raw`
def cleanup(base):
    def restore(directory):
        try:
            if not stat.S_ISDIR(os.lstat(directory).st_mode): return False
            os.chmod(directory, 0o700)
            return True
        except FileNotFoundError:
            return False

    if not restore(base): raise RuntimeError('WSL run directory is unavailable')
    home = os.path.join(base, 'home')
    if restore(home):
        try: os.unlink(os.path.join(home, 'auth.json'))
        except (FileNotFoundError, IsADirectoryError): pass
    # Repair each real directory before descending into it. Never chmod a link.
    for parent, dirs, _ in os.walk(base, topdown=True, followlinks=False):
        dirs[:] = [name for name in dirs if restore(os.path.join(parent, name))]
    shutil.rmtree(base)
`;

export const wslCodexStreamScript = String.raw`
from collections import deque
from datetime import datetime, timezone

def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')

def emit(event, data):
    frame = json.dumps(dict(event=event, data=data), ensure_ascii=False)
    sys.stdout.buffer.write(frame.encode('utf-8', 'replace') + b'\n')
    sys.stdout.buffer.flush()

class CodexStream:
    tools = ('command_execution', 'tool_call', 'mcp_tool_call', 'file_change', 'web_search')
    max_tracked = 256

    def __init__(self, job):
        self.idle_sec = job.get('idle_ms', job['ms']) / 1000
        self.tool_idle_sec = max(self.idle_sec, job.get('tool_idle_ms', job['ms']) / 1000)
        self.last_activity = time.monotonic()
        self.last_at = timestamp()
        self.last_sent = None
        self.open_tools = {}
        self.seen_items = {}
        self.completed_items = {}
        self.turn_tokens = 0
        self.streaming = False
        self.seq = self.steps = self.tool_calls = 0
        self.tokens = self.last_tool = None
        self.phase = 'starting'
        self.final_text = self.last_agent_text = ''
        self.activity_lines = deque()
        self.log_size = 0
        self.plain = bytearray()
        self.pending = bytearray()
        self.skipping = False

    def snapshot(self):
        return dict(phase=self.phase, lastActivityAt=self.last_at, activitySeq=self.seq, steps=self.steps,
                    toolCalls=self.tool_calls, openTools=len(self.open_tools), lastTool=self.last_tool, tokens=self.tokens)

    def receipt(self, output):
        log = '\n'.join(self.activity_lines)
        plain = self.plain.decode('utf-8', 'replace')
        return dict(streaming=self.streaming, telemetry=self.snapshot(), activity_log=log,
                    stdout=log if self.streaming else ('' if plain.lstrip().startswith('{') else plain),
                    output=output.strip() or self.final_text or self.last_agent_text)

    def remaining(self, now, max_deadline):
        if now >= max_deadline: return 0, 'wall_clock'
        wait = min(0.2, max_deadline - now)
        if self.idle_sec > 0:
            limit = self.tool_idle_sec if self.open_tools else self.idle_sec
            idle_left = limit - (now - self.last_activity)
            if idle_left <= 0: return 0, 'tool_idle' if self.open_tools else 'idle'
            wait = min(wait, idle_left)
        return wait, None

    def feed(self, chunk):
        if not self.streaming and len(self.plain) < 65536:
            self.plain.extend(chunk[:65536-len(self.plain)])
        parts = chunk.split(b'\n')
        for index, part in enumerate(parts):
            if len(self.pending) + len(part) > 8388608: self.skipping = True
            if not self.skipping: self.pending.extend(part)
            if index < len(parts) - 1: self.flush()

    def remember(self, entries, key):
        if key in entries: return False
        entries[key] = None
        if len(entries) > self.max_tracked: entries.pop(next(iter(entries)))
        return True

    def log_only(self, kind, at):
        line = at + ' ' + kind
        self.activity_lines.append(line)
        self.log_size += len(line) + 1
        while self.log_size > 65536: self.log_size -= len(self.activity_lines.popleft()) + 1

    def flush(self):
        raw = self.pending
        self.pending = bytearray()
        if self.skipping:
            self.skipping = False
            return
        if not raw.strip(): return
        try:
            event = json.loads(raw)
        except (ValueError, RecursionError):
            return
        if not isinstance(event, dict): return
        kind = event.get('type')
        if not isinstance(kind, str): return
        self.streaming = True
        self.plain.clear()
        item = event.get('item')
        if not isinstance(item, dict): item = {}
        key, action = item.get('id'), item.get('type')
        key = key[:128] if isinstance(key, str) and key else None
        before = self.phase, self.last_tool, len(self.open_tools)
        # Only fixed event and tool types may leave the supervisor as telemetry.
        if kind in ('thread.started', 'turn.started'):
            self.turn_tokens = 0
            self.phase = 'thinking'
        elif kind == 'item.started':
            if key is None or key in self.completed_items: return
            if action in self.tools:
                if not self.remember(self.open_tools, key): return
                self.tool_calls += 1
                self.phase, self.last_tool = 'tool', action
                kind += ' ' + action
            elif not self.remember(self.seen_items, key): return
        elif kind == 'item.completed':
            if key is not None and not self.remember(self.completed_items, key): return
            self.open_tools.pop(key, None)
            self.steps += 1
            self.phase = 'tool' if self.open_tools else 'thinking'
            if action in self.tools or action in ('agent_message', 'reasoning'): kind += ' ' + action
            if type(item.get('exit_code')) is int: kind += ' exit=%d' % item['exit_code']
            text = item.get('text')
            if action == 'agent_message' and isinstance(text, str) and text:
                self.last_agent_text = text[:1048576]
                if item.get('phase') == 'final_answer': self.final_text = self.last_agent_text
                if not self.open_tools: self.phase = 'responding'
            if action == 'reasoning': self.phase = 'thinking'
        elif kind == 'turn.completed':
            usage = event.get('usage')
            increased = False
            if isinstance(usage, dict):
                counts = [usage.get(k) for k in ('input_tokens', 'output_tokens', 'total_tokens')]
                counts = [n if type(n) is int and 0 <= n <= 9007199254740991 else None for n in counts]
                used = counts[2] if counts[:2] == [None, None] else sum(n or 0 for n in counts[:2])
                if used is not None and used >= self.turn_tokens:
                    increased = used > self.turn_tokens
                    self.tokens = (self.tokens or 0) + used - self.turn_tokens
                    self.turn_tokens = used
            if not increased and self.phase == 'responding' and not self.open_tools: return
            self.open_tools.clear()
            self.phase = 'responding'
        elif kind in ('error', 'turn.failed'):
            self.log_only(kind, timestamp())
            return
        else: return
        self.seq += 1
        self.last_activity = time.monotonic()
        self.last_at = timestamp()
        self.log_only(kind, self.last_at)
        if (self.last_sent is None or before != (self.phase, self.last_tool, len(self.open_tools))
                or self.last_activity - self.last_sent >= 1):
            emit('telemetry', self.snapshot())
            self.last_sent = self.last_activity

    def watch(self, p, max_deadline):
        fd = p.stdout.fileno()
        os.set_blocking(fd, False)
        eof = False
        while not cancelled and p.poll() is None:
            wait, expired = self.remaining(time.monotonic(), max_deadline)
            if expired: return expired
            ready = select.select([0] if eof else [p.stdout, 0], [], [], wait)[0]
            if 0 in ready: break
            if p.stdout in ready:
                try: chunk = os.read(fd, 65536)
                except BlockingIOError: continue
                if not chunk: eof = True
                else: self.feed(chunk)
        return None

    def drain(self, stdout):
        # The child may have exited before the last read or without a newline.
        with stdout:
            while True:
                try: chunk = os.read(stdout.fileno(), 65536)
                except BlockingIOError: break
                if not chunk: break
                self.feed(chunk)
        self.flush()
`;

export const wslWorkerEnvScript = String.raw`
import re

def worker_env(job, home, tmp, sqlite, user):
    pycache = tmp + '/pycache'
    os.mkdir(pycache, 0o700)
    env = {}
    extra = job.get('extra_env')
    if isinstance(extra, dict):
        forbidden = set(${JSON.stringify([...forbiddenEnvKeys])})
        prefixes = tuple(${JSON.stringify(forbiddenEnvPrefixes)})
        for k, v in extra.items():
            if (isinstance(k, str) and re.fullmatch(r'${envKeyPattern.source}', k)
                    and isinstance(v, str) and '\x00' not in v
                    and k.upper() not in forbidden and not k.upper().startswith(prefixes)):
                env[k] = v
    env.update(HOME=home, USER=user, LOGNAME=user, SHELL='/bin/bash', TMPDIR=tmp, TEMP=tmp, TMP=tmp,
               PATH='/usr/local/bin:/usr/bin:/bin', LANG='C.UTF-8', PYTHONUTF8='1',
               PYTHONDONTWRITEBYTECODE='1', PYTHONPYCACHEPREFIX=pycache,
               GIT_TERMINAL_PROMPT='0', GCM_INTERACTIVE='never')
    if 'command' in job:
        env['COHAVERO_REPORT_PATH'] = os.path.dirname(tmp) + '/metrics.json'
    else:
        env.update(CODEX_HOME=home, CODEX_SQLITE_HOME=sqlite)
    git_env = job.get('git_env')
    if isinstance(git_env, dict):
        for k in ('GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE'):
            v = git_env.get(k)
            if isinstance(v, str) and v.strip():
                env[k] = v
    return env
`;

// A fixed Linux supervisor owns the private directory and the process group.
// No job data in shell arguments. EOF on the control pipe also covers manager exit.
const supervisor = String.raw`
import ctypes, json, os, pwd, select, shutil, signal, stat, subprocess, sys, tempfile, time
from contextlib import nullcontext
os.umask(0o077)
cancelled = False
def cancel(*unused):
    global cancelled
    cancelled = True
for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
    signal.signal(sig, cancel)
pipe = sys.stdin.buffer
job = json.loads(pipe.readline())
verify = 'command' in job
base = '/tmp/cohavero-' + ('verify-' if verify else 'codex-') + job['id']
home, tmp, sqlite = [base + '/' + n for n in ('home','tmp','sqlite')]
deadline = time.monotonic() + job['ms'] / 1000
children = '/proc/self/task/%d/children' % os.getpid()
# Adopt detached grandchildren as well as terminating the session we started.
prctl = ctypes.CDLL(None).prctl
prctl.argtypes = [ctypes.c_int] + [ctypes.c_ulong] * 4
prctl.restype = ctypes.c_int
if prctl(36, 1, 0, 0, 0):
    sys.exit(1)

def reaped(p):
    if p.poll() is None: return False
    while True:
        try:
            if not os.waitpid(-1, os.WNOHANG)[0]: return False
        except ChildProcessError:
            return True

def stop(p):
    if reaped(p): return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try: os.killpg(p.pid, sig)
        except ProcessLookupError: pass
        until = time.monotonic() + (0.6 if sig == signal.SIGTERM else 2)
        while time.monotonic() < until:
            if reaped(p): return
            with open(children) as f:
                for pid in f.read().split():
                    try: os.kill(int(pid), sig)
                    except ProcessLookupError: pass
            time.sleep(0.03)
    raise RuntimeError('WSL children did not exit')

${wslCleanupScript}
${wslCodexStreamScript}
${wslWorkerEnvScript}

def read_output(out):
    try:
        fd = os.open(out, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return ''
    with os.fdopen(fd, 'rb') as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise RuntimeError('Expected a regular Codex output file with one link')
        return f.read(1048576).decode('utf-8', 'replace')

def read_checks_report(report_path):
    try:
        fd = os.open(report_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                return dict(checks_report_error='Expected a regular report file without hard links')
            with os.fdopen(fd, 'rb', closefd=False) as report:
                data = report.read(256 * 1024 + 1)
            if len(data) > 256 * 1024:
                return dict(checks_report_error='Report exceeds the byte limit')
            return dict(checks_report_raw=data.decode('utf-8'))
        finally:
            os.close(fd)
    except FileNotFoundError:
        return {}
    except UnicodeDecodeError:
        return dict(checks_report_error='Invalid report JSON')
    except OSError:
        return dict(checks_report_error='Cannot read report file')

def run():
    for d in (home,tmp,sqlite): os.mkdir(d,0o700)
    user = pwd.getpwuid(os.getuid()).pw_name
    env = worker_env(job, home, tmp, sqlite, user)
    out = base + '/result'
    if verify:
        args = ['/bin/bash','-lc',job['command']]
    else:
        with os.fdopen(os.open(home+'/auth.json', os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o400),'wb') as f:
            if f.write(pipe.read(job['size'])) != job['size']: raise EOFError()
        args = [job['bin'],'exec','--json','--ephemeral','--ignore-user-config','--ignore-rules',
                '--sandbox',job['sandbox'],'--skip-git-repo-check','--color','never',
                '-C',job['cwd'],'--model',job['model']]
        if job['effort']: args += ['-c','model_reasoning_effort='+json.dumps(job['effort'])]
        args += ['-c','mcp_servers={}','-c','approval_policy="never"','-o',out,'-']
    output_sink = tempfile.TemporaryFile(dir=base) if verify else nullcontext(subprocess.PIPE)
    with output_sink as stdout, tempfile.TemporaryFile(dir=base) as inp, tempfile.TemporaryFile(dir=base) as stderr:
        if not verify:
            inp.write(job['prompt'].encode())
            inp.seek(0)
        timeout_kind = None
        stream = None if verify else CodexStream(job)
        if cancelled or select.select([0],[],[],0)[0]: return dict(code=None,timeout=False)
        p = subprocess.Popen(args, cwd=job['cwd'], env=env, stdin=inp, stdout=stdout,
                             stderr=stderr, start_new_session=True)
        try:
            if verify:
                while p.poll() is None:
                    if cancelled or select.select([0],[],[],0.1)[0]: break
                    if time.monotonic() >= deadline:
                        timeout_kind = 'wall_clock'
                        break
            else:
                timeout_kind = stream.watch(p, deadline)
        finally:
            stop(p)
        result = dict(code=p.returncode,timeout=timeout_kind is not None,timeout_kind=timeout_kind)
        # Keep room in the transcript for the last diagnostic, even on timeout.
        limit = 65536
        stderr.seek(max(0, os.fstat(stderr.fileno()).st_size - limit))
        result['stderr'] = stderr.read(limit).decode('utf-8', 'replace')
        if verify:
            result.update(read_checks_report(base + '/metrics.json'))
            stdout.seek(0)
            result['stdout'] = stdout.read(limit).decode('utf-8', 'replace')
        else:
            stream.drain(p.stdout)
            result.update(stream.receipt(read_output(out)))
        return result

os.mkdir(base,0o700)
try:
    result = run()
finally:
    cleanup(base)
emit('receipt', result)
`;

type Launch = Pick<WorkerEngineExecInput, 'workerId' | 'cwd' | 'timeoutMs' | 'signal' | 'onChild' | 'onTelemetry' | 'extraEnv'>;
type Launcher = (file: string, args: string[], options: {env: NodeJS.ProcessEnv; windowsHide: boolean}) => ChildProcess;
const bootstrap = "import base64;exec(base64.b64decode('" + Buffer.from(supervisor).toString('base64') + "'))";

function checkId(id: string) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new Error('Invalid WSL worker ID');
}

function redactWslText(text: string) {
  // A diagnostic can include quoted authentication fields without a Bearer prefix.
  return redactWorkerSecrets(text.replace(
    /("(?:access_token|refresh_token|id_token|openai_api_key)"\s*:\s*")[^"\r\n]*/gi, '$1[REDACTED]',
  ));
}

function readTelemetry(value: unknown): WorkerLiveTelemetry | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  const {phase, lastActivityAt, lastTool} = data;
  if (phase !== 'starting' && phase !== 'thinking' && phase !== 'tool' && phase !== 'responding') return null;
  if (typeof lastActivityAt !== 'string' || !Number.isFinite(Date.parse(lastActivityAt))) return null;
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
  return {
    phase, lastActivityAt: new Date(lastActivityAt).toISOString(),
    activitySeq: count(data.activitySeq) ?? 0, steps: count(data.steps) ?? 0,
    openTools: count(data.openTools) ?? 0, toolCalls: count(data.toolCalls) ?? 0,
    lastTool: typeof lastTool === 'string' ? sanitizeTelemetryLabel(redactWslText(lastTool)) : null,
    tokens: count(data.tokens),
  };
}

interface WslReceipt {
  code: number | null;
  timeout?: boolean;
  timeout_kind?: string;
  stdout?: string;
  stderr?: string;
  output?: string;
  streaming?: boolean;
  activity_log?: string;
  telemetry?: unknown;
  checks_report_raw?: string;
  checks_report_error?: string;
}

type LaunchResult = WorkerEngineExecOutput & Pick<WorkerVerifyExecutionResult, 'checksReportRaw' | 'checksReportReadError'>;

async function launch(input: Launch, distro: string, job: object, auth?: Buffer,
                      start: Launcher = spawn): Promise<LaunchResult> {
  const args = ['-d', distro, '--', '/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin',
    'LANG=C.UTF-8', 'PYTHONUTF8=1', '/usr/bin/python3', '-I', '-X', 'utf8', '-c', bootstrap];
  const header = JSON.stringify({id: input.workerId, cwd: winPathToWslPath(input.cwd),
    ms: input.timeoutMs, size: auth?.length, ...job,
    extra_env: input.extraEnv && safeWorkerExtraEnv(input.extraEnv)}) + '\n';
  const env: NodeJS.ProcessEnv = {WSLENV: ''};
  for (const key of ['SystemRoot', 'USERPROFILE', 'LOCALAPPDATA', 'PATH']) env[key] = process.env[key];
  const result: LaunchResult = {
    rawOutput: '', stdout: '', stderr: '', exitCode: null, exitSignal: null, timedOut: false, aborted: input.signal.aborted,
  };
  if (result.aborted) return result;
  const child = start('wsl.exe', args, {env, windowsHide: true});
  const maxFrame = 7 * 1024 * 1024;
  let pending = '';
  let response = '';
  let wrapped: WslReceipt | undefined;
  const consume = (line: string) => {
    if (!line.trim()) return;
    let frame;
    try { frame = JSON.parse(line); } catch { /* Legacy JSON can span lines. */ }
    if (frame?.event === 'telemetry') {
      const telemetry = readTelemetry(frame.data);
      if (telemetry) {
        result.telemetry = telemetry;
        input.onTelemetry?.(telemetry);
      }
    } else if (frame?.event === 'receipt') {
      wrapped = frame.data;
    } else if (response.length < maxFrame) {
      response += line + '\n';
    }
  };
  let diagnostics = Buffer.alloc(0);
  let watchdog: NodeJS.Timeout | undefined;
  const cancel = () => {
    // Let Linux finish group teardown and credential removal before releasing the slot.
    if (watchdog) return;
    child.stdin?.end();
    watchdog = setTimeout(() => { void killProcessTree(child); }, 15_000);
    watchdog.unref?.();
  };
  const timer = setTimeout(() => { result.timedOut = true; cancel(); }, input.timeoutMs + (auth ? 15_000 : 0));
  input.signal.addEventListener('abort', cancel, {once: true});
  try {
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('error', () => reject(new Error('Cannot start the WSL launcher')));
      child.once('close', resolve);
    });
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = chunk.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (pending.length < maxFrame) pending += lines[i];
        if (i < lines.length - 1) {
          consume(pending);
          pending = '';
        }
      }
    });
    child.stderr?.on('data', chunk => {
      diagnostics = Buffer.concat([diagnostics, Buffer.from(chunk)]).subarray(-4096);
    });
    child.stdin?.on('error', () => { /* Close without a receipt fails below. */ });
    child.stdin?.write(header);
    if (auth) child.stdin?.write(auth, () => { auth.fill(0); });
    try {
      input.onChild(child);
    } catch (error) {
      cancel();
      await closed;
      throw error;
    }
    if (input.signal.aborted) cancel();
    const code = await closed;
    consume(pending);
    result.aborted = input.signal.aborted;
    if (code !== 0 || (!wrapped && !response.trim())) {
      // wsl.exe can report launcher errors in UTF-16LE. Python uses UTF-8.
      const encoding = diagnostics.includes(0) ? 'utf16le' : 'utf8';
      // Some WSL versions put their error code on stdout. Never echo the job receipt.
      const launcherCode = response.slice(0, 4096).replace(/\0/g, '').match(/\bWsl\/[\w/.-]{1,160}/i)?.[0];
      const detail = redactWslText(diagnostics.toString(encoding).replace(/\0/g, '')).trim().slice(-500) || launcherCode;
      throw new Error('WSL supervisor failed or cleanup was not confirmed' + (detail ? ': ' + detail : ''));
    }
    let receipt: WslReceipt;
    try { receipt = wrapped ?? JSON.parse(response); } catch { throw new Error('Invalid WSL supervisor receipt'); }
    if (!receipt || (receipt.code !== null && !Number.isInteger(receipt.code))) {
      throw new Error('Invalid WSL supervisor receipt');
    }
    result.timedOut ||= receipt.timeout === true;
    if (auth) {
      const kind = receipt.timeout_kind;
      result.timeoutKind = !result.timedOut ? null : kind === 'idle' || kind === 'tool_idle' ? kind : 'wall_clock';
      result.telemetry = readTelemetry(receipt.telemetry) ?? result.telemetry ?? null;
      result.activityLog = redactWslText(receipt.activity_log ?? '');
      result.streaming = receipt.streaming === true;
    } else {
      if (typeof receipt.checks_report_raw === 'string') result.checksReportRaw = receipt.checks_report_raw;
      if (typeof receipt.checks_report_error === 'string') result.checksReportReadError = receipt.checks_report_error;
    }
    result.exitCode = Number.isInteger(receipt.code) ? receipt.code : null;
    result.stdout = redactWslText(receipt.stdout ?? '');
    result.stderr = redactWslText(receipt.stderr ?? '');
    result.rawOutput = redactWslText(receipt.output ?? '').trim();
    if (!result.rawOutput && !result.streaming) result.rawOutput = result.stdout.trim();
    return result;
  } finally {
    clearTimeout(timer);
    clearTimeout(watchdog);
    input.signal.removeEventListener('abort', cancel);
    input.onChild(null);
  }
}

export async function runWslWorker(input: WorkerEngineExecInput, pool?: WorkerPoolConfig, start?: Launcher): Promise<WorkerEngineExecOutput> {
  const distro = input.wslDistro!;
  assertWslAllowed(pool, distro, start ? 'win32' : process.platform);
  checkId(input.workerId);
  if (input.engine !== 'codex' || input.profile.engine !== 'codex') throw new Error('WSL workers require Codex');
  const file = path.join(input.profile.path, 'auth.json');
  assertNoReparseInChain(file);
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 1024 * 1024) {
    throw new Error('Expected a regular Codex authentication file');
  }
  const auth = fs.readFileSync(file);
  try {
    if (auth.length < 1 || auth.length > 1024 * 1024) {
      throw new Error('Unexpected Codex authentication file size');
    }
    return await launch(input, distro, {
      bin: pool?.wslCodexPath ?? DEFAULT_WSL_CODEX_PATH, prompt: input.prompt.replace(/\r\n?/g, '\n'),
      idle_ms: input.idleTimeoutMs, tool_idle_ms: input.toolIdleTimeoutMs,
      model: input.model, effort: input.effort, sandbox: input.workspaceMode === 'worktree' ? 'workspace-write' : 'read-only',
    }, auth, start);
  } finally {
    auth.fill(0);
  }
}

export async function runWslVerify(
    input: Launch & {wslDistro: string; command: string; gitEnv?: {GIT_TERMINAL_PROMPT?: string; GCM_INTERACTIVE?: string}},
    pool?: WorkerPoolConfig, start?: Launcher): Promise<WorkerVerifyExecutionResult> {
  assertWslAllowed(pool, input.wslDistro, start ? 'win32' : process.platform);
  checkId(input.workerId);
  const normalizedGit = applyNonInteractiveGitEnv({...input.gitEnv}, {preserveExisting: true});
  const gitEnv = {
    GIT_TERMINAL_PROMPT: normalizedGit.GIT_TERMINAL_PROMPT!,
    GCM_INTERACTIVE: normalizedGit.GCM_INTERACTIVE!,
  };
  const before = Date.now();
  const {rawOutput, ...result} = await launch(
    input,
    input.wslDistro,
    {command: input.command.replace(/\r/g, ''), git_env: gitEnv},
    undefined,
    start,
  );
  return {...result, command: input.command, durationMs: Date.now() - before};
}
