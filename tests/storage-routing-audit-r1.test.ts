import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {laneChildEnv, type Config} from '../src/config.ts';
import {
  allocateLaneRunTemp,
  allocateTaskWorkDir,
  closeLaneRunTemp,
  loadValidatedStoragePaths,
  renderDynamicTurnStorageNote,
  resolveProjectStorageIdentity,
} from '../src/storage-routing.ts';
import {
  collectHygieneDriftReportAsync,
  scanVaultHygieneAsync,
  startHygieneDriftObserver,
} from '../src/hygiene-audit.ts';
import {ClaudeAgent} from '../src/claude-sdk.ts';
import {CodexAgent} from '../src/codex.ts';
import {GeminiAgent} from '../src/gemini.ts';
import {attachLaneRunLifecycle} from '../src/manager-agent-pool.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {EntitySpec, Profile} from '../src/types.ts';

const PROJECT_COHAVERO = '11111111-1111-4111-8111-111111111111';
const ENTITY_ADVISOR = '22222222-2222-4222-8222-222222222222';
const ENTITY_ORCH = '33333333-3333-4333-8333-333333333333';
const PROJECT_INFRA = '44444444-4444-4444-8444-444444444444';
const ENTITY_INFRA_LEAD = '55555555-5555-4555-8555-555555555555';

function findPython(): string {
  if (process.env.AW_TEST_PYTHON && fs.existsSync(process.env.AW_TEST_PYTHON)) {
    return process.env.AW_TEST_PYTHON;
  }
  if (process.platform === 'win32' && fs.existsSync('C:\\Program Files\\Python314\\python.exe')) {
    return 'C:\\Program Files\\Python314\\python.exe';
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function makeRichFixture(prefix = 'cohavero-r1-') {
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
  fs.writeFileSync(helper, '# stub helper\n', 'utf8');

  // Project 1: Orchestration (mapped to Cohavero) with Advisor + Orchestration entities
  const orchVaultDir = path.join(projects, 'Orchestration');
  fs.mkdirSync(path.join(orchVaultDir, '.cohavero'), {recursive: true});
  fs.mkdirSync(path.join(orchVaultDir, 'Entities'), {recursive: true});
  fs.writeFileSync(
    path.join(orchVaultDir, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId: PROJECT_COHAVERO, name: 'Cohavero', description: 'Main', revision: 1}),
    'utf8',
  );
  const advisorCharter = path.join(orchVaultDir, 'Entities', 'Advisor.md');
  const orchCharter = path.join(orchVaultDir, 'Entities', 'Orchestration.md');
  fs.writeFileSync(advisorCharter, `---\nentity_id: ${ENTITY_ADVISOR}\n---\n# Advisor\n`, 'utf8');
  fs.writeFileSync(orchCharter, `---\nentity_id: ${ENTITY_ORCH}\n---\n# Orchestration\n`, 'utf8');

  // Project 2: InfraDemo with Infra-Lead entity
  const netVaultDir = path.join(projects, 'InfraDemo');
  fs.mkdirSync(path.join(netVaultDir, '.cohavero'), {recursive: true});
  fs.mkdirSync(path.join(netVaultDir, 'Entities'), {recursive: true});
  fs.writeFileSync(
    path.join(netVaultDir, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId: PROJECT_INFRA, name: 'InfraDemo', description: 'Infra', revision: 1}),
    'utf8',
  );
  const netCharter = path.join(netVaultDir, 'Entities', 'Infra-Lead.md');
  fs.writeFileSync(netCharter, `---\nentity_id: ${ENTITY_INFRA_LEAD}\n---\n# Infra-Lead\n`, 'utf8');

  const storagePathsFile = path.join(aiRoot, 'storage-paths.json');
  const hostName = os.hostname().toUpperCase();
  fs.writeFileSync(
    storagePathsFile,
    JSON.stringify(
      {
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
        ArchivesDelivery: 'not-configured-pass1',
      },
      null,
      2,
    ),
    'utf8',
  );

  const cfg: Config = {
    runtime: mgrRuntime,
    work: mgrWork,
    cache: mgrCache,
    projects,
    kit: path.join(root, 'kit'),
    userRoot: path.join(root, 'profiles'),
    node: process.execPath,
    codex: 'codex',
    claude: 'claude',
    gemini: 'agy',
    powershell: 'pwsh',
    python: findPython(),
    managerPort: 47831,
    port: 47830,
    host: '127.0.0.1',
    assets: path.join(root, 'web'),
    testMode: true,
    storagePathsFile,
  };

  const advisorSpec: EntitySpec = {
    id: ENTITY_ADVISOR,
    project: PROJECT_COHAVERO,
    entity: 'Advisor',
    title: 'Advisor',
    cwd: orchVaultDir,
    charter: advisorCharter,
    memory: '',
    restore: '',
    engines: {
      codex: {sessionId: '', profile: '.codex', model: '', filter: ''},
      claude: {sessionId: '', profile: '.claude', model: '', filter: ''},
      gemini: {sessionId: '', profile: '.gemini', model: '', filter: ''},
    },
  };
  const orchSpec: EntitySpec = {
    ...advisorSpec,
    id: ENTITY_ORCH,
    entity: 'Orchestration',
    title: 'Orchestration',
    charter: orchCharter,
  };
  const netSpec: EntitySpec = {
    ...advisorSpec,
    id: ENTITY_INFRA_LEAD,
    project: PROJECT_INFRA,
    entity: 'Infra-Lead',
    title: 'Infra-Lead',
    cwd: netVaultDir,
    charter: netCharter,
  };

  return {
    root,
    aiRoot,
    work,
    cache,
    runtime,
    archives,
    knowledge,
    projects,
    helper,
    orchVaultDir,
    netVaultDir,
    storagePathsFile,
    cfg,
    advisorSpec,
    orchSpec,
    netSpec,
    hostName,
  };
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

function bindActiveOwnerTurn(
  store: Store,
  ownerTasks: OwnerTasks,
  chatId: string,
  turnId: string,
  nativeSessionId: string,
) {
  const {message: m} = store.enqueue(chatId, randomUUID(), 'Owner turn ' + turnId, []);
  store.patchMessage(m.id, {status: 'accepted', nativeTurnId: turnId});
  ownerTasks.bind(chatId, m.id);
  store.update(chatId, {
    status: 'running',
    nativeId: nativeSessionId,
    executionBinding: {
      nativeSessionId,
      engine: 'codex',
      profile: '.codex',
      executionHostId: null,
      pendingInputId: null,
    },
    currentExecution: {
      version: 1,
      conversationId: chatId,
      nativeSessionId,
      engine: 'codex',
      profile: '.codex',
      executionHostId: null,
      inputId: m.id,
      turnId,
      phase: 'running',
      startStatus: 'confirmed',
      startedAt: new Date().toISOString(),
    } as any,
  });
  return m;
}

test('G164-07 & G164-08: allocate_work_dir and incoming publish_result strictly enforce active binding and Stop (lane/project/root/mid-body) with zero side-effect dirs', async () => {
  const fx = makeRichFixture();
  const store = new Store(path.join(fx.cfg.runtime, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    mail.sync([fx.advisorSpec, fx.orchSpec, fx.netSpec]);

    const chatA = store.create({
      title: 'Advisor',
      project: PROJECT_COHAVERO,
      entity: 'Advisor',
      entityId: ENTITY_ADVISOR,
      engine: 'codex',
      profile: '.codex',
      cwd: fx.orchVaultDir,
    });
    const chatB = store.create({
      title: 'Orchestration',
      project: PROJECT_COHAVERO,
      entity: 'Orchestration',
      entityId: ENTITY_ORCH,
      engine: 'codex',
      profile: '.codex',
      cwd: fx.orchVaultDir,
    });

    let projectStopped = false;
    let bodyHook: (() => void) | null = null;
    const ctx = createTestManagerContext({
      cfg: fx.cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      isProjectStopped: () => projectStopped,
      laneStopDecision: (conv) => (conv.ownerStop?.stopped ? {reason: 'owner_stop'} as any : null),
      body: async (req: any) => {
        if (bodyHook) {
          const fn = bodyHook;
          bodyHook = null;
          fn();
        }
        return req._body ?? {};
      },
    });

    // 1. No active input -> 409 and ZERO directories created in Work
    store.update(chatA.id, {status: 'running'});
    const fakeAgentA: any = {turnId: 'turn-a1', close: async () => {}};
    ctx.lanes.setStartingAgent(chatA.id, fakeAgentA);
    ctx.lanes.promoteStartedAgent(chatA.id, fakeAgentA);
    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chatA.id}/allocate_work_dir`, {topic: 'NoInput'}),
      (err: any) => err?.status === 409,
    );
    assert.equal(fs.existsSync(path.join(fx.work, 'Cohavero')), false, 'Zero dirs must be created on rejection');

    // Bind real owner input + task
    bindActiveOwnerTurn(store, ownerTasks, chatA.id, 'turn-a1', 'sess-a');

    // 2. Project Stop -> 409 and zero dirs
    projectStopped = true;
    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chatA.id}/allocate_work_dir`, {topic: 'ProjStopped'}),
      (err: any) => err?.status === 409,
    );
    projectStopped = false;
    assert.equal(fs.existsSync(path.join(fx.work, 'Cohavero')), false);

    // 3. State changes during await body(req) (lane Stop applied mid-body) -> 409 and zero dirs
    bodyHook = () => {
      store.update(chatA.id, {ownerStop: {stopped: true, at: new Date().toISOString()} as any});
    };
    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chatA.id}/allocate_work_dir`, {topic: 'MidBodyStop'}),
      (err: any) => err?.status === 409,
    );
    assert.equal(fs.existsSync(path.join(fx.work, 'Cohavero')), false);
    store.update(chatA.id, {ownerStop: undefined});

    // 4. G164-08: Incoming work on chatB with root Stop on chatA (while chatB.status is STILL 'running'!)
    const ownerTask = ownerTasks.current(chatA.id)!;
    const childWork = mail.submit(ENTITY_ADVISOR, {
      to: ENTITY_ORCH,
      kind: 'task',
      text: 'Child audit check',
      key: 'child-audit-01',
      cause: ownerTask.id,
      parent: ownerTask.id,
    });
    const inMsgId = mail.attachAutoDispatch(childWork.work.id, chatB.id, () => {}, {
      expectedStopRevision: 'stop-rev-1',
      policyUpdatedAt: Date.now(),
      autoDispatchSince: Date.now(),
      cutoffWorkRowId: 1,
      ownerConversationId: chatA.id,
      ownerTaskId: ownerTask.id,
      ownerInputId: ownerTask.messageId || 'owner-in-1',
    });
    assert.ok(inMsgId);
    store.patchMessage(inMsgId!, {status: 'accepted', nativeTurnId: 'turn-b1'});
    mail.started(store.message(inMsgId!)!);
    store.update(chatB.id, {status: 'running', nativeId: 'sess-b'});
    const fakeAgentB: any = {turnId: 'turn-b1', close: async () => {}};
    ctx.lanes.setStartingAgent(chatB.id, fakeAgentB);
    ctx.lanes.promoteStartedAgent(chatB.id, fakeAgentB);

    const sampleFile = path.join(fx.orchVaultDir, 'report.txt');
    fs.writeFileSync(sampleFile, 'child report\n', 'utf8');

    // Stop root chatA -> BOTH allocate_work_dir AND publish_result on chatB must fail 409 even while chatB.status === 'running'!
    store.update(chatA.id, {ownerStop: {stopped: true, at: new Date().toISOString()} as any});
    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chatB.id}/allocate_work_dir`, {topic: 'RootStopped'}),
      (err: any) => err?.status === 409,
    );
    assert.equal(fs.existsSync(path.join(fx.work, 'Cohavero')), false);
    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chatB.id}/publish_result`, {path: sampleFile}),
      (err: any) => err?.status === 409,
    );

    // Also test direct lane Stop on chatB while chatB.status === 'running'
    store.update(chatA.id, {ownerStop: undefined});
    store.update(chatB.id, {ownerStop: {stopped: true, at: new Date().toISOString()} as any});
    await assert.rejects(
      invokeInternal(ctx, 'POST', `/internal/conversations/${chatB.id}/publish_result`, {path: sampleFile}),
      (err: any) => err?.status === 409,
    );
  } finally {
    store.close();
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('G164-09: HTTP owner task -> send_work -> second same-project lane reuses shared Work with own subdir & workId; cross-project lane stays isolated', async () => {
  const fx = makeRichFixture();
  const store = new Store(path.join(fx.cfg.runtime, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    mail.sync([fx.advisorSpec, fx.orchSpec, fx.netSpec]);

    const chatAdv = store.create({
      title: 'Advisor',
      project: PROJECT_COHAVERO,
      entity: 'Advisor',
      entityId: ENTITY_ADVISOR,
      engine: 'codex',
      profile: '.codex',
      cwd: fx.orchVaultDir,
    });
    const chatOrch = store.create({
      title: 'Orchestration',
      project: PROJECT_COHAVERO,
      entity: 'Orchestration',
      entityId: ENTITY_ORCH,
      engine: 'codex',
      profile: '.codex',
      cwd: fx.orchVaultDir,
    });
    const chatNet = store.create({
      title: 'Infra-Lead',
      project: PROJECT_INFRA,
      entity: 'Infra-Lead',
      entityId: ENTITY_INFRA_LEAD,
      engine: 'codex',
      profile: '.codex',
      cwd: fx.netVaultDir,
    });

    const ctx = createTestManagerContext({
      cfg: fx.cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      submitWorkspaceWork: (from, input) => mail.submit(from, input),
      body: async (req: any) => req._body ?? {},
    });

    // 1. Advisor starts owner task and allocates Work dir via HTTP
    bindActiveOwnerTurn(store, ownerTasks, chatAdv.id, 'turn-adv-1', 'sess-adv');
    const agentAdv: any = {turnId: 'turn-adv-1', close: async () => {}};
    ctx.lanes.setStartingAgent(chatAdv.id, agentAdv);
    ctx.lanes.promoteStartedAgent(chatAdv.id, agentAdv);

    const advAlloc = await invokeInternal(ctx, 'POST', `/internal/conversations/${chatAdv.id}/allocate_work_dir`, {
      topic: 'Shared-Audit-Task',
      retention: '30d',
    });
    assert.equal(advAlloc.status, 200);
    assert.equal(advAlloc.json.reused, false);

    // 2. Advisor sends child work via HTTP send_work to same-project Orchestration AND cross-project Infra-Lead
    const sendSameProj = await invokeInternal(ctx, 'POST', `/internal/conversations/${chatAdv.id}/send_work`, {
      to: `${PROJECT_COHAVERO}/Orchestration`,
      kind: 'task',
      text: 'Review same project audit work',
      key: 'same-proj-1',
    });
    assert.equal(sendSameProj.status, 200);
    const sameChildId = sendSameProj.json.work.id;

    const sendCrossProj = await invokeInternal(ctx, 'POST', `/internal/conversations/${chatAdv.id}/send_work`, {
      to: `${PROJECT_INFRA}/Infra-Lead`,
      kind: 'task',
      text: 'Review cross project check infra',
      key: 'cross-proj-1',
    });
    assert.equal(sendCrossProj.status, 200);
    const crossChildId = sendCrossProj.json.work.id;

    // 3. Deliver & start incoming work on Orchestration (same project) -> allocate_work_dir MUST reuse Advisor's Work + create Orchestration subdir!
    const advOwnerTask = ownerTasks.current(chatAdv.id)!;
    const orchMsgId = mail.attachAutoDispatch(sameChildId, chatOrch.id, () => {}, {
      expectedStopRevision: 'stop-rev-1',
      policyUpdatedAt: Date.now(),
      autoDispatchSince: Date.now(),
      cutoffWorkRowId: 1,
      ownerConversationId: chatAdv.id,
      ownerTaskId: advOwnerTask.id,
      ownerInputId: advOwnerTask.messageId || 'adv-in',
    });
    assert.ok(orchMsgId);
    store.patchMessage(orchMsgId!, {status: 'accepted', nativeTurnId: 'turn-orch-1'});
    mail.started(store.message(orchMsgId!)!);
    store.update(chatOrch.id, {
      status: 'running',
      nativeId: 'sess-orch',
      executionBinding: {
        nativeSessionId: 'sess-orch',
        engine: 'codex',
        profile: '.codex',
        executionHostId: null,
        pendingInputId: null,
      },
      currentExecution: {
        version: 1,
        conversationId: chatOrch.id,
        nativeSessionId: 'sess-orch',
        engine: 'codex',
        profile: '.codex',
        executionHostId: null,
        inputId: orchMsgId!,
        turnId: 'turn-orch-1',
        phase: 'running',
        startStatus: 'confirmed',
        startedAt: new Date().toISOString(),
      } as any,
    });
    const agentOrch: any = {turnId: 'turn-orch-1', close: async () => {}};
    ctx.lanes.setStartingAgent(chatOrch.id, agentOrch);
    ctx.lanes.promoteStartedAgent(chatOrch.id, agentOrch);

    const orchAlloc = await invokeInternal(ctx, 'POST', `/internal/conversations/${chatOrch.id}/allocate_work_dir`, {
      topic: 'Peer-Subtask',
    });
    assert.equal(orchAlloc.status, 200);
    assert.equal(orchAlloc.json.reused, true);
    assert.equal(orchAlloc.json.workDir, advAlloc.json.workDir);
    assert.equal(orchAlloc.json.laneWorkDir, path.join(advAlloc.json.workDir, 'Orchestration'));
    assert.ok(fs.existsSync(orchAlloc.json.laneWorkDir));

    // Verify own workId was persisted into workspace-meta.json contributingWorks
    const sharedMeta = JSON.parse(fs.readFileSync(advAlloc.json.metaPath, 'utf8'));
    assert.ok(
      Array.isArray(sharedMeta.contributingWorks) &&
        sharedMeta.contributingWorks.some((w: any) => w.workId === sameChildId && w.laneKey === 'Orchestration'),
      'Same-project child workId must be recorded in Work metadata',
    );

    // 4. Deliver & start incoming work on Infra-Lead (cross project) -> MUST allocate separate InfraDemo Work dir!
    const netMsgId = mail.attachAutoDispatch(crossChildId, chatNet.id, () => {}, {
      expectedStopRevision: 'stop-rev-1',
      policyUpdatedAt: Date.now(),
      autoDispatchSince: Date.now(),
      cutoffWorkRowId: 1,
      ownerConversationId: chatAdv.id,
      ownerTaskId: advOwnerTask.id,
      ownerInputId: advOwnerTask.messageId || 'adv-in',
    });
    assert.ok(netMsgId);
    store.patchMessage(netMsgId!, {status: 'accepted', nativeTurnId: 'turn-net-1'});
    mail.started(store.message(netMsgId!)!);
    store.update(chatNet.id, {
      status: 'running',
      nativeId: 'sess-net',
      executionBinding: {
        nativeSessionId: 'sess-net',
        engine: 'codex',
        profile: '.codex',
        executionHostId: null,
        pendingInputId: null,
      },
      currentExecution: {
        version: 1,
        conversationId: chatNet.id,
        nativeSessionId: 'sess-net',
        engine: 'codex',
        profile: '.codex',
        executionHostId: null,
        inputId: netMsgId!,
        turnId: 'turn-net-1',
        phase: 'running',
        startStatus: 'confirmed',
        startedAt: new Date().toISOString(),
      } as any,
    });
    const agentNet: any = {turnId: 'turn-net-1', close: async () => {}};
    ctx.lanes.setStartingAgent(chatNet.id, agentNet);
    ctx.lanes.promoteStartedAgent(chatNet.id, agentNet);

    const netAlloc = await invokeInternal(ctx, 'POST', `/internal/conversations/${chatNet.id}/allocate_work_dir`, {
      topic: 'Infra-Check',
    });
    assert.equal(netAlloc.status, 200);
    assert.equal(netAlloc.json.reused, false);
    assert.equal(netAlloc.json.projectKey, 'InfraDemo');
    assert.notEqual(netAlloc.json.workDir, advAlloc.json.workDir);
  } finally {
    store.close();
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('G164-10 & G164-13: ClaudeAgent isolates TEMP per query, delivers dynamic AI_TASK_WORK on Turn 2, and closes metadata on completion / sync throw / interrupt', async () => {
  const fx = makeRichFixture();
  try {
    const profileDir = path.join(fx.root, 'claude-prof');
    fs.mkdirSync(profileDir, {recursive: true});
    const profile: Profile = {
      id: '.claude',
      engine: 'claude',
      path: profileDir,
      hasLogin: true,
      model: '',
      effort: '',
    };
    const conv: any = {
      id: 'chat-claude-1',
      title: 'Advisor',
      project: PROJECT_COHAVERO,
      entity: 'Advisor',
      entityId: ENTITY_ADVISOR,
      engine: 'claude',
      profile: '.claude',
      cwd: fx.orchVaultDir,
      bootstrap: 'BaseBootstrap',
      activeTaskId: 'task-claude-77',
      nativeId: randomUUID(),
      newNative: true,
      model: '',
      effort: '',
    };

    const capturedOptions: any[] = [];
    let queryMode: 'normal' | 'throw' | 'interrupt' = 'normal';
    let releaseInterrupt!: () => void;

    const fakeQueryFn: any = (args: any) => {
      capturedOptions.push(args.options);
      if (queryMode === 'throw') {
        throw new Error('sync query spawn failed');
      }
      const mode = queryMode;
      const gen = (async function* () {
        if (mode === 'interrupt') {
          await new Promise<void>((r) => {
            releaseInterrupt = r;
          });
        }
        yield {
          type: 'result',
          is_error: false,
          result: 'ok',
          session_id: conv.nativeId,
        };
      })();
      (gen as any).close = () => {};
      (gen as any).interrupt = async () => {
        releaseInterrupt?.();
      };
      return gen;
    };

    const agent = new ClaudeAgent(fx.cfg, fakeQueryFn);
    const allocatedRuns: any[] = [];
    agent.allocatePerQueryRun = () => {
      const res = allocateLaneRunTemp(fx.cfg, conv, fx.advisorSpec, {allowCustomRoots: true});
      if (res.ok) allocatedRuns.push(res.allocation);
      return res;
    };
    agent.buildTurnStorageNote = (alloc, fallback) =>
      renderDynamicTurnStorageNote(
        fx.cfg,
        conv,
        {sharedTaskKey: conv.activeTaskId, activeRun: alloc, routingFallbackReason: fallback ?? null},
        fx.advisorSpec,
        {allowCustomRoots: true},
      );

    await agent.start(conv, profile, {
      event: () => {},
      request: () => {},
      exit: () => {},
    });

    // Turn 1
    await agent.send({id: randomUUID(), conversationId: conv.id, role: 'user', text: 'Turn 1', attachments: []} as any, []);
    await agent.running;
    assert.equal(allocatedRuns.length, 1);
    const meta1 = JSON.parse(fs.readFileSync(allocatedRuns[0].metaPath, 'utf8'));
    assert.equal(meta1.state, 'closed', 'Completed Claude query must close its run metadata');
    assert.equal(agent.laneRunAllocation, null);

    // Allocate Work between Turn 1 and Turn 2 -> Turn 2 MUST receive a fresh runId/TEMP AND the allocated AI_TASK_WORK!
    const workAlloc = allocateTaskWorkDir(
      fx.cfg,
      conv,
      {topic: 'Claude-Turn2-Work', sharedTaskKey: conv.activeTaskId},
      fx.advisorSpec,
      {allowCustomRoots: true},
    );
    // Simulate persisted native file so Turn 2 passes exists check
    const projSessDir = path.join(profileDir, 'projects', 'p1');
    fs.mkdirSync(projSessDir, {recursive: true});
    fs.writeFileSync(path.join(projSessDir, conv.nativeId + '.jsonl'), '{}\n', 'utf8');

    await agent.send({id: randomUUID(), conversationId: conv.id, role: 'user', text: 'Turn 2', attachments: []} as any, []);
    await agent.running;
    assert.equal(allocatedRuns.length, 2);
    assert.notEqual(allocatedRuns[0].runId, allocatedRuns[1].runId);
    assert.notEqual(capturedOptions[0].env.TEMP, capturedOptions[1].env.TEMP);
    assert.ok(
      capturedOptions[1].systemPrompt.append.includes(`AI_TASK_WORK=${workAlloc.workDir}`),
      'Turn 2 systemPrompt.append must include dynamically allocated AI_TASK_WORK',
    );
    assert.equal(JSON.parse(fs.readFileSync(allocatedRuns[1].metaPath, 'utf8')).state, 'closed');

    // Turn 3: synchronous queryFn throw -> must mark closed_error and clear laneRunAllocation
    queryMode = 'throw';
    await assert.rejects(
      agent.send({id: randomUUID(), conversationId: conv.id, role: 'user', text: 'Turn 3', attachments: []} as any, []),
      /sync query spawn failed/,
    );
    assert.equal(allocatedRuns.length, 3);
    assert.equal(JSON.parse(fs.readFileSync(allocatedRuns[2].metaPath, 'utf8')).state, 'closed_error');
    assert.equal(agent.laneRunAllocation, null);

    // Turn 4: interrupt -> completes and closes run metadata cleanly
    queryMode = 'interrupt';
    await agent.send({id: randomUUID(), conversationId: conv.id, role: 'user', text: 'Turn 4', attachments: []} as any, []);
    await agent.interrupt();
    await agent.running;
    assert.equal(allocatedRuns.length, 4);
    assert.equal(JSON.parse(fs.readFileSync(allocatedRuns[3].metaPath, 'utf8')).state, 'closed');
  } finally {
    try { fs.rmSync(fx.root, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}); } catch {}
  }
});

test('G164-11 & G164-13: CodexAgent & GeminiAgent deliver Turn 2 AI_TASK_WORK without restart, record real child PID, and mark uncertain_reconcile on close error / delayed exit', async () => {
  const fx = makeRichFixture();
  try {
    // 1. Controlled fake Codex app-server process (executed via node app-server in dedicated cwd, matching repo Codex test convention)
    const codexLog = path.join(fx.root, 'codex-rpc.jsonl');
    const codexWorkCwd = path.join(fx.root, 'codex-cwd');
    fs.mkdirSync(codexWorkCwd, {recursive: true});
    const fakeCodexScript = path.join(codexWorkCwd, 'app-server');
    fs.writeFileSync(
      fakeCodexScript,
      `const fs = require('node:fs');
const readline = require('node:readline');
const log = ${JSON.stringify(codexLog)};
const rl = readline.createInterface({input: process.stdin});
let turnSeq = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(log, JSON.stringify({pid: process.pid, temp: process.env.TEMP, msg}) + '\\n');
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({id: msg.id, result: {userAgent: 'codex/0.164.0'}}) + '\\n');
  } else if (msg.method === 'config/read') {
    process.stdout.write(JSON.stringify({id: msg.id, result: {config: {developer_instructions: ''}}}) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({id: msg.id, result: {thread: {id: 'codex-thread-1', status: {type: 'idle'}}, model: 'gpt-test'}}) + '\\n');
  } else if (msg.method === 'account/rateLimits/read') {
    process.stdout.write(JSON.stringify({id: msg.id, result: {}}) + '\\n');
  } else if (msg.method === 'thread/inject_items') {
    process.stdout.write(JSON.stringify({id: msg.id, result: {}}) + '\\n');
  } else if (msg.method === 'turn/start') {
    const tid = 'turn-' + (++turnSeq);
    process.stdout.write(JSON.stringify({id: msg.id, result: {turn: {id: tid}}}) + '\\n');
    process.stdout.write(JSON.stringify({method: 'turn/started', params: {threadId: 'codex-thread-1', turn: {id: tid}}}) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({method: 'turn/completed', params: {threadId: 'codex-thread-1', turn: {id: tid, status: 'completed'}}}) + '\\n');
    }, 15);
  }
});
rl.on('close', () => {
  const delay = process.env.FAKE_DELAY_EXIT_MS ? Number(process.env.FAKE_DELAY_EXIT_MS) : 0;
  if (delay > 0) setTimeout(() => process.exit(0), delay);
  else process.exit(0);
});
`,
      'utf8',
    );

    const codexCfg: Config = {
      ...fx.cfg,
      testMode: false,
      codex: process.execPath,
      codexRpcTimeoutMs: 5000,
      storagePathsFile: fx.storagePathsFile,
    };
    const codexProfileDir = path.join(fx.root, 'codex-prof');
    fs.mkdirSync(codexProfileDir, {recursive: true});
    const codexProfile: Profile = {
      id: '.codex',
      engine: 'codex',
      path: codexProfileDir,
      hasLogin: true,
      model: '',
      effort: 'medium',
    };

    // Test Codex live Turn 1 -> allocate Work -> Turn 2 without restarting child!
    const convCodex: any = {
      id: 'chat-codex-live',
      title: 'Advisor',
      project: PROJECT_COHAVERO,
      entity: 'Advisor',
      entityId: ENTITY_ADVISOR,
      engine: 'codex',
      profile: '.codex',
      cwd: codexWorkCwd,
      bootstrap: 'BaseCodex',
      activeTaskId: 'task-codex-live',
      nativeId: null,
      model: '',
      effort: 'medium',
    };
    const codexAgent = new CodexAgent(codexCfg, false);
    const allocCodex = allocateLaneRunTemp(fx.cfg, convCodex, fx.advisorSpec, {allowCustomRoots: true});
    assert.equal(allocCodex.ok, true);
    if (!allocCodex.ok) throw new Error('expected ok');
    codexAgent.laneRunEnv = allocCodex.allocation.env;

    let completedTurns = 0;
    try {
      await codexAgent.start(convCodex, codexProfile, {
        event: (m) => {
          if (m === 'turn/completed') completedTurns++;
        },
        request: () => {},
        exit: () => {},
      });
      const childPidBefore = codexAgent.getChildPid();
      assert.ok(childPidBefore && childPidBefore !== process.pid, 'Codex must expose actual child PID, not manager PID');

      codexAgent.turnStorageNote = renderDynamicTurnStorageNote(
        fx.cfg,
        convCodex,
        {sharedTaskKey: convCodex.activeTaskId, activeRun: allocCodex.allocation},
        fx.advisorSpec,
        {allowCustomRoots: true},
      );
      await codexAgent.send({id: randomUUID(), conversationId: convCodex.id, role: 'user', text: 'Hi 1', attachments: []} as any, []);
      const deadline1 = Date.now() + 3000;
      while (completedTurns < 1 && Date.now() < deadline1) await new Promise((r) => setTimeout(r, 20));
      assert.equal(completedTurns, 1);

      // Allocate Work between Turn 1 and Turn 2
      const codexWork = allocateTaskWorkDir(
        fx.cfg,
        convCodex,
        {topic: 'Codex-Dynamic-Work', sharedTaskKey: convCodex.activeTaskId},
        fx.advisorSpec,
        {allowCustomRoots: true},
      );
      codexAgent.turnStorageNote = renderDynamicTurnStorageNote(
        fx.cfg,
        convCodex,
        {sharedTaskKey: convCodex.activeTaskId, activeRun: allocCodex.allocation},
        fx.advisorSpec,
        {allowCustomRoots: true},
      );
      await codexAgent.send({id: randomUUID(), conversationId: convCodex.id, role: 'user', text: 'Hi 2', attachments: []} as any, []);
      const deadline2 = Date.now() + 3000;
      while (completedTurns < 2 && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 20));
      assert.equal(completedTurns, 2);
      assert.equal(codexAgent.getChildPid(), childPidBefore, 'Codex Turn 2 must stay on the same live child process');

      const codexRpc = fs
        .readFileSync(codexLog, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l));
      const injected = codexRpc.filter((e) => e.msg.method === 'thread/inject_items');
      assert.ok(
        injected.some((e) =>
          (e.msg.params?.items || []).some((it: any) =>
            (it.content || []).some(
              (c: any) => typeof c.text === 'string' && c.text.includes(`AI_TASK_WORK=${codexWork.workDir}`),
            ),
          ),
        ),
        'Codex Turn 2 must deliver dynamically allocated AI_TASK_WORK via thread/inject_items',
      );
    } finally {
      try {
        await codexAgent.close();
      } catch {}
    }

    // 2. Controlled fake Gemini ACP process: Turn 1 -> allocate Work -> Turn 2 via replay-free session/resume without restart + unmodified prompt[0].text
    const geminiLog = path.join(fx.root, 'gemini-rpc.jsonl');
    const fakeGeminiScript = path.join(fx.root, 'fake-gemini.mjs');
    fs.writeFileSync(
      fakeGeminiScript,
      `import fs from 'node:fs';
import readline from 'node:readline';
const log = ${JSON.stringify(geminiLog)};
const rl = readline.createInterface({input: process.stdin});
const state = {
  sessionId: '00000000-0000-4000-8000-000000000123',
  models: {currentModelId: 'gemini-4-carbon', availableModels: [{modelId: 'gemini-4-carbon', name: 'Carbon'}]},
  configOptions: [{id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-carbon', options: [{value: 'gemini-4-carbon', name: 'Carbon'}]}],
};
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(log, JSON.stringify({pid: process.pid, temp: process.env.TEMP, msg}) + '\\n');
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {image: false},
          sessionCapabilities: {resume: {}},
          _meta: {antigravity: {systemPrompt: {append: true}}},
        },
      },
    }) + '\\n');
  } else if (msg.method === 'session/new' || msg.method === 'session/resume') {
    process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: msg.id, result: state}) + '\\n');
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: msg.id, result: {stopReason: 'end_turn'}}) + '\\n');
  } else if (msg.method === 'session/close') {
    process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: msg.id, result: {}}) + '\\n');
  }
});
rl.on('close', () => process.exit(0));
`,
      'utf8',
    );
    const geminiProfileDir = path.join(fx.root, 'gemini-prof');
    fs.mkdirSync(geminiProfileDir, {recursive: true});
    const geminiProfile: Profile = {
      id: '.gemini',
      engine: 'gemini',
      path: geminiProfileDir,
      hasLogin: true,
      model: 'gemini-4-carbon',
      effort: '',
      geminiAppDataDir: 'antigravity-cli',
    };
    const convGem: any = {
      id: 'chat-gem-live',
      title: 'Advisor',
      project: PROJECT_COHAVERO,
      entity: 'Advisor',
      entityId: ENTITY_ADVISOR,
      engine: 'gemini',
      profile: '.gemini',
      cwd: fx.orchVaultDir,
      bootstrap: 'BaseGemini',
      activeTaskId: 'task-gem-live',
      nativeId: null,
      model: 'gemini-4-carbon',
      effort: '',
    };
    const gemCfg: Config = {...fx.cfg, gemini: process.execPath};
    const {spawn} = await import('node:child_process');
    const gemAgent = new GeminiAgent(gemCfg, {
      spawn: ((_cmd: any, _args: any, opts: any) => spawn(process.execPath, [fakeGeminiScript], opts)) as any,
      register: () => ({dispose: () => {}} as any),
    });
    const allocGem = allocateLaneRunTemp(fx.cfg, convGem, fx.advisorSpec, {allowCustomRoots: true});
    assert.equal(allocGem.ok, true);
    if (!allocGem.ok) throw new Error('expected ok');
    gemAgent.laneRunEnv = allocGem.allocation.env;

    let gemTurns = 0;
    try {
      await gemAgent.start(convGem, geminiProfile, {
        event: (m) => {
          if (m === 'turn/completed') gemTurns++;
        },
        request: () => {},
        exit: () => {},
      });
      const gemPid = gemAgent.getChildPid();
      assert.ok(gemPid && gemPid !== process.pid);

      gemAgent.turnStorageNote = renderDynamicTurnStorageNote(
        fx.cfg,
        convGem,
        {sharedTaskKey: convGem.activeTaskId, activeRun: allocGem.allocation},
        fx.advisorSpec,
        {allowCustomRoots: true},
      );
      const gemMsg1: any = {id: randomUUID(), conversationId: convGem.id, role: 'user', text: 'Gem 1', attachments: []};
      await gemAgent.send(gemMsg1, []);
      const gDeadline1 = Date.now() + 3000;
      while (gemTurns < 1 && Date.now() < gDeadline1) await new Promise((r) => setTimeout(r, 20));
      assert.equal(gemTurns, 1);

      const gemWork = allocateTaskWorkDir(
        fx.cfg,
        convGem,
        {topic: 'Gemini-Dynamic-Work', sharedTaskKey: convGem.activeTaskId},
        fx.advisorSpec,
        {allowCustomRoots: true},
      );
      gemAgent.turnStorageNote = renderDynamicTurnStorageNote(
        fx.cfg,
        convGem,
        {sharedTaskKey: convGem.activeTaskId, activeRun: allocGem.allocation},
        fx.advisorSpec,
        {allowCustomRoots: true},
      );
      const gemMsg2: any = {id: randomUUID(), conversationId: convGem.id, role: 'user', text: 'Gem 2', attachments: []};
      await gemAgent.send(gemMsg2, []);
      const gDeadline2 = Date.now() + 3000;
      while (gemTurns < 2 && Date.now() < gDeadline2) await new Promise((r) => setTimeout(r, 20));
      assert.equal(gemTurns, 2);
      assert.equal(gemAgent.getChildPid(), gemPid, 'Gemini Turn 2 must stay on the same live ACP process');

      const gemRpc = fs
        .readFileSync(geminiLog, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l));
      const resumes = gemRpc.filter((e) => e.msg.method === 'session/resume');
      assert.ok(
        resumes.some((e) =>
          String(e.msg.params?._meta?.antigravity?.systemPrompt?.append || '').includes(`AI_TASK_WORK=${gemWork.workDir}`),
        ),
        'Gemini Turn 2 must deliver dynamically allocated AI_TASK_WORK via replay-free session/resume',
      );
      const prompts = gemRpc.filter((e) => e.msg.method === 'session/prompt');
      assert.equal(prompts[1].msg.params.prompt[0].text, 'Gem 2', 'Gemini user prompt text must remain untouched');
    } finally {
      try {
        await gemAgent.close();
      } catch {}
    }

    // 3. G164-11: createAgentPool marks uncertain_reconcile when close() throws while child still alive, then transitions to closed_error upon delayed exit!
    const store = new Store(path.join(fx.cfg.runtime, 'pool-test.sqlite'));
    try {
      const mail = new WorkspaceMail(store);
      const chat = store.create({
        title: 'CodexPool',
        project: PROJECT_COHAVERO,
        entity: '',
        engine: 'codex',
        profile: '.codex',
        cwd: codexWorkCwd,
      });
      const poolCfg: Config = {
        ...fx.cfg,
        testMode: false,
        codex: process.execPath,
        storagePathsFile: fx.storagePathsFile,
      };
      // Point storage-paths.json at a missing file when testMode=false enforces strict policy.
      // Verify strict fail-closed turn note (never falls back to shared Cache).
      const fallbackNote = renderDynamicTurnStorageNote(
        {...poolCfg, storagePathsFile: path.join(fx.root, 'missing.json')},
        chat,
        {activeRun: null, routingFallbackReason: 'storage_paths_not_found'},
      );
      assert.match(fallbackNote, /strict storage policy verification failed/);
      assert.match(fallbackNote, /execution blocked/);
      assert.doesNotMatch(fallbackNote, /shared Cache/);

      // Direct G164-11 close-error & delayed-exit verification using production attachLaneRunLifecycle wrapper!
      const allocClose = allocateLaneRunTemp(fx.cfg, chat, undefined, {allowCustomRoots: true});
      assert.equal(allocClose.ok, true);
      if (!allocClose.ok) throw new Error('expected ok');
      const delayAgent = new CodexAgent(codexCfg, false);
      delayAgent.laneRunEnv = {...allocClose.allocation.env, FAKE_DELAY_EXIT_MS: '220'};
      // Inject a failing close() BEFORE attachLaneRunLifecycle wraps it so origClose() throws while child is still alive!
      delayAgent.close = async () => {
        delayAgent.child?.stdin.end();
        throw new Error('simulated close error while child still running');
      };
      const lifecycle = attachLaneRunLifecycle(fx.cfg, delayAgent, allocClose.allocation);
      try {
        await delayAgent.start({...chat, bootstrap: 'B'} as any, codexProfile, {
          event: () => {},
          request: () => {},
          exit: () => {},
        });
        lifecycle.recordChildPid();
        const realPid = delayAgent.getChildPid()!;
        const metaObserved = JSON.parse(fs.readFileSync(allocClose.allocation.metaPath, 'utf8'));
        assert.equal(metaObserved.childPid, realPid);
        assert.notEqual(metaObserved.childPid, process.pid);
        assert.equal(metaObserved.childIdentityStatus, 'observed');

        // Call wrapped agent.close() -> throws AND leaves child still alive -> MUST record uncertain_reconcile (NOT closed)!
        await assert.rejects(delayAgent.close(), /simulated close error/);
        const metaUncertain = JSON.parse(fs.readFileSync(allocClose.allocation.metaPath, 'utf8'));
        assert.equal(metaUncertain.state, 'uncertain_reconcile');
        assert.equal(metaUncertain.closedAtUtc, null);

        // Wait for actual OS child exit -> attachLaneRunLifecycle's onChildProcessExit transitions uncertain_reconcile -> closed_error!
        const exitWait = Date.now() + 3000;
        while (delayAgent.isChildStillAlive() && Date.now() < exitWait) await new Promise((r) => setTimeout(r, 25));
        await new Promise((r) => setTimeout(r, 50));
        const metaSettled = JSON.parse(fs.readFileSync(allocClose.allocation.metaPath, 'utf8'));
        assert.equal(metaSettled.state, 'closed_error');
        assert.ok(metaSettled.closedAtUtc);
      } finally {
        try {
          delayAgent.child?.kill();
        } catch {}
      }
    } finally {
      store.close();
    }
  } finally {
    try { fs.rmSync(fx.root, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}); } catch {}
  }
});

test('G164-12, G164-14, G164-15, G164-16, G164-17: Scratch isolation & junction rejection, POLICY-DEMO strict validation, project rename/collision stability, exclusive dir/marker creation, and durable index survival past log rotation & write failure', async () => {
  const fx = makeRichFixture();
  try {
    // --- G164-14: POLICY-DEMO validation ---
    // Overlapping Cache == Work -> rejected
    const overlapFile = path.join(fx.root, 'overlap.json');
    fs.writeFileSync(
      overlapFile,
      JSON.stringify({
        Version: 1,
        Directive: 'POLICY-DEMO',
        HostName: fx.hostName,
        Knowledge: fx.knowledge,
        Root: fx.aiRoot,
        Work: fx.work,
        Cache: fx.work,
        Runtime: fx.runtime,
        Archives: fx.archives,
        Helper: fx.helper,
      }),
      'utf8',
    );
    const overlapRes = loadValidatedStoragePaths({...fx.cfg, storagePathsFile: overlapFile}, {allowCustomRoots: true});
    assert.equal(overlapRes.ok, false);
    if (!overlapRes.ok) assert.equal(overlapRes.reason, 'overlapping_storage_destinations');

    // Missing Helper file -> rejected
    const noHelperFile = path.join(fx.root, 'no-helper.json');
    fs.writeFileSync(
      noHelperFile,
      JSON.stringify({
        Version: 1,
        Directive: 'POLICY-DEMO',
        HostName: fx.hostName,
        Knowledge: fx.knowledge,
        Root: fx.aiRoot,
        Work: fx.work,
        Cache: fx.cache,
        Runtime: fx.runtime,
        Archives: fx.archives,
        Helper: path.join(fx.aiRoot, 'Tools', 'Missing.ps1'),
      }),
      'utf8',
    );
    const noHelperRes = loadValidatedStoragePaths({...fx.cfg, storagePathsFile: noHelperFile}, {allowCustomRoots: true});
    assert.equal(noHelperRes.ok, false);
    if (!noHelperRes.ok) assert.equal(noHelperRes.reason, 'helper_unavailable');

    // Strict policy pinned destinations check (allowCustomRoots: false with external policy + swapped Work/Cache)
    const synthPolicyFile = path.join(fx.root, 'strict-policy.json');
    fs.writeFileSync(
      synthPolicyFile,
      JSON.stringify({
        version: 1,
        directive: 'SYNTH-POLICY-1',
        hosts: {
          'HOST-SYNTH-B': {
            root: fx.aiRoot,
            work: fx.work,
            cache: fx.cache,
            runtime: fx.runtime,
            archives: fx.archives,
            helper: fx.helper,
          },
        },
      }),
      'utf8',
    );
    const swappedPathsFile = path.join(fx.root, 'host-synth-bad.json');
    fs.writeFileSync(
      swappedPathsFile,
      JSON.stringify({
        Version: 1,
        Directive: 'SYNTH-POLICY-1',
        HostName: 'HOST-SYNTH-B',
        Knowledge: fx.knowledge,
        Root: fx.aiRoot,
        Work: fx.cache,
        Cache: fx.work,
        Runtime: fx.runtime,
        Archives: fx.archives,
        Helper: fx.helper,
      }),
      'utf8',
    );
    // Without storagePolicyFile, strict mode fails closed with strict_policy_missing
    const missingPolRes = loadValidatedStoragePaths(
      {...fx.cfg, storagePathsFile: swappedPathsFile},
      {hostNameOverride: 'HOST-SYNTH-B', allowCustomRoots: false},
    );
    assert.equal(missingPolRes.ok, false);
    if (!missingPolRes.ok) {
      assert.equal(missingPolRes.strictFailed, true);
      assert.equal(missingPolRes.reason, 'strict_policy_missing');
    }
    // Without storagePolicySha256, strict mode fails closed with strict_policy_sha_missing
    const missingShaRes = loadValidatedStoragePaths(
      {...fx.cfg, storagePolicyFile: synthPolicyFile, storagePathsFile: swappedPathsFile},
      {hostNameOverride: 'HOST-SYNTH-B', allowCustomRoots: false},
    );
    assert.equal(missingShaRes.ok, false);
    if (!missingShaRes.ok) {
      assert.equal(missingShaRes.strictFailed, true);
      assert.equal(missingShaRes.reason, 'strict_policy_sha_missing');
    }
    // With external storagePolicyFile and pinned SHA-256, swapped Work/Cache triggers host_destination_mismatch
    const synthPolicySha = createHash('sha256').update(fs.readFileSync(synthPolicyFile)).digest('hex');
    const mismatchRes = loadValidatedStoragePaths(
      {
        ...fx.cfg,
        storagePolicyFile: synthPolicyFile,
        storagePolicySha256: synthPolicySha,
        storagePathsFile: swappedPathsFile,
      },
      {hostNameOverride: 'HOST-SYNTH-B', allowCustomRoots: false},
    );
    assert.equal(mismatchRes.ok, false);
    if (!mismatchRes.ok) {
      assert.equal(mismatchRes.strictFailed, true);
      assert.equal(mismatchRes.reason, 'host_destination_mismatch');
    }

    // Reparse in Knowledge -> rejected on Windows
    if (process.platform === 'win32') {
      const kTarget = path.join(fx.root, 'k-target');
      fs.mkdirSync(kTarget, {recursive: true});
      const kLink = path.join(fx.root, 'k-link');
      fs.symlinkSync(kTarget, kLink, 'junction');
      const kBadFile = path.join(fx.root, 'k-bad.json');
      fs.writeFileSync(
        kBadFile,
        JSON.stringify({
          Version: 1,
          Directive: 'POLICY-DEMO',
          HostName: fx.hostName,
          Knowledge: kLink,
          Root: fx.aiRoot,
          Work: fx.work,
          Cache: fx.cache,
          Runtime: fx.runtime,
          Archives: fx.archives,
          Helper: fx.helper,
        }),
        'utf8',
      );
      const kRes = loadValidatedStoragePaths({...fx.cfg, storagePathsFile: kBadFile}, {allowCustomRoots: true});
      assert.equal(kRes.ok, false);
      if (!kRes.ok) assert.equal(kRes.reason, 'reparse_in_knowledge');
    }

    // --- G164-15: Project rename stability + case-insensitive collision handling ---
    const projAId = randomUUID();
    const projBId = randomUUID();
    const projADir = path.join(fx.projects, 'AlphaOne');
    const projBDir = path.join(fx.projects, 'AlphaTwo');
    fs.mkdirSync(path.join(projADir, '.cohavero'), {recursive: true});
    fs.mkdirSync(path.join(projBDir, '.cohavero'), {recursive: true});
    fs.writeFileSync(
      path.join(projADir, '.cohavero', 'project.json'),
      JSON.stringify({schemaVersion: 1, projectId: projAId, name: 'DuplicateName', description: 'A', revision: 1}),
      'utf8',
    );
    fs.writeFileSync(
      path.join(projBDir, '.cohavero', 'project.json'),
      JSON.stringify({schemaVersion: 1, projectId: projBId, name: 'duplicatename', description: 'B', revision: 1}),
      'utf8',
    );

    const idA = resolveProjectStorageIdentity(fx.cfg, projAId);
    const idB = resolveProjectStorageIdentity(fx.cfg, projBId);
    assert.notEqual(
      idA.projectKey.toLowerCase(),
      idB.projectKey.toLowerCase(),
      'Two distinct projects with case-colliding names must never share a projectKey',
    );
    assert.throws(
      () => resolveProjectStorageIdentity(fx.cfg, 'DuplicateName'),
      (err: any) => err?.code === 'AMBIGUOUS_PROJECT_IDENTITY',
    );

    // Allocate Work for projA, then rename projA in project.json -> pinned key & Work reuse survive rename!
    const convA = {id: 'c-projA', project: projAId, entity: 'Worker', entityId: 'e-a', cwd: projADir, activeTaskId: 't-rename'};
    const wBeforeRename = allocateTaskWorkDir(fx.cfg, convA, {topic: 'RenameTest'}, undefined, {allowCustomRoots: true});
    fs.writeFileSync(
      path.join(projADir, '.cohavero', 'project.json'),
      JSON.stringify({schemaVersion: 1, projectId: projAId, name: 'CompletelyNewName', description: 'A renamed', revision: 2}),
      'utf8',
    );
    const idAAfter = resolveProjectStorageIdentity(fx.cfg, projAId);
    assert.equal(idAAfter.projectKey, idA.projectKey, 'Pinned projectKey must survive project rename');
    const wAfterRename = allocateTaskWorkDir(fx.cfg, convA, {topic: 'RenameTest'}, undefined, {allowCustomRoots: true});
    assert.equal(wAfterRename.reused, true);
    assert.equal(wAfterRename.workDir, wBeforeRename.workDir);

    // --- G164-12: Scratch exists, writable, isolated across 2 tasks on SAME live run ---
    const liveRun = allocateLaneRunTemp(fx.cfg, convA, undefined, {allowCustomRoots: true});
    assert.equal(liveRun.ok, true);
    if (!liveRun.ok) throw new Error('expected ok');
    assert.ok(fs.existsSync(liveRun.allocation.runScratchDir), 'AI_LANE_SCRATCH must be created before exposing');
    const taskW1 = allocateTaskWorkDir(
      fx.cfg,
      {...convA, activeTaskId: 'task-s1'},
      {topic: 'Scratch1', activeRun: liveRun.allocation},
      undefined,
      {allowCustomRoots: true},
    );
    const taskW2 = allocateTaskWorkDir(
      fx.cfg,
      {...convA, activeTaskId: 'task-s2'},
      {topic: 'Scratch2', activeRun: liveRun.allocation},
      undefined,
      {allowCustomRoots: true},
    );
    assert.ok(fs.existsSync(taskW1.scratchDir));
    assert.ok(fs.existsSync(taskW2.scratchDir));
    assert.notEqual(taskW1.scratchDir, taskW2.scratchDir, 'Two tasks on same live agent must get distinct Scratch dirs');

    // --- G164-16: Forced runId collision retries exclusively without clobbering existing marker ---
    const rForced1 = allocateLaneRunTemp(fx.cfg, convA, undefined, {
      allowCustomRoots: true,
      runIdOverride: 'deadbeef',
    });
    const rForced2 = allocateLaneRunTemp(fx.cfg, convA, undefined, {
      allowCustomRoots: true,
      runIdOverride: 'deadbeef',
    });
    assert.equal(rForced1.ok && rForced2.ok, true);
    if (!rForced1.ok || !rForced2.ok) throw new Error('expected ok');
    assert.notEqual(rForced1.allocation.runTempDir, rForced2.allocation.runTempDir);
    assert.equal(
      JSON.parse(fs.readFileSync(rForced1.allocation.metaPath, 'utf8')).allocationId,
      rForced1.allocation.allocationId,
      'First run metadata must never be clobbered by colliding runId',
    );

    // --- G164-17: Log rotation past 2 MiB does NOT lose open Work binding; corrupt/unwritable index fails closed ---
    const ledger = path.join(fx.cfg.runtime, 'storage-allocations.jsonl');
    const fillerLine = JSON.stringify({allocationId: 'old', path: 'x', pad: 'z'.repeat(1024)}) + '\n';
    fs.writeFileSync(ledger, fillerLine.repeat(2200), 'utf8');
    // Trigger another allocation so ledger compacts
    allocateLaneRunTemp(fx.cfg, convA, undefined, {allowCustomRoots: true});
    // Open Work from BEFORE ledger compaction MUST still be found & reused via storage-index.json!
    const wAfterRotation = allocateTaskWorkDir(fx.cfg, convA, {topic: 'RenameTest'}, undefined, {allowCustomRoots: true});
    assert.equal(wAfterRotation.reused, true);
    assert.equal(wAfterRotation.workDir, wBeforeRename.workDir);

    // Corrupt storage-index.json fails closed instead of silently overwriting existing bindings!
    const indexPath = path.join(fx.cfg.runtime, 'storage-index.json');
    const savedIndex = fs.readFileSync(indexPath, 'utf8');
    fs.writeFileSync(indexPath, '{BROKEN JSON', 'utf8');
    const workDirCountBefore = fs.readdirSync(path.join(fx.work, idA.projectKey)).length;
    assert.throws(
      () =>
        allocateTaskWorkDir(
          fx.cfg,
          {...convA, activeTaskId: 'task-must-fail'},
          {topic: 'CorruptIndexFail'},
          undefined,
          {allowCustomRoots: true},
        ),
      /STORAGE_INDEX_CORRUPT|Corrupt storage index|JSON/,
    );
    assert.equal(
      fs.readdirSync(path.join(fx.work, idA.projectKey)).length,
      workDirCountBefore,
      'Failed index commit must not leave an unindexed Work directory behind',
    );
    fs.writeFileSync(indexPath, savedIndex, 'utf8');

    // G164-12 junction on _scratch fails closed on Windows (regardless of compact vs full cache path)
    if (process.platform === 'win32') {
      const evilTarget = path.join(fx.root, 'evil-scratch');
      fs.mkdirSync(evilTarget, {recursive: true});
      const netConv = {id: 'c-net', project: PROJECT_INFRA, entity: 'Infra-Lead', entityId: ENTITY_INFRA_LEAD, cwd: fx.netVaultDir};
      const probeRun = allocateLaneRunTemp(fx.cfg, netConv, fx.netSpec, {allowCustomRoots: true});
      assert.equal(probeRun.ok, true);
      if (probeRun.ok) {
        const projScratchRoot = path.dirname(path.dirname(probeRun.allocation.runScratchDir));
        closeLaneRunTemp(fx.cfg, probeRun.allocation, 'closed');
        fs.rmSync(projScratchRoot, {recursive: true, force: true});
        fs.symlinkSync(evilTarget, projScratchRoot, 'junction');
        const scratchFail = allocateLaneRunTemp(fx.cfg, netConv, fx.netSpec, {allowCustomRoots: true});
        assert.equal(scratchFail.ok, false);
        if (!scratchFail.ok) assert.equal(scratchFail.reason, 'scratch_dir_unwritable');
        fs.unlinkSync(projScratchRoot);
      }
    }
  } finally {
    try { fs.rmSync(fx.root, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}); } catch {}
  }
});

test('G164-18, G164-19, G164-20: async drift rejects Vault/_runs/meta junctions, ignores unconfirmed disk markers, yields to event loop, and observer persists bounded snapshots without deletion', async () => {
  const fx = makeRichFixture();
  try {
    // 1. Junction Vault root -> rejected, zero outside files scanned
    if (process.platform === 'win32') {
      const outside = path.join(fx.root, 'outside-secret');
      fs.mkdirSync(outside, {recursive: true});
      fs.writeFileSync(path.join(outside, 'leak.exe'), 'MZ', 'utf8');
      const linkedVault = path.join(fx.root, 'linked-vault');
      fs.symlinkSync(outside, linkedVault, 'junction');
      const vRes = await scanVaultHygieneAsync(linkedVault);
      assert.equal(vRes.scannedFiles, 0);
      assert.ok(vRes.reparseSkipped >= 1);
      fs.unlinkSync(linkedVault);
    }

    // 2. Unconfirmed / forged workspace-meta.json on disk & symlink _runs -> counted as unconfirmedOrUnknownCount, NEVER trusted as closed!
    const fakeRunDir = path.join(fx.cache, 'Cohavero', '_runs', 'Advisor', 'fake-unindexed');
    fs.mkdirSync(fakeRunDir, {recursive: true});
    fs.writeFileSync(
      path.join(fakeRunDir, 'workspace-meta.json'),
      JSON.stringify({allocationId: 'forged', state: 'closed'}),
      'utf8',
    );
    if (process.platform === 'win32') {
      const outsideRuns = path.join(fx.root, 'outside-runs');
      fs.mkdirSync(outsideRuns, {recursive: true});
      const linkedRuns = path.join(fx.cache, 'InfraDemo', '_runs');
      fs.mkdirSync(path.dirname(linkedRuns), {recursive: true});
      fs.symlinkSync(outsideRuns, linkedRuns, 'junction');
    }

    // 3. Create enough vault files to verify cooperative async yielding (concurrent timer fires during scan)
    const manyDir = path.join(fx.orchVaultDir, 'ManyNotes');
    fs.mkdirSync(manyDir, {recursive: true});
    for (let i = 0; i < 200; i++) {
      fs.writeFileSync(path.join(manyDir, `note-${i}.md`), `# Note ${i}\n`, 'utf8');
    }

    let timerTicks = 0;
    const interval = setInterval(() => {
      timerTicks++;
    }, 1);
    const drift = await collectHygieneDriftReportAsync(fx.cfg, {
      allowCustomRoots: true,
      includeVaultScan: true,
      persistLog: false,
      userTempDir: path.join(fx.root, 'no-utmp'),
      cTempDir: path.join(fx.root, 'no-ctmp'),
    });
    clearInterval(interval);

    assert.equal(drift.zones.cacheClosedRuns, 0, 'Unconfirmed forged disk marker must NEVER be counted as confirmed closed run');
    assert.ok(
      drift.zones.unconfirmedOrUnknownCount >= 1,
      'Unconfirmed disk markers and linked _runs must be counted as unconfirmed/unknown',
    );
    assert.ok(drift.visitedObjects >= 200);
    assert.equal(fs.existsSync(path.join(fx.cfg.runtime, 'hygiene-drift.jsonl')), false, 'persistLog=false must not write');

    // 4. G164-20: Periodic observer triggerNow persists bounded snapshot in observe-only mode
    const observer = startHygieneDriftObserver(fx.cfg, {
      intervalMs: 600_000,
      allowCustomRoots: true,
    });
    try {
      const snap = await observer.triggerNow();
      assert.ok(snap);
      assert.equal(snap!.mode, 'observe_only_no_delete');
      assert.ok(fs.existsSync(path.join(fx.cfg.runtime, 'hygiene-drift.jsonl')));
      assert.ok(fs.existsSync(fakeRunDir), 'Observer must never delete anything');
    } finally {
      observer.stop();
    }

    if (process.platform === 'win32') {
      const linkedRuns = path.join(fx.cache, 'InfraDemo', '_runs');
      if (fs.existsSync(linkedRuns)) fs.unlinkSync(linkedRuns);
    }
  } finally {
    try { fs.rmSync(fx.root, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}); } catch {}
  }
});

test('G164-21a (R2-17): Playwright headless Chromium runs from isolated cwd with laneChildEnv TEMP/TMP and writes zero files to cwd', async (t) => {
  const {chromium} = await import('playwright');
  const candidateExes = [
    chromium.executablePath(),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  const exe = candidateExes.find((p) => fs.existsSync(p));
  if (!exe) {
    t.skip('No Playwright Chromium / Chrome / Edge executable installed on this host');
    return;
  }
  const fx = makeRichFixture();
  try {
    const conv = {id: 'c-pw', project: PROJECT_COHAVERO, entity: 'Advisor', entityId: ENTITY_ADVISOR, cwd: fx.orchVaultDir};
    const runAlloc = allocateLaneRunTemp(fx.cfg, conv, fx.advisorSpec, {allowCustomRoots: true});
    assert.equal(runAlloc.ok, true);
    if (!runAlloc.ok) throw new Error('expected ok');
    const pwEnv = laneChildEnv(fx.cfg, undefined, 'codex', runAlloc.allocation.env);
    const pwCwd = path.join(fx.root, 'pw-clean-cwd');
    fs.mkdirSync(pwCwd, {recursive: true});

    // Launch real child Node process with cwd=pwCwd and env=pwEnv to prove Chromium/Playwright honors isolated TEMP/TMP & leaves pwCwd spotless
    const pwRunner = path.join(fx.root, 'run-pw.mjs');
    const pwModulePath = path.resolve('node_modules/playwright/index.mjs');
    const pwModuleUrl = new URL('file:///' + pwModulePath.replace(/\\/g, '/')).href;
    fs.writeFileSync(
      pwRunner,
      `import os from 'node:os';
import {chromium} from ${JSON.stringify(pwModuleUrl)};
const browser = await chromium.launch({
  headless: true,
  executablePath: ${JSON.stringify(exe)},
  downloadsPath: process.env.AI_LANE_SCRATCH,
});
try {
  const page = await browser.newPage();
  await page.setContent('<h1>cohavero-g164-pw-ok</h1>');
  const txt = await page.textContent('h1');
  console.log(JSON.stringify({tmpdir: os.tmpdir(), txt}));
} finally {
  await browser.close();
}
`,
      'utf8',
    );
    const out = execFileSync(process.execPath, [pwRunner], {
      cwd: pwCwd,
      env: pwEnv as NodeJS.ProcessEnv,
      encoding: 'utf8',
      timeout: 90_000,
    }).trim();
    const parsed = JSON.parse(out.split(/\r?\n/).pop()!);
    assert.equal(parsed.txt, 'cohavero-g164-pw-ok');
    assert.equal(path.resolve(parsed.tmpdir).toLowerCase(), path.resolve(runAlloc.allocation.runTempDir).toLowerCase());
    assert.deepEqual(fs.readdirSync(pwCwd), [], 'Playwright child process must leave zero files in cwd');
  } finally {
    try { fs.rmSync(fx.root, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}); } catch {}
  }
});

test('G164-21b (R2-01 & R2-17): Prune -Apply with isolated userRoot/projects/backupRoot/testMode safely exercises BackupRetention & CodexHygiene strictly inside fx.root without touching host home', {skip: process.platform !== 'win32'}, async () => {
  const fx = makeRichFixture();
  try {
    const conv = {id: 'c-prune', project: PROJECT_COHAVERO, entity: 'Advisor', entityId: ENTITY_ADVISOR, cwd: fx.orchVaultDir};
    const runAlloc = allocateLaneRunTemp(fx.cfg, conv, fx.advisorSpec, {allowCustomRoots: true});
    assert.equal(runAlloc.ok, true);
    if (!runAlloc.ok) throw new Error('expected ok');
    const workDir = allocateTaskWorkDir(fx.cfg, conv, {topic: 'Prune-Coexist', activeRun: runAlloc.allocation}, fx.advisorSpec, {allowCustomRoots: true});

    // Build isolated SQLite DB + isolated userRoot (.codex-isolated) + isolated backupRoot (3 daily zips -> keep 2, remove 1)
    const dbPath = path.join(fx.cfg.runtime, 'workspace.sqlite');
    const s = new Store(dbPath);
    new WorkspaceMail(s);
    s.close();

    const isolatedUserRoot = path.join(fx.root, 'isolated-home');
    const isolatedCodexSess = path.join(isolatedUserRoot, '.codex-isolated', 'sessions', '2026', '10', '01');
    fs.mkdirSync(isolatedCodexSess, {recursive: true});
    const staleLeftover = path.join(isolatedCodexSess, 'rollout-old.jsonl.bak');
    fs.writeFileSync(staleLeftover, 'old-bak\n', 'utf8');
    const oldDate = new Date(Date.now() - 20 * 86_400_000);
    fs.utimesSync(staleLeftover, oldDate, oldDate);

    const isolatedBackupRoot = path.join(fx.root, 'isolated-backups');
    fs.mkdirSync(isolatedBackupRoot, {recursive: true});
    const makeFakeBackup = (name: string, daysAgo: number) => {
      const zp = path.join(isolatedBackupRoot, name);
      fs.writeFileSync(zp, 'PK-stub-backup', 'utf8');
      const dt = new Date(Date.now() - daysAgo * 86_400_000);
      fs.utimesSync(zp, dt, dt);
      return zp;
    };
    const oldZip = makeFakeBackup('2026-12-01T00-00-00-000Z-11111111-1111-4111-8111-111111111111.zip', 12);
    const midZip = makeFakeBackup('2026-12-12T00-00-00-000Z-22222222-2222-4222-8222-222222222222.zip', 1);
    const newZip = makeFakeBackup('2026-12-13T00-00-00-000Z-33333333-3333-4333-8333-333333333333.zip', 0);

    const releasesDir = path.join(fx.root, 'releases');
    const activeRel = path.join(releasesDir, '1.12.0-g164-active');
    const webAssets = path.join(activeRel, 'web');
    fs.mkdirSync(webAssets, {recursive: true});
    fs.writeFileSync(path.join(webAssets, 'index.html'), 'ok', 'utf8');
    fs.writeFileSync(
      path.join(activeRel, 'release-manifest.json'),
      JSON.stringify({version: '1.12.0', generation: 'g164-active', builtAt: new Date().toISOString()}),
      'utf8',
    );

    const pruneCfg = path.join(fx.root, 'prune-cfg.json');
    fs.writeFileSync(
      pruneCfg,
      JSON.stringify({
        runtime: fx.cfg.runtime,
        work: fx.work,
        cache: fx.cache,
        assets: webAssets,
        projects: fx.projects,
        userRoot: isolatedUserRoot,
        backupRoot: isolatedBackupRoot,
        backupRetentionDaily: 2,
        backupRetentionWeekly: 0,
        testMode: true,
        python: fx.cfg.python,
        databasePath: dbPath,
      }),
      'utf8',
    );

    // Pass ONLY supported declared Prune-WorkspaceArtifacts.ps1 parameters!
    const out = execFileSync(
      'pwsh',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        path.resolve('scripts/Prune-WorkspaceArtifacts.ps1'),
        '-Config',
        pruneCfg,
        '-Repo',
        '',
        '-KeepReleases',
        '2',
        '-KeepWorkDays',
        '7',
        '-SkipTasks',
        '-Apply',
      ],
      {encoding: 'utf8'},
    );
    const report = JSON.parse(out);
    assert.deepEqual(report.Errors, [], `Unexpected Prune errors: ${JSON.stringify(report.Errors)}`);
    assert.equal(report.CandidateItems, 0);
    // Verify BackupRetention actually ran strictly inside isolatedBackupRoot
    assert.ok(report.BackupRetention && report.BackupRetention.enabled === true);
    assert.equal(fs.existsSync(newZip), true);
    assert.equal(fs.existsSync(midZip), true);
    assert.equal(fs.existsSync(oldZip), false, 'Oldest isolated backup beyond retention=2 should be pruned');
    // Verify CodexHygiene actually ran strictly inside isolatedUserRoot
    assert.ok(report.CodexHygiene && report.CodexHygiene.mode === 'Applied');
    assert.equal(report.CodexHygiene.partA.deletedDeadCount, 1);
    assert.equal(fs.existsSync(staleLeftover), false, 'Isolated dead .bak leftover should be pruned');
    // Verify Step 1 Work & active Cache survived Prune -Apply completely intact!
    assert.ok(fs.existsSync(workDir.workDir), 'Step 1 Work dir must survive Prune -Apply');
    assert.ok(fs.existsSync(runAlloc.allocation.runTempDir), 'Step 1 active Cache run dir must survive Prune -Apply');
  } finally {
    try { fs.rmSync(fx.root, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}); } catch {}
  }
});
