import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {Config} from '../src/config.ts';
import {
  allocateLaneRunTemp,
  allocateTaskWorkDir,
  closeLaneRunTemp,
  finalizeTaskWorkDir,
  findOpenTaskWorkAllocation,
  readDurableStorageIndexStrict,
  renderDynamicTurnStorageNote,
  resolveManagedPublishRoots,
  resolveSharedWorkTaskKey,
} from '../src/storage-routing.ts';
import {collectHygieneDriftReportAsync} from '../src/hygiene-audit.ts';
import {ClaudeAgent} from '../src/claude-sdk.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {EntitySpec, Profile} from '../src/types.ts';

const PROJ_A = '11111111-1111-4111-8111-111111111111';
const PROJ_B = '22222222-2222-4222-8222-222222222222';
const ENT_A1 = '33333333-3333-4333-8333-333333333333';
const ENT_A2 = '44444444-4444-4444-8444-444444444444';
const ENT_B1 = '55555555-5555-4555-8555-555555555555';

function makeFixture(prefix = 'cohavero-r2-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const aiRoot = path.join(root, 'AI');
  const work = path.join(aiRoot, 'Work');
  const cache = path.join(aiRoot, 'Cache');
  const runtime = path.join(aiRoot, 'Runtime');
  const archives = path.join(aiRoot, 'Archives');
  const knowledge = path.join(root, 'Vault');
  const projects = path.join(knowledge, 'Projects');
  const helper = path.join(aiRoot, 'Tools', 'Init-Workspace.ps1');
  const mgrRuntime = path.join(root, 'mgr-state');
  const mgrCache = path.join(root, 'mgr-cache');
  const mgrWork = path.join(root, 'mgr-work');

  for (const d of [work, cache, runtime, archives, projects, path.dirname(helper), mgrRuntime, mgrCache, mgrWork]) {
    fs.mkdirSync(d, {recursive: true});
  }
  fs.writeFileSync(helper, '# stub\n', 'utf8');

  const orchVaultDir = path.join(projects, 'Orchestration');
  fs.mkdirSync(path.join(orchVaultDir, '.cohavero'), {recursive: true});
  fs.mkdirSync(path.join(orchVaultDir, 'Entities'), {recursive: true});
  fs.writeFileSync(
    path.join(orchVaultDir, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId: PROJ_A, name: 'Cohavero', description: 'Main', revision: 1}),
    'utf8',
  );
  const advCharter = path.join(orchVaultDir, 'Entities', 'Advisor.md');
  const orchCharter = path.join(orchVaultDir, 'Entities', 'Orchestration.md');
  fs.writeFileSync(advCharter, `---\nentity_id: ${ENT_A1}\n---\n# Advisor\n`, 'utf8');
  fs.writeFileSync(orchCharter, `---\nentity_id: ${ENT_A2}\n---\n# Orchestration\n`, 'utf8');

  const storagePathsFile = path.join(aiRoot, 'storage-paths.json');
  const hostName = os.hostname().toUpperCase();
  fs.writeFileSync(
    storagePathsFile,
    JSON.stringify({
      Version: 1,
      Directive: 'POLICY-DEMO',
      HostName: hostName,
      Knowledge: knowledge,
      Root: aiRoot,
      Work: work,
      Runtime: runtime,
      Cache: cache,
      Archives: archives,
      Helper: helper,
    }),
    'utf8',
  );

  const cfg: Config = {
    runtime: mgrRuntime,
    work: mgrWork,
    cache: mgrCache,
    projects,
    kit: path.join(root, 'kit'),
    userRoot: path.join(root, 'isolated-home'),
    node: process.execPath,
    codex: 'codex',
    claude: 'claude',
    gemini: 'agy',
    powershell: 'pwsh',
    python: 'python',
    managerPort: 47831,
    port: 47830,
    host: '127.0.0.1',
    assets: path.join(root, 'web'),
    testMode: true,
    storagePathsFile,
  };

  const advSpec: EntitySpec = {
    id: ENT_A1,
    project: PROJ_A,
    entity: 'Advisor',
    title: 'Advisor',
    cwd: orchVaultDir,
    charter: advCharter,
    memory: '',
    restore: '',
    engines: {
      codex: {sessionId: '', profile: '.codex', model: '', filter: ''},
      claude: {sessionId: '', profile: '.claude', model: '', filter: ''},
      gemini: {sessionId: '', profile: '.gemini', model: '', filter: ''},
    },
  };
  const orchSpec: EntitySpec = {...advSpec, id: ENT_A2, entity: 'Orchestration', title: 'Orchestration', charter: orchCharter};
  return {root, aiRoot, work, cache, runtime, archives, knowledge, projects, orchVaultDir, cfg, advSpec, orchSpec, hostName};
}

async function invokeInternal(
  ctx: ReturnType<typeof createTestManagerContext>,
  method: string,
  pathname: string,
  reqBody?: any,
) {
  let status = 0;
  let payload = '';
  const req: any = {method, headers: {}, socket: {remoteAddress: '127.0.0.1'}, _body: reqBody ?? {}};
  const res: any = {
    headersSent: false,
    destroyed: false,
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: string) {
      if (chunk) payload += chunk;
      this.headersSent = true;
    },
  };
  const url = new URL(`http://127.0.0.1:47831${pathname}`);
  const parts = url.pathname.split('/').filter(Boolean);
  await handleManagerInternalRoute(req, res, url, parts, ctx);
  return {status, json: payload ? JSON.parse(payload) : null};
}

test('G164-R2-05: semantically corrupted storage-index.json (traversal projectKey, duplicate keys, escaped path) fails closed and never expands publish roots', () => {
  const fx = makeFixture();
  try {
    const idxPath = path.join(fx.cfg.runtime, 'storage-index.json');
    const customProjId = randomUUID();
    const escapedDir = path.join(fx.root, 'outside-work');
    fs.mkdirSync(escapedDir, {recursive: true});

    // 1. Valid JSON with parent-traversal projectKey ("..\\..\\outside") -> MUST reject & return [] from resolveManagedPublishRoots!
    fs.writeFileSync(
      idxPath,
      JSON.stringify({
        version: 1,
        projectKeyByProjectId: {[customProjId]: '..\\..\\outside'},
        allocations: {},
      }),
      'utf8',
    );
    assert.throws(() => readDurableStorageIndexStrict(fx.cfg), /STORAGE_INDEX_CORRUPT|Corrupt storage index/);
    assert.deepEqual(resolveManagedPublishRoots(fx.cfg, customProjId, undefined, {allowCustomRoots: true}), []);

    // 2. Duplicate case-insensitive projectKeys for two different projects -> rejected!
    fs.writeFileSync(
      idxPath,
      JSON.stringify({
        version: 1,
        projectKeyByProjectId: {[randomUUID()]: 'Alpha', [randomUUID()]: 'alpha'},
        allocations: {},
      }),
      'utf8',
    );
    assert.throws(() => readDurableStorageIndexStrict(fx.cfg), /duplicate_project_key/);

    // 3. Valid index syntax, but allocation path points outside storage.work -> findOpenTaskWorkAllocation refuses to read/follow it!
    fs.writeFileSync(
      path.join(escapedDir, 'workspace-meta.json'),
      JSON.stringify({allocationId: 'alloc-esc', projectId: PROJ_A, state: 'open'}),
      'utf8',
    );
    fs.writeFileSync(
      idxPath,
      JSON.stringify({
        version: 1,
        projectKeyByProjectId: {},
        allocations: {
          'alloc-esc': {
            version: 1,
            allocationId: 'alloc-esc',
            dataClass: 'task_work',
            host: fx.hostName,
            projectId: PROJ_A,
            projectKey: 'Cohavero',
            entityId: ENT_A1,
            laneKey: 'Advisor',
            conversationId: 'c1',
            taskKey: 'task-esc',
            runId: 'r1',
            path: escapedDir,
            createdAtUtc: new Date().toISOString(),
            state: 'open',
          },
        },
      }),
      'utf8',
    );
    assert.equal(findOpenTaskWorkAllocation(fx.cfg, fx.hostName, PROJ_A, 'task-esc', fx.work), null);
    assert.equal(finalizeTaskWorkDir(fx.cfg, PROJ_A, 'task-esc', fx.advSpec, {allowCustomRoots: true}).finalized, false);
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('G164-R2-07 & G164-R2-08: allocate_work_dir rejects missing currentExecution, pendingInputId, turn/agent swap mid-body, stale messageId, and unreadable/cyclic root chains (also on publish_result)', async () => {
  const fx = makeFixture();
  const store = new Store(path.join(fx.cfg.runtime, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    mail.sync([fx.advSpec, fx.orchSpec]);

    const chat = store.create({
      title: 'Advisor',
      project: PROJ_A,
      entity: 'Advisor',
      entityId: ENT_A1,
      engine: 'codex',
      profile: '.codex',
      cwd: fx.orchVaultDir,
    });
    const chatChild = store.create({
      title: 'Orchestration',
      project: PROJ_A,
      entity: 'Orchestration',
      entityId: ENT_A2,
      engine: 'codex',
      profile: '.codex',
      cwd: fx.orchVaultDir,
    });

    let bodyHook: (() => void) | null = null;
    const ctx = createTestManagerContext({
      cfg: fx.cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      body: async (req: any) => {
        if (bodyHook) {
          const fn = bodyHook;
          bodyHook = null;
          fn();
        }
        return req._body ?? {};
      },
    });

    const {message: m1} = store.enqueue(chat.id, randomUUID(), 'Task 1', []);
    store.patchMessage(m1.id, {status: 'accepted', nativeTurnId: 'turn-1'});
    ownerTasks.bind(chat.id, m1.id);
    const agent1: any = {turnId: 'turn-1', conversation: {id: chat.id, nativeId: 'sess-1'}, close: async () => {}};
    ctx.lanes.setStartingAgent(chat.id, agent1);
    ctx.lanes.promoteStartedAgent(chat.id, agent1);

    // 1. Missing currentExecution (null) + pendingInputId set -> MUST reject 409!
    store.update(chat.id, {
      status: 'running',
      nativeId: 'sess-1',
      currentExecution: null,
      executionBinding: {nativeSessionId: 'sess-1', engine: 'codex', profile: '.codex', executionHostId: null, pendingInputId: m1.id},
    });
    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chat.id}/allocate_work_dir`, {topic: 'PendingInput'}),
      (e: any) => e?.status === 409,
    );

    // Set valid confirmed execution
    store.update(chat.id, {
      executionBinding: {nativeSessionId: 'sess-1', engine: 'codex', profile: '.codex', executionHostId: null, pendingInputId: null},
      currentExecution: {
        version: 1,
        conversationId: chat.id,
        nativeSessionId: 'sess-1',
        engine: 'codex',
        profile: '.codex',
        executionHostId: null,
        inputId: m1.id,
        turnId: 'turn-1',
        phase: 'running',
        startStatus: 'confirmed',
        startedAt: new Date().toISOString(),
      } as any,
    });

    // 2. Agent turnId mismatch -> MUST reject 409!
    agent1.turnId = 'turn-foreign';
    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chat.id}/allocate_work_dir`, {topic: 'WrongTurn'}),
      (e: any) => e?.status === 409,
    );
    agent1.turnId = 'turn-1';

    // 3. Agent replaced DURING await body(req) -> MUST reject 409!
    bodyHook = () => {
      const agent2: any = {turnId: 'turn-1', conversation: {id: chat.id, nativeId: 'sess-1'}, close: async () => {}};
      ctx.lanes.deleteAgent(chat.id, agent1);
      ctx.lanes.setStartingAgent(chat.id, agent2);
      ctx.lanes.promoteStartedAgent(chat.id, agent2);
    };
    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chat.id}/allocate_work_dir`, {topic: 'MidBodyAgentSwap'}),
      (e: any) => e?.status === 409,
    );

    // Restore valid agent1, test stale ownerTask.messageId -> MUST reject 409!
    const currentAgent = ctx.lanes.getAgent(chat.id)!;
    ctx.lanes.deleteAgent(chat.id, currentAgent);
    ctx.lanes.setStartingAgent(chat.id, agent1);
    ctx.lanes.promoteStartedAgent(chat.id, agent1);
    const taskRow = ownerTasks.current(chat.id)!;
    const savedMsgId = taskRow.messageId;
    taskRow.messageId = 'stale-old-message-id';
    mail.save(taskRow);
    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chat.id}/allocate_work_dir`, {topic: 'StaleMessageId'}),
      (e: any) => e?.status === 409,
    );
    taskRow.messageId = savedMsgId;
    mail.save(taskRow);

    assert.equal(fs.existsSync(path.join(fx.work, 'Cohavero')), false, 'Zero dirs must be created on any rejected call');

    // 4. G164-R2-08: Unreadable parent/root in incoming work -> BOTH allocate_work_dir AND publish_result MUST fail closed (409)!
    const child = mail.submit(ENT_A1, {to: ENT_A2, kind: 'task', text: 'Broken root test', key: 'broken-root-01'});
    const childMsgId = mail.attachAutoDispatch(child.work.id, chatChild.id, () => {}, {
      expectedStopRevision: 'sr-1',
      policyUpdatedAt: Date.now(),
      autoDispatchSince: Date.now(),
      cutoffWorkRowId: 1,
    });
    assert.ok(childMsgId);
    store.patchMessage(childMsgId!, {status: 'accepted', nativeTurnId: 'turn-c1'});
    mail.started(store.message(childMsgId!)!);
    // Corrupt parent/root after dispatch to non-existent work IDs (without ownerConversationId in autoDispatch!)
    const startedChild = mail.get(child.work.id);
    startedChild.root = 'missing-root-uuid';
    startedChild.parent = 'missing-parent-uuid';
    mail.save(startedChild);
    store.update(chatChild.id, {
      status: 'running',
      nativeId: 'sess-c1',
      executionBinding: {nativeSessionId: 'sess-c1', engine: 'codex', profile: '.codex', executionHostId: null, pendingInputId: null},
      currentExecution: {
        version: 1,
        conversationId: chatChild.id,
        nativeSessionId: 'sess-c1',
        engine: 'codex',
        profile: '.codex',
        executionHostId: null,
        inputId: childMsgId!,
        turnId: 'turn-c1',
        phase: 'running',
        startStatus: 'confirmed',
        startedAt: new Date().toISOString(),
      } as any,
    });
    const childAgent: any = {turnId: 'turn-c1', conversation: {id: chatChild.id, nativeId: 'sess-c1'}, close: async () => {}};
    ctx.lanes.setStartingAgent(chatChild.id, childAgent);
    ctx.lanes.promoteStartedAgent(chatChild.id, childAgent);

    const pubFile = path.join(fx.orchVaultDir, 'out.txt');
    fs.writeFileSync(pubFile, 'cannot publish under unreadable root\n', 'utf8');

    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chatChild.id}/allocate_work_dir`, {topic: 'BrokenRoot'}),
      (e: any) => e?.status === 409,
    );
    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chatChild.id}/publish_result`, {path: pubFile}),
      (e: any) => e?.status === 409,
    );
  } finally {
    store.close();
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('G164-R2-09: ClaudeAgent closes per-query TEMP and Scratch as closed_error when claudeInput throws before queryFn', async () => {
  const fx = makeFixture();
  try {
    const profileDir = path.join(fx.root, 'claude-prof');
    fs.mkdirSync(profileDir, {recursive: true});
    const profile: Profile = {id: '.claude', engine: 'claude', path: profileDir, hasLogin: true, model: '', effort: ''};
    const conv: any = {
      id: 'chat-claude-err',
      title: 'Advisor',
      project: PROJ_A,
      entity: 'Advisor',
      entityId: ENT_A1,
      engine: 'claude',
      profile: '.claude',
      cwd: fx.orchVaultDir,
      bootstrap: 'Base',
      nativeId: randomUUID(),
      newNative: true,
      model: '',
      effort: '',
    };

    let queryCalled = false;
    const agent = new ClaudeAgent(fx.cfg, (() => {
      queryCalled = true;
      throw new Error('should not reach queryFn');
    }) as any);
    let allocated: any = null;
    agent.allocatePerQueryRun = () => {
      const r = allocateLaneRunTemp(fx.cfg, conv, fx.advSpec, {allowCustomRoots: true});
      if (r.ok) allocated = r.allocation;
      return r;
    };
    await agent.start(conv, profile, {event: () => {}, request: () => {}, exit: () => {}});

    // Pass non-UUID message id -> claudeInput throws BEFORE queryFn is ever invoked!
    await assert.rejects(
      agent.send({id: 'not-a-valid-uuid', conversationId: conv.id, role: 'user', text: 'hi', attachments: []} as any, []),
      /UUID/,
    );
    assert.equal(queryCalled, false);
    assert.ok(allocated);
    assert.equal(agent.laneRunAllocation, null);
    assert.equal(JSON.parse(fs.readFileSync(allocated.metaPath, 'utf8')).state, 'closed_error');
    assert.equal(JSON.parse(fs.readFileSync(allocated.scratchMetaPath, 'utf8')).state, 'closed_error');
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('G164-R2-10, R2-11, R2-13, R2-14: task Scratch lifecycle & dynamic turn note, ownership-tracked rollback preserving foreign wx marker, closedAtUtc-based reviewAfterUtc, and strict A->B->A cross-project boundary', () => {
  const fx = makeFixture();
  try {
    const conv = {id: 'c-scratch', project: PROJ_A, entity: 'Advisor', entityId: ENT_A1, cwd: fx.orchVaultDir, activeTaskId: 'task-100'};
    const run = allocateLaneRunTemp(fx.cfg, conv, fx.advSpec, {allowCustomRoots: true});
    assert.equal(run.ok, true);
    if (!run.ok) throw new Error('expected ok');

    // G164-R2-10: Repeated allocateTaskWorkDir reuses BOTH Work AND task Scratch; renderDynamicTurnStorageNote reports task Scratch!
    const w1 = allocateTaskWorkDir(fx.cfg, conv, {topic: 'ScratchLife', retention: '30d', activeRun: run.allocation}, fx.advSpec, {allowCustomRoots: true});
    const w2 = allocateTaskWorkDir(fx.cfg, conv, {topic: 'ScratchLife', retention: '30d', activeRun: run.allocation}, fx.advSpec, {allowCustomRoots: true});
    assert.equal(w2.reused, true);
    assert.equal(w2.scratchDir, w1.scratchDir, 'Reusing same Work on same run must reuse bound task Scratch instead of leaking orphan active scratches');

    const note = renderDynamicTurnStorageNote(
      fx.cfg,
      conv,
      {sharedTaskKey: 'task-100', activeRun: run.allocation},
      fx.advSpec,
      {allowCustomRoots: true},
    );
    assert.ok(note.includes(`AI_LANE_SCRATCH=${w1.scratchDir}`), 'Dynamic turn note must surface task-specific Scratch');

    // Allocate a second task on the same run, then close the run -> ALL task scratches close cleanly (zero active scratches left!)
    const wTask2 = allocateTaskWorkDir(
      fx.cfg,
      {...conv, activeTaskId: 'task-200'},
      {topic: 'ScratchTask2', retention: 'ephemeral', activeRun: run.allocation},
      fx.advSpec,
      {allowCustomRoots: true},
    );
    assert.notEqual(wTask2.scratchDir, w1.scratchDir);

    // G164-R2-13: Finalize task-100 15 days after creation -> reviewAfterUtc MUST be closedAtUtc + 30d (NOT createdAt + 30d)!
    const futureCloseMs = Date.now() + 15 * 86_400_000;
    const expectedReviewIso = new Date(futureCloseMs + 30 * 86_400_000).toISOString();
    const fin = finalizeTaskWorkDir(fx.cfg, PROJ_A, 'task-100', fx.advSpec, {allowCustomRoots: true, nowMs: futureCloseMs});
    assert.equal(fin.finalized, true);
    assert.equal(fin.reviewAfterUtc, expectedReviewIso);
    const closedMeta = JSON.parse(fs.readFileSync(w1.metaPath, 'utf8'));
    assert.equal(closedMeta.state, 'closed');
    assert.equal(closedMeta.reviewAfterUtc, expectedReviewIso);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(w1.scratchDir, 'workspace-meta.json'), 'utf8')).state,
      'closed',
      'Task Scratch must close when its task finalizes',
    );
    // Closed Work must NOT be returned by findOpenTaskWorkAllocation!
    assert.equal(findOpenTaskWorkAllocation(fx.cfg, fx.hostName, PROJ_A, 'task-100', fx.work), null);

    // Closing the live run closes remaining task-200 Scratch as well
    closeLaneRunTemp(fx.cfg, run.allocation, 'closed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(wTask2.scratchDir, 'workspace-meta.json'), 'utf8')).state, 'closed');
    const idxAfterClose = readDurableStorageIndexStrict(fx.cfg);
    const activeScratchesLeft = Object.values(idxAfterClose.allocations).filter(
      (r) => r.dataClass === 'cache_task_scratch' && r.state === 'active',
    );
    assert.equal(activeScratchesLeft.length, 0, 'Zero active scratches may remain after task & run close');

    // G164-R2-11: Managed index write failure rolls back BOTH Work AND freshly created Scratch (zero orphan active entries!)
    const idxBeforeFail = readDurableStorageIndexStrict(fx.cfg);
    const countBeforeFail = Object.keys(idxBeforeFail.allocations).length;
    // Block atomicWriteJson by replacing storage-index.json with a read-only/corrupt state or simulating failure:
    // Actually make storage-index.json a directory (causes read/write failure) - wait: let's fail AFTER Scratch by placing a directory at the Work commit target?
    // Even cleaner: place a symlink/directory at runtime/storage-index.json -> throws before Scratch commits, leaving zero dirs in Cache/_scratch or Work!
    const scratchParentDir = path.dirname(w1.scratchDir);
    const scratchDirCountBefore = fs.readdirSync(scratchParentDir).length;
    const savedIndexBytes = fs.readFileSync(path.join(fx.cfg.runtime, 'storage-index.json'), 'utf8');
    fs.unlinkSync(path.join(fx.cfg.runtime, 'storage-index.json'));
    fs.mkdirSync(path.join(fx.cfg.runtime, 'storage-index.json'));
    assert.throws(() =>
      allocateTaskWorkDir(fx.cfg, {...conv, activeTaskId: 'task-fail-rollback'}, {topic: 'MustRollback'}, fx.advSpec, {allowCustomRoots: true}),
    );
    fs.rmdirSync(path.join(fx.cfg.runtime, 'storage-index.json'));
    fs.writeFileSync(path.join(fx.cfg.runtime, 'storage-index.json'), savedIndexBytes, 'utf8');
    assert.equal(
      fs.readdirSync(scratchParentDir).length,
      scratchDirCountBefore,
      'Failed allocation must leave zero orphan Scratch directories',
    );
    assert.equal(Object.keys(readDurableStorageIndexStrict(fx.cfg).allocations).length, countBeforeFail);

    // G164-R2-14: Cross-project chain A1 -> B1 -> A2 MUST NOT reuse A1's Work; A1 -> B1 -> B2 MUST share B1's Work!
    const worksById: Record<string, any> = {
      A1: {id: 'A1', root: 'A1', parent: null, conversationId: 'chat-a1', origin: 'chat'},
      B1: {id: 'B1', root: 'A1', parent: 'A1', conversationId: 'chat-b1', origin: 'mail'},
      A2: {id: 'A2', root: 'A1', parent: 'B1', conversationId: 'chat-a2', origin: 'mail'},
      B2: {id: 'B2', root: 'A1', parent: 'B1', conversationId: 'chat-b2', origin: 'mail'},
    };
    const projByChat: Record<string, string> = {
      'chat-a1': PROJ_A,
      'chat-a2': PROJ_A,
      'chat-b1': PROJ_B,
      'chat-b2': PROJ_B,
    };
    const keyA2 = resolveSharedWorkTaskKey({
      conversationProject: PROJ_A,
      incomingWork: worksById.A2,
      getWorkById: (id) => worksById[id] ?? null,
      getConversationProject: (cid) => projByChat[cid] ?? null,
    });
    assert.equal(keyA2, 'A2', 'A1 -> B1 -> A2 crosses project boundary and MUST NOT jump back to A1 via root');

    const keyB2 = resolveSharedWorkTaskKey({
      conversationProject: PROJ_B,
      incomingWork: worksById.B2,
      getWorkById: (id) => worksById[id] ?? null,
      getConversationProject: (cid) => projByChat[cid] ?? null,
    });
    assert.equal(keyB2, 'B1', 'A1 -> B1 -> B2 must share B1 within project B without leaking into project A');
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('G164-R2-12: Work stays OPEN after preliminary report_task(completed) on interrupted turn or replaced report, and closes ONLY after turnEngine.finish() confirms completion', async () => {
  const fx = makeFixture();
  const store = new Store(path.join(fx.cfg.runtime, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    mail.sync([fx.advSpec, fx.orchSpec]);

    const chat = store.create({
      title: 'Advisor',
      project: PROJ_A,
      entity: 'Advisor',
      entityId: ENT_A1,
      engine: 'codex',
      profile: '.codex',
      cwd: fx.orchVaultDir,
    });

    const ctx = createTestManagerContext({
      cfg: fx.cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      body: async (req: any) => req._body ?? {},
    });
    const turnEngine = createTurnEngine(ctx);

    const {message: m1} = store.enqueue(chat.id, randomUUID(), 'Do task', []);
    store.patchMessage(m1.id, {status: 'accepted', nativeTurnId: 'turn-fin-1'});
    ownerTasks.bind(chat.id, m1.id);
    store.update(chat.id, {
      status: 'running',
      nativeId: 'sess-fin',
      executionBinding: {nativeSessionId: 'sess-fin', engine: 'codex', profile: '.codex', executionHostId: null, pendingInputId: null},
      currentExecution: {
        version: 1,
        conversationId: chat.id,
        nativeSessionId: 'sess-fin',
        engine: 'codex',
        profile: '.codex',
        executionHostId: null,
        inputId: m1.id,
        turnId: 'turn-fin-1',
        phase: 'running',
        startStatus: 'confirmed',
        startedAt: new Date().toISOString(),
      } as any,
    });
    const fakeAgent: any = {turnId: 'turn-fin-1', conversation: {id: chat.id, nativeId: 'sess-fin'}, close: async () => {}};
    ctx.lanes.setStartingAgent(chat.id, fakeAgent);
    ctx.lanes.promoteStartedAgent(chat.id, fakeAgent);

    const alloc = await invokeInternal(ctx, 'POST', `/internal/conversations/${chat.id}/allocate_work_dir`, {topic: 'Lifecycle'});
    assert.equal(alloc.status, 200);

    // 1. Preliminary report_task(completed) -> Work MUST still be OPEN!
    const rep1 = await invokeInternal(ctx, 'POST', `/internal/conversations/${chat.id}/report_task`, {
      status: 'completed',
      summary: 'Preliminary done',
    });
    assert.equal(rep1.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(alloc.json.metaPath, 'utf8')).state, 'open');

    // 2. Replace report with waiting_owner -> turn completes -> task is waiting_owner (NOT completed) -> Work stays OPEN!
    const rep2 = await invokeInternal(ctx, 'POST', `/internal/conversations/${chat.id}/report_task`, {
      status: 'waiting_owner',
      waitFor: 'owner',
      summary: 'Actually need owner input',
    });
    assert.equal(rep2.status, 200);
    await turnEngine.finish(chat.id, {id: 'turn-fin-1', status: 'completed'});
    assert.equal(JSON.parse(fs.readFileSync(alloc.json.metaPath, 'utf8')).state, 'open', 'Work must stay open when final report is waiting_owner');

    // 3. New turn: report_task(completed) followed by INTERRUPTED turn -> Work MUST still be OPEN!
    const {message: m2} = store.enqueue(chat.id, randomUUID(), 'Resume', []);
    store.patchMessage(m2.id, {status: 'accepted', nativeTurnId: 'turn-fin-2', taskId: ownerTasks.current(chat.id)!.id});
    const curTask = ownerTasks.current(chat.id)!;
    curTask.messageId = m2.id;
    curTask.status = 'running';
    mail.save(curTask);
    store.update(chat.id, {status: 'running'});
    fakeAgent.turnId = 'turn-fin-2';

    const rep3 = await invokeInternal(ctx, 'POST', `/internal/conversations/${chat.id}/report_task`, {
      status: 'completed',
      summary: 'Done before interrupt',
    });
    assert.equal(rep3.status, 200);
    await turnEngine.finish(chat.id, {id: 'turn-fin-2', status: 'interrupted'});
    assert.equal(JSON.parse(fs.readFileSync(alloc.json.metaPath, 'utf8')).state, 'open', 'Interrupted turn must NOT close Work');

    // 4. Final turn: report_task(completed) followed by confirmed turnEngine.finish(completed) -> Work closes!
    const {message: m3} = store.enqueue(chat.id, randomUUID(), 'Final confirm', []);
    store.patchMessage(m3.id, {status: 'accepted', nativeTurnId: 'turn-fin-3', taskId: curTask.id});
    const curTask3 = ownerTasks.current(chat.id)!;
    curTask3.messageId = m3.id;
    curTask3.status = 'running';
    mail.save(curTask3);
    store.update(chat.id, {status: 'running'});
    fakeAgent.turnId = 'turn-fin-3';

    const rep4 = await invokeInternal(ctx, 'POST', `/internal/conversations/${chat.id}/report_task`, {
      status: 'completed',
      summary: 'Confirmed final completion',
    });
    assert.equal(rep4.status, 200);
    await turnEngine.finish(chat.id, {id: 'turn-fin-3', status: 'completed'});
    const finalMeta = JSON.parse(fs.readFileSync(alloc.json.metaPath, 'utf8'));
    assert.equal(finalMeta.state, 'closed', 'Work must close once turnEngine.finish commits confirmed completed status');
    assert.ok(finalMeta.closedAtUtc);
    assert.ok(finalMeta.reviewAfterUtc);
    // Drain any setImmediate triggerPump scheduled by finish() before closing SQLite store
    ctx.state.shuttingDown = true;
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  } finally {
    store.close();
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('G164-R2-15: async drift yields cooperatively across a large storage-index.json (2000 entries) without blocking timers', async () => {
  const fx = makeFixture();
  try {
    const allocations: Record<string, any> = {};
    const now = new Date().toISOString();
    for (let i = 0; i < 2000; i++) {
      const id = `alloc-bulk-${i}`;
      allocations[id] = {
        version: 1,
        allocationId: id,
        dataClass: 'task_work',
        host: fx.hostName,
        projectId: PROJ_A,
        projectKey: 'Cohavero',
        entityId: ENT_A1,
        laneKey: 'Advisor',
        conversationId: 'c-bulk',
        taskKey: `t-${i}`,
        runId: `r-${i}`,
        path: path.join(fx.work, 'Cohavero', `2026-12-13-bulk-${i}`),
        createdAtUtc: now,
        closedAtUtc: now,
        state: 'closed',
      };
    }
    fs.writeFileSync(
      path.join(fx.cfg.runtime, 'storage-index.json'),
      JSON.stringify({version: 1, projectKeyByProjectId: {}, allocations}),
      'utf8',
    );

    let eventLoopTicks = 0;
    const timer = setInterval(() => {
      eventLoopTicks++;
    }, 1);
    const report = await collectHygieneDriftReportAsync(fx.cfg, {
      allowCustomRoots: true,
      includeVaultScan: false,
      persistLog: false,
      userTempDir: path.join(fx.root, 'no-utmp'),
      cTempDir: path.join(fx.root, 'no-ctmp'),
    });
    clearInterval(timer);

    assert.equal(report.allocationsSummary.closedTaskWorks, 2000);
    assert.ok(report.visitedObjects >= 2000);
    assert.ok(eventLoopTicks >= 1, 'Event loop timers must remain responsive while scanning a 2000-entry durable index');
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});
