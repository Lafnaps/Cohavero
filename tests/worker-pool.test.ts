import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {readConfig, type Config} from '../src/config.ts';
import {exportBackup} from '../src/backup.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {Capacity} from '../src/capacity.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {WorkerPoolService} from '../src/worker-pool.ts';
import type {WorkerLiveTelemetry} from '../src/worker-pool-schema.ts';
import {SidecarAuditService} from '../src/sidecar-audit.ts';
import {
  selectWorkerTarget,
  validateWorkerPoolRequestEligibility,
} from '../src/worker-pool-scheduler.ts';
import {
  buildAgyWorktreeSettings,
  buildIsolatedWorkerEnv,
  resolveWorkerPoolScratchBase,
  type WorkerEngineExecInput,
  type WorkerEngineExecutor,
} from '../src/worker-pool-exec.ts';
import {
  createWorkerWorktree,
  matchesAllowedPaths,
  removeWorkerWorktree,
} from '../src/worker-pool-git.ts';
import {
  reconcileRetiredSelfContinue,
  validateManualSelfContinue,
} from '../src/manual-self-continue.ts';
import {isExplicitlyAdmittedManualInput} from '../src/dispatch-policy.ts';
import {
  EN_HOLD_APPLICATION_UNKNOWN,
  SYSTEM_SENDER_WORKERS,
  resolveMessageOriginCode,
} from '../src/system-facts.ts';
import type {Profile} from '../src/types.ts';
import {enExtras} from '../ui/i18n/locales/en/extras.ts';
import {ruExtras} from '../ui/i18n/locales/ru/extras.ts';
import {arExtras} from '../ui/i18n/locales/ar/extras.ts';
import {zhCNExtras} from '../ui/i18n/locales/zh-CN/extras.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(root: string): string {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), {recursive: true});
  execFileSync('git', ['init', '-b', 'main'], {cwd: repo, stdio: 'ignore'});
  execFileSync('git', ['config', 'user.name', 'Test User'], {cwd: repo, stdio: 'ignore'});
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {cwd: repo, stdio: 'ignore'});
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'init-a\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'b.txt'), 'init-b\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'c.txt'), 'init-c\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'secret.txt'), 'do-not-touch\n', 'utf8');
  execFileSync('git', ['add', '.'], {cwd: repo, stdio: 'ignore'});
  execFileSync('git', ['commit', '-m', 'initial commit'], {cwd: repo, stdio: 'ignore'});
  return repo;
}

function makeTestProfiles(root: string): Profile[] {
  const mk = (id: string, engine: 'codex' | 'gemini' | 'claude', model: string): Profile => {
    const dir = path.join(root, 'profiles', id.replace(/[^A-Za-z0-9._-]/g, '_'));
    fs.mkdirSync(dir, {recursive: true});
    return {
      id,
      engine,
      path: dir,
      model,
      effort: 'high',
      hasLogin: true,
      ...(engine === 'gemini' ? {appDataDir: 'antigravity-cli', authStatus: 'authenticated' as const} : {}),
    } as Profile;
  };
  return [
    mk('.codex-primary', 'codex', 'gpt-6.3-astra'),
    mk('.codex-secondary', 'codex', 'gpt-6.3-astra'),
    mk('.gemini-primary', 'gemini', 'gemini-4-neon'),
    mk('.codex-free-1', 'codex', 'gpt-6.3-astra'),
    mk('.codex-unlisted', 'codex', 'gpt-6.3-astra'),
  ];
}

function makeTestConfig(root: string, _repo: string): Config {
  const cfg: Config = {
    runtime: path.join(root, 'state'),
    databasePath: path.join(root, 'data', 'workspace.sqlite'),
    attachmentsPath: path.join(root, 'data', 'attachments'),
    logsPath: path.join(root, 'logs'),
    work: path.join(root, 'work'),
    cache: path.join(root, 'cache'),
    projects: path.join(root, 'vault'),
    kit: path.resolve('scripts'),
    userRoot: root,
    node: process.execPath,
    codex: 'codex',
    claude: 'claude',
    gemini: 'agy',
    powershell: 'pwsh',
    python: process.platform === 'win32' ? 'python' : 'python3',
    managerPort: 47891,
    port: 47890,
    host: '127.0.0.1',
    assets: path.resolve('dist'),
    testMode: true,
    auditMaxConcurrentGlobal: 4,
    workerPool: {
      enabled: true,
      maxConcurrentGlobal: 12,
      defaultTimeoutSeconds: 120,
      spawnJitterMinMs: 0,
      spawnJitterMaxMs: 0,
      profiles: {
        '.codex-primary': {
          enabled: true,
          engine: 'codex',
          maxConcurrent: 6,
          weight: 50,
          model: 'gpt-6.3-astra',
        },
        '.codex-secondary': {
          enabled: true,
          engine: 'codex',
          maxConcurrent: 3,
          weight: 20,
          model: 'gpt-6.3-astra',
        },
        '.gemini-primary': {
          enabled: true,
          engine: 'gemini',
          maxConcurrent: 3,
          weight: 30,
          model: 'gemini-4-neon',
        },
      },
      disallowedProfiles: ['.codex-free-1'],
    },
  };
  for (const d of [
    cfg.runtime,
    path.dirname(cfg.databasePath!),
    cfg.attachmentsPath!,
    cfg.logsPath!,
    cfg.work,
    cfg.cache,
    cfg.projects,
  ]) {
    fs.mkdirSync(d, {recursive: true});
  }
  return cfg;
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createHarness(options: {
  identity?: {project: string; entityId: string};
  platform?: NodeJS.Platform;
  verifyRunner?: typeof import('../src/worker-pool-git.ts').runWorkerVerifyCommand;
  execWorker: WorkerEngineExecutor;
  cfgOverride?: Partial<Config>;
  hasPendingRequests?: (cid: string) => boolean;
  hasOtherActiveChildren?: (cid: string, tid?: string) => boolean;
  createWorktree?: typeof createWorkerWorktree;
  removeWorktree?: typeof removeWorkerWorktree;
  cancelAwaitTimeoutMs?: number;
  timeoutMs?: number;
  notify?: (id: string, list?: boolean) => void;
  notifyTelemetry?: (conversationId: string) => void;
}) {
  const root = makeTempDir('cohavero-wp-');
  const repo = initTempGitRepo(root);
  const cfg = {...makeTestConfig(root, repo), ...(options.cfgOverride || {})};
  const allProfs = makeTestProfiles(root);
  const store = new Store(cfg.databasePath!);
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const ownerStops = new OwnerStopStore(store);
  const capacity = new Capacity(cfg, store);

  const chat = store.create({
    title: 'Dev Orchestrator',
    project: 'DemoProject',
    entity: 'Lead',
    entityId: 'demo-project-lead-id',
    ...options.identity,
    cwd: repo,
    engine: 'codex',
    profile: '.codex-primary',
    model: 'gpt-6.3-astra',
    effort: 'high',
  });
  const ownerMsgId = '11111111-1111-4111-8111-111111111111';
  store.enqueue(chat.id, ownerMsgId, 'Implement feature wave', []);
  store.patchMessage(ownerMsgId, {status: 'accepted', nativeTurnId: 'turn-1'});
  ownerTasks.bind(chat.id, ownerMsgId);
  const boundChat = store.get(chat.id);
  const boundTask = ownerTasks.current(chat.id)!;
  boundTask.messageId = ownerMsgId;
  mail.save(boundTask);

  let pumped = 0;
  const events: Array<{type: string; title: string; value: any}> = [];

  const service = new WorkerPoolService({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    capacity,
    allProfiles: () => allProfs,
    isLaneStopped: (c) => Boolean(c.ownerStop?.stopped || c.status === 'paused_by_owner'),
    isProjectStopped: (c) => Boolean(ownerStops.project(c.project || `personal:${c.id}`)?.stopped),
    hasPendingRequests: options.hasPendingRequests,
    hasOtherActiveChildren: options.hasOtherActiveChildren,
    createWorktree: options.createWorktree,
    removeWorktree: options.removeWorktree,
    cancelAwaitTimeoutMs: options.cancelAwaitTimeoutMs,
    timeoutMs: options.timeoutMs,
    notify: options.notify ?? (() => {}),
    notifyTelemetry: options.notifyTelemetry,
    event: (_id, type, title, value) => {
      events.push({type, title, value});
    },
    triggerPump: () => {
      pumped++;
    },
    platform: options.platform,
    verifyRunner: options.verifyRunner,
    execWorker: options.execWorker,
  });

  ownerTasks.disposition.setRuntimeGuards({
    isProjectStopped: (c) => Boolean(ownerStops.project(c.project || `personal:${c.id}`)?.stopped),
    continuationStopRevision: () => null,
    isHandoverFrozen: () => false,
    isConversationBusy: () => false,
    hasPendingRequests: options.hasPendingRequests ?? (() => false),
    hasActiveAudits: (cid, tid) =>
      service.hasActiveForConversation(cid, tid) || Boolean(options.hasOtherActiveChildren?.(cid, tid)),
    laneStopped: (c) => Boolean(c.ownerStop?.stopped || c.status === 'paused_by_owner'),
    getMessage: (mid) => store.message(mid),
  });

  const cleanup = () => {
    store.close();
    try {
      fs.rmSync(root, {recursive: true, force: true});
    } catch {}
  };

  return {
    root,
    repo,
    cfg,
    allProfs,
    store,
    mail,
    ownerTasks,
    ownerStops,
    capacity,
    chat: boundChat,
    ownerMsgId,
    service,
    events,
    getPumped: () => pumped,
    cleanup,
  };
}

test('scheduler enforces allowlist, disallowedProfiles, weighted load, runtime blockedUntil, modelUnavailable, and target-model windows (P1-04)', () => {
  const root = makeTempDir('cohavero-wp-sched-');
  try {
    const repo = initTempGitRepo(root);
    const cfg = makeTestConfig(root, repo);
    const allProfs = makeTestProfiles(root);
    const store = new Store(cfg.databasePath!);
    try {
      // 1. Disallowed and unlisted profiles rejected fail-closed
      const dis = validateWorkerPoolRequestEligibility({
        cfg,
        allProfiles: allProfs,
        requestedEngine: 'auto',
        requestedProfile: '.codex-free-1',
      });
      assert.equal(dis.ok, false);
      if (!dis.ok) {
        assert.equal(dis.status, 403);
        assert.equal(dis.code, 'WORKER_PROFILE_DISALLOWED');
      }
      const unlisted = validateWorkerPoolRequestEligibility({
        cfg,
        allProfiles: allProfs,
        requestedEngine: 'auto',
        requestedProfile: '.codex-unlisted',
      });
      assert.equal(unlisted.ok, false);
      if (!unlisted.ok) assert.equal(unlisted.status, 403);

      // 2. Weighted least-loaded distribution across 10 workers
      const activeByProfile = new Map<string, number>();
      const chosen: string[] = [];
      for (let i = 0; i < 10; i++) {
        const outcome = selectWorkerTarget({
          cfg,
          allProfiles: allProfs,
          store,
          activeByProfile,
          activeGlobalCount: i,
          requestedEngine: 'auto',
          requestedProfile: 'auto',
          requestedModel: '',
          requestedEffort: '',
        });
        assert.equal(outcome.kind, 'selected');
        if (outcome.kind === 'selected') {
          chosen.push(outcome.target.profileId);
          activeByProfile.set(outcome.target.profileId, (activeByProfile.get(outcome.target.profileId) || 0) + 1);
        }
      }
      assert.equal(chosen.includes('.codex-free-1'), false);
      assert.equal(chosen.includes('.codex-unlisted'), false);
      assert.equal(activeByProfile.get('.codex-primary'), 5);
      assert.equal(activeByProfile.get('.gemini-primary'), 3);
      assert.equal(activeByProfile.get('.codex-secondary'), 2);

      // 3. Global cap returns busy
      assert.equal(
        selectWorkerTarget({
          cfg,
          allProfiles: allProfs,
          store,
          activeByProfile,
          activeGlobalCount: 12,
          requestedEngine: 'auto',
          requestedProfile: 'auto',
          requestedModel: '',
          requestedEffort: '',
        }).kind,
        'busy',
      );

      // 4. P1-04a: Runtime profileState.blockedUntil blocks primary even if snapshot window is 10% used (observedAt <= quotaFailedAt)
      const now = Date.now();
      const mkCapacity = (observedAt: number, modelWindows: any[] = []) =>
        ({
          refresh: () => false,
          account: (p: Profile) => ({
            id: p.id,
            engine: p.engine,
            provider: p.engine,
            model: p.model,
            local: false,
            policy: {enabled: true, reservePercent: 10, warnPercent: 20, criticalPercent: 5, group: p.id, maxBackground: 0},
            observedAt,
            authError: null,
            ordinaryUsageAllowed: true,
            windows: [
              {
                key: '["codex","primary","none",""]',
                bucket: 'codex',
                window: 'primary',
                scopeType: 'none',
                scope: '',
                used: 10,
                duration: 300,
                resetAt: now + 300_000,
                observedAt,
                source: 'monitoring',
                stale: false,
              },
              ...(p.id === '.codex-primary' ? modelWindows : []),
            ],
          }),
        }) as unknown as Capacity;

      store.setProfileState('.codex-primary', {
        blockedUntil: now + 60_000,
        quotaFailedAt: now - 1000,
        reason: 'quota',
      });
      const capOlder = mkCapacity(now - 5000);
      const resBlocked = selectWorkerTarget({
        cfg,
        allProfiles: allProfs,
        capacity: capOlder,
        store,
        activeByProfile: new Map(),
        activeGlobalCount: 0,
        requestedEngine: 'codex',
        requestedProfile: 'auto',
        requestedModel: '',
        requestedEffort: '',
        now,
      });
      assert.equal(resBlocked.kind, 'selected');
      if (resBlocked.kind === 'selected') assert.equal(resBlocked.target.profileId, '.codex-secondary');

      // Explicit request for runtime-blocked primary fails closed
      const resExplicitBlocked = selectWorkerTarget({
        cfg,
        allProfiles: allProfs,
        capacity: capOlder,
        store,
        activeByProfile: new Map(),
        activeGlobalCount: 0,
        requestedEngine: 'codex',
        requestedProfile: '.codex-primary',
        requestedModel: '',
        requestedEffort: '',
        now,
      });
      assert.equal(resExplicitBlocked.kind, 'unavailable');

      // Once a fresher observation arrives AFTER quotaFailedAt showing healthy window, primary recovers!
      const capFresher = mkCapacity(now + 100);
      const resRecovered = selectWorkerTarget({
        cfg,
        allProfiles: allProfs,
        capacity: capFresher,
        store,
        activeByProfile: new Map(),
        activeGlobalCount: 0,
        requestedEngine: 'codex',
        requestedProfile: 'auto',
        requestedModel: '',
        requestedEffort: '',
        now,
      });
      assert.equal(resRecovered.kind, 'selected');
      if (resRecovered.kind === 'selected') assert.equal(resRecovered.target.profileId, '.codex-primary');

      // 5. P1-04b: modelUnavailable for target model skips primary and selects secondary
      store.setProfileState('.codex-primary', {modelUnavailable: 'gpt-6.3-special'});
      const resModelUnavail = selectWorkerTarget({
        cfg,
        allProfiles: allProfs,
        capacity: capFresher,
        store,
        activeByProfile: new Map(),
        activeGlobalCount: 0,
        requestedEngine: 'codex',
        requestedProfile: 'auto',
        requestedModel: 'gpt-6.3-special',
        requestedEffort: '',
        now,
      });
      assert.equal(resModelUnavail.kind, 'selected');
      if (resModelUnavail.kind === 'selected') assert.equal(resModelUnavail.target.profileId, '.codex-secondary');

      // 6. P1-04c: Exhausted model-scoped window for requestedModel (different from profile.model) blocks primary!
      store.setProfileState('.codex-primary', {});
      const capModelExhausted = mkCapacity(now, [
        {
          key: '["model","primary","model","gpt-6.3-heavy"]',
          bucket: 'model',
          window: 'primary',
          scopeType: 'model',
          scope: 'gpt-6.3-heavy',
          used: 100,
          duration: 300,
          resetAt: now + 120_000,
          observedAt: now,
          source: 'monitoring',
          stale: false,
        },
      ]);
      const resModelQuota = selectWorkerTarget({
        cfg,
        allProfiles: allProfs,
        capacity: capModelExhausted,
        store,
        activeByProfile: new Map(),
        activeGlobalCount: 0,
        requestedEngine: 'codex',
        requestedProfile: 'auto',
        requestedModel: 'gpt-6.3-heavy',
        requestedEffort: '',
        now,
      });
      assert.equal(resModelQuota.kind, 'selected');
      if (resModelQuota.kind === 'selected') assert.equal(resModelQuota.target.profileId, '.codex-secondary');
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('isolated worker environment strips control tokens and assigns unique CODEX_SQLITE_HOME and TEMP', () => {
  const prevToken = process.env.AW_TASK_PROXY_TOKEN;
  process.env.AW_TASK_PROXY_TOKEN = 'secret-proxy-token';
  try {
    const env1 = buildIsolatedWorkerEnv({
      engine: 'codex',
      profilePath: '/profiles/.codex-primary',
      tempDir: '/scratch/w1/tmp',
      sqliteHome: '/scratch/w1/sqlite',
    });
    const env2 = buildIsolatedWorkerEnv({
      engine: 'codex',
      profilePath: '/profiles/.codex-primary',
      tempDir: '/scratch/w2/tmp',
      sqliteHome: '/scratch/w2/sqlite',
    });
    assert.equal(env1.CODEX_HOME, '/profiles/.codex-primary');
    assert.equal(env2.CODEX_HOME, '/profiles/.codex-primary');
    assert.notEqual(env1.CODEX_SQLITE_HOME, env2.CODEX_SQLITE_HOME);
    assert.notEqual(env1.TEMP, env2.TEMP);
    assert.equal(env1.AW_TASK_PROXY_TOKEN, undefined);

    const agySettings = buildAgyWorktreeSettings('/tmp/wt-1', '/tmp/scratch-1');
    assert.ok(agySettings.permissions.deny.includes('invoke_subagent(*)'));
    assert.ok(agySettings.permissions.deny.includes('read_file(**/auth.json)'));
  } finally {
    if (prevToken === undefined) delete process.env.AW_TASK_PROXY_TOKEN;
    else process.env.AW_TASK_PROXY_TOKEN = prevToken;
  }
});

test('allowedPaths matcher and empty-array write guard (P2-02)', async () => {
  assert.equal(matchesAllowedPaths('src/a.txt', ['src/a.txt']), true);
  assert.equal(matchesAllowedPaths('src/b.txt', ['src/a.txt']), false);
  assert.equal(matchesAllowedPaths('src/nested/deep/file.ts', ['src/**']), true);
  assert.equal(matchesAllowedPaths('src/nested/deep/file.ts', ['src/*']), false);
  assert.equal(matchesAllowedPaths('src/file.ts', ['src/*.ts']), true);
  assert.equal(matchesAllowedPaths('../outside.txt', ['**']), false);

  const h = createHarness({
    execWorker: async () => ({rawOutput: 'ok', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false}),
  });
  try {
    // Explicit empty allowedPaths in write mode is rejected fail-closed (P2-02)
    await assert.rejects(
      () =>
        h.service.startBatch({
          conversationId: h.chat.id,
          request: {
            key: 'empty-allowed-write',
            workers: [{label: 'w1', goal: 'Edit', workspace: 'worktree', allowedPaths: []}],
          },
        }),
      (err: any) => err?.status === 400 && err?.code === 'WORKER_REQUEST_INVALID',
    );
    // Explicit ["**"] is accepted
    const star = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {
        key: 'star-allowed-write',
        workers: [{label: 'w2', goal: 'Edit', workspace: 'worktree', allowedPaths: ['**']}],
      },
    });
    await waitFor(() => !h.service.hasActiveWorkers());
    assert.equal(h.service.getBatch(star.batch.id, h.chat.id)?.status, 'completed');
  } finally {
    h.cleanup();
  }
});

test('WorkerPoolService runs batch in parallel worktrees, enforces allowedPaths fail-closed, runs verifyCommand, and wakes parent once', async () => {
  const seenCwds = new Set<string>();
  const h = createHarness({
    execWorker: async (input) => {
      seenCwds.add(input.cwd);
      if (input.label === 'good-worker') {
        fs.writeFileSync(path.join(input.cwd, 'src', 'a.txt'), 'updated-by-good-worker\n', 'utf8');
        return {rawOutput: 'Updated src/a.txt cleanly', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
      }
      if (input.label === 'scope-violator') {
        fs.writeFileSync(path.join(input.cwd, 'src', 'b.txt'), 'allowed-edit\n', 'utf8');
        fs.writeFileSync(path.join(input.cwd, 'src', 'secret.txt'), 'ILLEGAL-EDIT\n', 'utf8');
        return {rawOutput: 'Edited files', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
      }
      if (input.label === 'verify-failer') {
        fs.writeFileSync(path.join(input.cwd, 'src', 'c.txt'), 'broken-code\n', 'utf8');
        return {rawOutput: 'Wrote src/c.txt', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
      }
      return {rawOutput: 'Analyzed repository without writes\n## Learned Pitfalls\n- Check the selected branch.\n- token=' + 'a1B2'.repeat(6) + '\n## Verification\nChecks passed.', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
    },
  });

  try {
    const passVerifyCmd = `node -e "process.exit(0)"`;
    const failVerifyCmd = `node -e "console.error('unit test failed'); process.exit(1)"`;

    const started = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {
        key: 'wave-integration-1',
        wakeOn: 'all',
        workers: [
          {label: 'good-worker', goal: 'Update src/a.txt', workspace: 'worktree', allowedPaths: ['src/a.txt'], verifyCommand: passVerifyCmd},
          {label: 'scope-violator', goal: 'Update only src/b.txt', workspace: 'worktree', allowedPaths: ['src/b.txt'], verifyCommand: passVerifyCmd},
          {label: 'verify-failer', goal: 'Update src/c.txt', workspace: 'worktree', allowedPaths: ['src/c.txt'], verifyCommand: failVerifyCmd},
          {label: 'readonly-analyst', goal: 'Inspect src/a.txt', workspace: 'read_only'},
        ],
      },
    });
    assert.equal(started.duplicate, false);
    assert.equal(started.workers.length, 4);

    // Idempotent duplicate returns same batch without relaunching
    const dup = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {
        key: 'wave-integration-1',
        wakeOn: 'all',
        workers: [
          {label: 'good-worker', goal: 'Update src/a.txt', workspace: 'worktree', allowedPaths: ['src/a.txt'], verifyCommand: passVerifyCmd},
          {label: 'scope-violator', goal: 'Update only src/b.txt', workspace: 'worktree', allowedPaths: ['src/b.txt'], verifyCommand: passVerifyCmd},
          {label: 'verify-failer', goal: 'Update src/c.txt', workspace: 'worktree', allowedPaths: ['src/c.txt'], verifyCommand: failVerifyCmd},
          {label: 'readonly-analyst', goal: 'Inspect src/a.txt', workspace: 'read_only'},
        ],
      },
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.batch.id, started.batch.id);

    // Conflicting payload with same key fails with 409
    await assert.rejects(
      () =>
        h.service.startBatch({
          conversationId: h.chat.id,
          request: {key: 'wave-integration-1', workers: [{label: 'different', goal: 'Different goal'}]},
        }),
      (err: any) => err?.status === 409 && err?.code === 'WORKER_BATCH_CONFLICT',
    );

    await waitFor(() => !h.service.hasActiveWorkers());

    const batch = h.service.getBatch(started.batch.id, h.chat.id)!;
    const workers = h.service.listWorkersForBatch(batch.id);
    const byLabel = new Map(workers.map((w) => [w.label, w]));

    assert.equal(batch.status, 'partial');
    assert.equal(batch.wakeState, 'delivered');

    const good = byLabel.get('good-worker')!;
    assert.equal(good.status, 'completed');
    assert.ok(good.branchName?.startsWith('worker/'));
    assert.ok(good.branchName!.length >= 'worker/'.length + 16);
    assert.ok(good.commitSha && good.commitSha.length === 40);
    assert.deepEqual(good.changedFiles, ['src/a.txt']);
    assert.equal(good.verifyResult?.exitCode, 0);
    assert.equal(good.worktreePath, null);
    assert.ok(good.transcriptAttachmentId);
    const branchFileContent = execFileSync('git', ['show', `${good.branchName}:src/a.txt`], {cwd: h.repo, encoding: 'utf8'});
    assert.equal(branchFileContent.trim(), 'updated-by-good-worker');

    const violator = byLabel.get('scope-violator')!;
    assert.equal(violator.status, 'scope_violation');
    assert.deepEqual(violator.scopeViolations, ['src/secret.txt']);
    assert.equal(violator.branchName, null);
    assert.equal(violator.verifyResult, null);

    const vfail = byLabel.get('verify-failer')!;
    assert.equal(vfail.status, 'verify_failed');
    assert.equal(vfail.verifyResult?.exitCode, 1);
    assert.ok(vfail.branchName?.startsWith('worker/'));

    const ro = byLabel.get('readonly-analyst')!;
    assert.equal(ro.status, 'completed');
    assert.deepEqual(ro.learnedPitfalls, ['Check the selected branch.']);
    assert.deepEqual(h.service.formatBatchView(batch, [ro]).workers[0].learnedPitfalls, ro.learnedPitfalls);
    assert.doesNotMatch(ro.summary, /Learned Pitfalls/);
    assert.match(ro.summary, /## Verification\nChecks passed/);
    const {materializeAttachment} = await import('../src/attachment-storage.ts');
    const transcript = fs.readFileSync(materializeAttachment(h.store.attachment(ro.transcriptAttachmentId!)).path, 'utf8');
    assert.match(transcript, /Check the selected branch\.\n## Verification\nChecks passed/);
    assert.doesNotMatch(transcript, /token=a1B2/);
    assert.equal(ro.branchName, null);

    assert.equal(fs.readFileSync(path.join(h.repo, 'src', 'a.txt'), 'utf8').trim(), 'init-a');
    assert.equal(fs.readFileSync(path.join(h.repo, 'src', 'secret.txt'), 'utf8').trim(), 'do-not-touch');
    assert.equal(seenCwds.size, 4);

    const wakeMsgs = h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume');
    assert.equal(wakeMsgs.length, 1);
    assert.match(JSON.stringify(wakeMsgs[0]), /Check the selected branch/);
    assert.equal(wakeMsgs[0].sender, SYSTEM_SENDER_WORKERS);
    assert.equal(resolveMessageOriginCode(wakeMsgs[0], h.store.db), 'worker_continuation');
    assert.equal(isExplicitlyAdmittedManualInput(h.store, wakeMsgs[0]), true);
    assert.equal(validateManualSelfContinue(h.store, h.mail, wakeMsgs[0]), true);
  } finally {
    h.cleanup();
  }
});

test('P1-01: fast wave before report_task(waiting_children) & full cancel from waiting_children', async () => {
  const h = createHarness({
    execWorker: async () => ({rawOutput: 'Fast result', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false}),
  });
  try {
    h.store.update(h.chat.id, {status: 'running'});
    await h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'fast-wave-1', workers: [{label: 'fast', goal: 'Quick read', workspace: 'read_only'}]},
    });
    await waitFor(() => !h.service.hasActiveWorkers());

    // Wave finished BEFORE report_task(waiting_children): queued worker_resume keeps waiting_children valid!
    assert.equal(h.service.hasActiveForConversation(h.chat.id, h.chat.activeTaskId), true);
    const rep = h.ownerTasks.report(h.chat.id, {status: 'waiting_children', summary: 'Waiting on fast wave'});
    assert.equal(rep.recorded, true);

    // Real disposition.final() keeps waiting_children (NEVER flips to waiting_owner!)
    h.ownerTasks.disposition.final(h.chat.id, h.ownerMsgId, 'turn-1');
    assert.equal(h.store.get(h.chat.id).status, 'waiting_children');
    const wake = h.store.queuedMessages(h.chat.id).find((m) => m.selfContinue?.kind === 'worker_resume');
    assert.ok(wake);
    assert.equal(validateManualSelfContinue(h.store, h.mail, wake!), true);

    // Consume wake so we can test full cancel of a second blocking wave while in waiting_children
    h.store.patchMessage(wake!.id, {status: 'completed'});
  } finally {
    h.cleanup();
  }

  // Subtest 2: Cancelling the sole worker while parent is in waiting_children releases waiting_children -> waiting_owner
  let releaseWorker: (() => void) | null = null;
  const h2 = createHarness({
    execWorker: async (input) => {
      await new Promise<void>((r) => {
        releaseWorker = r;
        input.signal.addEventListener('abort', () => r(), {once: true});
      });
      return {rawOutput: '', stdout: '', stderr: '', exitCode: null, exitSignal: 'SIGTERM', timedOut: false, aborted: true};
    },
  });
  try {
    h2.store.update(h2.chat.id, {status: 'running'});
    const started = await h2.service.startBatch({
      conversationId: h2.chat.id,
      request: {key: 'sole-cancel-1', workers: [{label: 'sole', goal: 'Wait', workspace: 'read_only'}]},
    });
    await waitFor(() => releaseWorker !== null);
    h2.ownerTasks.report(h2.chat.id, {status: 'waiting_children', summary: 'Waiting for sole worker'});
    h2.ownerTasks.disposition.final(h2.chat.id, h2.ownerMsgId, 'turn-1');
    assert.equal(h2.store.get(h2.chat.id).status, 'waiting_children');

    await h2.service.cancelWorker({conversationId: h2.chat.id, workerId: started.workers[0].id, reason: 'Owner cancelled'});
    await waitFor(() => !h2.service.hasActiveWorkers());

    const afterChat = h2.store.get(h2.chat.id);
    const afterTask = h2.ownerTasks.current(h2.chat.id)!;
    assert.equal(afterChat.status, 'waiting_owner');
    assert.equal(afterTask.status, 'waiting_owner');
    assert.equal(h2.store.queuedMessages(h2.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume').length, 0);
  } finally {
    h2.cleanup();
  }
});

test('P1-02: worker completion never overrides explicit waiting_owner or UNKNOWN holds', async () => {
  let release: (() => void) | null = null;
  const h = createHarness({
    execWorker: async () => {
      await new Promise<void>((r) => {
        release = r;
      });
      return {rawOutput: 'Finished while waiting owner', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
    },
  });
  try {
    const started = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'owner-wait-1', workers: [{label: 'w1', goal: 'Read', workspace: 'read_only'}]},
    });
    await waitFor(() => release !== null);

    // Parent enters explicit waiting_owner with open question
    const w = h.ownerTasks.current(h.chat.id)!;
    w.status = 'waiting_owner';
    h.mail.save(w);
    h.store.update(h.chat.id, {status: 'waiting_owner', error: 'Confirm deploy?'});

    const pumpsBefore = h.getPumped();
    release!();
    await waitFor(() => !h.service.hasActiveWorkers());

    assert.equal(h.store.get(h.chat.id).status, 'waiting_owner');
    assert.equal(h.store.get(h.chat.id).error, 'Confirm deploy?');
    assert.equal(h.getPumped(), pumpsBefore);
    assert.equal(h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume').length, 0);
    assert.equal(h.service.getBatch(started.batch.id, h.chat.id)?.wakeState, 'skipped');

    // Negative check: even a pre-existing queued worker_resume is rejected under waiting_owner and UNKNOWN
    const fakeResumeId = '33333333-3333-4333-8333-333333333333';
    h.store.db.prepare("UPDATE worker_batches SET wake_state = 'delivered' WHERE id = ?").run(started.batch.id);
    h.store.enqueue(h.chat.id, fakeResumeId, 'result', [], {role: 'system', sender: SYSTEM_SENDER_WORKERS, taskId: w.id});
    h.store.patchMessage(fakeResumeId, {
      selfContinue: {version: 1, kind: 'worker_resume', batchId: started.batch.id, taskId: w.id, ownerInputId: h.ownerMsgId, resumeId: fakeResumeId, createdAt: new Date().toISOString()},
    });
    assert.equal(validateManualSelfContinue(h.store, h.mail, h.store.message(fakeResumeId)!), false);

    // UNKNOWN hold also rejects worker_resume even if chat is idle and task is running
    w.status = 'running';
    h.mail.save(w);
    h.store.update(h.chat.id, {status: 'idle', error: EN_HOLD_APPLICATION_UNKNOWN});
    assert.equal(validateManualSelfContinue(h.store, h.mail, h.store.message(fakeResumeId)!), false);
  } finally {
    h.cleanup();
  }
});

test('P1-03 & P1-05: task change rejects stale startBatch, missing key rejected, cross-task key rejected', async () => {
  let runs = 0;
  const h = createHarness({
    execWorker: async () => {
      runs++;
      return {rawOutput: 'ok', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
    },
  });
  try {
    // Missing key rejected with 400 (P1-05)
    await assert.rejects(
      () =>
        h.service.startBatch({
          conversationId: h.chat.id,
          request: {workers: [{label: 'no-key', goal: 'Read', workspace: 'read_only'}]},
        }),
      (err: any) => err?.status === 400 && err?.code === 'WORKER_REQUEST_INVALID',
    );

    // Start valid batch in task 1
    await h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'shared-key-1', workers: [{label: 't1', goal: 'Read', workspace: 'read_only'}]},
    });
    await waitFor(() => !h.service.hasActiveWorkers());
    assert.equal(runs, 1);

    // Switch to task 2 cleanly in same chat (previous turn completed, new owner message creates task 2)
    h.store.patchMessage(h.ownerMsgId, {status: 'completed'});
    const task1 = h.ownerTasks.current(h.chat.id)!;
    task1.status = 'completed';
    h.mail.save(task1);
    const ownerMsgId2 = '44444444-4444-4444-8444-444444444444';
    h.store.enqueue(h.chat.id, ownerMsgId2, 'Second owner task', []);
    h.store.patchMessage(ownerMsgId2, {status: 'accepted', nativeTurnId: 'turn-2'});
    h.ownerTasks.bind(h.chat.id, ownerMsgId2);
    const task2 = h.ownerTasks.current(h.chat.id)!;
    assert.notEqual(task2.id, h.chat.activeTaskId);

    // Reusing key from task 1 inside task 2 MUST reject 409 WORKER_BATCH_KEY_TASK_MISMATCH (P1-05)
    await assert.rejects(
      () =>
        h.service.startBatch({
          conversationId: h.chat.id,
          request: {key: 'shared-key-1', workers: [{label: 't1', goal: 'Read', workspace: 'read_only'}]},
        }),
      (err: any) => err?.status === 409 && err?.code === 'WORKER_BATCH_KEY_TASK_MISMATCH',
    );

    // P1-03: callerTurn pointing to old task/input is rejected 409 STALE_CALLER_TURN
    await assert.rejects(
      () =>
        h.service.startBatch({
          conversationId: h.chat.id,
          request: {key: 'stale-caller-1', workers: [{label: 'w', goal: 'Read', workspace: 'read_only'}]},
          callerTurn: {inputId: h.ownerMsgId, nativeTurnId: 'turn-1', taskId: h.chat.activeTaskId!},
        }),
      (err: any) => err?.status === 409 && err?.code === 'STALE_CALLER_TURN',
    );
    assert.equal(runs, 1);
  } finally {
    h.cleanup();
  }
});

test('P1-06: cancel arriving during verify/post-inspect blocks commit and marks worker cancelled', async () => {
  let enterVerify: (() => void) | null = null;
  let releaseVerify: (() => void) | null = null;
  const h = createHarness({
    execWorker: async (input) => {
      fs.writeFileSync(path.join(input.cwd, 'src', 'a.txt'), 'changed-before-cancel\n', 'utf8');
      return {rawOutput: 'Edited src/a.txt', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
    },
  });
  // Inject controlled verifyRunner to pause mid-pipeline and trigger cancel
  (h.service as any).verifyRunner = async () => {
    enterVerify?.();
    await new Promise<void>((r) => {
      releaseVerify = r;
    });
    // Return exitCode=0, aborted=false to test the post-verify cancellation check before commit!
    return {command: 'check', exitCode: 0, exitSignal: null, timedOut: false, aborted: false, durationMs: 5, stdout: '', stderr: ''};
  };

  try {
    const verifyEntered = new Promise<void>((r) => {
      enterVerify = r;
    });
    const started = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {
        key: 'cancel-pre-commit-1',
        workers: [{label: 'w-commit', goal: 'Edit a', workspace: 'worktree', allowedPaths: ['src/a.txt'], verifyCommand: 'node -e "0"'}],
      },
    });
    await verifyEntered;
    const cancelP = h.service.cancelForConversation(h.chat.id, 'Stopped before commit');
    releaseVerify!();
    await cancelP;
    await waitFor(() => !h.service.hasActiveWorkers());

    const w = h.service.getWorker(started.workers[0].id, h.chat.id)!;
    assert.equal(w.status, 'cancelled');
    assert.equal(w.branchName, null);
    assert.equal(w.commitSha, null);
    // Verify ZERO worker/* branches exist in repo
    const branches = execFileSync('git', ['branch', '--list', 'worker/*'], {cwd: h.repo, encoding: 'utf8'}).trim();
    assert.equal(branches, '');
  } finally {
    h.cleanup();
  }
});

test('P1-07: failed git worktree add never deletes a pre-existing branch with the same name', async () => {
  const h = createHarness({
    cfgOverride: {
      workerPool: {
        enabled: true,
        maxConcurrentGlobal: 1,
        defaultTimeoutSeconds: 120,
        spawnJitterMinMs: 0,
        spawnJitterMaxMs: 0,
        profiles: {
          '.codex-primary': {enabled: true, engine: 'codex', maxConcurrent: 1, weight: 50, model: 'gpt-6.3-astra'},
        },
        disallowedProfiles: ['.codex-free-1'],
      },
    },
    execWorker: async () => ({rawOutput: 'ok', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false}),
  });
  let releaseFirst: (() => void) | null = null;
  const origExec = (h.service as any).execWorker;
  (h.service as any).execWorker = async (input: any) => {
    if (input.label === 'blocker') {
      await new Promise<void>((r) => {
        releaseFirst = r;
      });
    }
    return origExec(input);
  };
  try {
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: h.repo, encoding: 'utf8'}).trim();
    const started = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {
        key: 'branch-collision-1',
        workers: [
          {label: 'blocker', goal: 'Hold slot', workspace: 'read_only'},
          {label: 'collider', goal: 'Will collide on branch', workspace: 'worktree', allowedPaths: ['src/a.txt']},
        ],
      },
    });
    await waitFor(() => releaseFirst !== null);
    const collider = started.workers.find((w) => w.label === 'collider')!;
    assert.ok(collider.branchName?.startsWith('worker/'));

    // Pre-create a branch with the EXACT name collider will try to create -> git worktree add MUST fail
    execFileSync('git', ['branch', collider.branchName!, 'HEAD'], {cwd: h.repo, stdio: 'ignore'});
    releaseFirst!();

    await waitFor(() => !h.service.hasActiveWorkers());
    const after = h.service.getWorker(collider.id, h.chat.id)!;
    assert.equal(after.status, 'failed');
    assert.equal(after.branchName, null);

    // Pre-existing branch MUST still exist completely untouched (0 git branch -D calls!)
    const stillExists = execFileSync('git', ['rev-parse', '--verify', `refs/heads/${collider.branchName}`], {
      cwd: h.repo,
      encoding: 'utf8',
    }).trim();
    assert.equal(stillExists, headSha);
  } finally {
    h.cleanup();
  }
});

test('P1-08: reconcileStaleOnStartup protects external worktree paths outside current scratch root and removes owned ones', () => {
  const h = createHarness({
    execWorker: async () => {
      throw new Error('Must never be invoked during startup reconciliation');
    },
  });
  const externalDir = makeTempDir('cohavero-external-wt-');
  try {
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(externalDir, '.git'), 'gitdir: /somewhere/else\n', 'utf8');
    fs.writeFileSync(path.join(externalDir, 'keep-me.txt'), 'precious\n', 'utf8');

    const ownedWt = path.join(h.cfg.cache, 'worker-pool', 'owned-batch', 'owned-wt');
    fs.mkdirSync(ownedWt, {recursive: true});
    fs.writeFileSync(path.join(ownedWt, '.git'), 'gitdir: /owned/worktree\n', 'utf8');

    h.store.db
      .prepare(
        `INSERT INTO worker_batches(
          id, conversation_id, project_id, task_id, owner_input_id, intent_key, request_hash,
          wake_on, status, stop_revision, card_message_id, wake_state, notified_worker_ids_json,
          total_count, completed_count, failed_count, created_at, finished_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run('batch-stale-p108', h.chat.id, h.chat.project, h.chat.activeTaskId ?? null, null, 'stale-p108', 'hash', 'all', 'running', null, null, 'pending', '[]', 2, 0, 0, now, null);

    const ins = h.store.db.prepare(
      `INSERT INTO worker_runs(
        id, batch_id, conversation_id, project_id, task_id, label, workspace_mode,
        base_workdir, worktree_path, branch_name, base_ref, commit_sha,
        engine, profile, model, effort, status,
        allowed_paths_json, changed_files_json, scope_violations_json, diff_stat,
        verify_command, verify_result_json, summary, error_message, transcript_attachment_id,
        request_json, created_at, started_at, finished_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    ins.run('w-ext', 'batch-stale-p108', h.chat.id, h.chat.project, h.chat.activeTaskId ?? null, 'ext', 'worktree', h.repo, externalDir, 'worker/ext', 'HEAD', null, 'codex', '.codex-primary', 'gpt-6.3-astra', 'high', 'running', '[]', '[]', '[]', '', null, null, '', null, null, JSON.stringify({goal: 'ext'}), now, now, null);
    ins.run('w-own', 'batch-stale-p108', h.chat.id, h.chat.project, h.chat.activeTaskId ?? null, 'own', 'worktree', h.repo, ownedWt, 'worker/own', 'HEAD', null, 'codex', '.codex-primary', 'gpt-6.3-astra', 'high', 'running', '[]', '[]', '[]', '', null, null, '', null, null, JSON.stringify({goal: 'own'}), now, now, null);

    h.service.reconcileStaleOnStartup();

    // External worktree MUST remain completely untouched!
    assert.equal(fs.existsSync(path.join(externalDir, 'keep-me.txt')), true);
    // Owned worktree inside current scratch root IS cleaned up!
    assert.equal(fs.existsSync(ownedWt), false);
    assert.equal(h.service.getWorker('w-ext', h.chat.id)?.status, 'cancelled');
    assert.equal(h.service.getWorker('w-own', h.chat.id)?.status, 'cancelled');
    assert.equal(h.service.getBatch('batch-stale-p108', h.chat.id)?.wakeState, 'skipped');
  } finally {
    h.cleanup();
    fs.rmSync(externalDir, {recursive: true, force: true});
  }
});

test('P1-09: transient DB write/enqueue errors recover cleanly via tickRecovery with 0 leaked slots and 0 duplicate executions', async () => {
  let execCalls = 0;
  const h = createHarness({
    execWorker: async () => {
      execCalls++;
      return {rawOutput: 'Computed once', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
    },
  });
  try {
    // 1. Fail queued->running UPDATE once, then recover via tickRecovery
    const origPrepare = h.store.db.prepare.bind(h.store.db);
    let failRunningOnce = true;
    let failFinalOnce = true;
    let failEnqueueRemaining = 2;

    (h.store.db as any).prepare = (sql: string) => {
      const stmt = origPrepare(sql);
      if (failRunningOnce && /UPDATE worker_runs\s+SET status = 'running'/.test(sql)) {
        failRunningOnce = false;
        return {
          ...stmt,
          run: () => {
            throw new Error('SQLITE_BUSY simulated on running');
          },
        };
      }
      if (failFinalOnce && /UPDATE worker_runs\s+SET status = \?, worktree_path = NULL/.test(sql)) {
        failFinalOnce = false;
        return {
          ...stmt,
          run: () => {
            throw new Error('SQLITE_BUSY simulated on finalize');
          },
        };
      }
      return stmt;
    };

    const origEnqueue = h.store.enqueue.bind(h.store);
    (h.store as any).enqueue = (...args: Parameters<typeof origEnqueue>) => {
      if (failEnqueueRemaining > 0 && args[4]?.sender === SYSTEM_SENDER_WORKERS) {
        failEnqueueRemaining--;
        throw new Error('SQLITE_BUSY simulated on wake enqueue');
      }
      return origEnqueue(...args);
    };

    const started = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'recovery-p109', workers: [{label: 'r1', goal: 'Read', workspace: 'read_only'}]},
    });

    // After failed running UPDATE: 0 executions yet, 0 leaked profile slots, worker still queued!
    assert.equal(execCalls, 0);
    assert.equal(h.service.getWorker(started.workers[0].id, h.chat.id)?.status, 'queued');

    // Tick 1: launches worker; terminal UPDATE fails once -> saved in pendingFinalizations!
    h.service.tickRecovery();
    await waitFor(() => execCalls === 1 && (h.service as any).active.size === 0);
    assert.equal((h.service as any).pendingFinalizations.size, 1);
    assert.equal(h.service.getWorker(started.workers[0].id, h.chat.id)?.status, 'running');

    // Tick 2: persists finalization WITHOUT re-running worker; wake enqueue fails once -> wake_state stays 'pending'!
    h.service.tickRecovery();
    assert.equal(execCalls, 1);
    assert.equal((h.service as any).pendingFinalizations.size, 0);
    assert.equal(h.service.getWorker(started.workers[0].id, h.chat.id)?.status, 'completed');
    assert.equal(h.service.getBatch(started.batch.id, h.chat.id)?.wakeState, 'pending');
    assert.equal(h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume').length, 0);

    // Tick 3: delivers pending wake exactly once!
    h.service.tickRecovery();
    assert.equal(execCalls, 1);
    assert.equal(h.service.getBatch(started.batch.id, h.chat.id)?.wakeState, 'delivered');
    assert.equal(h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume').length, 1);

    // Tick 4: idempotent, still 1 wake message and 1 execution!
    h.service.tickRecovery();
    assert.equal(execCalls, 1);
    assert.equal(h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume').length, 1);
  } finally {
    h.cleanup();
  }
});

test('P2-01 & P2-03: spawn jitter spaces actual executor launches and cancelWorker rejects mismatched batchId/workerId', async () => {
  const execStartTimes: number[] = [];
  const h = createHarness({
    cfgOverride: {
      workerPool: {
        enabled: true,
        maxConcurrentGlobal: 4,
        defaultTimeoutSeconds: 120,
        spawnJitterMinMs: 120,
        spawnJitterMaxMs: 120,
        profiles: {
          '.codex-primary': {enabled: true, engine: 'codex', maxConcurrent: 4, weight: 50, model: 'gpt-6.3-astra'},
        },
        disallowedProfiles: ['.codex-free-1'],
      },
    },
    execWorker: async () => {
      execStartTimes.push(Date.now());
      return {rawOutput: 'ok', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
    },
  });
  try {
    const b1 = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {
        key: 'jitter-batch-1',
        workers: [
          {label: 'j1', goal: 'Edit 1', workspace: 'worktree', allowedPaths: ['src/a.txt']},
          {label: 'j2', goal: 'Edit 2', workspace: 'worktree', allowedPaths: ['src/b.txt']},
        ],
      },
    });
    await waitFor(() => !h.service.hasActiveWorkers());
    assert.equal(execStartTimes.length, 2);
    // Jitter runs AFTER worktree prep, right before execWorker -> gap >= 90ms (allowing minor timer slack)
    assert.ok(execStartTimes[1] - execStartTimes[0] >= 90, `Expected jitter gap >= 90ms, got ${execStartTimes[1] - execStartTimes[0]}ms`);

    const b2 = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'jitter-batch-2', workers: [{label: 'j3', goal: 'Read', workspace: 'read_only'}]},
    });
    await waitFor(() => !h.service.hasActiveWorkers());

    // P2-03: Mismatched batchId + workerId rejected with 404 WORKER_BATCH_MISMATCH
    await assert.rejects(
      () => h.service.cancelWorker({conversationId: h.chat.id, batchId: b1.batch.id, workerId: b2.workers[0].id}),
      (err: any) => err?.status === 404 && err?.code === 'WORKER_BATCH_MISMATCH',
    );
  } finally {
    h.cleanup();
  }
});

test('owner Stop aborts running workers, revokes wakes, and prevents post-Stop wake admission', async () => {
  let startedExecs = 0;
  let abortedObserved = false;
  const h = createHarness({
    execWorker: async (input) => {
      startedExecs++;
      await new Promise<void>((resolve) => {
        if (input.signal.aborted) {
          abortedObserved = true;
          resolve();
          return;
        }
        input.signal.addEventListener(
          'abort',
          () => {
            abortedObserved = true;
            resolve();
          },
          {once: true},
        );
      });
      return {rawOutput: '', stdout: '', stderr: '', exitCode: null, exitSignal: 'SIGTERM', timedOut: false, aborted: true};
    },
  });

  try {
    const started = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {
        key: 'stop-wave-1',
        workers: [
          {label: 'long-1', goal: 'Long running task 1'},
          {label: 'long-2', goal: 'Long running task 2'},
        ],
      },
    });
    await waitFor(() => startedExecs === 2);

    h.store.transaction(() => {
      h.service.revokeDurableWakesInTx(h.chat.id);
      h.store.update(h.chat.id, {status: 'paused_by_owner', autoContinue: false});
    });
    await h.service.cancelForConversation(h.chat.id, 'Stopped by owner');
    await waitFor(() => !h.service.hasActiveWorkers());

    assert.equal(abortedObserved, true);
    const batch = h.service.getBatch(started.batch.id, h.chat.id)!;
    assert.equal(batch.status, 'cancelled');
    assert.equal(batch.wakeState, 'skipped');
    const workers = h.service.listWorkersForBatch(batch.id);
    assert.ok(workers.every((w) => w.status === 'cancelled' && w.branchName === null));
    assert.equal(h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume').length, 0);
    reconcileRetiredSelfContinue(h.store, h.chat.id);
  } finally {
    h.cleanup();
  }
});

test('wakeOn=each wakes parent incrementally per finished worker without duplicates', async () => {
  const gates = new Map<string, () => void>();
  const h = createHarness({
    execWorker: async (input) => {
      await new Promise<void>((resolve) => {
        gates.set(input.label, resolve);
      });
      return {rawOutput: `Done ${input.label}`, stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
    },
  });

  try {
    const started = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {
        key: 'wake-each-1',
        wakeOn: 'each',
        workers: [
          {label: 'w1', goal: 'Read task 1', workspace: 'read_only'},
          {label: 'w2', goal: 'Read task 2', workspace: 'read_only'},
        ],
      },
    });

    await waitFor(() => gates.has('w1') && gates.has('w2'));
    gates.get('w1')!();
    await waitFor(() => h.store.queuedMessages(h.chat.id).some((m) => m.selfContinue?.kind === 'worker_resume'));
    assert.equal(h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume').length, 1);

    gates.get('w2')!();
    await waitFor(() => !h.service.hasActiveWorkers());
    assert.equal(h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume').length, 2);
    const batch = h.service.getBatch(started.batch.id, h.chat.id)!;
    assert.equal(batch.wakeState, 'delivered');
    assert.equal(batch.notifiedWorkerIds.length, 2);
  } finally {
    h.cleanup();
  }
});

test('strict storage policy failure blocks worker pool scratch resolution fail-closed', () => {
  const root = makeTempDir('cohavero-wp-strict-');
  try {
    const repo = initTempGitRepo(root);
    const cfg = makeTestConfig(root, repo);
    cfg.storagePolicyMode = 'strict';
    cfg.storagePolicyFile = path.join(root, 'missing-policy.json');
    cfg.storagePolicySha256 = 'a'.repeat(64);
    assert.throws(
      () => resolveWorkerPoolScratchBase(cfg),
      (err: any) => err?.code === 'STRICT_STORAGE_POLICY_FAILED',
    );
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('config validation enforces auditMaxConcurrentGlobal and workerPool schema, and SidecarAuditService defaults to 4', () => {
  const root = makeTempDir('cohavero-wp-cfg-');
  const prevCfg = process.env.AW_CONFIG;
  try {
    const cfgPath = path.join(root, 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        runtime: path.join(root, 'state'),
        work: path.join(root, 'work'),
        cache: path.join(root, 'cache'),
        projects: path.join(root, 'vault'),
        auditMaxConcurrentGlobal: 4,
        workerPool: {
          enabled: true,
          maxConcurrentGlobal: 12,
          spawnJitterMinMs: 1000,
          spawnJitterMaxMs: 3000,
          profiles: {
            '.codex-primary': {enabled: true, engine: 'codex', maxConcurrent: 6, weight: 50, model: 'gpt-6.3-astra'},
          },
          disallowedProfiles: ['.codex-free-1'],
        },
      }),
      'utf8',
    );
    process.env.AW_CONFIG = cfgPath;
    const loaded = readConfig({createDirs: false});
    assert.equal(loaded.auditMaxConcurrentGlobal, 4);
    assert.equal(loaded.workerPool?.enabled, true);

    fs.writeFileSync(cfgPath, JSON.stringify({auditMaxConcurrentGlobal: 99}), 'utf8');
    assert.throws(() => readConfig({createDirs: false}), /auditMaxConcurrentGlobal/);

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({workerPool: {enabled: true, spawnJitterMinMs: 5000, spawnJitterMaxMs: 1000}}),
      'utf8',
    );
    assert.throws(() => readConfig({createDirs: false}), /spawnJitterMinMs/);

    const repo = initTempGitRepo(root);
    const testCfg = makeTestConfig(root, repo);
    const store = new Store(testCfg.databasePath!);
    try {
      const mail = new WorkspaceMail(store);
      const ownerTasks = new OwnerTasks(store, mail);
      const svc = new SidecarAuditService({
        cfg: testCfg,
        store,
        workspaceMail: mail,
        ownerTasks,
        allProfiles: () => [],
        isLaneStopped: () => false,
        isProjectStopped: () => false,
        notify: () => {},
        event: () => {},
        triggerPump: () => {},
      });
      assert.equal((svc as any).maxConcurrentGlobal, 4);
    } finally {
      store.close();
    }
  } finally {
    if (prevCfg === undefined) delete process.env.AW_CONFIG;
    else process.env.AW_CONFIG = prevCfg;
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('all four UI locales, task-mcp tools, and keyboard-safe WorkerBatchCard guards are intact (P2-04)', () => {
  const pickKeys = (obj: Record<string, unknown>) =>
    Object.keys(obj)
      .filter((k) => k.startsWith('workers.'))
      .sort();
  const enKeys = pickKeys(enExtras);
  assert.ok(enKeys.length >= 25);
  assert.deepEqual(pickKeys(ruExtras), enKeys);
  assert.deepEqual(pickKeys(arExtras), enKeys);
  assert.deepEqual(pickKeys(zhCNExtras), enKeys);
  for (const extras of [ruExtras, arExtras, zhCNExtras]) {
    assert.deepEqual(Object.keys(extras).sort(), Object.keys(enExtras).sort());
  }

  const mcpSrc = fs.readFileSync(path.resolve('scripts/task-mcp.mjs'), 'utf8');
  for (const toolName of ['start_workers', 'start_worker', 'get_workers', 'cancel_worker']) {
    assert.ok(mcpSrc.includes(`name: "${toolName}"`), `Missing MCP tool ${toolName}`);
  }
  const cardSrc = fs.readFileSync(path.resolve('ui/worker-pool-card.tsx'), 'utf8');
  assert.ok(cardSrc.includes('e.target !== e.currentTarget'), 'Header keydown must ignore child button events');
  assert.ok(cardSrc.includes('onKeyDown={(e) => e.stopPropagation()}'), 'Action container must stop keydown propagation');
});

test('P1-08 end-to-end: scripts/restore.py detaches worktree_path, cancels stale workers, and preserves original worktree on staging startup', async () => {
  const h = createHarness({
    execWorker: async () => {
      throw new Error('Restored staging copy must never re-run workers');
    },
  });
  const restoreDest = path.join(makeTempDir('cohavero-wp-restore-'), 'staging');
  try {
    // Prepare minimal assets & fake original worktree inside original instance cache
    const assetsDir = path.join(h.root, 'assets');
    fs.mkdirSync(assetsDir, {recursive: true});
    fs.writeFileSync(path.join(assetsDir, 'index.html'), '<!doctype html>', 'utf8');
    const originalWt = path.join(h.cfg.cache, 'worker-pool', 'orig-batch', 'orig-wt');
    fs.mkdirSync(originalWt, {recursive: true});
    fs.writeFileSync(path.join(originalWt, '.git'), 'gitdir: /orig/wt\n', 'utf8');
    fs.writeFileSync(path.join(originalWt, 'important.txt'), 'original-host-worktree\n', 'utf8');

    const now = new Date().toISOString();
    h.store.db
      .prepare(
        `INSERT INTO worker_batches(
          id, conversation_id, project_id, task_id, owner_input_id, intent_key, request_hash,
          wake_on, status, stop_revision, card_message_id, wake_state, notified_worker_ids_json,
          total_count, completed_count, failed_count, created_at, finished_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run('batch-orig-1', h.chat.id, h.chat.project, h.chat.activeTaskId ?? null, null, 'orig-key-1', 'hash', 'all', 'running', null, null, 'pending', '[]', 1, 0, 0, now, null);
    h.store.db
      .prepare(
        `INSERT INTO worker_runs(
          id, batch_id, conversation_id, project_id, task_id, label, workspace_mode,
          base_workdir, worktree_path, branch_name, base_ref, commit_sha,
          engine, profile, model, effort, status,
          allowed_paths_json, changed_files_json, scope_violations_json, diff_stat,
          verify_command, verify_result_json, summary, error_message, transcript_attachment_id,
          request_json, created_at, started_at, finished_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run('worker-orig-1', 'batch-orig-1', h.chat.id, h.chat.project, h.chat.activeTaskId ?? null, 'orig-w', 'worktree', h.repo, originalWt, 'worker/orig1234567890ab', 'HEAD', null, 'codex', '.codex-primary', 'gpt-6.3-astra', 'high', 'running', '[]', '[]', '[]', '', null, null, '', null, null, JSON.stringify({goal: 'orig'}), now, now, null);

    // Re-point the owner task recipient to chat:<id> so backup.verify validates the synthetic test chat cleanly
    const t = h.ownerTasks.current(h.chat.id)!;
    t.to = `chat:${h.chat.id}`;
    h.mail.save(t);
    h.store.update(h.chat.id, {nativeId: null, nativePath: null, entity: '', entityId: undefined});
    const exportCfg: any = {
      ...h.cfg,
      testMode: false,
      storagePolicyMode: 'portable',
      assets: assetsDir,
      codex: process.execPath,
    };
    const exported = await exportBackup(exportCfg, h.store);
    const zipFile = path.join(h.root, 'wp-backup.zip');
    const scriptsDir = path.resolve('scripts');
    const pyExe = process.env.COHAVERO_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const pyZip = `
import json, sys, zipfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import backup
exp_root, zip_path = Path(sys.argv[2]), Path(sys.argv[3])
proof = backup.verify(exp_root)
with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
    for p in sorted(exp_root.rglob('*')):
        if p.is_file():
            zf.write(p, p.relative_to(exp_root).as_posix())
print(json.dumps(proof))
`;
    execFileSync(pyExe, ['-B', '-c', pyZip, scriptsDir, exported.root, zipFile], {encoding: 'utf8'});
    const restoreOut = execFileSync(
      pyExe,
      ['-B', path.join(scriptsDir, 'restore.py'), '--archive', zipFile, '--destination', restoreDest],
      {encoding: 'utf8'},
    );
    const summary = JSON.parse(restoreOut.trim().split(/\r?\n/).pop()!);
    assert.equal(summary.accepted, true);

    // Open restored staging DB and verify restore.py cleared worktree_path + cancelled stale rows
    const restoredDbPath = path.join(restoreDest, 'runtime', 'workspace.sqlite');
    const restoredStore = new Store(restoredDbPath);
    try {
      const restoredMail = new WorkspaceMail(restoredStore);
      const restoredTasks = new OwnerTasks(restoredStore, restoredMail);
      const restoredCfg: Config = {
        ...h.cfg,
        runtime: path.join(restoreDest, 'runtime'),
        databasePath: restoredDbPath,
        work: path.join(restoreDest, 'work'),
        cache: path.join(restoreDest, 'cache'),
        projects: path.join(restoreDest, 'projects'),
        storagePolicyMode: 'portable',
      };
      const restoredSvc = new WorkerPoolService({
        cfg: restoredCfg,
        store: restoredStore,
        workspaceMail: restoredMail,
        ownerTasks: restoredTasks,
        allProfiles: () => h.allProfs,
        isLaneStopped: () => true,
        isProjectStopped: () => false,
        notify: () => {},
        event: () => {},
        triggerPump: () => {},
        execWorker: async () => {
          throw new Error('Restored staging copy must never execute workers');
        },
      });
      restoredSvc.reconcileStaleOnStartup();

      const rw = restoredSvc.getWorker('worker-orig-1', h.chat.id)!;
      const rb = restoredSvc.getBatch('batch-orig-1', h.chat.id)!;
      assert.equal(rw.status, 'cancelled');
      assert.equal(rw.worktreePath, null);
      assert.equal(rb.status, 'cancelled');
      assert.equal(rb.wakeState, 'skipped');
      assert.equal(restoredSvc.hasActiveWorkers(), false);
      // Original host worktree MUST remain completely intact!
      assert.equal(fs.existsSync(path.join(originalWt, 'important.txt')), true);
    } finally {
      restoredStore.close();
    }
  } finally {
    h.cleanup();
    try {
      fs.rmSync(path.dirname(restoreDest), {recursive: true, force: true});
    } catch {}
  }
});

test('R2-F1 (P1-01): partial/failed batch cancel, late cancel completion, repeat cancel no-op, and active sibling audit guard', async () => {
  // (a) completed + cancelled via batchId releases waiting_children -> waiting_owner
  const hPartial = createHarness({
    execWorker: async (params) => {
      if (params.label === 'fast-ok') {
        return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'ok', stderr: '', rawOutput: 'ok'};
      }
      await new Promise<void>((resolve) => {
        if (params.signal.aborted) return resolve();
        params.signal.addEventListener('abort', () => resolve(), {once: true});
      });
      return {exitCode: null, exitSignal: 'SIGTERM', timedOut: false, aborted: true, stdout: '', stderr: '', rawOutput: ''};
    },
  });
  try {
    hPartial.store.update(hPartial.chat.id, {status: 'running'});
    const started = await hPartial.service.startBatch({
      conversationId: hPartial.chat.id,
      request: {
        key: 'r2-f1-partial',
        wakeOn: 'all',
        workers: [
          {label: 'fast-ok', goal: 'Complete first', workspace: 'read_only'},
          {label: 'slow-hold', goal: 'Hold until cancel', workspace: 'read_only'},
        ],
      },
    });
    await waitFor(() => hPartial.service.getWorker(started.workers[0].id)?.status === 'completed');
    hPartial.ownerTasks.report(hPartial.chat.id, {status: 'waiting_children', summary: 'Waiting on partial wave'});
    hPartial.ownerTasks.disposition.final(hPartial.chat.id, hPartial.ownerMsgId, 'turn-1');
    assert.equal(hPartial.store.get(hPartial.chat.id).status, 'waiting_children');

    const res = await hPartial.service.cancelWorker({
      conversationId: hPartial.chat.id,
      batchId: started.batch.id,
      reason: 'Cancel remaining worker in batch',
    });
    assert.deepEqual(res.cancelledWorkerIds, [started.workers[1].id]);
    const bAfter = hPartial.service.getBatch(started.batch.id, hPartial.chat.id)!;
    assert.equal(bAfter.status, 'partial');
    assert.equal(bAfter.wakeState, 'skipped');
    assert.equal(hPartial.store.get(hPartial.chat.id).status, 'waiting_owner');
    assert.equal(hPartial.ownerTasks.current(hPartial.chat.id)?.status, 'waiting_owner');
    assert.equal(hPartial.getPumped(), 0);
  } finally {
    hPartial.cleanup();
  }

  // (b) failed + cancelled via batchId releases waiting_children -> waiting_owner
  const hFailed = createHarness({
    execWorker: async (params) => {
      if (params.label === 'fast-fail') {
        return {exitCode: 1, exitSignal: null, timedOut: false, aborted: false, stdout: '', stderr: 'boom', rawOutput: ''};
      }
      await new Promise<void>((resolve) => {
        if (params.signal.aborted) return resolve();
        params.signal.addEventListener('abort', () => resolve(), {once: true});
      });
      return {exitCode: null, exitSignal: 'SIGTERM', timedOut: false, aborted: true, stdout: '', stderr: '', rawOutput: ''};
    },
  });
  try {
    hFailed.store.update(hFailed.chat.id, {status: 'running'});
    const started = await hFailed.service.startBatch({
      conversationId: hFailed.chat.id,
      request: {
        key: 'r2-f1-failed',
        wakeOn: 'all',
        workers: [
          {label: 'fast-fail', goal: 'Fail first', workspace: 'read_only'},
          {label: 'slow-hold', goal: 'Hold until cancel', workspace: 'read_only'},
        ],
      },
    });
    await waitFor(() => hFailed.service.getWorker(started.workers[0].id)?.status === 'failed');
    hFailed.ownerTasks.report(hFailed.chat.id, {status: 'waiting_children', summary: 'Waiting on failed wave'});
    hFailed.ownerTasks.disposition.final(hFailed.chat.id, hFailed.ownerMsgId, 'turn-1');
    assert.equal(hFailed.store.get(hFailed.chat.id).status, 'waiting_children');

    await hFailed.service.cancelWorker({
      conversationId: hFailed.chat.id,
      batchId: started.batch.id,
      reason: 'Cancel remaining after failure',
    });
    assert.equal(hFailed.service.getBatch(started.batch.id, hFailed.chat.id)?.status, 'failed');
    assert.equal(hFailed.service.getBatch(started.batch.id, hFailed.chat.id)?.wakeState, 'skipped');
    assert.equal(hFailed.store.get(hFailed.chat.id).status, 'waiting_owner');
    assert.equal(hFailed.ownerTasks.current(hFailed.chat.id)?.status, 'waiting_owner');
    assert.equal(hFailed.getPumped(), 0);
  } finally {
    hFailed.cleanup();
  }

  // (c) Late finish after cancelWorker's await timeout still releases waiting_children -> waiting_owner
  let releaseLateWorker!: () => void;
  const hLate = createHarness({
    cancelAwaitTimeoutMs: 50,
    execWorker: async (params) => {
      await new Promise<void>((resolve) => {
        if (params.signal.aborted) return resolve();
        params.signal.addEventListener('abort', () => resolve(), {once: true});
      });
      await new Promise<void>((resolve) => {
        releaseLateWorker = resolve;
      });
      return {exitCode: null, exitSignal: 'SIGTERM', timedOut: false, aborted: true, stdout: '', stderr: '', rawOutput: ''};
    },
  });
  try {
    hLate.store.update(hLate.chat.id, {status: 'running'});
    const started = await hLate.service.startBatch({
      conversationId: hLate.chat.id,
      request: {key: 'r2-f1-late', workers: [{label: 'late-exit', goal: 'Exit slowly after abort', workspace: 'read_only'}]},
    });
    hLate.ownerTasks.report(hLate.chat.id, {status: 'waiting_children', summary: 'Waiting on slow cancel'});
    hLate.ownerTasks.disposition.final(hLate.chat.id, hLate.ownerMsgId, 'turn-1');
    assert.equal(hLate.store.get(hLate.chat.id).status, 'waiting_children');

    await hLate.service.cancelWorker({
      conversationId: hLate.chat.id,
      batchId: started.batch.id,
      reason: 'Slow cancel test',
    });
    // Worker has not exited yet after 50ms timeout; now let it finish late
    assert.equal(hLate.service.getWorker(started.workers[0].id)?.status, 'stopping');
    releaseLateWorker();
    await waitFor(() => hLate.service.getWorker(started.workers[0].id)?.status === 'cancelled');
    assert.equal(hLate.service.getBatch(started.batch.id, hLate.chat.id)?.status, 'cancelled');
    assert.equal(hLate.service.getBatch(started.batch.id, hLate.chat.id)?.wakeState, 'skipped');
    assert.equal(hLate.store.get(hLate.chat.id).status, 'waiting_owner');
    assert.equal(hLate.ownerTasks.current(hLate.chat.id)?.status, 'waiting_owner');
  } finally {
    hLate.cleanup();
  }

  // (d) Repeat cancel after already-finished batch preserves delivered wake_state and queued worker_resume
  const hRepeat = createHarness({
    execWorker: async () => ({
      exitCode: 0,
      exitSignal: null,
      timedOut: false,
      aborted: false,
      stdout: 'done',
      stderr: '',
      rawOutput: 'done',
    }),
  });
  try {
    hRepeat.store.update(hRepeat.chat.id, {status: 'running'});
    const started = await hRepeat.service.startBatch({
      conversationId: hRepeat.chat.id,
      request: {key: 'r2-f1-repeat', workers: [{label: 'done-fast', goal: 'Finish cleanly', workspace: 'read_only'}]},
    });
    await waitFor(() => hRepeat.service.getBatch(started.batch.id, hRepeat.chat.id)?.wakeState === 'delivered');
    const wakesBefore = hRepeat.store
      .queuedMessages(hRepeat.chat.id)
      .filter((m) => m.selfContinue?.kind === 'worker_resume' && m.selfContinue.batchId === started.batch.id);
    assert.equal(wakesBefore.length, 1);

    const repeatCancel = await hRepeat.service.cancelWorker({
      conversationId: hRepeat.chat.id,
      batchId: started.batch.id,
      reason: 'Stale repeat cancel',
    });
    assert.deepEqual(repeatCancel.cancelledWorkerIds, []);
    assert.equal(hRepeat.service.getBatch(started.batch.id, hRepeat.chat.id)?.wakeState, 'delivered');
    const wakesAfter = hRepeat.store
      .queuedMessages(hRepeat.chat.id)
      .filter((m) => m.selfContinue?.kind === 'worker_resume' && m.selfContinue.batchId === started.batch.id);
    assert.equal(wakesAfter.length, 1);
    assert.equal(wakesAfter[0].status, 'queued');
  } finally {
    hRepeat.cleanup();
  }

  // (e) Active sibling sidecar audit keeps waiting_children even after whole worker batch cancel
  let activeSiblingAudit = true;
  const hSibling = createHarness({
    hasOtherActiveChildren: () => activeSiblingAudit,
    execWorker: async (params) => {
      await new Promise<void>((resolve) => {
        if (params.signal.aborted) return resolve();
        params.signal.addEventListener('abort', () => resolve(), {once: true});
      });
      return {exitCode: null, exitSignal: 'SIGTERM', timedOut: false, aborted: true, stdout: '', stderr: '', rawOutput: ''};
    },
  });
  try {
    hSibling.store.update(hSibling.chat.id, {status: 'running'});
    const started = await hSibling.service.startBatch({
      conversationId: hSibling.chat.id,
      request: {key: 'r2-f1-sibling', workers: [{label: 'w1', goal: 'Wait', workspace: 'read_only'}]},
    });
    hSibling.ownerTasks.report(hSibling.chat.id, {status: 'waiting_children', summary: 'Waiting on workers + audit'});
    hSibling.ownerTasks.disposition.final(hSibling.chat.id, hSibling.ownerMsgId, 'turn-1');
    assert.equal(hSibling.store.get(hSibling.chat.id).status, 'waiting_children');

    await hSibling.service.cancelWorker({
      conversationId: hSibling.chat.id,
      batchId: started.batch.id,
      reason: 'Cancel workers while audit still runs',
    });
    assert.equal(hSibling.service.getBatch(started.batch.id, hSibling.chat.id)?.status, 'cancelled');
    assert.equal(hSibling.store.get(hSibling.chat.id).status, 'waiting_children');
    assert.equal(hSibling.ownerTasks.current(hSibling.chat.id)?.status, 'waiting_children');
    activeSiblingAudit = false;
  } finally {
    hSibling.cleanup();
  }
});

test('R2-F2 (P1-03): lost/closed caller agent before INSERT returns 409, task change during worktree blocks executor, normal waiting_children runs', async () => {
  // (a) Agent vanishes + chat transitions to reconciling while resolving git base -> 409 STALE_CALLER_TURN, 0 rows, 0 launches
  let execCount = 0;
  const hLost = createHarness({
    execWorker: async () => {
      execCount++;
      return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'ok', stderr: '', rawOutput: 'ok'};
    },
  });
  try {
    hLost.store.update(hLost.chat.id, {status: 'running'});
    const agentObj = {closed: false};
    let agentChecks = 0;
    await assert.rejects(
      () =>
        hLost.service.startBatch({
          conversationId: hLost.chat.id,
          request: {
            key: 'r2-f2-lost-agent',
            workers: [{label: 'wt-1', goal: 'Edit', workspace: 'worktree', allowedPaths: ['src/**']}],
          },
          callerTurn: {
            inputId: hLost.ownerMsgId,
            nativeTurnId: 'turn-1',
            taskId: hLost.chat.activeTaskId!,
            agentRef: agentObj,
            getCurrentAgent: () => {
              agentChecks++;
              if (agentChecks === 1) return agentObj;
              // Simulate agent exit transitioning chat to reconciling before INSERT while activeInput stays accepted
              hLost.store.update(hLost.chat.id, {status: 'reconciling'});
              return undefined;
            },
          },
        }),
      (err: any) => err?.status === 409 && err?.code === 'STALE_CALLER_TURN',
    );
    assert.equal(execCount, 0);
    assert.equal(hLost.service.listBatchesForConversation(hLost.chat.id).length, 0);

    // Also reject when agent stays referenced on chat='running' but is marked closed=true before INSERT
    hLost.store.update(hLost.chat.id, {status: 'running'});
    let closeChecks = 0;
    const closingAgent = {closed: false};
    await assert.rejects(
      () =>
        hLost.service.startBatch({
          conversationId: hLost.chat.id,
          request: {
            key: 'r2-f2-closed-agent',
            workers: [{label: 'wt-2', goal: 'Edit', workspace: 'worktree', allowedPaths: ['src/**']}],
          },
          callerTurn: {
            inputId: hLost.ownerMsgId,
            nativeTurnId: 'turn-1',
            taskId: hLost.chat.activeTaskId!,
            agentRef: closingAgent,
            getCurrentAgent: () => {
              closeChecks++;
              if (closeChecks >= 2) closingAgent.closed = true;
              return closingAgent;
            },
          },
        }),
      (err: any) => err?.status === 409 && err?.code === 'STALE_CALLER_TURN',
    );
    assert.equal(execCount, 0);
    assert.equal(hLost.service.listBatchesForConversation(hLost.chat.id).length, 0);
  } finally {
    hLost.cleanup();
  }

  // (b) Task replaced during createWorkerWorktree -> 0 executor launches, worktree and branch cleaned up
  let wtExecs = 0;
  let createdWtPath = '';
  let createdBranch = '';
  const hSwap = createHarness({
    createWorktree: async (params) => {
      const created = await createWorkerWorktree(params);
      createdWtPath = created.worktreePath;
      createdBranch = created.branchName;
      // Complete task 1 and replace with a new parent task while worktree is being prepared
      hSwap.store.patchMessage(hSwap.ownerMsgId, {status: 'completed'});
      const oldTask = hSwap.ownerTasks.current(hSwap.chat.id)!;
      oldTask.status = 'completed';
      hSwap.mail.save(oldTask);
      const msg2 = '22222222-2222-4222-8222-222222222222';
      hSwap.store.enqueue(hSwap.chat.id, msg2, 'Replacement owner task', []);
      hSwap.store.patchMessage(msg2, {status: 'accepted', nativeTurnId: 'turn-2'});
      hSwap.ownerTasks.bind(hSwap.chat.id, msg2);
      return created;
    },
    execWorker: async () => {
      wtExecs++;
      return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'should not run', stderr: '', rawOutput: ''};
    },
  });
  try {
    hSwap.store.update(hSwap.chat.id, {status: 'running'});
    const started = await hSwap.service.startBatch({
      conversationId: hSwap.chat.id,
      request: {
        key: 'r2-f2-task-swap',
        workers: [{label: 'swap-w', goal: 'Edit', workspace: 'worktree', allowedPaths: ['src/**']}],
      },
    });
    await waitFor(() => hSwap.service.getWorker(started.workers[0].id)?.status === 'cancelled');
    assert.equal(wtExecs, 0);
    assert.ok(createdWtPath);
    assert.equal(fs.existsSync(createdWtPath), false);
    const branches = execFileSync('git', ['branch', '--list', createdBranch], {cwd: hSwap.repo, encoding: 'utf8'}).trim();
    assert.equal(branches, '');
  } finally {
    hSwap.cleanup();
  }

  // (c) Normal parent turn finishing into waiting_children on SAME task preserves accepted queue & runs cleanly
  let normalRuns = 0;
  const hNormal = createHarness({
    createWorktree: async (params) => {
      const created = await createWorkerWorktree(params);
      hNormal.ownerTasks.report(hNormal.chat.id, {status: 'waiting_children', summary: 'Waiting on worker'});
      hNormal.ownerTasks.disposition.final(hNormal.chat.id, hNormal.ownerMsgId, 'turn-1');
      return created;
    },
    execWorker: async () => {
      normalRuns++;
      return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'ok', stderr: '', rawOutput: 'ok'};
    },
  });
  try {
    hNormal.store.update(hNormal.chat.id, {status: 'running'});
    const started = await hNormal.service.startBatch({
      conversationId: hNormal.chat.id,
      request: {
        key: 'r2-f2-normal-wc',
        workers: [{label: 'normal-w', goal: 'Check repo', workspace: 'worktree', allowedPaths: ['src/**']}],
      },
    });
    await waitFor(() => hNormal.service.getBatch(started.batch.id, hNormal.chat.id)?.wakeState === 'delivered');
    assert.equal(normalRuns, 1);
    assert.equal(hNormal.service.getWorker(started.workers[0].id)?.status, 'completed');
    assert.equal(hNormal.getPumped(), 1);
  } finally {
    hNormal.cleanup();
  }
});

test('R2-F3 (P1-04): sibling profile read error never wipes out restrictions or launches blocked profile, and recovers when cleared', () => {
  const root = makeTempDir('cohavero-wp-f3-');
  const repo = initTempGitRepo(root);
  const cfg = makeTestConfig(root, repo);
  cfg.workerPool = {
    enabled: true,
    maxConcurrentGlobal: 4,
    profiles: {
      '.codex-primary': {
        enabled: true,
        engine: 'codex',
        maxConcurrent: 2,
        weight: 50,
        model: 'gpt-6.3-astra',
      },
    },
    disallowedProfiles: ['.codex-free-1'],
  };
  const store = new Store(cfg.databasePath!);
  try {
    const allProfs = makeTestProfiles(root).filter((p) => p.id === '.codex-primary' || p.id === '.codex-unlisted');
    const capacity = new Capacity(cfg, store);
    const realAccount = capacity.account.bind(capacity);

    let restricted = true;
    let siblingThrows = false;
    (capacity as any).account = (p: Profile) => {
      if (p.id === '.codex-unlisted' && siblingThrows) {
        throw new Error('Transient error reading sibling profile .codex-unlisted');
      }
      const base = realAccount(p);
      if (p.id === '.codex-primary' && restricted) {
        return {
          ...base,
          state: 'restricted',
          ordinaryUsageAllowed: false,
          capacityNative: {ordinaryUsageAllowed: false},
        };
      }
      return {
        ...base,
        state: 'ok',
        ordinaryUsageAllowed: true,
        capacityNative: {ordinaryUsageAllowed: true},
      };
    };

    const runSelect = (requestedProfile: string) =>
      selectWorkerTarget({
        cfg,
        allProfiles: allProfs,
        capacity,
        store,
        activeByProfile: new Map(),
        activeGlobalCount: 0,
        requestedEngine: 'auto',
        requestedProfile,
        requestedModel: '',
        requestedEffort: '',
      });

    // 1. Before error: restricted profile p is unavailable in both auto & explicit modes
    assert.equal(runSelect('auto').kind, 'unavailable');
    assert.equal(runSelect('.codex-primary').kind, 'unavailable');

    // 2. During sibling x read error while p is still restricted: 0 selections of p!
    siblingThrows = true;
    assert.notEqual(runSelect('auto').kind, 'selected');
    assert.notEqual(runSelect('.codex-primary').kind, 'selected');

    // 3. Even if p appears allowed while sibling x on same engine throws: fail closed (busy, 0 selections)!
    restricted = false;
    assert.equal(runSelect('auto').kind, 'busy');
    assert.equal(runSelect('.codex-primary').kind, 'busy');

    // 4. After error clears AND restriction is lifted: p becomes selectable again!
    siblingThrows = false;
    const recovered = runSelect('auto');
    assert.equal(recovered.kind, 'selected');
    if (recovered.kind === 'selected') {
      assert.equal(recovered.target.profileId, '.codex-primary');
    }
  } finally {
    store.close();
    try {
      fs.rmSync(root, {recursive: true, force: true});
    } catch {}
  }
});

test('R2-F4 (P1-06): explicit cancelWorker by workerId and batchId covers pendingFinalizations without overwriting terminal rows', async () => {
  // (a) Cancel by workerId while terminal write is deferred in pendingFinalizations
  let runsA = 0;
  const hA = createHarness({
    execWorker: async () => {
      runsA++;
      return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'done', stderr: '', rawOutput: 'done'};
    },
  });
  try {
    hA.store.db.exec(`
      CREATE TRIGGER fail_fin_r2f4_a BEFORE UPDATE ON worker_runs
      WHEN NEW.finished_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'injected_r2f4_a');
      END;
    `);
    hA.store.update(hA.chat.id, {status: 'running'});
    const started = await hA.service.startBatch({
      conversationId: hA.chat.id,
      request: {key: 'r2-f4-worker', workers: [{label: 'w1', goal: 'Read', workspace: 'read_only'}]},
    });
    await waitFor(() => runsA === 1 && hA.service.activeFingerprint() === `wp:||${started.workers[0].id}`);
    hA.ownerTasks.report(hA.chat.id, {status: 'waiting_children', summary: 'Waiting on w1'});
    hA.ownerTasks.disposition.final(hA.chat.id, hA.ownerMsgId, 'turn-1');
    assert.equal(hA.store.get(hA.chat.id).status, 'waiting_children');

    // Cancel by workerId BEFORE DB fault clears
    const cancelRes = await hA.service.cancelWorker({
      conversationId: hA.chat.id,
      workerId: started.workers[0].id,
      reason: 'Explicit workerId cancel in pendingFinalizations',
    });
    assert.deepEqual(cancelRes.cancelledWorkerIds, [started.workers[0].id]);

    // Clear DB fault and tickRecovery -> commits cancelled, 0 re-executions, 0 false wakes, releases waiting_children!
    hA.store.db.exec('DROP TRIGGER fail_fin_r2f4_a;');
    hA.service.tickRecovery();

    assert.equal(hA.service.getWorker(started.workers[0].id)?.status, 'cancelled');
    assert.equal(hA.service.getBatch(started.batch.id, hA.chat.id)?.status, 'cancelled');
    assert.equal(hA.service.getBatch(started.batch.id, hA.chat.id)?.wakeState, 'skipped');
    assert.equal(hA.store.get(hA.chat.id).status, 'waiting_owner');
    assert.equal(hA.getPumped(), 0);
    assert.equal(runsA, 1);

    // Late repeat cancel returns 0 IDs cleanly
    const lateRepeat = await hA.service.cancelWorker({
      conversationId: hA.chat.id,
      workerId: started.workers[0].id,
    });
    assert.deepEqual(lateRepeat.cancelledWorkerIds, []);
  } finally {
    hA.cleanup();
  }

  // (b) Cancel by batchId while terminal write is deferred in pendingFinalizations
  let runsB = 0;
  const hB = createHarness({
    execWorker: async () => {
      runsB++;
      return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'done', stderr: '', rawOutput: 'done'};
    },
  });
  try {
    hB.store.db.exec(`
      CREATE TRIGGER fail_fin_r2f4_b BEFORE UPDATE ON worker_runs
      WHEN NEW.finished_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'injected_r2f4_b');
      END;
    `);
    hB.store.update(hB.chat.id, {status: 'running'});
    const started = await hB.service.startBatch({
      conversationId: hB.chat.id,
      request: {key: 'r2-f4-batch', workers: [{label: 'w1', goal: 'Read', workspace: 'read_only'}]},
    });
    await waitFor(() => runsB === 1 && hB.service.activeFingerprint() === `wp:||${started.workers[0].id}`);
    hB.ownerTasks.report(hB.chat.id, {status: 'waiting_children', summary: 'Waiting on batch'});
    hB.ownerTasks.disposition.final(hB.chat.id, hB.ownerMsgId, 'turn-1');

    const cancelRes = await hB.service.cancelWorker({
      conversationId: hB.chat.id,
      batchId: started.batch.id,
      reason: 'Explicit batchId cancel in pendingFinalizations',
    });
    assert.deepEqual(cancelRes.cancelledWorkerIds, [started.workers[0].id]);

    hB.store.db.exec('DROP TRIGGER fail_fin_r2f4_b;');
    hB.service.tickRecovery();

    assert.equal(hB.service.getWorker(started.workers[0].id)?.status, 'cancelled');
    assert.equal(hB.service.getBatch(started.batch.id, hB.chat.id)?.status, 'cancelled');
    assert.equal(hB.service.getBatch(started.batch.id, hB.chat.id)?.wakeState, 'skipped');
    assert.equal(hB.store.get(hB.chat.id).status, 'waiting_owner');
    assert.equal(hB.getPumped(), 0);
    assert.equal(runsB, 1);
  } finally {
    hB.cleanup();
  }
});

test('R2-F5 (P1-09): no split read after UPDATE running, atomic wake_state=pending on wakeOn=each, and recovery after >20 failed ticks', async () => {
  // (a) launchWorker does not depend on getWorker() after UPDATE queued->running
  let runsA = 0;
  const hA = createHarness({
    execWorker: async () => {
      runsA++;
      return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'ok', stderr: '', rawOutput: 'ok'};
    },
  });
  try {
    const origGetWorker = hA.service.getWorker.bind(hA.service);
    let injectedThrow = false;
    (hA.service as any).getWorker = (wid: string, cid?: string) => {
      if (!injectedThrow) {
        injectedThrow = true;
        throw new Error('Injected transient getWorker failure');
      }
      return origGetWorker(wid, cid);
    };
    const started = await hA.service.startBatch({
      conversationId: hA.chat.id,
      request: {key: 'r2-f5-no-split-read', workers: [{label: 'w1', goal: 'Read', workspace: 'read_only'}]},
    });
    await waitFor(() => origGetWorker(started.workers[0].id)?.status === 'completed');
    assert.equal(runsA, 1);
    assert.equal(hA.service.getBatch(started.batch.id, hA.chat.id)?.wakeState, 'delivered');
    assert.equal(hA.getPumped(), 1);
  } finally {
    hA.cleanup();
  }

  // (b) Single-worker wakeOn='each': failure writing wake_state='pending' rolls back terminal commit and recovers cleanly
  let runsB = 0;
  const hB = createHarness({
    execWorker: async () => {
      runsB++;
      return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'ok', stderr: '', rawOutput: 'ok'};
    },
  });
  try {
    hB.store.db.exec(`
      CREATE TRIGGER fail_wake_pending_r2f5 BEFORE UPDATE ON worker_batches
      WHEN NEW.wake_state = 'pending'
      BEGIN
        SELECT RAISE(ABORT, 'injected_wake_pending_fail');
      END;
    `);
    hB.store.update(hB.chat.id, {status: 'running'});
    const started = await hB.service.startBatch({
      conversationId: hB.chat.id,
      request: {
        key: 'r2-f5-each-pending',
        wakeOn: 'each',
        workers: [{label: 'each-1', goal: 'Read', workspace: 'read_only'}],
      },
    });
    await waitFor(() => runsB === 1 && hB.service.activeFingerprint() === `wp:||${started.workers[0].id}`);
    hB.ownerTasks.report(hB.chat.id, {status: 'waiting_children', summary: 'Waiting on each-1'});
    hB.ownerTasks.disposition.final(hB.chat.id, hB.ownerMsgId, 'turn-1');
    // Must NOT be stranded as completed/none!
    assert.equal(hB.service.getWorker(started.workers[0].id)?.status, 'running');
    assert.equal(hB.service.hasActiveWorkers(), true);

    hB.store.db.exec('DROP TRIGGER fail_wake_pending_r2f5;');
    hB.service.tickRecovery();
    assert.equal(hB.service.getWorker(started.workers[0].id)?.status, 'completed');
    assert.equal(hB.service.getBatch(started.batch.id, hB.chat.id)?.wakeState, 'delivered');
    assert.equal(hB.getPumped(), 1);
    assert.equal(runsB, 1);
  } finally {
    hB.cleanup();
  }

  // (c) >20 consecutive failed tickRecovery() ticks NEVER drop pendingFinalizations and recover cleanly once DB heals
  let runsC = 0;
  const hC = createHarness({
    execWorker: async () => {
      runsC++;
      return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'ok', stderr: '', rawOutput: 'ok'};
    },
  });
  try {
    hC.store.db.exec(`
      CREATE TRIGGER fail_fin_25_r2f5 BEFORE UPDATE ON worker_runs
      WHEN NEW.finished_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'injected_long_outage');
      END;
    `);
    hC.store.update(hC.chat.id, {status: 'running'});
    const started = await hC.service.startBatch({
      conversationId: hC.chat.id,
      request: {key: 'r2-f5-25-ticks', workers: [{label: 'w25', goal: 'Read', workspace: 'read_only'}]},
    });
    await waitFor(() => runsC === 1 && hC.service.activeFingerprint() === `wp:||${started.workers[0].id}`);
    hC.ownerTasks.report(hC.chat.id, {status: 'waiting_children', summary: 'Waiting through outage'});
    hC.ownerTasks.disposition.final(hC.chat.id, hC.ownerMsgId, 'turn-1');

    for (let i = 0; i < 25; i++) {
      hC.service.tickRecovery();
    }
    // Still tracked after 25 failed attempts, with exactly 1 diagnostic event (no spam)
    assert.equal(hC.service.hasActiveWorkers(), true);
    assert.equal(hC.service.hasActiveForConversation(hC.chat.id, hC.chat.activeTaskId!), true);
    const delayEvents = hC.events.filter((e) => e.title.includes('Delayed persisting worker terminal result'));
    assert.equal(delayEvents.length, 1);

    hC.store.db.exec('DROP TRIGGER fail_fin_25_r2f5;');
    hC.service.tickRecovery();
    assert.equal(hC.service.hasActiveWorkers(), false);
    assert.equal(hC.service.getWorker(started.workers[0].id)?.status, 'completed');
    assert.equal(hC.service.getBatch(started.batch.id, hC.chat.id)?.wakeState, 'delivered');
    assert.equal(hC.getPumped(), 1);
    assert.equal(runsC, 1);
  } finally {
    hC.cleanup();
  }
});

test('R2-F6 (P2): late Stop/cancel during worktree removal or pendingFinalizations deletes owned branch, foreign SHA skips with diagnostic', async () => {
  // (a) Late Stop during removeWorkerWorktree(deleteBranch=false) after commit still deletes owned branch
  const rmCallsA: Array<{deleteBranch: boolean; branchName: string | null}> = [];
  let triggeredStopDuringRm = false;
  const hA = createHarness({
    execWorker: async (params) => {
      fs.writeFileSync(path.join(params.cwd, 'src', 'a.txt'), 'late-stop-edit\n', 'utf8');
      return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'edited', stderr: '', rawOutput: 'edited'};
    },
    removeWorktree: async (params) => {
      rmCallsA.push({deleteBranch: params.deleteBranch, branchName: params.branchName});
      if (!params.deleteBranch && !triggeredStopDuringRm) {
        triggeredStopDuringRm = true;
        // Simulate owner Stop arriving mid-cleanup while worktree is being removed with deleteBranch=false
        void hA.service.cancelForConversation(hA.chat.id, 'Late Stop during worktree removal');
      }
      return removeWorkerWorktree(params);
    },
  });
  try {
    const started = await hA.service.startBatch({
      conversationId: hA.chat.id,
      request: {
        key: 'r2-f6-stop-during-rm',
        workers: [{label: 'wt-late-stop', goal: 'Edit a.txt', workspace: 'worktree', allowedPaths: ['src/a.txt']}],
      },
    });
    const branchName = started.workers[0].branchName!;
    await waitFor(() => hA.service.getWorker(started.workers[0].id)?.status === 'cancelled');
    assert.equal(rmCallsA.some((c) => c.deleteBranch === false), true);
    assert.equal(rmCallsA.some((c) => c.deleteBranch === true && c.branchName === branchName), true);
    const remainingBranch = execFileSync('git', ['branch', '--list', branchName], {cwd: hA.repo, encoding: 'utf8'}).trim();
    assert.equal(remainingBranch, '');
    assert.equal(hA.service.getWorker(started.workers[0].id)?.branchName, null);
    assert.equal(hA.service.getWorker(started.workers[0].id)?.commitSha, null);
  } finally {
    hA.cleanup();
  }

  // (b) Late cancel while in pendingFinalizations preserves ownedBranchToCleanup and deletes owned branch on commit
  const hB = createHarness({
    execWorker: async (params) => {
      fs.writeFileSync(path.join(params.cwd, 'src', 'b.txt'), 'pending-fin-edit\n', 'utf8');
      return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'edited', stderr: '', rawOutput: 'edited'};
    },
  });
  try {
    hB.store.db.exec(`
      CREATE TRIGGER fail_fin_r2f6_b BEFORE UPDATE ON worker_runs
      WHEN NEW.finished_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'injected_r2f6_b');
      END;
    `);
    const started = await hB.service.startBatch({
      conversationId: hB.chat.id,
      request: {
        key: 'r2-f6-pending-cancel',
        workers: [{label: 'wt-pending', goal: 'Edit b.txt', workspace: 'worktree', allowedPaths: ['src/b.txt']}],
      },
    });
    const branchName = started.workers[0].branchName!;
    await waitFor(() => hB.service.activeFingerprint() === `wp:||${started.workers[0].id}`);
    // Branch exists on disk before cancel commits
    assert.notEqual(execFileSync('git', ['branch', '--list', branchName], {cwd: hB.repo, encoding: 'utf8'}).trim(), '');

    await hB.service.cancelWorker({
      conversationId: hB.chat.id,
      workerId: started.workers[0].id,
      reason: 'Cancel while deferred',
    });
    hB.store.db.exec('DROP TRIGGER fail_fin_r2f6_b;');
    hB.service.tickRecovery();

    await waitFor(() => {
      const b = execFileSync('git', ['branch', '--list', branchName], {cwd: hB.repo, encoding: 'utf8'}).trim();
      return b === '';
    });
    assert.equal(hB.service.getWorker(started.workers[0].id)?.status, 'cancelled');
    assert.equal(hB.service.getWorker(started.workers[0].id)?.branchName, null);
  } finally {
    hB.cleanup();
  }

  // (c) Foreign SHA mismatch skips branch deletion and records diagnostic event
  const hC = createHarness({
    execWorker: async (params) => {
      fs.writeFileSync(path.join(params.cwd, 'src', 'c.txt'), 'mismatch-edit\n', 'utf8');
      return {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: 'edited', stderr: '', rawOutput: 'edited'};
    },
  });
  try {
    hC.store.db.exec(`
      CREATE TRIGGER fail_fin_r2f6_c BEFORE UPDATE ON worker_runs
      WHEN NEW.finished_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'injected_r2f6_c');
      END;
    `);
    const started = await hC.service.startBatch({
      conversationId: hC.chat.id,
      request: {
        key: 'r2-f6-foreign-sha',
        workers: [{label: 'wt-mismatch', goal: 'Edit c.txt', workspace: 'worktree', allowedPaths: ['src/c.txt']}],
      },
    });
    const branchName = started.workers[0].branchName!;
    await waitFor(() => hC.service.activeFingerprint() === `wp:||${started.workers[0].id}`);

    // Create a foreign commit directly on refs/heads/<branchName> outside ownedBranchShas
    const treeSha = execFileSync('git', ['rev-parse', `${branchName}^{tree}`], {cwd: hC.repo, encoding: 'utf8'}).trim();
    const parentSha = execFileSync('git', ['rev-parse', branchName], {cwd: hC.repo, encoding: 'utf8'}).trim();
    const foreignSha = execFileSync(
      'git',
      ['commit-tree', treeSha, '-p', parentSha, '-m', 'foreign commit'],
      {cwd: hC.repo, encoding: 'utf8'},
    ).trim();
    execFileSync('git', ['update-ref', `refs/heads/${branchName}`, foreignSha], {cwd: hC.repo});

    await hC.service.cancelWorker({
      conversationId: hC.chat.id,
      workerId: started.workers[0].id,
      reason: 'Cancel with foreign tip',
    });
    hC.store.db.exec('DROP TRIGGER fail_fin_r2f6_c;');
    hC.service.tickRecovery();

    await waitFor(() => hC.events.some((e) => e.title.includes('Skipped worker branch deletion due to SHA mismatch')));
    const tipAfter = execFileSync('git', ['rev-parse', `refs/heads/${branchName}`], {cwd: hC.repo, encoding: 'utf8'}).trim();
    assert.equal(tipAfter, foreignSha);
  } finally {
    hC.cleanup();
  }
});

test('G186 validates idle limits and preserves the exact hash when the caller omits idleTimeoutSeconds', async () => {
  const {normalizeStartWorkersRequest, computeLegacyWorkerBatchHash} = await import('../src/worker-pool-schema.ts');
  const {validateWorkerPoolConfig} = await import('../src/config.ts');
  const normalize = (idleTimeoutSeconds?: number) =>
    normalizeStartWorkersRequest({key: 'example', workers: [{goal: 'test idle', idleTimeoutSeconds}]});
  const omitted = normalize();
  assert.equal(omitted.requestHash, '462aa644112331ce62e5d1531ec47b3f00835aaef243464ff1f4ad23c306463c');
  assert.equal(omitted.workers[0].idleTimeoutSeconds, undefined);
  for (const seconds of [30, 240, 1800]) {
    const explicit = normalize(seconds);
    assert.equal(explicit.workers[0].idleTimeoutSeconds, seconds);
    assert.notEqual(explicit.requestHash, omitted.requestHash);
    assert.equal(computeLegacyWorkerBatchHash(explicit, [900]), null);
    assert.equal(validateWorkerPoolConfig({enabled: true, idleTimeoutSeconds: seconds}).idleTimeoutSeconds, seconds);
  }
  for (const bad of [29, 1801, 100.5, '30', null, NaN, Infinity]) {
    assert.throws(() => normalize(bad as number), {status: 400, code: 'WORKER_REQUEST_INVALID'});
    assert.throws(() => validateWorkerPoolConfig({enabled: true, idleTimeoutSeconds: bad}), /idleTimeoutSeconds/);
  }
  for (const bad of [59, 1801, 75.5, '60', null]) {
    assert.throws(() => validateWorkerPoolConfig({enabled: true, toolIdleTimeoutSeconds: bad}), /toolIdleTimeoutSeconds/);
  }
  for (const seconds of [60, 480, 1800]) {
    const config = validateWorkerPoolConfig({enabled: true, idleTimeoutSeconds: 60, toolIdleTimeoutSeconds: seconds});
    assert.equal(config.toolIdleTimeoutSeconds, seconds);
  }
  assert.throws(() => validateWorkerPoolConfig({enabled: true, idleTimeoutSeconds: 300, toolIdleTimeoutSeconds: 299}),
    /workerPool.toolIdleTimeoutSeconds cannot be less than workerPool.idleTimeoutSeconds/);
});

test('G186 telemetry updates chat and active batches without writes, then preserves Gemini and Codex timeout transcripts', async () => {
  const {materializeAttachment} = await import('../src/attachment-storage.ts');
  const {WorkerStreamTelemetryTracker} = await import('../src/worker-stream-telemetry.ts');
  const launched: WorkerEngineExecInput[] = [];
  const notifications: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const h = createHarness({
    notify: (id, list) => { if (list === false) notifications.push(id); },
    execWorker: async input => {
      launched.push(input);
      await gate;
      const tracker = new WorkerStreamTelemetryTracker(input.engine);
      const gemini = input.engine === 'gemini';
      const events = gemini ? [
        {event: 'init'},
        {event: 'step_update', step_update: {step_type: 'agent_response', step_index: 2, text_delta: 'Gemini partial report'}},
      ] : [
        {type: 'item.completed', item: {type: 'agent_message', text: 'Codex partial report'}},
        {type: 'item.started', item: {id: 'tool', type: 'command_execution'}},
      ];
      for (const event of events) tracker.feedChunk(JSON.stringify(event) + '\n');
      return {
        rawOutput: tracker.extractFinalText(), stdout: '', stderr: '', exitCode: null, exitSignal: null,
        timedOut: true, timeoutKind: gemini ? 'idle' : 'tool_idle', aborted: false,
        telemetry: tracker.snapshot(), activityLog: tracker.formatActivityLog(),
      };
    },
  });
  try {
    Object.assign(h.cfg.workerPool!, {idleTimeoutSeconds: 40, toolIdleTimeoutSeconds: 65});
    const started = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'telemetry', workers: [
        {goal: 'First review', workspace: 'read_only', engine: 'gemini', idleTimeoutSeconds: 30},
        {goal: 'Second review', workspace: 'read_only', engine: 'codex'},
      ]},
    });
    await waitFor(() => launched.length === 2);
    const gemini = launched.find(w => w.engine === 'gemini')!;
    const codex = launched.find(w => w.engine === 'codex')!;
    assert.equal(gemini.idleTimeoutMs, 30000);
    assert.equal(codex.idleTimeoutMs, 40000);
    assert.equal(codex.toolIdleTimeoutMs, 65000);
    const messages = h.store.messages(h.chat.id);
    const updates = () => h.store.db.prepare('SELECT total_changes() AS n').get()!.n;
    const before = updates();
    const tracker = new WorkerStreamTelemetryTracker('codex', codex.onTelemetry);
    tracker.feedChunk('{"type":"turn.started"}\n{"type":"turn.started"}\n');
    tracker.feedChunk('{"type":"item.started","item":{"id":"a","type":"web_search"}}\n');
    assert.deepEqual(notifications, [h.chat.id, h.chat.id]);
    const active = h.service.activeBatches(new Map())[0].workers;
    assert.deepEqual(active.find(w => w.workerId === codex.workerId)?.telemetry, tracker.snapshot());
    assert.equal(active.find(w => w.workerId === gemini.workerId)?.telemetry, null);
    const overlay = h.service.overlayLiveTelemetryOnMessages(messages);
    const card = overlay.find(m => m.workerBatch?.batchId === started.batch.id)!.workerBatch!;
    assert.deepEqual(card.workers.find(w => w.workerId === codex.workerId)?.telemetry, tracker.snapshot());
    assert.ok(!JSON.stringify(messages).includes('"telemetry"'));
    assert.equal(updates(), before);
    release();
    await waitFor(() => !h.service.hasActiveWorkers());
    assert.equal(h.service.overlayLiveTelemetryOnMessages(messages), messages);
    for (const input of launched) {
      const worker = h.service.getWorker(input.workerId, h.chat.id)!;
      assert.equal(worker.status, 'timeout');
      const transcript = fs.readFileSync(materializeAttachment(h.store.attachment(worker.transcriptAttachmentId!)).path, 'utf8');
      assert.match(transcript, /--- TELEMETRY & ACTIVITY LOG ---/);
      if (worker.engine === 'gemini') {
        assert.equal(worker.request.idleTimeoutSeconds, 30);
        assert.match(worker.errorMessage!, /Worker stalled \(no activity for 30s/);
        assert.match(transcript, /agent_response[\s\S]*Gemini partial report/);
      } else {
        assert.match(worker.errorMessage!, /Worker stalled during tool execution \(no activity for 65s/);
        assert.match(transcript, /item.started command_execution[\s\S]*Codex partial report/);
      }
    }
  } finally {
    release();
    await waitFor(() => !h.service.hasActiveWorkers());
    h.cleanup();
  }
});

async function startTelemetryRun(t: TestContext, fail = false) {
  let worker!: WorkerEngineExecInput;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const updates: Array<{id: string; telemetry?: WorkerLiveTelemetry | null}> = [];
  const h = createHarness({
    notifyTelemetry: id => {
      updates.push({id, telemetry: h.service.activeBatches(new Map())[0]?.workers[0]?.telemetry});
    },
    execWorker: async input => {
      worker = input;
      await gate;
      if (fail) throw new Error('Executor failed');
      return {rawOutput: 'done', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: input.signal.aborted};
    },
  });
  t.after(async () => {
    release();
    t.mock.timers.reset();
    await waitFor(() => !h.service.hasActiveWorkers());
    h.cleanup();
  });
  await h.service.startBatch({
    conversationId: h.chat.id,
    request: {key: 'telemetry-burst', workers: [{goal: 'Review', workspace: 'read_only', engine: 'codex'}]},
  });
  await waitFor(() => Boolean(worker));
  const finished = h.service['active'].get(worker.workerId)!.promise;
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: Date.now()});
  let seq = 0;
  const emit = (lastTool: string, openTools = 1, phase: WorkerLiveTelemetry['phase'] = 'tool') => {
    seq++;
    const telemetry = {
      phase, openTools, lastTool, lastActivityAt: new Date().toISOString(),
      toolCalls: 2, steps: seq, activitySeq: seq, tokens: seq * 10,
    };
    worker.onTelemetry!(telemetry);
    return {id: h.chat.id, telemetry};
  };
  const cancel = () => h.service.cancelWorker({conversationId: h.chat.id, workerId: worker.workerId});
  const status = () => h.service.getWorker(worker.workerId, h.chat.id)?.status;
  return {emit, updates, release, finished, cancel, status};
}

test('WorkerPoolService notifies tool changes immediately and flushes the latest burst update once', async t => {
  const {emit, updates, release, finished, status} = await startTelemetryRun(t);
  const read = emit('read_file');
  t.mock.timers.tick(100);
  emit('read_file');
  t.mock.timers.tick(1400);
  const run = emit('run_command');
  assert.deepEqual(updates, [read, run]);

  t.mock.timers.tick(100);
  emit('run_command');
  t.mock.timers.tick(350);
  const latest = emit('run_command');
  // The tool change cancelled the pending read notification and started a new window.
  t.mock.timers.tick(2049);
  assert.deepEqual(updates, [read, run]);
  t.mock.timers.tick(1);
  assert.deepEqual(updates, [read, run, latest]);

  t.mock.timers.tick(100);
  emit('run_command');
  const parallel = emit('run_command', 2);
  const closed = emit('run_command', 0, 'thinking');
  const response = emit('run_command', 0, 'responding');
  assert.deepEqual(updates, [read, run, latest, parallel, closed, response]);
  t.mock.timers.tick(2500);
  const next = emit('run_command', 0, 'responding');
  emit('run_command', 0, 'responding');
  release();
  await finished;
  assert.equal(status(), 'completed');
  emit('read_file');
  t.mock.timers.tick(5000);
  assert.deepEqual(updates, [read, run, latest, parallel, closed, response, next]);
});

for (const [outcome, reason] of [['cancelled', 'cancellation'], ['failed', 'executor failure']] as const) {
  test('WorkerPoolService clears pending telemetry on ' + reason, async t => {
    const {emit, updates, release, finished, cancel, status} = await startTelemetryRun(t, outcome === 'failed');
    const first = emit('read_file');
    t.mock.timers.tick(100);
    emit('read_file');
    const cancelling = outcome === 'cancelled' ? cancel() : undefined;
    if (cancelling) {
      // Cancellation can precede executor settlement by several seconds.
      emit('run_command');
      t.mock.timers.tick(2500);
      assert.deepEqual(updates, [first]);
    }
    release();
    await finished;
    await cancelling;
    assert.equal(status(), outcome);
    t.mock.timers.tick(5000);
    assert.deepEqual(updates, [first]);
  });
}

test('tool-only telemetry uses the dedicated notifier and appears only in the activity section', async () => {
  const {materializeAttachment} = await import('../src/attachment-storage.ts');
  const {WorkerStreamTelemetryTracker} = await import('../src/worker-stream-telemetry.ts');
  const notifications: string[] = [];
  const updates: string[] = [];
  const h = createHarness({
    notify: (id, list) => { if (!list) notifications.push(id); },
    notifyTelemetry: id => updates.push(id),
    execWorker: async input => {
      const tracker = new WorkerStreamTelemetryTracker(input.engine, input.onTelemetry);
      tracker.feedChunk('{"type":"item.started","item":{"type":"command_execution","id":"a"}}\n');
      return {
        rawOutput: tracker.extractFinalText(), stdout: tracker.diagnosticOutput(), stderr: '', streaming: tracker.isStreaming(),
        telemetry: tracker.snapshot(), activityLog: tracker.formatActivityLog(),
        timedOut: true, timeoutKind: 'tool_idle', aborted: false, exitCode: null, exitSignal: null,
      };
    },
  });
  try {
    const started = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'tool-only', workers: [{goal: 'Review', workspace: 'read_only', engine: 'codex'}]},
    });
    await waitFor(() => !h.service.hasActiveWorkers());
    assert.deepEqual(updates, [h.chat.id]);
    assert.deepEqual(notifications, []);
    const worker = h.service.getWorker(started.workers[0].id, h.chat.id)!;
    assert.equal(worker.summary, '');
    const transcript = fs.readFileSync(materializeAttachment(h.store.attachment(worker.transcriptAttachmentId!)).path, 'utf8');
    assert.match(transcript, /--- TELEMETRY & ACTIVITY LOG ---[\s\S]*item.started command_execution/);
    assert.match(transcript, /--- WORKER OUTPUT ---\n\(empty\)$/);
  } finally { h.cleanup(); }
});

test('G186 clamps inactivity to wall time, floors tool idle, and retains legacy timeout wording', async () => {
  const deadlines: number[][] = [];
  const h = createHarness({execWorker: async input => {
    deadlines.push([input.idleTimeoutMs!, input.toolIdleTimeoutMs!]);
    return {rawOutput: '', stdout: '', stderr: '', exitCode: null, exitSignal: null, timedOut: true, aborted: false};
  }});
  try {
    const started = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'deadlines', workers: [
        {goal: 'Review defaults', workspace: 'read_only', timeoutSeconds: 900},
        {goal: 'Review clamping', workspace: 'read_only', timeoutSeconds: 60},
        {goal: 'Review tool floor', workspace: 'read_only', idleTimeoutSeconds: 600, timeoutSeconds: 900},
      ]},
    });
    await waitFor(() => !h.service.hasActiveWorkers());
    assert.deepEqual(deadlines.sort((a, b) => a[0] - b[0]), [[60000, 60000], [240000, 480000], [600000, 600000]]);
    assert.equal(h.service.getWorker(started.workers[1].id, h.chat.id)?.errorMessage, 'Worker timed out after 60s.');
  } finally { h.cleanup(); }
});

test('G186 explicit short test timeout caps both idle timers', async () => {
  const deadlines: number[][] = [];
  const h = createHarness({timeoutMs: 125, execWorker: async input => {
    deadlines.push([input.timeoutMs, input.idleTimeoutMs!, input.toolIdleTimeoutMs!]);
    return {rawOutput: 'done', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
  }});
  try {
    await h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'short-timeout', workers: [{goal: 'Review', workspace: 'read_only'}]},
    });
    await waitFor(() => !h.service.hasActiveWorkers());
    assert.deepEqual(deadlines, [[125, 125, 125]]);
  } finally { h.cleanup(); }
});

test('G180 context selection, request identity and safe report extraction', async () => {
  const {normalizeWorkerContext, containsSensitiveText, checkContextPath} = await import('../src/worker-context-input.ts');
  const {normalizeStartWorkersRequest, parseWorkerReport, installWorkerPoolSchema} = await import('../src/worker-pool-schema.ts');
  const {validateWorkerPoolConfig} = await import('../src/config.ts');
  assert.equal(validateWorkerPoolConfig({enabled: true}).useEphemeralScratch, true);
  assert.throws(() => validateWorkerPoolConfig({enabled: true, useEphemeralScratch: 'false'}));
  const hash = (extra: object) => normalizeStartWorkersRequest({key: 'wave', workers: [{goal: 'Review files', ...extra}]}).requestHash;
  assert.equal(hash({skills: []}), hash({}));
  assert.notEqual(hash({kbRefs: ['one.md']}), hash({}));
  assert.notEqual(hash({skills: ['a']}), hash({skills: ['b']}));
  for (const bad of ['../oops.md', '/a.md', 'a:note.md', 'a\\b.md', 'dir/CON.md', 'NUL.md', 'dir//b.md',
    'dir/./b.md', 'bad.txt', 'ok.md ', 'a.md:alt', '.env.md', 'dir/COM1.md']) {
    assert.throws(() => normalizeWorkerContext({kbRefs: [bad]}));
  }
  for (const bad of ['.env', '.ENv.local', 'auth.json', '.credentials.json', 'Options.xml', 'BASE.xml',
    'CryptoKeys.xml', 'a.pem', 'b.KEY', 'id_rsa.pub', 'id_ed25519']) assert.throws(() => checkContextPath('scripts/' + bad));
  const sample = 'a1B2'.repeat(6);
  for (const bad of ['AK' + 'IA' + 'X'.repeat(16), 'BEGIN ' + 'PRIVATE KEY', 'BEGIN RSA2 ' + 'PRIVATE KEY',
    'Signature=' + sample, 'apikey="' + sample + '"', 'gh' + 'p_' + sample, 's' + 'k-' + sample, 'AI' + 'za' + sample,
    'Authorization: Bearer ' + sample, ...['secret','token','password','api_key','private_key'].map(k => k + ': ' + sample)])
    assert.equal(containsSensitiveText(bad), true);
  for (const clean of ['sk-', 'ghp_', 'AIza', 'sk-SK', 'SK-1234', 'Bearer <token>', 'password: required',
    'token: [REDACTED]', 'secret: <env_var>', 'private_key: ${PRIVATE_KEY_VALUE}', 'password: placeholder',
    'api_key = os.environ["K"]', 'api_key = os.environ.get("PROVIDER_KEY")', 'token: process.env.SERVICE_TOKEN',
    'never log Signature= or apikey=', 'Signature=\nDocumentation follows'])
    assert.equal(containsSensitiveText(clean), false, clean);
  assert.throws(() => normalizeWorkerContext({skills: Array.from({length: 9}, (_, i) => 'skill-' + i)}));
  assert.throws(() => normalizeWorkerContext({kbRefs: Array.from({length: 6}, (_, i) => i + '.md')}));
  assert.throws(() => normalizeWorkerContext({kbRefs: []}));
  assert.deepEqual(parseWorkerReport('Legacy'), {summary: 'Legacy', learnedPitfalls: [], transcript: 'Legacy'});
  const parsed = parseWorkerReport(['Summary', '## Learned Pitfalls', '- token=' + 'X'.repeat(18),
    '- /home/example/file', '- One', '- Two', '- ' + 'x'.repeat(300), '- Four'].join('\n'));
  assert.equal(parsed.summary, 'Summary');
  assert.deepEqual(parsed.learnedPitfalls, ['One', 'Two', 'x'.repeat(240)]);
  assert.doesNotMatch(parsed.transcript, /Four|token=|\/home\//);
  const followup = parseWorkerReport(['Done', '## Learned Pitfalls', '- Note', '- token=' + sample,
    '## Verification', '- Passed', '# Details', 'More'].join('\r\n'));
  assert.deepEqual(followup.learnedPitfalls, ['Note']);
  assert.match(followup.summary, /Done[\s\S]*## Verification\r?\n- Passed\r?\n# Details\r?\nMore/);
  assert.doesNotMatch(followup.summary, /Learned Pitfalls|token=/);
  assert.match(followup.transcript, /## Learned Pitfalls\n- Note\n## Verification\r?\n- Passed\r?\n# Details\r?\nMore/);
  assert.doesNotMatch(followup.transcript, /token=/);
  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    installWorkerPoolSchema(db);
    db.exec('ALTER TABLE worker_runs DROP COLUMN learned_pitfalls_json');
    installWorkerPoolSchema(db);
    installWorkerPoolSchema(db);
    assert.equal(db.prepare("SELECT dflt_value FROM pragma_table_info('worker_runs') WHERE name = 'learned_pitfalls_json'").get()?.dflt_value, "'[]'");
  } finally { db.close(); }
});

test('G180 worker service delivers only explicit context and rejects selections outside the KB', async () => {
  const {randomUUID} = await import('node:crypto');
  const {makeChildContext} = await import('./fixtures/child-context.ts');
  const identity = {project: randomUUID(), entityId: randomUUID()};
  const seen: string[] = [];
  const h = createHarness({identity, execWorker: async input => {
    seen.push(input.prompt);
    return {rawOutput: 'Checked', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
  }});
  try {
    makeChildContext(h.cfg, h.repo, identity.project, identity.entityId, 'Lead');
    const start = (file: string, shared = false) => h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'context', workers: [{goal: 'Read selected notes', engine: 'codex', workspace: 'read_only',
        skills: ['sample'], kbRefs: shared ? [file, '@shared/guide/card.md'] : [file]}]},
    });
    await assert.rejects(() => start('missing.md'), /context rejected/);
    await assert.rejects(() => start('@shared/guide/card.md'), {status: 400, code: 'INVALID_WORKER_CONTEXT'});
    (await import('./fixtures/child-context.ts')).addSharedCard(h.cfg);
    assert.equal(seen.length, 0);
    const started = await start('selected.md', true);
    await waitFor(() => h.service.getBatch(started.batch.id)?.status === 'completed');
    assert.equal(seen.length, 1);
    assert.match(seen[0], /SHARED_CONTENT/);
    assert.match(seen[0], /VISIBLE_RULE[\s\S]*CODEX_RULE[\s\S]*KB_CONTENT[\s\S]*SKILL_CONTENT/);
    assert.doesNotMatch(seen[0], /LOCAL_RULE|HIDDEN_SKILL|HIDDEN_INDEX|CohaveroSkills/);
    await assert.rejects(() => start('other.md'), (e: any) => e.status === 409);
  } finally { h.cleanup(); }
});

test('G180 auto workers preflight each allowed engine before consuming a key and persist the selected context', async () => {
  const {randomUUID} = await import('node:crypto');
  const {makeChildContext} = await import('./fixtures/child-context.ts');
  const {createSkill} = await import('../src/harness-v2/storage.ts');
  const identity = {project: randomUUID(), entityId: randomUUID()};
  const seen: string[] = [];
  const h = createHarness({identity, execWorker: async input => {
    seen.push(input.engine);
    assert.match(input.prompt, /target material/);
    return {rawOutput: 'Checked', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
  }});
  try {
    makeChildContext(h.cfg, h.repo, identity.project, identity.entityId, 'Lead');
    const root = path.join(h.cfg.projects, 'Sample', '.cohavero');
    createSkill(root, 'project', {name: 'unlisted', description: 'Other engine', engines: ['claude'], body: 'unused'});
    createSkill(root, 'project', {name: 'unsafe', description: 'Unsafe', body: 'token=' + 'a1B2'.repeat(6)});
    const linked = createSkill(root, 'project', {name: 'linked', description: 'Link', body: 'linked'});
    fs.symlinkSync(h.repo, path.join(linked.skillDir, 'references'), process.platform === 'win32' ? 'junction' : 'dir');
    createSkill(root, 'project', {name: 'target', description: 'Target', engines: ['gemini'], body: 'target material'});
    const start = (name: string, profile = 'auto') => h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'auto-context', workers: [{goal: 'Review', profile, skills: [name], kbRefs: ['selected.md'], workspace: 'read_only'}]},
    });
    for (const name of ['missing','unlisted','unsafe','linked']) {
      await assert.rejects(() => start(name), (e: any) => e.code === 'INVALID_WORKER_CONTEXT');
    }
    await assert.rejects(() => start('target', '.codex-primary'), (e: any) => e.code === 'INVALID_WORKER_CONTEXT');
    assert.equal(h.service.listBatchesForConversation(h.chat.id).length, 0);
    assert.equal(seen.length, 0);
    const started = await start('target');
    await waitFor(() => !h.service.hasActiveWorkers());
    const row = h.service.getWorker(started.workers[0].id, h.chat.id)!;
    assert.deepEqual(row.request.skills, ['target']);
    assert.deepEqual(row.request.kbRefs, ['selected.md']);
    assert.equal(row.request.engine, 'auto');
    assert.deepEqual(seen, ['gemini']);
    assert.equal(row.status, 'completed');
    assert.equal((await start('target')).duplicate, true);
  } finally { h.cleanup(); }
});

test('G180 queued workers revalidate selected material after admission without exposing rejected text', async () => {
  const {randomUUID} = await import('node:crypto');
  const {makeChildContext} = await import('./fixtures/child-context.ts');
  const identity = {project: randomUUID(), entityId: randomUUID()};
  const seen: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const h = createHarness({identity, execWorker: async input => {
    seen.push(input.label);
    await gate;
    return {rawOutput: 'Checked', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
  }});
  try {
    makeChildContext(h.cfg, h.repo, identity.project, identity.entityId, 'Lead');
    h.cfg.workerPool!.maxConcurrentGlobal = 1;
    const batch = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {key: 'check-again', workers: [
        {label: 'first', goal: 'Wait', workspace: 'read_only'},
        {label: 'second', goal: 'Review', workspace: 'read_only', skills: ['sample'], kbRefs: ['selected.md']},
      ]},
    });
    const queued = batch.workers.find(w => w.label === 'second')!;
    assert.equal(queued.status, 'queued');
    const material = 'a1B2'.repeat(6);
    fs.writeFileSync(path.join(h.cfg.projects, 'Sample', 'KB', 'selected.md'), 'token=' + material);
    release();
    await waitFor(() => h.service.getWorker(queued.id)?.status === 'failed');
    assert.deepEqual(seen, ['first']);
    const failed = h.service.getWorker(queued.id)!;
    assert.match(failed.errorMessage!, /potential secret/);
    assert.ok(!JSON.stringify(failed).includes(material));
  } finally { release(); h.cleanup(); }
});

test('WSL admission rejects the entire batch before reservation and confines auto selection and context to Codex', async () => {
  const {makeChildContext} = await import('./fixtures/child-context.ts');
  const {createSkill} = await import('../src/harness-v2/storage.ts');
  const identity = {project: crypto.randomUUID(), entityId: crypto.randomUUID()};
  const seen: string[] = [];
  const checks: number[] = [];
  const h = createHarness({identity, platform: 'win32',
    execWorker: async input => {
      seen.push(input.engine + '/' + input.wslDistro);
      fs.writeFileSync(path.join(input.cwd, 'src', 'a.txt'), 'changed');
      return {rawOutput: 'Done', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
    },
    verifyRunner: async params => {
      assert.equal(params.wslDistro, 'ci');
      assert.ok(params.workerId);
      checks.push(params.timeoutMs!);
      return {command: params.command, stdout: '', stderr: '', exitCode: 0, exitSignal: null,
        timedOut: false, aborted: false, durationMs: 1};
    },
  });
  try {
    makeChildContext(h.cfg, h.repo, identity.project, identity.entityId, 'Lead');
    createSkill(path.join(h.cfg.projects, 'Sample', '.cohavero'), 'project',
      {name: 'alternate-dev', description: 'Other engine', engines: ['gemini'], body: 'other'});
    const pool = h.cfg.workerPool!;
    pool.allowedWslDistros = ['dev', 'ci'];
    pool.profiles!['.gemini-primary'].weight = 100;
    const valid = {goal: 'Build', allowedPaths: ['src/a.txt'], verifyCommand: 'make', wslDistro: 'ci', timeoutSeconds: 600};
    const start = (patch: object, key = 'wsl-auto', distro = 'dev') => h.service.startBatch({
      conversationId: h.chat.id, request: {key, wslDistro: distro, workers: [{...valid, ...patch}]},
    });
    for (const patch of [{engine: 'gemini'}, {engine: 'claude'}, {profile: '.gemini-primary'}, {wslDistro: 'other'}]) {
      await assert.rejects(start(patch), {status: 400});
    }
    await assert.rejects(start({}, 'wsl-auto', 'other'), {status: 400});
    await assert.rejects(start({skills: ['alternate-dev']}), {code: 'INVALID_WORKER_CONTEXT'});
    await assert.rejects(h.service.startBatch({conversationId: h.chat.id, request: {
      key: 'wsl-auto', workers: [valid, {...valid, wslDistro: 'other'}],
    }}), {status: 400});
    assert.equal(h.service.listBatchesForConversation(h.chat.id).length, 0);
    assert.deepEqual(seen, []);
    const batch = await start({verifyTimeoutSeconds: 80});
    await waitFor(() => !h.service.hasActiveWorkers());
    const row = h.service.getWorker(batch.workers[0].id, h.chat.id)!;
    assert.equal(row.status, 'completed', row.errorMessage ?? '');
    assert.equal(row.request.wslDistro, 'ci');
    assert.equal(row.request.verifyTimeoutSeconds, 80);
    assert.equal((await start({verifyTimeoutSeconds: 80})).duplicate, true);
    await assert.rejects(start({verifyTimeoutSeconds: 81}), {status: 409});
    await start({}, 'default-timeout');
    await waitFor(() => !h.service.hasActiveWorkers());
    await start({verifyTimeoutSeconds: 900, timeoutSeconds: 60}, 'cap-timeout');
    await waitFor(() => !h.service.hasActiveWorkers());
    assert.deepEqual(checks, [80_000, 300_000, 60_000]);
    assert.deepEqual(seen, ['codex/ci', 'codex/ci', 'codex/ci']);
  } finally { h.cleanup(); }
});

test('WSL cannot reserve a key on a non-Windows host', async () => {
  const h = createHarness({platform: 'linux', execWorker: async () => { throw Error('unexpected launch'); }});
  try {
    h.cfg.workerPool!.allowedWslDistros = ['test'];
    await assert.rejects(h.service.startBatch({conversationId: h.chat.id, request: {
      key: 'unsupported', wslDistro: 'test', workers: [{goal: 'Inspect', workspace: 'read_only'}],
    }}), {status: 400});
    assert.equal(h.service.listBatchesForConversation(h.chat.id).length, 0);
  } finally { h.cleanup(); }
});

test('Worktree link validation preserves old batch hashes and enforces host policy before admission', async () => {
  const {validateWorkerPoolConfig} = await import('../src/config.ts');
  const {normalizeStartWorkersRequest, assertLinksAllowed} = await import('../src/worker-pool-schema.ts');
  const item = {label: 'build', goal: 'check code', allowedPaths: ['src/**']};
  const normalize = (links?: string[], override?: string[]) => normalizeStartWorkersRequest({
    key: 'baseline', linkIgnoredDirs: links, workers: [{...item, linkIgnoredDirs: override}],
  }, 600);
  assert.deepEqual(validateWorkerPoolConfig({enabled: false}).allowedWorktreeLinkDirs, []);
  for (const bad of [null, 'deps', ['.git'], ['.HG'], ['.svn'], ['.env'], ['.ssh'], ['.cohavero'],
      ['..'], ['a/b'], ['a\\b'], ['a.'], ['com1.txt'], ['x', 'X'], ['a'.repeat(65)], Array.from({length: 9}, (_, i) => String(i))]) {
    assert.throws(() => validateWorkerPoolConfig({enabled: false, allowedWorktreeLinkDirs: bad}));
    assert.throws(() => normalize(bad as any), {status: 400, code: 'WORKER_REQUEST_INVALID'});
  }
  assertLinksAllowed(['DEP'], ['dep'], 'win32');
  assert.throws(() => assertLinksAllowed(['DEP'], ['dep'], 'linux'));
  assert.equal(normalize().requestHash, 'b909c36de950f7896d13b86c36ab17b21ccf224296d716187bc19c5c795c97fd');
  // Explicit linkIgnoredDirs: [] disables inherited defaults and must stay distinct from omission.
  assert.notEqual(normalize(['deps'], []).requestHash, normalize().requestHash);
  assert.equal(normalize(['deps'], []).requestHash, normalize(undefined, []).requestHash);
  assert.equal(normalize(['deps']).requestHash, normalize(undefined, ['deps']).requestHash);
  assert.notEqual(normalize(['deps']).requestHash, normalize().requestHash);
  const h = createHarness({execWorker: async () => { throw Error('unexpected launch'); }});
  try {
    for (const override of [{}, {workspace: 'read_only'}, {wslDistro: 'dev'}]) {
      await assert.rejects(() => h.service.startBatch({conversationId: h.chat.id,
        request: {key: 'invalid-link', linkIgnoredDirs: ['deps'], workers: [{...item, ...override} as any]}}),
        {status: 400, code: 'WORKER_REQUEST_INVALID'});
    }
    assert.equal(h.store.db.prepare('SELECT * FROM worker_batches').all().length, 0);
  } finally { h.cleanup(); }
});

test('Dependency links reject tracked, visible and redirected sources and detach only directory entries', async t => {
  const {attachWorktreeIgnoredDirLinks: attach, detachWorktreeIgnoredDirLinks: detach, verifyWorktreeIgnoredDirLinks: verify}
    = await import('../src/worker-pool-links.ts');
  const scratchRoot = makeTempDir('link-test-');
  t.after(() => fs.rmSync(scratchRoot, {recursive: true, force: true}));
  const repoRoot = initTempGitRepo(scratchRoot);
  const worktreePath = path.join(scratchRoot, 'wt');
  fs.mkdirSync(worktreePath);
  const deps = path.join(repoRoot, 'deps');
  fs.mkdirSync(deps);
  fs.mkdirSync(path.join(repoRoot, 'visible'));
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(deps, path.join(repoRoot, 'alias'), kind);
  fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'src/\ndeps/\nalias/\n');
  const run = (...dirs: string[]) => attach({scratchRoot, repoRoot, worktreePath, dirs});
  for (const name of ['src', 'visible', 'alias', 'missing']) {
    await assert.rejects(run('deps', name));
    assert.equal(fs.existsSync(path.join(worktreePath, 'deps')), false);
  }
  const link = path.join(worktreePath, 'deps');
  const receipt = await run('deps');
  assert.ok(verify(receipt).ok);
  fs.unlinkSync(link);
  fs.symlinkSync(path.join(repoRoot, 'src'), link, kind);
  assert.deepEqual(verify(receipt), {ok: false, tampered: ['deps']});
  detach(scratchRoot);
  assert.equal(fs.existsSync(link), false);
  assert.equal(fs.readFileSync(path.join(repoRoot, 'src/a.txt'), 'utf8'), 'init-a\n');
  const second = await run('deps');
  fs.unlinkSync(link);
  fs.mkdirSync(link);
  assert.equal(verify(second).ok, false);
  detach(second);
  assert.ok(fs.statSync(link).isDirectory());
  const outside = path.join(repoRoot, 'alias');
  fs.writeFileSync(path.join(scratchRoot, 'worktree-links.json'), JSON.stringify({...second, worktreePath: repoRoot, links: [{relPath: 'alias'}]}));
  assert.throws(() => detach(scratchRoot));
  assert.ok(fs.lstatSync(outside).isSymbolicLink());
});

test('Linked dependency lifecycle covers completion, verification failure, tampering, cancellation and restart', async () => {
  const {attachWorktreeIgnoredDirLinks} = await import('../src/worker-pool-links.ts');
  let cancelReady = false;
  const verified = new Set<string>();
  const detached: boolean[] = [];
  const deps = 'node_modules';
  const env = buildIsolatedWorkerEnv({engine: 'codex', tempDir: 'temp', profilePath: 'profile', linkIgnoredDirs: [deps]});
  assert.equal(env.npm_config_offline, 'true');
  assert.equal(env.NPM_CONFIG_AUDIT, 'false');
  const h = createHarness({
    execWorker: async input => {
      const entry = path.join(input.cwd, deps);
      assert.match(input.prompt, /Linked dependencies are read-only/);
      assert.equal(fs.lstatSync(entry).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(path.join(entry, 'marker'), 'utf8'), 'intact');
      if (input.label === 'cancel') {
        cancelReady = true;
        await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), {once: true}));
      } else if (input.label === 'tamper') fs.unlinkSync(entry);
      else fs.writeFileSync(path.join(input.cwd, 'src/a.txt'), 'updated');
      return {rawOutput: 'done', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: input.signal.aborted};
    },
    verifyRunner: async ({cwd, command, env}) => {
      assert.equal(env?.npm_config_offline, 'true');
      assert.equal(env?.NPM_CONFIG_AUDIT, 'false');
      assert.ok(fs.lstatSync(path.join(cwd, deps)).isSymbolicLink());
      verified.add(command);
      if (command === 'swap') fs.unlinkSync(path.join(cwd, deps));
      return {command, exitCode: command === 'fail' ? 1 : 0, exitSignal: null,
        timedOut: false, aborted: false, durationMs: 1, stdout: '', stderr: ''};
    },
    removeWorktree: async params => {
      if (params.worktreePath) detached.push(!fs.existsSync(path.join(params.worktreePath, deps)) &&
        !fs.existsSync(path.join(path.dirname(params.worktreePath), 'worktree-links.json')));
      return removeWorkerWorktree(params);
    },
  });
  try {
    h.cfg.workerPool!.allowedWorktreeLinkDirs = [deps];
    fs.writeFileSync(path.join(h.repo, '.gitignore'), deps + '/\n');
    fs.mkdirSync(path.join(h.repo, deps));
    const marker = path.join(h.repo, deps, 'marker');
    fs.writeFileSync(marker, 'intact');
    const labels = ['pass', 'fail', 'tamper', 'swap', 'cancel'];
    const started = await h.service.startBatch({conversationId: h.chat.id, request: {
      key: 'deps-cycle', linkIgnoredDirs: [deps], workers: labels.map(label => ({
        label, goal: 'Check worktree', allowedPaths: ['src/a.txt'], verifyCommand: label,
      })),
    }});
    const id = (label: string) => started.workers.find(w => w.label === label)!.id;
    await waitFor(() => cancelReady || !h.service.hasActiveWorkers(), 30_000);
    assert.ok(cancelReady, JSON.stringify(h.service.listWorkersForBatch(started.batch.id).map(w => w.errorMessage)));
    await h.service.cancelWorker({conversationId: h.chat.id, workerId: id('cancel')});
    await waitFor(() => !h.service.hasActiveWorkers(), 30_000);
    const runs = labels.map(label => h.service.getWorker(id(label))!);
    assert.deepEqual(runs.map(w => w.status), ['completed', 'verify_failed', 'scope_violation', 'scope_violation', 'cancelled'],
      JSON.stringify(runs.map(w => [w.status, w.errorMessage])));
    assert.deepEqual(verified, new Set(['pass', 'fail', 'swap']));
    assert.deepEqual(detached, labels.map(() => true));
    assert.deepEqual(runs[0].changedFiles, ['src/a.txt']);
    assert.deepEqual(runs[0].request.linkIgnoredDirs, [deps]);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'intact');

    const scratchRoot = path.join(resolveWorkerPoolScratchBase(h.cfg), 'old', 'crash');
    const worktreePath = path.join(scratchRoot, 'wt');
    fs.mkdirSync(scratchRoot, {recursive: true});
    execFileSync('git', ['worktree', 'add', '--detach', worktreePath, 'HEAD'], {cwd: h.repo, stdio: 'ignore'});
    await attachWorktreeIgnoredDirLinks({repoRoot: h.repo, scratchRoot, worktreePath, dirs: [deps]});
    h.store.db.prepare("UPDATE worker_runs SET status='running', worktree_path=? WHERE id=?").run(worktreePath, runs[0].id);
    h.service.reconcileStaleOnStartup();
    assert.equal(fs.existsSync(path.join(scratchRoot, 'worktree-links.json')), false);
    assert.equal(fs.existsSync(worktreePath), false);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'intact');
  } finally { h.cleanup(); }
});
