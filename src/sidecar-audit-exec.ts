import {spawn, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {buildAgyPermissionSettings} from './agy-settings.ts';
import {childEnv, type Config} from './config.ts';
import {resolveAuditScratchRoot} from './ephemeral-scratch.ts';
import {guardPostExitPipeClose, killProcessTree} from './process-lifecycle.ts';
import {validateGeminiPrintProfileBinding} from './sidecar-audit-context.ts';
import {AUDIT_VERDICT_JSON_SCHEMA} from './sidecar-audit-schema.ts';
import type {Store} from './store.ts';
import type {Engine, Profile} from './types.ts';
import {effectiveCodexServiceTier, type WorkerServiceTier} from './worker-pool-constants.ts';

export interface SidecarEngineExecInput {
  scratchRoot?: string;
  auditId: string;
  engine: Engine;
  profile: Profile;
  model: string;
  effort: string;
  serviceTier?: WorkerServiceTier | '';
  cwd: string;
  prompt: string;
  timeoutMs: number;
  signal: AbortSignal;
  onChild?: (child: ChildProcess) => void;
}

export interface SidecarEngineExecOutput {
  rawOutput: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  exitSignal?: NodeJS.Signals | null;
  timedOut?: boolean;
  aborted?: boolean;
}

export type SidecarEngineExecutor = (input: SidecarEngineExecInput) => Promise<SidecarEngineExecOutput>;

const MAX_BUFFER_CHARS = 1024 * 1024;
const MAX_CONFIRMED_STEERS_TO_LOAD = 40;
const MAX_STEER_ACCUMULATED_CHARS = 8_000;

/**
 * Collects the base direct owner prompt together with the latest confirmed in-turn `steered` /
 * `steered_completed` owner clarifications belonging to that same turn in chronological order
 * (R2-P1-05, R3-P1-03, R3-P2-01, R4-P2-03), without altering `latestOwnerInstructionId`
 * task-authority semantics and WITHOUT loading older conversation history bodies (`store.messages()`).
 *
 * Uses `message_journal` (`(conversation_id, rowid > baseRowid)`) to locate the exact upper turn
 * boundary (first newer standalone owner prompt) and then selects the latest confirmed steers in
 * reverse order (`ORDER BY rowid DESC LIMIT N+1`) so >200 steers never drop the newest clarification
 * and any omitted earlier clarifications are flagged explicitly.
 */
export function collectOwnerPromptWithSteers(
  store: Store,
  conversationId: string,
  baseOwnerId: string | null,
  fallbackTask: string,
): {baseText: string; steers: string[]; earlierSteersOmitted: boolean} {
  const baseMsg = baseOwnerId ? store.message(baseOwnerId) : undefined;
  if (!baseMsg) return {baseText: (fallbackTask || '').trim(), steers: [], earlierSteersOmitted: false};
  const baseText = (baseMsg.text || '').trim() || (fallbackTask || '').trim();
  const baseTurnId = baseMsg.nativeTurnId || '';
  if (!baseTurnId) return {baseText, steers: [], earlierSteersOmitted: false};

  let reversedSteerIds: string[] = [];
  let earlierSteersOmitted = false;
  try {
    const basePos = store.db
      .prepare('SELECT rowid FROM message_journal WHERE id = ? AND conversation_id = ?')
      .get(baseMsg.id, conversationId) as {rowid: number} | undefined;
    if (basePos && typeof basePos.rowid === 'number') {
      // 1. Find exact end boundary of this turn (first newer standalone non-steer direct owner prompt)
      const boundaryRow = store.db
        .prepare(
          `SELECT rowid
           FROM message_journal
           WHERE conversation_id = ?
             AND rowid > ?
             AND json_extract(data, '$.role') = 'user'
             AND coalesce(json_extract(data, '$.sender'), '') = ''
             AND coalesce(json_extract(data, '$.workId'), '') = ''
             AND coalesce(json_extract(data, '$.purpose'), '') = ''
             AND coalesce(json_extract(data, '$.status'), '') NOT LIKE 'steer%'
             AND coalesce(json_extract(data, '$.status'), '') != 'cancelled'
           ORDER BY rowid ASC
           LIMIT 1`,
        )
        .get(conversationId, basePos.rowid) as {rowid: number} | undefined;
      const upperRowid = typeof boundaryRow?.rowid === 'number' ? boundaryRow.rowid : null;

      // 2. Select only the latest confirmed steers within (baseRowid, upperRowid)
      const rows = (
        upperRowid !== null
          ? store.db
              .prepare(
                `SELECT id
                 FROM message_journal
                 WHERE conversation_id = ?
                   AND rowid > ?
                   AND rowid < ?
                   AND json_extract(data, '$.role') = 'user'
                   AND coalesce(json_extract(data, '$.sender'), '') = ''
                   AND coalesce(json_extract(data, '$.workId'), '') = ''
                   AND coalesce(json_extract(data, '$.purpose'), '') = ''
                   AND json_extract(data, '$.status') IN ('steered', 'steered_completed')
                   AND json_extract(data, '$.nativeTurnId') = ?
                 ORDER BY rowid DESC
                 LIMIT ?`,
              )
              .all(conversationId, basePos.rowid, upperRowid, baseTurnId, MAX_CONFIRMED_STEERS_TO_LOAD + 1)
          : store.db
              .prepare(
                `SELECT id
                 FROM message_journal
                 WHERE conversation_id = ?
                   AND rowid > ?
                   AND json_extract(data, '$.role') = 'user'
                   AND coalesce(json_extract(data, '$.sender'), '') = ''
                   AND coalesce(json_extract(data, '$.workId'), '') = ''
                   AND coalesce(json_extract(data, '$.purpose'), '') = ''
                   AND json_extract(data, '$.status') IN ('steered', 'steered_completed')
                   AND json_extract(data, '$.nativeTurnId') = ?
                 ORDER BY rowid DESC
                 LIMIT ?`,
              )
              .all(conversationId, basePos.rowid, baseTurnId, MAX_CONFIRMED_STEERS_TO_LOAD + 1)
      ) as Array<{id: string}>;

      if (rows.length > MAX_CONFIRMED_STEERS_TO_LOAD) {
        earlierSteersOmitted = true;
        rows.length = MAX_CONFIRMED_STEERS_TO_LOAD;
      }
      reversedSteerIds = rows.map((r) => r.id);
    }
  } catch {}

  // Load text from newest to oldest, stopping once accumulated chars already exceed the prompt budget
  const steers: string[] = [];
  let loadedChars = 0;
  for (let i = 0; i < reversedSteerIds.length; i++) {
    try {
      const steerMsg = store.message(reversedSteerIds[i]);
      const t = (steerMsg?.text || '').trim();
      if (!t) continue;
      if (steers.length > 0 && loadedChars + t.length > MAX_STEER_ACCUMULATED_CHARS) {
        earlierSteersOmitted = true;
        break;
      }
      steers.unshift(t);
      loadedChars += t.length;
    } catch {}
  }
  return {baseText, steers, earlierSteersOmitted};
}

export function sanitizedAuditEnv(cfg: Config, profilePath?: string, engine?: string): NodeJS.ProcessEnv {
  const env = childEnv(cfg, profilePath, engine);
  for (const key of Object.keys(env)) {
    if (/^(AW_|AGENT_WORKSPACE_|COHAVERO_)/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

export function runCliProcess(params: {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinText: string;
  timeoutMs: number;
  signal: AbortSignal;
  onChild?: (child: ChildProcess) => void;
  confirmExitTimeoutMs?: number;
  postExitPipeGraceMs?: number;
}): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
}> {
  return new Promise((resolve, reject) => {
    if (params.signal.aborted) {
      resolve({stdout: '', stderr: '', exitCode: null, exitSignal: null, timedOut: false, aborted: true});
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(params.bin, params.args, {
        cwd: params.cwd,
        env: params.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err);
      return;
    }
    params.onChild?.(child);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const finish = (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pipeGuard.dispose();
      params.signal.removeEventListener('abort', onAbort);
      resolve({stdout, stderr, exitCode: code, exitSignal: sig, timedOut, aborted});
    };

    const failWith = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pipeGuard.dispose();
      params.signal.removeEventListener('abort', onAbort);
      reject(err);
    };

    const pipeGuard = guardPostExitPipeClose(child, {
      graceMs: params.postExitPipeGraceMs ?? 2000,
      confirmExitTimeoutMs: params.confirmExitTimeoutMs ?? 2000,
      onForcedClose: (code, sig) => finish(code, sig),
      onUnconfirmedExit: () => {
        failWith(
          Object.assign(new Error('Auditor process termination could not be confirmed'), {
            code: 'AUDIT_TERMINATION_UNCONFIRMED',
            processStillAlive: true,
          }),
        );
      },
    });

    const onAbort = () => {
      aborted = true;
      pipeGuard.onTeardown(killProcessTree(child));
    };
    params.signal.addEventListener('abort', onAbort, {once: true});

    const timer = setTimeout(() => {
      timedOut = true;
      pipeGuard.onTeardown(killProcessTree(child));
    }, params.timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_BUFFER_CHARS) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_BUFFER_CHARS) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      const isSpawnFailure = typeof child.pid !== 'number' || child.pid <= 0;
      if (isSpawnFailure || child.exitCode !== null || child.signalCode !== null) {
        failWith(err);
        return;
      }
      // Post-spawn error (e.g. failed signal delivery) while process may still be alive:
      // keep exit observation active and route through unconfirmed teardown handling.
      pipeGuard.onTeardown(killProcessTree(child));
    });
    child.once('close', (code, sig) => finish(code, sig));

    try {
      child.stdin?.on('error', () => {});
      child.stdin?.end(params.stdinText, 'utf8');
    } catch {}
  });
}

export function readCodexWindowsSandboxMode(profilePath: string): 'elevated' | 'unelevated' | null {
  try {
    const cfgFile = path.join(profilePath, 'config.toml');
    if (!fs.existsSync(cfgFile)) return null;
    const stat = fs.statSync(cfgFile);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null;
    const lines = fs.readFileSync(cfgFile, 'utf8').split(/\r?\n/);
    let section = '';
    for (const rawLine of lines) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      const secMatch = /^\[([^\]]+)\]$/.exec(line);
      if (secMatch) {
        section = secMatch[1].trim().toLowerCase();
        continue;
      }
      if (section === 'windows') {
        const kv = /^sandbox\s*=\s*["'](elevated|unelevated)["']\s*$/i.exec(line);
        if (kv) return kv[1].toLowerCase() as 'elevated' | 'unelevated';
      } else if (!section) {
        const kv = /^windows\.sandbox\s*=\s*["'](elevated|unelevated)["']\s*$/i.exec(line);
        if (kv) return kv[1].toLowerCase() as 'elevated' | 'unelevated';
      }
    }
  } catch {}
  return null;
}

export function buildAgyReadOnlySettings(
  cwd?: string,
  scratchRoot?: string,
): {permissions: {allow: string[]; deny: string[]}} {
  return buildAgyPermissionSettings({mode: 'read_only', cwd, scratchRoot});
}

export function createDefaultEngineExecutor(cfg: Config, runCli: typeof runCliProcess = runCliProcess): SidecarEngineExecutor {
  return async (input) => {
    const ownsScratch = !input.scratchRoot;
    const scratchRoot = input.scratchRoot ?? resolveAuditScratchRoot(cfg, input.auditId);
    fs.mkdirSync(scratchRoot, {recursive: true});
    const schemaFile = path.join(scratchRoot, 'verdict-schema.json');
    const outputFile = path.join(scratchRoot, 'last-message.json');
    fs.writeFileSync(schemaFile, JSON.stringify(AUDIT_VERDICT_JSON_SCHEMA, null, 2), 'utf8');
    let spawnedChild: ChildProcess | undefined;
    const trackChild = (c: ChildProcess) => {
      spawnedChild = c;
      input.onChild?.(c);
    };

    try {
      if (input.engine === 'codex') {
        const cliServiceTier = effectiveCodexServiceTier('codex', input.profile.local, input.serviceTier);
        const env = sanitizedAuditEnv(cfg, input.profile.path, 'codex');
        Object.assign(env, {TEMP: scratchRoot, TMP: scratchRoot, CODEX_SQLITE_HOME: scratchRoot});
        const args = [
          'exec',
          '--ephemeral',
          '--ignore-user-config',
          '--ignore-rules',
          '--sandbox',
          'read-only',
          '--skip-git-repo-check',
          '--color',
          'never',
          '-C',
          input.cwd,
          '--model',
          input.model,
          ...(cliServiceTier ? ['--service-tier', cliServiceTier] : []),
          ...(input.effort ? ['-c', `model_reasoning_effort="${input.effort}"`] : []),
          '-c',
          'mcp_servers={}',
          '-c',
          'approval_policy="never"',
          ...(() => {
            const winSandbox =
              process.platform === 'win32' ? readCodexWindowsSandboxMode(input.profile.path) : null;
            return winSandbox ? ['-c', `windows.sandbox="${winSandbox}"`] : [];
          })(),
          '--output-schema',
          schemaFile,
          '-o',
          outputFile,
          '-',
        ];
        const res = await runCli({
          bin: cfg.codex,
          args,
          cwd: input.cwd,
          env,
          stdinText: input.prompt,
          timeoutMs: input.timeoutMs,
          signal: input.signal,
          onChild: trackChild,
        });
        let fileText = '';
        try {
          if (fs.existsSync(outputFile)) fileText = fs.readFileSync(outputFile, 'utf8');
        } catch {}
        return {
          rawOutput: fileText.trim() || res.stdout.trim(),
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode,
          exitSignal: res.exitSignal,
          timedOut: res.timedOut,
          aborted: res.aborted,
        };
      }

      if (input.engine === 'claude') {
        const env = sanitizedAuditEnv(cfg, input.profile.path, 'claude');
        Object.assign(env, {TEMP: scratchRoot, TMP: scratchRoot});
        delete env.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE;
        const emptyMcpFile = path.join(scratchRoot, 'empty-mcp.json');
        fs.writeFileSync(emptyMcpFile, JSON.stringify({mcpServers: {}}), 'utf8');
        const args = [
          '-p',
          '--no-session-persistence',
          '--safe-mode',
          '--strict-mcp-config',
          '--mcp-config',
          emptyMcpFile,
          '--permission-prompts',
          'none',
          '--no-chrome',
          '--disable-slash-commands',
          '--permission-mode',
          'plan',
          '--tools',
          'Read,Glob,Grep,Bash',
          '--allowedTools',
          'Read,Glob,Grep,Bash(git diff:*),Bash(git status:*),Bash(git log:*),Bash(git show:*)',
          '--disallowedTools',
          'Edit,Write,NotebookEdit,WebFetch,WebSearch',
          '--output-format',
          'json',
          '--json-schema',
          JSON.stringify(AUDIT_VERDICT_JSON_SCHEMA),
          '--model',
          input.model,
          ...(input.effort ? ['--effort', input.effort] : []),
        ];
        const res = await runCli({
          bin: cfg.claude,
          args,
          cwd: input.cwd,
          env,
          stdinText: input.prompt,
          timeoutMs: input.timeoutMs,
          signal: input.signal,
          onChild: trackChild,
        });
        return {
          rawOutput: res.stdout.trim(),
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode,
          exitSignal: res.exitSignal,
          timedOut: res.timedOut,
          aborted: res.aborted,
        };
      }

      // Gemini (`agy --print`) - strict profile & appDataDir binding (G152-P1-08)
      if (!cfg.gemini) {
        throw new Error('Gemini executable (agy) is not configured in config.json.');
      }
      const binding = validateGeminiPrintProfileBinding(input.profile);
      const env = sanitizedAuditEnv(cfg);
      Object.assign(env, {TEMP: scratchRoot, TMP: scratchRoot});
      env.USERPROFILE = binding.profileHome;
      env.HOME = binding.profileHome;
      if (binding.homedrive) env.HOMEDRIVE = binding.homedrive;
      if (binding.homepath) env.HOMEPATH = binding.homepath;

      const timeoutSec = Math.max(15, Math.ceil(input.timeoutMs / 1000));
      let agyPromptArg = input.prompt;
      const extraDirs: string[] = [];
      if (input.prompt.length > 6000) {
        const briefFile = path.join(scratchRoot, 'audit-brief.md');
        fs.writeFileSync(briefFile, input.prompt, 'utf8');
        extraDirs.push('--add-dir', scratchRoot);
        agyPromptArg = `Read the full independent read-only audit brief in ${briefFile} and run the review strictly according to its rules, returning valid JSON matching the schema.`;
      }
      const settingsFile = path.join(scratchRoot, 'agy-readonly-settings.json');
      fs.writeFileSync(settingsFile, JSON.stringify(buildAgyReadOnlySettings(input.cwd, scratchRoot)), 'utf8');
      const args = [
        '--mode',
        'plan',
        '--sandbox',
        '--settings',
        settingsFile,
        ...extraDirs,
        '--output-format',
        'json',
        '--json-schema',
        schemaFile,
        '--model',
        input.model,
        ...(input.effort ? ['--effort', input.effort] : []),
        '--print-timeout',
        `${timeoutSec}s`,
        '--print',
        agyPromptArg,
      ];
      const res = await runCli({
        bin: cfg.gemini,
        args,
        cwd: input.cwd,
        env,
        stdinText: '',
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        onChild: trackChild,
      });
      return {
        rawOutput: res.stdout.trim(),
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
        exitSignal: res.exitSignal,
        timedOut: res.timedOut,
        aborted: res.aborted,
      };
    } finally {
      if (ownsScratch && (!spawnedChild || spawnedChild.exitCode !== null || spawnedChild.signalCode !== null)) {
        try {
          fs.rmSync(scratchRoot, {recursive: true, force: true});
        } catch {}
      }
    }
  };
}
