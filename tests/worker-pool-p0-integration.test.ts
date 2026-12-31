import assert from 'node:assert/strict';
import {execFileSync, type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import type {IncomingMessage, ServerResponse} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test, {type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {materializeAttachment} from '../src/attachment-storage.ts';
import {closeContentReadStores} from '../src/content-storage.ts';
import type {Config, WorkerPoolConfig} from '../src/config.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {Store} from '../src/store.ts';
import type {Profile} from '../src/types.ts';
import {WorkerPoolService, type WorkerPoolDeps} from '../src/worker-pool.ts';
import {createDefaultWorkerExecutor, type WorkerEngineExecInput} from '../src/worker-pool-exec.ts';
import {createReadOnlyDetachedWorktree} from '../src/worker-pool-git.ts';
import {selectWorkerTarget} from '../src/worker-pool-scheduler.ts';
import {
  computeLegacyWorkerBatchHash, installWorkerPoolSchema, normalizeStartWorkersRequest, type StartWorkersBatchRequest,
  type WorkerRunRecord,
} from '../src/worker-pool-schema.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', [
    '-c', 'user.name=Worker Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args,
  ], {cwd, encoding: 'utf8', windowsHide: true}).trim();
}

function initRepo(repo: string) {
  git(repo, 'init', '-q', '-b', 'main', '--object-format=sha1');
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'core.whitespace', 'trailing-space');
  const file = path.join(repo, 'tracked.txt');
  fs.writeFileSync(file, 'v1\n');
  git(repo, 'add', 'tracked.txt');
  git(repo, 'commit', '-qm', 'v1');
  git(repo, 'tag', 'v1');
  fs.writeFileSync(file, 'v2\n');
  git(repo, 'commit', '-qam', 'v2');
  return {v1: git(repo, 'rev-parse', 'v1'), v2: git(repo, 'rev-parse', 'HEAD')};
}

const success = {exitCode: 0, exitSignal: null, timedOut: false, aborted: false, stdout: '', stderr: ''};
const reader = {workspace: 'read_only', goal: 'Inspect the checkout'} as const;

function harness(t: TestContext, deps: Pick<WorkerPoolDeps,
  'execWorker' | 'verifyRunner' | 'platform' | 'resolveGitRepoRoot' | 'createReadOnlyWorktree'>) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'worker-p0-'));
  const dir = (name: string) => {
    const target = path.join(root, name);
    fs.mkdirSync(target);
    return target;
  };
  const repo = dir('repo');
  const pool: WorkerPoolConfig = {
    enabled: true, spawnJitterMinMs: 0, spawnJitterMaxMs: 0,
    profiles: {primary: {enabled: true, engine: 'codex', maxConcurrent: 6, weight: 10}},
  };
  const cfg: Config = {
    work: dir('work'), cache: dir('cache'), runtime: dir('state'), attachmentsPath: dir('attachments'),
    projects: dir('projects'), kit: path.resolve('scripts'), userRoot: root, assets: path.resolve('dist'),
    node: process.execPath, codex: 'codex', claude: 'claude', powershell: 'pwsh', python: 'python',
    managerPort: 47891, port: 47890, host: '127.0.0.1', testMode: true, workerPool: pool,
  };
  const store = new Store(path.join(root, 'test.sqlite'));
  const workspaceMail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, workspaceMail);
  const profile = {id: 'primary', engine: 'codex', path: dir('profile'), model: 'base', effort: 'low', hasLogin: true} as const;
  const profiles: Profile[] = [profile];
  const chat = store.create({
    title: 'Review', project: 'demo', entity: 'Lead', entityId: 'demo-lead', cwd: repo,
    engine: profile.engine, profile: profile.id, model: profile.model, effort: profile.effort,
  });
  const ownerId = randomUUID();
  store.enqueue(chat.id, ownerId, 'Review changes', []);
  store.patchMessage(ownerId, {status: 'accepted', nativeTurnId: 'turn-1'});
  ownerTasks.bind(chat.id, ownerId);
  const events: unknown[] = [];
  const service = new WorkerPoolService({
    cfg, store, workspaceMail, ownerTasks, allProfiles: () => profiles,
    isLaneStopped: () => false, isProjectStopped: () => false, notify() {}, triggerPump() {},
    event: (...args) => events.push(args),
    execWorker: async () => ({...success, rawOutput: 'Done'}),
    ...deps,
  });
  t.after(async () => {
    await service.shutdown();
    store.close();
    closeContentReadStores();
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 3});
  });
  const start = (request: StartWorkersBatchRequest) => service.startBatch({conversationId: chat.id, request});
  const finish = async (batchId: string) => {
    const deadline = Date.now() + 20_000;
    while (service.hasActiveWorkers()) {
      assert.ok(Date.now() < deadline, 'Worker batch did not finish');
      await delay(20);
    }
    const batch = service.getBatch(batchId)!;
    const workers = service.listWorkersForBatch(batchId);
    const view = service.formatBatchView(batch, workers);
    const card = store.message(batch.cardMessageId!)!.workerBatch!;
    const wake = store.queuedMessages(chat.id).find(m => m.selfContinue?.batchId === batchId);
    return {workers, view, card, wake};
  };
  const transcript = (w: WorkerRunRecord) => {
    assert.ok(w.transcriptAttachmentId);
    return fs.readFileSync(materializeAttachment(store.attachment(w.transcriptAttachmentId)).path, 'utf8');
  };
  return {repo, pool, profiles, cfg, chat, workspaceMail, ownerTasks, service, store, events, start, finish, transcript};
}

test('upgrading an existing worker_runs table preserves rows and tolerates a partial migration', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE worker_runs(
    id TEXT PRIMARY KEY, conversation_id TEXT, batch_id TEXT, status TEXT, created_at TEXT, revision_json TEXT
  );
  INSERT INTO worker_runs(id, status) VALUES ('old', 'completed')`);
  installWorkerPoolSchema(db);
  installWorkerPoolSchema(db);
  const row = db.prepare("SELECT * FROM worker_runs WHERE id='old'").get()!;
  assert.equal(row.status, 'completed');
  assert.equal(row.revision_json, null);
  assert.equal(row.resolved_config_json, null);
  assert.equal(row.whitespace_check_json, null);
});

test('new batch and worker options are validated, hashed only when supplied, and excluded from v1 retries', () => {
  const normalize = (batch: object, item: object) => normalizeStartWorkersRequest({
    key: 'normalize', ...batch, workers: [{goal: 'Test', ...item}],
  });
  const omitted = normalize({}, {});
  // Captured from the pre-change normalizer, with a legacy timeout of 900.
  assert.equal(omitted.requestHash, '77c6e4b64a9f67e07c4bfedca4f64ad156f079621cc5e2b3c9c8168ab82db6f3');
  assert.equal(computeLegacyWorkerBatchHash(omitted, [900]),
    '1eb0e33d5eaae0a0bc9798718e0bd742a1ec7a83932d3d4c34036cd39cdbf3c4');
  for (const override of [
    normalize({baseRef: 'HEAD'}, {}), normalize({}, {baseRef: 'HEAD'}),
    normalize({linkIgnoredDirs: []}, {}), normalize({}, {linkIgnoredDirs: []}),
    normalize({linkIgnoredDirs: ['deps']}, {linkIgnoredDirs: []}),
    normalize({}, {engine: 'auto'}),
    normalize({}, {profile: 'auto'}),
  ]) {
    assert.notEqual(override.requestHash, omitted.requestHash);
    assert.equal(computeLegacyWorkerBatchHash(override, [900]), null);
  }
  assert.equal(omitted.workers[0].baseRefExplicit, false);
  assert.equal(omitted.workers[0].linkIgnoredDirsExplicit, false);
  assert.equal(omitted.workers[0].engineExplicit, false);
  assert.equal(omitted.workers[0].serviceTierExplicit, false);
  const hashes = new Set([omitted.requestHash]);
  for (const serviceTier of ['default', 'fast', 'ultrafast']) {
    const batch = normalize({serviceTier}, {});
    const task = normalize({}, {serviceTier});
    assert.equal(batch.workers[0].serviceTierExplicit, false);
    assert.equal(task.workers[0].serviceTierExplicit, true);
    assert.equal(task.requestHash, normalize({}, {serviceTier: serviceTier.toUpperCase()}).requestHash);
    assert.equal(batch.requestHash, normalize({serviceTier: ' ' + serviceTier}, {}).requestHash);
    for (const request of [batch, task]) {
      assert.equal(computeLegacyWorkerBatchHash(request, [900]), null);
      hashes.add(request.requestHash);
    }
  }
  assert.equal(hashes.size, 7);
  const explicit = normalize({baseRef: 'HEAD', linkIgnoredDirs: ['lib']}, {linkIgnoredDirs: [], engine: 'auto'});
  assert.equal(explicit.baseRefExplicit, true);
  assert.equal(explicit.workers[0].baseRefExplicit, true);
  assert.equal(explicit.workers[0].linkIgnoredDirsExplicit, true);
  assert.deepEqual(explicit.workers[0].linkIgnoredDirs, []);
  assert.equal(explicit.workers[0].engineExplicit, true);
  for (const apply of [(options: object) => normalize(options, {}), (options: object) => normalize({}, options)]) {
    for (const invalid of [{role: 'unknown'}, {env: {PATH: 'x'}}, {env: {BUILD: 4}}, {checkWhitespace: 1}]) {
      assert.throws(() => apply(invalid), {status: 400, code: 'WORKER_REQUEST_INVALID'});
    }
    for (const options of [{role: 'audit'}, {env: {}}, {checkWhitespace: false}]) {
      const updated = apply(options);
      assert.notEqual(updated.requestHash, omitted.requestHash);
      assert.equal(computeLegacyWorkerBatchHash(updated, [900]), null);
    }
    assert.equal(apply({env: {A: 'a', B: 'b'}}).requestHash, apply({env: {B: 'b', A: 'a'}}).requestHash);
    assert.notEqual(apply({env: {A: 'a'}}).requestHash, apply({env: {A: 'b'}}).requestHash);
  }
  for (const toolIdleTimeoutSeconds of [59, 1801, 60.5, '60', null]) {
    assert.throws(() => normalize({}, {toolIdleTimeoutSeconds}), {status: 400});
  }
  for (const toolIdleTimeoutSeconds of [60, 1800]) {
    const updated = normalize({}, {toolIdleTimeoutSeconds});
    assert.notEqual(updated.requestHash, omitted.requestHash);
    assert.equal(computeLegacyWorkerBatchHash(updated, [900]), null);
  }
});

test('batch scalar defaults affect only the batch hash and use the same validation as worker options', () => {
  const normalize = (batch: object, item: object = {}) => normalizeStartWorkersRequest({
    key: 'normalize', ...batch, workers: [{goal: 'Test', ...item}],
  });
  const omitted = normalize({});
  const values = {
    engine: 'auto', profile: 'auto', model: 'review', effort: 'high',
    timeoutSeconds: 900, idleTimeoutSeconds: 240, toolIdleTimeoutSeconds: 480,
  } as const;
  const alternatives = {
    engine: 'codex', profile: 'primary', model: 'build', effort: 'medium',
    timeoutSeconds: 3600, idleTimeoutSeconds: 1800, toolIdleTimeoutSeconds: 1800,
  } as const;
  for (const key of Object.keys(values) as Array<keyof typeof values>) {
    assert.equal(Object.hasOwn(omitted, key), false);
    const updated = normalize({[key]: values[key]});
    assert.equal(updated[key], values[key]);
    assert.notEqual(updated.requestHash, omitted.requestHash);
    assert.notEqual(updated.requestHash, normalize({[key]: alternatives[key]}).requestHash);
    assert.equal(computeLegacyWorkerBatchHash(updated, [900]), null);
    assert.deepEqual(updated.workers, omitted.workers);
    assert.notEqual(normalize({[key]: values[key]}, values).requestHash, normalize({}, values).requestHash);
  }
  assert.doesNotThrow(() => normalize({timeoutSeconds: 60, idleTimeoutSeconds: 30, toolIdleTimeoutSeconds: 60}));
  assert.equal(normalize({...values, effort: ' HIGH ', model: ' review '}).requestHash, normalize(values).requestHash);
  const invalid = {status: 400, code: 'WORKER_REQUEST_INVALID'};
  for (const options of [
    {engine: 'other'}, {profile: 'x'.repeat(65)}, {model: 4}, {effort: 'extreme'},
    {serviceTier: 'fast\n'}, {serviceTier: 'priority'}, {serviceTier: null},
    {timeoutSeconds: 59}, {timeoutSeconds: 3601}, {timeoutSeconds: '900'},
    {idleTimeoutSeconds: 29}, {idleTimeoutSeconds: 1801}, {idleTimeoutSeconds: 30.5},
    {toolIdleTimeoutSeconds: 59}, {toolIdleTimeoutSeconds: 1801}, {toolIdleTimeoutSeconds: null},
    {timeoutSeconds: 600, idleTimeoutSeconds: 700}, {timeoutSeconds: 600, toolIdleTimeoutSeconds: 700},
    {wslDistro: 'dev', engine: 'claude'},
  ]) {
    assert.throws(() => normalize(options), invalid);
    assert.throws(() => normalize({}, options), invalid);
  }
  assert.throws(() => normalize({engine: 'claude', wslDistro: 'dev'}, {engine: 'codex'}), invalid);
  assert.throws(() => normalize({engine: 'gemini'}, {wslDistro: 'dev'}), invalid);
  assert.doesNotThrow(() => normalize({engine: 'gemini'}, {engine: 'codex', wslDistro: 'dev'}));
});

test('MCP advertises the same defaults on start_workers, each worker and start_worker', () => {
  const output = execFileSync(process.execPath, ['scripts/task-mcp.mjs'], {
    env: {}, input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n', encoding: 'utf8', windowsHide: true,
  });
  const properties = (name: string) =>
    JSON.parse(output).result.tools.find((tool: {name: string}) => tool.name === name).inputSchema.properties;
  const batch = properties('start_workers');
  const single = properties('start_worker');
  const item = batch.workers.items.properties;
  for (const schema of [batch, single, item]) {
    assert.deepEqual(schema.role.enum, ['code', 'audit', 'arch']);
    assert.equal(schema.env.type, 'object');
    assert.deepEqual(schema.env.additionalProperties, {type: 'string'});
    assert.equal(schema.checkWhitespace.type, 'boolean');
    assert.deepEqual(schema.engine.enum, ['auto', 'codex', 'gemini', 'claude']);
    assert.equal(schema.profile.type, 'string');
    assert.equal(schema.model.type, 'string');
    assert.deepEqual(schema.effort.enum, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(schema.serviceTier.type, 'string');
    assert.deepEqual(schema.serviceTier.enum, ['default', 'fast', 'ultrafast']);
    for (const [field, min, max] of [
      ['timeoutSeconds', 60, 3600], ['idleTimeoutSeconds', 30, 1800], ['toolIdleTimeoutSeconds', 60, 1800],
    ] as const) {
      const {type, minimum, maximum} = schema[field];
      assert.deepEqual([type, minimum, maximum], ['integer', min, max]);
    }
  }
});

for (const tool of ['start_workers', 'start_worker']) {
  test(tool + ' retains service tiers in requests, cards and active workers and applies overrides at dispatch', async t => {
    const calls = new Map<string, WorkerEngineExecInput>();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const h = harness(t, {
      resolveGitRepoRoot: async () => {
        throw Object.assign(new Error('Non-Git directory'), {status: 400, code: 'WORKER_GIT_REPO_REQUIRED'});
      },
      execWorker: async input => {
        calls.set(input.label, input);
        await gate;
        return {...success, rawOutput: 'Checked'};
      },
    });
    const {chat, store, cfg, workspaceMail, ownerTasks, service} = h;
    h.pool.profiles!.primary.serviceTier = 'fast';
    store.update(chat.id, {status: 'running'});
    const single = tool === 'start_worker';
    const key = 'tier-request';
    const workers = [
      {...reader, label: 'batch'},
      {...reader, label: 'reset', serviceTier: 'default'},
      {...reader, label: 'override', serviceTier: 'fast'},
    ] as const;
    const ctx = createTestManagerContext({
      cfg, store, ownerTasks, workspaceMail, workerPool: service,
      body: async () => single ? {key, ...reader, label: 'single', serviceTier: 'ultrafast'}
        : {key, serviceTier: 'ultrafast', workers},
    });
    ctx.lanes.setAgent(chat.id, {} as Parameters<typeof ctx.lanes.setAgent>[1]);
    const parts = ['internal', 'conversations', chat.id, tool];
    const req = {method: 'POST', headers: {}, socket: {remoteAddress: '127.0.0.1'}} as IncomingMessage;
    let response = '';
    const res = {
      writeHead(status: number) { assert.equal(status, 202); },
      end(data: Buffer) { response = data.toString(); },
    } as unknown as ServerResponse;
    const expected = single ? ['ultrafast'] : ['ultrafast', 'default', 'fast'];
    try {
      assert.equal(await handleManagerInternalRoute(req, res, new URL('http://127.0.0.1/' + parts.join('/')), parts, ctx), true);
      const active = () => service.activeBatches(new Map())[0].workers;
      assert.deepEqual(active().map(w => w.resolvedConfig?.serviceTier), expected);
      store.db.exec('BEGIN');
      try {
        store.db.exec("UPDATE worker_runs SET resolved_config_json=json_set(resolved_config_json, '$.serviceTier', 'bad')");
        for (const w of active()) assert.equal(Object.hasOwn(w.resolvedConfig!, 'serviceTier'), false);
      } finally {
        store.db.exec('ROLLBACK');
      }
    } finally {
      release();
    }
    const {batchId} = JSON.parse(response);
    const result = await h.finish(batchId);
    assert.deepEqual(result.card.workers.map(w => w.resolvedConfig?.serviceTier), expected);
    assert.deepEqual(result.workers.map(w => w.request.serviceTier), expected);
    assert.equal(calls.size, expected.length);
    for (const [i, worker] of result.workers.entries()) {
      assert.equal(worker.status, 'completed', worker.errorMessage ?? '');
      assert.equal(worker.resolvedConfig?.sources.serviceTier, worker.label === 'batch' ? 'batch' : 'task');
      assert.equal(calls.get(worker.label)?.serviceTier, expected[i] === 'default' ? '' : expected[i]);
    }
    if (!single) {
      const request: StartWorkersBatchRequest = {key, serviceTier: 'ultrafast', workers: [...workers]};
      const conflict = {status: 409, code: 'WORKER_BATCH_CONFLICT'};
      assert.equal((await h.start(request)).duplicate, true);
      await assert.rejects(h.start({...request, serviceTier: 'fast'}), conflict);
      await assert.rejects(h.start({...request, workers: [workers[0], {...workers[1], serviceTier: 'fast'}, workers[2]]}), conflict);
    }
  });
}

test('scheduler and native CLI honor Codex tier precedence and suppress flags for local and other engines', async t => {
  const {cfg, repo, profiles} = harness(t, {});
  cfg.gemini = 'agy';
  let args: string[] = [];
  const execute = createDefaultWorkerExecutor(cfg, (_bin, argv) => {
    args = argv;
    const child = new EventEmitter();
    setImmediate(() => child.emit('close', 0, null));
    return child as unknown as ChildProcess;
  });
  for (const [engine, local, requestedServiceTier, expected] of [
    ['codex', false, undefined, 'fast'],
    ['codex', false, 'default', ''],
    ['codex', false, 'ultrafast', 'ultrafast'],
    ['codex', true, 'fast', ''],
    ['claude', false, 'fast', ''],
    ['gemini', false, 'ultrafast', ''],
  ] as const) {
    const profile: Profile = {...profiles[0], engine, local, path: path.join(repo, '.' + engine)};
    const primary = {enabled: true, engine, maxConcurrent: 1, weight: 1,
      ...(engine === 'codex' && {serviceTier: 'fast' as const})};
    const outcome = selectWorkerTarget({
      cfg: {workerPool: {enabled: true, profiles: {primary}}}, allProfiles: [profile],
      requestedEngine: 'auto', requestedProfile: 'primary', requestedModel: '', requestedEffort: '',
      requestedServiceTier, activeByProfile: new Map(), activeGlobalCount: 0,
    });
    assert.equal(outcome.kind, 'selected');
    assert.equal(outcome.target.serviceTier, expected);
    // Send raw overrides too, so the executor has to enforce its own engine and local guards.
    const result = await execute({
      ...outcome.target, serviceTier: requestedServiceTier ?? outcome.target.serviceTier,
      batchId: randomUUID(), workerId: randomUUID(), label: 'tier', workspaceMode: 'read_only',
      cwd: repo, scratchRoot: repo, prompt: 'Check', timeoutMs: 2000, signal: new AbortController().signal, onChild() {},
    });
    assert.equal(result.exitCode, 0);
    assert.equal(args.filter(arg => arg === '--service-tier').length, expected ? 1 : 0);
    assert.doesNotMatch(args.join(' '), /service_tier/);
    if (expected) {
      const index = args.indexOf('--model');
      assert.deepEqual(args.slice(index, index + 4), ['--model', profile.model, '--service-tier', expected]);
    }
  }
});

test('the internal start_worker route forwards all worker options and returns only safe configuration', async t => {
  const calls: WorkerEngineExecInput[] = [];
  const h = harness(t, {execWorker: async input => {
    calls.push(input);
    return {...success, rawOutput: 'Checked'};
  }});
  initRepo(h.repo);
  const {chat, store, cfg, workspaceMail, ownerTasks, service} = h;
  store.update(chat.id, {status: 'running'});
  const ctx = createTestManagerContext({
    cfg, store, ownerTasks, workspaceMail, workerPool: service,
    body: async () => ({
      key: 'single-review', goal: 'Review', role: 'arch', checkWhitespace: true,
      env: {BUILD: 'runtime-option'}, toolIdleTimeoutSeconds: 700,
    }),
  });
  ctx.lanes.setAgent(chat.id, {} as Parameters<typeof ctx.lanes.setAgent>[1]);
  const parts = ['internal', 'conversations', chat.id, 'start_worker'];
  const req = {method: 'POST', headers: {}, socket: {remoteAddress: '127.0.0.1'}} as IncomingMessage;
  let response = '';
  const res = {
    writeHead(status: number) { assert.equal(status, 202); },
    end(data: Buffer) { response = data.toString(); },
  } as unknown as ServerResponse;
  assert.equal(await handleManagerInternalRoute(req, res, new URL('http://127.0.0.1/' + parts.join('/')), parts, ctx), true);
  assert.doesNotMatch(response, /runtime-option/);
  const {batchId, workerId} = JSON.parse(response);
  const {workers: [worker]} = await h.finish(batchId);
  assert.equal(worker.id, workerId);
  assert.equal(worker.status, 'completed', worker.errorMessage ?? '');
  assert.equal(worker.role, 'arch');
  assert.equal(worker.resolvedConfig?.sources.role, 'task');
  assert.equal(worker.whitespaceCheck?.ok, true);
  assert.deepEqual(calls[0].extraEnv, {BUILD: 'runtime-option'});
  assert.equal(calls[0].toolIdleTimeoutMs, 700_000);
});

test('all six inheritance layers reach the executor with batch defaults and per-worker overrides', async t => {
  const calls = new Map<string, WorkerEngineExecInput>();
  const h = harness(t, {
    resolveGitRepoRoot: async () => {
      throw Object.assign(new Error('Non-Git directory'), {status: 400, code: 'WORKER_GIT_REPO_REQUIRED'});
    },
    execWorker: async input => {
      calls.set(input.label, input);
      return {...success, rawOutput: 'Checked'};
    },
  });
  const primary = {engine: 'codex', profile: 'primary'} as const;
  const secondary = {engine: 'claude', profile: 'secondary'} as const;
  h.pool.profiles!.primary.serviceTier = 'fast';
  h.profiles.push({...h.profiles[0], id: secondary.profile, engine: secondary.engine});
  h.pool.profiles!.secondary = {enabled: true, engine: secondary.engine, maxConcurrent: 1, weight: 10};
  // Each adjacent pair competes for one env key that later layers leave untouched.
  h.pool.defaults = {
    ...primary, model: 'platform', effort: 'low',
    timeoutSeconds: 1000, idleTimeoutSeconds: 600, toolIdleTimeoutSeconds: 650,
    env: {BASE: 'platform', SCOPE: 'platform'},
    roleDefaults: {audit: {
      ...primary, model: 'platform-review', effort: 'high',
      timeoutSeconds: 1200, idleTimeoutSeconds: 700, toolIdleTimeoutSeconds: 750,
      env: {REVIEW: 'platform-role', LOCAL: 'platform-role'},
    }},
  };
  h.pool.projectDefaults = {demo: {
    ...secondary, model: 'project', effort: 'medium',
    timeoutSeconds: 1100, idleTimeoutSeconds: 650, toolIdleTimeoutSeconds: 700,
    env: {SCOPE: 'project', REVIEW: 'project'},
    roleDefaults: {audit: {
      ...secondary, model: 'project-review', effort: 'xhigh',
      timeoutSeconds: 1300, idleTimeoutSeconds: 750, toolIdleTimeoutSeconds: 800,
      env: {LOCAL: 'project-role', GROUP: 'project-role'},
    }},
  }};
  const batch = {
    ...primary, model: 'batch-review', effort: 'max',
    timeoutSeconds: 1400, idleTimeoutSeconds: 800, toolIdleTimeoutSeconds: 850,
  };
  const task = {
    ...secondary, model: 'task-review', effort: 'low',
    timeoutSeconds: 1500, idleTimeoutSeconds: 850, toolIdleTimeoutSeconds: 900,
  };
  const request: StartWorkersBatchRequest = {
    key: 'six-layers', role: 'audit', ...batch, env: {GROUP: 'batch', SELECTION: 'batch'},
    workers: [
      {...reader, label: 'batch'},
      {...reader, label: 'task', ...task, env: {SELECTION: 'task'}},
    ],
  };
  const started = await h.start(request);
  const {workers} = await h.finish(started.batch.id);
  assert.equal(calls.size, 2);
  for (const [source, expected] of [['batch', batch], ['task', task]] as const) {
    const worker = workers.find(w => w.label === source)!;
    assert.equal(worker.status, 'completed', worker.errorMessage ?? '');
    const input = calls.get(source)!;
    assert.equal(input.engine, expected.engine);
    assert.equal(input.profile.id, expected.profile);
    assert.equal(input.model, expected.model);
    assert.equal(input.effort, expected.effort);
    assert.equal(input.serviceTier, expected.engine === 'codex' ? 'fast' : '');
    assert.equal(Object.hasOwn(worker.request, 'serviceTier'), false);
    assert.equal(Object.hasOwn(worker.resolvedConfig!, 'serviceTier'), false);
    assert.equal(input.timeoutMs, expected.timeoutSeconds * 1000);
    assert.equal(input.idleTimeoutMs, expected.idleTimeoutSeconds * 1000);
    assert.equal(input.toolIdleTimeoutMs, expected.toolIdleTimeoutSeconds * 1000);
    assert.deepEqual(input.extraEnv, {
      BASE: 'platform', SCOPE: 'project', REVIEW: 'platform-role', LOCAL: 'project-role',
      GROUP: 'batch', SELECTION: source,
    });
    const snapshot = worker.resolvedConfig!;
    assert.equal(snapshot.role, 'audit');
    assert.equal(snapshot.sources['env.SELECTION'], source);
    for (const field of Object.keys(expected) as Array<keyof typeof expected>) {
      assert.equal(snapshot[field], expected[field]);
      assert.equal(snapshot.sources[field], source);
    }
  }
  assert.equal((await h.start(request)).duplicate, true);
  await assert.rejects(h.start({...request, timeoutSeconds: 1401}), {status: 409, code: 'WORKER_BATCH_CONFLICT'});
});

test('project audit defaults reach both executors and only env keys reach storage, transcripts, cards and wakes', async t => {
  const calls: WorkerEngineExecInput[] = [];
  const checks: Array<Record<string, string> | undefined> = [];
  const h = harness(t, {
    execWorker: async input => {
      calls.push(input);
      const telemetry = {
        phase: 'tool' as const, lastActivityAt: new Date().toISOString(), activitySeq: 1, steps: 1,
        toolCalls: 1, openTools: 0, lastTool: input.extraEnv!.EXTRA, tokens: null,
      };
      input.onTelemetry?.(telemetry);
      return {...success, rawOutput: 'Checked ' + input.extraEnv?.REVIEW_MODE, stderr: input.extraEnv!.STYLE,
        telemetry, activityLog: input.extraEnv!.EXTRA};
    },
    verifyRunner: async input => {
      checks.push(input.extraEnv);
      return {...success, command: input.command, durationMs: 1, stdout: input.extraEnv!.BUILD, stderr: input.extraEnv!.FLAG};
    },
  });
  initRepo(h.repo);
  h.pool.defaults = {engine: 'codex', model: 'platform', env: {BUILD: 'runtime-build'}};
  h.pool.projectDefaults = {
    demo: {
      profile: 'primary', effort: 'medium', timeoutSeconds: 1000, env: {STYLE: 'runtime-style'},
      roleDefaults: {audit: {model: 'review-model', effort: 'high', env: {REVIEW_MODE: 'runtime-[audit]'}}},
    },
  };
  const request: StartWorkersBatchRequest = {
    key: 'audit-check', role: 'audit', env: {FLAG: 'runtime-flag', EXTRA: 'runtime-old'}, checkWhitespace: true,
    workers: [{goal: 'Review', verifyCommand: 'verify', env: {EXTRA: 'runtime-new'}, toolIdleTimeoutSeconds: 720}],
  };
  const started = await h.start(request);
  const {workers: [worker], view, card, wake} = await h.finish(started.batch.id);
  assert.equal(worker.status, 'completed', worker.errorMessage ?? '');
  assert.equal(calls.length, 1);
  const input = calls[0];
  assert.equal(input.model, 'review-model');
  assert.equal(input.effort, 'high');
  assert.equal(input.timeoutMs, 1_000_000);
  assert.equal(input.idleTimeoutMs, 600_000);
  assert.equal(input.toolIdleTimeoutMs, 720_000);
  const expectedEnv = {
    BUILD: 'runtime-build', REVIEW_MODE: 'runtime-[audit]', STYLE: 'runtime-style',
    FLAG: 'runtime-flag', EXTRA: 'runtime-new',
  };
  assert.deepEqual(input.extraEnv, expectedEnv);
  assert.deepEqual(checks, [expectedEnv]);
  const keys = Object.keys(expectedEnv).sort();
  assert.equal(worker.role, 'audit');
  assert.equal(worker.resolvedConfig?.sources.role, 'batch');
  assert.equal(worker.resolvedConfig?.sources.model, 'role');
  assert.equal(worker.resolvedConfig?.sources.profile, 'project');
  assert.equal(worker.resolvedConfig?.sources.engine, 'platform');
  assert.equal(worker.resolvedConfig?.sources.toolIdleTimeoutSeconds, 'task');
  assert.deepEqual(worker.resolvedConfig?.envKeys, keys);
  assert.deepEqual(view.workers[0].resolvedConfig, worker.resolvedConfig);
  assert.equal(view.workers[0].role, 'audit');
  assert.deepEqual(card.workers[0].resolvedConfig, {
    role: 'audit', wslDistro: null, checkWhitespace: true, timeoutSeconds: 1000, idleTimeoutSeconds: 600,
    toolIdleTimeoutSeconds: 720, envKeys: keys,
  });
  assert.equal(card.workers[0].role, 'audit');
  assert.equal(card.workers[0].whitespaceOk, true);
  assert.ok(wake);
  assert.match(wake.text, /"envKeys"/);
  const transcript = h.transcript(worker);
  assert.match(transcript, /Role: audit/);
  assert.match(transcript, /"envKeys":/);
  assert.match(transcript, /"lastTool":"\[REDACTED\]"/);
  assert.match(transcript, /Checked \[REDACTED\]/);
  assert.equal(worker.verifyResult?.stdout, '[REDACTED]');
  const rows = h.store.db.prepare('SELECT * FROM worker_runs').all();
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(String(rows[0].resolved_config_json)), worker.resolvedConfig);
  assert.equal(Object.hasOwn(worker.request, 'env'), false);
  assert.doesNotMatch(JSON.stringify([started, rows, view, card, wake, transcript, h.events, input.prompt]), /runtime-/);
  h.pool.projectDefaults = {};
  const retry = await h.start(request);
  assert.equal(retry.duplicate, true);
  assert.deepEqual(retry.workers[0].resolvedConfig, worker.resolvedConfig);
  await assert.rejects(h.start({...request, env: {FLAG: 'changed'}}), {status: 409, code: 'WORKER_BATCH_CONFLICT'});
  assert.equal(calls.length, 1);
});

test('effective settings enforce WSL, dependency and profile policy before admission and retain allowedPaths', async t => {
  let calls = 0;
  const h = harness(t, {
    platform: 'win32',
    execWorker: async input => {
      calls++;
      fs.writeFileSync(path.join(input.cwd, 'other.txt'), 'outside\n');
      return {...success, rawOutput: 'Done'};
    },
  });
  initRepo(h.repo);
  h.pool.allowedWslDistros = ['dev'];
  h.pool.allowedWorktreeLinkDirs = ['deps'];
  h.pool.disallowedProfiles = ['blocked'];
  const request: StartWorkersBatchRequest = {
    key: 'policy', workers: [{goal: 'Edit', role: 'code', allowedPaths: ['tracked.txt']}],
  };
  for (const defaults of [
    {wslDistro: 'other'}, {linkIgnoredDirs: ['private-deps']}, {wslDistro: 'dev', engine: 'claude' as const},
  ]) {
    h.pool.projectDefaults = {demo: {roleDefaults: {code: defaults}}};
    await assert.rejects(h.start(request), {status: 400, code: 'WORKER_REQUEST_INVALID'});
  }
  h.pool.projectDefaults = {demo: {wslDistro: 'dev'}};
  await assert.rejects(h.start({...request, linkIgnoredDirs: ['deps']}), {status: 400, code: 'WORKER_REQUEST_INVALID'});
  h.pool.projectDefaults = {demo: {profile: 'blocked'}};
  await assert.rejects(h.start(request), {status: 403, code: 'WORKER_PROFILE_DISALLOWED'});
  assert.equal(h.store.db.prepare('SELECT * FROM worker_batches').all().length, 0);
  assert.equal(calls, 0);
  h.pool.projectDefaults = {demo: {engine: 'codex', profile: 'primary', checkWhitespace: true, linkIgnoredDirs: ['deps']}};
  const started = await h.start({...request, workers: [{...request.workers[0], linkIgnoredDirs: []}]});
  const {workers: [worker]} = await h.finish(started.batch.id);
  assert.equal(calls, 1);
  assert.equal(worker.status, 'scope_violation', worker.errorMessage ?? '');
  assert.deepEqual(worker.scopeViolations, ['other.txt']);
  assert.deepEqual(worker.resolvedConfig?.linkIgnoredDirs, []);
  assert.equal(worker.whitespaceCheck, null);
  assert.equal(worker.commitSha, null);
  assert.equal(git(h.repo, 'branch', '--list', 'worker/*'), '');
});

test('read-only workers use the requested detached revision and clean it up without modifying the source', async t => {
  let checkout = '';
  let contents = '';
  let ref = '';
  const h = harness(t, {
    execWorker: async input => {
      checkout = input.cwd;
      ref = git(input.cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
      contents = fs.readFileSync(path.join(input.cwd, 'tracked.txt'), 'utf8');
      return {...success, rawOutput: 'Checked'};
    },
  });
  const {v1, v2} = initRepo(h.repo);
  await assert.rejects(h.start({key: 'pinned', workers: [{...reader, baseRef: 'missing'}]}),
    {status: 400, code: 'WORKER_INVALID_BASE_REF'});
  const started = await h.start({key: 'pinned', workers: [{...reader, baseRef: 'v1'}]});
  const {workers: [worker], view, card, wake} = await h.finish(started.batch.id);
  assert.equal(worker.status, 'completed', worker.errorMessage ?? '');
  assert.notEqual(checkout, h.repo);
  assert.equal(path.basename(checkout), 'ro-wt');
  assert.equal(ref, 'HEAD');
  assert.equal(contents, 'v1\n');
  const revision = {requestedRef: 'v1', resolvedSha: v1, actualSha: v1, verified: true};
  assert.deepEqual(worker.revision, revision);
  assert.deepEqual(view.workers[0].revision, revision);
  assert.deepEqual(card.workers[0].revision, revision);
  assert.ok(wake?.text.includes(v1));
  assert.ok(h.transcript(worker).includes(JSON.stringify(revision)));
  assert.equal(worker.branchName, null);
  assert.equal(worker.worktreePath, null);
  assert.equal(fs.existsSync(checkout), false);
  assert.equal(git(h.repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
  assert.equal(git(h.repo, 'rev-parse', 'HEAD'), v2);
  assert.equal(git(h.repo, 'branch', '--list', 'worker/*'), '');
});

test('read-only monorepo workers retain their subdirectory and verify the whole checkout', async t => {
  let observed = '';
  let checkout = '';
  const h = harness(t, {execWorker: async input => {
    observed = input.cwd;
    checkout = String(h.store.db.prepare('SELECT worktree_path FROM worker_runs').get()!.worktree_path);
    assert.equal(fs.readFileSync(path.join(observed, 'app.txt'), 'utf8'), 'app');
    return {...success, rawOutput: 'Checked'};
  }});
  initRepo(h.repo);
  const workdir = path.join(h.repo, 'packages', 'app');
  fs.mkdirSync(workdir, {recursive: true});
  fs.writeFileSync(path.join(workdir, 'app.txt'), 'app');
  git(h.repo, 'add', 'packages');
  git(h.repo, 'commit', '-qm', 'add app');
  const {batch} = await h.start({key: 'app', workers: [{...reader, workdir}]});
  const {workers: [worker]} = await h.finish(batch.id);
  assert.equal(worker.status, 'completed', worker.errorMessage ?? '');
  assert.equal(worker.revision?.verified, true);
  assert.equal(path.basename(checkout), 'ro-wt');
  assert.equal(observed, path.join(checkout, 'packages', 'app'));
  assert.equal(fs.existsSync(checkout), false);
});

test('a missing read-only subdirectory at a pinned revision fails and releases the checkout', async t => {
  let launches = 0;
  const h = harness(t, {execWorker: async () => {
    launches++;
    return {...success, rawOutput: 'Unexpected'};
  }});
  const {v1} = initRepo(h.repo);
  const workdir = path.join(h.repo, 'packages', 'app');
  fs.mkdirSync(workdir, {recursive: true});
  const {batch} = await h.start({key: 'old-app', workers: [{...reader, workdir, baseRef: 'v1'}]});
  const {workers: [worker]} = await h.finish(batch.id);
  assert.equal(launches, 0);
  assert.equal(worker.status, 'failed');
  assert.equal(worker.errorMessage, `Requested read-only working directory does not exist at revision ${v1}.`);
  assert.equal(worker.worktreePath, null);
  assert.equal(git(h.repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
});

test('a redirected parent or file in place of a read-only subdirectory cannot launch a worker', async t => {
  const checkouts: string[] = [];
  let launches = 0;
  const h = harness(t, {
    createReadOnlyWorktree: async params => {
      const created = await createReadOnlyDetachedWorktree(params);
      checkouts.push(created.worktreePath);
      const packages = path.join(created.worktreePath, 'packages');
      if (params.baseSha === v1) {
        fs.symlinkSync(path.join(params.repoRoot, 'packages'), packages, process.platform === 'win32' ? 'junction' : 'dir');
      } else {
        fs.mkdirSync(packages);
        fs.writeFileSync(path.join(packages, 'app'), 'file');
      }
      return created;
    },
    execWorker: async () => {
      launches++;
      return {...success, rawOutput: 'Unexpected'};
    },
  });
  const {v1, v2} = initRepo(h.repo);
  const workdir = path.join(h.repo, 'packages', 'app');
  fs.mkdirSync(workdir, {recursive: true});
  const {batch} = await h.start({key: 'unsafe-app', workdir, workers: [{...reader, baseRef: 'v1'}, reader]});
  const {workers} = await h.finish(batch.id);
  assert.equal(launches, 0);
  assert.deepEqual(workers.map(w => w.status), ['failed', 'failed']);
  assert.deepEqual(workers.map(w => w.errorMessage),
    [v1, v2].map(sha => `Requested read-only working directory does not exist at revision ${sha}.`));
  assert.equal(checkouts.length, 2);
  assert.ok(checkouts.every(checkout => !fs.existsSync(checkout)));
  assert.ok(fs.statSync(workdir).isDirectory());
  assert.equal(git(h.repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
});

test('queued readers pin implicit HEAD at admission, even if the source advances before dispatch', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let observed = '';
  const h = harness(t, {
    execWorker: async input => {
      if (input.label === 'first') await gate;
      else observed = git(input.cwd, 'rev-parse', 'HEAD');
      return {...success, rawOutput: 'Read'};
    },
  });
  h.pool.maxConcurrentGlobal = 1;
  const {v2} = initRepo(h.repo);
  const started = await h.start({
    key: 'pinned-head', workers: [{...reader, label: 'first'}, {...reader, label: 'queued'}],
  });
  try {
    assert.equal(started.workers[1].status, 'queued');
    assert.deepEqual(started.workers[1].revision, {requestedRef: 'HEAD', resolvedSha: v2, actualSha: null, verified: false});
    git(h.repo, 'commit', '-qm', 'advanced', '--allow-empty');
    assert.notEqual(git(h.repo, 'rev-parse', 'HEAD'), v2);
  } finally {
    release();
  }
  const {workers} = await h.finish(started.batch.id);
  assert.equal(observed, v2);
  assert.deepEqual(workers.map(w => w.status), ['completed', 'completed']);
  assert.deepEqual(workers[1].revision, {requestedRef: 'HEAD', resolvedSha: v2, actualSha: v2, verified: true});
});

test('read-only mutations and moving HEAD both fail integrity, even with zero exit codes', async t => {
  const h = harness(t, {
    execWorker: async input => {
      if (input.label === 'edit') fs.writeFileSync(path.join(input.cwd, 'tracked.txt'), 'modified\n');
      else git(input.cwd, 'checkout', '-q', '--detach', 'v1');
      return {...success, rawOutput: 'Read'};
    },
  });
  const {v1, v2} = initRepo(h.repo);
  const started = await h.start({
    key: 'ro-integrity', baseRef: 'main', workers: [{...reader, label: 'edit'}, {...reader, label: 'move'}],
  });
  const {workers: [edit, move]} = await h.finish(started.batch.id);
  assert.equal(edit.status, 'failed');
  assert.deepEqual(edit.revision, {requestedRef: 'main', resolvedSha: v2, actualSha: v2, verified: false});
  assert.match(edit.errorMessage!, /mutation.*tracked\.txt/i);
  assert.equal(move.status, 'failed');
  assert.deepEqual(move.revision, {requestedRef: 'main', resolvedSha: v2, actualSha: v1, verified: false});
  assert.match(move.errorMessage!, /SHA mismatch/);
  assert.equal(git(h.repo, 'status', '--porcelain'), '');
  assert.equal(git(h.repo, 'rev-parse', 'HEAD'), v2);
  assert.equal(git(h.repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
});

test('implicit read-only Git detection failures never admit a direct worker', async t => {
  let launches = 0;
  let code = '';
  const h = harness(t, {
    resolveGitRepoRoot: async () => { throw Object.assign(new Error('Detection failed'), {code}); },
    execWorker: async () => {
      launches++;
      return {...success, rawOutput: 'Unexpected'};
    },
  });
  for (code of ['WORKER_GIT_DETECTION_FAILED', 'ETIMEDOUT', 'ENOENT', 'EACCES']) {
    await assert.rejects(h.start({key: 'detect', workers: [reader]}), {code});
  }
  assert.equal(launches, 0);
  assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM worker_runs').get()?.n, 0);
});

test('a bare repository is never mistaken for a non-Git directory by the default resolver', async t => {
  let launches = 0;
  const h = harness(t, {execWorker: async () => {
    launches++;
    return {...success, rawOutput: 'Unexpected'};
  }});
  git(h.repo, 'init', '--bare', '-q');
  await assert.rejects(h.start({key: 'bare', workers: [reader]}), {code: 'WORKER_GIT_DETECTION_FAILED'});
  assert.equal(launches, 0);
  assert.equal(h.service.hasActiveWorkers(), false);
});

test('non-Git readers require an omitted ref and a Git repository with no HEAD fails closed', async t => {
  const seen: string[] = [];
  const h = harness(t, {execWorker: async input => {
    seen.push(input.cwd);
    return {...success, rawOutput: 'Read'};
  }});
  const required = {status: 400, code: 'WORKER_GIT_REPO_REQUIRED'};
  await assert.rejects(h.start({key: 'plain', workers: [{...reader, baseRef: 'HEAD'}]}), required);
  await assert.rejects(h.start({key: 'plain', baseRef: 'v1', workers: [reader]}), required);
  const started = await h.start({key: 'plain', workers: [reader]});
  const {workers: [worker]} = await h.finish(started.batch.id);
  assert.equal(worker.status, 'completed', worker.errorMessage ?? '');
  assert.equal(worker.revision, null);
  const conflict = {status: 409, code: 'WORKER_BATCH_CONFLICT'};
  await assert.rejects(h.start({key: 'plain', workers: [{...reader, baseRef: 'HEAD'}]}), conflict);
  await assert.rejects(h.start({key: 'plain', baseRef: 'HEAD', workers: [reader]}), conflict);
  const request = {key: 'plain', workers: [reader]};
  const legacy = computeLegacyWorkerBatchHash(normalizeStartWorkersRequest(request), [worker.request.timeoutSeconds!]);
  assert.ok(legacy);
  h.store.db.prepare('UPDATE worker_batches SET request_hash = ? WHERE id = ?').run(legacy, started.batch.id);
  assert.equal((await h.start(request)).duplicate, true);
  await assert.rejects(h.start({...request, baseRef: 'HEAD'}), conflict);
  git(h.repo, 'init', '-q', '-b', 'main');
  await assert.rejects(h.start({key: 'unborn', workers: [reader]}), {status: 400, code: 'WORKER_INVALID_BASE_REF'});
  assert.deepEqual(seen, [h.repo]);
});

test('host whitespace checks run after verification and keep inspectable commits on failed checks', async t => {
  const h = harness(t, {
    execWorker: async input => {
      const bad = input.label === 'dirty' || input.label === 'disabled';
      fs.writeFileSync(path.join(input.cwd, 'tracked.txt'), bad ? 'changed  \n' : 'clean\n');
      return {...success, rawOutput: 'Edited'};
    },
    verifyRunner: async ({cwd, command}) => {
      fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'from verification  \n');
      return {...success, command, durationMs: 1, exitCode: command === 'fails' ? 3 : 0};
    },
  });
  const {v2} = initRepo(h.repo);
  const edit = {goal: 'Edit', allowedPaths: ['tracked.txt']};
  const started = await h.start({
    key: 'host-check', checkWhitespace: true, workers: [
      {...edit, label: 'dirty', checkWhitespace: true},
      {...edit, label: 'clean'},
      {...edit, label: 'post', verifyCommand: 'writes'},
      {...edit, label: 'both', verifyCommand: 'fails'},
      {...edit, label: 'disabled', checkWhitespace: false},
    ],
  });
  const {workers, card, view, wake} = await h.finish(started.batch.id);
  const [dirty, clean, post, both, disabled] = workers;
  for (const w of [dirty, post, both]) {
    assert.equal(w.status, 'verify_failed', w.errorMessage ?? '');
    assert.equal(w.whitespaceCheck?.ok, false);
    assert.match(w.whitespaceCheck!.output, /tracked\.txt.*trailing whitespace/i);
    assert.ok(w.branchName && w.commitSha && w.commitSha !== v2);
    assert.equal(git(h.repo, 'rev-parse', w.branchName), w.commitSha);
    assert.equal(git(h.repo, 'rev-parse', w.commitSha + '^'), v2);
  }
  assert.match(dirty.errorMessage!, /^Host whitespace\/CRLF check failed:/);
  assert.match(post.errorMessage!, /^Host whitespace\/CRLF check failed:/);
  assert.equal(post.verifyResult?.exitCode, 0);
  assert.equal(both.errorMessage, 'verifyCommand exited with code 3.');
  assert.equal(clean.status, 'completed', clean.errorMessage ?? '');
  assert.equal(clean.whitespaceCheck?.ok, true);
  assert.equal(disabled.status, 'completed');
  assert.equal(disabled.whitespaceCheck, null);
  assert.deepEqual(card.workers.map(w => w.whitespaceOk), [false, true, false, false, null]);
  assert.deepEqual(view.workers[0].whitespaceCheck, dirty.whitespaceCheck);
  assert.match(h.transcript(dirty), /Host whitespace\/CRLF check: .*trailing whitespace/);
  assert.match(wake!.text, /"whitespaceCheck"/);
  assert.equal(git(h.repo, 'rev-parse', 'HEAD'), v2);
});
