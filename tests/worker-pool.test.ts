import test from 'node:test';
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
import {SidecarAuditService} from '../src/sidecar-audit.ts';
import {
  selectWorkerTarget,
  validateWorkerPoolRequestEligibility,
} from '../src/worker-pool-scheduler.ts';
import {
  buildAgyWorktreeSettings,
  buildIsolatedWorkerEnv,
  resolveWorkerPoolScratchBase,
  type WorkerEngineExecutor,
} from '../src/worker-pool-exec.ts';
import {matchesAllowedPaths} from '../src/worker-pool-git.ts';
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
  execWorker: WorkerEngineExecutor;
  cfgOverride?: Partial<Config>;
  hasPendingRequests?: (cid: string) => boolean;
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
    notify: () => {},
    event: (_id, type, title, value) => {
      events.push({type, title, value});
    },
    triggerPump: () => {
      pumped++;
    },
    execWorker: options.execWorker,
  });

  ownerTasks.disposition.setRuntimeGuards({
    isProjectStopped: (c) => Boolean(ownerStops.project(c.project || `personal:${c.id}`)?.stopped),
    continuationStopRevision: () => null,
    isHandoverFrozen: () => false,
    isConversationBusy: () => false,
    hasPendingRequests: options.hasPendingRequests ?? (() => false),
    hasActiveAudits: (cid, tid) => service.hasActiveForConversation(cid, tid),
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
      return {rawOutput: 'Analyzed repository without writes', stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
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
    assert.equal(ro.branchName, null);

    assert.equal(fs.readFileSync(path.join(h.repo, 'src', 'a.txt'), 'utf8').trim(), 'init-a');
    assert.equal(fs.readFileSync(path.join(h.repo, 'src', 'secret.txt'), 'utf8').trim(), 'do-not-touch');
    assert.equal(seenCwds.size, 4);

    const wakeMsgs = h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume');
    assert.equal(wakeMsgs.length, 1);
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
