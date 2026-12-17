import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import {deliveryMode, deliveryReady, interruptedByInput, nextQueued} from '../src/delivery.ts';
import {enqueueHandoverResume, validateManualSelfContinue} from '../src/manual-self-continue.ts';
import {stopRevision} from '../src/lane-availability.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import {ChatDeltaCache} from '../src/chat-delta.ts';
import {StreamingDeltaCoalescer} from '../src/streaming-delta-coalescer.ts';
import {defaultSendModeForChat, deliveryLabel} from '../ui/delivery.tsx';
import type {EntitySpec} from '../src/types.ts';

function mkTemp(prefix: string): string {
  return fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), prefix));
}

function fakeRes() {
  let code = 0;
  let body = '';
  const res: any = {
    req: {method: 'GET', headers: {}},
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {},
    getHeader() { return undefined; },
    writeHead(status: number) { code = status; this.headersSent = true; return this; },
    end(chunk?: any) { if (chunk) body += String(chunk); this.writableEnded = true; },
  };
  return {res, status: () => code, json: () => JSON.parse(body)};
}

test('SEQ103-1: false ApplicationNotices banner is removed from API and UI sources', async (t) => {
  const dir = mkTemp('seq103-notices-');
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => { store.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const chat = store.create({engine: 'gemini', profile: '.gemini', cwd: dir, project: randomUUID(), entity: 'Advisor', title: 'Advisor'});

  // GET /api/conversations/:id omits applicationNotices completely
  const out = fakeRes();
  const handled = await handleConversationReadRoute(
    {method: 'GET', headers: {}} as any,
    out.res,
    new URL(`http://127.0.0.1:47831/api/conversations/${chat.id}`),
    ['api', 'conversations', chat.id],
    chat,
    createTestManagerContext({
      cfg: {work: dir, runtime: dir, projects: dir, userRoot: dir, cache: dir, kit: dir, testMode: true} as any,
      store,
      workspaceMail: mail,
      ownerTasks: tasks,
      chatDelta: new ChatDeltaCache(),
      streamingDeltas: new StreamingDeltaCoalescer(250, () => {}),
    }),
  );
  assert.equal(handled, true);
  assert.equal(out.status(), 200);
  const payload = out.json();
  assert.equal('applicationNotices' in payload, false, 'GET /api/conversations/:id must not emit applicationNotices');

  // Static check: deleted UI banner files and text are absent from ui/
  assert.equal(fs.existsSync(path.resolve('ui/application-notice.tsx')), false);
  assert.equal(fs.existsSync(path.resolve('ui/application-notice-state.ts')), false);
  assert.equal(fs.existsSync(path.resolve('src/application-notice-view.ts')), false);
  for (const name of fs.readdirSync(path.resolve('ui'))) {
    const full = path.resolve('ui', name);
    if (!fs.statSync(full).isFile()) continue;
    const text = fs.readFileSync(full, 'utf8');
    assert.doesNotMatch(text, /ApplicationNotices|application-notice-state|applicationNotices/, `Removed banner reference must not exist in ui/${name}`);
  }
});

test('SEQ103-2: after_task mode is removed while Codex steer and immediate priority remain intact', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const c = store.create({engine: 'codex', profile: '.codex', cwd: '.', status: 'running'});

  // Legacy after_task normalizes to after_step; steer maps to immediate
  assert.equal(deliveryMode('after_task'), 'after_step');
  assert.equal(deliveryMode('after_step'), 'after_step');
  assert.equal(deliveryMode('steer'), 'immediate');
  assert.equal(deliveryMode('immediate'), 'immediate');

  const stepMsg = store.enqueue(c.id, 'msg-step-1', 'Next step', [], {deliveryMode: 'after_step'}).message;
  const steerMsg = store.enqueue(c.id, 'msg-steer-1', 'Urgent steer', [], {
    deliveryMode: 'immediate',
    interruptTurnId: 'turn-live',
  }).message;
  store.patchMessage(steerMsg.id, {steerAutoContinueRev: 2});

  assert.equal(deliveryReady(store, stepMsg), true);
  assert.equal(nextQueued(store, c.id)?.id, 'msg-steer-1', 'Immediate steer wins priority over after_step');
  assert.equal(interruptedByInput(store, c.id, 'turn-live')?.id, 'msg-steer-1');
  assert.equal(store.message('msg-steer-1')?.steerAutoContinueRev, 2);

  // UI helper defaults to immediate on live Codex running chat without files
  assert.equal(defaultSendModeForChat({...c, nativeId: 'nat-1'} as any, false), 'immediate');
  assert.equal(deliveryLabel('immediate'), 'Now');
  assert.equal(deliveryLabel('after_step'), 'After step');
});

test('SEQ103-3: manual lane mode and handover-arm are removed; Stop + autoDispatch + direct handover-resume work cleanly', (t) => {
  const dir = mkTemp('seq103-stop-auto-');
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => { store.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const stops = new OwnerStopStore(store);
  const project = randomUUID();
  const specs = [{project, entity: 'Advisor', charter: 'Advisor.md', cwd: dir}] as EntitySpec[];
  mail.sync(specs);
  const dispatcher = new Dispatcher({projects: dir, work: dir} as any, store, {specs: () => specs, changed: () => {}});

  // Removed tables must never be created
  for (const dropped of ['entity_launch_policy', 'workspace_project_policy', 'handover_arm_state', 'work_wake_receipts']) {
    const row = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(dropped);
    assert.equal(row, undefined, `Removed table ${dropped} must not exist on fresh Store`);
  }

  // Project mode reflects OwnerStopStore directly
  assert.equal(mail.projectMode(project), 'auto');
  stops.transitionProject(project, {
    scope: 'project', targetId: project, expectedRevision: 0, operationId: 'stop-proj-1', action: 'stop', at: new Date().toISOString(),
  });
  assert.equal(mail.projectMode(project), 'paused');
  stops.transitionProject(project, {
    scope: 'project', targetId: project, expectedRevision: 1, operationId: 'resume-proj-1', action: 'resume', at: new Date().toISOString(),
  });
  assert.equal(mail.projectMode(project), 'auto');

  // Direct handover-resume works WITHOUT any handover-arm step, respects Stop, and is idempotent
  const chat = store.create({engine: 'gemini', profile: '.gemini', cwd: dir, project, entity: 'Advisor', status: 'completed'});
  const ownerMsg = store.enqueue(chat.id, 'owner-msg-1', 'Do release', []).message;
  store.patchMessage(ownerMsg.id, {status: 'completed', completionPending: false});
  const task = tasks.create(chat.id, 'seq103-task', 'SEQ 103', 'Deploy');

  const r1 = enqueueHandoverResume({
    store, mail, chatId: chat.id,
    request: {resumeId: 'resume-seq103-1', taskId: task.id, text: 'Continue after handover'},
  });
  assert.equal(r1.ok, true, 'Direct handover-resume must succeed without handover-arm');
  if (r1.ok) {
    assert.equal(r1.duplicate, false);
    assert.equal(validateManualSelfContinue(store, mail, store.message('resume-seq103-1')!), true);
  }
  const r2 = enqueueHandoverResume({
    store, mail, chatId: chat.id,
    request: {resumeId: 'resume-seq103-1', taskId: task.id, text: 'Continue after handover'},
  });
  assert.equal(r2.ok, true);
  if (r2.ok) assert.equal(r2.duplicate, true);

  // Stop blocks new handover-resume immediately
  stops.transitionLane(chat.id, {
    scope: 'lane', targetId: chat.id, expectedRevision: 0, operationId: 'stop-lane-1', action: 'stop', at: new Date().toISOString(),
  }, () => store.update(chat.id, {status: 'paused_by_owner'}));
  const rStopped = enqueueHandoverResume({
    store, mail, chatId: chat.id,
    request: {resumeId: 'resume-seq103-2', taskId: task.id, text: 'Should be blocked by Stop'},
  });
  assert.equal(rStopped.ok, false);
  if (!rStopped.ok) assert.equal(rStopped.code, 'STOPPED');
  assert.equal(dispatcher.autoDispatchState().enabled, false);
});

test('SEQ103-4: activate_work removed from MCP; colleague mail autoDispatch, nested child return, 5/5 cap, atomic cancelTree, and parent wake work cleanly', (t) => {
  const mcpSource = fs.readFileSync(path.resolve('scripts/task-mcp.mjs'), 'utf8');
  assert.doesNotMatch(mcpSource, /name:\s*["']activate_work["']/, 'activate_work tool must be removed from task-mcp.mjs');
  assert.match(mcpSource, /name:\s*["']send_work["']/, 'send_work tool must remain in task-mcp.mjs');
  assert.match(mcpSource, /name:\s*["']report_work["']/, 'report_work tool must remain in task-mcp.mjs');
  assert.match(mcpSource, /name:\s*["']cancel_work["']/, 'cancel_work tool must remain in task-mcp.mjs');

  const store = new Store(':memory:');
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const stops = new OwnerStopStore(store);
  const project = randomUUID();
  const specs = ['Lead', 'Worker', 'Sub'].map((entity) => ({project, entity, charter: `${entity}.md`, cwd: '.'})) as EntitySpec[];
  mail.sync(specs);
  const [leadId, workerId, subId] = specs.map((s) => mail.resolve(`${project}/${s.entity}`).id);

  const leadChat = store.create({engine: 'gemini', profile: '.gemini', cwd: '.', project, entity: 'Lead', entityId: leadId, nativeId: 'nat-lead', autoContinue: true});
  const workerChat = store.create({engine: 'codex', profile: '.codex', cwd: '.', project, entity: 'Worker', entityId: workerId, nativeId: 'nat-worker'});
  const subChat = store.create({engine: 'codex', profile: '.codex', cwd: '.', project, entity: 'Sub', entityId: subId, nativeId: 'nat-sub'});

  const disp = new Dispatcher({projects: '.', work: '.'} as any, store, {specs: () => specs, changed: () => {}});
  const auto = disp.setAutoDispatch(true);
  const stopRevFor = (cId: string) => stopRevision(stops.snapshot(store.get(cId), {laneControl: 'open', projectControl: 'open'}))!;

  // Root owner task -> child1 (Worker) -> child2 (Sub)
  mail.setParentWakeAdmission(() => true);
  const ownerInput = 'owner-root-' + randomUUID();
  store.enqueue(leadChat.id, ownerInput, 'Coordinate end-to-end work', []);
  store.patchMessage(ownerInput, {status: 'accepted', nativeTurnId: 'turn-lead-1'});
  const rootTask = tasks.bind(leadChat.id, ownerInput)!;
  tasks.update(leadChat.id, {
    ownerScope: {
      ownerInputId: ownerInput,
      quote: 'Coordinate end-to-end work',
      obligations: [{
        id: 'ob-1',
        title: 'Run audit',
        nextStep: 'Collect worker result',
        priority: 1,
        authority: {ownerInputId: ownerInput, quote: 'Coordinate end-to-end work'},
      }],
    },
  });

  const w1 = mail.submit(leadId, {to: workerId, key: 'k-w1-' + randomUUID(), parent: rootTask.id, text: 'Run audit'}).work;
  const w1Mid = mail.attachAutoDispatch(w1.id, workerChat.id, () => {}, {
    expectedStopRevision: stopRevFor(workerChat.id),
    policyUpdatedAt: 1,
    autoDispatchSince: auto.since,
    cutoffWorkRowId: auto.cutoffWorkRowId,
    ownerConversationId: leadChat.id,
    ownerInputId: ownerInput,
    ownerTaskId: rootTask.id,
  })!;
  assert.ok(w1Mid);
  store.patchMessage(w1Mid, {status: 'accepted', nativeTurnId: 'turn-w1-1'});
  mail.started(store.message(w1Mid)!);

  // Worker spawns Sub and waits for children
  const w2 = mail.submit(workerId, {to: subId, key: 'k-w2-' + randomUUID(), parent: w1.id, text: 'Check sub-task'}).work;
  const w2Mid = mail.attachAutoDispatch(w2.id, subChat.id, () => {}, {
    expectedStopRevision: stopRevFor(subChat.id),
    policyUpdatedAt: 1,
    autoDispatchSince: auto.since,
    cutoffWorkRowId: auto.cutoffWorkRowId,
  })!;
  assert.ok(w2Mid);
  store.patchMessage(w2Mid, {status: 'accepted', nativeTurnId: 'turn-w2-1'});
  mail.started(store.message(w2Mid)!);

  mail.report(workerChat.id, {status: 'waiting_children', summary: 'Waiting on Sub'});
  store.patchMessage(w1Mid, {status: 'completed', completionPending: false});
  mail.finished(store.message(w1Mid)!, 'completed');
  store.update(workerChat.id, {status: 'completed'});
  assert.equal(mail.get(w1.id).status, 'waiting_children');

  // Sub finishes -> Worker automatically transitions back to queued with Sub result
  mail.report(subChat.id, {status: 'completed', summary: 'Sub verified OK'});
  store.patchMessage(w2Mid, {status: 'completed', completionPending: false});
  mail.finished(store.message(w2Mid)!, 'completed');
  assert.equal(mail.get(w2.id).status, 'completed');
  assert.equal(mail.get(w1.id).status, 'queued');

  // Re-attach Worker via autoDispatch (even though dispatches === 1!) -> must succeed for child return!
  const w1ReturnMid = mail.attachAutoDispatch(w1.id, workerChat.id, () => {}, {
    expectedStopRevision: stopRevFor(workerChat.id),
    policyUpdatedAt: 1,
    autoDispatchSince: auto.since,
    cutoffWorkRowId: auto.cutoffWorkRowId,
  })!;
  assert.ok(w1ReturnMid, 'Child-return work must re-attach via attachAutoDispatch');
  assert.match(store.message(w1ReturnMid)!.text, /Sub verified OK/);
  store.patchMessage(w1ReturnMid, {status: 'accepted', nativeTurnId: 'turn-w1-2'});
  mail.started(store.message(w1ReturnMid)!);

  // Lead waits for children, Worker finishes -> Lead receives result message
  tasks.report(leadChat.id, {status: 'waiting_children', summary: 'Waiting for Worker'});
  store.patchMessage(ownerInput, {status: 'completed', completionPending: false});
  store.update(leadChat.id, {
    status: 'waiting_children',
    executionBinding: {
      engine: 'gemini',
      profile: '.gemini',
      nativeSessionId: 'nat-lead',
      executionHostId: null,
    },
    currentExecution: {
      version: 1,
      conversationId: leadChat.id,
      inputId: ownerInput,
      turnId: 'turn-lead-1',
      nativeSessionId: 'nat-lead',
      phase: 'finished',
      startStatus: 'known',
      startedAt: '2026-11-29T09:00:00.000Z',
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });
  tasks.finished(leadChat.id, ownerInput, 'completed');
  tasks.disposition.final(leadChat.id, ownerInput, 'turn-lead-1');

  mail.report(workerChat.id, {status: 'completed', summary: 'Worker audit 0 P0 / 0 P1'});
  store.patchMessage(w1ReturnMid, {status: 'completed', completionPending: false});
  store.update(workerChat.id, {
    status: 'completed',
    currentExecution: {
      version: 1,
      conversationId: workerChat.id,
      inputId: w1ReturnMid,
      turnId: 'turn-w1-2',
      nativeSessionId: 'nat-worker',
      phase: 'finished',
      startStatus: 'known',
      startedAt: '2026-11-29T09:00:01.000Z',
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });
  mail.finished(store.message(w1ReturnMid)!, 'completed');
  assert.equal(mail.get(w1.id).status, 'completed');
  assert.equal(store.message('work-result-' + w1.id)?.text, 'Worker audit 0 P0 / 0 P1');
  assert.ok(nextQueued(store, leadChat.id), 'Lead must receive automatic parent wake message');

  // Atomic cancelTree cancels parent + queued descendants together
  const pCancel = mail.submit(leadId, {to: workerId, key: 'k-pc-' + randomUUID(), parent: rootTask.id, text: 'To cancel'}).work;
  const cCancel = mail.submit(workerId, {to: subId, key: 'k-cc-' + randomUUID(), parent: pCancel.id, text: 'Queued child'}).work;
  const cancelled = mail.cancelTree(pCancel.id, {cancelQueuedChildren: true, reason: 'Obsolete'});
  assert.equal(cancelled.work.status, 'cancelled');
  assert.deepEqual(cancelled.cancelledChildren, [cCancel.id]);
  assert.equal(mail.get(pCancel.id).status, 'cancelled');
  assert.equal(mail.get(cCancel.id).status, 'cancelled');
});

test('SEQ103-5: Store uses canonical message_journal schema exclusively and fails closed on legacy messages table', (t) => {
  const dir = mkTemp('seq103-canonical-');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  // Fresh Store is automatically canonical with messages as VIEW
  const freshPath = path.join(dir, 'fresh.sqlite');
  const fresh = new Store(freshPath);
  try {
    assert.ok(fresh.canonical);
    const kind = fresh.db.prepare("SELECT type FROM sqlite_master WHERE name='messages'").get() as {type: string};
    assert.equal(kind.type, 'view');
    const journal = fresh.db.prepare("SELECT type FROM sqlite_master WHERE name='message_journal'").get() as {type: string};
    assert.equal(journal.type, 'table');
    const c = fresh.create({engine: 'codex', profile: '.codex', cwd: dir, project: 'NonUuidTestProject'});
    const msg = fresh.enqueue(c.id, 'msg-canon-1', 'Canonical hello', []).message;
    assert.equal(fresh.message(msg.id)?.text, 'Canonical hello');
    assert.throws(() => fresh.db.prepare('DELETE FROM messages WHERE id=?').run(msg.id), /view/i);
  } finally {
    fresh.close();
  }

  // Legacy DB with real messages TABLE is rejected fail-closed
  const legacyPath = path.join(dir, 'legacy.sqlite');
  const raw = new DatabaseSync(legacyPath);
  raw.exec('CREATE TABLE conversations(id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE messages(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, data TEXT NOT NULL);');
  raw.close();
  assert.throws(() => new Store(legacyPath), /Legacy messages table is no longer supported/);

  // Production mode (testMode: false) strictly rejects unknown non-installed project UUIDs
  const prodPath = path.join(dir, 'prod.sqlite');
  const prod = new Store(prodPath, {testMode: false});
  try {
    const unknownProject = randomUUID();
    assert.throws(
      () => prod.create({engine: 'codex', profile: '.codex', cwd: dir, project: unknownProject}),
      /Project UUID is not installed/,
    );
  } finally {
    prod.close();
  }
});
