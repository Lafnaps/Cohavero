import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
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
import {WorkerPoolService, type WorkerPoolDeps} from '../src/worker-pool.ts';
import type {WorkerEngineExecInput} from '../src/worker-pool-exec.ts';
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

function harness(t: TestContext, deps: Pick<WorkerPoolDeps, 'execWorker' | 'verifyRunner' | 'platform'>) {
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
    cfg, store, workspaceMail, ownerTasks, allProfiles: () => [profile],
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
  return {repo, pool, cfg, chat, workspaceMail, ownerTasks, service, store, events, start, finish, transcript};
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
  assert.equal(omitted.workers[0].baseRefExplicit, false);
  assert.equal(omitted.workers[0].linkIgnoredDirsExplicit, false);
  assert.equal(omitted.workers[0].engineExplicit, false);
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

test('MCP advertises inherited defaults at both levels and the tool idle timeout on each worker', () => {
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
  }
  for (const schema of [single, item]) {
    const {type, minimum, maximum} = schema.toolIdleTimeoutSeconds;
    assert.deepEqual([type, minimum, maximum], ['integer', 60, 1800]);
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
