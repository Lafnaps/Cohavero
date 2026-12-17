import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {GeminiAgent} from '../src/gemini.ts';
import {createReconciler, isColleagueWake} from '../src/manager-reconcile.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {
  formatGeminiSilenceTimeoutNotice,
  formatGeminiSilenceTimeoutReconcileReason,
} from '../src/gemini-api-error.ts';
import {progressEventEntry, progressEvents} from '../src/progress-events.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {Profile} from '../src/types.ts';

function makeFixtureRoot(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g169-'));
  const cleanups: Array<() => void> = [];
  t.after(() => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        cleanups[i]();
      } catch {}
    }
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {
    root,
    onCleanup: (fn: () => void) => cleanups.push(fn),
  };
}

function writeTranscript(profilePath: string, sessionId: string, records: any[]) {
  const dir = path.join(profilePath, 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return file;
}

function userRecord(text: string, createdAt: string) {
  return {
    source: 'USER',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: createdAt,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  };
}

function makeColleagueWakeFixture(t: test.TestContext, opts: {withOpenBgTask?: boolean; withSilenceEvent?: boolean; brokenBinding?: 'task' | 'session'} = {}) {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  fs.mkdirSync(profilePath, {recursive: true});
  const sessionId = randomUUID();
  const cfg: any = {
    runtime: root,
    work: root,
    cache: root,
    projects: root,
    userRoot: root,
    node: process.execPath,
    python: 'python',
    gemini: 'fake-agy',
    managerPort: 1,
    geminiProfiles: [{id: '.gemini', path: profilePath}],
  };
  const store = new Store(path.join(root, 'workspace.sqlite'));
  onCleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  const conv = store.create({
    title: 'Worker-Dev',
    project: 'DemoProject',
    entity: 'Worker-Dev',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  const realProfile = fs.realpathSync(profilePath);
  const taskId = randomUUID();
  const wakeId = 'children-' + createHash('sha256').update(taskId + ':child-done').digest('hex').slice(0, 40);
  const turnId = 'gemini-' + wakeId;

  const taskWork: any = {
    id: taskId,
    key: 'input-' + randomUUID(),
    fingerprint: createHash('sha256').update(taskId).digest('hex'),
    from: 'chat:' + conv.id,
    to: 'ent-worker-dev',
    kind: 'task',
    origin: 'chat',
    text: 'Execute stage 3',
    title: 'Stage 3 API V5',
    attachments: [],
    parent: null,
    replyTo: null,
    root: taskId,
    depth: 0,
    reason: 'Colleague results received',
    createdAt: Date.now() - 60000,
    updatedAt: Date.now() - 1000,
    conversationId: conv.id,
    messageId: wakeId,
    status: 'running',
  };
  store.db
    .prepare(
      `INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data)
       VALUES(?,?,?,?,?,?,?)`,
    )
    .run(
      taskWork.id,
      taskWork.from,
      taskWork.key,
      taskWork.to,
      taskWork.parent,
      taskWork.status,
      JSON.stringify(taskWork),
    );

  const wakeText = 'Continue the current task after colleague results. Verify completed work and do not repeat actions.';
  const {message: wakeMsg} = store.enqueue(conv.id, wakeId, wakeText, [], {
    role: 'system',
    sender: 'AgentWorkspace · continuation',
    taskId,
    deliveryMode: 'after_step',
  });
  store.patchMessage(wakeId, {
    status: 'accepted',
    nativeTurnId: turnId,
    turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: turnId, inputId: wakeId},
  });

  store.update(conv.id, {
    nativeId: sessionId,
    activeTaskId: opts.brokenBinding === 'task' ? randomUUID() : taskId,
    status: 'reconciling',
    profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
    executionBinding: {
      nativeSessionId: opts.brokenBinding === 'session' ? randomUUID() : sessionId,
      engine: 'gemini',
      profile: '.gemini',
      executionHostId: null,
      profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
      pendingInputId: null,
      previousTurnId: null,
    },
    currentExecution: {
      version: 1,
      conversationId: conv.id,
      nativeSessionId: sessionId,
      turnId,
      inputId: wakeId,
      phase: 'running',
      startedAt: null,
      startStatus: 'unavailable',
      startSource: null,
      precision: null,
      dispatchedAt: wakeMsg.createdAt,
      turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: turnId, inputId: wakeId},
    },
  });

  const transcriptRecords: any[] = [
    userRecord(wakeText, wakeMsg.createdAt),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: wakeMsg.createdAt,
      tool_calls: [{name: 'run_command', args: {CommandLine: '"run-smoke.tests.ps1"'}}],
      content: '',
    },
  ];
  if (opts.withOpenBgTask) {
    transcriptRecords.push({
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: wakeMsg.createdAt,
      content: `Created At: 2026-12-15T22:39:56+04:00\nTool is running as a background task with task id: ${sessionId}/task-8500`,
    });
    transcriptRecords.push({
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: wakeMsg.createdAt,
      content: 'Waiting for smoke suite run-smoke.tests.ps1 (task-8500) to finish.',
    });
  } else {
    transcriptRecords.push({
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      exit_code: 0,
      created_at: wakeMsg.createdAt,
      content: 'Command exited with code 0.',
    });
    // Mid-turn disconnect without final assistant text and without any open tools/bg tasks
    transcriptRecords.push({
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: wakeMsg.createdAt,
      content: '',
    });
  }
  writeTranscript(profilePath, sessionId, transcriptRecords);

  if (opts.withSilenceEvent) {
    store.event(conv.id, 'native', 'gemini/silence_timeout', {
      sessionId,
      inputId: wakeId,
      turnId,
      timeoutMs: 1_800_000,
      mode: 'tool_active',
      openToolCount: 0,
      backgroundTaskCount: 1,
      backgroundTaskIds: [`${sessionId}/task-8500`],
    });
  }

  const resumedAgent = new GeminiAgent(cfg);
  resumedAgent.conversation = store.get(conv.id);
  resumedAgent.profile = {
    id: '.gemini',
    engine: 'gemini',
    path: profilePath,
    hasLogin: true,
    model: 'gemini-4-neon',
    effort: 'xhigh',
  } as Profile;

  const ctx = createTestManagerContext({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    allProfiles: () => [resumedAgent.profile],
    continuationStopSnapshot: (c: any) => ({
      laneId: c.id,
      projectId: c.project || 'DemoProject',
      lane: null,
      project: null,
      laneControl: 'open',
      projectControl: 'open',
    }),
    continuationStopRevision: () => 'rev-baseline-0',
    event: (cid, type, title, body) => {
      store.event(cid, type, title, body);
    },
    pool: {ensureAgent: async () => resumedAgent},
  });
  ctx.turnEngine = createTurnEngine(ctx);
  const reconciler = createReconciler(ctx);
  return {store, mail, ownerTasks, conv, wakeId, turnId, sessionId, ctx, reconciler};
}

test('G169-01: gemini/silence_timeout emits both native telemetry and visible recovery timeline entry with background task ID', (t) => {
  const fx = makeColleagueWakeFixture(t, {withOpenBgTask: true, withSilenceEvent: false});
  const payload = {
    sessionId: fx.sessionId,
    inputId: fx.wakeId,
    turnId: fx.turnId,
    timeoutMs: 1_800_000,
    mode: 'tool_active',
    openToolCount: 0,
    backgroundTaskCount: 1,
    backgroundTaskIds: [`${fx.sessionId}/task-8500`],
  };
  fx.ctx.turnEngine.onEvent(fx.conv.id, 'gemini/silence_timeout', payload);

  const nativeRow = fx.store.db
    .prepare("SELECT title, body FROM events WHERE conversation_id=? AND type='native' AND title='gemini/silence_timeout'")
    .get(fx.conv.id) as {title: string; body: string} | undefined;
  assert.ok(nativeRow, 'expected native telemetry event to be preserved');
  assert.deepEqual(JSON.parse(nativeRow.body).backgroundTaskIds, [`${fx.sessionId}/task-8500`]);

  const rows = progressEvents(fx.store.db, fx.conv.id);
  const visible = rows.map(progressEventEntry).find((e) => e.title === 'Gemini silence timeout exceeded');
  assert.ok(visible, 'expected visible recovery event for gemini/silence_timeout');
  assert.match(visible.text, /30 min/);
  assert.match(visible.text, /task-8500/);
  assert.match(formatGeminiSilenceTimeoutNotice({timeoutMs: 600_000, mode: 'idle', openToolCount: 0, backgroundTaskCount: 0}), /10 min/);
  assert.match(
    formatGeminiSilenceTimeoutReconcileReason(payload, ['task-8500'], true),
    /Turn after colleague wake interrupted by silence timeout \(30 min; active background task: task-8500\)/,
  );
});

test('G169-02: Worker-Dev colleague wake (children-...) hitting silence_timeout with open task-8500 closes ghost currentExecution, preserves noReplay, and surfaces truthful timeout reason', async (t) => {
  const fx = makeColleagueWakeFixture(t, {withOpenBgTask: true, withSilenceEvent: true});
  const wakeMsg = fx.store.message(fx.wakeId)!;
  assert.equal(isColleagueWake(wakeMsg), true);

  await fx.reconciler.reconcile(fx.conv.id, false, true);

  const afterConv = fx.store.get(fx.conv.id);
  assert.equal(afterConv.status, 'waiting_owner');
  assert.match(afterConv.error || '', /silence timeout/i);
  assert.match(afterConv.error || '', /30 min/);
  assert.match(afterConv.error || '', /task-8500/);
  assert.doesNotMatch(afterConv.error || '', /Service continuation binding to task, source message, and native turn is not verified/);

  // Ghost BUSY blocker cleared: currentExecution is now finished, not running!
  assert.equal(afterConv.currentExecution?.phase, 'finished');
  // noReplay strictly preserved: uncertain message stays accepted until owner decides
  assert.equal(fx.store.message(fx.wakeId)?.status, 'accepted');

  const entries = progressEvents(fx.store.db, fx.conv.id).map(progressEventEntry);
  const stopCard = entries.find((e) => e.title === 'Automatic retry stopped');
  assert.ok(stopCard, 'expected recovery stop card');
  assert.match(stopCard.text, /30 min/);
  assert.match(stopCard.text, /task-8500/);
  assert.doesNotMatch(stopCard.text, /Service continuation binding to task, source message, and native turn is not verified/);
});

test('G169-03: cleanly interrupted colleague wake without unfinished tools settles message status to interrupted without touching taskDisposition and without auto-replay', async (t) => {
  const fx = makeColleagueWakeFixture(t, {withOpenBgTask: false, withSilenceEvent: false});
  await fx.reconciler.reconcile(fx.conv.id, false, true);

  const afterConv = fx.store.get(fx.conv.id);
  assert.equal(afterConv.status, 'waiting_owner');
  assert.equal(afterConv.currentExecution?.phase, 'finished');
  assert.match(afterConv.error || '', /Colleague-wake turn was interrupted before completion/);
  assert.equal(fx.store.message(fx.wakeId)?.status, 'interrupted');

  const entries = progressEvents(fx.store.db, fx.conv.id).map(progressEventEntry);
  assert.ok(entries.some((e) => e.title === 'Native history reconciled'));
  assert.equal(entries.some((e) => e.title === 'Automatic retry stopped'), false);
});

test('G169-04: fail-closed binding checks remain enforced for drifted colleague wakes and unbacked task-step continuations', async (t) => {
  // (a) Colleague wake with mismatched activeTaskId MUST reject with binding error
  const driftedTask = makeColleagueWakeFixture(t, {withOpenBgTask: true, withSilenceEvent: true, brokenBinding: 'task'});
  await driftedTask.reconciler.reconcile(driftedTask.conv.id, false, true);
  assert.match(driftedTask.store.get(driftedTask.conv.id).error || '', /Service continuation binding to task, source message, and native turn is not verified/);

  // (b) Colleague wake with mismatched nativeSessionId in executionBinding MUST reject with binding error
  const driftedSess = makeColleagueWakeFixture(t, {withOpenBgTask: true, withSilenceEvent: true, brokenBinding: 'session'});
  await driftedSess.reconciler.reconcile(driftedSess.conv.id, false, true);
  assert.match(driftedSess.store.get(driftedSess.conv.id).error || '', /Service continuation binding to task, source message, and native turn is not verified/);

  // (c) Non-colleague task-step continuation without taskDispatch MUST NOT be treated as colleagueWake
  assert.equal(
    isColleagueWake({
      id: 'task-step-1e485e114d1a082abb1e8149',
      conversationId: 'c1',
      role: 'system',
      sender: 'AgentWorkspace · continuation',
      taskId: 't1',
      text: 'Continue',
      status: 'accepted',
      createdAt: new Date().toISOString(),
    } as any),
    false,
  );
});

test('G169-05: readGeminiTranscriptTurns matches USER_INPUT when large-context Gemini turn/started dispatchedAt lags >15s behind USER_INPUT', async (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  fs.mkdirSync(profilePath, {recursive: true});
  const sessionId = randomUUID();
  const store = new Store(path.join(root, 'workspace.sqlite'));
  onCleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  const conv = store.create({
    title: 'Worker-Dev-LargeCtx',
    project: 'DemoProject',
    entity: 'Worker-Dev',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  const realProfile = fs.realpathSync(profilePath);
  const msgId = randomUUID();
  const msgText = 'Run the smoke suite without buffering Select-Object -Last 45 and investigate the slow run';
  const msgCreatedAt = '2026-12-15T19:59:43.130Z';
  const dispatchedAt = '2026-12-15T20:00:18.500Z'; // 35.5s TTFT lag on 450k context (> old 15s cap)
  const turnId = 'gemini-' + msgId;

  store.enqueue(conv.id, msgId, msgText, []);
  store.patchMessage(msgId, {
    status: 'accepted',
    createdAt: msgCreatedAt,
    nativeTurnId: turnId,
    turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: turnId, inputId: msgId},
  });
  store.update(conv.id, {
    nativeId: sessionId,
    status: 'reconciling',
    profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
    executionBinding: {
      nativeSessionId: sessionId,
      engine: 'gemini',
      profile: '.gemini',
      executionHostId: null,
      profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
      pendingInputId: null,
      previousTurnId: null,
    },
    currentExecution: {
      version: 1,
      conversationId: conv.id,
      nativeSessionId: sessionId,
      turnId,
      inputId: msgId,
      phase: 'running',
      startedAt: null,
      startStatus: 'unavailable',
      startSource: null,
      precision: null,
      dispatchedAt,
      turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: turnId, inputId: msgId},
    },
  });
  store.event(conv.id, 'native', 'gemini/silence_timeout', {
    sessionId,
    inputId: msgId,
    turnId,
    timeoutMs: 1_800_000,
    mode: 'tool_active',
    openToolCount: 0,
    backgroundTaskCount: 1,
    backgroundTaskIds: [`${sessionId}/task-8552`],
  });

  writeTranscript(profilePath, sessionId, [
    userRecord(msgText, '2026-12-15T19:59:43Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T20:00:18Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"run-smoke.tests.ps1"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-15T20:00:19Z',
      content: `Created At: 2026-12-16T00:00:19+04:00\nTool is running as a background task with task id: ${sessionId}/task-8552`,
    },
  ]);

  const cfg: any = {
    runtime: root,
    work: root,
    cache: root,
    projects: root,
    userRoot: root,
    node: process.execPath,
    python: 'python',
    gemini: 'fake-agy',
    managerPort: 1,
    geminiProfiles: [{id: '.gemini', path: profilePath}],
  };
  const resumedAgent = new GeminiAgent(cfg);
  resumedAgent.conversation = store.get(conv.id);
  resumedAgent.profile = {
    id: '.gemini',
    engine: 'gemini',
    path: profilePath,
    hasLogin: true,
    model: 'gemini-4-neon',
    effort: 'xhigh',
  } as Profile;

  const ctx = createTestManagerContext({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    allProfiles: () => [resumedAgent.profile],
    event: (cid, type, title, body) => store.event(cid, type, title, body),
    pool: {ensureAgent: async () => resumedAgent},
  });
  ctx.turnEngine = createTurnEngine(ctx);
  const reconciler = createReconciler(ctx);
  await reconciler.reconcile(conv.id, false, true);

  const afterConv = store.get(conv.id);
  assert.equal(afterConv.status, 'waiting_owner');
  assert.equal(afterConv.currentExecution?.phase, 'finished');
  assert.match(afterConv.error || '', /silence timeout/i);
  assert.match(afterConv.error || '', /30 min/);
  assert.match(afterConv.error || '', /task-8552/);
  assert.doesNotMatch(afterConv.error || '', /Message confirmation not found/);
});
