/**
 * Automatic CLI engine updater with immutable staging, quarantine protocol smoke-tests,
 * atomic pointer activation (`engine-versions.ts`), and automatic startup-failure rollback.
 *
 * Designed for Windows & POSIX without overwriting locked running `.exe` binaries:
 * 1. Snapshots the currently working baseline binary into `engines/<engine>/<ver>/` before
 *    running native `<cli> update`, unlocking the system binary and guaranteeing a rollback target.
 * 2. Runs native `<cli> update` (`codex update`, `claude update`, `agy update`) and also checks
 *    extra local sources (e.g. Microsoft Store `OpenAI.Codex` MSIX on Windows).
 * 3. Stages any strictly newer non-quarantined semver into an immutable folder (`activate: false`)
 *    and runs a live protocol smoke-test (`app-server model/list`, Claude SDK `supportedModels`,
 *    or `agy models`) before flipping `current.json`.
 * 4. Monitors the first real chat starts on the newly activated version and automatically rolls
 *    back to `previousVersion` + quarantines the bad release if 2 consecutive startup errors occur.
 */
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {Config} from './config.ts';
import {profilesForEngine} from './catalog.ts';
import {
  defaultEngineExecutable,
  installEngineVersionFromPath,
  listEngineVersions,
  MANAGED_ENGINES,
  removeEngineVersion,
  resolveEngineExecutable,
  switchEngineVersion,
  validateVersionName,
  verifyEngineExecutable,
} from './engine-versions.ts';
import type {LiveModelCatalogService, LiveModelEntry} from './live-model-catalog.ts';
import type {Conversation, Engine} from './types.ts';

const execFileAsync = promisify(execFile);

const WINDOWS_APPS_CODEX_CLI_FILES = [
  'codex.exe',
  'codex-code-mode-host.exe',
  'codex-command-runner.exe',
  'codex-windows-sandbox-service.exe',
  'codex-windows-sandbox-setup.exe',
  'rg.exe',
] as const;

export const DEFAULT_AUTO_UPDATE_INTERVAL_MS = 2 * 60 * 60 * 1000;
const STARTUP_CHECK_DELAY_MS = 30_000;
const ROLLBACK_FAILURE_THRESHOLD = 2;

export type EngineUpdateSourceKind = 'standalone_dir' | 'file' | 'windows_apps_codex';

export interface EngineUpdateCandidate {
  version: string;
  sourceKind: EngineUpdateSourceKind;
  sourcePath: string;
  executablePath: string;
  label: string;
}

export interface QuarantinedVersionRecord {
  at: string;
  reason: string;
}

export interface EngineAutoUpdateEngineState {
  enabled: boolean;
  currentVersion: string | null;
  previousVersion: string | null;
  activatedAt: string | null;
  confirmedHealthy: boolean;
  consecutiveFailures: number;
  lastCheckAt: string | null;
  lastUpdateAt: string | null;
  lastStatus: 'idle' | 'up_to_date' | 'updated' | 'rolled_back' | 'quarantined' | 'error' | 'deferred';
  lastMessage: string;
  lastSource: string | null;
  lastAddedModels: string[];
  quarantined: Record<string, QuarantinedVersionRecord>;
}

export interface EngineAutoUpdatePersistedState {
  version: 1;
  autoUpdateEnabled: boolean;
  engines: Record<Engine, EngineAutoUpdateEngineState>;
}

export interface EngineUpdateCheckResult {
  engine: Engine;
  status: EngineAutoUpdateEngineState['lastStatus'] | 'disabled';
  version: string | null;
  previousVersion: string | null;
  addedModels: string[];
  message: string;
}

export interface EngineAutoUpdateDeps {
  cfg: Config;
  liveModelCatalog: LiveModelCatalogService;
  allConversations: () => Conversation[];
  inUseVersionsForEngine: (engine: Engine) => Set<string>;
  closeIdleAgentsForEngine: (engine: Engine) => Promise<void>;
  isBlocked?: () => boolean;
  onStateChanged?: (engine?: Engine) => void;
  runNativeUpdate?: (engine: Engine, executable: string, cfg: Config) => Promise<{ok: boolean; output: string}>;
  discoverExtraCandidates?: (engine: Engine, cfg: Config) => Promise<EngineUpdateCandidate[]>;
  probeExecutableVersion?: (engine: Engine, executable: string) => Promise<string | null>;
  protocolSmokeTest?: (
    engine: Engine,
    executable: string,
  ) => Promise<{models: LiveModelEntry[]; level: 'protocol' | 'version_only'}>;
  now?: () => number;
  maxRetainedVersions?: number;
  allowInTestMode?: boolean;
}

export function parseCliVersion(rawOutput: string): string | null {
  const text = String(rawOutput || '').trim();
  if (!text) return null;
  const m = /(?:^|[^0-9A-Za-z])v?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z._-]+)?)(?=$|\s|\)|,|;)/.exec(text);
  if (!m?.[1]) return null;
  try {
    return validateVersionName(m[1]);
  } catch {
    return null;
  }
}

interface ParsedSemver {
  nums: number[];
  pre: string[];
}

function parseSemverTuple(raw: string): ParsedSemver | null {
  const clean = raw.trim().replace(/^v/i, '');
  const m = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z._-]+))?$/.exec(clean);
  if (!m) return null;
  const nums = m[1].split('.').map((n) => Number(n));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const pre = m[2] ? m[2].split('.') : [];
  return {nums, pre};
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (!pa || !pb) return a.localeCompare(b, 'en', {numeric: true});
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const da = pa.nums[i] ?? 0;
    const db = pb.nums[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  // Release > prerelease (e.g. 1.0.0 > 1.0.0-beta.1)
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const preLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < preLen; i++) {
    const sa = pa.pre[i];
    const sb = pb.pre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    if (sa === sb) continue;
    const na = /^\d+$/.test(sa) ? Number(sa) : null;
    const nb = /^\d+$/.test(sb) ? Number(sb) : null;
    if (na !== null && nb !== null) return na > nb ? 1 : -1;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return sa.localeCompare(sb, 'en');
  }
  return 0;
}

const NON_ROLLBACK_ERROR_RE =
  /stopping|shutting down|restarting|cancel|abort|auth|login|unauthorized|forbidden|401|403|429|quota|rate.?limit|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|network|gemini preparation|preparing gemini|changed (?:during|while)|not_accepted|profile .*not found/i;

export function isRollbackEligibleStartupError(err: unknown): boolean {
  if (!err) return false;
  const status = typeof (err as any)?.status === 'number' ? (err as any).status : 0;
  if (status === 401 || status === 403 || status === 409 || status === 429 || status === 503) return false;
  if ((err as any)?.notAccepted === true) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (!msg.trim() || NON_ROLLBACK_ERROR_RE.test(msg)) return false;
  return true;
}

function emptyEngineState(): EngineAutoUpdateEngineState {
  return {
    enabled: true,
    currentVersion: null,
    previousVersion: null,
    activatedAt: null,
    confirmedHealthy: false,
    consecutiveFailures: 0,
    lastCheckAt: null,
    lastUpdateAt: null,
    lastStatus: 'idle',
    lastMessage: '',
    lastSource: null,
    lastAddedModels: [],
    quarantined: {},
  };
}

function defaultPersistedState(autoUpdateEnabled: boolean): EngineAutoUpdatePersistedState {
  return {
    version: 1,
    autoUpdateEnabled,
    engines: {
      codex: emptyEngineState(),
      claude: emptyEngineState(),
      gemini: emptyEngineState(),
    },
  };
}

function resolveCodexSourceFromRealExe(realExe: string): {sourceKind: EngineUpdateSourceKind; sourcePath: string} {
  // Codex standalone release layout: <releaseDir>/bin/codex.exe + <releaseDir>/codex-package.json
  const binDir = path.dirname(realExe);
  const parentDir = path.dirname(binDir);
  if (
    path.basename(binDir).toLowerCase() === 'bin' &&
    fs.existsSync(path.join(parentDir, 'codex-package.json'))
  ) {
    return {sourceKind: 'standalone_dir', sourcePath: parentDir};
  }
  return {sourceKind: 'file', sourcePath: realExe};
}

async function defaultRunNativeUpdate(
  engine: Engine,
  executable: string,
  cfg: Config,
): Promise<{ok: boolean; output: string}> {
  const env: NodeJS.ProcessEnv = {...process.env};
  delete env.DISABLE_AUTOUPDATER;
  delete env.DISABLE_UPDATES;
  delete env.CLAUDECODE;
  if (engine === 'codex') {
    env.CODEX_HOME = path.join(cfg.userRoot, '.codex');
    env.CODEX_SQLITE_HOME = env.CODEX_HOME;
  }
  try {
    const ext = path.extname(executable).toLowerCase();
    const res =
      process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')
        ? await execFileAsync(
            process.env.ComSpec || 'cmd.exe',
            ['/d', '/s', '/c', `""${executable}" update"`],
            {encoding: 'utf8', timeout: 120_000, windowsHide: true, windowsVerbatimArguments: true, env},
          )
        : await execFileAsync(executable, ['update'], {
            encoding: 'utf8',
            timeout: 120_000,
            windowsHide: true,
            env,
          });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim().slice(0, 600);
    return {ok: true, output: out};
  } catch (err: any) {
    const out = `${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`.trim().slice(0, 600);
    return {ok: false, output: out};
  }
}

async function defaultDiscoverExtraCandidates(
  engine: Engine,
  cfg: Config,
  probeVersion: (engine: Engine, exe: string) => Promise<string | null>,
): Promise<EngineUpdateCandidate[]> {
  if (engine !== 'codex' || process.platform !== 'win32') return [];
  try {
    const pwsh = cfg.powershell || 'pwsh';
    const res = await execFileAsync(
      pwsh,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1 -ExpandProperty InstallLocation)",
      ],
      {encoding: 'utf8', timeout: 10_000, windowsHide: true},
    );
    const installLoc = String(res.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
    if (!installLoc) return [];
    const resourcesDir = path.join(installLoc, 'app', 'resources');
    const codexExe = path.join(resourcesDir, 'codex.exe');
    if (!fs.existsSync(codexExe) || !fs.statSync(codexExe).isFile()) return [];
    const ver = await probeVersion('codex', codexExe);
    if (!ver) return [];
    return [
      {
        version: ver,
        sourceKind: 'windows_apps_codex',
        sourcePath: resourcesDir,
        executablePath: codexExe,
        label: 'OpenAI Codex Desktop (WindowsApps)',
      },
    ];
  } catch {
    return [];
  }
}

export class EngineAutoUpdater {
  private state: EngineAutoUpdatePersistedState;
  private inflight = new Map<Engine, Promise<EngineUpdateCheckResult>>();
  private rollbackInflight = new Map<Engine, Promise<boolean>>();
  private intervalTimer?: ReturnType<typeof setInterval>;
  private startupTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private deps: EngineAutoUpdateDeps) {
    const defaultEnabled =
      !deps.cfg.testMode && deps.cfg.engineUpdatesEnabled !== false && deps.cfg.engineAutoUpdate !== false;
    this.state = this.loadState(defaultEnabled);
  }

  private stateFile(): string {
    return path.join(this.deps.cfg.runtime, 'engine-auto-update.json');
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private isFeatureAllowed(): boolean {
    if (this.deps.cfg.testMode && !this.deps.allowInTestMode) return false;
    if (this.deps.cfg.engineUpdatesEnabled === false) return false;
    return true;
  }

  private loadState(defaultEnabled: boolean): EngineAutoUpdatePersistedState {
    const base = defaultPersistedState(defaultEnabled);
    try {
      const file = this.stateFile();
      if (!fs.existsSync(file)) return base;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof parsed?.autoUpdateEnabled === 'boolean') {
        base.autoUpdateEnabled = parsed.autoUpdateEnabled;
      }
      for (const eng of MANAGED_ENGINES) {
        const raw = parsed?.engines?.[eng];
        if (!raw || typeof raw !== 'object') continue;
        base.engines[eng] = {
          enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
          currentVersion: typeof raw.currentVersion === 'string' ? raw.currentVersion : null,
          previousVersion: typeof raw.previousVersion === 'string' ? raw.previousVersion : null,
          activatedAt: typeof raw.activatedAt === 'string' ? raw.activatedAt : null,
          confirmedHealthy: !!raw.confirmedHealthy,
          consecutiveFailures: Number.isFinite(raw.consecutiveFailures) ? Math.max(0, Math.floor(raw.consecutiveFailures)) : 0,
          lastCheckAt: typeof raw.lastCheckAt === 'string' ? raw.lastCheckAt : null,
          lastUpdateAt: typeof raw.lastUpdateAt === 'string' ? raw.lastUpdateAt : null,
          lastStatus: typeof raw.lastStatus === 'string' ? raw.lastStatus : 'idle',
          lastMessage: typeof raw.lastMessage === 'string' ? raw.lastMessage : '',
          lastSource: typeof raw.lastSource === 'string' ? raw.lastSource : null,
          lastAddedModels: Array.isArray(raw.lastAddedModels)
            ? raw.lastAddedModels.filter((x: unknown): x is string => typeof x === 'string')
            : [],
          quarantined:
            raw.quarantined && typeof raw.quarantined === 'object' && !Array.isArray(raw.quarantined)
              ? raw.quarantined
              : {},
        };
      }
    } catch {}
    return base;
  }

  private persistState(): void {
    try {
      const file = this.stateFile();
      fs.mkdirSync(path.dirname(file), {recursive: true});
      const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
      try {
        fs.renameSync(tmp, file);
      } catch (err) {
        try { fs.rmSync(tmp, {force: true}); } catch {}
        throw err;
      }
    } catch {}
  }

  getStatusSnapshot(): {
    enabled: boolean;
    featureAllowed: boolean;
    intervalMs: number;
    checkingEngines: Engine[];
    engines: Record<Engine, EngineAutoUpdateEngineState>;
  } {
    return {
      enabled: this.state.autoUpdateEnabled && this.isFeatureAllowed(),
      featureAllowed: this.isFeatureAllowed(),
      intervalMs: this.deps.cfg.engineAutoUpdateIntervalMs ?? DEFAULT_AUTO_UPDATE_INTERVAL_MS,
      checkingEngines: [...this.inflight.keys()],
      engines: structuredClone(this.state.engines),
    };
  }

  setAutoUpdateEnabled(enabled: boolean, engine?: Engine): ReturnType<EngineAutoUpdater['getStatusSnapshot']> {
    if (engine) {
      this.state.engines[engine].enabled = !!enabled;
    } else {
      this.state.autoUpdateEnabled = !!enabled;
    }
    this.persistState();
    this.deps.onStateChanged?.(engine);
    return this.getStatusSnapshot();
  }

  clearQuarantine(engine: Engine, version?: string): ReturnType<EngineAutoUpdater['getStatusSnapshot']> {
    if (version) {
      delete this.state.engines[engine].quarantined[version];
    } else {
      this.state.engines[engine].quarantined = {};
    }
    this.persistState();
    this.deps.onStateChanged?.(engine);
    return this.getStatusSnapshot();
  }

  start(): void {
    if (this.disposed || !this.isFeatureAllowed()) return;
    if (this.intervalTimer || this.startupTimer) return;
    const intervalMs = this.deps.cfg.engineAutoUpdateIntervalMs ?? DEFAULT_AUTO_UPDATE_INTERVAL_MS;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      if (!this.disposed && this.state.autoUpdateEnabled) {
        void this.checkAll({manual: false}).catch(() => {});
      }
    }, STARTUP_CHECK_DELAY_MS);
    this.startupTimer.unref?.();
    this.intervalTimer = setInterval(() => {
      if (!this.disposed && this.state.autoUpdateEnabled) {
        void this.checkAll({manual: false}).catch(() => {});
      }
    }, intervalMs);
    this.intervalTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
  }

  private async probeVersion(engine: Engine, executable: string): Promise<string | null> {
    if (this.deps.probeExecutableVersion) {
      return await this.deps.probeExecutableVersion(engine, executable);
    }
    try {
      const raw = await verifyEngineExecutable(executable, engine);
      return parseCliVersion(raw);
    } catch {
      return null;
    }
  }

  private async runProtocolSmokeTest(
    engine: Engine,
    executable: string,
  ): Promise<{models: LiveModelEntry[]; level: 'protocol' | 'version_only'}> {
    if (this.deps.protocolSmokeTest) {
      return await this.deps.protocolSmokeTest(engine, executable);
    }
    if (engine === 'gemini') {
      const models = await this.deps.liveModelCatalog.probeGeminiExecutable(executable, 15_000);
      if (models.length === 0) throw new Error('Gemini smoke test returned an empty model catalog');
      return {models, level: 'protocol'};
    }
    const engineProfiles = profilesForEngine(this.deps.cfg, engine);
    const probeProfile = engineProfiles.find((p) => !p.local && p.hasLogin);
    if (!probeProfile) {
      // No authenticated non-local profile configured on this machine; `--version` check suffices.
      return {models: [], level: 'version_only'};
    }
    const models =
      engine === 'codex'
        ? await this.deps.liveModelCatalog.probeCodexExecutable(executable, probeProfile, 15_000, {
            requirePerTurnSpeed: true,
          })
        : await this.deps.liveModelCatalog.probeClaudeExecutable(executable, probeProfile, 15_000);
    if (models.length === 0) {
      throw new Error(`Protocol smoke test for ${engine} returned an empty model list`);
    }
    return {models, level: 'protocol'};
  }

  private internalInstallCfg(): Config {
    // Trusted internal staging bypasses HTTP engineInstallAllowedRoots restriction.
    const {engineInstallAllowedRoots: _ignored, ...rest} = this.deps.cfg;
    return rest;
  }

  private async stageCandidate(engine: Engine, cand: EngineUpdateCandidate): Promise<string> {
    const snap = listEngineVersions(this.deps.cfg, engine);
    const existing = snap.versions.find((v) => v.version.toLowerCase() === cand.version.toLowerCase());
    if (existing) return existing.executable;

    const internalCfg = this.internalInstallCfg();
    if (cand.sourceKind === 'windows_apps_codex') {
      const tmpRoot = path.join(
        this.deps.cfg.cache || this.deps.cfg.runtime,
        `codex-msix-stage-${cand.version}-${process.pid}-${Date.now()}-${randomUUID().slice(0, 6)}`,
      );
      fs.mkdirSync(tmpRoot, {recursive: true});
      try {
        let copiedMain = false;
        for (const name of WINDOWS_APPS_CODEX_CLI_FILES) {
          const srcFile = path.join(cand.sourcePath, name);
          if (fs.existsSync(srcFile) && fs.statSync(srcFile).isFile()) {
            fs.copyFileSync(srcFile, path.join(tmpRoot, name));
            if (name === 'codex.exe') copiedMain = true;
          }
        }
        if (!copiedMain) {
          throw new Error('codex.exe not found in OpenAI.Codex package (WindowsApps)');
        }
        const installed = await installEngineVersionFromPath(internalCfg, engine, cand.version, tmpRoot, false);
        const found = installed.versions.find((v) => v.version.toLowerCase() === cand.version.toLowerCase());
        if (!found) throw new Error(`Failed to locate installed version ${engine}/${cand.version}`);
        return found.executable;
      } finally {
        try { fs.rmSync(tmpRoot, {recursive: true, force: true}); } catch {}
      }
    }

    const installed = await installEngineVersionFromPath(internalCfg, engine, cand.version, cand.sourcePath, false);
    const found = installed.versions.find((v) => v.version.toLowerCase() === cand.version.toLowerCase());
    if (!found) throw new Error(`Failed to locate installed version ${engine}/${cand.version}`);
    return found.executable;
  }

  private async ensureBaselineSnapshot(engine: Engine): Promise<string | null> {
    const snap = listEngineVersions(this.deps.cfg, engine);
    if (snap.activeVersion) return snap.activeVersion;
    const defaultExe = defaultEngineExecutable(this.deps.cfg, engine);
    if (!defaultExe || !fs.existsSync(defaultExe)) return null;
    let realExe: string;
    try {
      realExe = fs.realpathSync(defaultExe);
    } catch {
      return null;
    }
    const ver = await this.probeVersion(engine, realExe);
    if (!ver) return null;
    const existing = snap.versions.find((v) => v.version.toLowerCase() === ver.toLowerCase());
    if (existing) {
      await switchEngineVersion(this.deps.cfg, engine, existing.version, {skipVerify: true});
    } else {
      const resolvedSrc =
        engine === 'codex'
          ? resolveCodexSourceFromRealExe(realExe)
          : {sourceKind: 'file' as const, sourcePath: realExe};
      await this.stageCandidate(engine, {
        version: ver,
        sourceKind: resolvedSrc.sourceKind,
        sourcePath: resolvedSrc.sourcePath,
        executablePath: realExe,
        label: 'Baseline snapshot',
      });
      await switchEngineVersion(this.deps.cfg, engine, ver, {skipVerify: true});
    }
    const es = this.state.engines[engine];
    es.currentVersion = ver;
    es.confirmedHealthy = true;
    es.consecutiveFailures = 0;
    this.persistState();
    await this.deps.closeIdleAgentsForEngine(engine);
    return ver;
  }

  private pruneOldVersions(engine: Engine): void {
    if (this.deps.isBlocked?.()) return;
    const maxRetained = Math.max(2, this.deps.maxRetainedVersions ?? 2);
    const snap = listEngineVersions(this.deps.cfg, engine);
    if (snap.versions.length <= maxRetained) return;
    const es = this.state.engines[engine];
    const inUse = this.deps.inUseVersionsForEngine(engine);
    const protectedVersions = new Set<string>();
    if (snap.activeVersion) protectedVersions.add(snap.activeVersion.toLowerCase());
    if (es.previousVersion) protectedVersions.add(es.previousVersion.toLowerCase());
    for (const u of inUse) protectedVersions.add(u.toLowerCase());

    const sorted = [...snap.versions].sort((a, b) => compareSemver(b.version, a.version));
    let kept = 0;
    for (const v of sorted) {
      if (protectedVersions.has(v.version.toLowerCase())) {
        kept++;
        continue;
      }
      if (kept < maxRetained) {
        kept++;
        continue;
      }
      try {
        removeEngineVersion(this.deps.cfg, engine, v.version, inUse);
      } catch {}
    }
  }

  async checkAll(options: {manual?: boolean} = {}): Promise<EngineUpdateCheckResult[]> {
    const results: EngineUpdateCheckResult[] = [];
    for (const engine of MANAGED_ENGINES) {
      results.push(await this.checkEngine(engine, options));
    }
    return results;
  }

  async checkEngine(
    engine: Engine,
    options: {manual?: boolean; skipNativeUpdate?: boolean} = {},
  ): Promise<EngineUpdateCheckResult> {
    const existing = this.inflight.get(engine);
    if (existing) return existing;

    const task = this.runCheckEngine(engine, options).finally(() => {
      if (this.inflight.get(engine) === task) this.inflight.delete(engine);
    });
    this.inflight.set(engine, task);
    this.deps.onStateChanged?.(engine);
    try {
      return await task;
    } finally {
      this.deps.onStateChanged?.(engine);
    }
  }

  private async runCheckEngine(
    engine: Engine,
    options: {manual?: boolean; skipNativeUpdate?: boolean},
  ): Promise<EngineUpdateCheckResult> {
    const es = this.state.engines[engine];
    if (!this.isFeatureAllowed()) {
      return {
        engine,
        status: 'disabled',
        version: es.currentVersion,
        previousVersion: es.previousVersion,
        addedModels: [],
        message: 'Engine updates are disabled in configuration.',
      };
    }
    if (!options.manual && (!this.state.autoUpdateEnabled || !es.enabled)) {
      return {
        engine,
        status: 'disabled',
        version: es.currentVersion,
        previousVersion: es.previousVersion,
        addedModels: [],
        message: 'Auto-update is disabled for this engine.',
      };
    }
    if (this.deps.isBlocked?.()) {
      es.lastStatus = 'deferred';
      es.lastMessage = 'Check deferred: backup or shift handover is in progress.';
      this.persistState();
      return {
        engine,
        status: 'deferred',
        version: es.currentVersion,
        previousVersion: es.previousVersion,
        addedModels: [],
        message: es.lastMessage,
      };
    }

    const checkAt = this.nowIso();
    try {
      // 1. Snapshot baseline working version before mutating system CLI so rollback is always guaranteed.
      const baselineVer = await this.ensureBaselineSnapshot(engine);
      const snapBefore = listEngineVersions(this.deps.cfg, engine);
      const activeVersion = snapBefore.activeVersion || baselineVer;
      if (activeVersion) {
        es.currentVersion = activeVersion;
      }

      // 2. Invoke native CLI self-updater (`codex update` / `claude update` / `agy update`).
      const defaultExe = defaultEngineExecutable(this.deps.cfg, engine);
      const runUpdate = this.deps.runNativeUpdate ?? defaultRunNativeUpdate;
      let updateOutput = '';
      if (!options.skipNativeUpdate && defaultExe && fs.existsSync(defaultExe)) {
        const res = await runUpdate(engine, defaultExe, this.deps.cfg);
        updateOutput = res.output;
      }

      // 3. Collect all candidate binaries (system default + extra local sources like WindowsApps Codex).
      const candidates: EngineUpdateCandidate[] = [];
      if (defaultExe && fs.existsSync(defaultExe)) {
        try {
          const realExe = fs.realpathSync(defaultExe);
          const sysVer = await this.probeVersion(engine, realExe);
          if (sysVer) {
            const resolvedSrc =
              engine === 'codex'
                ? resolveCodexSourceFromRealExe(realExe)
                : {sourceKind: 'file' as const, sourcePath: realExe};
            candidates.push({
              version: sysVer,
              sourceKind: resolvedSrc.sourceKind,
              sourcePath: resolvedSrc.sourcePath,
              executablePath: realExe,
              label: `${engine} CLI (system)`,
            });
          }
        } catch {}
      }
      const extra = this.deps.discoverExtraCandidates
        ? await this.deps.discoverExtraCandidates(engine, this.deps.cfg)
        : await defaultDiscoverExtraCandidates(engine, this.deps.cfg, (e, exe) => this.probeVersion(e, exe));
      candidates.push(...extra);

      // Deduplicate and filter strictly newer non-quarantined candidates.
      const eligible = candidates
        .filter((c) => !es.quarantined[c.version])
        .filter((c) => !activeVersion || compareSemver(c.version, activeVersion) > 0)
        .sort((a, b) => {
          const cmp = compareSemver(b.version, a.version);
          if (cmp !== 0) return cmp;
          // Prefer native standalone over WindowsApps extract when versions match.
          if (a.sourceKind !== b.sourceKind) {
            if (a.sourceKind === 'windows_apps_codex') return 1;
            if (b.sourceKind === 'windows_apps_codex') return -1;
          }
          return 0;
        });

      const best = eligible[0];
      if (!best) {
        es.lastCheckAt = checkAt;
        es.lastStatus = 'up_to_date';
        es.lastMessage = activeVersion
          ? `Up to date: ${activeVersion}`
          : updateOutput || 'No updates found.';
        this.persistState();
        return {
          engine,
          status: 'up_to_date',
          version: activeVersion,
          previousVersion: es.previousVersion,
          addedModels: [],
          message: es.lastMessage,
        };
      }

      if (this.deps.isBlocked?.()) {
        es.lastCheckAt = checkAt;
        es.lastStatus = 'deferred';
        es.lastMessage = `Found version ${best.version}; installation deferred until backup completes.`;
        this.persistState();
        return {
          engine,
          status: 'deferred',
          version: activeVersion,
          previousVersion: es.previousVersion,
          addedModels: [],
          message: es.lastMessage,
        };
      }

      // 4. Stage candidate into immutable folder (activate: false).
      const prevModelIds = new Set(this.deps.liveModelCatalog.getCachedModelIds(engine));
      const stagedExe = await this.stageCandidate(engine, best);

      // 5. Quarantine protocol smoke-test BEFORE switching current.json.
      let smoke: {models: LiveModelEntry[]; level: 'protocol' | 'version_only'};
      try {
        smoke = await this.runProtocolSmokeTest(engine, stagedExe);
      } catch (smokeErr: any) {
        try {
          removeEngineVersion(this.deps.cfg, engine, best.version, this.deps.inUseVersionsForEngine(engine));
        } catch {}
        const reason = String(smokeErr?.message || smokeErr || 'Smoke-test failed').slice(0, 300);
        es.quarantined[best.version] = {at: this.nowIso(), reason};
        es.lastCheckAt = checkAt;
        es.lastStatus = 'quarantined';
        es.lastMessage = `Version ${best.version} quarantined: ${reason}`;
        this.persistState();
        return {
          engine,
          status: 'quarantined',
          version: activeVersion,
          previousVersion: es.previousVersion,
          addedModels: [],
          message: es.lastMessage,
        };
      }

      if (this.deps.isBlocked?.()) {
        es.lastCheckAt = checkAt;
        es.lastStatus = 'deferred';
        es.lastMessage = `Version ${best.version} verified; switch deferred until backup completes.`;
        this.persistState();
        return {
          engine,
          status: 'deferred',
          version: activeVersion,
          previousVersion: es.previousVersion,
          addedModels: [],
          message: es.lastMessage,
        };
      }

      // 6. Atomically activate, recycle idle agents, invalidate & refresh live catalog, prune old versions.
      const prevActive = listEngineVersions(this.deps.cfg, engine).activeVersion;
      await switchEngineVersion(this.deps.cfg, engine, best.version, {skipVerify: true});
      const addedModels =
        prevModelIds.size > 0
          ? smoke.models.map((m) => m.id).filter((id) => !prevModelIds.has(id))
          : [];
      const activatedAt = this.nowIso();
      if (prevActive && prevActive.toLowerCase() !== best.version.toLowerCase()) {
        es.previousVersion = prevActive;
      }
      es.currentVersion = best.version;
      es.activatedAt = activatedAt;
      es.lastCheckAt = checkAt;
      es.lastUpdateAt = activatedAt;
      es.confirmedHealthy = false;
      es.consecutiveFailures = 0;
      es.lastStatus = 'updated';
      es.lastSource = best.label;
      es.lastAddedModels = addedModels;
      es.lastMessage =
        addedModels.length > 0
          ? `Updated to ${best.version} (${best.label}); new models: ${addedModels.join(', ')}`
          : `Updated to ${best.version} (${best.label})`;
      this.persistState();

      await this.deps.closeIdleAgentsForEngine(engine);
      this.deps.liveModelCatalog.invalidateEngine(engine, {emit: true});
      void this.deps.liveModelCatalog
        .refreshEngineRepresentative(engine, this.deps.allConversations, {force: true})
        .catch(() => {});
      this.pruneOldVersions(engine);

      return {
        engine,
        status: 'updated',
        version: best.version,
        previousVersion: es.previousVersion,
        addedModels,
        message: es.lastMessage,
      };
    } catch (err: any) {
      const msg = String(err?.message || err || 'Unknown auto-update error').slice(0, 300);
      es.lastCheckAt = checkAt;
      es.lastStatus = 'error';
      es.lastMessage = msg;
      this.persistState();
      return {
        engine,
        status: 'error',
        version: es.currentVersion,
        previousVersion: es.previousVersion,
        addedModels: [],
        message: msg,
      };
    }
  }

  async reportRuntimeStart(
    engine: Engine,
    version: string | null | undefined,
    success: boolean,
    error?: unknown,
  ): Promise<{rolledBack: boolean; toVersion?: string | null}> {
    if (!version || !this.isFeatureAllowed()) return {rolledBack: false};
    const es = this.state.engines[engine];
    if (!es.currentVersion || es.currentVersion.toLowerCase() !== version.toLowerCase()) {
      return {rolledBack: false};
    }
    if (success) {
      if (!es.confirmedHealthy || es.consecutiveFailures > 0) {
        es.confirmedHealthy = true;
        es.consecutiveFailures = 0;
        this.persistState();
        this.pruneOldVersions(engine);
        this.deps.onStateChanged?.(engine);
      }
      return {rolledBack: false};
    }
    if (es.confirmedHealthy || !isRollbackEligibleStartupError(error)) {
      return {rolledBack: false};
    }
    es.consecutiveFailures++;
    this.persistState();
    if (es.consecutiveFailures < ROLLBACK_FAILURE_THRESHOLD) {
      return {rolledBack: false};
    }
    const target = es.previousVersion;
    if (!target || target.toLowerCase() === version.toLowerCase()) {
      return {rolledBack: false};
    }
    const existingRb = this.rollbackInflight.get(engine);
    if (existingRb) {
      const done = await existingRb;
      return {rolledBack: done, toVersion: done ? target : null};
    }
    const errText = error instanceof Error ? error.message : String(error || 'startup failure');
    const rbTask = (async (): Promise<boolean> => {
      const pendingCheck = this.inflight.get(engine);
      if (pendingCheck) {
        try { await pendingCheck; } catch {}
      }
      if (this.deps.isBlocked?.()) return false;
      if (!es.currentVersion || es.currentVersion.toLowerCase() !== version.toLowerCase() || es.confirmedHealthy) {
        return false;
      }
      const snap = listEngineVersions(this.deps.cfg, engine);
      const installedTarget = snap.versions.find((v) => v.version.toLowerCase() === target.toLowerCase());
      if (!installedTarget) return false;
      try {
        await switchEngineVersion(this.deps.cfg, engine, installedTarget.version);
        es.quarantined[version] = {
          at: this.nowIso(),
          reason: `Auto-rollback after ${ROLLBACK_FAILURE_THRESHOLD} startup failures: ${errText.slice(0, 200)}`,
        };
        es.currentVersion = installedTarget.version;
        es.confirmedHealthy = true;
        es.consecutiveFailures = 0;
        es.lastStatus = 'rolled_back';
        es.lastMessage = `Auto-rolled back ${version} -> ${installedTarget.version} after startup failures.`;
        this.persistState();
        await this.deps.closeIdleAgentsForEngine(engine);
        this.deps.liveModelCatalog.invalidateEngine(engine, {emit: true});
        void this.deps.liveModelCatalog
          .refreshEngineRepresentative(engine, this.deps.allConversations, {force: true})
          .catch(() => {});
        this.deps.onStateChanged?.(engine);
        return true;
      } catch {
        return false;
      }
    })().finally(() => {
      if (this.rollbackInflight.get(engine) === rbTask) this.rollbackInflight.delete(engine);
    });
    this.rollbackInflight.set(engine, rbTask);
    const rolledBack = await rbTask;
    return {rolledBack, toVersion: rolledBack ? target : null};
  }
}

export function resolveCurrentCliVersionSummary(cfg: Config, engine: Engine): {
  activeVersion: string | null;
  activeExecutable: string;
} {
  const resolved = resolveEngineExecutable(cfg, engine);
  return {
    activeVersion: resolved.version,
    activeExecutable: resolved.executable,
  };
}
