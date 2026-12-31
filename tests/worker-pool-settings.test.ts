import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readConfig, withConfigLock, type Config } from '../src/config.ts';
import { writeShutdownFailureResponse } from '../src/manager-shutdown.ts';
import { Store } from '../src/store.ts';
import { WorkspaceMail } from '../src/workspace-mail.ts';
import { OwnerTasks } from '../src/owner-tasks.ts';
import { Capacity } from '../src/capacity.ts';
import { WorkerPoolService } from '../src/worker-pool.ts';
import { selectWorkerTarget } from '../src/worker-pool-scheduler.ts';
import { SidecarAuditService } from '../src/sidecar-audit.ts';
import {
  applyWorkerPoolSettingsUpdate,
  readWorkerPoolSettingsSnapshot,
  type WorkerPoolSettingsDeps,
} from '../src/worker-pool-settings.ts';
import { handleManagerWorkspaceRoute } from '../src/manager-workspace-routes.ts';
import { buildDraftFromSettings, buildSavePayloadFromDraft } from '../ui/worker-pool-settings-state.ts';
import type { Profile } from '../src/types.ts';
import { enExtras } from '../ui/i18n/locales/en/extras.ts';
import { ruExtras } from '../ui/i18n/locales/ru/extras.ts';
import { arExtras } from '../ui/i18n/locales/ar/extras.ts';
import { zhCNExtras } from '../ui/i18n/locales/zh-CN/extras.ts';
import { createTestManagerContext } from './manager-test-context.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(root: string): string {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 'index.txt'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

function makeProfiles(root: string): Profile[] {
  const mk = (
    id: string,
    engine: 'codex' | 'gemini' | 'claude',
    model: string,
    hasLogin = true,
    authStatus?: 'unknown',
  ): Profile => {
    const dir = path.join(root, 'profiles', id.replace(/[^A-Za-z0-9._-]/g, '_'));
    fs.mkdirSync(dir, { recursive: true });
    return {
      id,
      engine,
      path: dir,
      model,
      effort: 'high',
      hasLogin,
      ...(authStatus ? { authStatus } : {}),
      ...(engine === 'gemini' ? { appDataDir: 'antigravity-cli' } : {}),
    } as Profile;
  };
  return [
    mk('.codex-primary', 'codex', 'gpt-6.3-astra', true),
    mk('.codex-secondary', 'codex', 'gpt-6.3-astra', true),
    mk('.gemini-primary', 'gemini', 'gemini-4-neon', false, 'unknown'),
    mk('.codex-free-1', 'codex', 'gpt-6.3-astra', false),
  ];
}

function loadConfigFromPath(configPath: string): Config {
  const prevAwConfig = process.env.AW_CONFIG;
  process.env.AW_CONFIG = configPath;
  try {
    return readConfig({ createDirs: false });
  } finally {
    if (prevAwConfig === undefined) delete process.env.AW_CONFIG;
    else process.env.AW_CONFIG = prevAwConfig;
  }
}

function createDiskBackedConfig(root: string, initialOverrides: Record<string, unknown> = {}): {
  configPath: string;
  cfg: Config;
  restoreEnv: () => void;
} {
  const configPath = path.join(root, 'config.json');
  const raw = {
    runtime: path.join(root, 'state'),
    databasePath: path.join(root, 'data', 'workspace.sqlite'),
    attachmentsPath: path.join(root, 'data', 'attachments'),
    logsPath: path.join(root, 'logs'),
    work: path.join(root, 'work'),
    cache: path.join(root, 'cache'),
    projects: path.join(root, 'vault'),
    userRoot: root,
    node: process.execPath,
    codex: 'codex',
    claude: 'claude',
    gemini: 'agy',
    powershell: 'pwsh',
    python: process.platform === 'win32' ? 'python' : 'python3',
    managerPort: 47911,
    port: 47910,
    host: '127.0.0.1',
    assets: path.resolve('dist'),
    testMode: true,
    ownerLanguage: 'en',
    backupRetentionDaily: 2,
    customExtraKey: 'preserve-me',
    auditMaxConcurrentGlobal: 2,
    workerPool: {
      enabled: true,
      maxConcurrentGlobal: 1,
      defaultTimeoutSeconds: 300,
      spawnJitterMinMs: 0,
      spawnJitterMaxMs: 0,
      profiles: {
        '.codex-primary': {
          enabled: true,
          engine: 'codex',
          maxConcurrent: 1,
          weight: 50,
          model: 'gpt-6.3-astra',
          effort: 'high',
        },
      },
      disallowedProfiles: ['.codex-free-1'],
    },
    ...initialOverrides,
  };
  fs.writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');

  const prevAwConfig = process.env.AW_CONFIG;
  process.env.AW_CONFIG = configPath;
  let cfg: Config;
  try {
    cfg = readConfig({ createDirs: true });
  } finally {
    if (prevAwConfig === undefined) delete process.env.AW_CONFIG;
    else process.env.AW_CONFIG = prevAwConfig;
  }
  return {
    configPath,
    cfg,
    restoreEnv: () => {
      if (prevAwConfig === undefined) delete process.env.AW_CONFIG;
      else process.env.AW_CONFIG = prevAwConfig;
    },
  };
}

function makeMockRes() {
  let statusCode = 0;
  let bodyText = '';
  const res: any = {
    writeHead(code: number) {
      statusCode = code;
    },
    end(chunk?: string) {
      if (chunk) bodyText += chunk;
    },
    setHeader() {},
  };
  return {
    res,
    status: () => statusCode,
    json: () => JSON.parse(bodyText),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test('live quota changes leave disk and in-memory settings digests and CAS independent of usage', async () => {
  const root = makeTempDir('pool-quota-');
  const store = new Store(':memory:');
  try {
    const { cfg, configPath } = createDiskBackedConfig(root);
    const profiles = makeProfiles(root);
    const capacity = new Capacity(cfg, store);
    const id = '.codex-primary';
    const resetAt = Math.floor(Date.now() / 1000) + 10 * 3600;
    const observe = (usedPercent: number) => capacity.observe(id, {
      rateLimits: { secondary: { usedPercent, windowDurationMins: 10080, resetsAt: resetAt } },
    });
    for (const config of [{ ...cfg }, cfg]) {
      const deps = { cfg: config, allProfiles: () => profiles, capacity, store };
      observe(15);
      const before = readWorkerPoolSettingsSnapshot(deps);
      const quota = before.discoveredProfiles.find((p) => p.id === id)?.quota;
      assert.equal(quota?.remainingPercent, 85);
      assert.equal(quota.resetAt, resetAt * 1000);
      assert.ok(quota.burnRatePerHour && quota.burnRatePerHour > 0);
      assert.equal(before.discoveredProfiles.find((p) => p.id === '.codex-secondary')?.quota?.burnRatePerHour, null);
      observe(90);
      const updated = readWorkerPoolSettingsSnapshot(deps);
      assert.equal(updated.discoveredProfiles.find((p) => p.id === id)?.quota?.remainingPercent, 10);
      assert.equal(updated.configSha256, before.configSha256);
      assert.equal(updated.diskDiffersFromLive, false);
      const saved = await applyWorkerPoolSettingsUpdate(deps, {
        expectedConfigSha256: before.configSha256,
        workerPool: before.workerPool,
        auditMaxConcurrentGlobal: before.auditMaxConcurrentGlobal + 1,
      });
      assert.equal(saved.persisted, config === cfg);
      assert.equal(saved.settings.discoveredProfiles.find((p) => p.id === id)?.quota?.state, 'low');
      assert.equal(Object.hasOwn(config.workerPool!.profiles![id], 'quota'), false);
    }
    assert.equal(fs.readFileSync(configPath, 'utf8').includes('"quota"'), false);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('settings GET and POST persist Codex profile tiers across CAS conflicts and reloads', async t => {
  const root = makeTempDir('pool-tiers-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { cfg, configPath } = createDiskBackedConfig(root);
  const id = '.codex-primary';
  const request = async (method: 'GET' | 'POST', status: number, payload?: object) => {
    const response = makeMockRes();
    const ctx = createTestManagerContext({ cfg, allProfiles: () => [], body: async () => payload });
    const handled = await handleManagerWorkspaceRoute(
      { method } as http.IncomingMessage, response.res, new URL('http://127.0.0.1/api/worker-pool/settings'),
      ['api', 'worker-pool', 'settings'], ctx,
    );
    assert.equal(handled, true);
    assert.equal(response.status(), status);
    return response.json();
  };
  const initial = await request('GET', 200);
  const profile = initial.workerPool.profiles[id];
  assert.equal(Object.hasOwn(profile, 'serviceTier'), false);
  const post = (expectedConfigSha256: string, serviceTier: string, status = 200, engine = 'codex') =>
    request('POST', status, {
      expectedConfigSha256, auditMaxConcurrentGlobal: initial.auditMaxConcurrentGlobal,
      workerPool: { ...initial.workerPool, profiles: { [id]: { ...profile, engine, serviceTier } } },
    });
  let revision = initial.configSha256;
  for (const tier of ['fast', 'ultrafast', 'default']) {
    const saved = await post(revision, ' ' + tier.toUpperCase() + ' ');
    assert.equal(saved.persisted, true);
    assert.equal(saved.settings.workerPool.profiles[id].serviceTier, tier);
    const current = await request('GET', 200);
    assert.equal(current.configSha256, saved.settings.configSha256);
    assert.notEqual(current.configSha256, revision);
    assert.equal(current.diskDiffersFromLive, false);
    assert.equal(current.workerPool.profiles[id].serviceTier, tier);
    const stale = await post(revision, 'fast', 409);
    assert.equal(stale.code, 'CONFIG_CAS_CONFLICT');
    assert.equal(stale.settings.workerPool.profiles[id].serviceTier, tier);
    assert.equal(cfg.workerPool?.profiles?.[id].serviceTier, tier);
    assert.equal(loadConfigFromPath(configPath).workerPool?.profiles?.[id].serviceTier, tier);
    revision = current.configSha256;
  }
  const before = fs.readFileSync(configPath);
  for (const [engine, tier] of [['gemini', 'default'], ['claude', 'fast'], ['codex', 'invalid']]) {
    const rejected = await post(revision, tier, 400, engine);
    assert.equal(rejected.code, 'WORKER_POOL_SETTINGS_INVALID');
    assert.match(rejected.error, /serviceTier/);
    assert.equal(rejected.notAccepted, true);
  }
  assert.deepEqual(fs.readFileSync(configPath), before);
  assert.equal((await request('GET', 200)).configSha256, revision);
  assert.equal(cfg.workerPool?.profiles?.[id].serviceTier, 'default');
});

test('a profile without a service tier keeps its legacy digest and a tier alone changes the revision', async () => {
  const primary = { enabled: true, engine: 'codex', maxConcurrent: 2, weight: 10, model: 'base', effort: 'high' } as const;
  const cfg = { testMode: true } as Config;
  cfg.workerPool = { enabled: true, profiles: { primary } };
  const deps = { cfg, allProfiles: () => [] };
  const get = () => readWorkerPoolSettingsSnapshot(deps);
  // Captured with this profile before service tiers were supported.
  const legacy = 'inmem:612c322b757f0c8cbd0448183019839984a4d796b917bb108aa176aa07b7e0d9';
  assert.equal(get().configSha256, legacy);
  assert.deepEqual(get().workerPool.profiles.primary, primary);
  const save = (expectedConfigSha256: string, profile: object) => applyWorkerPoolSettingsUpdate(deps, {
    expectedConfigSha256, workerPool: { enabled: true, profiles: { primary: profile } }, auditMaxConcurrentGlobal: 4,
  });
  const fast = await save(legacy, { ...primary, serviceTier: 'fast' });
  assert.notEqual(fast.settings.configSha256, legacy);
  assert.equal(get().workerPool.profiles.primary.serviceTier, 'fast');
  await assert.rejects(save(legacy, primary), { status: 409, code: 'CONFIG_CAS_CONFLICT' });
  await save(fast.settings.configSha256, primary);
  assert.equal(get().configSha256, legacy);
  assert.equal(Object.hasOwn(get().workerPool.profiles.primary, 'serviceTier'), false);
});

test('idle limits default on legacy configs, validate before commit and survive a live save and restart', async (t) => {
  const root = makeTempDir('pool-idle-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { cfg, configPath } = createDiskBackedConfig(root);
  const deps = { cfg, allProfiles: () => [] };
  const initial = readWorkerPoolSettingsSnapshot(deps);
  assert.equal(initial.workerPool.idleTimeoutSeconds, 240);
  assert.equal(initial.workerPool.toolIdleTimeoutSeconds, 480);
  assert.equal(initial.diskDiffersFromLive, false);
  const save = (idleTimeoutSeconds: number, toolIdleTimeoutSeconds?: number) =>
    applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: initial.configSha256,
      auditMaxConcurrentGlobal: initial.auditMaxConcurrentGlobal,
      workerPool: { ...initial.workerPool, idleTimeoutSeconds, toolIdleTimeoutSeconds },
    });
  await assert.rejects(save(270, 240), {
    status: 400, code: 'WORKER_POOL_SETTINGS_INVALID', message: /toolIdleTimeoutSeconds/,
  });
  await assert.rejects(
    applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: initial.configSha256,
      auditMaxConcurrentGlobal: initial.auditMaxConcurrentGlobal,
      workerPool: { ...initial.workerPool, idleTimeoutSeconds: undefined, toolIdleTimeoutSeconds: 120 },
    }),
    { status: 400, code: 'WORKER_POOL_SETTINGS_INVALID', message: /toolIdleTimeoutSeconds/ },
  );
  assert.deepEqual(readWorkerPoolSettingsSnapshot(deps), initial);
  const saved = await save(300, 540);
  assert.equal(saved.settings.diskDiffersFromLive, false);
  for (const pool of [saved.settings.workerPool, cfg.workerPool, loadConfigFromPath(configPath).workerPool]) {
    assert.equal(pool?.idleTimeoutSeconds, 300);
    assert.equal(pool?.toolIdleTimeoutSeconds, 540);
  }

  const disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  disk.workerPool.idleTimeoutSeconds = 600;
  delete disk.workerPool.toolIdleTimeoutSeconds;
  fs.writeFileSync(configPath, JSON.stringify(disk));
  const changed = readWorkerPoolSettingsSnapshot(deps);
  assert.equal(changed.diskDiffersFromLive, true);
  assert.equal(changed.diskSettings?.workerPool.idleTimeoutSeconds, 600);
  assert.equal(changed.diskSettings?.workerPool.toolIdleTimeoutSeconds, 600);
});

test('invalid audit and arch timeout defaults block settings saves and config reloads', async t => {
  const root = makeTempDir('pool-role-timeouts-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { cfg, configPath } = createDiskBackedConfig(root);
  const deps = { cfg, allProfiles: () => [] };
  const initial = readWorkerPoolSettingsSnapshot(deps);
  const original = fs.readFileSync(configPath, 'utf8');
  const save = (expectedConfigSha256: string, patch = {}) => applyWorkerPoolSettingsUpdate(deps, {
    expectedConfigSha256, auditMaxConcurrentGlobal: 4, workerPool: { ...initial.workerPool, ...patch },
  });
  for (const role of ['audit', 'arch']) {
    for (const [limits, message] of [
      [{ timeoutSeconds: 1200, idleTimeoutSeconds: 900, toolIdleTimeoutSeconds: 600 }, /toolIdleTimeoutSeconds >= idleTimeoutSeconds/],
      [{ timeoutSeconds: 600, idleTimeoutSeconds: 900 }, /idleTimeoutSeconds must be <= timeoutSeconds/],
      [{ timeoutSeconds: 600, toolIdleTimeoutSeconds: 900 }, /toolIdleTimeoutSeconds must be <= timeoutSeconds/],
    ] as const) {
      const defaults = { roleDefaults: { [role]: limits } };
      const patch = role === 'audit' ? { defaults } : { projectDefaults: { alpha: defaults } };
      await assert.rejects(save(initial.configSha256, patch), {
        status: 400, code: 'WORKER_POOL_SETTINGS_INVALID', message,
      });
      assert.equal(fs.readFileSync(configPath, 'utf8'), original);
      assert.deepEqual(readWorkerPoolSettingsSnapshot(deps), initial);

      const disk = JSON.parse(original);
      Object.assign(disk.workerPool, patch);
      const invalid = JSON.stringify(disk);
      fs.writeFileSync(configPath, invalid);
      assert.throws(() => loadConfigFromPath(configPath), { status: 400, code: 'WORKER_REQUEST_INVALID', message });
      const snapshot = readWorkerPoolSettingsSnapshot(deps);
      assert.equal(snapshot.writable, false);
      assert.match(snapshot.writableReason ?? '', message);
      await assert.rejects(save(snapshot.configSha256), { status: 409, code: 'CONFIG_FILE_UNSAFE' });
      assert.equal(fs.readFileSync(configPath, 'utf8'), invalid);
      fs.writeFileSync(configPath, original);
    }
  }
});

test('each idle limit participates in the in-memory settings revision', async () => {
  for (const field of ['idleTimeoutSeconds', 'toolIdleTimeoutSeconds'] as const) {
    const cfg = { testMode: true, workerPool: { idleTimeoutSeconds: 240, toolIdleTimeoutSeconds: 480 } } as Config;
    const deps = { cfg, allProfiles: () => [] };
    const before = readWorkerPoolSettingsSnapshot(deps);
    cfg.workerPool = { ...before.workerPool, [field]: before.workerPool[field] + 30 };
    assert.notEqual(readWorkerPoolSettingsSnapshot(deps).configSha256, before.configSha256);
    await assert.rejects(applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: before.configSha256,
      workerPool: before.workerPool,
      auditMaxConcurrentGlobal: before.auditMaxConcurrentGlobal,
    }), { status: 409, code: 'CONFIG_CAS_CONFLICT' });
  }
});

test('live worker pool settings persist UTF-8 without BOM, preserve unrelated keys, hot-apply queued workers, and always reload via readConfig', async () => {
  const root = makeTempDir('cohavero-wps-live-');
  const repo = initTempGitRepo(root);
  const { configPath, cfg } = createDiskBackedConfig(root);
  const allProfs = makeProfiles(root);
  const store = new Store(cfg.databasePath!);
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const capacity = new Capacity(cfg, store);

  const gates = new Map<string, () => void>();
  const startedLabels: string[] = [];

  const workerPool = new WorkerPoolService({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    capacity,
    allProfiles: () => allProfs,
    isLaneStopped: () => false,
    isProjectStopped: () => false,
    notify: () => {},
    event: () => {},
    triggerPump: () => {},
    execWorker: async (params) => {
      startedLabels.push(params.label);
      await new Promise<void>((resolve) => {
        gates.set(params.label, resolve);
      });
      return {
        exitCode: 0,
        exitSignal: null,
        timedOut: false,
        aborted: false,
        stdout: 'ok',
        stderr: '',
        rawOutput: 'ok',
      };
    },
  });

  const sidecarAudit = new SidecarAuditService({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    allProfiles: () => allProfs,
    isLaneStopped: () => false,
    isProjectStopped: () => false,
    notify: () => {},
    event: () => {},
    triggerPump: () => {},
    maxConcurrentGlobal: cfg.auditMaxConcurrentGlobal ?? 2,
  });

  let notifyCount = 0;
  const deps: WorkerPoolSettingsDeps = {
    cfg,
    allProfiles: () => allProfs,
    workerPool,
    sidecarAudit,
    notify: () => {
      notifyCount++;
    },
    shuttingDown: () => false,
  };

  try {
    const chat = store.create({
      title: 'Lead',
      project: 'Demo',
      entity: 'Lead',
      entityId: 'demo-lead-id',
      cwd: repo,
      engine: 'codex',
      profile: '.codex-primary',
      model: 'gpt-6.3-astra',
      effort: 'high',
    });
    const ownerMsgId = '11111111-1111-4111-8111-111111111111';
    store.enqueue(chat.id, ownerMsgId, 'Run two workers', []);
    store.patchMessage(ownerMsgId, { status: 'accepted', nativeTurnId: 'turn-1' });
    ownerTasks.bind(chat.id, ownerMsgId);
    store.update(chat.id, { status: 'running' });

    const batch = await workerPool.startBatch({
      conversationId: chat.id,
      request: {
        key: 'hot-apply-wave-1',
        workers: [
          { label: 'w1', goal: 'Task 1', workspace: 'read_only' },
          { label: 'w2', goal: 'Task 2', workspace: 'read_only' },
        ],
      },
    });
    await waitFor(() => startedLabels.includes('w1'));
    assert.equal(startedLabels.length, 1);

    const snapBefore = readWorkerPoolSettingsSnapshot(deps);
    assert.equal(snapBefore.workerPool.useEphemeralScratch, true);
    assert.equal(snapBefore.writable, true);
    assert.equal(snapBefore.persistedToFile, true);
    assert.equal(snapBefore.runtime.activeGlobalCount, 1);
    assert.equal(snapBefore.runtime.queuedCount, 1);
    assert.equal(snapBefore.auditMaxConcurrentGlobal, 2);

    // F12: Gemini profile with hasLogin=false and authStatus='unknown' reports authStatus='unknown', canAttempt=true
    const gemProfile = snapBefore.discoveredProfiles.find((p) => p.id === '.gemini-primary');
    assert.ok(gemProfile);
    assert.equal(gemProfile.hasLogin, false);
    assert.equal(gemProfile.authStatus, 'unknown');
    assert.equal(gemProfile.canAttempt, true);
    const freeProfile = snapBefore.discoveredProfiles.find((p) => p.id === '.codex-free-1');
    assert.ok(freeProfile);
    assert.equal(freeProfile.authStatus, 'unauthenticated');
    assert.equal(freeProfile.canAttempt, false);

    // Hot-apply increased limits WITHOUT restarting manager or finishing w1
    const res = await applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: snapBefore.configSha256,
      auditMaxConcurrentGlobal: 6,
      workerPool: {
        enabled: true,
        maxConcurrentGlobal: 8,
        defaultTimeoutSeconds: 450,
        spawnJitterMinMs: 0,
        spawnJitterMaxMs: 0,
        profiles: {
          '.codex-primary': {
            enabled: true,
            engine: 'codex',
            maxConcurrent: 4,
            weight: 60,
            model: 'gpt-6.3-astra',
            effort: 'high',
          },
          '.gemini-primary': {
            enabled: true,
            engine: 'gemini',
            maxConcurrent: 3,
            weight: 30,
            model: 'gemini-4-neon',
            effort: 'high',
          },
        },
        disallowedProfiles: ['.codex-free-1'],
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.appliedLive, true);
    assert.equal(res.persisted, true);
    assert.equal(res.restartRequired, false);
    assert.equal(notifyCount, 1);
    assert.equal(sidecarAudit.getMaxConcurrentGlobal(), 6);
    assert.equal(cfg.auditMaxConcurrentGlobal, 6);
    assert.equal(cfg.workerPool?.maxConcurrentGlobal, 8);

    // Verify saved config.json reloads cleanly via readConfig (F1 invariant)
    const reloaded = loadConfigFromPath(configPath);
    assert.equal(reloaded.auditMaxConcurrentGlobal, 6);
    assert.equal(reloaded.workerPool?.maxConcurrentGlobal, 8);

    // w2 launches immediately while w1 is still blocked
    await waitFor(() => startedLabels.includes('w2'));
    assert.equal(workerPool.getRuntimeStats().activeGlobalCount, 2);
    assert.equal(workerPool.getRuntimeStats().queuedCount, 0);

    // Verify disk config.json is UTF-8 without BOM and preserved ALL unrelated keys
    const diskBytes = fs.readFileSync(configPath);
    assert.equal(diskBytes[0] === 0xef && diskBytes[1] === 0xbb && diskBytes[2] === 0xbf, false);
    const diskObj = JSON.parse(diskBytes.toString('utf8'));
    assert.equal(diskObj.ownerLanguage, 'en');
    assert.equal(diskObj.backupRetentionDaily, 2);
    assert.equal(diskObj.customExtraKey, 'preserve-me');
    assert.equal(diskObj.auditMaxConcurrentGlobal, 6);
    assert.equal(diskObj.workerPool.maxConcurrentGlobal, 8);
    assert.equal(diskObj.workerPool.profiles['.gemini-primary'].weight, 30);

    // Disable pool live while w1 and w2 are still running
    const snapMid = readWorkerPoolSettingsSnapshot(deps);
    const disabledRes = await applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: snapMid.configSha256,
      auditMaxConcurrentGlobal: 4,
      workerPool: {
        ...snapMid.workerPool,
        useEphemeralScratch: false,
        enabled: false,
      },
    });
    assert.equal(disabledRes.settings.workerPool.enabled, false);
    assert.equal(disabledRes.settings.workerPool.useEphemeralScratch, false);
    assert.equal(loadConfigFromPath(configPath).workerPool?.useEphemeralScratch, false);
    assert.equal(sidecarAudit.getMaxConcurrentGlobal(), 4);
    assert.equal(loadConfigFromPath(configPath).workerPool?.enabled, false);

    await assert.rejects(
      () =>
        workerPool.startBatch({
          conversationId: chat.id,
          request: {
            key: 'blocked-after-live-disable',
            workers: [{ label: 'w3', goal: 'Should fail', workspace: 'read_only' }],
          },
        }),
      (err: any) => err?.status === 409 && err?.code === 'WORKER_POOL_DISABLED',
    );

    gates.get('w1')?.();
    gates.get('w2')?.();
    await waitFor(() => workerPool.getBatch(batch.batch.id, chat.id)?.status === 'completed');
  } finally {
    store.close();
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  }
});

test('F1 & F6: partial jitter bounds, duplicate disallowedProfiles, unknown fields, and strict disk validation fail closed and never break startup', async () => {
  const root = makeTempDir('cohavero-wps-f1-f6-');
  const { configPath, cfg } = createDiskBackedConfig(root);
  const allProfs = makeProfiles(root);
  const deps: WorkerPoolSettingsDeps = {
    cfg,
    allProfiles: () => allProfs,
  };

  try {
    const snap = readWorkerPoolSettingsSnapshot(deps);

    // F1: spawnJitterMinMs > default max (3000) with omitted spawnJitterMaxMs MUST be rejected
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: snap.configSha256,
          auditMaxConcurrentGlobal: 4,
          workerPool: {
            enabled: true,
            maxConcurrentGlobal: 4,
            defaultTimeoutSeconds: 300,
            spawnJitterMinMs: 5000,
            profiles: snap.workerPool.profiles,
            disallowedProfiles: snap.workerPool.disallowedProfiles,
          },
        }),
      (err: any) => err?.status === 400 && err?.code === 'WORKER_POOL_SETTINGS_INVALID',
    );

    // F1: spawnJitterMaxMs < default min (1000) with omitted spawnJitterMinMs MUST be rejected
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: snap.configSha256,
          auditMaxConcurrentGlobal: 4,
          workerPool: {
            enabled: true,
            maxConcurrentGlobal: 4,
            defaultTimeoutSeconds: 300,
            spawnJitterMaxMs: 500,
            profiles: snap.workerPool.profiles,
            disallowedProfiles: snap.workerPool.disallowedProfiles,
          },
        }),
      (err: any) => err?.status === 400 && err?.code === 'WORKER_POOL_SETTINGS_INVALID',
    );

    // F1: valid partial jitter (min 200, default max 3000) succeeds AND reloads cleanly via readConfig
    const validPartial = await applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: snap.configSha256,
      auditMaxConcurrentGlobal: 4,
      workerPool: {
        enabled: true,
        maxConcurrentGlobal: 4,
        defaultTimeoutSeconds: 300,
        spawnJitterMinMs: 200,
        profiles: snap.workerPool.profiles,
        disallowedProfiles: snap.workerPool.disallowedProfiles,
      },
    });
    assert.equal(validPartial.settings.workerPool.spawnJitterMinMs, 200);
    assert.equal(validPartial.settings.workerPool.spawnJitterMaxMs, 3000);
    const reloadedPartial = loadConfigFromPath(configPath);
    assert.equal(reloadedPartial.workerPool?.spawnJitterMinMs, 200);
    assert.equal(reloadedPartial.workerPool?.spawnJitterMaxMs, 3000);

    // F6: duplicate disallowedProfiles rejected on submit AND on startup readConfig
    const snap2 = readWorkerPoolSettingsSnapshot(deps);
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: snap2.configSha256,
          auditMaxConcurrentGlobal: 4,
          workerPool: {
            ...snap2.workerPool,
            disallowedProfiles: ['.codex-free-1', ' .codex-free-1 '],
          },
        }),
      (err: any) => err?.status === 400 && err?.code === 'WORKER_POOL_SETTINGS_INVALID',
    );

    // F6: unknown persisted workerPool key on disk makes snapshot read-only, fails readConfig, and blocks direct POST overwrite
    const rawDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    rawDisk.workerPool.unknownLegacyFlag = 'keep-me';
    fs.writeFileSync(configPath, `${JSON.stringify(rawDisk, null, 2)}\n`, 'utf8');
    assert.throws(() => loadConfigFromPath(configPath), /Unknown workerPool setting/);
    const readOnlySnap = readWorkerPoolSettingsSnapshot(deps);
    assert.equal(readOnlySnap.writable, false);
    assert.match(readOnlySnap.writableReason || '', /Unknown workerPool setting/);
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: readOnlySnap.configSha256,
          auditMaxConcurrentGlobal: 4,
          workerPool: snap2.workerPool,
        }),
      (err: any) => err?.status === 409 && err?.code === 'CONFIG_FILE_UNSAFE',
    );
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).workerPool.unknownLegacyFlag, 'keep-me');

    // F6 + F9: disabled profile entry alongside disallowedProfiles IS valid for both startup readConfig and live save
    delete rawDisk.workerPool.unknownLegacyFlag;
    rawDisk.workerPool.profiles['.codex-free-1'] = {
      enabled: false,
      engine: 'codex',
      maxConcurrent: 2,
      weight: 10,
      model: 'custom-blocked-model',
      effort: 'low',
    };
    fs.writeFileSync(configPath, `${JSON.stringify(rawDisk, null, 2)}\n`, 'utf8');
    const loadedWithDisabledBlocked = loadConfigFromPath(configPath);
    assert.equal(loadedWithDisabledBlocked.workerPool?.profiles?.['.codex-free-1']?.enabled, false);
    assert.equal(loadedWithDisabledBlocked.workerPool?.profiles?.['.codex-free-1']?.model, 'custom-blocked-model');
    assert.equal(readWorkerPoolSettingsSnapshot(deps).writable, true);

    // F6: enabled=true profile ALSO listed in disallowedProfiles is rejected at startup readConfig
    rawDisk.workerPool.profiles['.codex-free-1'].enabled = true;
    fs.writeFileSync(configPath, `${JSON.stringify(rawDisk, null, 2)}\n`, 'utf8');
    assert.throws(() => loadConfigFromPath(configPath), /cannot be both enabled/);

    // R2-05: An invalid unrelated startup-validated field (engineAutoUpdateIntervalMs=1) on disk
    // makes the snapshot read-only AND blocks direct POST persistence without writing!
    rawDisk.workerPool.profiles['.codex-free-1'].enabled = false;
    rawDisk.engineAutoUpdateIntervalMs = 1;
    fs.writeFileSync(configPath, `${JSON.stringify(rawDisk, null, 2)}\n`, 'utf8');
    assert.throws(() => loadConfigFromPath(configPath), /engineAutoUpdateIntervalMs/);
    const invalidStartupSnap = readWorkerPoolSettingsSnapshot(deps);
    assert.equal(invalidStartupSnap.writable, false);
    assert.match(invalidStartupSnap.writableReason || '', /engineAutoUpdateIntervalMs/);
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: invalidStartupSnap.configSha256,
          auditMaxConcurrentGlobal: 5,
          workerPool: snap2.workerPool,
        }),
      (err: any) => err?.status === 409 && err?.code === 'CONFIG_FILE_UNSAFE',
    );
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).engineAutoUpdateIntervalMs, 1);
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  }
});

test('F2, F3 & F4: shared withConfigLock recovery, replacement lock preservation, rename-retry CAS conflict, and shutdown race guards', async () => {
  const root = makeTempDir('cohavero-wps-f2-f3-f4-');
  const { configPath, cfg } = createDiskBackedConfig(root);
  const allProfs = makeProfiles(root);

  try {
    // 1. F2: Foreign empty lock file fails with 409 CONFIG_LOCK_BUSY and is NEVER deleted
    const lockPath = `${path.resolve(configPath)}.lock`;
    fs.writeFileSync(lockPath, '', 'utf8');
    const depsBase: WorkerPoolSettingsDeps = { cfg, allProfiles: () => allProfs, retryDelayMs: 5 };
    const snap1 = readWorkerPoolSettingsSnapshot(depsBase);
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(depsBase, {
          expectedConfigSha256: snap1.configSha256,
          auditMaxConcurrentGlobal: 5,
          workerPool: snap1.workerPool,
        }),
      (err: any) => err?.status === 409 && err?.code === 'CONFIG_LOCK_BUSY',
    );
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '');
    fs.unlinkSync(lockPath);

    // 2. F2: Recoverable initialized SQLite lock left behind by a crashed writer IS cleanly recovered
    const crashedDb = new DatabaseSync(lockPath);
    crashedDb.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF; PRAGMA application_id=1128809292;');
    crashedDb.exec(
      'CREATE TABLE cohavero_config_lock_v1(id INTEGER PRIMARY KEY CHECK(id=1), role TEXT NOT NULL, target_path TEXT NOT NULL, pid INTEGER NOT NULL, acquired_at TEXT NOT NULL) STRICT;',
    );
    crashedDb
      .prepare('INSERT INTO cohavero_config_lock_v1(id,role,target_path,pid,acquired_at) VALUES(1,?,?,?,?)')
      .run('cohavero-config-lock-v1', path.resolve(configPath), 999999, new Date().toISOString());
    crashedDb.close();

    const recoveredSave = await applyWorkerPoolSettingsUpdate(depsBase, {
      expectedConfigSha256: snap1.configSha256,
      auditMaxConcurrentGlobal: 5,
      workerPool: snap1.workerPool,
    });
    assert.equal(recoveredSave.persisted, true);
    assert.equal(recoveredSave.settings.auditMaxConcurrentGlobal, 5);
    // R2-03: Stable initialized SQLite lock remains on disk after close (never unlinked while other writers may acquire it)
    assert.equal(fs.existsSync(lockPath), true, 'Stable initialized lock DB stays in place to prevent POSIX close-unlink races');

    // 3. R2-03: Multi-process lock contention across 4 concurrent Node child processes writing config.json
    // verifies zero overlapping critical sections and zero lost/corrupted updates!
    const contentionLog = path.join(root, 'contention.log');
    const childScript = path.join(root, 'lock-contender.mjs');
    const configModuleUrl = new URL('../src/config.ts', import.meta.url).href;
    fs.writeFileSync(
      childScript,
      `import fs from 'node:fs';
import { withConfigLock } from ${JSON.stringify(configModuleUrl)};
const configPath = process.argv[2];
const logPath = process.argv[3];
const workerId = process.argv[4];
let done = 0;
const deadline = Date.now() + 8000;
while (done < 5 && Date.now() < deadline) {
  try {
    withConfigLock(configPath, () => {
      fs.appendFileSync(logPath, \`ENTER:\${workerId}:\${done}\\n\`, 'utf8');
      const end = Date.now() + 8;
      while (Date.now() < end) {}
      fs.appendFileSync(logPath, \`EXIT:\${workerId}:\${done}\\n\`, 'utf8');
    });
    done++;
  } catch (err) {
    if (err?.code === 'CONFIG_LOCK_BUSY') {
      await new Promise((r) => setTimeout(r, 5));
      continue;
    }
    throw err;
  }
}
if (done < 5) process.exit(2);
`,
      'utf8',
    );
    await Promise.all(
      [0, 1, 2, 3].map(
        (idx) =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              ['--experimental-transform-types', childScript, configPath, contentionLog, String(idx)],
              { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
            );
            let stderr = '';
            child.stderr.on('data', (c) => (stderr += String(c)));
            child.on('error', reject);
            child.on('exit', (code) => {
              if (code === 0) resolve();
              else reject(new Error(`Contender ${idx} exited with code ${code}: ${stderr}`));
            });
          }),
      ),
    );
    const lines = fs.readFileSync(contentionLog, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 40, 'All 4 processes x 5 critical sections must complete');
    let inside: string | null = null;
    for (const line of lines) {
      const [evt, wid, iter] = line.split(':');
      const tag = `${wid}:${iter}`;
      if (evt === 'ENTER') {
        assert.equal(inside, null, `Overlapping critical section detected: ${inside} vs ${tag}`);
        inside = tag;
      } else {
        assert.equal(inside, tag, `Mismatched EXIT ${tag} while inside ${inside}`);
        inside = null;
      }
    }
    assert.equal(inside, null);
    // Clean up stable lock only for the subsequent replacement/external lock test steps
    const snap2 = readWorkerPoolSettingsSnapshot(depsBase);
    const afterLockTest = await applyWorkerPoolSettingsUpdate(depsBase, {
      expectedConfigSha256: snap2.configSha256,
      auditMaxConcurrentGlobal: 6,
      workerPool: snap2.workerPool,
    });
    assert.equal(afterLockTest.persisted, true);

    // 4. F3: Rename retry MUST re-verify CAS and abort if an external edit modified config.json between rename attempts
    const snap3 = readWorkerPoolSettingsSnapshot(depsBase);
    let renameCalls = 0;
    const depsRenameRace: WorkerPoolSettingsDeps = {
      cfg,
      allProfiles: () => allProfs,
      retryDelayMs: 5,
      renameFn: (src, dst) => {
        renameCalls++;
        if (renameCalls === 1) {
          // Simulate external config.json edit happening during the retry wait
          setTimeout(() => {
            const ext = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            ext.customExtraKey = 'external-edit-during-retry';
            fs.writeFileSync(configPath, `${JSON.stringify(ext, null, 2)}\n`, 'utf8');
          }, 1);
          throw Object.assign(new Error('transient EPERM'), { code: 'EPERM' });
        }
        fs.renameSync(src, dst);
      },
    };
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(depsRenameRace, {
          expectedConfigSha256: snap3.configSha256,
          auditMaxConcurrentGlobal: 9,
          workerPool: { ...snap3.workerPool, maxConcurrentGlobal: 20 },
        }),
      (err: any) => err?.status === 409 && err?.code === 'CONFIG_CAS_CONFLICT' && Boolean(err?.settings?.configSha256),
    );
    assert.equal(renameCalls, 1, 'Second rename must never run once CAS detects external edit');
    const diskAfterRace = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(diskAfterRace.customExtraKey, 'external-edit-during-retry');
    assert.equal(diskAfterRace.auditMaxConcurrentGlobal, 6);
    assert.equal(cfg.auditMaxConcurrentGlobal, 6);

    // 5. F4: Shutdown initiated during rename retry MUST abort with 503 MANAGER_SHUTTING_DOWN without persisting or draining
    const snap4 = readWorkerPoolSettingsSnapshot(depsBase);
    let shuttingDown = false;
    let drainCalled = false;
    const fakeWorkerPool: any = {
      getRuntimeStats: () => ({
        activeGlobalCount: 0,
        queuedCount: 1,
        pendingFinalizationsCount: 0,
        activeByProfile: {},
        shuttingDown,
      }),
      applyConfigChanged: () => {
        drainCalled = true;
        return { drained: true, warning: null };
      },
    };
    const depsShutdownRename: WorkerPoolSettingsDeps = {
      cfg,
      allProfiles: () => allProfs,
      workerPool: fakeWorkerPool,
      shuttingDown: () => shuttingDown,
      retryDelayMs: 5,
      renameFn: () => {
        shuttingDown = true;
        throw Object.assign(new Error('transient EBUSY'), { code: 'EBUSY' });
      },
    };
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(depsShutdownRename, {
          expectedConfigSha256: snap4.configSha256,
          auditMaxConcurrentGlobal: 11,
          workerPool: { ...snap4.workerPool, maxConcurrentGlobal: 24 },
        }),
      (err: any) => err?.status === 503 && err?.code === 'MANAGER_SHUTTING_DOWN' && err?.notAccepted === true,
    );
    assert.equal(drainCalled, false);
    assert.equal(cfg.auditMaxConcurrentGlobal, 6);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).auditMaxConcurrentGlobal, 6);

    // 6. F4: Shutdown initiated during active lock contention aborts cleanly with 503
    let lockContentionShutdown = false;
    let releaseLockContention!: () => void;
    const lockHeldPromise = new Promise<void>((resolve) => {
      releaseLockContention = resolve;
    });
    const depsShutdownLock: WorkerPoolSettingsDeps = {
      cfg,
      allProfiles: () => allProfs,
      shuttingDown: () => lockContentionShutdown,
      retryDelayMs: 15,
    };
    // Hold an external SQLite EXCLUSIVE lock on config.json.lock (simulating another process holding the lock)
    withConfigLock(configPath, () => {});
    const extLockDb = new DatabaseSync(lockPath);
    extLockDb.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
    const flipTimer = setTimeout(() => {
      lockContentionShutdown = true;
      releaseLockContention();
    }, 20);
    try {
      await assert.rejects(
        () =>
          applyWorkerPoolSettingsUpdate(depsShutdownLock, {
            expectedConfigSha256: snap4.configSha256,
            auditMaxConcurrentGlobal: 12,
            workerPool: snap4.workerPool,
          }),
        (err: any) => err?.status === 503 && err?.code === 'MANAGER_SHUTTING_DOWN' && err?.notAccepted === true,
      );
      await lockHeldPromise;
    } finally {
      clearTimeout(flipTimer);
      try { extLockDb.exec('ROLLBACK'); } catch {}
      try { extLockDb.close(); } catch {}
      try { fs.unlinkSync(lockPath); } catch {}
    }

    // 7. Concurrent updates, transition guard, external drift, and BOM-prefixed config.json
    const snap5 = readWorkerPoolSettingsSnapshot(depsBase);
    const [r1, r2] = await Promise.allSettled([
      applyWorkerPoolSettingsUpdate(depsBase, {
        expectedConfigSha256: snap5.configSha256,
        auditMaxConcurrentGlobal: 7,
        workerPool: { ...snap5.workerPool, maxConcurrentGlobal: 10 },
      }),
      applyWorkerPoolSettingsUpdate(depsBase, {
        expectedConfigSha256: snap5.configSha256,
        auditMaxConcurrentGlobal: 3,
        workerPool: { ...snap5.workerPool, maxConcurrentGlobal: 6 },
      }),
    ]);
    assert.equal([r1, r2].filter((r) => r.status === 'fulfilled').length, 1);
    const rej = [r1, r2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(rej.length, 1);
    assert.equal(rej[0].reason?.status, 409);
    assert.equal(rej[0].reason?.code, 'CONFIG_CAS_CONFLICT');

    const snap6 = readWorkerPoolSettingsSnapshot(depsBase);
    const transitionMarker = `${configPath}.transition-in-progress.json`;
    fs.writeFileSync(transitionMarker, '{"phase":"handover"}\n', 'utf8');
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(depsBase, {
          expectedConfigSha256: snap6.configSha256,
          auditMaxConcurrentGlobal: 4,
          workerPool: snap6.workerPool,
        }),
      (err: any) => err?.status === 409 && err?.code === 'CONFIG_TRANSITION_IN_PROGRESS',
    );
    fs.unlinkSync(transitionMarker);

    const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(configPath)]);
    fs.writeFileSync(configPath, bomBuf);
    const snapBom = readWorkerPoolSettingsSnapshot(depsBase);
    assert.equal(snapBom.writable, true);
    const afterBom = await applyWorkerPoolSettingsUpdate(depsBase, {
      expectedConfigSha256: snapBom.configSha256,
      auditMaxConcurrentGlobal: 5,
      workerPool: snapBom.workerPool,
    });
    assert.equal(afterBom.persisted, true);
    const cleanBytes = fs.readFileSync(configPath);
    assert.equal(cleanBytes[0] === 0xef && cleanBytes[1] === 0xbb && cleanBytes[2] === 0xbf, false);
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  }
});

test('F10 & F11: throwing profile discovery during post-commit drain reports committed warning and recovers cleanly; profile tie-break order is preserved', async () => {
  const root = makeTempDir('cohavero-wps-f10-f11-');
  const repo = initTempGitRepo(root);
  const { configPath, cfg } = createDiskBackedConfig(root, {
    workerPool: {
      enabled: true,
      maxConcurrentGlobal: 1,
      defaultTimeoutSeconds: 300,
      spawnJitterMinMs: 0,
      spawnJitterMaxMs: 0,
      profiles: {
        '.codex-zeta': {
          enabled: true,
          engine: 'codex',
          maxConcurrent: 2,
          weight: 50,
          model: 'gpt-6.3-astra',
          effort: 'high',
        },
        '.codex-alpha': {
          enabled: true,
          engine: 'codex',
          maxConcurrent: 2,
          weight: 50,
          model: 'gpt-6.3-astra',
          effort: 'high',
        },
      },
      disallowedProfiles: ['.codex-free-1'],
    },
  });
  const mkProf = (id: string): Profile => {
    const dir = path.join(root, 'profiles', id);
    fs.mkdirSync(dir, { recursive: true });
    return {
      id,
      engine: 'codex',
      path: dir,
      model: 'gpt-6.3-astra',
      effort: 'high',
      hasLogin: true,
    } as Profile;
  };
  const allProfs = [mkProf('.codex-alpha'), mkProf('.codex-zeta')];
  const store = new Store(cfg.databasePath!);
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const capacity = new Capacity(cfg, store);

  let shouldThrowDiscovery = false;
  const gates = new Map<string, () => void>();
  const startedLabels: string[] = [];

  const workerPool = new WorkerPoolService({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    capacity,
    allProfiles: () => {
      if (shouldThrowDiscovery) throw new Error('Simulated Gemini executable unavailable');
      return allProfs;
    },
    isLaneStopped: () => false,
    isProjectStopped: () => false,
    notify: () => {},
    event: () => {},
    triggerPump: () => {},
    execWorker: async (params) => {
      startedLabels.push(params.label);
      await new Promise<void>((resolve) => gates.set(params.label, resolve));
      return {
        exitCode: 0,
        exitSignal: null,
        timedOut: false,
        aborted: false,
        stdout: 'ok',
        stderr: '',
        rawOutput: 'ok',
      };
    },
  });

  const deps: WorkerPoolSettingsDeps = {
    cfg,
    allProfiles: () => {
      if (shouldThrowDiscovery) throw new Error('Simulated Gemini executable unavailable');
      return allProfs;
    },
    workerPool,
  };

  try {
    // F11: Verify reverse-alphabetical insertion order [.codex-zeta, .codex-alpha] wins scheduler tie-break BEFORE and AFTER audit-only update
    const beforePick = selectWorkerTarget({
      cfg,
      allProfiles: allProfs,
      capacity,
      store,
      activeByProfile: new Map(),
      activeGlobalCount: 0,
      requestedEngine: 'auto',
      requestedProfile: '',
      requestedModel: '',
      requestedEffort: '',
    });
    assert.equal(beforePick.kind, 'selected');
    if (beforePick.kind === 'selected') {
      assert.equal(beforePick.target.profile.id, '.codex-zeta');
    }

    const snap0 = readWorkerPoolSettingsSnapshot(deps);
    assert.deepEqual(Object.keys(snap0.workerPool.profiles), ['.codex-zeta', '.codex-alpha']);
    const auditOnly = await applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: snap0.configSha256,
      auditMaxConcurrentGlobal: 5,
      workerPool: snap0.workerPool,
    });
    assert.deepEqual(Object.keys(auditOnly.settings.workerPool.profiles), ['.codex-zeta', '.codex-alpha']);
    assert.deepEqual(
      Object.keys(JSON.parse(fs.readFileSync(configPath, 'utf8')).workerPool.profiles),
      ['.codex-zeta', '.codex-alpha'],
    );
    const afterPick = selectWorkerTarget({
      cfg,
      allProfiles: allProfs,
      capacity,
      store,
      activeByProfile: new Map(),
      activeGlobalCount: 0,
      requestedEngine: 'auto',
      requestedProfile: '',
      requestedModel: '',
      requestedEffort: '',
    });
    assert.equal(afterPick.kind, 'selected');
    if (afterPick.kind === 'selected') {
      assert.equal(afterPick.target.profile.id, '.codex-zeta');
    }

    // F10: Start 2 workers under maxConcurrentGlobal=1 so w2 is queued; make allProfiles throw during hot-apply!
    const chat = store.create({
      title: 'Lead',
      project: 'Demo',
      entity: 'Lead',
      entityId: 'demo-lead-f10',
      cwd: repo,
      engine: 'codex',
      profile: '.codex-zeta',
      model: 'gpt-6.3-astra',
      effort: 'high',
    });
    const ownerMsgId = '22222222-2222-4222-8222-222222222222';
    store.enqueue(chat.id, ownerMsgId, 'Run two workers', []);
    store.patchMessage(ownerMsgId, { status: 'accepted', nativeTurnId: 'turn-f10' });
    ownerTasks.bind(chat.id, ownerMsgId);
    store.update(chat.id, { status: 'running' });

    const batch = await workerPool.startBatch({
      conversationId: chat.id,
      request: {
        key: 'f10-wave',
        workers: [
          { label: 'w1', goal: 'Task 1', workspace: 'read_only' },
          { label: 'w2', goal: 'Task 2', workspace: 'read_only' },
        ],
      },
    });
    await waitFor(() => startedLabels.includes('w1'));
    assert.equal(workerPool.getRuntimeStats().queuedCount, 1);

    const snapBeforeThrow = readWorkerPoolSettingsSnapshot(deps);
    shouldThrowDiscovery = true;
    const res = await applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: snapBeforeThrow.configSha256,
      auditMaxConcurrentGlobal: 6,
      workerPool: { ...snapBeforeThrow.workerPool, maxConcurrentGlobal: 4 },
    });

    // Update MUST report committed ok=true + warning, NOT throw!
    assert.equal(res.ok, true);
    assert.equal(res.appliedLive, true);
    assert.equal(res.persisted, true);
    assert.ok(Array.isArray(res.warnings) && res.warnings.length === 1);
    assert.match(res.warnings[0], /Simulated Gemini executable unavailable/);
    assert.equal(cfg.workerPool?.maxConcurrentGlobal, 4);
    assert.equal(workerPool.getRuntimeStats().queuedCount, 1, 'Queued worker must be retained for recovery');

    // Once discovery recovers, tickRecovery launches w2 cleanly
    shouldThrowDiscovery = false;
    workerPool.tickRecovery();
    await waitFor(() => startedLabels.includes('w2'));

    // R2-04: Changing defaultTimeoutSeconds live MUST NOT break idempotent retries of an unchanged request omitting timeoutSeconds
    const snapBeforeTimeoutChange = readWorkerPoolSettingsSnapshot(deps);
    await applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: snapBeforeTimeoutChange.configSha256,
      auditMaxConcurrentGlobal: 6,
      workerPool: { ...snapBeforeTimeoutChange.workerPool, defaultTimeoutSeconds: 900 },
    });
    const retryAfterLiveTimeout = await workerPool.startBatch({
      conversationId: chat.id,
      request: {
        key: 'f10-wave',
        workers: [
          { label: 'w1', goal: 'Task 1', workspace: 'read_only' },
          { label: 'w2', goal: 'Task 2', workspace: 'read_only' },
        ],
      },
    });
    assert.equal(retryAfterLiveTimeout.duplicate, true);
    assert.equal(retryAfterLiveTimeout.batch.id, batch.batch.id);

    // Changing from omitted timeoutSeconds to an explicit timeoutSeconds MUST still reject with 409 WORKER_BATCH_CONFLICT
    await assert.rejects(
      () =>
        workerPool.startBatch({
          conversationId: chat.id,
          request: {
            key: 'f10-wave',
            workers: [
              { label: 'w1', goal: 'Task 1', workspace: 'read_only', timeoutSeconds: 900 },
              { label: 'w2', goal: 'Task 2', workspace: 'read_only' },
            ],
          },
        }),
      (err: any) => err?.status === 409 && err?.code === 'WORKER_BATCH_CONFLICT',
    );

    // R2-04 backward compatibility: simulate a legacy v1 batch hash (materialized timeoutSeconds=300) and verify retry still deduplicates after live timeout change
    const legacyHash = createHash('sha256')
      .update(
        JSON.stringify({
          wakeOn: 'all',
          workdir: '',
          baseRef: 'HEAD',
          workers: [
            {
              label: 'w1',
              goal: 'Task 1',
              prompt: '',
              engine: 'auto',
              profile: 'auto',
              model: '',
              effort: '',
              workspace: 'read_only',
              workdir: '',
              baseRef: 'HEAD',
              allowedPaths: [],
              verifyCommand: null,
              timeoutSeconds: 300,
            },
            {
              label: 'w2',
              goal: 'Task 2',
              prompt: '',
              engine: 'auto',
              profile: 'auto',
              model: '',
              effort: '',
              workspace: 'read_only',
              workdir: '',
              baseRef: 'HEAD',
              allowedPaths: [],
              verifyCommand: null,
              timeoutSeconds: 300,
            },
          ],
        }),
        'utf8',
      )
      .digest('hex');
    store.db.prepare('UPDATE worker_batches SET request_hash = ? WHERE id = ?').run(legacyHash, batch.batch.id);
    const retryLegacy = await workerPool.startBatch({
      conversationId: chat.id,
      request: {
        key: 'f10-wave',
        workers: [
          { label: 'w1', goal: 'Task 1', workspace: 'read_only' },
          { label: 'w2', goal: 'Task 2', workspace: 'read_only' },
        ],
      },
    });
    assert.equal(retryLegacy.duplicate, true);
    assert.equal(retryLegacy.batch.id, batch.batch.id);

    gates.get('w1')?.();
    gates.get('w2')?.();
    await waitFor(() => workerPool.getBatch(batch.batch.id, chat.id)?.status === 'completed');
  } finally {
    store.close();
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  }
});

test('F5 & HTTP routes: GET/POST /api/worker-pool/settings, structured 503 shutdown guards, and live SidecarAuditService concurrency increase', async () => {
  const root = makeTempDir('cohavero-wps-http-');
  const repo = initTempGitRepo(root);
  const { cfg } = createDiskBackedConfig(root, { auditMaxConcurrentGlobal: 1 });
  const allProfs = makeProfiles(root);
  const store = new Store(cfg.databasePath!);
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  const auditGates: Array<() => void> = [];
  const sidecarAudit = new SidecarAuditService({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    allProfiles: () => allProfs,
    isLaneStopped: () => false,
    isProjectStopped: () => false,
    notify: () => {},
    event: () => {},
    triggerPump: () => {},
    maxConcurrentGlobal: 1,
    execEngine: async () => {
      await new Promise<void>((resolve) => {
        auditGates.push(resolve);
      });
      return {
        exitCode: 0,
        exitSignal: null,
        timedOut: false,
        aborted: false,
        stdout: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }),
        stderr: '',
        rawOutput: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }),
      };
    },
  });

  try {
    const chat1 = store.create({
      title: 'Lane 1',
      project: 'Demo',
      entity: 'Lead1',
      entityId: 'demo-lead-1',
      cwd: repo,
      engine: 'codex',
      profile: '.codex-primary',
      model: 'gpt-6.3-astra',
      effort: 'high',
    });
    const chat2 = store.create({
      title: 'Lane 2',
      project: 'Demo',
      entity: 'Lead2',
      entityId: 'demo-lead-2',
      cwd: repo,
      engine: 'codex',
      profile: '.codex-secondary',
      model: 'gpt-6.3-astra',
      effort: 'high',
    });

    await sidecarAudit.start({
      conversationId: chat1.id,
      initiator: 'owner',
      request: {
        goal: 'Audit 1',
        engine: 'codex',
        profile: '.codex-primary',
      },
    });
    await waitFor(() => auditGates.length === 1);

    await assert.rejects(
      () =>
        sidecarAudit.start({
          conversationId: chat2.id,
          initiator: 'owner',
          request: {
            goal: 'Audit 2',
            engine: 'codex',
            profile: '.codex-secondary',
          },
        }),
      (err: any) => err?.status === 429 && err?.code === 'AUDIT_CONCURRENCY_LIMIT',
    );

    const capacity = new Capacity(cfg, store);
    store.setProfileState('.codex-secondary', { modelUnavailable: true });
    const ctx: any = {
      cfg,
      store,
      capacity,
      workspaceMail: mail,
      ownerTasks,
      sidecarAudit,
      allProfiles: () => allProfs,
      backupScheduler: { busy: false },
      state: { shuttingDown: false, activeSettingsOps: 0 },
      notify: () => {},
      body: async (req: any) => (typeof req._bodyFn === 'function' ? req._bodyFn() : req._parsedBody),
    };

    // GET /api/worker-pool/settings
    const getRes = makeMockRes();
    const handledGet = await handleManagerWorkspaceRoute(
      { method: 'GET' } as any,
      getRes.res,
      new URL('http://127.0.0.1/api/worker-pool/settings'),
      ['api', 'worker-pool', 'settings'],
      ctx,
    );
    assert.equal(handledGet, true);
    assert.equal(getRes.status(), 200);
    const snap = getRes.json();
    assert.equal(snap.auditMaxConcurrentGlobal, 1);
    assert.equal(snap.runtime.activeAudits, 1);
    assert.equal(snap.discoveredProfiles.find((p: Profile) => p.id === '.codex-secondary').quota.state, 'restricted');

    // F5a: Pre-existing state.shuttingDown=true returns structured 503 MANAGER_SHUTTING_DOWN + notAccepted=true (never 400!)
    ctx.state.shuttingDown = true;
    const shutdownPreRes = makeMockRes();
    const handledPreShutdown = await handleManagerWorkspaceRoute(
      {
        method: 'POST',
        _parsedBody: {
          expectedConfigSha256: snap.configSha256,
          auditMaxConcurrentGlobal: 2,
          workerPool: snap.workerPool,
        },
      } as any,
      shutdownPreRes.res,
      new URL('http://127.0.0.1/api/worker-pool/settings'),
      ['api', 'worker-pool', 'settings'],
      ctx,
    );
    assert.equal(handledPreShutdown, true);
    assert.equal(shutdownPreRes.status(), 503);
    assert.equal(shutdownPreRes.json().code, 'MANAGER_SHUTTING_DOWN');
    assert.equal(shutdownPreRes.json().notAccepted, true);
    assert.equal(ctx.state.activeSettingsOps, 0);

    // F5b: Shutdown occurring WHILE reading delayed request body (resolving) returns 503 MANAGER_SHUTTING_DOWN
    ctx.state.shuttingDown = false;
    const shutdownMidRes = makeMockRes();
    await handleManagerWorkspaceRoute(
      {
        method: 'POST',
        _bodyFn: async () => {
          assert.equal(ctx.state.activeSettingsOps, 1, 'activeSettingsOps must be tracked during in-flight POST');
          await new Promise((r) => setTimeout(r, 10));
          ctx.state.shuttingDown = true;
          return {
            expectedConfigSha256: snap.configSha256,
            auditMaxConcurrentGlobal: 2,
            workerPool: snap.workerPool,
          };
        },
      } as any,
      shutdownMidRes.res,
      new URL('http://127.0.0.1/api/worker-pool/settings'),
      ['api', 'worker-pool', 'settings'],
      ctx,
    );
    assert.equal(shutdownMidRes.status(), 503);
    assert.equal(shutdownMidRes.json().code, 'MANAGER_SHUTTING_DOWN');
    assert.equal(shutdownMidRes.json().notAccepted, true);
    assert.equal(ctx.state.activeSettingsOps, 0);

    // F5c: Body reader throwing 'Manager is shutting down' ALSO returns structured 503 MANAGER_SHUTTING_DOWN
    ctx.state.shuttingDown = false;
    const shutdownBodyThrowRes = makeMockRes();
    await handleManagerWorkspaceRoute(
      {
        method: 'POST',
        _bodyFn: async () => {
          throw new Error('Manager is shutting down');
        },
      } as any,
      shutdownBodyThrowRes.res,
      new URL('http://127.0.0.1/api/worker-pool/settings'),
      ['api', 'worker-pool', 'settings'],
      ctx,
    );
    assert.equal(shutdownBodyThrowRes.status(), 503);
    assert.equal(shutdownBodyThrowRes.json().code, 'MANAGER_SHUTTING_DOWN');
    assert.equal(shutdownBodyThrowRes.json().notAccepted, true);
    assert.equal(ctx.state.activeSettingsOps, 0);

    // Normal POST raising auditMaxConcurrentGlobal 1 -> 2 live
    ctx.state.shuttingDown = false;
    const postRes = makeMockRes();
    const handledPost = await handleManagerWorkspaceRoute(
      {
        method: 'POST',
        _parsedBody: {
          expectedConfigSha256: snap.configSha256,
          auditMaxConcurrentGlobal: 2,
          workerPool: snap.workerPool,
        },
      } as any,
      postRes.res,
      new URL('http://127.0.0.1/api/worker-pool/settings'),
      ['api', 'worker-pool', 'settings'],
      ctx,
    );
    assert.equal(handledPost, true);
    assert.equal(postRes.status(), 200);
    assert.equal(postRes.json().appliedLive, true);
    assert.equal(postRes.json().restartRequired, false);
    assert.equal(postRes.json().settings.discoveredProfiles.find((p: Profile) => p.id === '.codex-secondary').quota.state, 'restricted');
    assert.equal(ctx.state.activeSettingsOps, 0);

    const startSecondAudit = () => sidecarAudit.start({
      conversationId: chat2.id,
      initiator: 'owner',
      request: {
        goal: 'Audit 2 after live increase',
        engine: 'codex',
        profile: '.codex-secondary',
      },
    });
    // The newly available slot cannot override the model restriction reported by settings.
    await assert.rejects(startSecondAudit(), { status: 503 });
    assert.equal(sidecarAudit.activeGlobalCount(), 1);
    store.setProfileState('.codex-secondary', {});
    await startSecondAudit();
    await waitFor(() => auditGates.length === 2);

    const conflictRes = makeMockRes();
    await handleManagerWorkspaceRoute(
      {
        method: 'POST',
        _parsedBody: {
          expectedConfigSha256: snap.configSha256,
          auditMaxConcurrentGlobal: 3,
          workerPool: snap.workerPool,
        },
      } as any,
      conflictRes.res,
      new URL('http://127.0.0.1/api/worker-pool/settings'),
      ['api', 'worker-pool', 'settings'],
      ctx,
    );
    assert.equal(conflictRes.status(), 409);
    assert.equal(conflictRes.json().code, 'CONFIG_CAS_CONFLICT');
    assert.equal(conflictRes.json().settings.auditMaxConcurrentGlobal, 2);

    // R2-06: Top-level failed shutdown HTTP dispatch returns structured 503 MANAGER_SHUTTING_DOWN + notAccepted for POST /api/worker-pool/settings
    const shutdownFailure = {
      state: 'failed' as const,
      phase: 'native_bootstrap',
      cause: 'EIO',
      automaticReplay: false as const,
    };
    const failureServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      writeShutdownFailureResponse(req, res, url, shutdownFailure);
    });
    await new Promise<void>((r) => failureServer.listen(0, '127.0.0.1', () => r()));
    const failurePort = (failureServer.address() as any).port;
    try {
      const settingsResp = await fetch(`http://127.0.0.1:${failurePort}/api/worker-pool/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(settingsResp.status, 503);
      const settingsBody = (await settingsResp.json()) as any;
      assert.equal(settingsBody.ok, false);
      assert.equal(settingsBody.code, 'MANAGER_SHUTTING_DOWN');
      assert.equal(settingsBody.notAccepted, true);
      assert.deepEqual(settingsBody.shutdown, shutdownFailure);

      const otherResp = await fetch(`http://127.0.0.1:${failurePort}/api/health`);
      assert.equal(otherResp.status, 503);
      const otherBody = (await otherResp.json()) as any;
      assert.equal(otherBody.ok, false);
      assert.deepEqual(otherBody.shutdown, shutdownFailure);
    } finally {
      failureServer.close();
    }

    for (const release of auditGates) release();
    await waitFor(() => sidecarAudit.activeGlobalCount() === 0);
  } finally {
    store.close();
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  }
});

test('Tools modal mounts WorkerPoolSettingsButton and all 4 locales contain matching workerPoolSettings keys', () => {
  const mainSrc = fs.readFileSync(path.resolve('ui/main.tsx'), 'utf8');
  assert.ok(mainSrc.includes('WorkerPoolSettingsButton'), 'ui/main.tsx must mount WorkerPoolSettingsButton in ToolsModal');

  const keys = Object.keys(enExtras).filter((k) => k.startsWith('workerPoolSettings.'));
  assert.ok(keys.length >= 60, `Expected at least 60 workerPoolSettings i18n keys, got ${keys.length}`);

  const extractPlaceholders = (s: string) =>
    Array.from(new Set(Array.from(s.matchAll(/\{(\w+)\}/g)).map((m) => m[1]))).sort();

  for (const [localeName, catalog] of [
    ['ru', ruExtras],
    ['ar', arExtras],
    ['zh-CN', zhCNExtras],
  ] as const) {
    for (const key of keys) {
      const enVal = (enExtras as unknown as Record<string, string>)[key];
      const locVal = (catalog as unknown as Record<string, string>)[key];
      assert.ok(typeof locVal === 'string' && locVal.trim().length > 0, `Missing ${localeName} key: ${key}`);
      assert.deepEqual(
        extractPlaceholders(locVal),
        extractPlaceholders(enVal),
        `Placeholder mismatch for ${localeName}:${key}`,
      );
    }
  }
});

test('F7, F8, F9, F11 & F12 interactive browser verification: focus retention on first keystroke, Escape/Tab, dirty-draft guards, CAS keep-edits recovery, blocked metadata, order, and Gemini unknown auth', async (t) => {
  const uiDir = process.env.AW_UI_CANDIDATE || path.resolve('dist');
  if (!fs.existsSync(path.join(uiDir, 'index.html'))) {
    t.skip('Built UI assets not present');
    return;
  }

  const { chromium } = await import('@playwright/test');
  const candidateExes = [
    chromium.executablePath(),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  const exe = candidateExes.find((p) => fs.existsSync(p));
  if (!exe) {
    t.skip('No Playwright Chromium / Chrome / Edge executable installed on this host');
    return;
  }

  let serverSha = 'sha-initial-1';
  let serverEnabled = true;
  let serverAuditMax = 4;
  let serverMaxConcurrent = 12;
  let serverProfiles: Record<string, any> = {
    '.codex-zeta': {
      enabled: true,
      engine: 'codex',
      maxConcurrent: 4,
      weight: 50,
      model: 'gpt-6.3-astra',
      effort: 'high',
    },
    '.codex-alpha': {
      enabled: true,
      engine: 'codex',
      maxConcurrent: 4,
      weight: 50,
      model: 'gpt-6.3-astra',
      effort: 'high',
    },
    '.codex-blocked-keep': {
      enabled: false,
      engine: 'claude', // R2-02: stored engine disagrees with host discovery ('codex')
      maxConcurrent: 2,
      weight: 15,
      model: 'preserved-blocked-model',
      effort: 'low',
    },
  };
  let serverDisallowed: string[] = ['.codex-blocked-keep'];
  let serverDiskDiffers = true;
  let failNextSaveWithConflict = false;
  let conflictKind: 'disjoint' | 'same_field' = 'disjoint';
  let lastSavedPayload: any = null;
  let getSettingsCount = 0;
  let postSettingsCount = 0;

  const buildSnapshot = () => ({
    workerPool: {
      enabled: serverEnabled,
      maxConcurrentGlobal: serverMaxConcurrent,
      defaultTimeoutSeconds: 300,
      spawnJitterMinMs: 1000,
      spawnJitterMaxMs: 3000,
      profiles: structuredClone(serverProfiles),
      disallowedProfiles: [...serverDisallowed],
    },
    auditMaxConcurrentGlobal: serverAuditMax,
    configSha256: serverSha,
    configFileName: 'config.json',
    writable: true,
    writableReason: null,
    persistedToFile: true,
    diskDiffersFromLive: serverDiskDiffers,
    diskSettings: serverDiskDiffers
      ? {
          workerPool: {
            enabled: serverEnabled,
            maxConcurrentGlobal: 20,
            defaultTimeoutSeconds: 300,
            spawnJitterMinMs: 1000,
            spawnJitterMaxMs: 3000,
            profiles: structuredClone(serverProfiles),
            disallowedProfiles: [...serverDisallowed],
          },
          auditMaxConcurrentGlobal: 7,
        }
      : null,
    discoveredProfiles: [
      {
        id: '.codex-alpha',
        engine: 'codex',
        hasLogin: true,
        authStatus: 'authenticated',
        canAttempt: true,
        local: true,
        label: null,
        model: 'gpt-6.3-astra',
        effort: 'high',
      },
      {
        id: '.codex-zeta',
        engine: 'codex',
        hasLogin: true,
        authStatus: 'authenticated',
        canAttempt: true,
        local: true,
        label: null,
        model: 'gpt-6.3-astra',
        effort: 'high',
      },
      {
        id: '.codex-blocked-keep',
        engine: 'codex',
        hasLogin: true,
        authStatus: 'authenticated',
        canAttempt: true,
        local: true,
        label: null,
        model: 'gpt-6.3-astra',
        effort: 'high',
      },
      {
        id: '.gemini',
        engine: 'gemini',
        hasLogin: false,
        authStatus: 'unknown',
        canAttempt: true,
        local: true,
        label: null,
        model: 'gemini-4-neon',
        effort: 'high',
      },
    ],
    runtime: {
      activeGlobalCount: 0,
      queuedCount: 0,
      pendingFinalizationsCount: 0,
      activeByProfile: {},
      activeAudits: 0,
      auditMaxConcurrentGlobal: serverAuditMax,
      shuttingDown: false,
    },
  });

  const mimeFor = (filePath: string) => {
    if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
    if (filePath.endsWith('.js')) return 'application/javascript; charset=utf-8';
    if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
    if (filePath.endsWith('.png')) return 'image/png';
    if (filePath.endsWith('.svg')) return 'image/svg+xml';
    if (filePath.endsWith('.json') || filePath.endsWith('.webmanifest')) return 'application/json; charset=utf-8';
    return 'application/octet-stream';
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-manager-epoch': 'test-epoch-1',
        'x-event-seq': '1',
      });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === '/api/health') {
      sendJson(200, { ok: true, manualMode: true, localHostId: 'test-host', localHostLabel: 'Test Host', eventSeq: 1 });
      return;
    }
    if (url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-manager-epoch': 'test-epoch-1',
      });
      res.write('event: ready\ndata: {"seq":1}\n\n');
      return;
    }
    if (url.pathname === '/api/limits') {
      sendJson(200, { maxUploadBytes: 1024 * 1024 });
      return;
    }
    if (url.pathname === '/api/catalog') {
      sendJson(200, { profiles: [], entities: [], projects: [], projectFolders: [], directory: [] });
      return;
    }
    if (url.pathname === '/api/conversations') {
      sendJson(200, []);
      return;
    }
    if (url.pathname === '/api/work/summary') {
      sendJson(200, { attention: 0, running: 0, unread: 0, items: [] });
      return;
    }
    if (url.pathname === '/api/insights/summary') {
      sendJson(200, { items: [], unreadCount: 0 });
      return;
    }
    if (url.pathname === '/api/capacity') {
      sendJson(200, { profiles: [], updatedAt: Date.now() });
      return;
    }
    if (url.pathname === '/api/worker-pool/settings' && req.method === 'GET') {
      getSettingsCount++;
      sendJson(200, buildSnapshot());
      return;
    }
    if (url.pathname === '/api/worker-pool/settings' && req.method === 'POST') {
      postSettingsCount++;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (failNextSaveWithConflict || parsed.expectedConfigSha256 !== serverSha) {
          failNextSaveWithConflict = false;
          serverDiskDiffers = false;
          if (conflictKind === 'disjoint') {
            // R2-01: Concurrent second tab disables pool and adds .claude-peer while Tab A only edited auditMax!
            serverEnabled = false;
            serverProfiles['.claude-peer'] = {
              enabled: true,
              engine: 'claude',
              maxConcurrent: 2,
              weight: 30,
              model: 'claude-opus-5-5',
              effort: 'high',
            };
            serverSha = 'sha-v2-concurrent';
          } else {
            // R2-01: Concurrent second tab ALSO edited auditMaxConcurrentGlobal to 9!
            serverAuditMax = 9;
            serverSha = 'sha-v4-same-field';
          }
          sendJson(409, {
            error: 'config.json changed on disk since this dialog was loaded.',
            code: 'CONFIG_CAS_CONFLICT',
            notAccepted: true,
            settings: buildSnapshot(),
          });
          return;
        }
        lastSavedPayload = parsed;
        serverEnabled = parsed.workerPool.enabled;
        serverAuditMax = parsed.auditMaxConcurrentGlobal;
        serverMaxConcurrent = parsed.workerPool.maxConcurrentGlobal;
        serverProfiles = structuredClone(parsed.workerPool.profiles || {});
        serverDisallowed = [...(parsed.workerPool.disallowedProfiles || [])];
        serverDiskDiffers = false;
        serverSha = `sha-saved-${Date.now()}`;
        sendJson(200, {
          ok: true,
          appliedLive: true,
          persisted: true,
          restartRequired: false,
          settings: buildSnapshot(),
        });
      });
      return;
    }

    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const full = path.resolve(uiDir, rel);
    if (!full.startsWith(path.resolve(uiDir)) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': mimeFor(full) });
    fs.createReadStream(full).pipe(res);
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port;
  const browser = await chromium.launch({
    executablePath: exe,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));

    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    await page.locator('.workspace-tools-trigger').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('.workspace-tools-trigger').click();
    await page.getByRole('button', { name: 'Worker pool' }).click();
    const dialog = page.locator('.wp-settings-dialog');
    await dialog.waitFor({ state: 'visible', timeout: 10_000 });

    // F12: Gemini unknown auth badge is displayed instead of "No login"
    const geminiCard = dialog.locator('.wp-profile-card', { hasText: '.gemini' });
    await geminiCard.waitFor({ state: 'visible' });
    assert.match(await geminiCard.textContent() || '', /Cached auth \(unverified\)/);

    // R2-02: Blocked mismatched profile shows Host engine warning badge and keeps stored 'claude' engine
    const blockedMismatchCard = dialog.locator('.wp-profile-card', { hasText: '.codex-blocked-keep' });
    await blockedMismatchCard.waitFor({ state: 'visible' });
    assert.match(await blockedMismatchCard.textContent() || '', /Host engine: codex/);
    assert.equal(await blockedMismatchCard.locator('select').first().inputValue(), 'claude');

    const idle = dialog.getByLabel('Idle timeout (sec)', { exact: true });
    const toolIdle = dialog.getByLabel('Tool idle timeout (sec)', { exact: true });
    assert.equal(await idle.inputValue(), '240');
    assert.equal(await toolIdle.inputValue(), '480');
    await toolIdle.fill('210');
    await dialog.getByRole('button', { name: 'Save & apply live' }).click();
    assert.equal(await dialog.getByRole('alert').textContent(), enExtras['workerPoolSettings.validationIdleOrder']);
    assert.equal(postSettingsCount, 0);
    await toolIdle.fill('480');

    // F8: Typing multiple characters into Max concurrent audits MUST keep focus inside the input (no focus jump!)
    const auditInput = dialog.locator('.wp-settings-field', { hasText: 'Max concurrent audits' }).locator('input');
    await auditInput.click();
    await auditInput.fill('');
    await page.keyboard.type('6');
    const focusedAfterFirstChar = await auditInput.evaluate((el) => document.activeElement === el);
    assert.equal(focusedAfterFirstChar, true, 'First edit must NOT steal keyboard focus from the active input');
    await page.keyboard.press('Backspace');
    await page.keyboard.type('12');
    const focusedAfterMultiChar = await auditInput.evaluate((el) => document.activeElement === el);
    assert.equal(focusedAfterMultiChar, true, 'Subsequent edits must keep keyboard focus on the input');
    assert.equal(await auditInput.inputValue(), '12');

    // F7: Cancelling confirm on Refresh and Load-from-disk preserves the dirty draft
    let nextDialogAccept = false;
    let dialogCount = 0;
    page.on('dialog', async (d) => {
      dialogCount++;
      if (nextDialogAccept) await d.accept();
      else await d.dismiss();
    });
    const getsBeforeRefresh = getSettingsCount;
    await dialog.getByRole('button', { name: 'Refresh' }).click();
    assert.equal(dialogCount, 1);
    assert.equal(getSettingsCount, getsBeforeRefresh, 'Cancelled refresh must not trigger GET');
    assert.equal(await auditInput.inputValue(), '12', 'Cancelled refresh must keep dirty input');

    await dialog.getByRole('button', { name: 'Load values from disk' }).click();
    assert.equal(dialogCount, 2);
    assert.equal(await auditInput.inputValue(), '12', 'Cancelled load-from-disk must keep dirty input');

    // F8: Tab cycling stays trapped inside the modal dialog (containModalTab)
    await page.keyboard.press('Tab');
    const focusInsideAfterTab = await dialog.evaluate((el) => el.contains(document.activeElement));
    assert.equal(focusInsideAfterTab, true, 'Tab navigation must remain inside the dialog');

    // F8: Escape asks discard confirmation; cancelling keeps modal open with edits intact
    await page.keyboard.press('Escape');
    assert.equal(dialogCount, 3);
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await auditInput.inputValue(), '12');

    // R2-01 + F7 + F9 + F11 + R2-02: Trigger disjoint CAS conflict -> click "Refresh base (keep edits)" ->
    // Tab B's pool disable and .claude-peer addition are adopted, Tab A's auditMax=12 is kept, blocked claude engine & tie-break order preserved!
    conflictKind = 'disjoint';
    failNextSaveWithConflict = true;
    await dialog.getByRole('button', { name: 'Save & apply live' }).click();
    await dialog.getByRole('button', { name: 'Refresh base (keep edits)' }).waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: 'Refresh base (keep edits)' }).click();
    await page.waitForTimeout(150);
    assert.equal(await auditInput.inputValue(), '12', 'CAS keep-edits refresh must retain typed audit limit');

    await dialog.getByRole('button', { name: 'Save & apply live' }).click();
    await dialog.locator('.wp-settings-banner.ok').waitFor({ state: 'visible' });
    assert.ok(lastSavedPayload);
    assert.equal(lastSavedPayload.expectedConfigSha256, 'sha-v2-concurrent');
    assert.equal(lastSavedPayload.auditMaxConcurrentGlobal, 12);
    assert.equal(lastSavedPayload.workerPool.idleTimeoutSeconds, 240);
    assert.equal(lastSavedPayload.workerPool.toolIdleTimeoutSeconds, 480);
    assert.equal(lastSavedPayload.workerPool.enabled, false, 'R2-01: Tab B concurrent pool disable MUST NOT be overwritten');
    assert.equal(lastSavedPayload.workerPool.profiles['.claude-peer']?.enabled, true, 'R2-01: Tab B added profile MUST be adopted');
    // F11: profile insertion order preserved
    assert.deepEqual(Object.keys(lastSavedPayload.workerPool.profiles), [
      '.codex-zeta',
      '.codex-alpha',
      '.codex-blocked-keep',
      '.claude-peer',
    ]);
    // F9 + R2-02: blocked profile custom metadata AND mismatched 'claude' engine preserved verbatim
    assert.deepEqual(lastSavedPayload.workerPool.profiles['.codex-blocked-keep'], {
      enabled: false,
      engine: 'claude',
      maxConcurrent: 2,
      weight: 15,
      model: 'preserved-blocked-model',
      effort: 'low',
    });

    // R2-01: Same-field CAS conflict blocks Save until explicit user resolution ("Keep my values")
    await auditInput.fill('14');
    conflictKind = 'same_field';
    failNextSaveWithConflict = true;
    await dialog.getByRole('button', { name: 'Save & apply live' }).click();
    await dialog.getByRole('button', { name: 'Refresh base (keep edits)' }).waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: 'Refresh base (keep edits)' }).click();
    await dialog.getByRole('button', { name: 'Keep my values' }).waitFor({ state: 'visible' });
    assert.equal(
      await dialog.getByRole('button', { name: 'Save & apply live' }).isDisabled(),
      true,
      'Save must stay disabled while unresolved same-field merge conflicts exist',
    );
    await dialog.getByRole('button', { name: 'Keep my values' }).click();
    await dialog.getByRole('button', { name: 'Save & apply live' }).click();
    await dialog.locator('.wp-settings-banner.ok').waitFor({ state: 'visible' });
    assert.equal(lastSavedPayload.auditMaxConcurrentGlobal, 14);

    // Escape on clean draft closes immediately without prompting
    const dialogsBeforeCleanClose = dialogCount;
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(dialogCount, dialogsBeforeCleanClose);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

test('settings GET, CAS conflict and UI POST expose only env names while preserving disk values', async (t) => {
  const root = makeTempDir('pool-env-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pool = (version: string) => ({
    enabled: true,
    defaults: {
      env: { Z_MODE: version + '-last', A_MODE: version + '-first' },
      roleDefaults: { audit: { env: { REVIEW: version + '-review' } } },
    },
    projectDefaults: {
      alpha: {
        env: { TARGET: version + '-project' },
        roleDefaults: { code: { env: { BUILD: version + '-build' } }, arch: { env: { PLAN: version + '-plan' } } },
      },
    },
  });
  const live = pool('live-value');
  const disk = pool('disk-value');
  const { cfg, configPath } = createDiskBackedConfig(root, { workerPool: live });
  const request = async (method: 'GET' | 'POST', status: number, payload?: unknown) => {
    const response = makeMockRes();
    const handled = await handleManagerWorkspaceRoute(
      { method } as http.IncomingMessage, response.res, new URL('http://127.0.0.1/api/worker-pool/settings'),
      ['api', 'worker-pool', 'settings'], {
        cfg, allProfiles: () => [], body: async () => payload, state: { shuttingDown: false, activeSettingsOps: 0 },
      } as any,
    );
    assert.equal(handled, true);
    assert.equal(response.status(), status);
    const body = response.json();
    assert.doesNotMatch(JSON.stringify(body), /live-value|disk-value|"env":/);
    return body;
  };
  const first = await request('GET', 200);
  assert.deepEqual(first.workerPool.defaults, {
    envKeys: ['A_MODE', 'Z_MODE'], roleDefaults: { audit: { envKeys: ['REVIEW'] } },
  });
  assert.deepEqual(first.workerPool.projectDefaults, {
    alpha: { envKeys: ['TARGET'], roleDefaults: { code: { envKeys: ['BUILD'] }, arch: { envKeys: ['PLAN'] } } },
  });
  const draft = buildDraftFromSettings(first.workerPool, first.auditMaxConcurrentGlobal, first.discoveredProfiles);
  draft.defaultTimeoutSeconds = '1200';
  const built = buildSavePayloadFromDraft(draft, first.configSha256);
  assert.ok(built.ok);

  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, workerPool: disk }));
  const changed = await request('GET', 200);
  assert.equal(changed.diskDiffersFromLive, true, 'changes to values alone must still affect the full digest');
  assert.deepEqual(changed.diskSettings.workerPool, changed.workerPool);
  const conflict = await request('POST', 409, built.payload);
  assert.equal(conflict.code, 'CONFIG_CAS_CONFLICT');
  assert.deepEqual(conflict.settings, changed);
  assert.deepEqual(cfg.workerPool?.defaults, live.defaults);
  assert.deepEqual(cfg.workerPool?.projectDefaults, live.projectDefaults);
  const saved = await request('POST', 200, { ...built.payload, expectedConfigSha256: changed.configSha256 });
  assert.equal(saved.settings.diskDiffersFromLive, false);
  assert.deepEqual(saved.settings.workerPool.defaults, first.workerPool.defaults);
  assert.deepEqual(saved.settings.workerPool.projectDefaults, first.workerPool.projectDefaults);
  for (const current of [cfg.workerPool, JSON.parse(fs.readFileSync(configPath, 'utf8')).workerPool]) {
    assert.equal(current.defaultTimeoutSeconds, 1200);
    assert.deepEqual(current.defaults, disk.defaults);
    assert.deepEqual(current.projectDefaults, disk.projectDefaults);
  }

  fs.writeFileSync(configPath, '{"workerPool":{"defaults":{"env":{"MODE":disk-value}}}}');
  const malformed = await request('GET', 200);
  assert.equal(malformed.writable, false);
  assert.match(malformed.writableReason, /not valid JSON/);
  const rejected = await request('POST', 409, { ...built.payload, expectedConfigSha256: malformed.configSha256 });
  assert.equal(rejected.code, 'CONFIG_FILE_UNSAFE');
});

test('Tools saves preserve independently edited disk defaults after a CAS reload and restart', async (t) => {
  const root = makeTempDir('pool-defaults-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { cfg, configPath } = createDiskBackedConfig(root, {
    workerPool: {
      enabled: true, defaults: { model: 'old' }, projectDefaults: { old: { effort: 'low' } },
    },
  });
  const deps = { cfg, allProfiles: () => [] };
  const get = () => readWorkerPoolSettingsSnapshot(deps);
  const previous = get();
  const defaults = {
    checkWhitespace: true, env: { CI: '1' },
    roleDefaults: { arch: { idleTimeoutSeconds: 700, effort: 'xhigh' } },
  };
  const projectDefaults = {
    alpha: { model: 'new', roleDefaults: { code: { linkIgnoredDirs: ['deps'], env: { MODE: 'build' } } } },
  };
  const disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  disk.workerPool = { enabled: true, defaults, projectDefaults };
  fs.writeFileSync(configPath, JSON.stringify(disk));
  const submit = (expectedConfigSha256: string, patch = {}) => applyWorkerPoolSettingsUpdate(deps, {
    expectedConfigSha256, auditMaxConcurrentGlobal: 3,
    workerPool: { enabled: true, defaultTimeoutSeconds: 1200, profiles: {}, ...patch },
  });
  await assert.rejects(submit(previous.configSha256), { status: 409, code: 'CONFIG_CAS_CONFLICT' });
  const changed = get();
  assert.equal(changed.diskDiffersFromLive, true);
  const publicDefaults = { checkWhitespace: true, envKeys: ['CI'], roleDefaults: defaults.roleDefaults };
  const publicProjects = {
    alpha: { model: 'new', roleDefaults: { code: { linkIgnoredDirs: ['deps'], envKeys: ['MODE'] } } },
  };
  assert.deepEqual(changed.diskSettings?.workerPool.defaults, publicDefaults);
  assert.deepEqual(changed.diskSettings?.workerPool.projectDefaults, publicProjects);
  await assert.rejects(submit(changed.configSha256, { defaults: { roleDefaults: { arch: { unknown: true } } } }),
    { status: 400, code: 'WORKER_POOL_SETTINGS_INVALID' });
  assert.equal(get().configSha256, changed.configSha256);
  const saved = await submit(changed.configSha256);
  assert.equal(saved.persisted, true);
  assert.equal(saved.settings.diskDiffersFromLive, false);
  assert.deepEqual(saved.settings.workerPool.defaults, publicDefaults);
  assert.deepEqual(saved.settings.workerPool.projectDefaults, publicProjects);
  assert.equal(saved.settings.workerPool.defaultTimeoutSeconds, 1200);
  for (const pool of [cfg.workerPool, JSON.parse(fs.readFileSync(configPath, 'utf8')).workerPool,
    loadConfigFromPath(configPath).workerPool]) {
    assert.deepEqual(pool.defaults, defaults);
    assert.deepEqual(pool.projectDefaults, projectDefaults);
    assert.equal(pool.defaultTimeoutSeconds, 1200);
  }
  saved.settings.workerPool.defaults!.envKeys!.push('OTHER');
  saved.settings.workerPool.projectDefaults!.alpha.roleDefaults!.code!.linkIgnoredDirs!.push('other');
  assert.deepEqual(cfg.workerPool?.defaults, defaults);
  assert.deepEqual(cfg.workerPool?.projectDefaults, projectDefaults);

  const replaced = await submit(get().configSha256, { defaults: {} });
  assert.deepEqual(replaced.settings.workerPool.defaults, {});
  assert.deepEqual(replaced.settings.workerPool.projectDefaults, publicProjects);
  await submit(get().configSha256, { projectDefaults: {} });
  assert.deepEqual(loadConfigFromPath(configPath).workerPool?.projectDefaults, {});
});

test('in-memory Tools saves preserve defaults and legacy settings keep their exact digest and shape', async () => {
  const cfg = { testMode: true, workerPool: { enabled: true } } as Config;
  const deps = { cfg, allProfiles: () => [] };
  const get = () => readWorkerPoolSettingsSnapshot(deps);
  const legacy = {
    enabled: true, useEphemeralScratch: true, allowedWorktreeLinkDirs: [], allowedWslDistros: [],
    wslCodexPath: '/usr/local/bin/codex', maxConcurrentGlobal: 12, defaultTimeoutSeconds: 900,
    idleTimeoutSeconds: 240, toolIdleTimeoutSeconds: 480, spawnJitterMinMs: 1000, spawnJitterMaxMs: 3000,
    profiles: {}, disallowedProfiles: [],
  };
  const digest = createHash('sha256').update(JSON.stringify({ workerPool: legacy, auditMaxConcurrentGlobal: 4 })).digest('hex');
  assert.deepEqual(get().workerPool, legacy);
  assert.equal(get().configSha256, 'inmem:' + digest);
  const submit = (expectedConfigSha256: string) => applyWorkerPoolSettingsUpdate(deps, {
    expectedConfigSha256, workerPool: { enabled: false }, auditMaxConcurrentGlobal: 4,
  });
  await submit(get().configSha256);
  assert.equal(Object.hasOwn(cfg.workerPool!, 'defaults'), false);
  assert.equal(Object.hasOwn(cfg.workerPool!, 'projectDefaults'), false);
  const original = get();
  const defaults = { roleDefaults: { audit: { effort: 'high' } } };
  const projectDefaults = { beta: { env: { MODE: 'memory-value' } } };
  cfg.workerPool!.defaults = defaults;
  const platform = get();
  assert.notEqual(platform.configSha256, original.configSha256);
  cfg.workerPool!.projectDefaults = projectDefaults;
  assert.notEqual(get().configSha256, platform.configSha256);
  await assert.rejects(submit(platform.configSha256), (error: any) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'CONFIG_CAS_CONFLICT');
    assert.doesNotMatch(JSON.stringify(error.settings), /memory-value/);
    return true;
  });
  const saved = await submit(get().configSha256);
  assert.equal(saved.persisted, false);
  assert.deepEqual(saved.settings.workerPool.defaults, defaults);
  assert.deepEqual(saved.settings.workerPool.projectDefaults, { beta: { envKeys: ['MODE'] } });
  assert.notEqual(saved.settings.workerPool.defaults?.roleDefaults?.audit, cfg.workerPool?.defaults?.roleDefaults?.audit);
  assert.deepEqual(cfg.workerPool?.projectDefaults, projectDefaults);
});

test('WSL host settings survive Tools saves, including a CAS reload and an explicit allowlist reset', async () => {
  const root = makeTempDir('pool-host-');
  try {
    const auditAllowedWorkdirs = {[crypto.randomUUID()]: [path.join(root, 'src')]};
    const workerPool = {enabled: false, allowedWslDistros: ['dev.1'], wslCodexPath: '/opt/tools/codex'};
    const {cfg, configPath} = createDiskBackedConfig(root, {workerPool, auditAllowedWorkdirs});
    const deps = {cfg, allProfiles: () => []};
    const get = () => readWorkerPoolSettingsSnapshot(deps);
    assert.deepEqual(cfg.auditAllowedWorkdirs, auditAllowedWorkdirs);
    assert.equal(get().diskDiffersFromLive, false);
    const old = get().configSha256;
    const disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    disk.workerPool.allowedWorktreeLinkDirs = ['deps'];
    disk.workerPool.allowedWslDistros = ['dev.2'];
    fs.writeFileSync(configPath, JSON.stringify(disk));
    const submit = (expectedConfigSha256: string, patch = {}) => applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256, auditMaxConcurrentGlobal: 5, workerPool: {enabled: false, maxConcurrentGlobal: 3, ...patch},
    });
    assert.equal(get().diskDiffersFromLive, true);
    await assert.rejects(submit(old), {status: 409});
    await submit(get().configSha256);
    for (const current of [cfg, loadConfigFromPath(configPath)]) {
      assert.deepEqual(current.auditAllowedWorkdirs, auditAllowedWorkdirs);
      assert.deepEqual(current.workerPool?.allowedWorktreeLinkDirs, ['deps']);
      assert.deepEqual(current.workerPool?.allowedWslDistros, ['dev.2']);
      assert.equal(current.workerPool?.wslCodexPath, workerPool.wslCodexPath);
      assert.equal(current.workerPool?.maxConcurrentGlobal, 3);
    }
    assert.equal(get().diskDiffersFromLive, false);
    await submit(get().configSha256, {allowedWslDistros: [], allowedWorktreeLinkDirs: ['unapproved']});
    assert.deepEqual(get().workerPool.allowedWorktreeLinkDirs, ['deps']);
    assert.deepEqual(get().workerPool.allowedWslDistros, []);
    assert.equal(get().workerPool.wslCodexPath, workerPool.wslCodexPath);
    assert.equal(get().diskDiffersFromLive, false);
    const memory = {...cfg, workerPool};
    const snapshot = readWorkerPoolSettingsSnapshot({...deps, cfg: memory});
    await applyWorkerPoolSettingsUpdate({...deps, cfg: memory}, {
      expectedConfigSha256: snapshot.configSha256, auditMaxConcurrentGlobal: 3, workerPool: {enabled: false},
    });
    assert.deepEqual(memory.workerPool.allowedWslDistros, ['dev.1']);
    assert.equal(memory.workerPool.wslCodexPath, workerPool.wslCodexPath);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test('Tools respects deletion of the entire on-disk worker pool after a CAS reload', async () => {
  const root = makeTempDir('pool-reset-');
  try {
    const {cfg, configPath} = createDiskBackedConfig(root, {
      workerPool: {
        enabled: false, allowedWorktreeLinkDirs: ['deps'], allowedWslDistros: ['dev'], wslCodexPath: '/opt/tools/codex',
        defaults: { effort: 'high' }, projectDefaults: { alpha: { checkWhitespace: true } },
      },
    });
    const deps = {cfg, allProfiles: () => []};
    const disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    delete disk.workerPool;
    fs.writeFileSync(configPath, JSON.stringify(disk));
    const snapshot = readWorkerPoolSettingsSnapshot(deps);
    assert.equal(snapshot.diskDiffersFromLive, true);
    assert.deepEqual(snapshot.diskSettings?.workerPool.allowedWslDistros, []);
    assert.deepEqual(cfg.workerPool?.allowedWslDistros, ['dev']);
    await applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: snapshot.configSha256,
      auditMaxConcurrentGlobal: 4,
      workerPool: {enabled: false, maxConcurrentGlobal: 2},
    });
    for (const current of [cfg, JSON.parse(fs.readFileSync(configPath, 'utf8'))]) {
      assert.deepEqual(current.workerPool.allowedWorktreeLinkDirs, []);
      assert.deepEqual(current.workerPool.allowedWslDistros, []);
      assert.equal(current.workerPool.wslCodexPath, '/usr/local/bin/codex');
      assert.equal(current.workerPool.maxConcurrentGlobal, 2);
      assert.equal(Object.hasOwn(current.workerPool, 'defaults'), false);
      assert.equal(Object.hasOwn(current.workerPool, 'projectDefaults'), false);
    }
    assert.equal(readWorkerPoolSettingsSnapshot(deps).diskDiffersFromLive, false);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
