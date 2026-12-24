import fs from 'node:fs';
import path from 'node:path';
import {spawn, type ChildProcess} from 'node:child_process';
import type {WorkerPoolConfig} from './config.ts';
import {assertNoReparseInChain} from './storage-routing.ts';
import type {WorkerEngineExecInput, WorkerEngineExecOutput} from './worker-pool-exec.ts';
import {DEFAULT_WSL_CODEX_PATH, isWslDistro, redactWorkerSecrets, type WorkerVerifyResult} from './worker-pool-schema.ts';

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

// A fixed Linux supervisor owns the private directory and the process group.
// No job data in shell arguments. EOF on the control pipe also covers manager exit.
const supervisor = String.raw`
import ctypes, json, os, pwd, select, shutil, signal, subprocess, sys, tempfile, time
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
if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0):
    sys.exit(1)

def stop(p):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try: os.killpg(p.pid, sig)
        except ProcessLookupError: pass
        until = time.monotonic() + (0.6 if sig == signal.SIGTERM else 2)
        while time.monotonic() < until:
            p.poll()
            if p.returncode is not None:
                while True:
                    try:
                        if not os.waitpid(-1, os.WNOHANG)[0]: break
                    except ChildProcessError: return
            with open(children) as f:
                for pid in f.read().split():
                    try: os.kill(int(pid), sig)
                    except ProcessLookupError: pass
            time.sleep(0.03)
    raise RuntimeError('WSL children did not exit')

def run():
    for d in (home,tmp,sqlite): os.mkdir(d,0o700)
    user = pwd.getpwuid(os.getuid()).pw_name
    env = dict(os.environ, HOME=home, USER=user, LOGNAME=user, SHELL='/bin/bash', TMPDIR=tmp, TEMP=tmp, TMP=tmp)
    out = base + '/result'
    if verify:
        args = ['/bin/bash','-lc',job['command']]
    else:
        env.update(CODEX_HOME=home, CODEX_SQLITE_HOME=sqlite)
        with os.fdopen(os.open(home+'/auth.json', os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o400),'wb') as f:
            if f.write(pipe.read(job['size'])) != job['size']: raise EOFError()
        args = [job['bin'],'exec','--ephemeral','--ignore-user-config','--ignore-rules',
                '--sandbox',job['sandbox'],'--skip-git-repo-check','--color','never',
                '-C',job['cwd'],'--model',job['model']]
        if job['effort']: args += ['-c','model_reasoning_effort='+json.dumps(job['effort'])]
        args += ['-c','mcp_servers={}','-c','approval_policy="never"','-o',out,'-']
    with tempfile.TemporaryFile(dir=base) as inp, tempfile.TemporaryFile(dir=base) as stdout, tempfile.TemporaryFile(dir=base) as stderr:
        if not verify:
            inp.write(job['prompt'].encode())
            inp.seek(0)
        timeout = False
        if cancelled or select.select([0],[],[],0)[0]: return dict(code=None,timeout=False)
        p = subprocess.Popen(args, cwd=job['cwd'], env=env, stdin=inp, stdout=stdout, stderr=stderr, start_new_session=True)
        try:
            while p.poll() is None:
                if cancelled or select.select([0],[],[],0.1)[0]: break
                if time.monotonic() >= deadline:
                    timeout = True
                    break
        finally:
            stop(p)
        result = dict(code=p.returncode,timeout=timeout)
        if verify:
            for name, stream in [('stdout',stdout),('stderr',stderr)]:
                stream.seek(0)
                result[name] = stream.read(65536).decode('utf8','replace')
        elif p.returncode == 0:
            with os.fdopen(os.open(out, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as f:
                result['output'] = f.read(1048576).decode('utf8','replace')
        return result

os.mkdir(base,0o700)
try:
    result = run()
finally:
    shutil.rmtree(base)
print(json.dumps(result,ensure_ascii=False))
`;

type Launch = Pick<WorkerEngineExecInput, 'workerId' | 'cwd' | 'timeoutMs' | 'signal' | 'onChild'>;
type Launcher = (file: string, args: string[], options: {env: NodeJS.ProcessEnv; windowsHide: boolean}) => ChildProcess;
const bootstrap = "import base64;exec(base64.b64decode('" + Buffer.from(supervisor).toString('base64') + "'))";

function checkId(id: string) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new Error('Invalid WSL worker ID');
}

async function launch(input: Launch, distro: string, job: object, auth?: Buffer,
                      start: Launcher = spawn): Promise<WorkerEngineExecOutput> {
  const args = ['-d', distro, '--', '/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin',
    'LANG=C.UTF-8', '/usr/bin/python3', '-I', '-c', bootstrap];
  const header = JSON.stringify({id: input.workerId, cwd: winPathToWslPath(input.cwd),
    ms: input.timeoutMs, size: auth?.length, ...job}) + '\n';
  const env: NodeJS.ProcessEnv = {WSLENV: ''};
  for (const key of ['SystemRoot', 'USERPROFILE', 'LOCALAPPDATA', 'PATH']) env[key] = process.env[key];
  const result: WorkerEngineExecOutput = {
    rawOutput: '', stdout: '', stderr: '', exitCode: null, exitSignal: null, timedOut: false, aborted: input.signal.aborted,
  };
  if (result.aborted) return result;
  const child = start('wsl.exe', args, {env, windowsHide: true});
  let response = '';
  let watchdog: NodeJS.Timeout | undefined;
  const cancel = () => {
    // Let Linux finish group teardown and credential removal before releasing the slot.
    if (watchdog) return;
    child.stdin?.end();
    watchdog = setTimeout(() => child.kill(), 15_000);
  };
  const timer = setTimeout(() => { result.timedOut = true; cancel(); }, input.timeoutMs);
  input.signal.addEventListener('abort', cancel, {once: true});
  try {
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('error', () => reject(new Error('Cannot start the WSL launcher')));
      child.once('close', resolve);
    });
    child.stdout?.setEncoding('utf8').on('data', chunk => {
      if (response.length < 7 * 1024 * 1024) response += chunk;
    });
    child.stderr?.resume();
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
    result.aborted = input.signal.aborted;
    if (code !== 0 || !response.trim()) throw new Error('WSL supervisor failed or cleanup was not confirmed');
    let receipt;
    try { receipt = JSON.parse(response); } catch { throw new Error('Invalid WSL supervisor receipt'); }
    result.timedOut ||= receipt.timeout === true;
    result.exitCode = Number.isInteger(receipt.code) ? receipt.code : null;
    result.rawOutput = receipt.output ?? '';
    result.stdout = redactWorkerSecrets(receipt.stdout ?? '');
    result.stderr = redactWorkerSecrets(receipt.stderr ?? '');
    return result;
  } finally {
    clearTimeout(timer);
    clearTimeout(watchdog);
    input.signal.removeEventListener('abort', cancel);
    input.onChild(null);
  }
}

export async function runWslWorker(input: WorkerEngineExecInput, pool?: WorkerPoolConfig, start?: Launcher) {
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
    return await launch(input, distro, {
      bin: pool?.wslCodexPath ?? DEFAULT_WSL_CODEX_PATH, prompt: input.prompt.replace(/\r\n?/g, '\n'),
      model: input.model, effort: input.effort, sandbox: input.workspaceMode === 'worktree' ? 'workspace-write' : 'read-only',
    }, auth, start);
  } finally {
    auth.fill(0);
  }
}

export async function runWslVerify(input: Launch & {wslDistro: string; command: string},
    pool?: WorkerPoolConfig, start?: Launcher): Promise<WorkerVerifyResult> {
  assertWslAllowed(pool, input.wslDistro, start ? 'win32' : process.platform);
  checkId(input.workerId);
  const before = Date.now();
  const {rawOutput, ...result} = await launch(input, input.wslDistro, {command: input.command.replace(/\r/g, '')}, undefined, start);
  return {...result, command: input.command, durationMs: Date.now() - before};
}
