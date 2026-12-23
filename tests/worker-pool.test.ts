import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {readConfig, type Config} from '../src/config.ts';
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
import {SYSTEM_SENDER_WORKERS, resolveMessageOriginCode} from '../src/system-facts.ts';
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

function makeTestConfig(root: string, repo: string): Config {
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
    powershell: process.platform === 'win32' ? 'pwsh' : 'pwsh',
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
  for (const d of [cfg.runtime, path.dirname(cfg.databasePath!), cfg.attachmentsPath!, cfg.logsPath!, cfg.work, cfg.cache, cfg.projects]) {
    fs.mkdirSync(d, {recursive: true});
  }
  return cfg;
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, stepMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createHarness(options: {execWorker: WorkerEngineExecutor; cfgOverride?: Partial<Config>}) {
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
  store.patchMessage(ownerMsgId, {status: 'accepted'});
  ownerTasks.bind(chat.id, ownerMsgId);
  const boundChat = store.get(chat.id);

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
    notify: () => {},
    event: (_id, type, title, value) => {
      events.push({type, title, value});
    },
    triggerPump: () => {
      pumped++;
    },
    execWorker: options.execWorker,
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
    service,
    events,
    getPumped: () => pumped,
    cleanup,
  };
}

test('scheduler enforces strict allowlist, disallowedProfiles, weighted least-loaded distribution, and quota blocks', () => {
  const root = makeTempDir('cohavero-wp-sched-');
  try {
    const repo = initTempGitRepo(root);
    const cfg = makeTestConfig(root, repo);
    const allProfs = makeTestProfiles(root);

    // 1. Disallowed profile is rejected fail-closed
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

    // 2. Unlisted profile is rejected fail-closed
    const unlisted = validateWorkerPoolRequestEligibility({
      cfg,
      allProfiles: allProfs,
      requestedEngine: 'auto',
      requestedProfile: '.codex-unlisted',
    });
    assert.equal(unlisted.ok, false);
    if (!unlisted.ok) assert.equal(unlisted.status, 403);

    // 3. Weighted least-loaded allocation across 10 workers (weights 50, 30, 20; maxConcurrent 6, 3, 3)
    const activeByProfile = new Map<string, number>();
    const chosen: string[] = [];
    for (let i = 0; i < 10; i++) {
      const outcome = selectWorkerTarget({
        cfg,
        allProfiles: allProfs,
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

    // Never chooses disallowed or unlisted profiles
    assert.equal(chosen.includes('.codex-free-1'), false);
    assert.equal(chosen.includes('.codex-unlisted'), false);
    // Exact weighted distribution for 10 workers with weights 50/30/20:
    // 1: primary(50/1=50), 2: gemini(30/1=30), 3: primary(50/2=25), 4: secondary(20/1=20),
    // 5: primary(50/3=16.67), 6: gemini(30/2=15), 7: primary(50/4=12.5),
    // 8: secondary(20/2=10) or gemini(30/3=10) -> both 10, gemini has higher weight 30 -> gemini,
    // 9: primary(50/5=10) or secondary(20/2=10) -> primary (weight 50), 10: secondary(20/2=10)
    assert.equal(activeByProfile.get('.codex-primary'), 5);
    assert.equal(activeByProfile.get('.gemini-primary'), 3);
    assert.equal(activeByProfile.get('.codex-secondary'), 2);

    // 4. Global concurrency cap returns busy
    const atGlobalCap = selectWorkerTarget({
      cfg,
      allProfiles: allProfs,
      activeByProfile,
      activeGlobalCount: 12,
      requestedEngine: 'auto',
      requestedProfile: 'auto',
      requestedModel: '',
      requestedEffort: '',
    });
    assert.equal(atGlobalCap.kind, 'busy');

    // 5. Quota-exhausted primary automatically falls over to secondary for codex-only request
    const fakeCapacity = {
      account: (p: Profile) =>
        p.id === '.codex-primary'
          ? {state: 'exhausted', remaining: 0, blockedUntil: Date.now() + 60_000, ordinaryUsageAllowed: true}
          : {state: 'available', remaining: 85, blockedUntil: 0, ordinaryUsageAllowed: true},
    } as unknown as Capacity;

    const failover = selectWorkerTarget({
      cfg,
      allProfiles: allProfs,
      capacity: fakeCapacity,
      activeByProfile: new Map(),
      activeGlobalCount: 0,
      requestedEngine: 'codex',
      requestedProfile: 'auto',
      requestedModel: '',
      requestedEffort: '',
    });
    assert.equal(failover.kind, 'selected');
    if (failover.kind === 'selected') {
      assert.equal(failover.target.profileId, '.codex-secondary');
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

test('allowedPaths matcher enforces repository-relative globs and blocks traversal', () => {
  assert.equal(matchesAllowedPaths('src/a.txt', ['src/a.txt']), true);
  assert.equal(matchesAllowedPaths('src/b.txt', ['src/a.txt']), false);
  assert.equal(matchesAllowedPaths('src/nested/deep/file.ts', ['src/**']), true);
  assert.equal(matchesAllowedPaths('src/nested/deep/file.ts', ['src/*']), false);
  assert.equal(matchesAllowedPaths('src/file.ts', ['src/*.ts']), true);
  assert.equal(matchesAllowedPaths('../outside.txt', ['**']), false);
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
      // read-only worker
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
          {
            label: 'good-worker',
            goal: 'Update src/a.txt',
            workspace: 'worktree',
            allowedPaths: ['src/a.txt'],
            verifyCommand: passVerifyCmd,
          },
          {
            label: 'scope-violator',
            goal: 'Update only src/b.txt',
            workspace: 'worktree',
            allowedPaths: ['src/b.txt'],
            verifyCommand: passVerifyCmd,
          },
          {
            label: 'verify-failer',
            goal: 'Update src/c.txt',
            workspace: 'worktree',
            allowedPaths: ['src/c.txt'],
            verifyCommand: failVerifyCmd,
          },
          {
            label: 'readonly-analyst',
            goal: 'Inspect src/a.txt',
            workspace: 'read_only',
          },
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
          {
            label: 'good-worker',
            goal: 'Update src/a.txt',
            workspace: 'worktree',
            allowedPaths: ['src/a.txt'],
            verifyCommand: passVerifyCmd,
          },
          {
            label: 'scope-violator',
            goal: 'Update only src/b.txt',
            workspace: 'worktree',
            allowedPaths: ['src/b.txt'],
            verifyCommand: passVerifyCmd,
          },
          {
            label: 'verify-failer',
            goal: 'Update src/c.txt',
            workspace: 'worktree',
            allowedPaths: ['src/c.txt'],
            verifyCommand: failVerifyCmd,
          },
          {
            label: 'readonly-analyst',
            goal: 'Inspect src/a.txt',
            workspace: 'read_only',
          },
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
          request: {
            key: 'wave-integration-1',
            workers: [{label: 'different', goal: 'Different goal'}],
          },
        }),
      (err: any) => err?.status === 409 && err?.code === 'WORKER_BATCH_CONFLICT',
    );

    await waitFor(() => !h.service.hasActiveWorkers());

    const batch = h.service.getBatch(started.batch.id, h.chat.id)!;
    const workers = h.service.listWorkersForBatch(batch.id);
    const byLabel = new Map(workers.map((w) => [w.label, w]));

    assert.equal(batch.status, 'partial');
    assert.equal(batch.wakeState, 'delivered');

    // 1. Good worker committed on worker/* branch, verified, worktree cleaned up
    const good = byLabel.get('good-worker')!;
    assert.equal(good.status, 'completed');
    assert.ok(good.branchName?.startsWith('worker/'));
    assert.ok(good.commitSha && good.commitSha.length === 40);
    assert.deepEqual(good.changedFiles, ['src/a.txt']);
    assert.equal(good.scopeViolations.length, 0);
    assert.equal(good.verifyResult?.exitCode, 0);
    assert.equal(good.worktreePath, null);
    assert.ok(good.transcriptAttachmentId);
    const branchFileContent = execFileSync('git', ['show', `${good.branchName}:src/a.txt`], {
      cwd: h.repo,
      encoding: 'utf8',
    });
    assert.equal(branchFileContent.trim(), 'updated-by-good-worker');

    // 2. Scope violator failed closed: branch deleted, verifyCommand skipped
    const violator = byLabel.get('scope-violator')!;
    assert.equal(violator.status, 'scope_violation');
    assert.deepEqual(violator.scopeViolations, ['src/secret.txt']);
    assert.equal(violator.branchName, null);
    assert.equal(violator.verifyResult, null);

    // 3. Verify failer preserved branch for inspection and recorded non-zero exitCode
    const vfail = byLabel.get('verify-failer')!;
    assert.equal(vfail.status, 'verify_failed');
    assert.equal(vfail.verifyResult?.exitCode, 1);
    assert.ok(vfail.verifyResult?.stderr.includes('unit test failed'));
    assert.ok(vfail.branchName?.startsWith('worker/'));

    // 4. Read-only worker succeeded without branch
    const ro = byLabel.get('readonly-analyst')!;
    assert.equal(ro.status, 'completed');
    assert.equal(ro.branchName, null);

    // 5. Main repository working tree stayed completely untouched
    assert.equal(fs.readFileSync(path.join(h.repo, 'src', 'a.txt'), 'utf8').trim(), 'init-a');
    assert.equal(fs.readFileSync(path.join(h.repo, 'src', 'secret.txt'), 'utf8').trim(), 'do-not-touch');

    // 6. All 3 worktree workers used distinct directories (plus 1 repo cwd for read_only)
    assert.equal(seenCwds.size, 4);

    // 7. Consolidated worker_resume wake message enqueued and admissible
    const queued = h.store.queuedMessages(h.chat.id);
    const wakeMsgs = queued.filter((m) => m.selfContinue?.kind === 'worker_resume');
    assert.equal(wakeMsgs.length, 1);
    assert.equal(wakeMsgs[0].sender, SYSTEM_SENDER_WORKERS);
    assert.equal(resolveMessageOriginCode(wakeMsgs[0], h.store.db), 'worker_continuation');
    assert.equal(isExplicitlyAdmittedManualInput(h.store, wakeMsgs[0]), true);
    assert.equal(validateManualSelfContinue(h.store, h.mail, wakeMsgs[0]), true);
    assert.ok(h.getPumped() >= 1);

    // Compact chat card message updated with final worker statuses
    const cardMsg = h.store.message(batch.cardMessageId!);
    assert.ok(cardMsg?.workerBatch);
    assert.equal(cardMsg!.workerBatch!.completed, 2);
    assert.equal(cardMsg!.workerBatch!.failed, 2);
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
        workers: [
          {label: 'long-1', goal: 'Long running task 1'},
          {label: 'long-2', goal: 'Long running task 2'},
        ],
      },
    });
    assert.equal(h.service.hasActiveWorkers(), true);
    assert.equal(h.service.hasActiveForConversation(h.chat.id), true);
    await waitFor(() => startedExecs === 2);

    // Simulate owner Stop transaction + cancelForConversation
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
    const wakeMsgs = h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume');
    assert.equal(wakeMsgs.length, 0);

    // Ensure reconcileRetiredSelfContinue cleans up any hypothetical queued resume after stop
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
        wakeOn: 'each',
        workers: [
          {label: 'w1', goal: 'Read task 1', workspace: 'read_only'},
          {label: 'w2', goal: 'Read task 2', workspace: 'read_only'},
        ],
      },
    });

    await waitFor(() => gates.has('w1') && gates.has('w2'));
    gates.get('w1')!();
    await waitFor(() =>
      h.store.queuedMessages(h.chat.id).some((m) => m.selfContinue?.kind === 'worker_resume'),
    );
    assert.equal(
      h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume').length,
      1,
    );

    gates.get('w2')!();
    await waitFor(() => !h.service.hasActiveWorkers());
    const wakes = h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume');
    assert.equal(wakes.length, 2);
    const batch = h.service.getBatch(started.batch.id, h.chat.id)!;
    assert.equal(batch.wakeState, 'delivered');
    assert.equal(batch.notifiedWorkerIds.length, 2);
  } finally {
    h.cleanup();
  }
});

test('reconcileStaleOnStartup marks crashed workers cancelled with zero auto-replay', () => {
  const h = createHarness({
    execWorker: async () => {
      throw new Error('Must never be invoked during startup reconciliation');
    },
  });
  try {
    const now = new Date().toISOString();
    const staleWt = path.join(h.cfg.cache, 'worker-pool', 'stale-wt');
    fs.mkdirSync(staleWt, {recursive: true});

    h.store.db
      .prepare(
        `INSERT INTO worker_batches(
          id, conversation_id, project_id, task_id, owner_input_id, intent_key, request_hash,
          wake_on, status, stop_revision, card_message_id, wake_state, notified_worker_ids_json,
          total_count, completed_count, failed_count, created_at, finished_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        'batch-stale-1',
        h.chat.id,
        h.chat.project,
        h.chat.activeTaskId ?? null,
        null,
        'stale-key',
        'hash',
        'all',
        'running',
        null,
        null,
        'pending',
        '[]',
        1,
        0,
        0,
        now,
        null,
      );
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
      .run(
        'worker-stale-1',
        'batch-stale-1',
        h.chat.id,
        h.chat.project,
        h.chat.activeTaskId ?? null,
        'stale-w',
        'worktree',
        h.repo,
        staleWt,
        'worker/stale1',
        'HEAD',
        null,
        'codex',
        '.codex-primary',
        'gpt-6.3-astra',
        'high',
        'running',
        '[]',
        '[]',
        '[]',
        '',
        null,
        null,
        '',
        null,
        null,
        JSON.stringify({goal: 'stale'}),
        now,
        now,
        null,
      );

    h.service.reconcileStaleOnStartup();

    const w = h.service.getWorker('worker-stale-1', h.chat.id)!;
    const b = h.service.getBatch('batch-stale-1', h.chat.id)!;
    assert.equal(w.status, 'cancelled');
    assert.equal(w.worktreePath, null);
    assert.equal(b.status, 'cancelled');
    assert.equal(b.wakeState, 'skipped');
    assert.equal(fs.existsSync(staleWt), false);
    assert.equal(h.service.hasActiveWorkers(), false);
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
    assert.equal(loaded.workerPool?.maxConcurrentGlobal, 12);

    // Invalid auditMaxConcurrentGlobal rejected
    fs.writeFileSync(cfgPath, JSON.stringify({auditMaxConcurrentGlobal: 99}), 'utf8');
    assert.throws(() => readConfig({createDirs: false}), /auditMaxConcurrentGlobal/);

    // Invalid jitter range rejected
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({workerPool: {enabled: true, spawnJitterMinMs: 5000, spawnJitterMaxMs: 1000}}),
      'utf8',
    );
    assert.throws(() => readConfig({createDirs: false}), /spawnJitterMinMs/);

    // SidecarAuditService default maxConcurrentGlobal is now 4 (up from 2)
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

test('all four UI locales define identical workers.* translation keys', () => {
  const pickKeys = (obj: Record<string, unknown>) =>
    Object.keys(obj)
      .filter((k) => k.startsWith('workers.'))
      .sort();
  const enKeys = pickKeys(enExtras);
  assert.ok(enKeys.length >= 20);
  assert.deepEqual(pickKeys(ruExtras), enKeys);
  assert.deepEqual(pickKeys(arExtras), enKeys);
  assert.deepEqual(pickKeys(zhCNExtras), enKeys);
});

test('cancelling the last queued worker in a wakeOn=all batch wakes the parent cleanly', async () => {
  let releaseFirst: (() => void) | null = null;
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
    execWorker: async (input) => {
      if (input.label === 'first') {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
      return {rawOutput: `Done ${input.label}`, stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
    },
  });

  try {
    const started = await h.service.startBatch({
      conversationId: h.chat.id,
      request: {
        wakeOn: 'all',
        workers: [
          {label: 'first', goal: 'First task', workspace: 'read_only'},
          {label: 'second-queued', goal: 'Second task', workspace: 'read_only'},
        ],
      },
    });
    await waitFor(() => releaseFirst !== null);
    const second = started.workers.find((w) => w.label === 'second-queued')!;
    assert.equal(h.service.getWorker(second.id, h.chat.id)?.status, 'queued');

    // Cancel the queued second worker while first is still running
    const cancelled = await h.service.cancelWorker({
      conversationId: h.chat.id,
      workerId: second.id,
      reason: 'No longer needed',
    });
    assert.deepEqual(cancelled.cancelledWorkerIds, [second.id]);
    assert.equal(h.service.getWorker(second.id, h.chat.id)?.status, 'cancelled');

    // Now finish the first worker -> batch becomes partial and MUST wake parent once
    releaseFirst!();
    await waitFor(() => !h.service.hasActiveWorkers());

    const batch = h.service.getBatch(started.batch.id, h.chat.id)!;
    assert.equal(batch.status, 'partial');
    assert.equal(batch.wakeState, 'delivered');
    const wakes = h.store.queuedMessages(h.chat.id).filter((m) => m.selfContinue?.kind === 'worker_resume');
    assert.equal(wakes.length, 1);
  } finally {
    h.cleanup();
  }
});

test('task-mcp.mjs registers start_workers, start_worker, get_workers, and cancel_worker tools', () => {
  const src = fs.readFileSync(path.resolve('scripts/task-mcp.mjs'), 'utf8');
  for (const toolName of ['start_workers', 'start_worker', 'get_workers', 'cancel_worker']) {
    assert.ok(src.includes(`name: "${toolName}"`), `Missing MCP tool ${toolName} in scripts/task-mcp.mjs`);
  }
});
