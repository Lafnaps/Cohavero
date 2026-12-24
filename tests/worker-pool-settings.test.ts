import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readConfig, type Config } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { WorkspaceMail } from '../src/workspace-mail.ts';
import { OwnerTasks } from '../src/owner-tasks.ts';
import { Capacity } from '../src/capacity.ts';
import { WorkerPoolService } from '../src/worker-pool.ts';
import { SidecarAuditService } from '../src/sidecar-audit.ts';
import {
  applyWorkerPoolSettingsUpdate,
  readWorkerPoolSettingsSnapshot,
  type WorkerPoolSettingsDeps,
} from '../src/worker-pool-settings.ts';
import { handleManagerWorkspaceRoute } from '../src/manager-workspace-routes.ts';
import type { Profile } from '../src/types.ts';
import { enExtras } from '../ui/i18n/locales/en/extras.ts';
import { ruExtras } from '../ui/i18n/locales/ru/extras.ts';
import { arExtras } from '../ui/i18n/locales/ar/extras.ts';
import { zhCNExtras } from '../ui/i18n/locales/zh-CN/extras.ts';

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
  const mk = (id: string, engine: 'codex' | 'gemini' | 'claude', model: string, hasLogin = true): Profile => {
    const dir = path.join(root, 'profiles', id.replace(/[^A-Za-z0-9._-]/g, '_'));
    fs.mkdirSync(dir, { recursive: true });
    return {
      id,
      engine,
      path: dir,
      model,
      effort: 'high',
      hasLogin,
      ...(engine === 'gemini' ? { appDataDir: 'antigravity-cli', authStatus: 'authenticated' as const } : {}),
    } as Profile;
  };
  return [
    mk('.codex-primary', 'codex', 'gpt-6.3-astra', true),
    mk('.codex-secondary', 'codex', 'gpt-6.3-astra', true),
    mk('.gemini-primary', 'gemini', 'gemini-4-neon', true),
    mk('.codex-free-1', 'codex', 'gpt-6.3-astra', true),
  ];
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

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test('live worker pool settings persist UTF-8 without BOM, preserve unrelated keys, and hot-apply to queued workers without restart', async () => {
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

    // Start 2 workers while maxConcurrentGlobal = 1 -> w1 runs, w2 stays queued!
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
    assert.equal(snapBefore.writable, true);
    assert.equal(snapBefore.persistedToFile, true);
    assert.equal(snapBefore.runtime.activeGlobalCount, 1);
    assert.equal(snapBefore.runtime.queuedCount, 1);
    assert.equal(snapBefore.auditMaxConcurrentGlobal, 2);

    // Hot-apply increased limits WITHOUT restarting manager or finishing w1!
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

    // w2 MUST launch immediately while w1 is still blocked on its gate!
    await waitFor(() => startedLabels.includes('w2'));
    assert.equal(workerPool.getRuntimeStats().activeGlobalCount, 2);
    assert.equal(workerPool.getRuntimeStats().queuedCount, 0);

    // Verify disk config.json is UTF-8 without BOM and preserved ALL unrelated keys!
    const diskBytes = fs.readFileSync(configPath);
    assert.equal(diskBytes[0] === 0xef && diskBytes[1] === 0xbb && diskBytes[2] === 0xbf, false);
    const diskObj = JSON.parse(diskBytes.toString('utf8'));
    assert.equal(diskObj.ownerLanguage, 'en');
    assert.equal(diskObj.backupRetentionDaily, 2);
    assert.equal(diskObj.customExtraKey, 'preserve-me');
    assert.equal(diskObj.auditMaxConcurrentGlobal, 6);
    assert.equal(diskObj.workerPool.maxConcurrentGlobal, 8);
    assert.equal(diskObj.workerPool.profiles['.gemini-primary'].weight, 30);

    // Disable pool live while w1 and w2 are still running -> new startBatch is rejected immediately,
    // while in-flight w1 and w2 finish cleanly without abrupt kill!
    const snapMid = readWorkerPoolSettingsSnapshot(deps);
    const disabledRes = await applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: snapMid.configSha256,
      auditMaxConcurrentGlobal: 4,
      workerPool: {
        ...snapMid.workerPool,
        enabled: false,
      },
    });
    assert.equal(disabledRes.settings.workerPool.enabled, false);
    assert.equal(sidecarAudit.getMaxConcurrentGlobal(), 4);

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

    // Release w1 and w2 -> both finish cleanly!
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

test('worker pool settings enforces CAS conflict, concurrent write serialization, transition guard, foreign lock preservation, and strict validation', async () => {
  const root = makeTempDir('cohavero-wps-guards-');
  const { configPath, cfg } = createDiskBackedConfig(root);
  const allProfs = makeProfiles(root);
  const deps: WorkerPoolSettingsDeps = {
    cfg,
    allProfiles: () => allProfs,
  };

  try {
    const snap1 = readWorkerPoolSettingsSnapshot(deps);

    // 1. Strict validation rejects invalid ranges, jitter order, profile overlap, unknown keys, prototype keys
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: snap1.configSha256,
          auditMaxConcurrentGlobal: 99,
          workerPool: snap1.workerPool,
        }),
      (err: any) => err?.status === 400 && err?.code === 'WORKER_POOL_SETTINGS_INVALID',
    );

    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: snap1.configSha256,
          auditMaxConcurrentGlobal: 4,
          workerPool: { ...snap1.workerPool, spawnJitterMinMs: 5000, spawnJitterMaxMs: 1000 },
        }),
      (err: any) => err?.status === 400 && err?.code === 'WORKER_POOL_SETTINGS_INVALID',
    );

    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: snap1.configSha256,
          auditMaxConcurrentGlobal: 4,
          workerPool: {
            ...snap1.workerPool,
            disallowedProfiles: ['.codex-primary'],
          },
        }),
      (err: any) => err?.status === 400 && err?.code === 'WORKER_POOL_SETTINGS_INVALID',
    );

    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: snap1.configSha256,
          auditMaxConcurrentGlobal: 4,
          workerPool: { ...snap1.workerPool, unknownField: true } as any,
        }),
      (err: any) => err?.status === 400 && err?.code === 'WORKER_POOL_SETTINGS_INVALID',
    );

    // 2. Two concurrent updates with the same SHA -> exactly 1 succeeds, 1 gets 409 CONFIG_CAS_CONFLICT
    const [r1, r2] = await Promise.allSettled([
      applyWorkerPoolSettingsUpdate(deps, {
        expectedConfigSha256: snap1.configSha256,
        auditMaxConcurrentGlobal: 5,
        workerPool: { ...snap1.workerPool, maxConcurrentGlobal: 10 },
      }),
      applyWorkerPoolSettingsUpdate(deps, {
        expectedConfigSha256: snap1.configSha256,
        auditMaxConcurrentGlobal: 3,
        workerPool: { ...snap1.workerPool, maxConcurrentGlobal: 6 },
      }),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason?.status, 409);
    assert.equal(rejected[0].reason?.code, 'CONFIG_CAS_CONFLICT');
    assert.ok(rejected[0].reason?.settings?.configSha256);

    // 3. Transition guard refuses writes while transition-in-progress.json exists
    const snap2 = readWorkerPoolSettingsSnapshot(deps);
    const transitionMarker = `${configPath}.transition-in-progress.json`;
    fs.writeFileSync(transitionMarker, '{"phase":"handover"}\n', 'utf8');
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: snap2.configSha256,
          auditMaxConcurrentGlobal: 4,
          workerPool: snap2.workerPool,
        }),
      (err: any) => err?.status === 409 && err?.code === 'CONFIG_TRANSITION_IN_PROGRESS',
    );
    fs.unlinkSync(transitionMarker);

    // 4. Foreign config.json.lock returns 409 CONFIG_LOCK_BUSY and is NEVER deleted
    const foreignLock = `${configPath}.lock`;
    fs.writeFileSync(foreignLock, 'foreign-lock-owner\n', 'utf8');
    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: snap2.configSha256,
          auditMaxConcurrentGlobal: 4,
          workerPool: snap2.workerPool,
        }),
      (err: any) => err?.status === 409 && err?.code === 'CONFIG_LOCK_BUSY',
    );
    assert.equal(fs.readFileSync(foreignLock, 'utf8'), 'foreign-lock-owner\n');
    fs.unlinkSync(foreignLock);

    // 5. External edit on disk triggers diskDiffersFromLive = true and blocks stale CAS
    const rawDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    rawDisk.auditMaxConcurrentGlobal = 7;
    fs.writeFileSync(configPath, `${JSON.stringify(rawDisk, null, 2)}\n`, 'utf8');
    const snapDrift = readWorkerPoolSettingsSnapshot(deps);
    assert.equal(snapDrift.diskDiffersFromLive, true);
    assert.equal(snapDrift.diskSettings?.auditMaxConcurrentGlobal, 7);
    assert.notEqual(snapDrift.configSha256, snap2.configSha256);

    await assert.rejects(
      () =>
        applyWorkerPoolSettingsUpdate(deps, {
          expectedConfigSha256: snap2.configSha256,
          auditMaxConcurrentGlobal: 4,
          workerPool: snap2.workerPool,
        }),
      (err: any) => err?.status === 409 && err?.code === 'CONFIG_CAS_CONFLICT',
    );

    // 6. BOM-prefixed config.json is read cleanly and saved back as pure UTF-8 without BOM
    const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(configPath)]);
    fs.writeFileSync(configPath, bomBuf);
    const snapBom = readWorkerPoolSettingsSnapshot(deps);
    assert.equal(snapBom.writable, true);
    const afterBomSave = await applyWorkerPoolSettingsUpdate(deps, {
      expectedConfigSha256: snapBom.configSha256,
      auditMaxConcurrentGlobal: 5,
      workerPool: snapBom.workerPool,
    });
    assert.equal(afterBomSave.persisted, true);
    const cleanBytes = fs.readFileSync(configPath);
    assert.equal(cleanBytes[0] === 0xef && cleanBytes[1] === 0xbb && cleanBytes[2] === 0xbf, false);
    assert.equal(JSON.parse(cleanBytes.toString('utf8')).auditMaxConcurrentGlobal, 5);
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  }
});

test('Tools modal mounts WorkerPoolSettingsButton and all 4 locales contain matching workerPoolSettings keys', () => {
  const mainSrc = fs.readFileSync(path.resolve('ui/main.tsx'), 'utf8');
  assert.ok(mainSrc.includes('WorkerPoolSettingsButton'), 'ui/main.tsx must mount WorkerPoolSettingsButton in ToolsModal');

  const keys = Object.keys(enExtras).filter((k) => k.startsWith('workerPoolSettings.'));
  assert.ok(keys.length >= 40, `Expected at least 40 workerPoolSettings i18n keys, got ${keys.length}`);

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

test('HTTP routes GET/POST /api/worker-pool/settings and live SidecarAuditService concurrency increase without restart', async () => {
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

  const makeMockRes = () => {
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
  };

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

    // Launch audit #1 while auditMaxConcurrentGlobal = 1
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

    // Audit #2 MUST be rejected with 429 AUDIT_CONCURRENCY_LIMIT under cap = 1
    await assert.rejects(
      () =>
        sidecarAudit.start({
          conversationId: chat2.id,
          initiator: 'owner',
          request: {
            goal: 'Audit 2',
            engine: 'gemini',
            profile: '.gemini-primary',
          },
        }),
      (err: any) => err?.status === 429 && err?.code === 'AUDIT_CONCURRENCY_LIMIT',
    );

    const ctx: any = {
      cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      sidecarAudit,
      allProfiles: () => allProfs,
      state: { shuttingDown: false },
      notify: () => {},
      body: async (req: any) => req._parsedBody,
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

    // POST /api/worker-pool/settings raising auditMaxConcurrentGlobal 1 -> 2 live!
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

    // Audit #2 MUST NOW SUCCEED IMMEDIATELY while audit #1 is still running!
    await sidecarAudit.start({
      conversationId: chat2.id,
      initiator: 'owner',
      request: {
        goal: 'Audit 2 after live increase',
        engine: 'codex',
        profile: '.codex-secondary',
      },
    });
    await waitFor(() => auditGates.length === 2);

    // Stale CAS POST via HTTP returns 409 with fresh settings payload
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

    for (const release of auditGates) release();
    await waitFor(() => sidecarAudit.activeGlobalCount() === 0);
  } finally {
    store.close();
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  }
});
