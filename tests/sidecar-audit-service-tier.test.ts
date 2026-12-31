import assert from 'node:assert/strict';
import {ChildProcess} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import type {IncomingMessage, ServerResponse} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, {type TestContext} from 'node:test';
import {runInNewContext} from 'node:vm';
import type {Config, WorkerPoolConfig} from '../src/config.ts';
import {closeContentReadStores} from '../src/content-storage.ts';
import {handleManagerChatControlRoute} from '../src/manager-chat-control-routes.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {SidecarAuditService} from '../src/sidecar-audit.ts';
import {resolveAuditTargetSync} from '../src/sidecar-audit-context.ts';
import {createDefaultEngineExecutor, type SidecarEngineExecInput} from '../src/sidecar-audit-exec.ts';
import type {StartSidecarAuditRequest} from '../src/sidecar-audit-schema.ts';
import {readStorageRange} from '../src/storage-codec.ts';
import {Store} from '../src/store.ts';
import type {Engine, Profile} from '../src/types.ts';
import type {WorkerServiceTier} from '../src/worker-pool-constants.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function config(root: string, workerPool?: WorkerPoolConfig): Config {
  return {
    runtime: path.join(root, 'state'), work: path.join(root, 'work'), cache: path.join(root, 'cache'),
    projects: path.join(root, 'projects'), kit: root, userRoot: root, assets: root, workerPool,
    node: process.execPath, codex: 'codex', claude: 'claude', gemini: 'agy', powershell: 'pwsh', python: 'python',
    host: '127.0.0.1', port: 47830, managerPort: 47831, testMode: true,
  };
}

function profileFor(root: string, engine: Engine, local = false): Profile {
  const model = {codex: 'gpt-6.2-astra', gemini: 'gemini-4-neon', claude: 'claude-opus-4-6'}[engine];
  const id = '.' + engine;
  return {id, engine, local, path: path.join(root, id), model, effort: 'high', hasLogin: true};
}

function resolveTarget(pool: WorkerPoolConfig, options: {
  engine?: Engine; local?: boolean; model?: string; parent?: {id?: string; project?: string}; serviceTier?: WorkerServiceTier;
} = {}) {
  const {engine = 'codex', local, parent = {id: 'lane', project: 'demo'}, serviceTier} = options;
  const root = os.tmpdir();
  const profile = profileFor(root, engine, local);
  const models = [{id: profile.model, displayName: profile.model, efforts: ['high'], speedTiers: []}];
  return resolveAuditTargetSync({
    cfg: config(root, pool), allProfiles: [profile],
    parentChat: {...parent, engine: 'claude', profile: '.claude', model: 'opus'},
    requested: {engine, model: options.model ?? profile.model, serviceTier},
  }, new Map([[profile.id, {
    engine, path: profile.path, models, pooled: Boolean(pool.enabled && pool.profiles?.[profile.id]?.enabled),
  }]]));
}

test('audit tier priority is request, project audit, platform audit, project, platform, profile', () => {
  const pool: WorkerPoolConfig = {
    enabled: true,
    profiles: {'.codex': {engine: 'codex', enabled: true, weight: 10, maxConcurrent: 2, serviceTier: 'fast'}},
  };
  const tier = (serviceTier?: WorkerServiceTier) => resolveTarget(pool, {serviceTier}).serviceTier;
  assert.equal(tier(), 'fast');
  pool.defaults = {serviceTier: 'ultrafast'};
  assert.equal(tier(), 'ultrafast');
  pool.projectDefaults = {demo: {serviceTier: 'fast'}};
  assert.equal(tier(), 'fast');
  pool.defaults.roleDefaults = {audit: {serviceTier: 'ultrafast'}};
  assert.equal(tier(), 'ultrafast');
  pool.projectDefaults.demo.roleDefaults = {audit: {serviceTier: 'fast'}};
  assert.equal(tier(), 'fast');
  assert.equal(tier('ultrafast'), 'ultrafast');
  assert.equal(tier('default'), '');
  pool.enabled = false;
  assert.equal(tier(), '');
  assert.equal(tier('fast'), 'fast');
});

test('explicit default at each scope overrides faster lower layers', () => {
  const pool: WorkerPoolConfig = {
    enabled: true,
    profiles: {'.codex': {engine: 'codex', enabled: true, weight: 10, maxConcurrent: 2, serviceTier: 'fast'}},
    defaults: {serviceTier: 'default'},
  };
  assert.equal(resolveTarget(pool).serviceTier, '');
  pool.defaults = {serviceTier: 'fast'};
  pool.projectDefaults = {demo: {serviceTier: 'default'}};
  assert.equal(resolveTarget(pool).serviceTier, '');
  pool.projectDefaults.demo.serviceTier = 'fast';
  pool.defaults.roleDefaults = {audit: {serviceTier: 'default'}};
  assert.equal(resolveTarget(pool).serviceTier, '');
  pool.defaults.roleDefaults.audit = {serviceTier: 'fast'};
  pool.projectDefaults.demo.roleDefaults = {audit: {serviceTier: 'default'}};
  assert.equal(resolveTarget(pool).serviceTier, '');
});

test('fuzzy Codex alias uses personal:<id> only for projectless chats and ignores inherited properties', () => {
  const pool: WorkerPoolConfig = {
    enabled: true, defaults: {serviceTier: 'fast'},
    projectDefaults: {'personal:lane': {roleDefaults: {audit: {serviceTier: 'ultrafast'}}}},
  };
  const target = resolveTarget(pool, {parent: {id: 'lane', project: ''}, model: 'astra'});
  assert.equal(target.model, 'gpt-6.2-astra');
  assert.equal(target.serviceTier, 'ultrafast');
  assert.equal(resolveTarget(pool, {model: 'astra'}).serviceTier, 'fast');
  Object.setPrototypeOf(pool.projectDefaults!, {demo: {serviceTier: 'ultrafast'}});
  assert.equal(resolveTarget(pool).serviceTier, 'fast');
});

test('legacy callers without a project or chat ID use platform defaults', () => {
  const pool: WorkerPoolConfig = {
    enabled: true, defaults: {serviceTier: 'fast'},
    projectDefaults: {'personal:undefined': {serviceTier: 'ultrafast'}},
  };
  assert.equal(resolveTarget(pool, {parent: {}}).serviceTier, 'fast');
});

test('Gemini, Claude and local Codex ignore both requested and inherited tiers', () => {
  const pool: WorkerPoolConfig = {enabled: true, defaults: {serviceTier: 'fast'}};
  for (const engine of ['gemini', 'claude', 'codex'] as const) {
    for (const serviceTier of [undefined, 'ultrafast'] as const) {
      const target = resolveTarget(pool, {engine, local: engine === 'codex', serviceTier});
      assert.equal(target.engine, engine);
      assert.equal(target.serviceTier, '', engine);
    }
  }
});

const success = {stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};

for (const [engine, local, serviceTier, expected] of [
  ['codex', false, 'fast', 'fast'],
  ['codex', false, 'ultrafast', 'ultrafast'],
  ['codex', false, 'default', ''],
  ['codex', false, '', ''],
  ['codex', false, undefined, ''],
  ['codex', true, 'fast', ''],
  ['claude', false, 'fast', ''],
  ['gemini', false, 'ultrafast', ''],
] as const) {
  const label = serviceTier === '' ? 'empty' : serviceTier ?? 'omitted';
  test(`audit CLI arguments for ${local ? 'local ' : ''}${engine} with tier ${label}`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-cli-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const profile = profileFor(root, engine, local);
    const calls: string[][] = [];
    const execute = createDefaultEngineExecutor(config(root), async ({args}) => {
      calls.push(args);
      return success;
    });
    await execute({
      engine, profile, serviceTier, model: profile.model, effort: 'high', auditId: 'tier-test',
      cwd: root, scratchRoot: root, prompt: 'Check changes', timeoutMs: 1000, signal: new AbortController().signal,
    });
    assert.equal(calls.length, 1);
    const [args] = calls;
    assert.ok(!args.some(arg => arg.includes('service_tier')));
    assert.equal(args.filter(arg => arg.startsWith('--service-tier')).length, expected ? 1 : 0);
    if (expected) {
      const index = args.indexOf('--model');
      assert.deepEqual(args.slice(index, index + 4), ['--model', profile.model, '--service-tier', expected]);
    }
  });
}

const request = {engine: 'codex', goal: 'Review changes'} as const;
const conflict = {status: 409, code: 'AUDIT_IDEMPOTENCY_CONFLICT'};

function auditFixture(t: TestContext, local = false) {
  // The service probes even a plain directory with git rev-parse. Keep the probe in process.
  const child = ChildProcess.prototype as ChildProcess & {spawn: (options: {file: string}) => number};
  const attempted: string[] = [];
  t.mock.method(child, 'spawn', ({file}: {file: string}) => {
    attempted.push(file);
    throw new Error('No subprocesses in audit tests');
  });
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'audit-tier-'));
  const cfg = config(root, {enabled: true, projectDefaults: {demo: {roleDefaults: {audit: {serviceTier: 'fast'}}}}});
  const cwd = path.join(root, 'project');
  for (const dir of [cfg.work, cfg.runtime, cfg.cache, cwd]) fs.mkdirSync(dir);
  const store = new Store(path.join(root, 'test.sqlite'));
  const workspaceMail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, workspaceMail);
  const chat = store.create({
    title: 'Review', project: 'demo', entity: 'Lead', entityId: 'demo-lead', cwd,
    engine: 'claude', profile: '.claude', model: 'opus', effort: 'high', status: 'running',
  });
  const executions: SidecarEngineExecInput[] = [];
  const starts: Record<string, unknown>[] = [];
  const service = new SidecarAuditService({
    cfg, store, workspaceMail, ownerTasks, allProfiles: () => [profileFor(root, 'codex', local)],
    isLaneStopped: () => false, isProjectStopped: () => false, notify() {}, triggerPump() {},
    event(_id, type, title, data) {
      if (type === 'audit' && title.startsWith('Audit started')) starts.push(data);
    },
    async execEngine(input) {
      executions.push(input);
      return {...success, rawOutput: JSON.stringify({verdict: 'approved', summary: 'Clean', findings: []})};
    },
  });
  t.after(async () => {
    await service.shutdown();
    store.close();
    closeContentReadStores();
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 3});
    assert.deepEqual(attempted.filter(bin => bin !== 'git'), []);
  });
  const start = (options: Partial<StartSidecarAuditRequest>) =>
    service.start({conversationId: chat.id, initiator: 'owner', request: {...request, ...options}});
  const finish = async (id: string) => {
    await t.waitFor(() => assert.equal(service.activeGlobalCount(), 0), {interval: 10, timeout: 5000});
    const record = service.get(id);
    assert.ok(record);
    assert.equal(record.status, 'completed', record.errorMessage ?? '');
    assert.equal(record.verdictKind, 'approved');
    return record;
  };
  const transcriptHeader = (attachmentId: string | null) => {
    assert.ok(attachmentId);
    const file = store.attachment(attachmentId);
    const transcript = readStorageRange(file.path, file.storage, 0, file.size).toString('utf8');
    return transcript.split('\n').find(line => line.startsWith('Engine/Profile/Model:'));
  };
  return {cfg, store, workspaceMail, ownerTasks, chat, service, executions, starts, start, finish, transcriptHeader};
}

test('invalid serviceTier fails with 400 before reserving or persisting an audit', async t => {
  const {start, service, chat, executions} = auditFixture(t);
  for (const raw of ['priority', 'fast\n', '', 1, null]) {
    await assert.rejects(start({serviceTier: raw as WorkerServiceTier}), {
      status: 400, code: 'WORKER_REQUEST_INVALID', message: /serviceTier/,
    });
  }
  assert.equal(service.activeGlobalCount(), 0);
  assert.deepEqual(service.listForConversation(chat.id), []);
  assert.equal(executions.length, 0);
});

test('omitted tier retains legacy v1 and v2 hashes and recognizes intermediate v2 retries', async t => {
  const {start, finish, chat, store, executions} = auditFixture(t);
  const legacy = {
    engine: 'codex', profile: '', model: '', effort: '', goal: 'Review changes', scope: '', criteria: [], focusFiles: [],
  };
  const digest = (value: object) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const workdir = process.platform === 'win32' ? chat.cwd.toLowerCase() : chat.cwd;
  const v1 = await start({key: 'legacy-v1'});
  const first = await finish(v1.record.id);
  assert.equal(first.requestHash, digest(legacy));
  assert.equal(Object.hasOwn(first.request, 'serviceTier'), false);
  assert.equal((await start({key: 'legacy-v1'})).duplicate, true);
  await assert.rejects(start({key: 'legacy-v1', serviceTier: 'default'}), conflict);
  store.db.prepare('UPDATE audit_runs SET request_hash = ? WHERE id = ?')
    .run(digest({...legacy, workdir, timeoutSeconds: null}), first.id);
  assert.equal((await start({key: 'legacy-v1'})).duplicate, true);

  const options = {key: 'legacy-v2', workdir: chat.cwd, timeoutSeconds: 120};
  const v2 = await start(options);
  const second = await finish(v2.record.id);
  assert.equal(second.requestHash, digest({...legacy, workdir, timeoutSeconds: 120}));
  assert.equal((await start(options)).duplicate, true);
  await assert.rejects(start({...options, serviceTier: 'fast'}), conflict);
  assert.equal(executions.length, 2);
});

test('normalized tiers deduplicate concurrent and persisted starts and conflict on tier changes', async t => {
  const {start, finish, executions} = auditFixture(t);
  const key = 'tier-retry';
  const [first, retry] = await Promise.all([
    start({key, serviceTier: ' FAST ' as WorkerServiceTier}),
    start({key, serviceTier: 'fast'}),
  ]);
  assert.equal(first.duplicate, false);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.record.id, first.record.id);
  const saved = await finish(first.record.id);
  assert.equal(saved.request.serviceTier, 'fast');
  assert.equal((await start({key, serviceTier: 'fast'})).duplicate, true);
  for (const serviceTier of ['ultrafast', 'default', undefined] as const) {
    await assert.rejects(start({key, serviceTier}), conflict);
  }
  assert.equal(executions.length, 1);
});

test('resolved tier reaches the executor, start event and transcript only when effective', async t => {
  const {start, finish, executions, starts, transcriptHeader} = auditFixture(t);
  for (const [serviceTier, expected] of [[undefined, 'fast'], ['ultrafast', 'ultrafast'], ['default', '']] as const) {
    const {record} = await start({serviceTier});
    const saved = await finish(record.id);
    assert.equal(saved.request.serviceTier, serviceTier);
    assert.equal(executions.at(-1)?.serviceTier, expected);
    const event = starts.find(data => data.auditId === record.id);
    assert.ok(event);
    assert.equal(Object.hasOwn(event, 'serviceTier'), Boolean(expected));
    assert.equal(event.serviceTier, expected || undefined);
    assert.equal(transcriptHeader(saved.transcriptAttachmentId),
      'Engine/Profile/Model: codex / .codex / gpt-6.2-astra (gpt-6.2-astra) effort=high' +
      (expected ? ' serviceTier=' + expected : ''));
  }
});

test('local Codex retains the request but omits the tier from execution, event and transcript', async t => {
  const {start, finish, executions, starts, transcriptHeader} = auditFixture(t, true);
  const {record} = await start({serviceTier: 'ultrafast'});
  const saved = await finish(record.id);
  assert.equal(saved.request.serviceTier, 'ultrafast');
  assert.equal(executions[0].serviceTier, '');
  assert.equal(Object.hasOwn(starts[0], 'serviceTier'), false);
  assert.equal(transcriptHeader(saved.transcriptAttachmentId),
    'Engine/Profile/Model: codex / .codex / gpt-6.2-astra (gpt-6.2-astra) effort=none');
});

for (const [route, initiator, serviceTier] of [
  ['start_audit', 'agent', 'ultrafast'],
  ['audits', 'owner', 'default'],
] as const) {
  test(`POST ${route} forwards serviceTier from the ${initiator} to audit execution`, async t => {
    const {cfg, store, workspaceMail, ownerTasks, chat, service, executions, finish} = auditFixture(t);
    if (initiator === 'agent') {
      store.enqueue(chat.id, 'owner-input', 'Review changes', []);
      store.patchMessage('owner-input', {status: 'accepted', nativeTurnId: 'review-turn'});
      const task = ownerTasks.create(chat.id, 'review-task', 'Review', request.goal);
      ownerTasks.bind(chat.id, 'owner-input');
      store.update(chat.id, {activeTaskId: task.id, status: 'running'});
    }
    const ctx = createTestManagerContext({
      cfg, store, workspaceMail, ownerTasks, sidecarAudit: service, body: async () => ({...request, serviceTier}),
    });
    const req = {method: 'POST', headers: {}, socket: {remoteAddress: '127.0.0.1'}} as IncomingMessage;
    let response = '';
    const res = {
      writeHead(status: number) { assert.equal(status, 202); },
      end(data: Buffer) { response = data.toString(); },
    } as unknown as ServerResponse;
    const parts = [initiator === 'agent' ? 'internal' : 'api', 'conversations', chat.id, route];
    const handled = initiator === 'agent'
      ? await handleManagerInternalRoute(req, res, new URL('http://127.0.0.1/' + parts.join('/')), parts, ctx)
      : await handleManagerChatControlRoute(req, res, parts, chat.id, chat, ctx);
    assert.equal(handled, true);
    const {auditId}: {auditId: string} = JSON.parse(response);
    const record = await finish(auditId);
    assert.equal(record.initiator, initiator);
    assert.equal(record.request.serviceTier, serviceTier);
    assert.equal(executions[0].serviceTier, serviceTier === 'default' ? '' : serviceTier);
  });
}

test('MCP start_audit advertises the optional Codex serviceTier enum', () => {
  const source = fs.readFileSync(new URL('../scripts/task-mcp.mjs', import.meta.url), 'utf8');
  // Evaluate the tool definitions without starting the stdio transport.
  const definitions = source.slice(source.indexOf('const planItemSchema'), source.indexOf('function reply('));
  const schema: {properties: {serviceTier: {type: string; enum: string[]}}; required: string[]} =
    runInNewContext(definitions + '\ntools.find(tool => tool.name === "start_audit").inputSchema');
  assert.equal(schema.properties.serviceTier.type, 'string');
  assert.deepEqual([...schema.properties.serviceTier.enum], ['default', 'fast', 'ultrafast']);
  assert.ok(!schema.required.includes('serviceTier'));
});
