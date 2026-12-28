import {assignWorkerEnv, runWslWorker} from './worker-pool-wsl.ts';
import {safeWorkerExtraEnv} from './worker-pool-defaults.ts';
import fs from 'node:fs';
import path from 'node:path';
import {spawn, type ChildProcess, type SpawnOptions} from 'node:child_process';
import {applyNonInteractiveGitEnv, type Config} from './config.ts';
import type {Engine, Profile} from './types.ts';
import type {WorkerLiveTelemetry, WorkerTimeoutKind, WorkerWorkspaceMode} from './worker-pool-schema.ts';
import {WorkerStreamTelemetryTracker} from './worker-stream-telemetry.ts';
import {buildAgyReadOnlySettings} from './sidecar-audit.ts';
import {validateGeminiPrintProfileBinding} from './sidecar-audit-context.ts';
import {childScratchBase} from './ephemeral-scratch.ts';
import {killWorkerProcessTree} from './worker-pool-git.ts';

export interface WorkerEngineExecInput {
  batchId: string;
  workerId: string;
  linkIgnoredDirs?: string[];
  wslDistro?: string;
  extraEnv?: Record<string, string>;
  label: string;
  engine: Engine;
  profile: Profile;
  model: string;
  effort: string;
  workspaceMode: WorkerWorkspaceMode;
  cwd: string;
  scratchRoot: string;
  prompt: string;
  timeoutMs: number;
  idleTimeoutMs?: number;
  toolIdleTimeoutMs?: number;
  onTelemetry?: (telemetry: WorkerLiveTelemetry) => void;
  signal: AbortSignal;
  onChild: (child: ChildProcess | null) => void;
}

export interface WorkerEngineExecOutput {
  rawOutput: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  exitSignal: string | null;
  timedOut: boolean;
  timeoutKind?: WorkerTimeoutKind | null;
  telemetry?: WorkerLiveTelemetry | null;
  activityLog?: string;
  streaming?: boolean;
  aborted: boolean;
}

export type WorkerEngineExecutor = (input: WorkerEngineExecInput) => Promise<WorkerEngineExecOutput>;

const MAX_WORKER_STREAM_BYTES = 1024 * 1024;

function appendBounded(current: string, chunk: string, limit: number): string {
  if (current.length >= limit) return current;
  return current + chunk.slice(0, limit - current.length);
}

/**
 * Resolves the verified base root for ephemeral worker scratch / worktrees, failing closed
 * when strict storage policy is configured and cannot be validated.
 */
export function resolveWorkerPoolScratchBase(cfg: Config): string {
  return childScratchBase(cfg, 'worker-pool');
}

/**
 * Builds an isolated per-worker environment:
 * - Strips Cohavero control tokens (`AW_TASK_PROXY_TOKEN`, `COHAVERO_*`).
 * - Gives every worker its OWN `TEMP` / `TMP` directory (never shared with other workers).
 * - For Codex: shares read-only `auth.json` via `CODEX_HOME = profile.path` while assigning a
 *   unique per-worker `CODEX_SQLITE_HOME` so concurrent workers on the same account never hit
 *   `SQLITE_BUSY`.
 */
export function buildIsolatedWorkerEnv(params: {
  engine: Engine;
  profilePath: string;
  tempDir: string;
  linkIgnoredDirs?: string[];
  sqliteHome?: string;
  pycacheDir?: string;
  extraEnv?: Record<string, string>;
}): NodeJS.ProcessEnv {
  const pycache = params.pycacheDir ?? path.join(params.tempDir, 'pycache');
  fs.mkdirSync(pycache, {recursive: true});
  const env: NodeJS.ProcessEnv = {...process.env};
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper === 'AW_TASK_PROXY_TOKEN' ||
      upper.startsWith('COHAVERO_') ||
      upper === 'CODEX_HOME' ||
      upper === 'CODEX_SQLITE_HOME' ||
      upper === 'CLAUDE_CONFIG_DIR' ||
      upper === 'CLAUDE_CODE_FORCE_SESSION_PERSISTENCE' ||
      upper === 'CLAUDE_CODE_SESSION_ID' ||
      upper === 'GEMINI_CLI_HOME' ||
      upper === 'ANTIGRAVITY_CLI_HOME'
    ) {
      delete env[key];
    }
  }
  assignWorkerEnv(env, safeWorkerExtraEnv(params.extraEnv));
  assignWorkerEnv(env, {
    TEMP: params.tempDir,
    TMP: params.tempDir,
    TMPDIR: params.tempDir,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPYCACHEPREFIX: pycache,
    PYTHONIOENCODING: 'utf-8',
  });
  if (params.linkIgnoredDirs?.some(dir => dir.toLowerCase() === 'node_modules')) {
    for (const key of Object.keys(env)) if (/^npm_config_(offline|audit)$/i.test(key)) delete env[key];
    env.npm_config_offline = 'true';
    env.NPM_CONFIG_AUDIT = 'false';
  }
  if (params.engine === 'codex') {
    env.CODEX_HOME = params.profilePath;
    if (params.sqliteHome) {
      env.CODEX_SQLITE_HOME = params.sqliteHome;
    }
  } else if (params.engine === 'claude') {
    env.CLAUDE_CONFIG_DIR = params.profilePath;
  }
  return applyNonInteractiveGitEnv(env);
}

/**
 * Builds scoped Gemini (`agy`) permissions strictly limited to the worker's worktree
 * (plus read access to scratch brief), denying subagents/swarms/workflows and secret files.
 */
export function buildAgyWorktreeSettings(
  worktreeCwd: string,
  scratchRoot: string,
): {permissions: {allow: string[]; deny: string[]}} {
  const allow: string[] = [];
  const rootScoped = new Set(['list_dir', 'find_by_name', 'grep_search']);
  const addScoped = (tools: string[], dirPath: string) => {
    const resolved = path.resolve(dirPath);
    const bases = [resolved];
    try {
      const real = fs.realpathSync(resolved);
      if (real && !bases.includes(real)) bases.push(real);
    } catch {}
    const variants: string[] = [];
    for (const base of bases) {
      const cleanWin = base.replace(/[\\/]+$/, '') || base;
      const cleanPosix = cleanWin.replaceAll('\\', '/');
      if (!variants.includes(cleanPosix)) variants.push(cleanPosix);
      if (!variants.includes(cleanWin)) variants.push(cleanWin);
    }
    for (const tool of tools) {
      for (const v of variants) {
        const sep = v.includes('\\') ? '\\' : '/';
        if (rootScoped.has(tool)) {
          allow.push(`${tool}(${v})`);
        }
        allow.push(`${tool}(${v}${sep}**)`);
      }
    }
  };

  addScoped(['read_file', 'write_file', 'edit_file', 'list_dir', 'find_by_name', 'grep_search'], worktreeCwd);
  addScoped(['read_file'], scratchRoot);

  const winSecretDenies =
    process.platform === 'win32'
      ? [
          'read_file(**\\.env)',
          'read_file(**\\.env.*)',
          'read_file(**\\auth.json)',
          'read_file(**\\.credentials.json)',
          'read_file(**\\.ssh\\**)',
        ]
      : [];

  return {
    permissions: {
      allow: Array.from(new Set(allow)),
      deny: [
        'run_workflow(*)',
        'invoke_subagent(*)',
        'define_subagent(*)',
        'swarm(*)',
        'schedule(*)',
        'manage_task(*)',
        'read_file(**/.env)',
        'read_file(**/.env.*)',
        'read_file(**/auth.json)',
        'read_file(**/.credentials.json)',
        'read_file(**/.ssh/**)',
        ...winSecretDenies,
      ],
    },
  };
}

type CliLauncher = (bin: string, args: string[], options: SpawnOptions) => ChildProcess;

export function runWorkerCli(params: Pick<WorkerEngineExecInput,
  'engine' | 'cwd' | 'timeoutMs' | 'idleTimeoutMs' | 'toolIdleTimeoutMs' | 'signal' | 'onChild' | 'onTelemetry'> & {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  stdinText: string;
}, start: CliLauncher = spawn): Promise<WorkerEngineExecOutput> {
  return new Promise((resolve) => {
    if (params.signal.aborted) {
      resolve({rawOutput: '', stdout: '', stderr: '', exitCode: null, exitSignal: null, timedOut: false, aborted: true});
      return;
    }

    let stderr = '';
    let timeoutKind: WorkerTimeoutKind | null = null;
    let idleTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    let aborted = false;
    let settled = false;
    let lastSent: WorkerLiveTelemetry | undefined;
    let lastSentAt = 0;
    const tracker = new WorkerStreamTelemetryTracker(params.engine, data => {
      const now = Date.now();
      if (lastSent && lastSent.phase === data.phase && lastSent.lastTool === data.lastTool &&
          lastSent.openTools === data.openTools && now - lastSentAt < 1000) return;
      lastSent = data;
      lastSentAt = now;
      params.onTelemetry?.(data);
    });

    const child = start(params.bin, params.args, {
      cwd: params.cwd,
      env: params.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const finish = (exitCode: number | null, exitSignal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      clearTimeout(closeTimer);
      params.signal.removeEventListener('abort', onAbort);
      tracker.flush();
      params.onChild(null);
      resolve({
        rawOutput: tracker.extractFinalText(), stdout: tracker.diagnosticOutput(), stderr,
        exitCode, exitSignal, timedOut: timeoutKind !== null, timeoutKind, aborted,
        telemetry: tracker.snapshot(), activityLog: tracker.formatActivityLog(), streaming: tracker.isStreaming(),
      });
    };

    const teardown = async () => {
      clearTimeout(timer);
      clearTimeout(idleTimer);
      await killWorkerProcessTree(child);
      if (settled) return;
      // Inherited stdio can keep 'close' pending after the process has exited.
      closeTimer = setTimeout(() => {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(child.exitCode, child.signalCode);
      }, 2000);
    };
    const onAbort = () => {
      if (settled || aborted || timeoutKind) return;
      aborted = true;
      void teardown();
    };

    const expire = (kind: WorkerTimeoutKind) => {
      if (settled || aborted || timeoutKind) return;
      timeoutKind = kind;
      void teardown();
    };
    const timer = setTimeout(() => expire('wall_clock'), params.timeoutMs);
    timer.unref?.();
    const resetIdle = () => {
      const idle = params.idleTimeoutMs;
      if (!idle || idle <= 0 || settled || aborted || timeoutKind) return;
      clearTimeout(idleTimer);
      const wait = tracker.hasOpenTools() ? Math.max(idle, params.toolIdleTimeoutMs ?? idle) : idle;
      idleTimer = setTimeout(() => expire(tracker.hasOpenTools() ? 'tool_idle' : 'idle'), wait);
      idleTimer.unref?.();
    };
    resetIdle();

    params.signal.addEventListener('abort', onAbort, {once: true});

    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (tracker.feedChunk(chunk) || (tracker.acceptsPlainOutput() && chunk.trim())) resetIdle();
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = appendBounded(stderr, chunk, MAX_WORKER_STREAM_BYTES);
      if (tracker.acceptsPlainOutput() && chunk.trim()) resetIdle();
    });
    child.on('error', (err) => {
      stderr = appendBounded(stderr, `\n${String(err?.message || err)}`, MAX_WORKER_STREAM_BYTES);
      finish(null, null);
    });
    child.on('close', (code, sig) => finish(code, sig));
    child.stdin?.on('error', () => { /* An early CLI exit can close the prompt pipe. */ });
    params.onChild(child);

    try {
      if (params.stdinText) {
        child.stdin?.end(params.stdinText, 'utf8');
      } else {
        child.stdin?.end();
      }
    } catch {}
  });
}

export function createDefaultWorkerExecutor(cfg: Config, start: CliLauncher = spawn): WorkerEngineExecutor {
  return async (input) => {
    if (input.wslDistro) return runWslWorker(input, cfg.workerPool);
    const tempDir = path.join(input.scratchRoot, 'tmp');
    const sqliteHome = path.join(input.scratchRoot, 'sqlite');
    const outputFile = path.join(input.scratchRoot, 'last-message.txt');
    fs.mkdirSync(tempDir, {recursive: true});
    fs.mkdirSync(sqliteHome, {recursive: true});

    if (input.engine === 'codex') {
      const env = buildIsolatedWorkerEnv({
        engine: 'codex',
        extraEnv: input.extraEnv,
        linkIgnoredDirs: input.linkIgnoredDirs,
        profilePath: input.profile.path,
        tempDir,
        sqliteHome,
      });
      const sandboxMode = input.workspaceMode === 'worktree' ? 'workspace-write' : 'read-only';
      const args = [
        'exec',
        '--json',
        '--ephemeral',
        '--ignore-user-config',
        '--ignore-rules',
        '--sandbox',
        sandboxMode,
        '--skip-git-repo-check',
        '--color',
        'never',
        '-C',
        input.cwd,
        '--model',
        input.model,
        ...(input.effort ? ['-c', `model_reasoning_effort="${input.effort}"`] : []),
        '-c',
        'mcp_servers={}',
        '-c',
        'approval_policy="never"',
        // On Windows, unelevated sandbox is verified for concurrent multi-worker workspace-write in git worktrees.
        ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []),
        '-o',
        outputFile,
        '-',
      ];
      const res = await runWorkerCli({
        ...input,
        bin: cfg.codex,
        args,
        env,
        stdinText: input.prompt,
      }, start);
      let fileText = '';
      try {
        if (fs.existsSync(outputFile)) fileText = fs.readFileSync(outputFile, 'utf8');
      } catch {}
      return {...res, rawOutput: fileText.trim() || res.rawOutput};
    }

    if (input.engine === 'claude') {
      const env = buildIsolatedWorkerEnv({
        engine: 'claude',
        extraEnv: input.extraEnv,
        linkIgnoredDirs: input.linkIgnoredDirs,
        profilePath: input.profile.path,
        tempDir,
      });
      const emptyMcpFile = path.join(input.scratchRoot, 'empty-mcp.json');
      fs.writeFileSync(emptyMcpFile, JSON.stringify({mcpServers: {}}), 'utf8');
      const isWrite = input.workspaceMode === 'worktree';
      const args = [
        '-p',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--mcp-config',
        emptyMcpFile,
        '--permission-prompts',
        'none',
        '--no-chrome',
        '--disable-slash-commands',
        ...(isWrite
          ? ['--permission-mode', 'acceptEdits', '--tools', 'Read,Edit,Write,Glob,Grep,Bash', '--disallowedTools', 'WebFetch,WebSearch']
          : ['--safe-mode', '--permission-mode', 'plan', '--tools', 'Read,Glob,Grep,Bash', '--disallowedTools', 'Edit,Write,NotebookEdit,WebFetch,WebSearch']),
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        input.model,
        ...(input.effort ? ['--effort', input.effort] : []),
      ];
      return runWorkerCli({
        ...input,
        bin: cfg.claude,
        args,
        env,
        stdinText: input.prompt,
      }, start);
    }

    // Gemini (`agy --no-server --print`)
    if (!cfg.gemini) {
      throw new Error('Gemini executable (agy) is not configured in config.json.');
    }
    const binding = validateGeminiPrintProfileBinding(input.profile);
    const env = buildIsolatedWorkerEnv({
      engine: 'gemini',
      extraEnv: input.extraEnv,
      linkIgnoredDirs: input.linkIgnoredDirs,
      profilePath: input.profile.path,
      tempDir,
    });
    assignWorkerEnv(env, {
      USERPROFILE: binding.profileHome,
      HOME: binding.profileHome,
      ...(binding.homedrive && {HOMEDRIVE: binding.homedrive}),
      ...(binding.homepath && {HOMEPATH: binding.homepath}),
    });

    const timeoutSec = Math.max(15, Math.ceil(input.timeoutMs / 1000));
    let agyPromptArg = input.prompt;
    const extraDirs: string[] = [];
    if (input.prompt.length > 6000) {
      const briefFile = path.join(input.scratchRoot, 'worker-brief.md');
      fs.writeFileSync(briefFile, input.prompt, 'utf8');
      extraDirs.push('--add-dir', input.scratchRoot);
      agyPromptArg = `Read the full task brief in ${briefFile} and execute it strictly within your working directory.`;
    }
    const settingsFile = path.join(input.scratchRoot, 'agy-worker-settings.json');
    const settings =
      input.workspaceMode === 'worktree'
        ? buildAgyWorktreeSettings(input.cwd, input.scratchRoot)
        : buildAgyReadOnlySettings(input.cwd, input.scratchRoot);
    fs.writeFileSync(settingsFile, JSON.stringify(settings), 'utf8');

    const args = [
      '--no-server',
      '--mode',
      input.workspaceMode === 'worktree' ? 'auto' : 'plan',
      ...(input.workspaceMode === 'read_only' ? ['--sandbox'] : []),
      '--disable-slash-commands',
      '--settings',
      settingsFile,
      ...extraDirs,
      '--output-format',
      'stream-json',
      '--model',
      input.model,
      ...(input.effort ? ['--effort', input.effort] : []),
      '--print-timeout',
      `${timeoutSec}s`,
      '--print',
      agyPromptArg,
    ];
    return runWorkerCli({
      ...input,
      bin: cfg.gemini,
      args,
      env,
      stdinText: '',
    }, start);
  };
}
