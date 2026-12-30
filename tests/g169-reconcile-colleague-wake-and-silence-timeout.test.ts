import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {CodexAgent} from '../src/codex.ts';
import {ClaudeAgent} from '../src/claude-sdk.ts';
import {GeminiAgent} from '../src/gemini.ts';
import {createReconciler, isColleagueWake} from '../src/manager-reconcile.ts';
import {createSessionProjector} from '../src/manager-session-projection.ts';
import {evaluateOwnerReconcileConfirm} from '../src/owner-reconcile-confirm.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {
  formatGeminiSilenceTimeoutNotice,
  formatGeminiSilenceTimeoutReconcileReason,
} from '../src/gemini-api-error.ts';
import {
  expectedGeminiAttachmentPath,
  formatGeminiAttachmentNote,
} from '../src/gemini-content.ts';
import {SYSTEM_SENDER_AUDIT, SYSTEM_SENDER_WORKERS} from '../src/system-facts.ts';
import {installWorkerPoolSchema} from '../src/worker-pool-schema.ts';
import {progressEventEntry, progressEvents} from '../src/progress-events.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {Agent, Profile} from '../src/types.ts';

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
    sender: 'AgentWorkspace \u00b7 continuation',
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
      sender: 'AgentWorkspace \u00b7 continuation',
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

test('G169-06: worker_resume with storage-materialized attachment hitting silence_timeout reconciles truthful timeout + bg task instead of missing confirmation or Mail turn', async (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  fs.mkdirSync(profilePath, {recursive: true});
  const sessionId = randomUUID();
  const store = new Store(path.join(root, 'workspace.sqlite'));
  onCleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  const conv = store.create({
    title: 'Worker-Resume-Repro',
    project: 'DemoProject',
    entity: 'Worker-Dev',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  const realProfile = fs.realpathSync(profilePath);
  const attId = randomUUID();
  const attBody = Buffer.from('worker audit output payload\n', 'utf8');
  const attSha = createHash('sha256').update(attBody).digest('hex');
  const attPath = path.join(root, 'attachments', attId, 'worker-audit-r2.txt');
  fs.mkdirSync(path.dirname(attPath), {recursive: true});
  fs.writeFileSync(attPath, attBody);
  const attRecord: any = {
    id: attId,
    name: 'worker-audit-r2.txt',
    path: attPath,
    mime: 'text/plain; charset=utf-8',
    size: attBody.length,
    sha256: attSha,
    storage: {
      version: 4,
      format: 'cohavero-sqlite',
      database: path.join(root, 'content.sqlite'),
      storeId: randomUUID(),
      objectId: attSha,
      logicalBytes: attBody.length,
      logicalSha256: attSha,
    },
    createdAt: '2026-12-28T13:11:24.532Z',
  };
  store.addAttachment(attRecord);

  const taskId = randomUUID();
  const batchId = randomUUID();
  installWorkerPoolSchema(store.db);
  store.db
    .prepare(
      `INSERT INTO worker_batches (
        id, conversation_id, project_id, task_id, owner_input_id, intent_key, request_hash,
        wake_on, status, wake_state, total_count, completed_count, failed_count, created_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, 'g169-06-batch', 'h-g169-06', 'all', 'completed', 'pending', 1, 1, 0, ?, ?)`,
    )
    .run(batchId, conv.id, conv.project, taskId, randomUUID(), '2026-12-28T13:10:00.000Z', '2026-12-28T13:11:24.000Z');
  const msgId = randomUUID();
  const turnId = 'gemini-' + msgId;
  const wakeText = 'Worker batch demo-01 finished (1/1 completed, 0 failed, 0 cancelled, status=completed).';
  store.enqueue(conv.id, msgId, wakeText, [attId], {
    role: 'system',
    sender: SYSTEM_SENDER_WORKERS,
    taskId,
    deliveryMode: 'after_step',
  });
  store.patchMessage(msgId, {
    status: 'accepted',
    createdAt: '2026-12-28T13:11:24.541Z',
    nativeTurnId: turnId,
    selfContinue: {
      version: 1,
      kind: 'worker_resume',
      batchId,
      taskId,
      ownerInputId: randomUUID(),
      resumeId: msgId,
      createdAt: '2026-12-28T13:11:24.541Z',
    },
    turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: turnId, inputId: msgId},
  });
  store.update(conv.id, {
    nativeId: sessionId,
    activeTaskId: taskId,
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
      dispatchedAt: '2026-12-28T13:11:30.000Z',
      turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: turnId, inputId: msgId},
    },
  });
  store.event(conv.id, 'native', 'gemini/silence_timeout', {
    sessionId,
    inputId: msgId,
    turnId,
    timeoutMs: 1_800_000,
    mode: 'tool_active',
    openToolCount: 1,
    backgroundTaskCount: 0,
    openToolIds: ['call_523883699529392201'],
  });

  const materializedPath = expectedGeminiAttachmentPath(attRecord)!;
  const note = formatGeminiAttachmentNote(attRecord, materializedPath);
  writeTranscript(profilePath, sessionId, [
    userRecord(`${wakeText}\n\n${note}`, '2026-12-28T13:11:24Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T13:25:32Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"git push origin main"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-28T13:25:44Z',
      content: `Created At: 2026-12-28T17:25:44+04:00\nTool is running as a background task with task id: ${sessionId}/task-44031`,
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T13:25:55Z',
      content: 'Waiting for git push to finish.',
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
  assert.equal(store.message(msgId)?.status, 'accepted');
  assert.match(afterConv.error || '', /silence timeout/i);
  assert.match(afterConv.error || '', /30 min/);
  assert.match(afterConv.error || '', /task-44031/);
  assert.match(afterConv.error || '', /open tools: 1/);
  assert.doesNotMatch(afterConv.error || '', /Message confirmation not found/);
  assert.doesNotMatch(afterConv.error || '', /Mail turn was interrupted/);
});

test('G169-07: completed worker_resume with attachment recovers cleanly via transcript reconcile; interrupted service resume without silence timeout reports service continuation, while mail preserves mail error', async (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  fs.mkdirSync(profilePath, {recursive: true});
  const store = new Store(path.join(root, 'workspace.sqlite'));
  onCleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const realProfile = fs.realpathSync(profilePath);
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

  // (a) Completed worker_resume with attachment (no report_task MCP call) recovers cleanly
  const sidDone = randomUUID();
  const convDone = store.create({
    title: 'Worker-Done',
    project: 'DemoProject',
    entity: 'Worker-Done',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  const attId = randomUUID();
  const attBody = Buffer.from('done artifact\n', 'utf8');
  const attSha = createHash('sha256').update(attBody).digest('hex');
  const attPath = path.join(root, 'attachments', attId, 'summary.txt');
  fs.mkdirSync(path.dirname(attPath), {recursive: true});
  fs.writeFileSync(attPath, attBody);
  const attRec: any = {
    id: attId,
    name: 'summary.txt',
    path: attPath,
    mime: 'text/plain',
    size: attBody.length,
    sha256: attSha,
    createdAt: '2026-12-28T14:00:00.000Z',
  };
  store.addAttachment(attRec);

  const doneMsgId = randomUUID();
  const doneTurnId = 'gemini-' + doneMsgId;
  const doneWake = 'Worker batch done1234 finished (1/1 completed).';
  store.enqueue(convDone.id, doneMsgId, doneWake, [attId], {
    role: 'system',
    sender: SYSTEM_SENDER_WORKERS,
    taskId: randomUUID(),
    deliveryMode: 'after_step',
  });
  store.patchMessage(doneMsgId, {
    status: 'accepted',
    createdAt: '2026-12-28T14:00:00.500Z',
    nativeTurnId: doneTurnId,
    turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: doneTurnId, inputId: doneMsgId},
  });
  store.update(convDone.id, {
    nativeId: sidDone,
    status: 'reconciling',
    profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
  });
  writeTranscript(profilePath, sidDone, [
    userRecord(`${doneWake}\n\n${formatGeminiAttachmentNote(attRec, path.resolve(attPath))}`, '2026-12-28T14:00:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T14:00:05Z',
      content: 'Worker output reviewed and finalized.',
    },
  ]);

  const makeAgent = (cid: string) => {
    const a = new GeminiAgent(cfg);
    a.conversation = store.get(cid);
    a.profile = {id: '.gemini', engine: 'gemini', path: profilePath, hasLogin: true, model: 'gemini-4-neon', effort: 'xhigh'} as Profile;
    return a;
  };
  const makeRec = (cid: string) => {
    const agent = makeAgent(cid);
    const ctx = createTestManagerContext({
      cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      allProfiles: () => [agent.profile],
      event: (id, type, title, body) => store.event(id, type, title, body),
      pool: {ensureAgent: async () => agent},
      schedulePump: () => {},
    });
    ctx.turnEngine = createTurnEngine(ctx);
    onCleanup(() => {
      ctx.state.shuttingDown = true;
    });
    return createReconciler(ctx);
  };

  await makeRec(convDone.id).reconcile(convDone.id, false, true);
  assert.equal(store.message(doneMsgId)?.status, 'completed');
  assert.ok(store.messages(convDone.id).some((m) => m.role === 'assistant' && m.text.includes('Worker output reviewed and finalized.')));

  // (b) Interrupted worker_resume without silence timeout -> truthful service continuation error (not Mail turn)
  const sidSvc = randomUUID();
  const convSvc = store.create({
    title: 'Worker-Interrupted',
    project: 'DemoProject',
    entity: 'Worker-Interrupted',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  const svcMsgId = randomUUID();
  const svcTurnId = 'gemini-' + svcMsgId;
  store.enqueue(convSvc.id, svcMsgId, 'Worker batch eof1234 finished.', [], {
    role: 'system',
    sender: SYSTEM_SENDER_WORKERS,
    taskId: randomUUID(),
    deliveryMode: 'after_step',
  });
  store.patchMessage(svcMsgId, {status: 'accepted', createdAt: '2026-12-28T14:05:00.000Z', nativeTurnId: svcTurnId});
  store.update(convSvc.id, {
    nativeId: sidSvc,
    status: 'reconciling',
    profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
  });
  writeTranscript(profilePath, sidSvc, [
    userRecord('Worker batch eof1234 finished.', '2026-12-28T14:05:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T14:05:01Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"npm test"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-28T14:05:02Z',
      content: `Tool is running as a background task with task id: ${sidSvc}/task-9001`,
    },
  ]);
  await makeRec(convSvc.id).reconcile(convSvc.id, false, true);
  assert.equal(store.get(convSvc.id).status, 'waiting_owner');
  assert.match(store.get(convSvc.id).error || '', /Service continuation turn was interrupted with an unfinished operation \(task-9001\)/);
  assert.doesNotMatch(store.get(convSvc.id).error || '', /Mail turn/);

  // (c) Genuine colleague mail interrupted without silence timeout preserves Mail turn message
  const sidMail = randomUUID();
  const convMail = store.create({
    title: 'Colleague-Mail',
    project: 'DemoProject',
    entity: 'Colleague-Mail',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  const mailMsgId = randomUUID();
  const mailTurnId = 'gemini-' + mailMsgId;
  store.enqueue(convMail.id, mailMsgId, 'Please inspect report from peer.', [], {
    role: 'user',
    sender: 'DemoProject/Peer',
    deliveryMode: 'after_step',
  });
  store.patchMessage(mailMsgId, {
    status: 'accepted',
    workId: randomUUID(),
    createdAt: '2026-12-28T14:06:00.000Z',
    nativeTurnId: mailTurnId,
  });
  store.update(convMail.id, {
    nativeId: sidMail,
    status: 'reconciling',
    profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
  });
  writeTranscript(profilePath, sidMail, [
    userRecord('Please inspect report from peer.', '2026-12-28T14:06:00Z'),
    {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T14:06:01Z', content: ''},
  ]);
  await makeRec(convMail.id).reconcile(convMail.id, false, true);
  assert.equal(store.get(convMail.id).status, 'waiting_owner');
  assert.match(store.get(convMail.id).error || '', /Mail turn was interrupted/);
});

test('G169-08: pre-ACK sending worker_resume settles on completed transcript recovery, truncated RUNNING silence_timeout stays waiting_owner, and legacy audit_resume keeps service continuation diagnostics (R1-02, R1-06, R1-08)', async (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  fs.mkdirSync(profilePath, {recursive: true});
  const store = new Store(path.join(root, 'workspace.sqlite'));
  onCleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const realProfile = fs.realpathSync(profilePath);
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

  const makeRec = (cid: string) => {
    const agent = new GeminiAgent(cfg);
    agent.conversation = store.get(cid);
    agent.profile = {id: '.gemini', engine: 'gemini', path: profilePath, hasLogin: true, model: 'gemini-4-neon', effort: 'xhigh'} as Profile;
    const ctx = createTestManagerContext({
      cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      allProfiles: () => [agent.profile],
      event: (id, type, title, body) => store.event(id, type, title, body),
      pool: {ensureAgent: async () => agent},
      schedulePump: () => {},
    });
    ctx.turnEngine = createTurnEngine(ctx);
    onCleanup(() => {
      ctx.state.shuttingDown = true;
    });
    return createReconciler(ctx);
  };

  // (a) R1-02: Manager restart while worker_resume is still `sending` with `nativeTurnId: undefined`
  const sidPreAck = randomUUID();
  const convPreAck = store.create({
    title: 'Worker-PreAck',
    project: 'DemoProject',
    entity: 'Worker-PreAck',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  const attId = randomUUID();
  const attBody = Buffer.from('pre-ack worker output\n', 'utf8');
  const attSha = createHash('sha256').update(attBody).digest('hex');
  const attPath = path.join(root, 'attachments', attId, 'preack.txt');
  fs.mkdirSync(path.dirname(attPath), {recursive: true});
  fs.writeFileSync(attPath, attBody);
  const attRec: any = {
    id: attId,
    name: 'preack.txt',
    path: attPath,
    mime: 'text/plain',
    size: attBody.length,
    sha256: attSha,
    createdAt: '2026-12-28T15:00:00.000Z',
  };
  store.addAttachment(attRec);

  const preAckMsgId = randomUUID();
  const preAckWake = 'Worker batch preack01 finished (1/1 completed).';
  store.enqueue(convPreAck.id, preAckMsgId, preAckWake, [attId], {
    role: 'system',
    sender: SYSTEM_SENDER_WORKERS,
    taskId: randomUUID(),
    deliveryMode: 'after_step',
  });
  // Still `sending`, `nativeTurnId` not yet recorded before restart!
  store.patchMessage(preAckMsgId, {
    status: 'sending',
    createdAt: '2026-12-28T15:00:00.500Z',
  });
  store.update(convPreAck.id, {
    nativeId: sidPreAck,
    status: 'reconciling',
    profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
  });
  writeTranscript(profilePath, sidPreAck, [
    userRecord(`${preAckWake}\n\n${formatGeminiAttachmentNote(attRec, path.resolve(attPath))}`, '2026-12-28T15:00:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T15:00:04Z',
      content: 'Pre-ACK worker turn completed cleanly.',
    },
  ]);

  await makeRec(convPreAck.id).reconcile(convPreAck.id, false, true);
  assert.equal(store.message(preAckMsgId)?.status, 'completed');
  assert.equal(store.message(preAckMsgId)?.nativeTurnId, 'gemini-' + preAckMsgId);
  assert.equal(store.message(preAckMsgId)?.completionPending, false);
  assert.equal(store.get(convPreAck.id).status, 'completed');
  assert.equal(store.get(convPreAck.id).currentExecution?.phase, 'finished');
  assert.ok(store.messages(convPreAck.id).some((m) => m.role === 'assistant' && m.text.includes('Pre-ACK worker turn completed cleanly.')));

  // (b) R1-06: End-to-end reconcile with truncated RUNNING tool output + silence_timeout preserves waiting_owner, noReplay, and timeout details
  const sidTrunc = randomUUID();
  const convTrunc = store.create({
    title: 'Worker-TruncRun',
    project: 'DemoProject',
    entity: 'Worker-TruncRun',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  const truncMsgId = randomUUID();
  const truncTurnId = 'gemini-' + truncMsgId;
  store.enqueue(convTrunc.id, truncMsgId, preAckWake, [attId], {
    role: 'system',
    sender: SYSTEM_SENDER_WORKERS,
    taskId: randomUUID(),
    deliveryMode: 'after_step',
  });
  store.patchMessage(truncMsgId, {
    status: 'accepted',
    createdAt: '2026-12-28T15:10:00.500Z',
    nativeTurnId: truncTurnId,
  });
  store.update(convTrunc.id, {
    nativeId: sidTrunc,
    status: 'reconciling',
    profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
  });
  store.event(convTrunc.id, 'native', 'gemini/silence_timeout', {
    sessionId: sidTrunc,
    inputId: truncMsgId,
    turnId: truncTurnId,
    timeoutMs: 1_800_000,
    mode: 'tool_active',
    openToolCount: 1,
    backgroundTaskCount: 1,
    backgroundTaskIds: [`${sidTrunc}/task-7777`],
  });
  writeTranscript(profilePath, sidTrunc, [
    userRecord(`${preAckWake}\n\n${formatGeminiAttachmentNote(attRec, path.resolve(attPath))}`, '2026-12-28T15:10:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T15:10:01Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"git push"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-28T15:10:02Z',
      truncated_fields: ['content'],
      content: 'Created At: 2026-12-28T19:10:02+04:00\nTool is running...<truncated>',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T15:10:03Z',
      content: 'Waiting for completion.',
    },
  ]);

  await makeRec(convTrunc.id).reconcile(convTrunc.id, false, true);
  assert.equal(store.get(convTrunc.id).status, 'waiting_owner');
  assert.equal(store.message(truncMsgId)?.status, 'accepted');
  assert.match(store.get(convTrunc.id).error || '', /silence timeout/i);
  assert.match(store.get(convTrunc.id).error || '', /task-7777/);

  // (c) R1-08: Verified legacy G152 audit_resume (older sender 'Audit \u00b7 GPT-6.2-Astra') reports service continuation + unfinished task ID
  const sidLeg = randomUUID();
  const convLeg = store.create({
    title: 'Legacy-Audit-Resume',
    project: 'DemoProject',
    entity: 'Legacy-Audit-Resume',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  const legTaskId = randomUUID();
  const legAuditId = randomUUID();
  const legOwnerInputId = randomUUID();
  store.db
    .prepare(
      `INSERT INTO audit_runs (
        id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
        initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
        status, wake_state, request_json, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'leg-r108', 'h-r108', 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'completed', 'pending', '{"goal":"leg"}', ?, ?)`,
    )
    .run(legAuditId, convLeg.id, convLeg.project, `agent:${legTaskId}:${legOwnerInputId}`, legTaskId, legOwnerInputId, '2026-12-28T15:20:00.000Z', '2026-12-28T15:20:01.000Z');
  const legMsgId = randomUUID();
  const legTurnId = 'gemini-' + legMsgId;
  store.enqueue(convLeg.id, legMsgId, 'Sidecar audit finished (legacy sender).', [], {
    role: 'system',
    sender: 'Audit \u00b7 GPT-6.2-Astra',
    taskId: legTaskId,
    deliveryMode: 'after_step',
  });
  store.patchMessage(legMsgId, {
    status: 'accepted',
    createdAt: '2026-12-28T15:20:02.000Z',
    nativeTurnId: legTurnId,
    selfContinue: {
      version: 1,
      kind: 'audit_resume',
      auditId: legAuditId,
      taskId: legTaskId,
      ownerInputId: legOwnerInputId,
      resumeId: legMsgId,
      createdAt: '2026-12-28T15:20:02.000Z',
    },
  });
  store.update(convLeg.id, {
    nativeId: sidLeg,
    activeTaskId: legTaskId,
    status: 'reconciling',
    profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
  });
  writeTranscript(profilePath, sidLeg, [
    userRecord('Sidecar audit finished (legacy sender).', '2026-12-28T15:20:02Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T15:20:03Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"npm test"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-28T15:20:04Z',
      content: `Tool is running as a background task with task id: ${sidLeg}/task-5555`,
    },
  ]);

  await makeRec(convLeg.id).reconcile(convLeg.id, false, true);
  assert.equal(store.get(convLeg.id).status, 'waiting_owner');
  assert.equal(store.message(legMsgId)?.status, 'accepted');
  assert.match(store.get(convLeg.id).error || '', /Service continuation turn was interrupted with an unfinished operation \(task-5555\)/);
  assert.doesNotMatch(store.get(convLeg.id).error || '', /Mail turn/);
});

test('G169-09: pre-ACK binding rejects conflicting execution/ACK/session/identity, genuine mail preserves mail receipt warning on silence timeout, and contradictory selfContinue overrides canonical sender (R2-04, R2-06, R2-07)', async (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  fs.mkdirSync(profilePath, {recursive: true});
  const store = new Store(path.join(root, 'workspace.sqlite'));
  onCleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const realProfile = fs.realpathSync(profilePath);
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

  const makeRec = (cid: string, onReadHook?: () => void) => {
    const agent = new GeminiAgent(cfg);
    agent.conversation = store.get(cid);
    agent.profile = {id: '.gemini', engine: 'gemini', path: profilePath, hasLogin: true, model: 'gemini-4-neon', effort: 'xhigh'} as Profile;
    if (onReadHook) {
      const origRead = agent.read.bind(agent);
      agent.read = async (opts?: any) => {
        const res = await origRead(opts);
        onReadHook();
        return res;
      };
    }
    const ctx = createTestManagerContext({
      cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      allProfiles: () => [agent.profile],
      event: (id, type, title, body) => store.event(id, type, title, body),
      pool: {ensureAgent: async () => agent},
      schedulePump: () => {},
    });
    ctx.turnEngine = createTurnEngine(ctx);
    onCleanup(() => {
      ctx.state.shuttingDown = true;
    });
    return createReconciler(ctx);
  };

  // (a) R2-04: Pre-ACK binding rejects conflicting running execution, concurrent conflicting ACK, foreign executionBinding session, and conflicting turnIdentity
  const r204Cases: Array<{
    name: string;
    setup: (cid: string, sid: string, msgId: string) => void;
    onRead?: (cid: string, msgId: string) => void;
  }> = [
    {
      name: 'different running currentExecution',
      setup: (cid, sid) => {
        store.update(cid, {
          currentExecution: {
            version: 1,
            conversationId: cid,
            nativeSessionId: sid,
            turnId: 'gemini-' + randomUUID(),
            inputId: randomUUID(),
            phase: 'running',
            startedAt: '2026-12-28T16:20:00.000Z',
            startStatus: 'exact',
            startSource: 'adapter',
            precision: 'ms',
            dispatchedAt: '2026-12-28T16:20:00.000Z',
          } as any,
        });
      },
    },
    {
      name: 'conflicting ACK arriving during async agent.read',
      setup: () => {},
      onRead: (_cid, msgId) => {
        store.patchMessage(msgId, {nativeTurnId: 'gemini-conflicting-ack'});
      },
    },
    {
      name: 'foreign executionBinding nativeSessionId',
      setup: (cid) => {
        store.update(cid, {
          executionBinding: {
            nativeSessionId: randomUUID(),
            engine: 'gemini',
            profile: '.gemini',
            executionHostId: null,
            profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
            pendingInputId: null,
            previousTurnId: null,
          },
        });
      },
    },
    {
      name: 'conflicting existing turnIdentity',
      setup: (_cid, _sid, msgId) => {
        store.patchMessage(msgId, {
          turnIdentity: {
            quality: 'adapter_input_id',
            nativeTurnId: null,
            adapterTurnId: 'gemini-other-turn',
            inputId: randomUUID(),
          },
        });
      },
    },
  ];

  for (const tc of r204Cases) {
    const sid = randomUUID();
    const conv = store.create({
      title: `R2-04 ${tc.name}`,
      project: 'DemoProject',
      entity: 'Worker-R204',
      cwd: root,
      engine: 'gemini',
      profile: '.gemini',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    });
    const msgId = randomUUID();
    store.enqueue(conv.id, msgId, `Confirm pre-ACK ${tc.name}`, [], {
      role: 'system',
      sender: SYSTEM_SENDER_WORKERS,
      taskId: randomUUID(),
      deliveryMode: 'after_step',
    });
    store.patchMessage(msgId, {status: 'sending', createdAt: '2026-12-28T16:20:00.500Z'});
    store.update(conv.id, {
      nativeId: sid,
      status: 'reconciling',
      profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
    });
    tc.setup(conv.id, sid, msgId);
    writeTranscript(profilePath, sid, [
      userRecord(`Confirm pre-ACK ${tc.name}`, '2026-12-28T16:20:00Z'),
      {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T16:20:02Z', content: 'Done.'},
    ]);
    await makeRec(conv.id, tc.onRead ? () => tc.onRead!(conv.id, msgId) : undefined).reconcile(conv.id, false, true);
    assert.equal(store.get(conv.id).status, 'waiting_owner', `Case "${tc.name}" must fail closed to waiting_owner`);
    assert.equal(store.message(msgId)?.status, 'sending', `Case "${tc.name}" must keep input unsettled`);
    assert.match(store.get(conv.id).error || '', /could not be bound/, `Case "${tc.name}" error`);
    assert.equal(
      store.messages(conv.id).some((m) => m.role === 'assistant'),
      false,
      `Case "${tc.name}" must not write an orphan assistant reply`,
    );
  }

  // (b) R2-06: Genuine incoming mail hitting silence_timeout preserves mail receipt warning (both with and without open tools)
  for (const withOpenTool of [true, false]) {
    const sid = randomUUID();
    const conv = store.create({
      title: `Mail-Silence-${withOpenTool ? 'open' : 'clean'}`,
      project: 'DemoProject',
      entity: 'Mail-Target',
      cwd: root,
      engine: 'gemini',
      profile: '.gemini',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    });
    const mailId = randomUUID();
    const mailTurnId = 'gemini-' + mailId;
    store.enqueue(conv.id, mailId, 'Handle incoming peer work.', [], {
      role: 'user',
      sender: 'DemoProject/Peer',
      deliveryMode: 'after_step',
    });
    store.patchMessage(mailId, {
      status: 'accepted',
      workId: randomUUID(),
      createdAt: '2026-12-28T16:30:00.000Z',
      nativeTurnId: mailTurnId,
    });
    store.update(conv.id, {
      nativeId: sid,
      status: 'reconciling',
      profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
    });
    store.event(conv.id, 'native', 'gemini/silence_timeout', {
      sessionId: sid,
      inputId: mailId,
      turnId: mailTurnId,
      timeoutMs: 1_800_000,
      mode: withOpenTool ? 'tool_active' : 'idle',
      openToolCount: withOpenTool ? 1 : 0,
      backgroundTaskCount: 0,
    });
    const records: any[] = [userRecord('Handle incoming peer work.', '2026-12-28T16:30:00Z')];
    if (withOpenTool) {
      records.push(
        {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T16:30:01Z', tool_calls: [{name: 'run_command', args: {CommandLine: '"work.sh"'}}], content: ''},
        {source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-28T16:30:02Z', content: `Tool is running as a background task with task id: ${sid}/task-6600\n`},
      );
    } else {
      records.push({source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T16:30:01Z', content: ''});
    }
    writeTranscript(profilePath, sid, records);
    const draftId = 'native-' + mailTurnId + '-partial';
    store.reply(conv.id, draftId, 'Pending', 'streaming', {nativeTurnId: mailTurnId}, {draft: true});
    await makeRec(conv.id).reconcile(conv.id, false, true);
    const err = store.get(conv.id).error || '';
    assert.equal(store.get(conv.id).status, 'waiting_owner');
    assert.equal(store.message(mailId)?.status, 'accepted');
    assert.equal(store.message(draftId)?.status, 'interrupted');
    assert.match(err, /Mail turn was interrupted by Gemini silence timeout/i);
    assert.match(err, /Verify its receipt and actual outcome; automatic retry is disabled/);
    assert.match(err, /30 min/);
    if (withOpenTool) assert.match(err, /task-6600/);
  }

  // (c) R2-07: Contradictory selfContinue receipt on a canonical SYSTEM_SENDER_AUDIT message must NOT classify as verified service resume
  const sidBadSc = randomUUID();
  const convBadSc = store.create({
    title: 'Bad-Audit-Receipt',
    project: 'DemoProject',
    entity: 'Bad-Audit-Receipt',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  const badScId = randomUUID();
  const badScTurnId = 'gemini-' + badScId;
  store.enqueue(convBadSc.id, badScId, 'Contradictory audit wake.', [], {
    role: 'system',
    sender: SYSTEM_SENDER_AUDIT,
    taskId: randomUUID(),
    deliveryMode: 'after_step',
  });
  store.patchMessage(badScId, {
    status: 'accepted',
    createdAt: '2026-12-28T16:40:00.000Z',
    nativeTurnId: badScTurnId,
    selfContinue: {
      version: 1,
      kind: 'audit_resume',
      auditId: 'nonexistent-audit-id',
      taskId: randomUUID(), // mismatched taskId
      ownerInputId: randomUUID(),
      resumeId: randomUUID(), // mismatched resumeId
      createdAt: '2026-12-28T16:40:00.000Z',
    },
  });
  store.update(convBadSc.id, {
    nativeId: sidBadSc,
    status: 'reconciling',
    profileBinding: {id: '.gemini', path: realProfile, appDataDir: 'antigravity-cli'},
  });
  writeTranscript(profilePath, sidBadSc, [
    userRecord('Contradictory audit wake.', '2026-12-28T16:40:00Z'),
    {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T16:40:01Z', content: ''},
  ]);
  await makeRec(convBadSc.id).reconcile(convBadSc.id, false, true);
  assert.equal(store.get(convBadSc.id).status, 'waiting_owner');
  assert.equal(store.message(badScId)?.status, 'accepted');
  assert.match(store.get(convBadSc.id).error || '', /Mail turn was interrupted/);
  assert.doesNotMatch(store.get(convBadSc.id).error || '', /Service continuation turn/);
});

function incomingTurn(t: test.TestContext, engine: 'gemini' | 'codex' | 'claude' = 'gemini') {
  const {root, onCleanup} = makeFixtureRoot(t);
  const store = new Store(':memory:');
  onCleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const notified: string[] = [];
  const ctx = createTestManagerContext({
    store, workspaceMail: mail, ownerTasks,
    notify: (id, list) => { if (list) notified.push(id); },
    event: (id, type, title, body) => store.event(id, type, title, body),
  });
  const projector = createSessionProjector(ctx);
  const sid = randomUUID();
  const base = {project: 'Demo', cwd: root, engine, profile: '.' + engine};
  const parentChat = store.create({...base, entityId: randomUUID(), entity: 'Lead', status: 'waiting_children'});
  const chat = store.create({...base, entityId: randomUUID(), entity: 'Worker', nativeId: sid});
  const cid = chat.id;
  mail.sync([parentChat, chat].map((c) => projector.personalSessionSpec(c)));
  const parent = ownerTasks.create(parentChat.id, randomUUID());
  const work = mail.submit(parentChat.entityId!, {
    to: chat.entityId!, text: 'Check the build', key: randomUUID(), parent: parent.id,
  }).work;
  mail.save({...parent, status: 'waiting_children'});
  const mid = mail.attachAutoDispatch(work.id, cid, () => {}, {
    expectedStopRevision: 'open', policyUpdatedAt: 1, autoDispatchSince: 1, cutoffWorkRowId: 0,
  })!;
  const turn = engine + '-' + mid;
  const msg = store.patchMessage(mid, {status: 'accepted', nativeTurnId: turn});
  mail.started(msg);
  store.update(cid, {status: 'reconciling'});
  const draft = 'native-' + turn + '-partial';
  store.reply(cid, draft, 'Partial result', 'streaming', {nativeTurnId: turn}, {draft: true});
  store.reply(cid, 'unrelated', 'Other turn', 'streaming', {nativeTurnId: 'other'});
  const gemini = new GeminiAgent(ctx.cfg);
  const agent: Agent = gemini;
  if (engine === 'gemini') {
    gemini.conversation = store.get(cid);
    gemini.profile = {id: chat.profile, engine, path: root, hasLogin: true, model: 'gemini-4-neon', effort: 'high'};
    writeTranscript(root, sid, [
      userRecord(msg.text, msg.createdAt),
      {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: msg.createdAt,
        tool_calls: [{name: 'run_command', args: {CommandLine: 'build'}}], content: ''},
      {source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: msg.createdAt,
        content: 'Tool is running as a background task with task id: ' + sid + '/task-6600'},
    ]);
    store.event(cid, 'native', 'gemini/silence_timeout', {
      sessionId: sid, inputId: mid, turnId: turn, timeoutMs: 1_800_000, mode: 'tool_active',
      backgroundTaskCount: 1, backgroundTaskIds: [sid + '/task-6600'], openToolCount: 0,
    });
  } else {
    agent.read = async () => ({thread: {id: sid, turns: [
      {id: turn, status: 'interrupted', items: [{type: 'userMessage', clientId: mid}]},
    ]}});
  }
  ctx.pool.ensureAgent = async () => agent;
  const reconcile = () => createReconciler(ctx).reconcile(cid, false, true);
  return {store, mail, ctx, cid, mid, draft, work, parentChat, notified, projector, reconcile, agent, turn, sid};
}

for (const scenario of ['inProgress', 'wrong thread', 'conflicting ACK', 'settled during read', 'work relinked during read']) {
  test('Local Codex keeps streaming drafts intact for ' + scenario, async (t) => {
    const {store, mail, cid, mid, draft, work, reconcile, agent, turn, sid} = incomingTurn(t, 'codex');
    let expectedWork = mail.get(work.id);
    agent.read = async () => {
      if (scenario === 'conflicting ACK') store.patchMessage(mid, {nativeTurnId: 'other'});
      if (scenario === 'settled during read') store.patchMessage(mid, {status: 'completed'});
      if (scenario === 'work relinked during read') {
        mail.save({...expectedWork, messageId: randomUUID()});
        expectedWork = mail.get(work.id);
      }
      return {thread: {id: scenario === 'wrong thread' ? randomUUID() : sid, turns: [{
        id: turn, status: scenario === 'inProgress' ? 'inProgress' : 'interrupted',
        items: [{type: 'userMessage', clientId: mid}],
      }]}};
    };
    await reconcile();
    assert.equal(store.get(cid).status, 'waiting_owner');
    assert.equal(store.message(draft)?.status, 'streaming');
    assert.equal(store.message('unrelated')?.status, 'streaming');
    assert.equal(store.message(mid)?.status, scenario === 'settled during read' ? 'completed' : 'accepted');
    if (scenario.endsWith('during read')) assert.deepEqual(mail.get(work.id), expectedWork);
    else assert.equal(mail.get(work.id).status, 'uncertain');
  });
}

test('Pre-ACK failed mail interrupts only the draft for the confirmed native turn', async (t) => {
  const {store, mail, mid, draft, work, reconcile, agent, turn, sid} = incomingTurn(t, 'codex');
  store.patchMessage(mid, {status: 'sending', nativeTurnId: null});
  agent.read = async () => ({thread: {id: sid, turns: [
    {id: turn, status: 'failed', items: [{type: 'userMessage', clientId: mid}]},
  ]}});
  await reconcile();
  assert.equal(mail.get(work.id).status, 'uncertain');
  assert.equal(store.message(mid)?.nativeTurnId, null);
  assert.equal(store.message(draft)?.status, 'interrupted');
  assert.equal(store.message('unrelated')?.status, 'streaming');
});

test('Draft interruption rolls back with a failed incoming work update', async (t) => {
  const {store, mail, cid, draft, work, reconcile} = incomingTurn(t, 'codex');
  t.mock.method(mail, 'finished', () => { throw Error('Cannot save work'); });
  await assert.rejects(reconcile, /Cannot save work/);
  assert.equal(store.get(cid).status, 'reconciling');
  assert.equal(mail.get(work.id).status, 'running');
  assert.equal(store.message(draft)?.status, 'streaming');
});

for (const engine of ['codex', 'claude'] as const) {
  test(engine + ' reconcile read failure with an idle adapter exposes all work decisions', async (t) => {
    const {store, ctx, cid, mid, work, projector, reconcile, turn, sid} = incomingTurn(t, engine);
    const idleAgent = engine === 'codex' ? new CodexAgent(ctx.cfg) : new ClaudeAgent(ctx.cfg);
    idleAgent.turnId = '';
    idleAgent.read = async () => { throw Error('History unavailable'); };
    ctx.lanes.setAgent(cid, idleAgent);
    ctx.pool.ensureAgent = async () => idleAgent;
    store.update(cid, {currentExecution: {
      version: 1, conversationId: cid, inputId: mid, nativeSessionId: sid, turnId: turn,
      phase: 'running', startStatus: 'known', startSource: 'native_turn_started_at',
      startedAt: new Date().toISOString(), precision: 'seconds',
    }});
    await reconcile();
    const project = () => projector.projectConversationSession(store.get(cid), {
      checkedAt: new Date().toISOString(), processes: [], error: null,
    });
    const session = project();
    assert.equal(ctx.lanes.hasIdleAdapter(cid), true);
    assert.equal(store.get(cid).status, 'waiting_owner');
    assert.equal(store.get(cid).currentExecution?.phase, 'running');
    assert.equal(session.execution.state, 'observed');
    assert.equal(session.laneView?.blockingIncomingWork?.id, work.id);
    assert.deepEqual(session.laneView?.blockingIncomingWork?.overrideActions, {
      canResume: true, canCancel: true, canCancelAndSend: true,
    });
    ctx.lanes.setStarting(cid, Promise.resolve(idleAgent));
    assert.equal(project().execution.state, 'running');
    ctx.lanes.clearStarting(cid);
    ctx.lanes.setFinishing(cid, true);
    assert.equal(project().execution.state, 'running');
    ctx.lanes.setFinishing(cid, false);
    store.update(cid, {status: 'running'});
    assert.equal(project().execution.state, 'running');
    store.update(cid, {status: 'paused_by_owner'});
    idleAgent.turnId = turn;
    assert.equal(project().execution.state, 'running');
  });
}

test('Incoming Gemini silence timeout exposes work decisions without replay or owner confirmation', async (t) => {
  const {store, mail, cid, mid, draft, work, parentChat, notified, projector, reconcile} = incomingTurn(t);
  assert.equal(mail.get(work.id).status, 'running');
  await reconcile();
  const chat = store.get(cid);
  const blocked = mail.get(work.id);
  assert.equal(chat.status, 'waiting_owner');
  assert.equal(blocked.status, 'uncertain');
  assert.equal(blocked.reason, chat.error);
  assert.match(blocked.reason, /Gemini silence timeout.*30 min/i);
  assert.match(blocked.reason, /task-6600/);
  assert.equal(blocked.progressGuard?.failures, 1);
  assert.equal(store.message(mid)?.status, 'accepted');
  assert.equal(store.message(draft)?.status, 'interrupted');
  assert.equal(store.message('unrelated')?.status, 'streaming');
  assert.deepEqual(store.queuedMessages(cid), []);
  assert.ok(notified.includes(cid) && notified.includes(parentChat.id));
  const view = projector.projectConversationSession(chat, {
    checkedAt: new Date().toISOString(), processes: [], error: null,
  }).laneView;
  assert.equal(view?.blockingIncomingWork?.id, work.id);
  assert.deepEqual(view?.blockingIncomingWork?.overrideActions, {
    canCancel: true, canCancelAndSend: true, canResume: true,
  });
  const decision = evaluateOwnerReconcileConfirm({
    store, conversation: chat, externalActive: false, shuttingDown: false, busy: false,
    hasLiveRequest: false, stopped: false, blockingIncomingWorks: mail.blockingIncomingWorks(cid),
  });
  assert.equal(decision.allowed, false);
  assert.match(decision.denyReason || '', /incoming colleague/);
});

for (const flag of ['runBusy', 'engineMaintenance']) {
  test('Incoming work stays running during ' + flag, async (t) => {
    const {ctx, mail, work, reconcile} = incomingTurn(t);
    ctx.pool.ensureAgent = async () => { throw Object.assign(Error(flag), {[flag]: true}); };
    await reconcile();
    assert.equal(mail.get(work.id).status, 'running');
  });
}

for (const engine of ['codex', 'claude'] as const) {
  test(engine + ' interrupted incoming work preserves owner pause during history read', async (t) => {
    const {ctx, store, mail, work, cid, mid, draft, reconcile} = incomingTurn(t, engine);
    const ensure = ctx.pool.ensureAgent;
    ctx.pool.ensureAgent = async () => {
      store.update(cid, {status: 'paused_by_owner'});
      return ensure(cid);
    };
    await reconcile();
    assert.equal(store.get(cid).status, 'paused_by_owner');
    assert.equal(mail.get(work.id).status, 'uncertain');
    assert.match(mail.get(work.id).reason, /Mail turn was interrupted/);
    assert.equal(store.message(mid)?.status, 'accepted');
    assert.equal(store.message(draft)?.status, 'interrupted');
  });
}

test('Startup unblocks parents and reconcile replaces the restart reason without counting another failure', async (t) => {
  const {mail, work, reconcile} = incomingTurn(t);
  mail.save({...mail.get(work.id), progressGuard: {execution: 'earlier', signature: '', repeated: 0, failures: 1}});
  const unblock = t.mock.method(mail, 'unblockParents');
  mail.recover();
  assert.equal(unblock.mock.callCount(), 1);
  assert.equal(mail.get(work.id).status, 'uncertain');
  assert.equal(mail.get(work.id).reason, 'Manager restarted; reconciling started attempt');
  await reconcile();
  assert.equal(unblock.mock.callCount(), 2);
  assert.match(mail.get(work.id).reason, /Gemini silence timeout/);
  assert.equal(mail.get(work.id).progressGuard?.failures, 1);
});

test('A disconnect cannot mark a concurrently settled incoming attempt uncertain', async (t) => {
  const {ctx, store, mail, work, mid, reconcile} = incomingTurn(t);
  ctx.pool.ensureAgent = async () => {
    store.patchMessage(mid, {status: 'completed'});
    throw Error('Disconnected');
  };
  await reconcile();
  assert.equal(store.message(mid)?.status, 'completed');
  assert.equal(mail.get(work.id).status, 'running');
  assert.equal(mail.get(work.id).progressGuard, undefined);
});
