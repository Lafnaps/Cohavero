import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {randomUUID} from 'node:crypto';
import childProcess, {spawn, type ChildProcess} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {
  NON_INTERACTIVE_GIT_ENV,
  applyNonInteractiveGitEnv,
  childEnv,
  laneChildEnv,
  type Config,
} from '../src/config.ts';
import {
  WIN32_TREE_KILL_PY,
  drainOutstandingProcessTreeKills,
  guardPostExitPipeClose,
  killProcessTree,
  registerChildIdentity,
  registerPendingChildIdentity,
  scheduleGracefulProcessTreeKill,
} from '../src/process-lifecycle.ts';
import {buildIsolatedWorkerEnv} from '../src/worker-pool-exec.ts';
import {killWorkerProcessTree, runWorkerVerifyCommand} from '../src/worker-pool-git.ts';
import {runWslVerify, runWslWorker} from '../src/worker-pool-wsl.ts';
import {SidecarAuditService, runCliProcess, sanitizedAuditEnv} from '../src/sidecar-audit.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {GeminiAgent} from '../src/gemini.ts';
import {CodexAgent} from '../src/codex.ts';
import {ClaudeAgent} from '../src/claude-sdk.ts';
import {GeminiCliCatalogReader} from '../src/gemini-cli-catalog.ts';
import type {Conversation, Message, Profile} from '../src/types.ts';
import type {Query} from '@anthropic-ai/claude-agent-sdk';

const geminiFixture = JSON.parse(
  fs.readFileSync(new URL('./fixtures/gemini-acp-1.5.9.json', import.meta.url), 'utf8'),
);

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code !== 'ESRCH';
  }
}

async function waitForFileContent(filePath: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (content) return content;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file content: ${filePath}`);
}

async function waitForPidDead(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5}));
  return dir;
}

test('G190-01: non-interactive Git env defaults apply across childEnv, laneChildEnv, worker env, and audit env', (t) => {
  const savedKeys = [
    'GIT_TERMINAL_PROMPT',
    'GCM_INTERACTIVE',
    'git_terminal_prompt',
    'gcm_interactive',
    'AW_TASK_PROXY_TOKEN',
    'COHAVERO_INTERNAL_TEST',
  ];
  const saved = new Map<string, string | undefined>();
  for (const key of savedKeys) saved.set(key, process.env[key]);
  t.after(() => {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // Even if the host process has interactive values set, child factories force non-interactive defaults.
  process.env.GIT_TERMINAL_PROMPT = '1';
  process.env.GCM_INTERACTIVE = 'auto';
  process.env.AW_TASK_PROXY_TOKEN = 'secret-token';
  process.env.COHAVERO_INTERNAL_TEST = '1';

  const cfg = {cache: os.tmpdir(), engineUpdatesManaged: false} as Config;

  const base = childEnv(cfg, '/tmp/profile', 'codex');
  assert.equal(base.GIT_TERMINAL_PROMPT, NON_INTERACTIVE_GIT_ENV.GIT_TERMINAL_PROMPT);
  assert.equal(base.GCM_INTERACTIVE, NON_INTERACTIVE_GIT_ENV.GCM_INTERACTIVE);

  const laneDefault = laneChildEnv(cfg, '/tmp/profile', 'gemini');
  assert.equal(laneDefault.GIT_TERMINAL_PROMPT, '0');
  assert.equal(laneDefault.GCM_INTERACTIVE, 'never');

  // Empty string overrides in laneEnv must not erase safe defaults.
  const laneBlank = laneChildEnv(cfg, '/tmp/profile', 'gemini', {
    GIT_TERMINAL_PROMPT: '',
    GCM_INTERACTIVE: '',
  });
  assert.equal(laneBlank.GIT_TERMINAL_PROMPT, '0');
  assert.equal(laneBlank.GCM_INTERACTIVE, 'never');

  // Explicit non-empty overrides in laneEnv remain supported.
  const laneExplicit = laneChildEnv(cfg, '/tmp/profile', 'codex', {
    GIT_TERMINAL_PROMPT: '1',
    GCM_INTERACTIVE: 'always',
  });
  assert.equal(laneExplicit.GIT_TERMINAL_PROMPT, '1');
  assert.equal(laneExplicit.GCM_INTERACTIVE, 'always');

  if (process.platform === 'win32') {
    const laneLower = laneChildEnv(cfg, '/tmp/profile', 'codex', {
      gcm_interactive: 'always',
    });
    const gcmKeys = Object.keys(laneLower).filter((k) => k.toLowerCase() === 'gcm_interactive');
    assert.deepEqual(gcmKeys, ['gcm_interactive']);
    assert.equal(laneLower.gcm_interactive, 'always');
  }

  for (const engine of ['codex', 'claude', 'gemini'] as const) {
    const workerEnv = buildIsolatedWorkerEnv({
      engine,
      profilePath: '/tmp/profile',
      tempDir: '/tmp/worker-temp',
      sqliteHome: '/tmp/worker-sqlite',
    });
    assert.equal(workerEnv.GIT_TERMINAL_PROMPT, '0');
    assert.equal(workerEnv.GCM_INTERACTIVE, 'never');
    assert.equal(workerEnv.AW_TASK_PROXY_TOKEN, undefined);
  }

  const auditEnv = sanitizedAuditEnv(cfg, '/tmp/profile', 'codex');
  assert.equal(auditEnv.GIT_TERMINAL_PROMPT, '0');
  assert.equal(auditEnv.GCM_INTERACTIVE, 'never');
  assert.equal(auditEnv.AW_TASK_PROXY_TOKEN, undefined);
  assert.equal(auditEnv.COHAVERO_INTERNAL_TEST, undefined);

  // Case-variant normalization and preserveExisting behavior.
  const forced: NodeJS.ProcessEnv = {git_terminal_prompt: '1', gcm_interactive: 'always'};
  applyNonInteractiveGitEnv(forced);
  assert.equal(forced.GIT_TERMINAL_PROMPT, '0');
  assert.equal(forced.GCM_INTERACTIVE, 'never');
  assert.equal('git_terminal_prompt' in forced, false);
  assert.equal('gcm_interactive' in forced, false);

  const preserved: NodeJS.ProcessEnv = {git_terminal_prompt: '1', gcm_interactive: '   '};
  applyNonInteractiveGitEnv(preserved, {preserveExisting: true});
  assert.equal(preserved.GIT_TERMINAL_PROMPT, '1');
  assert.equal(preserved.GCM_INTERACTIVE, 'never');
  assert.equal('git_terminal_prompt' in preserved, false);
  assert.equal('gcm_interactive' in preserved, false);

  const canonicalPreferred: NodeJS.ProcessEnv = {git_terminal_prompt: '0', GIT_TERMINAL_PROMPT: '1'};
  applyNonInteractiveGitEnv(canonicalPreferred, {preserveExisting: true});
  assert.equal(canonicalPreferred.GIT_TERMINAL_PROMPT, '1');
  assert.equal('git_terminal_prompt' in canonicalPreferred, false);
});

test('G190-02: WSL supervisor script and local runWorkerVerify enforce non-interactive Git env', async (t) => {
  const dir = makeTempDir(t, 'g190-wsl-verify-');
  const profileDir = path.join(dir, 'codex-profile');
  fs.mkdirSync(profileDir, {recursive: true});
  fs.writeFileSync(path.join(profileDir, 'auth.json'), '{"token":"synthetic"}', 'utf8');

  const capturedBootstraps: string[] = [];
  const capturedHeaders: any[] = [];
  const fakeLauncher = (_file: string, args: string[]) => {
    const scriptArg = args[args.length - 1] || '';
    const m = /b64decode\('([^']+)'\)/.exec(scriptArg);
    assert.ok(m, 'expected base64 supervisor payload');
    capturedBootstraps.push(Buffer.from(m[1], 'base64').toString('utf8'));
    const stdin = new PassThrough();
    let headerBuf = '';
    stdin.on('data', (chunk) => {
      headerBuf += chunk.toString('utf8');
      const nl = headerBuf.indexOf('\n');
      if (nl >= 0 && capturedHeaders.length < capturedBootstraps.length) {
        try { capturedHeaders.push(JSON.parse(headerBuf.slice(0, nl))); } catch {}
      }
    });
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => true,
    });
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify({event: 'receipt', data: {code: 0, stdout: 'ok', stderr: ''}}) + '\n');
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child as unknown as ChildProcess;
  };

  const pool = {allowedWslDistros: ['Ubuntu-Test']} as any;
  const workerId = randomUUID();
  const winCwd = process.platform === 'win32' ? dir : 'C:\\work\\repo';

  await runWslWorker(
    {
      batchId: 'b1',
      workerId,
      wslDistro: 'Ubuntu-Test',
      label: 'wsl-codex',
      engine: 'codex',
      profile: {id: '.codex', engine: 'codex', path: profileDir, hasLogin: true, model: 'test', effort: ''},
      model: 'test',
      effort: '',
      workspaceMode: 'read_only',
      cwd: winCwd,
      scratchRoot: dir,
      prompt: 'hi',
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      onChild() {},
    },
    pool,
    fakeLauncher,
  );

  await runWslVerify(
    {
      workerId,
      wslDistro: 'Ubuntu-Test',
      command: 'echo ok',
      cwd: winCwd,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      onChild() {},
    },
    pool,
    fakeLauncher,
  );

  assert.equal(capturedBootstraps.length, 2);
  for (const script of capturedBootstraps) {
    assert.match(script, /GIT_TERMINAL_PROMPT='0'/);
    assert.match(script, /GCM_INTERACTIVE='never'/);
    assert.match(script, /job\.get\('git_env'\)/);
  }
  assert.deepEqual(capturedHeaders[1]?.git_env, {
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  });

  // G190-R1-06: WSL verification preserves explicit Git overrides without leaking host env.
  await runWslVerify(
    {
      workerId,
      wslDistro: 'Ubuntu-Test',
      command: 'echo ok',
      cwd: winCwd,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      onChild() {},
      gitEnv: {GIT_TERMINAL_PROMPT: '1', GCM_INTERACTIVE: 'always'},
    },
    pool,
    fakeLauncher,
  );
  assert.deepEqual(capturedHeaders[2]?.git_env, {
    GIT_TERMINAL_PROMPT: '1',
    GCM_INTERACTIVE: 'always',
  });

  // End-to-end runWorkerVerifyCommand -> runWslVerify forwards only the two canonical Git overrides.
  if (process.platform === 'win32') {
    let wslJobHeader: any = null;
    let wslSpawnEnv: NodeJS.ProcessEnv | undefined;
    const spawnStub = t.mock.method(childProcess, 'spawn', ((file: string, _args: string[], opts: any) => {
      assert.equal(file, 'wsl.exe');
      wslSpawnEnv = opts?.env;
      const stdin = new PassThrough();
      let buf = '';
      stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0 && !wslJobHeader) wslJobHeader = JSON.parse(buf.slice(0, nl));
      });
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: () => true,
      });
      queueMicrotask(() => {
        child.stdout.end(JSON.stringify({event: 'receipt', data: {code: 0, stdout: 'ok', stderr: ''}}) + '\n');
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child as unknown as ChildProcess;
    }) as any);
    syncBuiltinESMExports();
    try {
      const wslVerifyRes = await runWorkerVerifyCommand({
        cfg: {workerPool: pool} as Config,
        workerId,
        wslDistro: 'Ubuntu-Test',
        cwd: dir,
        command: 'echo ok',
        env: {
          git_terminal_prompt: '1',
          gcm_interactive: 'always',
          SECRET_HOST_VAR: 'never-forward',
        },
        timeoutMs: 10_000,
      });
      assert.equal(wslVerifyRes.exitCode, 0);
      assert.deepEqual(wslJobHeader?.git_env, {
        GIT_TERMINAL_PROMPT: '1',
        GCM_INTERACTIVE: 'always',
      });
      assert.equal('SECRET_HOST_VAR' in (wslJobHeader?.git_env || {}), false);
      assert.equal(wslSpawnEnv?.SECRET_HOST_VAR, undefined);
    } finally {
      spawnStub.mock.restore();
      syncBuiltinESMExports();
    }
  }

  // Local runWorkerVerifyCommand populates defaults when caller env omits Git non-interactive keys.
  const printCmd =
    process.platform === 'win32'
      ? 'Write-Output "$env:GIT_TERMINAL_PROMPT|$env:GCM_INTERACTIVE"'
      : 'printf "%s|%s\\n" "$GIT_TERMINAL_PROMPT" "$GCM_INTERACTIVE"';
  const minimalEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: dir,
    TMP: dir,
  };
  const verifyRes = await runWorkerVerifyCommand({
    cfg: {powershell: process.env.ComSpec ? 'pwsh' : undefined} as Config,
    cwd: dir,
    env: minimalEnv,
    command: printCmd,
    timeoutMs: 15_000,
  });
  assert.equal(verifyRes.exitCode, 0, verifyRes.stderr);
  assert.equal(verifyRes.stdout.trim(), '0|never');

  // Explicit caller override in params.env is preserved by runWorkerVerifyCommand.
  const overrideRes = await runWorkerVerifyCommand({
    cfg: {powershell: process.env.ComSpec ? 'pwsh' : undefined} as Config,
    cwd: dir,
    env: {...minimalEnv, GIT_TERMINAL_PROMPT: '1', GCM_INTERACTIVE: 'always'},
    command: printCmd,
    timeoutMs: 15_000,
  });
  assert.equal(overrideRes.exitCode, 0, overrideRes.stderr);
  assert.equal(overrideRes.stdout.trim(), '1|always');
});

test('G190-03: killProcessTree is unified with killWorkerProcessTree and handles null, exited, and mock children safely', async () => {
  assert.equal(killWorkerProcessTree, killProcessTree);
  await killProcessTree(null);
  await killProcessTree(undefined);

  let exitedKillCalls = 0;
  const exitedMock = {
    exitCode: 0,
    signalCode: null,
    pid: 1234,
    kill: () => {
      exitedKillCalls++;
      return true;
    },
  } as unknown as ChildProcess;
  await killProcessTree(exitedMock);
  assert.equal(exitedKillCalls, 0);

  const mockSignals: Array<string | number | undefined> = [];
  const pidlessMock = {
    kill: (sig?: string | number) => {
      mockSignals.push(sig);
      return true;
    },
  } as unknown as ChildProcess;
  await killProcessTree(pidlessMock);
  assert.deepEqual(mockSignals, ['SIGTERM']);
});

test('G190-04: killProcessTree terminates a 3-level parent -> child -> detached grandchild tree on Windows without orphans', {
  skip: process.platform !== 'win32',
  timeout: 30_000,
}, async (t) => {
  const dir = makeTempDir(t, 'g190-tree-');
  const pidFile = path.join(dir, 'pids.json');
  const script = `
    const fs = require('node:fs');
    const {spawn} = require('node:child_process');
    const level = process.argv[1];
    const pidFile = process.argv[2];
    if (level === 'root') {
      const mid = spawn(process.execPath, ['-e', process.env.TREE_SCRIPT, 'mid', pidFile], {
        stdio: 'ignore',
        windowsHide: true,
        detached: true,
        env: process.env,
      });
      mid.unref();
      setInterval(() => {}, 1000);
    } else if (level === 'mid') {
      const leaf = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
        detached: true,
      });
      leaf.once('spawn', () => {
        fs.writeFileSync(pidFile, JSON.stringify({midPid: process.pid, leafPid: leaf.pid}), 'utf8');
        leaf.unref();
      });
      setInterval(() => {}, 1000);
    }
  `;

  const root = spawn(process.execPath, ['-e', script, 'root', pidFile], {
    stdio: 'ignore',
    windowsHide: true,
    env: {...process.env, TREE_SCRIPT: script},
  });

  let midPid = 0;
  let leafPid = 0;
  t.after(() => {
    for (const pid of [leafPid, midPid, root.pid ?? 0]) {
      if (pid > 0 && isPidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
  });

  const parsed = JSON.parse(await waitForFileContent(pidFile, 8000)) as {midPid: number; leafPid: number};
  midPid = parsed.midPid;
  leafPid = parsed.leafPid;
  assert.ok(root.pid && root.pid > 0);
  assert.ok(midPid > 0 && isPidAlive(midPid));
  assert.ok(leafPid > 0 && isPidAlive(leafPid));

  // Concurrent calls share the same teardown promise.
  const first = killProcessTree(root);
  const second = killProcessTree(root);
  assert.equal(first, second);
  await first;

  assert.equal(await waitForPidDead(leafPid, 5000), true, 'grandchild leaf process must not survive');
  assert.equal(await waitForPidDead(midPid, 5000), true, 'middle child process must not survive');
  assert.equal(await waitForPidDead(root.pid, 5000), true, 'root process must not survive');
});

test('G190-05: GeminiAgent close terminates an unresponsive peer and its detached grandchild on Windows', {
  skip: process.platform !== 'win32',
  timeout: 30_000,
}, async (t) => {
  const dir = makeTempDir(t, 'g190-gemini-tree-');
  const profilePath = path.join(dir, 'profile');
  fs.mkdirSync(profilePath, {recursive: true});
  const grandchildFile = path.join(dir, 'grandchild.pid');
  const fixtureFile = path.join(dir, 'fixture.json');
  fs.writeFileSync(fixtureFile, JSON.stringify(geminiFixture), 'utf8');

  const peerScript = String.raw`
    import fs from 'node:fs';
    import readline from 'node:readline';
    import {spawn} from 'node:child_process';
    const fixture = JSON.parse(fs.readFileSync(process.env.G190_FIXTURE, 'utf8'));
    const sessionId = process.env.G190_SESSION;
    const pidFile = process.env.G190_PID_FILE;
    const send = (v) => process.stdout.write(JSON.stringify(v) + '\n');
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
      detached: true,
    });
    grandchild.once('spawn', () => {
      fs.writeFileSync(pidFile, String(grandchild.pid), 'utf8');
      grandchild.unref();
    });
    // Stay alive even after stdin closes so GeminiAgent.close() must invoke killProcessTree.
    const keepAlive = setInterval(() => {}, 1000);
    readline.createInterface({input: process.stdin}).on('line', (line) => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') return send({jsonrpc: '2.0', id: m.id, result: fixture.initialize});
      if (m.method === 'session/new') return send({jsonrpc: '2.0', id: m.id, result: {...fixture.session, sessionId}});
      if (m.method === 'session/close') return send({jsonrpc: '2.0', id: m.id, result: {}});
    });
    process.on('SIGTERM', () => { clearInterval(keepAlive); });
  `;

  const sessionId = randomUUID();
  const convId = randomUUID();
  const cfg = {
    gemini: 'synthetic-gemini',
    runtime: dir,
    work: dir,
    cache: dir,
    logsPath: dir,
    node: process.execPath,
    python: process.execPath,
    managerPort: 1,
  } as unknown as Config;
  const conversation = {
    id: convId,
    engine: 'gemini',
    profile: '.gemini-test',
    cwd: dir,
    nativeId: null,
    model: 'gemini-4-carbon',
    effort: 'low',
    bootstrap: '',
    entity: '',
    autoContinue: false,
  } as unknown as Conversation;
  const profile = {
    id: '.gemini-test',
    engine: 'gemini',
    path: profilePath,
  } as unknown as Profile;

  let capturedEnv: NodeJS.ProcessEnv | undefined;
  let grandchildPid = 0;
  let peerPid = 0;
  const agent = new GeminiAgent(cfg, {
    spawn: ((_exe: any, _args: any, options: any) => {
      capturedEnv = options?.env;
      const child = spawn(process.execPath, ['--input-type=module', '-e', peerScript], {
        ...options,
        env: {
          ...options.env,
          G190_FIXTURE: fixtureFile,
          G190_SESSION: sessionId,
          G190_PID_FILE: grandchildFile,
        },
      });
      peerPid = child.pid ?? 0;
      return child;
    }) as typeof spawn,
    register: ((child: any) => ({child, ready: Promise.resolve()})) as never,
  });

  t.after(async () => {
    try { await agent.close(); } catch {}
    for (const pid of [grandchildPid, peerPid]) {
      if (pid > 0 && isPidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
  });

  await agent.start(conversation, profile, {
    event() {},
    request() {},
    exit() {},
  });

  assert.equal(capturedEnv?.GIT_TERMINAL_PROMPT, '0');
  assert.equal(capturedEnv?.GCM_INTERACTIVE, 'never');

  grandchildPid = Number(await waitForFileContent(grandchildFile, 8000));
  assert.ok(grandchildPid > 0 && isPidAlive(grandchildPid));

  await agent.close();

  assert.equal(await waitForPidDead(grandchildPid, 5000), true, 'Gemini peer grandchild must be terminated on close');
  assert.equal(await waitForPidDead(peerPid, 5000), true, 'Gemini peer process must be terminated on close');
});

test('G190-06: ClaudeAgent spawnClaudeCodeProcess hook routes teardown through killProcessTree on Windows', {
  skip: process.platform !== 'win32',
  timeout: 30_000,
}, async (t) => {
  const dir = makeTempDir(t, 'g190-claude-tree-');
  const profilePath = path.join(dir, '.claude');
  fs.mkdirSync(profilePath, {recursive: true});
  const grandchildFile = path.join(dir, 'claude-grandchild.pid');

  const stubScript = `
    const fs = require('node:fs');
    const {spawn} = require('node:child_process');
    const pidFile = process.argv[1];
    const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
      detached: true,
    });
    gc.once('spawn', () => { fs.writeFileSync(pidFile, String(gc.pid), 'utf8'); gc.unref(); });
    setInterval(() => {}, 1000);
  `;

  const cfg = {
    userRoot: dir,
    node: process.execPath,
    claude: process.execPath,
    cache: dir,
    managerPort: 1,
  } as Config;
  const chat = {
    id: randomUUID(),
    engine: 'claude',
    profile: '.claude',
    cwd: dir,
    nativeId: null,
    bootstrap: '',
  } as Conversation;
  const profile = {
    engine: 'claude',
    id: '.claude',
    path: profilePath,
    hasLogin: true,
    model: '',
    effort: '',
  } as Profile;
  const msg = {
    id: randomUUID(),
    conversationId: chat.id,
    text: 'hello',
  } as Message;

  let capturedEnv: NodeJS.ProcessEnv | undefined;
  let spawnedProc: any;
  let releaseQuery!: () => void;
  const holdQuery = new Promise<void>((resolve) => {
    releaseQuery = resolve;
  });

  const agent = new ClaudeAgent(cfg, (({options}: any) => {
    capturedEnv = options.env;
    assert.equal(typeof options.spawnClaudeCodeProcess, 'function');
    const ac = new AbortController();
    spawnedProc = options.spawnClaudeCodeProcess({
      command: process.execPath,
      args: ['-e', stubScript, grandchildFile],
      cwd: dir,
      env: options.env,
      signal: ac.signal,
    });
    async function* stream() {
      await holdQuery;
    }
    return Object.assign(stream(), {
      close() {
        releaseQuery();
      },
      async interrupt() {},
    }) as unknown as Query;
  }) as any);

  let grandchildPid = 0;
  t.after(async () => {
    releaseQuery?.();
    try { await agent.close(); } catch {}
    if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
    }
  });

  await agent.start(chat, profile, {event() {}, request() {}, exit() {}});
  await agent.send(msg, []);

  assert.equal(capturedEnv?.GIT_TERMINAL_PROMPT, '0');
  assert.equal(capturedEnv?.GCM_INTERACTIVE, 'never');

  grandchildPid = Number(await waitForFileContent(grandchildFile, 8000));
  assert.ok(grandchildPid > 0 && isPidAlive(grandchildPid));

  // Triggering close must kill both the spawned stub and its grandchild via killProcessTree.
  await agent.close();
  assert.equal(await waitForPidDead(grandchildPid, 5000), true, 'Claude grandchild must be terminated on close');
  assert.ok(spawnedProc.exitCode !== null || spawnedProc.signalCode !== null);
});

test('G190-07: Windows killProcessTree refuses mismatched process identity and foreign reused PIDs without running taskkill', {
  skip: process.platform !== 'win32',
  timeout: 20_000,
}, async (t) => {
  const dir = makeTempDir(t, 'g190-pid-reuse-');
  const pidFile = path.join(dir, 'foreign.pid');

  // Spawn an intermediate launcher that spawns a detached sleeper and exits immediately,
  // so the sleeper's parent PID is NOT our Node process.pid (simulates a reused PID).
  const launcher = spawn(
    process.execPath,
    [
      '-e',
      `const fs = require('node:fs');
       const {spawn} = require('node:child_process');
       const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
         stdio: 'ignore', windowsHide: true, detached: true,
       });
       p.once('spawn', () => { fs.writeFileSync(process.argv[1], String(p.pid), 'utf8'); p.unref(); process.exit(0); });`,
      pidFile,
    ],
    {stdio: 'ignore', windowsHide: true},
  );
  await new Promise<void>((r) => launcher.once('exit', () => r()));
  const foreignPid = Number(await waitForFileContent(pidFile, 8000));
  assert.ok(foreignPid > 0 && isPidAlive(foreignPid));

  // Also test an owned child whose registered expected creation time does not match.
  const ownedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  await new Promise<void>((r) => ownedChild.once('spawn', () => r()));
  assert.ok(ownedChild.pid && isPidAlive(ownedChild.pid));

  t.after(() => {
    for (const pid of [foreignPid, ownedChild.pid ?? 0]) {
      if (pid > 0 && isPidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
  });

  // 1. Foreign PID (ppid != process.pid): helper exits 3, refuses kill, never calls taskkill.
  let fakeKillCalls = 0;
  const foreignHandle = Object.assign(new EventEmitter(), {
    pid: foreignPid,
    exitCode: null,
    signalCode: null,
    kill: () => { fakeKillCalls++; return true; },
  }) as unknown as ChildProcess;
  await killProcessTree(foreignHandle);
  assert.equal(isPidAlive(foreignPid), true, 'foreign process with mismatched parent PID must NOT be terminated');
  assert.equal(fakeKillCalls, 0, 'identity mismatch must return before fallback kill');

  // 2. Owned child with mismatched registered creation time: helper exits 3 and refuses termination.
  registerChildIdentity(ownedChild, '130000000000000000');
  await killProcessTree(ownedChild);
  assert.equal(isPidAlive(ownedChild.pid!), true, 'child with mismatched expected creation time must NOT be terminated');
});

test('G190-08: drainOutstandingProcessTreeKills awaits in-flight missing-Python fallback teardown during shutdown', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const missingPy = Object.assign(new EventEmitter(), {exitCode: null as number | null, signalCode: null, kill: t.mock.fn()});
  const slowTaskkill = Object.assign(new EventEmitter(), {exitCode: null as number | null, signalCode: null, kill: t.mock.fn()});
  let idx = 0;
  const start = t.mock.method(childProcess, 'spawn', () => (idx++ === 0 ? missingPy : slowTaskkill) as unknown as ChildProcess);
  syncBuiltinESMExports();
  t.after(() => {
    start.mock.restore();
    syncBuiltinESMExports();
  });

  const rootKill = t.mock.fn();
  const root = Object.assign(new EventEmitter(), {
    pid: 34567,
    exitCode: null,
    signalCode: null,
    kill: rootKill,
  }) as unknown as ChildProcess;

  const teardown = killProcessTree(root);
  missingPy.emit('error', Object.assign(new Error('ENOENT'), {code: 'ENOENT'}));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(idx, 2, 'missing Python must fall back to taskkill');

  let drained = false;
  const drainPromise = drainOutstandingProcessTreeKills(5000).then(() => {
    drained = true;
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(drained, false, 'drainOutstandingProcessTreeKills must wait while taskkill is in flight');

  slowTaskkill.exitCode = 0;
  slowTaskkill.emit('exit', 0, null);
  await Promise.all([teardown, drainPromise]);
  assert.equal(drained, true);
  assert.equal(rootKill.mock.callCount(), 1);
});

test('G190-09: CodexAgent fail defers callbacks.exit until confirmed OS exit while rejecting pending RPCs immediately', async (t) => {
  const dir = makeTempDir(t, 'g190-codex-fail-');
  const profileDir = path.join(dir, '.codex');
  fs.mkdirSync(profileDir, {recursive: true});

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const fakeCodex = Object.assign(new EventEmitter(), {
    pid: 45678,
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: t.mock.fn(() => true),
  });
  const delayedKiller = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: t.mock.fn(() => true),
  });
  let spawnCount = 0;
  const start = t.mock.method(childProcess, 'spawn', () => {
    spawnCount++;
    return (spawnCount === 1 ? fakeCodex : delayedKiller) as unknown as ChildProcess;
  });
  syncBuiltinESMExports();
  t.after(() => {
    start.mock.restore();
    syncBuiltinESMExports();
  });

  // Answer Codex startup handshake (initialize + config/read + model/list + thread/start + rateLimits).
  let stdinWritesAfterFail = 0;
  let trackPostFailWrites = false;
  stdin.on('data', (chunk) => {
    if (trackPostFailWrites) stdinWritesAfterFail++;
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
      const req = JSON.parse(line);
      if (req.method === 'initialize') {
        stdout.write(JSON.stringify({id: req.id, result: {userAgent: 'codex/0.163.0'}}) + '\n');
      } else if (req.method === 'config/read') {
        stdout.write(JSON.stringify({id: req.id, result: {config: {developer_instructions: null}}}) + '\n');
      } else if (req.method === 'model/list') {
        stdout.write(JSON.stringify({id: req.id, result: {data: [{id: 'gpt-6.3-astra', model: 'gpt-6.3-astra'}]}}) + '\n');
      } else if (req.method === 'thread/start') {
        stdout.write(JSON.stringify({id: req.id, result: {thread: {id: 'thr-1'}}}) + '\n');
      } else if (req.method === 'account/rateLimits/read') {
        stdout.write(JSON.stringify({id: req.id, result: {rateLimits: {}}}) + '\n');
      }
    }
  });

  const cfg = {
    codex: 'synthetic-codex',
    codexRpcTimeoutMs: 5000,
    runtime: dir,
    work: dir,
    cache: dir,
    node: process.execPath,
    python: process.execPath,
    managerPort: 1,
    engineAutoUpdate: false,
  } as unknown as Config;
  const conv = {
    id: randomUUID(),
    engine: 'codex',
    profile: '.codex',
    cwd: dir,
    nativeId: null,
    model: 'gpt-6.3-astra',
    effort: 'high',
    bootstrap: '',
  } as unknown as Conversation;
  const profile = {id: '.codex', engine: 'codex', path: profileDir, hasLogin: true, model: '', effort: ''} as Profile;

  const exits: string[] = [];
  const agent = new CodexAgent(cfg);
  await agent.start(conv, profile, {
    event() {},
    request() {},
    exit(reason) {
      exits.push(reason);
    },
  });

  const pendingCall = (agent as any).call('thread/read', {threadId: 'thr-1'});
  // Trigger protocol failure while fakeCodex is still alive and tree killer is delayed.
  stdout.write('{not-valid-json\n');
  await assert.rejects(pendingCall, /./);

  // G190-R2-08: subsequent RPCs after fail must reject immediately with zero writes and zero pending entries.
  trackPostFailWrites = true;
  await assert.rejects((agent as any).call('thread/read', {threadId: 'thr-1'}), /./);
  assert.equal(stdinWritesAfterFail, 0, 'failed CodexAgent must not write new RPCs to stdin');
  assert.equal(agent.pending.size, 0, 'failed CodexAgent must not retain pending RPCs');

  // G190-R2-12: close() while delayed teardown is pending waits for OS exit and still delivers one exit callback.
  const closing = agent.close();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(exits.length, 0, 'callbacks.exit MUST NOT fire before Codex OS process exit is confirmed');

  // Once the delayed helper finishes and OS exit fires, callbacks.exit fires once and close() resolves.
  delayedKiller.exitCode = 0;
  delayedKiller.emit('exit', 0, null);
  fakeCodex.exitCode = 1;
  fakeCodex.emit('exit', 1, null);
  await closing;
  assert.equal(exits.length, 1);
});

test('G190-10: post-exit pipe guard settles runWorkerVerifyCommand and GeminiCliCatalogReader when a descendant retains inherited stdout/stderr', {
  timeout: 20_000,
}, async (t) => {
  const dir = makeTempDir(t, 'g190-pipe-guard-');
  const holderPidFile1 = path.join(dir, 'holder1.pid');
  const holderPidFile2 = path.join(dir, 'holder2.pid');
  const pidsToClean: number[] = [];
  const cleanupHolders = async () => {
    for (const pid of pidsToClean) {
      if (pid > 0 && isPidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
        await waitForPidDead(pid, 2000);
      }
    }
  };
  try {
    // 1. runWorkerVerifyCommand: root emits output, spawns detached descendant inheriting stdout/stderr, and exits 0.
    const helperScript1 = path.join(dir, 'emit-and-hold.js');
    fs.writeFileSync(
      helperScript1,
      `const fs = require('node:fs');
       const {spawn} = require('node:child_process');
       const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
         stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, detached: true,
       });
       gc.once('spawn', () => {
         fs.writeFileSync(${JSON.stringify(holderPidFile1)}, String(gc.pid), 'utf8');
         gc.unref();
         process.exit(0);
       });`,
      'utf8',
    );
    const cmd =
      process.platform === 'win32'
        ? `Write-Output 'VERIFY_MARKER_OK'; & '${process.execPath.replace(/'/g, "''")}' '${helperScript1.replace(/'/g, "''")}'`
        : `printf 'VERIFY_MARKER_OK\\n'; '${process.execPath}' '${helperScript1}'`;
    const t0 = Date.now();
    const verifyRes = await runWorkerVerifyCommand({
      cfg: {powershell: 'pwsh'} as Config,
      cwd: dir,
      env: {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir},
      command: cmd,
      timeoutMs: 15_000,
    });
    const holder1 = Number(await waitForFileContent(holderPidFile1, 3000));
    pidsToClean.push(holder1);
    assert.equal(verifyRes.exitCode, 0, verifyRes.stderr);
    assert.equal(verifyRes.timedOut, false);
    assert.match(verifyRes.stdout, /VERIFY_MARKER_OK/);
    assert.ok(Date.now() - t0 < 8000, 'runWorkerVerifyCommand must not hang on inherited descendant pipe');

    // 2. GeminiCliCatalogReader.probeExecutable: root exits 0 while detached descendant holds stdout/stderr.
    const fakeExe = path.join(dir, 'fake-gemini.exe');
    fs.writeFileSync(fakeExe, 'synthetic', 'utf8');
    const helperScript2 = path.join(dir, 'catalog-and-hold.js');
    fs.writeFileSync(
      helperScript2,
      `const fs = require('node:fs');
       const {spawn} = require('node:child_process');
       const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
         stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, detached: true,
       });
       gc.once('spawn', () => {
         fs.writeFileSync(${JSON.stringify(holderPidFile2)}, String(gc.pid), 'utf8');
         gc.unref();
         process.stdout.write('gemini-4-test\\tGemini 4 Test\\n', () => process.exit(0));
       });`,
      'utf8',
    );
    const reader = new GeminiCliCatalogReader(
      {gemini: fakeExe, cache: dir} as Config,
      {
        now: Date.now,
        spawn: ((_file: string, _args: string[], opts: any) =>
          spawn(process.execPath, [helperScript2], opts)) as typeof spawn,
      },
      10_000,
    );
    const t1 = Date.now();
    const variants = await reader.probeExecutable(fakeExe, 10_000);
    const holder2 = Number(await waitForFileContent(holderPidFile2, 3000));
    pidsToClean.push(holder2);
    assert.deepEqual(variants, [{id: 'gemini-4-test', label: 'Gemini 4 Test'}]);
    assert.ok(Date.now() - t1 < 5000, 'GeminiCliCatalogReader must not hang on inherited descendant pipe');
  } finally {
    await cleanupHolders();
  }
});

test('G190-11: sidecar runCliProcess rejects unconfirmed termination and killProcessTree permits retry on still-alive child', async (t) => {
  const stubbornChild = Object.assign(new EventEmitter(), {
    pid: 56789,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: t.mock.fn(() => true),
  });
  let spawnCalls = 0;
  const start = t.mock.method(childProcess, 'spawn', () => {
    spawnCalls++;
    if (spawnCalls === 1) return stubbornChild as unknown as ChildProcess;
    const helper = Object.assign(new EventEmitter(), {
      exitCode: 0,
      signalCode: null,
      kill: t.mock.fn(() => true),
    });
    queueMicrotask(() => helper.emit('exit', 0, null));
    return helper as unknown as ChildProcess;
  });
  syncBuiltinESMExports();
  t.after(() => {
    start.mock.restore();
    syncBuiltinESMExports();
  });

  await assert.rejects(
    runCliProcess({
      bin: 'synthetic-auditor',
      args: [],
      cwd: process.cwd(),
      env: process.env,
      stdinText: 'audit',
      timeoutMs: 30,
      signal: new AbortController().signal,
      confirmExitTimeoutMs: 80,
      postExitPipeGraceMs: 50,
    }),
    (err: any) => err?.code === 'AUDIT_TERMINATION_UNCONFIRMED' && err?.processStillAlive === true,
  );

  // Because stubbornChild is still alive, WeakMap entry was cleared so a retry executes fresh teardown.
  const callsBeforeRetry = stubbornChild.kill.mock.callCount();
  await killProcessTree(stubbornChild as unknown as ChildProcess);
  assert.ok(stubbornChild.kill.mock.callCount() > callsBeforeRetry, 'killProcessTree retry must attempt teardown again');
});

test('G190-12: ClaudeAgent spawnClaudeCodeProcess bounds post-exit stderr draining to 200ms and detaches descendant noise', {
  timeout: 15_000,
}, async (t) => {
  const dir = makeTempDir(t, 'g190-claude-stderr-');
  const profilePath = path.join(dir, '.claude');
  fs.mkdirSync(profilePath, {recursive: true});
  const holderPidFile = path.join(dir, 'stderr-holder.pid');

  const stubScript = path.join(dir, 'claude-stderr-stub.js');
  fs.writeFileSync(
    stubScript,
    `const fs = require('node:fs');
     const {spawn} = require('node:child_process');
     const gc = spawn(
       process.execPath,
       ['-e', "setTimeout(() => process.stderr.write('LATE_DESCENDANT_NOISE\\\\n'), 450); setInterval(() => {}, 1000);"],
       {stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true, detached: true},
     );
     gc.once('spawn', () => {
       fs.writeFileSync(${JSON.stringify(holderPidFile)}, String(gc.pid), 'utf8');
       gc.unref();
       process.stderr.write('BEFORE_EXIT_STDERR\\n', () => process.exit(0));
     });`,
    'utf8',
  );

  let holderPid = 0;
  t.after(() => {
    if (holderPid > 0 && isPidAlive(holderPid)) {
      try { process.kill(holderPid, 'SIGKILL'); } catch {}
    }
  });

  const cfg = {
    userRoot: dir,
    node: process.execPath,
    claude: process.execPath,
    cache: dir,
    managerPort: 1,
  } as Config;
  const chat = {
    id: randomUUID(),
    engine: 'claude',
    profile: '.claude',
    cwd: dir,
    nativeId: null,
    bootstrap: '',
  } as Conversation;
  const profile = {engine: 'claude', id: '.claude', path: profilePath, hasLogin: true, model: '', effort: ''} as Profile;
  const msg = {id: randomUUID(), conversationId: chat.id, text: 'hi'} as Message;

  const logs: string[] = [];
  let exitedPromise!: Promise<void>;
  const agent = new ClaudeAgent(cfg, (({options}: any) => {
    const ac = new AbortController();
    const spawned = options.spawnClaudeCodeProcess({
      command: process.execPath,
      args: [stubScript],
      cwd: dir,
      env: options.env,
      signal: ac.signal,
    });
    exitedPromise = new Promise<void>((resolve) => spawned.once('exit', () => resolve()));
    async function* stream() {
      await exitedPromise;
      yield {type: 'result', is_error: false, session_id: randomUUID()};
    }
    return Object.assign(stream(), {close() {}, async interrupt() {}}) as unknown as Query;
  }) as any);

  await agent.start(chat, profile, {
    event(method, params) {
      if (method === 'process/log' && typeof params?.text === 'string') logs.push(params.text);
    },
    request() {},
    exit() {},
  });
  await agent.send(msg, []);
  await agent.running;
  holderPid = Number(await waitForFileContent(holderPidFile, 5000));
  // Wait past the 450ms delayed descendant stderr write to prove listener was detached at 200ms.
  await new Promise((r) => setTimeout(r, 650));
  const combined = logs.join('');
  assert.match(combined, /BEFORE_EXIT_STDERR/);
  assert.doesNotMatch(combined, /LATE_DESCENDANT_NOISE/);
  await agent.close();
});

test('G190-13: Windows helper preserves ancestor chain on inaccessible leaf and waits for exit confirmation', {
  skip: process.platform !== 'win32',
}, async () => {
  const helperCode = WIN32_TREE_KILL_PY;

  const harness = `
import ctypes, json, sys, types
from ctypes import wintypes

mode = sys.argv[1]
helper_code = sys.stdin.read()

# Topology: owner(100) -> root(200) -> mid(300) -> leaf(400)
procs = {
    100: {'ppid': 1,   'ct': 1000, 'exited': False, 'deny': False, 'slow': False},
    200: {'ppid': 100, 'ct': 2000, 'exited': False, 'deny': False, 'slow': False},
    300: {'ppid': 200, 'ct': 3000, 'exited': False, 'deny': False, 'slow': False},
    400: {'ppid': 300, 'ct': 4000, 'exited': False, 'deny': mode == 'deny_leaf', 'slow': mode == 'slow_leaf'},
}
killed = []
waited = []
last_err = [0]
snap_iter = []

class Fn:
    def __init__(self, f):
        self._f = f
    def __call__(self, *a):
        return self._f(*a)

class FakeK32:
    def __init__(self):
        self.CreateToolhelp32Snapshot = Fn(self._snap)
        self.Process32FirstW = Fn(self._first)
        self.Process32NextW = Fn(self._next)
        self.OpenProcess = Fn(self._open)
        self.GetProcessTimes = Fn(self._times)
        self.GetExitCodeProcess = Fn(self._exit_code)
        self.WaitForSingleObject = Fn(self._wait)
        self.TerminateProcess = Fn(self._term)
        self.CloseHandle = Fn(self._close)
    def _snap(self, flags, pid):
        snap_iter.clear()
        snap_iter.extend(list(procs.keys()))
        return 9001
    def _fill(self, pe_ptr, pid):
        pe = ctypes.cast(pe_ptr, ctypes.c_void_p)
        pe_obj = pe_ptr._obj
        pe_obj.th32ProcessID = pid
        pe_obj.th32ParentProcessID = procs[pid]['ppid']
    def _first(self, h, pe_ptr):
        if not snap_iter:
            last_err[0] = 18
            return 0
        self._fill(pe_ptr, snap_iter.pop(0))
        return 1
    def _next(self, h, pe_ptr):
        if not snap_iter:
            last_err[0] = 18
            return 0
        self._fill(pe_ptr, snap_iter.pop(0))
        return 1
    def _open(self, access, inherit, pid):
        p = procs.get(pid)
        if not p:
            last_err[0] = 87
            return 0
        if p['deny']:
            last_err[0] = 5
            return 0
        return pid + 10000
    def _times(self, h, c, e, k, u):
        pid = h - 10000
        ct = procs[pid]['ct']
        c._obj.lo = ct & 0xffffffff
        c._obj.hi = (ct >> 32) & 0xffffffff
        return 1
    def _exit_code(self, h, out):
        pid = h - 10000
        out._obj.value = 1 if procs[pid]['exited'] else 259
        return 1
    def _wait(self, h, ms):
        pid = h - 10000
        waited.append(pid)
        if procs[pid]['slow']:
            procs[pid]['exited'] = True
            return 0
        return 0 if procs[pid]['exited'] else 258
    def _term(self, h, code):
        pid = h - 10000
        killed.append(pid)
        if not procs[pid]['slow']:
            procs[pid]['exited'] = True
        return 1
    def _close(self, h):
        return 1

class FakeNt:
    def __init__(self):
        self.NtQueryInformationProcess = Fn(self._q)
    def _q(self, h, cls, buf, sz, ret):
        pid = h - 10000
        pbi = buf._obj
        pbi.UniqueProcessId = pid
        pbi.InheritedFromUniqueProcessId = procs[pid]['ppid']
        return 0

fk, fn = FakeK32(), FakeNt()
orig_windll = ctypes.WinDLL
ctypes.WinDLL = lambda name, **kw: fk if name == 'kernel32' else fn
ctypes.get_last_error = lambda: last_err[0]
ctypes.set_last_error = lambda v: last_err.__setitem__(0, v)
sys.argv = ['helper', '200', '100']
exit_code = None
try:
    exec(compile(helper_code, '<win32_helper>', 'exec'), {'__name__': '__main__'})
except SystemExit as e:
    exit_code = e.code
print(json.dumps({'exitCode': exit_code, 'killed': killed, 'waited': waited}))
`;

  const runMode = (mode: string) =>
    new Promise<{exitCode: number; killed: number[]; waited: number[]}>((resolve, reject) => {
      const p = spawn('python', ['-B', '-I', '-c', harness, mode], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d.toString('utf8')));
      p.stderr.on('data', (d) => (err += d.toString('utf8')));
      p.once('close', (code) => {
        if (code !== 0) reject(new Error(`Harness exited ${code}: ${err}`));
        else resolve(JSON.parse(out.trim()));
      });
      p.stdin.end(helperCode, 'utf8');
    });

  // 1. Inaccessible leaf (ERROR_ACCESS_DENIED) preserves mid(300) and root(200) and exits 2 for taskkill fallback.
  const denyRes = await runMode('deny_leaf');
  assert.equal(denyRes.exitCode, 2);
  assert.deepEqual(denyRes.killed, [], 'must NOT kill mid(300) or root(200) when leaf(400) is inaccessible');

  // 2. Slow-exiting leaf waits via WaitForSingleObject before confirming termination and proceeding to mid -> root.
  const slowRes = await runMode('slow_leaf');
  assert.equal(slowRes.exitCode, 0);
  assert.deepEqual(slowRes.killed, [400, 300, 200]);
  assert.ok(slowRes.waited.includes(400), 'must wait for slow-exiting leaf via WaitForSingleObject');
});

test('G190-14: guardPostExitPipeClose never destroys pipes before exit and keeps delayed-exit cleanup armed', async () => {
  const child = Object.assign(new EventEmitter(), {
    pid: 67890,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  }) as unknown as ChildProcess;

  let forcedCloses = 0;
  let unconfirmed = 0;
  const guard = guardPostExitPipeClose(child, {
    graceMs: 30,
    confirmExitTimeoutMs: 40,
    onForcedClose: () => { forcedCloses++; },
    onUnconfirmedExit: () => { unconfirmed++; },
  });

  guard.onTeardown(Promise.resolve());
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(unconfirmed, 1, 'must report unconfirmed exit when root remains alive');
  assert.equal(forcedCloses, 0, 'must never claim forced closure while root is still alive');
  assert.equal(child.stdin!.destroyed, false);
  assert.equal(child.stdout!.destroyed, false);
  assert.equal(child.stderr!.destroyed, false);

  // Delayed exit later must still trigger post-exit pipe disposal without calling onForcedClose.
  (child as any).exitCode = 1;
  child.emit('exit', 1, null);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(forcedCloses, 0);
  assert.equal(child.stdin!.destroyed, true);
  assert.equal(child.stdout!.destroyed, true);
  assert.equal(child.stderr!.destroyed, true);
});

test('G190-15: sidecar-audit preserves scratch, active visibility, and failed diagnostic on post-spawn error and unconfirmed cancel, and confirms async shutdown exit', async (t) => {
  // 1. Post-spawn EPERM on a still-alive child routes through AUDIT_TERMINATION_UNCONFIRMED (not raw EPERM).
  const liveChild = Object.assign(new EventEmitter(), {
    pid: 71234,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: t.mock.fn(() => true),
  });
  let spawnNum = 0;
  const start = t.mock.method(childProcess, 'spawn', () => {
    spawnNum++;
    if (spawnNum === 1) return liveChild as unknown as ChildProcess;
    const h = Object.assign(new EventEmitter(), {exitCode: 0, signalCode: null, kill: t.mock.fn(() => true)});
    queueMicrotask(() => h.emit('exit', 0, null));
    return h as unknown as ChildProcess;
  });
  syncBuiltinESMExports();
  t.after(() => {
    start.mock.restore();
    syncBuiltinESMExports();
  });

  const cliPromise = runCliProcess({
    bin: 'synthetic-auditor',
    args: [],
    cwd: process.cwd(),
    env: process.env,
    stdinText: 'audit',
    timeoutMs: 5000,
    signal: new AbortController().signal,
    confirmExitTimeoutMs: 80,
    postExitPipeGraceMs: 40,
  });
  // Emit a post-spawn signal-delivery error while child stays alive.
  liveChild.emit('error', Object.assign(new Error('kill EPERM'), {code: 'EPERM'}));
  await assert.rejects(
    cliPromise,
    (err: any) => err?.code === 'AUDIT_TERMINATION_UNCONFIRMED' && err?.processStillAlive === true,
  );

  // 2. Through SidecarAuditService: unconfirmed cancel retains scratch and active visibility, commits failed (not cancelled),
  //    and shutdown confirms async exit after retry SIGKILL instead of throwing false failure.
  start.mock.restore();
  syncBuiltinESMExports();

  const root = makeTempDir(t, 'g190-sidecar-unconfirmed-');
  const repoDir = path.join(root, 'repo');
  const workDir = path.join(root, 'work');
  const cacheDir = path.join(root, 'cache');
  const runtimeDir = path.join(root, 'state');
  const projectsDir = path.join(root, 'projects');
  for (const d of [repoDir, workDir, cacheDir, runtimeDir, projectsDir, path.join(root, '.codex'), path.join(root, '.gemini')]) {
    fs.mkdirSync(d, {recursive: true});
  }
  const store = new Store(path.join(root, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    const tasks = new OwnerTasks(store, mail);
    const projId = randomUUID();
    const entId = randomUUID();
    mail.sync([{
      id: entId, project: projId, entity: 'LaneA', title: 'LaneA', cwd: repoDir,
      defaultEngine: 'gemini', lastEngine: 'gemini', charterPath: path.join(root, 'LaneA.md'),
      engines: {codex: {profile: '.codex', model: '', sessionId: ''}, claude: {profile: '.claude', model: '', sessionId: ''}, gemini: {profile: '.gemini', model: '', sessionId: ''}},
    } as any]);
    const conv = store.create({
      title: 'LaneA', project: projId, entity: 'LaneA', entityId: entId,
      cwd: repoDir, engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon', effort: 'high',
    });
    const mOwner = randomUUID();
    store.enqueue(conv.id, mOwner, 'Check changes', []);
    store.patchMessage(mOwner, {status: 'completed', nativeTurnId: 'turn-1'});

    const cfg = {
      runtime: runtimeDir, work: workDir, cache: cacheDir, projects: projectsDir,
      kit: path.join(root, 'kit'), userRoot: root, node: process.execPath,
      codex: 'synthetic-codex', claude: 'claude', gemini: 'agy',
      powershell: 'pwsh', python: 'python', managerPort: 47831, port: 47830,
      host: '127.0.0.1', assets: root, testMode: true,
    } as unknown as Config;

    let capturedScratch = '';
    const stubborn = Object.assign(new EventEmitter(), {
      pid: 72345,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: t.mock.fn(() => true),
    });
    let markExecStarted!: () => void;
    const execStarted = new Promise<void>((r) => { markExecStarted = r; });
    let releaseExec!: () => void;
    const execGate = new Promise<void>((r) => { releaseExec = r; });

    const svc = new SidecarAuditService({
      cfg,
      store,
      workspaceMail: mail,
      ownerTasks: tasks,
      liveModelCatalog: {getCatalog: async () => ({models: [{id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', efforts: ['high', 'xhigh']}]})} as any,
      allProfiles: () => [
        {id: '.codex', engine: 'codex', path: path.join(root, '.codex'), hasLogin: true, model: 'gpt-6.3-astra', effort: 'high'},
        {id: '.gemini', engine: 'gemini', path: path.join(root, '.gemini'), hasLogin: true, model: 'gemini-4-neon', effort: 'high'},
      ],
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {},
      event: () => {},
      triggerPump: () => {},
      execEngine: async (input) => {
        capturedScratch = input.scratchRoot || '';
        if (capturedScratch) fs.writeFileSync(path.join(capturedScratch, 'marker.txt'), 'alive', 'utf8');
        input.onChild?.(stubborn as unknown as ChildProcess);
        markExecStarted();
        await execGate;
        throw Object.assign(new Error('Auditor process termination could not be confirmed'), {
          code: 'AUDIT_TERMINATION_UNCONFIRMED',
          processStillAlive: true,
        });
      },
    });

    const started = await svc.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'r2-unconfirmed', model: 'codex', goal: 'Audit changes'},
    });
    await execStarted;
    // Cancel while running, then trigger unconfirmed exit from executor.
    const cancelP = svc.cancel(started.record.id, conv.id, 'Cancelled by user');
    releaseExec();
    const afterCancel = await cancelP;

    assert.equal(afterCancel.status, 'failed', 'unconfirmed termination must commit failed, never cancelled');
    assert.match(afterCancel.errorMessage || '', /could not be confirmed/i);
    assert.ok(capturedScratch && fs.existsSync(capturedScratch), 'scratch must be preserved while live auditor remains running');
    const activeSummary = svc.activeSummaryForConversation(conv.id);
    assert.ok(activeSummary, 'unresolved live audit must remain visible in activeSummaryForConversation');
    assert.equal(activeSummary.status, 'stopping');

    // G190-R2-10: during shutdown retry, if final SIGKILL succeeds and exit arrives asynchronously on the next turn, shutdown succeeds!
    const retryMock = t.mock.method(childProcess, 'spawn', () => {
      const h = Object.assign(new EventEmitter(), {exitCode: 0, signalCode: null, kill: t.mock.fn(() => true)});
      queueMicrotask(() => h.emit('exit', 0, null));
      return h as unknown as ChildProcess;
    });
    syncBuiltinESMExports();
    stubborn.kill.mock.mockImplementation(() => {
      setTimeout(() => {
        stubborn.exitCode = 1;
        stubborn.emit('exit', 1, null);
      }, 30);
      return true;
    });
    try {
      await svc.shutdown();
    } finally {
      retryMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(svc.activeSummaryForConversation(conv.id), null, 'active slot must release once delayed exit fires');
    assert.equal(fs.existsSync(capturedScratch), false, 'deferred scratch cleanup must run once delayed exit fires');
  } finally {
    store.close();
  }
});

test('G190-16: graceful account-rpc kill is covered by shutdown drain, CodexAgent.close rejects on post-spawn error, and delayed identity registration prevents same-owner PID reuse', async (t) => {
  // 1. G190-R2-07: scheduleGracefulProcessTreeKill keeps the grace window inside drainOutstandingProcessTreeKills.
  const rpcChild = Object.assign(new EventEmitter(), {
    pid: 81234,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: t.mock.fn(() => true),
  });
  const graceOp = scheduleGracefulProcessTreeKill(rpcChild as unknown as ChildProcess, 120);
  let drainDone = false;
  const drainP = drainOutstandingProcessTreeKills(3000).then(() => { drainDone = true; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(drainDone, false, 'drainOutstandingProcessTreeKills must wait during graceful close window');
  rpcChild.exitCode = 0;
  rpcChild.emit('exit', 0, null);
  await Promise.all([graceOp, drainP]);
  assert.equal(drainDone, true);
  assert.equal(rpcChild.kill.mock.callCount(), 0, 'clean EOF exit during grace must not invoke forced kill');

  // 2. G190-R2-09: CodexAgent.close() must NOT treat a post-spawn error as confirmed exit.
  const dir = makeTempDir(t, 'g190-codex-close-err-');
  const stubbornCodex = Object.assign(new EventEmitter(), {
    pid: 82345,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: t.mock.fn(() => true),
  });
  const closeSpawn = t.mock.method(childProcess, 'spawn', () => {
    const h = Object.assign(new EventEmitter(), {exitCode: 0, signalCode: null, kill: t.mock.fn(() => true)});
    queueMicrotask(() => h.emit('exit', 0, null));
    return h as unknown as ChildProcess;
  });
  syncBuiltinESMExports();
  try {
    const agent = new CodexAgent({codex: 'synthetic', cache: dir} as unknown as Config);
    agent.child = stubbornCodex as any;
    (agent as any).failed = true;
    // Emit a post-spawn error while stubbornCodex stays alive.
    const closePromise = agent.close();
    stubbornCodex.emit('error', Object.assign(new Error('kill EPERM'), {code: 'EPERM'}));
    await new Promise((r) => setTimeout(r, 60));
    let settledEarly = false;
    await Promise.race([closePromise.then(() => { settledEarly = true; }, () => { settledEarly = true; }), new Promise((r) => setTimeout(r, 40))]);
    assert.equal(settledEarly, false, 'CodexAgent.close must not resolve early on a post-spawn error');
    // Confirming OS exit lets close() finish cleanly.
    stubbornCodex.exitCode = 1;
    stubbornCodex.emit('exit', 1, null);
    await closePromise;
  } finally {
    closeSpawn.mock.restore();
    syncBuiltinESMExports();
  }

  // 3. G190-R2-11: Delayed pending identity registration is awaited by killProcessTree before running Windows helper.
  if (process.platform === 'win32') {
    const replacement = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise<void>((r) => replacement.once('spawn', () => r()));
    t.after(() => {
      if (replacement.pid && isPidAlive(replacement.pid)) {
        try { process.kill(replacement.pid, 'SIGKILL'); } catch {}
      }
    });
    // Simulate a same-owner replacement child whose delayed registration resolves to an older creation timestamp.
    const delayedReg = new Promise<void>((resolve) => {
      setTimeout(() => {
        registerChildIdentity(replacement, '130000000000000000');
        resolve();
      }, 60);
    });
    registerPendingChildIdentity(replacement, delayedReg);
    await killProcessTree(replacement);
    assert.equal(isPidAlive(replacement.pid!), true, 'delayed generation registration must prevent killing same-owner PID mismatch');
  }
});
