import {normalizeWorkerContext} from './worker-context-input.ts';
import {backfillPitfallsFromAuditRuns, ingestAuditFindingsPitfalls, installPitfallsInboxSchema} from './pitfalls-inbox.ts';
import {collectWorkerContext} from './worker-context-delivery.ts';
import {resolveAuditScratchRoot, trackChildScratch} from './ephemeral-scratch.ts';
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {spawn, type ChildProcess} from 'node:child_process';
import {Readable} from 'node:stream';
import type {Capacity} from './capacity.ts';
import type {Config} from './config.ts';
import {childEnv} from './config.ts';
import {guardPostExitPipeClose, killProcessTree, waitForChildExitConfirmation} from './process-lifecycle.ts';
import type {Store} from './store.ts';
import type {WorkspaceMail} from './workspace-mail.ts';
import type {OwnerTasks} from './owner-tasks.ts';
import type {LiveModelCatalogService} from './live-model-catalog.ts';
import type {Conversation, Engine, Message, Profile} from './types.ts';
import {profiles as readProfiles} from './catalog.ts';
import {dataLimits} from './data-limits.ts';
import {receiveAttachment} from './attachment-storage.ts';
import {contentDatabasePath} from './storage-objects.ts';
import {sqliteStorageWritesEnabled} from './content-storage.ts';
import {CommandRejectedError, isSqliteBusyError} from './command-errors.ts';
import {isLaneEffectivelyStopped, isProjectStoppedInDb} from './owner-stop-store.ts';
import {computeFallbackStopRevision, verifyLegacyWakeFreshness} from './sidecar-audit-stop-guard.ts';
import {SYSTEM_SENDER_AUDIT} from './system-facts.ts';
import {registerDrainChild, type DrainChild, type DrainMember} from './service-lifecycle.ts';
import {latestOwnerInstructionId, type SelfContinueReceipt} from './manual-self-continue.ts';
import {
  AUDIT_VERDICT_JSON_SCHEMA,
  DEFAULT_AUDIT_TIMEOUT_MS,
  DEFAULT_MAX_AUDIT_ROUNDS,
  EXTENDED_AUDIT_TIMEOUT_MS,
  MAX_ALLOWED_AUDIT_ROUNDS,
  MAX_AUDIT_TIMEOUT_SECONDS,
  MIN_AUDIT_TIMEOUT_SECONDS,
  auditRecordToCard,
  parseAndValidateAuditVerdict,
  redactAuditSecrets,
  type ActiveSidecarAuditSummary,
  type SidecarAuditCardSummary,
  type SidecarAuditRunRecord,
  type SidecarAuditStatus,
  type SidecarAuditVerdict,
  type SidecarAuditWakeState,
  type SidecarGitCanaryStatus,
  type StartSidecarAuditRequest,
} from './sidecar-audit-schema.ts';
import {
  buildSidecarAuditPrompt,
  captureGitContext,
  checkGitCanary,
  prefetchAuditCatalogs,
  resolveAuditTargetSync,
  resolveAuditWorkdir,
  validateGeminiPrintProfileBinding,
  type AuditTargetResolution,
  type GitAuditSnapshot,
} from './sidecar-audit-context.ts';

export interface SidecarEngineExecInput {
  scratchRoot?: string;
  auditId: string;
  engine: Engine;
  profile: Profile;
  model: string;
  effort: string;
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

export interface SidecarAuditDeps {
  cfg: Config;
  store: Store;
  capacity?: Capacity;
  getActiveProfileLoads?: () => ReadonlyMap<string, number>;
  workspaceMail: WorkspaceMail;
  ownerTasks: OwnerTasks;
  liveModelCatalog?: LiveModelCatalogService;
  allProfiles?: () => Profile[];
  isLaneStopped: (c: Conversation) => boolean;
  isProjectStopped: (c: Pick<Conversation, 'id' | 'project'>) => boolean;
  stopRevision?: (c: Conversation) => string | null;
  notify: (chatId: string, list?: boolean) => void;
  event: (chatId: string, type: string, title: string, value?: any) => void;
  triggerPump: (chatId: string) => void;
  execEngine?: SidecarEngineExecutor;
  timeoutMs?: number;
  defaultMaxRounds?: number;
  maxConcurrentGlobal?: number;
}

interface ActiveRun {
  auditId: string;
  profileId: string;
  conversationId: string;
  initiator: 'agent' | 'owner';
  taskId: string | null;
  summary: ActiveSidecarAuditSummary;
  finished?: boolean;
  unconfirmedExit?: boolean;
  controller: AbortController;
  child?: ChildProcess;
  drainChild?: DrainChild;
  cancelReason?: string;
  done: Promise<void>;
}

interface PendingReservation {
  id: string;
  conversationId: string;
  originScopeId: string;
  intentKey: string;
  requestHash: string;
  initiator: 'agent' | 'owner';
  taskId: string | null;
  revokedReason?: string;
  done: Promise<{record: SidecarAuditRunRecord; duplicate: boolean}>;
  resolve: (value: {record: SidecarAuditRunRecord; duplicate: boolean}) => void;
  reject: (err: unknown) => void;
}

interface PendingAuditTranscript {
  rec: SidecarAuditRunRecord;
  content: Buffer;
  /** True ONLY when `content` was generated for an already-cancelled run with partial output (R7-P1-01). */
  matchesCancelledRun: boolean;
  /** Single-flight guard preventing duplicate attachment creation across overlapping flush & cancel calls. */
  inFlight?: Promise<{ok: true; attachmentId: string} | {ok: false; busy: boolean}>;
}

interface PendingFinalization {
  auditId: string;
  conversationId: string;
  initiator: 'agent' | 'owner';
  taskId: string | null;
  committedStatus: SidecarAuditStatus;
  committedVerdict: SidecarAuditVerdict | null;
  committedError: string | null;
  gitDirtyChanged: boolean;
  gitCanaryStatus: SidecarGitCanaryStatus;
  transcriptAttachmentId: string | null;
  /** True ONLY when transcriptAttachmentId was built for an already-cancelled run with partial output (R6-P2-01, R7-P1-01). */
  transcriptMatchesCancelledRun?: boolean;
  pendingTranscript?: PendingAuditTranscript | null;
  unconfirmedExit?: boolean;
  finishedAt: string;
  wakeState: SidecarAuditWakeState;
}

interface PendingStopRevocation {
  id: string;
  conversationId: string;
  auditIds: Set<string>;
  messageIds: Set<string>;
  /** True when the initial WAL SELECT snapshot succeeded and auditIds/messageIds are exact. */
  snapshotExact: boolean;
  cutoffIso: string;
  stopRevisionAtStop: string | null;
}

const MAX_TRANSCRIPT_BYTES = 512 * 1024;
const MAX_BUFFER_CHARS = 1024 * 1024;

function deterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Backward-compatible request fingerprints (G153-P1-05 & R2-P2-01):
 * - v1Hash matches G152 canonical fields (without `workdir` / `timeoutSeconds`).
 * - v2Hash matches G153 R1/R2 canonical fields (with `workdir` and `timeoutSeconds`).
 * Requests without `workdir`/`timeoutSeconds` write v1Hash canonically and recognize BOTH
 * v1Hash (G152) and v2Hash (intermediate G153 R1) as exact duplicates.
 */
function hashRequestVersions(
  req: StartSidecarAuditRequest,
  effectiveCwd: string,
): {canonicalHash: string; v1Hash: string; v2Hash: string; hasV2Options: boolean} {
  const base = {
    engine: (req.engine || '').trim().toLowerCase(),
    profile: (req.profile || '').trim(),
    model: (req.model || '').trim().toLowerCase(),
    effort: (req.effort || '').trim().toLowerCase(),
    goal: (req.goal || '').trim(),
    scope: (req.scope || '').trim(),
    criteria: (req.criteria || []).map((c) => c.trim()).filter(Boolean),
    ...normalizeWorkerContext(req),
    focusFiles: (req.focusFiles || []).map((f) => f.trim()).filter(Boolean),
  };
  const v1Hash = createHash('sha256').update(JSON.stringify(base)).digest('hex');
  const v2Canonical = {
    ...base,
    workdir: process.platform === 'win32' ? effectiveCwd.toLowerCase() : effectiveCwd,
    timeoutSeconds: req.timeoutSeconds ?? null,
  };
  const v2Hash = createHash('sha256').update(JSON.stringify(v2Canonical)).digest('hex');
  const hasV2Options = Boolean(req.workdir && req.workdir.trim()) || req.timeoutSeconds !== undefined;
  return {
    canonicalHash: hasV2Options ? v2Hash : v1Hash,
    v1Hash,
    v2Hash,
    hasV2Options,
  };
}

function autoIntentKeyForHash(hash: string): string {
  return `auto-${createHash('sha256').update(hash).digest('hex').slice(0, 16)}`;
}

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
function collectOwnerPromptWithSteers(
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

function createCancelNotDurableError(): CommandRejectedError {
  return new CommandRejectedError(
    'SQLITE_BUSY',
    'Could not confirm audit cancellation in the database due to a transient SQLite lock; retry cancellation.',
    503,
    {retryable: true},
  );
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
  const allow: string[] = [];
  const rootScopedTools = new Set(['list_dir', 'find_by_name', 'grep_search']);
  const addScoped = (tools: string[], dirPath?: string) => {
    const raw = (dirPath || '').trim();
    if (!raw) return;
    const resolved = path.resolve(raw);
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
        if (rootScopedTools.has(tool)) {
          allow.push(`${tool}(${v})`);
        }
        allow.push(`${tool}(${v}${sep}**)`);
      }
    }
  };
  if (cwd && cwd.trim()) {
    addScoped(['read_file', 'list_dir', 'find_by_name', 'grep_search'], cwd);
    if (scratchRoot && scratchRoot.trim()) {
      addScoped(['read_file'], scratchRoot);
    }
  }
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
        'write',
        'edit',
        'write_file(*)',
        'edit_file(*)',
        'command(*)',
        'run_command(*)',
        'search_web(*)',
        'web_search',
        'fetch',
        'read_url_content(*)',
        'run_workflow(*)',
        'invoke_subagent(*)',
        'define_subagent(*)',
        'swarm(*)',
        'exit_plan_mode(*)',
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

function createDefaultEngineExecutor(cfg: Config): SidecarEngineExecutor {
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
        const res = await runCliProcess({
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
        const res = await runCliProcess({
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
      const res = await runCliProcess({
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

function rowToRecord(row: any): SidecarAuditRunRecord {
  let req: StartSidecarAuditRequest = {goal: ''};
  let verdict: SidecarAuditVerdict | null = null;
  try {
    req = JSON.parse(row.request_json);
  } catch {}
  if (row.verdict_json) {
    try {
      verdict = JSON.parse(row.verdict_json);
    } catch {}
  }
  const canaryRaw = String(row.git_canary_status || '');
  const gitDirtyChanged = Number(row.git_dirty_changed || 0) === 1;
  const gitCanaryStatus: SidecarGitCanaryStatus =
    canaryRaw === 'clean' || canaryRaw === 'changed' || canaryRaw === 'unavailable'
      ? canaryRaw
      : gitDirtyChanged
        ? 'changed'
        : 'unavailable';
  const wakeRaw = String(row.wake_state || 'none');
  const wakeState: SidecarAuditWakeState =
    wakeRaw === 'pending' || wakeRaw === 'delivered' || wakeRaw === 'skipped' ? wakeRaw : 'none';
  return {
    id: row.id,
    conversationId: row.conversation_id,
    projectId: row.project_id,
    originScopeId: row.origin_scope_id,
    taskId: row.task_id ?? null,
    ownerInputId: row.owner_input_id ?? null,
    intentKey: row.intent_key,
    requestHash: row.request_hash,
    initiator: row.initiator,
    roundNumber: Number(row.round_number || 1),
    maxRounds: Number(row.max_rounds || DEFAULT_MAX_AUDIT_ROUNDS),
    engine: row.engine,
    profile: row.profile,
    model: row.model,
    modelLabel: row.model_label,
    effort: row.effort || '',
    status: row.status,
    verdictKind: row.verdict_kind ?? null,
    countP0: Number(row.count_p0 || 0),
    countP1: Number(row.count_p1 || 0),
    countP2: Number(row.count_p2 || 0),
    gitDirtyChanged,
    gitCanaryStatus,
    wakeState,
    workdir: row.workdir ?? null,
    stopRevision: row.stop_revision ?? null,
    cardMessageId: row.card_message_id ?? null,
    transcriptAttachmentId: row.transcript_attachment_id ?? null,
    request: req,
    verdict,
    errorMessage: row.error_message ?? null,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? null,
  };
}

function cardFallbackText(card: SidecarAuditCardSummary): string {
  const target = `${card.modelLabel}${card.effort ? ` · ${card.effort}` : ''}`;
  if (card.status === 'running' || card.status === 'stopping') {
    return `Audit (${target}, round ${card.round}/${card.maxRounds}): running...`;
  }
  if (card.status === 'completed' && card.verdict) {
    const verdictLabel =
      card.verdict === 'approved'
        ? 'Approved'
        : card.verdict === 'blocked'
          ? 'Blocked'
          : 'Changes requested';
    return `Audit (${target}, round ${card.round}/${card.maxRounds}): ${verdictLabel} (${card.counts.p0} P0 / ${card.counts.p1} P1 / ${card.counts.p2} P2). ${card.summary || ''}`.trim();
  }
  return `Audit (${target}, round ${card.round}/${card.maxRounds}): ${card.status}${card.errorMessage ? ` - ${card.errorMessage}` : ''}`;
}

function buildWakeMessageText(rec: SidecarAuditRunRecord): string {
  const header = `Sidecar audit finished (${rec.modelLabel}${rec.effort ? ` · ${rec.effort}` : ''}, round ${rec.roundNumber}/${rec.maxRounds}, auditId=${rec.id}).`;
  const lines: string[] = [header];

  if (rec.gitDirtyChanged) {
    lines.push('WARNING: git canary detected working tree changes during the read-only audit! Check git status / git diff before continuing.');
  }

  if (rec.status === 'completed' && rec.verdict) {
    lines.push(
      `Verdict: ${rec.verdict.verdict} (${rec.countP0} P0, ${rec.countP1} P1, ${rec.countP2} P2).`,
      `Auditor summary: ${rec.verdict.summary}`,
    );
    if (rec.verdict.findings.length > 0) {
      lines.push('', 'Audit findings:');
      for (const f of rec.verdict.findings) {
        const loc = [f.file, f.lines].filter(Boolean).join(':');
        lines.push(
          `- [${f.severity}] ${f.id}: ${f.title}${loc ? ` (${loc})` : ''}`,
          `  Issue: ${f.issue}`,
          ...(f.evidence ? [`  Evidence: ${f.evidence}`] : []),
          ...(f.suggestedFix ? [`  Suggested fix: ${f.suggestedFix}`] : []),
        );
      }
    }
    if (rec.verdict.checksNotes) {
      lines.push('', `Auditor check notes: ${rec.verdict.checksNotes}`);
    }
    if (rec.verdict.verdict === 'approved' && rec.countP0 === 0 && rec.countP1 === 0) {
      lines.push(
        '',
        'Audit approved with no P0/P1 findings. If only minor P2 items remain, fix them optionally or note the outcome, run final checks, and report completion to the owner (report_task completed).',
      );
    } else if (rec.roundNumber >= rec.maxRounds) {
      lines.push(
        '',
        `Audit round limit reached (${rec.roundNumber}/${rec.maxRounds}). Fix confirmed findings, run tests, and submit the final report to the owner without starting another audit round.`,
      );
    } else {
      lines.push(
        '',
        `Fix confirmed P0/P1 findings and verify with tests. You may run one final re-check round if needed (remaining round ${rec.roundNumber + 1}/${rec.maxRounds}); if only P2 items remain, finish without an extra round.`,
      );
    }
  } else {
    lines.push(
      `Status: ${rec.status}${rec.errorMessage ? ` - ${rec.errorMessage}` : ''}.`,
      'Review the audit failure cause and include it in the final report to the owner if relevant.',
    );
  }
  return redactAuditSecrets(lines.join('\n'));
}

const CANCEL_DURABLE_BUDGET_MS = 3_500;
const SHUTDOWN_DURABLE_BUDGET_MS = 18_000;
const FINALIZE_INLINE_BUDGET_MS = 800;
const TRANSCRIPT_INLINE_BUDGET_MS = 1_500;

/**
 * Executes a synchronous SQLite write probe with `PRAGMA busy_timeout = 0` so a contended DB
 * returns `SQLITE_BUSY` immediately (<1 ms) instead of blocking the single-threaded Node.js HTTP
 * event loop for 15 seconds, and ALWAYS restores the prior `busy_timeout` synchronously in `finally`
 * (G153-R4-P1-02).
 */
function withNonBlockingBusyTimeout<T>(db: Store['db'], fn: () => T): T {
  let prev = 15000;
  try {
    const row = db.prepare('PRAGMA busy_timeout').get() as {timeout?: number} | undefined;
    if (typeof row?.timeout === 'number' && Number.isFinite(row.timeout)) {
      prev = row.timeout;
    }
  } catch {}
  if (prev === 0) return fn();
  try {
    db.exec('PRAGMA busy_timeout = 0');
  } catch {
    return fn();
  }
  try {
    return fn();
  } finally {
    try {
      db.exec(`PRAGMA busy_timeout = ${prev}`);
    } catch {}
  }
}

/**
 * Retries a synchronous SQLite operation using non-blocking `PRAGMA busy_timeout = 0` probes
 * separated by async `setTimeout` backoffs up to a strict wall-clock deadline (`deadlineAt`),
 * keeping the HTTP event loop responsive for concurrent requests and guaranteeing bounded response
 * times well below the 15s browser POST timeout (G153-R4-P1-02).
 */
async function runWithAsyncBusyBudget<T>(
  db: Store['db'],
  fn: () => T,
  deadlineAt: number,
  backoffMs = [30, 60, 100, 150, 200],
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return withNonBlockingBusyTimeout(db, fn);
    } catch (err) {
      if (!isSqliteBusyError(err)) throw err;
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) throw err;
      const step = backoffMs[Math.min(attempt, backoffMs.length - 1)];
      const waitMs = Math.min(step, remaining);
      if (waitMs <= 0) throw err;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

export class SidecarAuditService {
  private readonly active = new Map<string, ActiveRun>();
  private readonly reservations = new Map<string, PendingReservation>();
  private readonly pendingFinalizations = new Map<string, PendingFinalization>();
  private readonly pendingRevocations = new Map<string, PendingStopRevocation>();
  private asyncFlushInFlight = false;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private pitfallBackfillTimer?: ReturnType<typeof setTimeout>;
  private readonly execEngine: SidecarEngineExecutor;
  private readonly explicitTimeoutMs?: number;
  private readonly defaultMaxRounds: number;
  private maxConcurrentGlobal: number;
  private shuttingDown = false;

  constructor(private readonly deps: SidecarAuditDeps) {
    installPitfallsInboxSchema(deps.store.db);
    this.execEngine = deps.execEngine ?? createDefaultEngineExecutor(deps.cfg);
    this.explicitTimeoutMs = deps.timeoutMs;
    this.defaultMaxRounds = Math.max(1, Math.min(MAX_ALLOWED_AUDIT_ROUNDS, deps.defaultMaxRounds ?? DEFAULT_MAX_AUDIT_ROUNDS));
    this.maxConcurrentGlobal = Math.max(1, Math.min(16, deps.maxConcurrentGlobal ?? 4));
  }

  getMaxConcurrentGlobal(): number {
    return this.maxConcurrentGlobal;
  }

  setMaxConcurrentGlobal(limit: number): void {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16) {
      throw new Error('auditMaxConcurrentGlobal must be an integer between 1 and 16');
    }
    this.maxConcurrentGlobal = limit;
  }

  activeGlobalCount(): number {
    return this.active.size + this.reservations.size;
  }

  private getStopRevision(c: Conversation): string | null {
    if (this.deps.stopRevision) {
      try {
        return this.deps.stopRevision(c);
      } catch {
        return null;
      }
    }
    return computeFallbackStopRevision(this.deps.store, c);
  }

  private scheduleRecoverySweep(delayMs = 1000): void {
    if (this.shuttingDown || this.recoveryTimer) return;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      if (!this.shuttingDown) {
        this.tickRecovery();
        void this.flushPendingFinalizationsAsync();
      }
    }, delayMs);
    this.recoveryTimer.unref?.();
  }

  hasActiveAudits(): boolean {
    return (
      this.active.size > 0 ||
      this.reservations.size > 0 ||
      this.pendingFinalizations.size > 0 ||
      this.hasDbPendingWakes()
    );
  }

  /**
   * Returns active sidecar audit child processes with confirmed DrainChild identities
   * so `/internal/drain-snapshot` includes them alongside regular persistent lane agents (G152-P2-01).
   */
  drainMembers(): DrainMember[] {
    const members: DrainMember[] = [];
    for (const run of this.active.values()) {
      const child = run.child;
      if (!child || child.exitCode !== null || child.signalCode !== null) continue;
      if (!run.drainChild || run.drainChild.child !== child) {
        throw Error('Native drain registration is not confirmed for sidecar audit');
      }
      members.push({
        kind: 'sidecar_audit',
        id: run.auditId,
        owner: run,
        registration: run.drainChild,
      });
    }
    return members;
  }

  /**
   * Returns a lightweight read-only display summary of the active (running/stopping) sidecar audit
   * for a conversation directly from in-memory state (O(1), zero SQLite queries).
   * Used by `/api/conversations` so the sidebar project tree and filters show active audits live.
   */
  activeSummaryForConversation(conversationId: string): ActiveSidecarAuditSummary | null {
    let latest: ActiveSidecarAuditSummary | null = null;
    for (const run of this.active.values()) {
      if (run.conversationId !== conversationId || run.finished) continue;
      if (!latest || run.summary.startedAt > latest.startedAt) {
        latest = run.summary;
      }
    }
    return latest ? {...latest} : null;
  }

  /**
   * Compact deterministic fingerprint of active unfinished sidecar audits for read cache invalidation.
   */
  activeFingerprint(): string {
    if (!this.active.size) return '';
    const rows: string[] = [];
    for (const run of this.active.values()) {
      if (run.finished) continue;
      rows.push(`${run.conversationId}:${run.summary.auditId}:${run.summary.status}:${run.summary.startedAt}`);
    }
    return rows.sort().join(';');
  }

  /**
   * Checks ONLY agent-initiated audits belonging to the specified task (G152-P1-02).
   * Manual owner UI audits stay completely independent and never block or enable `waiting_children`.
   */
  hasActiveForConversation(conversationId: string, taskId?: string): boolean {
    for (const run of this.active.values()) {
      if (
        run.conversationId === conversationId &&
        run.initiator === 'agent' &&
        Boolean(run.taskId) &&
        (!taskId || run.taskId === taskId)
      ) {
        return true;
      }
    }
    for (const res of this.reservations.values()) {
      if (
        res.conversationId === conversationId &&
        res.initiator === 'agent' &&
        Boolean(res.taskId) &&
        (!taskId || res.taskId === taskId)
      ) {
        return true;
      }
    }
    for (const pf of this.pendingFinalizations.values()) {
      if (
        pf.conversationId === conversationId &&
        pf.initiator === 'agent' &&
        Boolean(pf.taskId) &&
        (!taskId || pf.taskId === taskId)
      ) {
        return true;
      }
    }
    // Also count durable undelivered wake obligations (wake_state='pending') so a transient wake
    // write error never makes the task appear free before delivery succeeds (G153-P1-04).
    try {
      const pendingWakeRow = taskId
        ? this.deps.store.db
            .prepare(
              "SELECT 1 FROM audit_runs WHERE conversation_id = ? AND initiator = 'agent' AND task_id = ? AND wake_state = 'pending' LIMIT 1",
            )
            .get(conversationId, taskId)
        : this.deps.store.db
            .prepare(
              "SELECT 1 FROM audit_runs WHERE conversation_id = ? AND initiator = 'agent' AND task_id IS NOT NULL AND wake_state = 'pending' LIMIT 1",
            )
            .get(conversationId);
      if (pendingWakeRow) return true;
    } catch {}
    // Also treat an already-queued, unconsumed audit_resume wakeup for this task as pending
    // so report_task(waiting_children) never races with a sub-second audit completion.
    try {
      const queued = this.deps.store.queuedMessages(conversationId);
      if (
        queued.some(
          (m) =>
            m.selfContinue?.kind === 'audit_resume' &&
            Boolean(m.selfContinue.taskId) &&
            (!taskId || m.selfContinue.taskId === taskId),
        )
      ) {
        return true;
      }
    } catch {}
    return false;
  }

  listForConversation(conversationId: string, limit = 30): SidecarAuditRunRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    const rows = this.deps.store.db
      .prepare('SELECT * FROM audit_runs WHERE conversation_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(conversationId, safeLimit);
    return rows.map(rowToRecord);
  }

  get(auditId: string, conversationId?: string): SidecarAuditRunRecord | undefined {
    const row = conversationId
      ? this.deps.store.db
          .prepare('SELECT * FROM audit_runs WHERE id = ? AND conversation_id = ?')
          .get(auditId, conversationId)
      : this.deps.store.db.prepare('SELECT * FROM audit_runs WHERE id = ?').get(auditId);
    return row ? rowToRecord(row) : undefined;
  }

  private backfillAuditPitfalls(): void {
    if (this.shuttingDown || this.pitfallBackfillTimer) return;
    try {
      if (!backfillPitfallsFromAuditRuns(this.deps.store.db, 250).hasMore) return;
      this.pitfallBackfillTimer = setTimeout(() => {
        this.pitfallBackfillTimer = undefined;
        this.backfillAuditPitfalls();
      }, 10);
      this.pitfallBackfillTimer.unref?.();
    } catch { /* Leave the rolled-back batch available for the next reconciliation. */ }
  }

  /**
   * Marks interrupted running/stopping audits on startup (without re-running models):
   * - `stopping` (already cancelled by owner before restart) -> `cancelled` with wake_state='none' (G153-P1-02)
   * - `running` -> `failed` with wake_state='pending' for agent audits (G152-P1-05)
   * Then delivers any undelivered wake obligations (`wake_state = 'pending'`), including rows migrated
   * from G152 (G153-P1-01).
   */
  reconcileStaleOnStartup(): number {
    this.backfillAuditPitfalls();
    const stale = this.deps.store.db
      .prepare("SELECT * FROM audit_runs WHERE status IN ('running', 'stopping')")
      .all()
      .map(rowToRecord);
    const now = new Date().toISOString();
    for (const rec of stale) {
      const wasStopping = rec.status === 'stopping';
      const nextStatus: SidecarAuditStatus = wasStopping ? 'cancelled' : 'failed';
      const errMsg = wasStopping
        ? rec.errorMessage || 'Audit was cancelled before manager restart.'
        : 'Audit was interrupted by manager restart (no auto-retry).';
      const nextWake: SidecarAuditWakeState =
        !wasStopping && rec.initiator === 'agent' && Boolean(rec.taskId) ? 'pending' : 'none';
      this.deps.store.transaction(() => {
        this.deps.store.db
          .prepare(
            "UPDATE audit_runs SET status = ?, error_message = ?, finished_at = ?, wake_state = ? WHERE id = ? AND status IN ('running', 'stopping')",
          )
          .run(nextStatus, errMsg, now, nextWake, rec.id);
        const updated = this.get(rec.id);
        if (updated) this.syncCardMessage(updated);
      });
    }
    this.reconcilePendingWakes();
    return stale.length;
  }

  private commitFinalization(pf: PendingFinalization, activeRun?: ActiveRun): SidecarAuditRunRecord | undefined {
    return this.deps.store.transaction(() => {
      const currentRow = this.deps.store.db
        .prepare('SELECT status FROM audit_runs WHERE id = ?')
        .get(pf.auditId) as {status: SidecarAuditStatus} | undefined;
      if (!currentRow || !['running', 'stopping'].includes(currentRow.status)) {
        return this.get(pf.auditId);
      }
      const unconfirmed = Boolean(pf.unconfirmedExit || activeRun?.unconfirmedExit);
      // R2-P1-02: Re-read live cancellation state of activeRun on EVERY retry attempt so a cancel()
      // that encountered SQLITE_BUSY while writing 'stopping' can NEVER commit 'completed' or wake!
      // Preserve explicit termination uncertainty instead of masking a live auditor as cleanly cancelled.
      const liveCancelled =
        Boolean(activeRun?.controller.signal.aborted) ||
        Boolean(activeRun?.cancelReason) ||
        this.shuttingDown;
      const forceCancelled =
        !unconfirmed &&
        (currentRow.status === 'stopping' || liveCancelled) &&
        pf.committedStatus !== 'cancelled';
      const status: SidecarAuditStatus = unconfirmed
        ? 'failed'
        : forceCancelled
          ? 'cancelled'
          : pf.committedStatus;
      const verdict = unconfirmed || forceCancelled ? null : pf.committedVerdict;
      const error = unconfirmed
        ? pf.committedError || 'Auditor process termination could not be confirmed; scratch cleanup deferred until exit.'
        : forceCancelled
          ? (activeRun?.cancelReason ? redactAuditSecrets(activeRun.cancelReason) : null) ||
            pf.committedError ||
            'Cancelled'
          : pf.committedError;
      const wakeState: SidecarAuditWakeState = unconfirmed || forceCancelled ? 'none' : pf.wakeState;
      // R6-P2-01: Never attach a pre-cancel `completed/approved` transcript to a cancelled audit!
      // Only a cancelled run's own partial-output transcript (`transcriptMatchesCancelledRun`) is allowed.
      const transcriptId =
        status === 'cancelled' && !pf.transcriptMatchesCancelledRun ? null : pf.transcriptAttachmentId;

      this.deps.store.db
        .prepare(
          `UPDATE audit_runs SET
            status = ?,
            verdict_kind = ?,
            count_p0 = ?,
            count_p1 = ?,
            count_p2 = ?,
            git_dirty_changed = ?,
            git_canary_status = ?,
            wake_state = ?,
            transcript_attachment_id = ?,
            verdict_json = ?,
            error_message = ?,
            finished_at = ?
          WHERE id = ? AND status IN ('running', 'stopping')`,
        )
        .run(
          status,
          verdict?.verdict ?? null,
          verdict?.counts.p0 ?? 0,
          verdict?.counts.p1 ?? 0,
          verdict?.counts.p2 ?? 0,
          pf.gitDirtyChanged ? 1 : 0,
          pf.gitCanaryStatus,
          wakeState,
          transcriptId,
          verdict ? JSON.stringify(verdict) : null,
          error,
          pf.finishedAt,
          pf.auditId,
        );
      const updated = this.get(pf.auditId);
      if (status === 'completed' && updated?.verdict?.findings?.length) {
        try {
          ingestAuditFindingsPitfalls(this.deps.store.db, {
            projectId: updated.projectId, conversationId: updated.conversationId, taskId: updated.taskId,
            sourceId: updated.id, sourceLabel: `Audit R${updated.roundNumber} · ${updated.modelLabel}`,
            findings: updated.verdict.findings, nowIso: pf.finishedAt,
          });
        } catch { /* A moderation failure must not prevent audit finalization. */ }
      }
      if (updated) {
        this.syncCardMessage(updated);
        // R5-P1-04: Emit terminal audit event INSIDE the already-acquired BEGIN IMMEDIATE
        // transaction so a late writer acquiring SQLite after commit can NEVER stall HTTP/Chrome!
        this.deps.event(updated.conversationId, 'audit', `Audit finished (${updated.status})`, {
          auditId: updated.id,
          status: updated.status,
          verdict: updated.verdictKind,
          counts: {p0: updated.countP0, p1: updated.countP1, p2: updated.countP2},
          gitDirtyChanged: updated.gitDirtyChanged,
          gitCanaryStatus: updated.gitCanaryStatus,
        });
      }
      return updated;
    });
  }

  private applyScopedRevocationInTx(scope: PendingStopRevocation): void {
    if (scope.snapshotExact) {
      for (const auditId of scope.auditIds) {
        this.deps.store.db
          .prepare("UPDATE audit_runs SET wake_state = 'skipped' WHERE id = ? AND conversation_id = ? AND wake_state = 'pending'")
          .run(auditId, scope.conversationId);
      }
      if (scope.messageIds.size > 0) {
        const queued = this.deps.store.queuedMessages(scope.conversationId);
        for (const m of queued) {
          if (m.status === 'queued' && scope.messageIds.has(m.id)) {
            this.deps.store.patchMessage(m.id, {status: 'cancelled'});
          }
        }
      }
      return;
    }
    // Fallback when initial snapshot SELECT could not run: strictly bound by cutoffIso & stopRevision
    // so audits/wakes created AFTER a subsequent Resume can NEVER be cancelled (R6-P1-01).
    const chat = this.deps.store.get(scope.conversationId);
    const currentStopRev = this.getStopRevision(chat);
    const stoppedNow =
      this.deps.isLaneStopped(chat) ||
      this.deps.isProjectStopped(chat) ||
      isLaneEffectivelyStopped(this.deps.store.db, chat);
    const pendingRows = this.deps.store.db
      .prepare("SELECT id, stop_revision, started_at FROM audit_runs WHERE conversation_id = ? AND wake_state = 'pending'")
      .all(scope.conversationId) as Array<{id: string; stop_revision: string | null; started_at: string}>;
    for (const row of pendingRows) {
      const belongsToPostResume =
        !stoppedNow &&
        Boolean(currentStopRev) &&
        row.stop_revision === currentStopRev &&
        row.stop_revision !== scope.stopRevisionAtStop;
      if (!belongsToPostResume && row.started_at <= scope.cutoffIso) {
        this.deps.store.db
          .prepare("UPDATE audit_runs SET wake_state = 'skipped' WHERE id = ? AND wake_state = 'pending'")
          .run(row.id);
      }
    }
    const queued = this.deps.store.queuedMessages(scope.conversationId);
    for (const m of queued) {
      if (m.status !== 'queued' || m.selfContinue?.kind !== 'audit_resume') continue;
      const aid = m.selfContinue.auditId;
      if (!aid) continue;
      const row = this.deps.store.db
        .prepare('SELECT stop_revision, started_at FROM audit_runs WHERE id = ? AND conversation_id = ?')
        .get(aid, scope.conversationId) as {stop_revision: string | null; started_at: string} | undefined;
      const belongsToPostResume =
        !stoppedNow &&
        Boolean(currentStopRev) &&
        row?.stop_revision === currentStopRev &&
        row?.stop_revision !== scope.stopRevisionAtStop;
      if (!belongsToPostResume && (!row || row.started_at <= scope.cutoffIso)) {
        this.deps.store.patchMessage(m.id, {status: 'cancelled'});
      }
    }
  }

  private flushPendingRevocations(): void {
    for (const [revId, scope] of [...this.pendingRevocations.entries()]) {
      try {
        withNonBlockingBusyTimeout(this.deps.store.db, () => {
          this.deps.store.transaction(() => {
            this.applyScopedRevocationInTx(scope);
          });
        });
        this.pendingRevocations.delete(revId);
      } catch {
        // Retry on next tick
      }
    }
  }

  private shouldDeferPendingTranscript(pf: PendingFinalization): boolean {
    if (!pf.pendingTranscript) return false;
    return pf.committedStatus !== 'cancelled' || pf.pendingTranscript.matchesCancelledRun;
  }

  private markPendingFinalizationCancelled(pf: PendingFinalization, safeReason: string): void {
    if (pf.unconfirmedExit) {
      pf.committedStatus = 'failed';
      pf.committedVerdict = null;
      pf.committedError =
        pf.committedError ||
        'Auditor process termination could not be confirmed; scratch cleanup deferred until exit.';
      pf.wakeState = 'none';
    } else {
      pf.committedStatus = 'cancelled';
      pf.committedVerdict = null;
      pf.committedError = safeReason;
      pf.wakeState = 'none';
    }
    if (!pf.transcriptMatchesCancelledRun) {
      pf.transcriptAttachmentId = null;
      pf.transcriptMatchesCancelledRun = false;
    }
    if (pf.pendingTranscript && !pf.pendingTranscript.matchesCancelledRun) {
      pf.pendingTranscript = null;
    }
  }

  private async ensurePendingTranscriptPublished(
    auditId: string,
    pf: PendingFinalization,
    deadlineAt: number,
  ): Promise<'ready' | 'busy' | 'aborted'> {
    while (pf.pendingTranscript) {
      if (this.pendingFinalizations.get(auditId) !== pf) return 'aborted';
      const pendingTx = pf.pendingTranscript;
      if (pf.committedStatus === 'cancelled' && !pendingTx.matchesCancelledRun) {
        pf.pendingTranscript = null;
        return 'ready';
      }
      if (pendingTx.inFlight) {
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) return 'busy';
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            pendingTx.inFlight.catch(() => {}),
            new Promise<void>((resolve) => {
              waitTimer = setTimeout(resolve, remaining);
              waitTimer.unref?.();
            }),
          ]);
        } finally {
          if (waitTimer) clearTimeout(waitTimer);
        }
        if (this.pendingFinalizations.get(auditId) !== pf) return 'aborted';
        if (!pf.pendingTranscript) return 'ready';
        if (pf.pendingTranscript.inFlight) return 'busy';
        continue;
      }

      const expectedStatus = pf.committedStatus;
      const pubPromise = this.publishTranscript(pendingTx.rec, pendingTx.content, deadlineAt);
      pendingTx.inFlight = pubPromise;
      let pub: {ok: true; attachmentId: string} | {ok: false; busy: boolean};
      try {
        pub = await pubPromise;
      } finally {
        if (pendingTx.inFlight === pubPromise) pendingTx.inFlight = undefined;
      }

      // R6-P2-01 & R7-P1-01: Re-verify pending finalization identity, cancellation state, and DB row
      // status AFTER `await publishTranscript()` so a concurrent cancel() can NEVER receive a stale
      // `completed/approved` transcript link, while a cancelled run's OWN partial-output transcript
      // (`matchesCancelledRun === true`) IS preserved across `running` / `stopping` states!
      const liveStatus = pf.committedStatus as SidecarAuditStatus;
      const statusStillCompatible = pendingTx.matchesCancelledRun
        ? liveStatus === 'cancelled'
        : liveStatus === expectedStatus && liveStatus !== 'cancelled';
      const inMemoryStillCurrent =
        this.pendingFinalizations.get(auditId) === pf &&
        statusStillCompatible &&
        pf.pendingTranscript === pendingTx &&
        (!this.shuttingDown || pendingTx.matchesCancelledRun);
      if (!inMemoryStillCurrent) {
        if (this.pendingFinalizations.get(auditId) === pf) {
          if (liveStatus === 'cancelled' && !pf.transcriptMatchesCancelledRun) {
            pf.transcriptAttachmentId = null;
            pf.transcriptMatchesCancelledRun = false;
          }
          if (pf.pendingTranscript === pendingTx) {
            pf.pendingTranscript = null;
          }
        }
        return 'aborted';
      }
      if (!pub.ok) {
        if (pub.busy) {
          // Keep waiting for DB to unlock so transcript is never dropped on transient contention!
          return 'busy';
        }
        // Permanent non-busy storage error: do not loop forever
        pf.pendingTranscript = null;
        return 'ready';
      }

      let dbStillOpen = true;
      try {
        const cur = withNonBlockingBusyTimeout(this.deps.store.db, () => this.get(auditId));
        if (!cur) {
          dbStillOpen = false;
        } else if (pendingTx.matchesCancelledRun) {
          dbStillOpen = cur.status === 'running' || cur.status === 'stopping';
        } else {
          dbStillOpen = cur.status === 'running';
        }
      } catch {
        dbStillOpen = false;
      }
      if (!dbStillOpen) {
        if (liveStatus === 'cancelled' && !pf.transcriptMatchesCancelledRun) {
          pf.transcriptAttachmentId = null;
          pf.transcriptMatchesCancelledRun = false;
        }
        if (pf.pendingTranscript === pendingTx) {
          pf.pendingTranscript = null;
        }
        return 'aborted';
      }

      pf.transcriptAttachmentId = pub.attachmentId;
      pf.transcriptMatchesCancelledRun = pendingTx.matchesCancelledRun;
      pf.pendingTranscript = null;
      return 'ready';
    }
    return 'ready';
  }

  flushPendingFinalizations(): number {
    this.flushPendingRevocations();
    let flushed = 0;
    let hasDeferredTranscript = false;
    for (const [auditId, pf] of [...this.pendingFinalizations.entries()]) {
      // R5-P1-03 & R7-P1-01: Never commit an audit without its deferred transcript (including a
      // cancelled run's own partial-output transcript) - publish async first!
      if (this.shouldDeferPendingTranscript(pf)) {
        hasDeferredTranscript = true;
        continue;
      }
      try {
        const finalized = withNonBlockingBusyTimeout(this.deps.store.db, () => this.commitFinalization(pf));
        this.pendingFinalizations.delete(auditId);
        flushed++;
        if (finalized) {
          if (finalized.wakeState === 'pending' && !this.shuttingDown) {
            withNonBlockingBusyTimeout(this.deps.store.db, () => this.deliverPendingWake(finalized));
          }
          this.deps.notify(finalized.conversationId, true);
        }
      } catch {
        // Keep in pendingFinalizations for next recovery tick without blocking HTTP or re-running model
      }
    }
    if (hasDeferredTranscript && !this.shuttingDown) {
      void this.flushPendingFinalizationsAsync();
    }
    return flushed;
  }

  private async flushPendingFinalizationsAsync(): Promise<number> {
    if (this.asyncFlushInFlight || this.shuttingDown) return 0;
    this.asyncFlushInFlight = true;
    let flushed = 0;
    try {
      for (const [auditId, pf] of [...this.pendingFinalizations.entries()]) {
        if (this.shuttingDown) break;
        if (this.shouldDeferPendingTranscript(pf)) {
          const txState = await this.ensurePendingTranscriptPublished(auditId, pf, Date.now() + 250);
          if (txState === 'busy' || txState === 'aborted') {
            continue;
          }
        }
        if (this.pendingFinalizations.get(auditId) !== pf) continue;
        try {
          const finalized = withNonBlockingBusyTimeout(this.deps.store.db, () => this.commitFinalization(pf));
          this.pendingFinalizations.delete(auditId);
          flushed++;
          if (finalized) {
            if (finalized.wakeState === 'pending' && !this.shuttingDown) {
              withNonBlockingBusyTimeout(this.deps.store.db, () => this.deliverPendingWake(finalized));
            }
            this.deps.notify(finalized.conversationId, true);
          }
        } catch {
          // Retry on next recovery sweep
        }
      }
    } finally {
      this.asyncFlushInFlight = false;
      if (!this.shuttingDown && (this.pendingFinalizations.size > 0 || this.pendingRevocations.size > 0 || this.hasDbPendingWakes())) {
        this.scheduleRecoverySweep(500);
      }
    }
    return flushed;
  }

  /**
   * Periodic in-process recovery for transient SQLite finalization or wake-enqueue failures
   * without restarting the manager or re-running the model (G153-P1-04).
   */
  tickRecovery(): number {
    if (this.shuttingDown) return 0;
    const flushed = this.flushPendingFinalizations();
    const wakes = this.reconcilePendingWakes();
    if (this.pendingFinalizations.size > 0 || this.pendingRevocations.size > 0 || this.hasDbPendingWakes()) {
      this.scheduleRecoverySweep(1000);
    }
    return flushed + wakes;
  }

  private hasDbPendingWakes(): boolean {
    try {
      return Boolean(
        this.deps.store.db.prepare("SELECT 1 FROM audit_runs WHERE wake_state = 'pending' LIMIT 1").get(),
      );
    } catch {
      return false;
    }
  }

  reconcilePendingWakes(): number {
    let pendingRows: SidecarAuditRunRecord[];
    try {
      pendingRows = this.deps.store.db
        .prepare("SELECT * FROM audit_runs WHERE wake_state = 'pending' ORDER BY finished_at ASC, started_at ASC")
        .all()
        .map(rowToRecord);
    } catch {
      return 0;
    }
    let processed = 0;
    for (const rec of pendingRows) {
      if (withNonBlockingBusyTimeout(this.deps.store.db, () => this.deliverPendingWake(rec))) processed++;
    }
    return processed;
  }

  private resolveTimeoutMs(effort: string, timeoutSeconds?: number): number {
    if (timeoutSeconds !== undefined && Number.isFinite(timeoutSeconds)) {
      const clampedSec = Math.max(
        MIN_AUDIT_TIMEOUT_SECONDS,
        Math.min(MAX_AUDIT_TIMEOUT_SECONDS, Math.round(timeoutSeconds)),
      );
      return clampedSec * 1000;
    }
    if (this.explicitTimeoutMs !== undefined) {
      return this.explicitTimeoutMs;
    }
    const normEffort = (effort || '').trim().toLowerCase();
    if (normEffort === 'xhigh' || normEffort === 'max') {
      return EXTENDED_AUDIT_TIMEOUT_MS;
    }
    return DEFAULT_AUDIT_TIMEOUT_MS;
  }

  async start(params: {
    conversationId: string;
    initiator: 'agent' | 'owner';
    request: StartSidecarAuditRequest;
  }): Promise<{record: SidecarAuditRunRecord; duplicate: boolean}> {
    if (this.shuttingDown) {
      throw Object.assign(new Error('Manager is shutting down; cannot start audit.'), {status: 503});
    }
    const {conversationId, initiator, request} = params;
    const goal = typeof request?.goal === 'string' ? request.goal.trim() : '';
    if (!goal || goal.length > 2000) {
      throw Object.assign(new Error('Specify an audit goal (1..2000 characters).'), {status: 400});
    }
    const rawTimeoutSec =
      request.timeoutSeconds !== undefined && request.timeoutSeconds !== null
        ? Number(request.timeoutSeconds)
        : undefined;
    if (rawTimeoutSec !== undefined && (!Number.isFinite(rawTimeoutSec) || rawTimeoutSec < MIN_AUDIT_TIMEOUT_SECONDS || rawTimeoutSec > MAX_AUDIT_TIMEOUT_SECONDS)) {
      throw Object.assign(
        new Error(`timeoutSeconds must be in range ${MIN_AUDIT_TIMEOUT_SECONDS}..${MAX_AUDIT_TIMEOUT_SECONDS}.`),
        {status: 400},
      );
    }

    const cleanRequest: StartSidecarAuditRequest = {
      ...normalizeWorkerContext(request),
      ...(request.key ? {key: String(request.key).trim()} : {}),
      ...(request.engine ? {engine: request.engine} : {}),
      ...(request.profile ? {profile: String(request.profile).trim()} : {}),
      ...(request.model ? {model: String(request.model).trim()} : {}),
      ...(request.effort ? {effort: String(request.effort).trim()} : {}),
      goal,
      ...(request.scope ? {scope: String(request.scope).trim().slice(0, 8000)} : {}),
      ...(Array.isArray(request.criteria)
        ? {criteria: request.criteria.map((c) => String(c || '').trim()).filter(Boolean).slice(0, 20)}
        : {}),
      ...(Array.isArray(request.focusFiles)
        ? {focusFiles: request.focusFiles.map((f) => String(f || '').trim()).filter(Boolean).slice(0, 40)}
        : {}),
      ...(request.maxRounds !== undefined ? {maxRounds: Number(request.maxRounds)} : {}),
      ...(typeof request.workdir === 'string' && request.workdir.trim()
        ? {workdir: request.workdir.trim()}
        : {}),
      ...(rawTimeoutSec !== undefined ? {timeoutSeconds: Math.round(rawTimeoutSec)} : {}),
    };

    const c = this.deps.store.get(conversationId);
    if (c.executionHostId) {
      throw Object.assign(new Error('Sidecar audit is only supported for local chats.'), {status: 400});
    }
    if (this.deps.isLaneStopped(c) || this.deps.isProjectStopped(c)) {
      throw Object.assign(new Error('Lane or project is stopped by owner; audit rejected.'), {status: 409});
    }

    const sameProjectCwds = (() => {
      if (!c.project || c.project.startsWith('personal:')) return [];
      try {
        return this.deps.store
          .conversations()
          .filter((conv) => conv.project === c.project && conv.cwd)
          .map((conv) => conv.cwd);
      } catch {
        return [];
      }
    })();
    const effectiveCwd = resolveAuditWorkdir({
      requestedWorkdir: cleanRequest.workdir,
      parentCwd: c.cwd,
      parentProject: c.project,
      parentEntity: c.entity,
      parentProfile: c.profile,
      parentEngine: c.engine,
      cfg: this.deps.cfg,
      sameProjectCwds,
    });
    const initialStopRevision = this.getStopRevision(c);

    // Strict separation between agent-initiated (task-bound) and owner manual audits (G152-P1-02)
    let taskId: string | null = null;
    let ownerInputId: string | null = null;
    if (initiator === 'agent') {
      const ownerTask = this.deps.ownerTasks.current(conversationId);
      const resolvedTaskId = ownerTask?.id || null;
      const resolvedOwnerInputId = resolvedTaskId
        ? latestOwnerInstructionId(this.deps.store, conversationId, resolvedTaskId)
        : null;
      if (
        !ownerTask ||
        !resolvedTaskId ||
        ['completed', 'cancelled'].includes(ownerTask.status) ||
        !resolvedOwnerInputId
      ) {
        throw Object.assign(
          new Error('Agent-initiated sidecar audit is only available inside an active owner task.'),
          {status: 409, code: 'AUDIT_NO_ACTIVE_TASK'},
        );
      }
      taskId = resolvedTaskId;
      ownerInputId = resolvedOwnerInputId;
    }

    const originScopeId =
      initiator === 'agent'
        ? `agent:${taskId}:${ownerInputId}`
        : `owner:${conversationId}`;
    const hashes = hashRequestVersions(cleanRequest, effectiveCwd);
    const reqHash = hashes.canonicalHash;
    const acceptableHashes = hashes.hasV2Options
      ? new Set([hashes.v2Hash])
      : new Set([hashes.v1Hash, hashes.v2Hash]);
    const hasExplicitKey = Boolean(cleanRequest.key && /^[\w.:-]{3,128}$/.test(cleanRequest.key));
    const intentKey = hasExplicitKey
      ? cleanRequest.key!
      : initiator === 'owner'
        ? `manual-${randomUUID()}`
        : autoIntentKeyForHash(reqHash);
    // For auto-derived keys without V2 options, also recognize intermediate G153-R1 auto key (R2-P2-01)
    const candidateDbKeys =
      !hasExplicitKey && initiator === 'agent' && !hashes.hasV2Options
        ? Array.from(new Set([autoIntentKeyForHash(hashes.v1Hash), autoIntentKeyForHash(hashes.v2Hash)]))
        : [intentKey];

    const findExistingDbMatch = (): SidecarAuditRunRecord | undefined => {
      for (const k of candidateDbKeys) {
        const row = this.deps.store.db
          .prepare('SELECT * FROM audit_runs WHERE conversation_id = ? AND origin_scope_id = ? AND intent_key = ?')
          .get(conversationId, originScopeId, k);
        if (row) return rowToRecord(row);
      }
      return undefined;
    };

    // --- Atomic synchronous admission & reservation BEFORE any await (G152-P1-03) ---

    // 1a. DB Idempotency check (G152 v1 + G153 R1 v2 compatible)
    const existingDb = findExistingDbMatch();
    if (existingDb) {
      if (!acceptableHashes.has(existingDb.requestHash)) {
        throw Object.assign(
          new Error(`Audit key "${intentKey}" was already used for a different request.`),
          {status: 409, code: 'AUDIT_IDEMPOTENCY_CONFLICT'},
        );
      }
      return {record: existingDb, duplicate: true};
    }

    // 1b. In-flight reservation Idempotency check (concurrent identical keys await same receipt, never hit SQLITE UNIQUE)
    for (const res of this.reservations.values()) {
      if (
        res.conversationId === conversationId &&
        res.originScopeId === originScopeId &&
        candidateDbKeys.includes(res.intentKey)
      ) {
        if (!acceptableHashes.has(res.requestHash)) {
          throw Object.assign(
            new Error(`Audit key "${intentKey}" was already used for a different request.`),
            {status: 409, code: 'AUDIT_IDEMPOTENCY_CONFLICT'},
          );
        }
        const resolved = await res.done;
        return {record: resolved.record, duplicate: true};
      }
    }

    // 2. Concurrency checks across BOTH active runs AND in-flight reservations
    for (const run of this.active.values()) {
      if (run.conversationId === conversationId) {
        throw Object.assign(new Error('A sidecar audit is already running in this chat.'), {
          status: 409,
          code: 'AUDIT_ALREADY_RUNNING',
        });
      }
    }
    for (const res of this.reservations.values()) {
      if (res.conversationId === conversationId) {
        throw Object.assign(new Error('A sidecar audit is already running in this chat.'), {
          status: 409,
          code: 'AUDIT_ALREADY_RUNNING',
        });
      }
    }
    for (const pf of this.pendingFinalizations.values()) {
      if (pf.conversationId === conversationId) {
        throw Object.assign(new Error('Previous sidecar audit is still finalizing in this chat.'), {
          status: 409,
          code: 'AUDIT_ALREADY_RUNNING',
        });
      }
    }
    if (this.active.size + this.reservations.size >= this.maxConcurrentGlobal) {
      throw Object.assign(
        new Error(`Concurrent audit limit reached (${this.maxConcurrentGlobal}). Try again later.`),
        {status: 429, code: 'AUDIT_CONCURRENCY_LIMIT'},
      );
    }

    // 3. Round quota check (includes in-flight reservations for same scope)
    const maxRounds =
      cleanRequest.maxRounds && Number.isInteger(cleanRequest.maxRounds)
        ? Math.max(1, Math.min(this.defaultMaxRounds, cleanRequest.maxRounds))
        : this.defaultMaxRounds;

    let roundNumber = 1;
    let previousAuditSummary: string | undefined;
    if (initiator === 'agent') {
      const prevRows = this.deps.store.db
        .prepare('SELECT * FROM audit_runs WHERE conversation_id = ? AND origin_scope_id = ? ORDER BY started_at ASC')
        .all(conversationId, originScopeId)
        .map(rowToRecord);
      let reservingScope = 0;
      for (const res of this.reservations.values()) {
        if (res.conversationId === conversationId && res.originScopeId === originScopeId) {
          reservingScope++;
        }
      }
      if (prevRows.length + reservingScope >= maxRounds) {
        throw Object.assign(
          new Error(
            `Audit round limit reached (${prevRows.length + reservingScope}/${maxRounds}) for the current owner request. Finish fixes and report to the owner without starting a new round.`,
          ),
          {status: 409, code: 'AUDIT_ROUND_LIMIT_REACHED'},
        );
      }
      roundNumber = prevRows.length + reservingScope + 1;
      const lastPrev = prevRows[prevRows.length - 1];
      if (lastPrev?.verdict) {
        previousAuditSummary = `Round ${lastPrev.roundNumber}: ${lastPrev.verdict.verdict} (${lastPrev.countP0} P0 / ${lastPrev.countP1} P1 / ${lastPrev.countP2} P2) - ${lastPrev.verdict.summary}`;
      }
    }

    // Synchronously acquire reservation slot BEFORE async target resolution
    const reservationId = randomUUID();
    let resolveRes!: (v: {record: SidecarAuditRunRecord; duplicate: boolean}) => void;
    let rejectRes!: (e: unknown) => void;
    const donePromise = new Promise<{record: SidecarAuditRunRecord; duplicate: boolean}>((resolve, reject) => {
      resolveRes = resolve;
      rejectRes = reject;
    });
    // Prevent unhandledRejection if no duplicate caller is awaiting this promise
    donePromise.catch(() => {});

    const reservation: PendingReservation = {
      id: reservationId,
      conversationId,
      originScopeId,
      intentKey,
      requestHash: reqHash,
      initiator,
      taskId,
      done: donePromise,
      resolve: resolveRes,
      reject: rejectRes,
    };
    this.reservations.set(reservationId, reservation);

    try {
      // 4. Only catalog I/O may yield before final selection.
      const readLiveProfiles = () => this.deps.allProfiles ? this.deps.allProfiles() : readProfiles(this.deps.cfg);
      const catalogs = await prefetchAuditCatalogs(() => ({
        cfg: this.deps.cfg,
        allProfiles: readLiveProfiles(),
        liveModelCatalog: this.deps.liveModelCatalog,
        parentChat: c,
        requested: cleanRequest,
      }));

      // Re-check shutdown, Stop/StopRevision, revocation & task liveness after async catalog lookup (G153-P1-03)
      if (this.shuttingDown) {
        throw Object.assign(new Error('Manager is shutting down; cannot start audit.'), {status: 503});
      }
      if (reservation.revokedReason) {
        throw Object.assign(new Error(reservation.revokedReason), {status: 409, code: 'AUDIT_CANCELLED_BEFORE_START'});
      }
      const freshConv = this.deps.store.get(conversationId);
      if (
        this.deps.isLaneStopped(freshConv) ||
        this.deps.isProjectStopped(freshConv) ||
        this.getStopRevision(freshConv) !== initialStopRevision
      ) {
        throw Object.assign(new Error('Lane or project was stopped while preparing the audit; start rejected.'), {
          status: 409,
          code: 'AUDIT_STOPPED_BEFORE_START',
        });
      }
      if (initiator === 'agent') {
        const freshTask = this.deps.ownerTasks.current(conversationId);
        if (
          !freshTask ||
          freshTask.id !== taskId ||
          freshConv.activeTaskId !== taskId ||
          ['completed', 'cancelled'].includes(freshTask.status)
        ) {
          throw Object.assign(new Error('Active task changed or completed while preparing the audit; start rejected.'), {
            status: 409,
            code: 'AUDIT_TASK_CHANGED',
          });
        }
      }

      // Keep selection, persistence and active.set synchronous so the next start sees this load.
      const profilesList = readLiveProfiles();
      const activeByProfile = new Map(this.deps.getActiveProfileLoads?.());
      for (const run of this.active.values()) {
        if (!run.finished) activeByProfile.set(run.profileId, (activeByProfile.get(run.profileId) ?? 0) + 1);
      }
      const target = resolveAuditTargetSync({
        cfg: this.deps.cfg,
        allProfiles: profilesList,
        capacity: this.deps.capacity,
        store: this.deps.store,
        activeByProfile,
        parentChat: freshConv,
        requested: cleanRequest,
      }, catalogs);
      if (cleanRequest.kbRefs || cleanRequest.skills) {
        collectWorkerContext(this.deps.cfg, freshConv, target.engine, cleanRequest);
      }
      if (target.engine === 'gemini') {
        validateGeminiPrintProfileBinding(target.profile);
      }

      // 5. Persist audit row + initial timeline card message atomically, re-verifying quotas & stop state inside TX
      const auditId = randomUUID();
      const cardMessageId = deterministicUuid(`sidecar-audit-card:${auditId}`);
      const startedAt = new Date().toISOString();

      let committedRecord: SidecarAuditRunRecord | null = null;
      let duplicateFromDb: SidecarAuditRunRecord | null = null;

      this.deps.store.transaction(() => {
        if (this.shuttingDown) {
          throw Object.assign(new Error('Manager is shutting down; cannot start audit.'), {status: 503});
        }
        if (reservation.revokedReason) {
          throw Object.assign(new Error(reservation.revokedReason), {status: 409, code: 'AUDIT_CANCELLED_BEFORE_START'});
        }
        const txConv = this.deps.store.get(conversationId);
        if (
          this.deps.isLaneStopped(txConv) ||
          this.deps.isProjectStopped(txConv) ||
          this.getStopRevision(txConv) !== initialStopRevision
        ) {
          throw Object.assign(new Error('Lane or project was stopped while preparing the audit; start rejected.'), {
            status: 409,
            code: 'AUDIT_STOPPED_BEFORE_START',
          });
        }
        if (initiator === 'agent') {
          const txTask = this.deps.ownerTasks.current(conversationId);
          if (
            !txTask ||
            txTask.id !== taskId ||
            txConv.activeTaskId !== taskId ||
            ['completed', 'cancelled'].includes(txTask.status)
          ) {
            throw Object.assign(new Error('Active task changed or completed while preparing the audit; start rejected.'), {
              status: 409,
              code: 'AUDIT_TASK_CHANGED',
            });
          }
        }
        const recheckDup = findExistingDbMatch();
        if (recheckDup) {
          if (!acceptableHashes.has(recheckDup.requestHash)) {
            throw Object.assign(
              new Error(`Audit key "${intentKey}" was already used for a different request.`),
              {status: 409, code: 'AUDIT_IDEMPOTENCY_CONFLICT'},
            );
          }
          duplicateFromDb = recheckDup;
          return;
        }
        if (initiator === 'agent') {
          const curCount = (
            this.deps.store.db
              .prepare('SELECT COUNT(*) AS n FROM audit_runs WHERE conversation_id = ? AND origin_scope_id = ?')
              .get(conversationId, originScopeId) as {n: number}
          ).n;
          if (curCount >= maxRounds) {
            throw Object.assign(
              new Error(
                `Audit round limit reached (${curCount}/${maxRounds}) for the current owner request. Finish fixes and report to the owner without starting a new round.`,
              ),
              {status: 409, code: 'AUDIT_ROUND_LIMIT_REACHED'},
            );
          }
          roundNumber = curCount + 1;
        }

        const record: SidecarAuditRunRecord = {
          id: auditId,
          conversationId,
          projectId: c.project,
          originScopeId,
          taskId,
          ownerInputId,
          intentKey,
          requestHash: reqHash,
          initiator,
          roundNumber,
          maxRounds,
          engine: target.engine,
          profile: target.profile.id,
          model: target.model,
          modelLabel: target.modelLabel,
          effort: target.effort,
          status: 'running',
          verdictKind: null,
          countP0: 0,
          countP1: 0,
          countP2: 0,
          gitDirtyChanged: false,
          gitCanaryStatus: 'unavailable',
          wakeState: 'none',
          workdir: effectiveCwd,
          stopRevision: initialStopRevision,
          cardMessageId,
          transcriptAttachmentId: null,
          request: cleanRequest,
          verdict: null,
          errorMessage: null,
          startedAt,
          finishedAt: null,
        };

        this.deps.store.db
          .prepare(
            `INSERT INTO audit_runs (
              id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id,
              intent_key, request_hash, initiator, round_number, max_rounds,
              engine, profile, model, model_label, effort, status,
              git_canary_status, wake_state, workdir, stop_revision,
              card_message_id, request_json, started_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 'unavailable', 'none', ?, ?, ?, ?, ?)`,
          )
          .run(
            record.id,
            record.conversationId,
            record.projectId,
            record.originScopeId,
            record.taskId,
            record.ownerInputId,
            record.intentKey,
            record.requestHash,
            record.initiator,
            record.roundNumber,
            record.maxRounds,
            record.engine,
            record.profile,
            record.model,
            record.modelLabel,
            record.effort,
            record.workdir,
            record.stopRevision ?? null,
            record.cardMessageId,
            JSON.stringify(record.request),
            record.startedAt,
          );
        const card = auditRecordToCard(record);
        this.deps.store.reply(conversationId, cardMessageId, cardFallbackText(card), 'completed', {
          role: 'system',
          sender: `Audit · ${target.modelLabel}`,
          ...(taskId ? {taskId} : {}),
          sidecarAudit: card,
        });
        committedRecord = record;
      });

      if (duplicateFromDb) {
        const result = {record: duplicateFromDb, duplicate: true};
        reservation.resolve(result);
        return result;
      }

      const record = committedRecord!;
      const effectiveTimeoutMs = this.resolveTimeoutMs(target.effort, cleanRequest.timeoutSeconds);

      // 6. Atomically transition from reservation -> activeRun BEFORE emitting SSE notify
      // so `/api/conversations?view=summary` immediately reflects `activeAudit`.
      const controller = new AbortController();
      const activeRun: ActiveRun = {
        auditId,
        profileId: target.profile.id,
        conversationId,
        initiator,
        taskId,
        summary: {
          auditId,
          initiator,
          status: 'running',
          engine: target.engine,
          model: target.model,
          modelLabel: target.modelLabel,
          effort: target.effort,
          round: record.roundNumber,
          maxRounds,
          startedAt: record.startedAt,
        },
        controller,
        done: Promise.resolve(),
      };
      this.active.set(auditId, activeRun);
      this.reservations.delete(reservationId);

      // Own background promise completely so final DB/runtime errors can NEVER trigger unhandledRejection (G152-P1-06)
      activeRun.done = this.executeRun(
        record,
        target,
        freshConv,
        effectiveCwd,
        effectiveTimeoutMs,
        previousAuditSummary,
        activeRun,
      )
        .catch((err) => {
          try {
            const safeMsg = redactAuditSecrets(String((err as any)?.message || err || 'Internal audit finalization error')).slice(0, 500);
            this.deps.event(conversationId, 'audit', 'Sidecar audit finalization error', {
              auditId,
              error: safeMsg,
            });
          } catch {}
        })
        .finally(() => {
          const alreadyNotified = Boolean(activeRun.finished);
          const stillAlive =
            Boolean(activeRun.unconfirmedExit) &&
            Boolean(activeRun.child && activeRun.child.exitCode === null && activeRun.child.signalCode === null);
          if (stillAlive) {
            // Keep the unresolved live process visible in active summaries until OS exit is confirmed.
            activeRun.finished = false;
            activeRun.summary = {...activeRun.summary, status: 'stopping'};
          } else {
            activeRun.finished = true;
            this.active.delete(auditId);
          }
          if (!alreadyNotified || stillAlive) {
            try {
              this.deps.notify(conversationId, true);
            } catch {}
          }
        });

      // The run is committed and owns its slot. Either observer can fail independently.
      try {
        this.deps.event(conversationId, 'audit', `Audit started (${target.modelLabel})`, {
          auditId,
          engine: target.engine,
          model: target.model,
          modelLabel: target.modelLabel,
          round: record.roundNumber,
          maxRounds,
          workdir: effectiveCwd,
          timeoutMs: effectiveTimeoutMs,
        });
      } catch {}
      try {
        this.deps.notify(conversationId, true);
      } catch {}

      const result = {record, duplicate: false};
      reservation.resolve(result);
      return result;
    } catch (err) {
      this.reservations.delete(reservationId);
      reservation.reject(err);
      throw err;
    }
  }

  private async tryCommitPendingFinalization(
    auditId: string,
    deadlineAt: number,
  ): Promise<SidecarAuditRunRecord | undefined> {
    const pf = this.pendingFinalizations.get(auditId);
    if (!pf) return undefined;
    if (this.shouldDeferPendingTranscript(pf)) {
      const txState = await this.ensurePendingTranscriptPublished(auditId, pf, deadlineAt);
      if (txState === 'busy') {
        this.scheduleRecoverySweep(300);
        return undefined;
      }
      if (this.pendingFinalizations.get(auditId) !== pf) {
        try {
          return withNonBlockingBusyTimeout(this.deps.store.db, () => this.get(auditId));
        } catch {
          return undefined;
        }
      }
    }
    try {
      const finalized = await runWithAsyncBusyBudget(
        this.deps.store.db,
        () => this.commitFinalization(pf),
        deadlineAt,
      );
      this.pendingFinalizations.delete(auditId);
      if (finalized) {
        if (finalized.wakeState === 'pending' && !this.shuttingDown) {
          withNonBlockingBusyTimeout(this.deps.store.db, () => this.deliverPendingWake(finalized));
        }
        this.deps.notify(finalized.conversationId, true);
      }
      return finalized;
    } catch {
      this.scheduleRecoverySweep(1000);
      return undefined;
    }
  }

  async cancel(
    auditId: string,
    conversationId?: string,
    reason = 'Cancelled by user',
    options?: {budgetMs?: number},
  ): Promise<SidecarAuditRunRecord> {
    const budgetMs = Math.max(200, options?.budgetMs ?? CANCEL_DURABLE_BUDGET_MS);
    const deadlineAt = Date.now() + budgetMs;
    let rec: SidecarAuditRunRecord | undefined;
    try {
      rec = withNonBlockingBusyTimeout(this.deps.store.db, () => this.get(auditId, conversationId));
    } catch (err) {
      if (isSqliteBusyError(err)) throw createCancelNotDurableError();
      throw err;
    }
    if (!rec) {
      throw Object.assign(new Error('Audit record not found.'), {status: 404});
    }
    const safeReason = redactAuditSecrets(reason);
    const readDurableOrThrow = (): SidecarAuditRunRecord => {
      let latest: SidecarAuditRunRecord | undefined;
      try {
        latest = withNonBlockingBusyTimeout(this.deps.store.db, () => this.get(auditId, conversationId));
      } catch (err) {
        if (isSqliteBusyError(err)) throw createCancelNotDurableError();
        throw err;
      }
      // R3-P1-01: Confirm cancel ONLY when SQLite durably holds a non-running state (`stopping` or
      // terminal). If DB still shows `running`, a process crash would not know cancel happened, so
      // return an explicit retryable 503 SQLITE_BUSY refusal rather than `running` or fake `stopping`.
      if (!latest || latest.status === 'running') {
        throw createCancelNotDurableError();
      }
      return latest;
    };

    const pendingFin = this.pendingFinalizations.get(auditId);
    if (pendingFin) {
      this.markPendingFinalizationCancelled(pendingFin, safeReason);
      const committed = await this.tryCommitPendingFinalization(auditId, deadlineAt);
      if (committed && committed.status !== 'running') {
        return committed;
      }
      return readDurableOrThrow();
    }

    const active = this.active.get(auditId);
    if (!active) {
      if (rec.status !== 'running') {
        return rec;
      }
      // Orphaned `running` row without active handle: persist cancellation durably within budget or fail retryably.
      try {
        const now = new Date().toISOString();
        const updated = await runWithAsyncBusyBudget(
          this.deps.store.db,
          () =>
            this.deps.store.transaction(() => {
              this.deps.store.db
                .prepare(
                  "UPDATE audit_runs SET status = 'cancelled', verdict_kind = NULL, verdict_json = NULL, error_message = ?, wake_state = 'none', finished_at = ? WHERE id = ? AND status = 'running'",
                )
                .run(safeReason, now, auditId);
              const cur = this.get(auditId, conversationId);
              if (cur) this.syncCardMessage(cur);
              return cur;
            }),
          deadlineAt,
        );
        if (updated && updated.status !== 'running') {
          this.deps.notify(rec.conversationId, true);
          return updated;
        }
      } catch (err) {
        if (isSqliteBusyError(err)) throw createCancelNotDurableError();
        throw err;
      }
      return readDurableOrThrow();
    }

    // R2-P1-02, R3-P1-01 & R4-P1-02: Signal cancellation in-memory & abort subprocess BEFORE
    // attempting non-blocking DB persistence within a strict budget shorter than the client timeout.
    active.cancelReason = safeReason;
    active.summary = {...active.summary, status: 'stopping'};
    active.controller.abort();
    killProcessTree(active.child);
    try {
      const stoppingDeadline = Math.min(deadlineAt, Date.now() + 450);
      await runWithAsyncBusyBudget(
        this.deps.store.db,
        () => {
          this.deps.store.db
            .prepare("UPDATE audit_runs SET status = 'stopping', error_message = ? WHERE id = ? AND status = 'running'")
            .run(safeReason, auditId);
          const stoppingRec = this.get(auditId);
          if (stoppingRec) this.syncCardMessage(stoppingRec);
        },
        stoppingDeadline,
      );
      this.deps.notify(rec.conversationId, true);
    } catch {}

    // Bound awaiting active.done to the remaining request deadline so cancel() never outlives the client timeout.
    const waitRemaining = Math.max(50, deadlineAt - Date.now());
    let doneTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        active.done,
        new Promise<void>((resolve) => {
          doneTimer = setTimeout(resolve, waitRemaining);
          doneTimer.unref?.();
        }),
      ]);
    } finally {
      if (doneTimer) clearTimeout(doneTimer);
    }

    // If finalization landed in pendingFinalizations due to sustained DB lock, force cancelled & try flush within budget.
    const afterPending = this.pendingFinalizations.get(auditId);
    if (afterPending) {
      this.markPendingFinalizationCancelled(afterPending, safeReason);
      const committed = await this.tryCommitPendingFinalization(auditId, deadlineAt);
      if (committed && committed.status !== 'running') {
        return committed;
      }
    }
    return readDurableOrThrow();
  }

  private revokeQueuedAuditResumeMessages(conversationId: string, auditId?: string): void {
    const queued = this.deps.store.queuedMessages(conversationId);
    const targetResumeId = auditId ? deterministicUuid(`audit-resume:${auditId}`) : null;
    for (const m of queued) {
      if (m.status !== 'queued') continue;
      const matchesAudit =
        m.selfContinue?.kind === 'audit_resume' &&
        (!auditId || m.selfContinue.auditId === auditId);
      const matchesId = Boolean(targetResumeId && m.id === targetResumeId);
      if (matchesAudit || matchesId) {
        this.deps.store.patchMessage(m.id, {status: 'cancelled'});
      }
    }
  }

  /**
   * Synchronously revokes durable pending wakes AND any still-queued (unstarted) `audit_resume`
   * messages inside the caller's existing Stop SQLite transaction (`R5-P1-01`).
   * Preserves already accepted/completed historical messages untouched.
   */
  revokeDurableWakesInTx(conversationId: string): void {
    this.deps.store.db
      .prepare("UPDATE audit_runs SET wake_state = 'skipped' WHERE conversation_id = ? AND wake_state = 'pending'")
      .run(conversationId);
    this.revokeQueuedAuditResumeMessages(conversationId);
  }

  async cancelForConversation(conversationId: string, reason = 'Stopped by owner'): Promise<void> {
    const safeReason = redactAuditSecrets(reason);
    const cutoffIso = new Date().toISOString();

    // R6-P1-01: Snapshot ALL pre-Stop targets SYNCHRONOUSLY before any `await` so a subsequent
    // Resume + newly-started manual or agent audit can NEVER be cancelled or revoked by this Stop!
    const snapshotActiveIds = [...this.active.values()]
      .filter((r) => r.conversationId === conversationId)
      .map((r) => r.auditId);

    for (const res of this.reservations.values()) {
      if (res.conversationId === conversationId && !res.revokedReason) {
        res.revokedReason = safeReason;
      }
    }
    for (const pf of this.pendingFinalizations.values()) {
      if (pf.conversationId === conversationId) {
        this.markPendingFinalizationCancelled(pf, safeReason);
      }
    }
    this.flushPendingFinalizations();

    // Snapshot exact pre-Stop pending audit_runs & queued audit_resume message IDs via WAL SELECT
    // (non-blocking under write locks!). If revokeDurableWakesInTx already cleared them inside the
    // Stop TX, both sets are empty and zero post-Stop DB revocation is needed!
    const auditIds = new Set<string>();
    const messageIds = new Set<string>();
    let snapshotExact = true;
    let stopRevisionAtStop: string | null = null;
    try {
      withNonBlockingBusyTimeout(this.deps.store.db, () => {
        const chat = this.deps.store.get(conversationId);
        stopRevisionAtStop = this.getStopRevision(chat);
        const pendingRows = this.deps.store.db
          .prepare("SELECT id FROM audit_runs WHERE conversation_id = ? AND wake_state = 'pending'")
          .all(conversationId) as Array<{id: string}>;
        for (const r of pendingRows) auditIds.add(r.id);
        for (const m of this.deps.store.queuedMessages(conversationId)) {
          if (m.status === 'queued' && m.selfContinue?.kind === 'audit_resume') {
            messageIds.add(m.id);
          }
        }
      });
    } catch {
      snapshotExact = false;
    }

    if (!snapshotExact || auditIds.size > 0 || messageIds.size > 0) {
      const scope: PendingStopRevocation = {
        id: randomUUID(),
        conversationId,
        auditIds,
        messageIds,
        snapshotExact,
        cutoffIso,
        stopRevisionAtStop,
      };
      try {
        await runWithAsyncBusyBudget(
          this.deps.store.db,
          () => {
            this.deps.store.transaction(() => {
              this.applyScopedRevocationInTx(scope);
            });
          },
          Date.now() + 2_000,
        );
      } catch {
        this.pendingRevocations.set(scope.id, scope);
        this.scheduleRecoverySweep(500);
      }
    }

    await Promise.all(snapshotActiveIds.map((id) => this.cancel(id, conversationId, safeReason).catch(() => {})));
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.pitfallBackfillTimer) {
      clearTimeout(this.pitfallBackfillTimer);
      this.pitfallBackfillTimer = undefined;
    }
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
    }
    // Wait for any in-flight catalog reservations so nothing can transition to running after shutdown() returns (G152-P1-03)
    const pendingReservations = [...this.reservations.values()].map((r) => r.done);
    if (pendingReservations.length > 0) {
      await Promise.allSettled(pendingReservations);
    }
    const shutdownDeadline = Date.now() + SHUTDOWN_DURABLE_BUDGET_MS;
    const trackedIds = new Set<string>([...this.active.keys(), ...this.pendingFinalizations.keys()]);
    for (const pf of this.pendingFinalizations.values()) {
      this.markPendingFinalizationCancelled(pf, 'Manager shutdown');
    }
    // R5-P1-02: Separate graceful shutdown durability budget (15s) from interactive HTTP cancel budget (3.5s)
    // and NEVER silently exit 0 while an active audit still remains `running` on disk!
    const activeIds = [...this.active.keys()];
    const results = await Promise.allSettled(
      activeIds.map((id) =>
        this.cancel(id, undefined, 'Manager shutdown', {
          budgetMs: Math.max(500, shutdownDeadline - Date.now()),
        }),
      ),
    );
    for (const pfId of [...this.pendingFinalizations.keys()]) {
      await this.tryCommitPendingFinalization(pfId, shutdownDeadline);
    }
    const failures: string[] = [];
    for (const r of results) {
      if (r.status === 'rejected') {
        failures.push(String((r.reason as any)?.message || r.reason));
      }
    }
    for (const id of trackedIds) {
      const live = this.active.get(id);
      if (live?.child && live.child.exitCode === null && live.child.signalCode === null) {
        const remaining = shutdownDeadline - Date.now();
        if (remaining > 200) {
          await killProcessTree(live.child, {timeoutMs: remaining});
        }
        if (live.child.exitCode === null && live.child.signalCode === null) {
          const confirmWait = Math.min(2000, Math.max(100, shutdownDeadline - Date.now()));
          await waitForChildExitConfirmation(live.child, confirmWait);
        }
        if (live.child.exitCode === null && live.child.signalCode === null) {
          failures.push(`audit ${id} process termination could not be confirmed`);
        }
      }
      try {
        const cur = withNonBlockingBusyTimeout(this.deps.store.db, () => this.get(id));
        if (cur && cur.status === 'running') {
          failures.push(`audit ${id} still running on disk`);
        }
      } catch (err: any) {
        failures.push(`audit ${id} durability check failed: ${String(err?.message || err)}`);
      }
    }
    if (this.pendingFinalizations.size > 0 || failures.length > 0) {
      throw new Error(
        `Failed to durably persist sidecar audit cancellation during shutdown: ${failures.join('; ') || 'pending finalizations remain'}`,
      );
    }
  }

  private syncCardMessage(rec: SidecarAuditRunRecord): void {
    if (!rec.cardMessageId) return;
    const existing = this.deps.store.message(rec.cardMessageId);
    if (!existing) return;
    const card = auditRecordToCard(rec);
    const attachments = rec.transcriptAttachmentId
      ? Array.from(new Set([...(existing.attachments || []), rec.transcriptAttachmentId]))
      : existing.attachments || [];
    this.deps.store.patchMessage(rec.cardMessageId, {
      text: cardFallbackText(card),
      attachments,
      sidecarAudit: card,
    });
  }

  private prepareTranscriptBuffer(content: string): Buffer {
    const redacted = redactAuditSecrets(content);
    const buf = Buffer.from(redacted, 'utf8');
    return buf.length > MAX_TRANSCRIPT_BYTES
      ? Buffer.concat([buf.subarray(0, MAX_TRANSCRIPT_BYTES), Buffer.from('\n\n[... truncated ...]\n', 'utf8')])
      : buf;
  }

  /**
   * Publishes redacted transcript bytes with async SQLITE_BUSY retry up to `deadlineAt`
   * (non-blocking probes, R5-P1-03) so brief contention never strips transcripts from successful
   * audits in either file or SQLite content storage mode.
   */
  private async publishTranscript(
    rec: SidecarAuditRunRecord,
    clipped: Buffer,
    deadlineAt: number,
  ): Promise<{ok: true; attachmentId: string} | {ok: false; busy: boolean}> {
    const limit = Math.min(dataLimits(this.deps.cfg).attachmentBytes, MAX_TRANSCRIPT_BYTES + 1024);
    const fileName = `audit-${rec.id.slice(0, 8)}-${rec.engine}-${rec.roundNumber}.txt`;
    const backoffMs = [40, 80, 120, 180, 250];
    for (let attempt = 0; ; attempt++) {
      try {
        const contentDb = sqliteStorageWritesEnabled()
          ? withNonBlockingBusyTimeout(this.deps.store.db, () => contentDatabasePath(this.deps.store.db, this.deps.cfg.work))
          : undefined;
        const att = await receiveAttachment(
          this.deps.store,
          this.deps.cfg.work,
          fileName,
          'text/plain; charset=utf-8',
          limit,
          Readable.from([clipped]),
          this.deps.cfg.attachmentsPath,
          contentDb,
          {
            commit: (file, bindContentStore) => {
              withNonBlockingBusyTimeout(this.deps.store.db, () => {
                this.deps.store.transaction(() => {
                  bindContentStore();
                  this.deps.store.addAttachment(file);
                });
              });
            },
          },
        );
        return {ok: true, attachmentId: att.id};
      } catch (err) {
        if (!isSqliteBusyError(err)) {
          return {ok: false, busy: false};
        }
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
          return {ok: false, busy: true};
        }
        const waitMs = Math.min(backoffMs[Math.min(attempt, backoffMs.length - 1)], remaining);
        if (waitMs <= 0) {
          return {ok: false, busy: true};
        }
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }

  private async executeRun(
    rec: SidecarAuditRunRecord,
    target: AuditTargetResolution,
    parentChat: Conversation,
    effectiveCwd: string,
    effectiveTimeoutMs: number,
    previousAuditSummary: string | undefined,
    activeRun: ActiveRun,
  ): Promise<void> {
    let auditScratch: string | undefined;
    let closeScratch: (() => void) | undefined;
    let gitBefore: GitAuditSnapshot = {
      isGitRepo: false,
      branch: '',
      headSha: '',
      headFullSha: '',
      porcelain: '',
      diffHash: '',
      stagedHash: '',
      untrackedHash: null,
      diffStat: '',
      diffPatch: '',
      recentLog: '',
      diffSource: 'none',
    };
    let rawStdout = '';
    let rawStderr = '';
    let rawOutput = '';
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let finalStatus: SidecarAuditStatus = 'failed';
    let parsedVerdict: SidecarAuditVerdict | null = null;
    let errorMessage: string | null = null;
    let gitDirtyChanged = false;
    let gitCanaryStatus: SidecarGitCanaryStatus = 'unavailable';

    try {
      gitBefore = await captureGitContext(effectiveCwd);
      // G153-P1-09, R2-P1-05, R3-P1-03 & R3-P2-01: Collect the actual latest direct owner message
      // AND confirmed in-turn `steered`/`steered_completed` clarifications via indexed journal lookup,
      // passing them separately so prompt budget ALWAYS reserves space for confirmed clarifications.
      const promptOwnerId = rec.ownerInputId || latestOwnerInstructionId(this.deps.store, rec.conversationId);
      const ownerPrompt = collectOwnerPromptWithSteers(
        this.deps.store,
        rec.conversationId,
        promptOwnerId,
        parentChat.task || '',
      );
      auditScratch = resolveAuditScratchRoot(this.deps.cfg, rec.id);
      fs.mkdirSync(auditScratch, {recursive: true});
      closeScratch = trackChildScratch(this.deps.cfg, parentChat, auditScratch, rec.id, 'sidecar-audit');
      const prompt = buildSidecarAuditPrompt({
        ownerPromptText: ownerPrompt.baseText,
        ownerSteers: ownerPrompt.steers,
        earlierSteersOmitted: ownerPrompt.earlierSteersOmitted,
        request: rec.request,
        workdir: effectiveCwd,
        parentEngine: parentChat.engine,
        parentModel: parentChat.model,
        round: rec.roundNumber,
        maxRounds: rec.maxRounds,
        git: gitBefore,
        previousAuditSummary,
      }) + collectWorkerContext(this.deps.cfg, parentChat, target.engine, rec.request, auditScratch);

      if (activeRun.controller.signal.aborted || activeRun.cancelReason || this.shuttingDown) {
        finalStatus = 'cancelled';
        errorMessage = activeRun.cancelReason || 'Cancelled';
      } else {
        const execOut = await this.execEngine({
          scratchRoot: auditScratch,
          auditId: rec.id,
          engine: target.engine,
          profile: target.profile,
          model: target.model,
          effort: target.effort,
          cwd: effectiveCwd,
          prompt,
          timeoutMs: effectiveTimeoutMs,
          signal: activeRun.controller.signal,
          onChild: (child) => {
            activeRun.child = child;
            activeRun.drainChild = registerDrainChild(child, this.deps.cfg.python);
          },
        });
        rawOutput = execOut.rawOutput || '';
        rawStdout = execOut.stdout || '';
        rawStderr = execOut.stderr || '';
        exitCode = execOut.exitCode;
        exitSignal = execOut.exitSignal ?? null;

        if (activeRun.controller.signal.aborted || activeRun.cancelReason || execOut.aborted) {
          finalStatus = 'cancelled';
          errorMessage = activeRun.cancelReason || 'Cancelled';
        } else if (execOut.timedOut) {
          finalStatus = 'timeout';
          errorMessage = `Audit timed out (${Math.round(effectiveTimeoutMs / 1000)}s).`;
        } else if (exitCode !== 0) {
          // G152-P1-09 & G153-P1-06: Require strict exitCode === 0 before accepting any JSON verdict!
          finalStatus = 'failed';
          const exitDetail = exitSignal
            ? `by signal ${exitSignal}`
            : exitCode === null
              ? 'without exit code'
              : `with code ${exitCode}`;
          const stderrHint = rawStderr.trim().slice(-400);
          errorMessage = `Auditor process exited ${exitDetail}${stderrHint ? `: ${stderrHint}` : ''}`;
        } else {
          const parsed = parseAndValidateAuditVerdict(rawOutput.trim() ? rawOutput : rawStdout);
          if (parsed.ok) {
            finalStatus = 'completed';
            parsedVerdict = parsed.verdict;
          } else {
            finalStatus = 'failed_parse';
            errorMessage = parsed.error;
          }
        }
      }
    } catch (err: any) {
      const code = err?.code;
      if (code === 'AUDIT_TERMINATION_UNCONFIRMED') {
        activeRun.unconfirmedExit = true;
        finalStatus = 'failed';
        errorMessage = 'Auditor process termination could not be confirmed; scratch cleanup deferred until exit.';
      } else if (activeRun.controller.signal.aborted || activeRun.cancelReason || code === 'AUDIT_CANCELLED') {
        finalStatus = 'cancelled';
        errorMessage = activeRun.cancelReason || 'Cancelled';
      } else if (code === 'AUDIT_TIMEOUT') {
        finalStatus = 'timeout';
        errorMessage = `Audit timed out (${Math.round(effectiveTimeoutMs / 1000)}s).`;
      } else {
        finalStatus = 'failed';
        errorMessage = String(err?.message || err || 'Failed to start auditor').slice(0, 600);
      }
    } finally {
      const childStillAlive =
        Boolean(activeRun.unconfirmedExit) &&
        Boolean(activeRun.child && activeRun.child.exitCode === null && activeRun.child.signalCode === null);
      if (childStillAlive && activeRun.child) {
        const deferredScratch = auditScratch;
        const deferredClose = closeScratch;
        const deferredChild = activeRun.child;
        deferredChild.once('exit', () => {
          activeRun.unconfirmedExit = false;
          activeRun.finished = true;
          if (this.active.get(rec.id) === activeRun) this.active.delete(rec.id);
          if (deferredScratch) {
            try { fs.rmSync(deferredScratch, {recursive: true, force: true}); } catch {}
          }
          deferredClose?.();
          try { this.deps.notify(rec.conversationId, true); } catch {}
        });
      } else {
        if (auditScratch) {
          try { fs.rmSync(auditScratch, {recursive: true, force: true}); } catch { /* Retry during maintenance. */ }
        }
        closeScratch?.();
      }
    }

    // Sanitize errorMessage BEFORE any persistence (G152-P1-10)
    if (errorMessage) {
      errorMessage = redactAuditSecrets(errorMessage);
    }

    try {
      const canary = await checkGitCanary(effectiveCwd, gitBefore);
      gitCanaryStatus = canary.state;
      gitDirtyChanged = canary.changed;
    } catch {
      gitCanaryStatus = 'unavailable';
      gitDirtyChanged = false;
    }

    // Check cancellation before transcript so cancelled runs record accurate status
    if (!activeRun.unconfirmedExit && (activeRun.controller.signal.aborted || activeRun.cancelReason || this.shuttingDown)) {
      finalStatus = 'cancelled';
      parsedVerdict = null;
      errorMessage = redactAuditSecrets(activeRun.cancelReason || 'Cancelled');
    }

    const transcriptBody = [
      `=== Cohavero Sidecar Audit Transcript ===`,
      `Audit ID: ${rec.id}`,
      `Engine/Profile/Model: ${rec.engine} / ${rec.profile} / ${rec.model} (${rec.modelLabel}) effort=${rec.effort || 'none'}`,
      `Workdir: ${effectiveCwd}`,
      `Round: ${rec.roundNumber}/${rec.maxRounds}`,
      `Pre-commit execution status: ${finalStatus}`,
      `Exit code: ${exitCode === null ? 'n/a' : exitCode}${exitSignal ? ` (signal=${exitSignal})` : ''}`,
      `Git canary: ${gitCanaryStatus} (dirtyChanged=${gitDirtyChanged})`,
      `Goal: ${rec.request.goal}`,
      ...(errorMessage ? [`Error: ${errorMessage}`] : []),
      '',
      '--- PARSED VERDICT ---',
      parsedVerdict ? JSON.stringify(parsedVerdict, null, 2) : '(none)',
      '',
      '--- RAW OUTPUT ---',
      rawOutput.trim() ? rawOutput : rawStdout.trim() ? rawStdout : '(empty)',
      ...(rawStderr.trim() ? ['', '--- STDERR ---', rawStderr] : []),
    ].join('\n');

    const cancelledBeforeTranscript =
      activeRun.controller.signal.aborted || Boolean(activeRun.cancelReason) || this.shuttingDown;
    const transcriptIsForCancelledRun = finalStatus === 'cancelled';
    // G153-R8-P1-01: Check each stream's `.trim()` independently so whitespace-only stdout never hides useful stderr!
    const hasUsefulOutput = [rawOutput, rawStdout, rawStderr].some((text) => text.trim().length > 0);
    const needTranscript = !cancelledBeforeTranscript || hasUsefulOutput;
    const clippedTranscript = needTranscript ? this.prepareTranscriptBuffer(transcriptBody) : null;
    let transcriptAttachmentId: string | null = null;
    let pendingTranscript: PendingAuditTranscript | null = null;
    if (clippedTranscript) {
      // R5-P1-03 & R7-P1-01: Grant an inline async retry budget AND deferred recovery fallback to BOTH
      // normal completions and cancelled runs that produced partial stdout/stderr output!
      const pubBudgetMs = this.shuttingDown
        ? hasUsefulOutput
          ? 500
          : 0
        : cancelledBeforeTranscript && !hasUsefulOutput
          ? 0
          : TRANSCRIPT_INLINE_BUDGET_MS;
      const pubDeadline = Date.now() + pubBudgetMs;
      const pub = await this.publishTranscript(rec, clippedTranscript, pubDeadline);
      if (pub.ok) {
        transcriptAttachmentId = pub.attachmentId;
      } else if (pub.busy) {
        if (!cancelledBeforeTranscript && !transcriptIsForCancelledRun) {
          pendingTranscript = {rec, content: clippedTranscript, matchesCancelledRun: false};
        } else if (transcriptIsForCancelledRun && hasUsefulOutput) {
          pendingTranscript = {rec, content: clippedTranscript, matchesCancelledRun: true};
        }
      }
    }
    const finishedAt = new Date().toISOString();

    const cancelledBeforeCommit =
      activeRun.controller.signal.aborted || Boolean(activeRun.cancelReason) || this.shuttingDown;
    // G153-P2-01, R5-P1-03, R6-P2-01 & R7-P1-01: Never attach a pre-cancel `completed/approved`
    // transcript to a cancelled audit, while preserving a cancelled run's own partial-output transcript
    // across transient SQLite contention!
    const keepTranscript = !cancelledBeforeCommit || transcriptIsForCancelledRun;
    const keepPendingTranscript =
      pendingTranscript && (!cancelledBeforeCommit || pendingTranscript.matchesCancelledRun)
        ? pendingTranscript
        : null;
    const pendingFin: PendingFinalization = {
      auditId: rec.id,
      conversationId: rec.conversationId,
      initiator: rec.initiator,
      taskId: rec.taskId,
      committedStatus: cancelledBeforeCommit && !activeRun.unconfirmedExit ? 'cancelled' : finalStatus,
      committedVerdict: cancelledBeforeCommit || activeRun.unconfirmedExit ? null : parsedVerdict,
      committedError:
        cancelledBeforeCommit && !activeRun.unconfirmedExit
          ? redactAuditSecrets(activeRun.cancelReason || 'Cancelled')
          : errorMessage,
      gitDirtyChanged,
      gitCanaryStatus,
      transcriptAttachmentId: keepTranscript ? transcriptAttachmentId : null,
      transcriptMatchesCancelledRun: transcriptIsForCancelledRun && Boolean(transcriptAttachmentId),
      pendingTranscript: keepPendingTranscript,
      unconfirmedExit: Boolean(activeRun.unconfirmedExit),
      finishedAt,
      wakeState:
        rec.initiator === 'agent' && Boolean(rec.taskId) && !cancelledBeforeCommit && !transcriptIsForCancelledRun && !this.shuttingDown
          ? 'pending'
          : 'none',
    };

    if (this.shouldDeferPendingTranscript(pendingFin)) {
      // Defer finalization until async recovery publishes the transcript attachment first (R5-P1-03, R7-P1-01)
      this.pendingFinalizations.set(rec.id, pendingFin);
      this.scheduleRecoverySweep(300);
      return;
    }

    // Atomic conditional finalization with bounded non-blocking SQLITE_BUSY budget + in-process recovery fallback
    // (G152-P1-04..06, G153-P1-04, R2-P1-02, R4-P1-02, R5-P1-04)
    let finalized: SidecarAuditRunRecord | undefined;
    try {
      finalized = await runWithAsyncBusyBudget(
        this.deps.store.db,
        () => this.commitFinalization(pendingFin, activeRun),
        Date.now() + FINALIZE_INLINE_BUDGET_MS,
      );
    } catch (err) {
      // Re-apply any live cancellation that arrived while retrying against a locked DB!
      if (activeRun.controller.signal.aborted || Boolean(activeRun.cancelReason) || this.shuttingDown) {
        this.markPendingFinalizationCancelled(
          pendingFin,
          redactAuditSecrets(activeRun.cancelReason || 'Cancelled'),
        );
      }
      // Save finalized payload in-memory for recovery tick without re-running model or leaking unhandledRejection
      this.pendingFinalizations.set(rec.id, pendingFin);
      this.scheduleRecoverySweep(1000);
      try {
        const safeErr = redactAuditSecrets(String((err as any)?.message || err || 'SQLite update failed')).slice(0, 500);
        withNonBlockingBusyTimeout(this.deps.store.db, () => {
          this.deps.event(rec.conversationId, 'audit', 'Failed to persist audit result (finalization retry scheduled)', {
            auditId: rec.id,
            error: safeErr,
          });
        });
      } catch {}
      return;
    }

    if (!finalized) return;

    if (finalized.wakeState === 'pending' && !this.shuttingDown) {
      const delivered = withNonBlockingBusyTimeout(this.deps.store.db, () => this.deliverPendingWake(finalized!));
      let stillPending = false;
      try {
        stillPending = withNonBlockingBusyTimeout(this.deps.store.db, () => this.get(rec.id)?.wakeState === 'pending');
      } catch {
        stillPending = !delivered;
      }
      if (!delivered && stillPending) {
        this.scheduleRecoverySweep(1000);
      }
    }

    if (!activeRun.unconfirmedExit) {
      activeRun.finished = true;
    }
    this.deps.notify(rec.conversationId, true);
  }

  /**
   * Atomically delivers a pending wake obligation (`wake_state = 'pending' -> 'delivered' | 'skipped'`)
   * using a deterministic message UUID so retries or startup reconciliation never duplicate wakeups
   * and never lose notifications for waiting tasks (G152-P1-01, P1-02, P1-05).
   */
  private deliverPendingWake(rec: SidecarAuditRunRecord): boolean {
    try {
      if (rec.initiator !== 'agent' || !rec.taskId) {
        this.deps.store.db
          .prepare("UPDATE audit_runs SET wake_state = 'skipped' WHERE id = ? AND wake_state = 'pending'")
          .run(rec.id);
        return false;
      }
      const chat = this.deps.store.get(rec.conversationId);
      const currentStopRev = this.getStopRevision(chat);
      const skipWake = (manualReviewReason?: string): false => {
        // R4-P1-01 & R5-P1-04: Atomically mark wake_state='skipped', cancel any still-queued
        // (unstarted) audit_resume message, AND emit the manual-review event inside ONE transaction
        // so turnEngine.pump can NEVER dispatch a revoked wake and no late lock can stall the event!
        this.deps.store.transaction(() => {
          this.deps.store.db
            .prepare("UPDATE audit_runs SET wake_state = 'skipped' WHERE id = ? AND wake_state = 'pending'")
            .run(rec.id);
          this.revokeQueuedAuditResumeMessages(rec.conversationId, rec.id);
          if (manualReviewReason) {
            this.deps.event(
              rec.conversationId,
              'audit',
              'Automatic continuation after audit skipped; manual review required',
              {
                auditId: rec.id,
                taskId: rec.taskId,
                reason: manualReviewReason,
                legacyMigration: rec.stopRevision === null,
                manualReviewRequired: true,
              },
            );
          }
        });
        if (manualReviewReason) {
          this.deps.notify(rec.conversationId, true);
        }
        return false;
      };

      const activeTask = this.deps.ownerTasks.current(rec.conversationId);
      const taskStillOpen =
        rec.taskId === (chat.activeTaskId || '') &&
        Boolean(activeTask && activeTask.id === rec.taskId && !['completed', 'cancelled'].includes(activeTask.status));

      const projectStopped =
        this.deps.isProjectStopped(chat) ||
        isProjectStoppedInDb(this.deps.store.db, chat.project || `personal:${chat.id}`);
      const laneStopped =
        this.deps.isLaneStopped(chat) ||
        isLaneEffectivelyStopped(this.deps.store.db, chat) ||
        Boolean(chat.ownerStop?.stopped) ||
        chat.status === 'paused_by_owner';

      if (laneStopped || projectStopped) {
        // R4-P2-02: For migrated legacy G152 rows with an open task where Stop is STILL active,
        // also emit the manual-review event while keeping 0 automatic wakes!
        const legacyHeldReason =
          rec.stopRevision === null && taskStillOpen
            ? projectStopped
              ? 'legacy_project_stop_active'
              : 'legacy_lane_stop_active'
            : undefined;
        return skipWake(legacyHeldReason);
      }
      if (rec.stopRevision !== null && (!currentStopRev || currentStopRev !== rec.stopRevision)) {
        return skipWake();
      }
      if (
        this.deps.workspaceMail
          .blockingIncomingWorks(rec.conversationId)
          .some(
            (w) =>
              w.origin !== 'chat' &&
              w.conversationId === rec.conversationId &&
              ['uncertain', 'waiting_owner'].includes(w.status),
          )
      ) {
        return skipWake();
      }

      // Must match the exact active, non-terminal owner task (allows mid-audit owner questions in SAME task)
      if (!taskStillOpen || !activeTask) {
        return skipWake();
      }

      // R3-P1-02: For migrated legacy G152 rows (`stopRevision === null`), verify lane & project
      // Stop history relative to this audit and fail closed to manual review if freshness cannot be confirmed.
      if (rec.stopRevision === null) {
        const legacyCheck = verifyLegacyWakeFreshness(this.deps.store, chat, activeTask, rec, currentStopRev);
        if (!legacyCheck.ok) {
          return skipWake(legacyCheck.reason);
        }
      }

      const resumeId = deterministicUuid(`audit-resume:${rec.id}`);
      const latestOwner = latestOwnerInstructionId(this.deps.store, rec.conversationId, rec.taskId);
      const receipt: SelfContinueReceipt = {
        version: 1,
        kind: 'audit_resume',
        auditId: rec.id,
        taskId: rec.taskId,
        ownerInputId: rec.ownerInputId || latestOwner || '',
        resumeId,
        createdAt: new Date().toISOString(),
      };
      const text = buildWakeMessageText(rec);
      const attachments = rec.transcriptAttachmentId ? [rec.transcriptAttachmentId] : [];

      let enqueuedNow = false;
      let shouldPump = false;
      this.deps.store.transaction(() => {
        const already =
          this.deps.store.message(resumeId) ||
          this.deps.store
            .queuedMessages(rec.conversationId)
            .find((m) => m.selfContinue?.kind === 'audit_resume' && m.selfContinue.auditId === rec.id);
        if (!already) {
          // G152-P1-01: Use canonical SYSTEM_SENDER_AUDIT ('AgentWorkspace · audit') sender so OwnerTasks.bind()
          // binds the resumed turn directly to `receipt.taskId` and report_task succeeds!
          this.deps.store.enqueue(rec.conversationId, resumeId, text, attachments, {
            role: 'system',
            sender: SYSTEM_SENDER_AUDIT,
            deliveryMode: 'after_step',
            taskId: rec.taskId!,
          });
          this.deps.store.patchMessage(resumeId, {selfContinue: receipt});
          enqueuedNow = true;
          shouldPump = true;
        } else if (already.status === 'queued') {
          shouldPump = true;
        }
        if (shouldPump) {
          const cur = this.deps.store.get(rec.conversationId);
          if (['waiting_children', 'waiting_owner', 'completed'].includes(cur.status)) {
            this.deps.store.update(rec.conversationId, {status: 'idle', error: null});
          }
        }
        this.deps.store.db
          .prepare("UPDATE audit_runs SET wake_state = 'delivered' WHERE id = ? AND wake_state = 'pending'")
          .run(rec.id);
      });

      if (shouldPump) {
        this.deps.triggerPump(rec.conversationId);
        this.deps.notify(rec.conversationId, true);
      }
      return enqueuedNow;
    } catch {
      // Leave wake_state = 'pending' so reconcilePendingWakes() / startup recovery delivers it once without re-running model!
      return false;
    }
  }
}
