import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks, validateTaskReportContinuationOptions} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {
  DEFAULT_MAX_CONTINUATION_DURATION_MS,
  DEFAULT_MAX_IMMEDIATE_STEPS,
  DEFAULT_MAX_SCHEDULED_CHECKS,
  allActiveDispatches,
  allPendingScheduled,
  continuationDecisionKey,
  continuationMessageId,
  hasActiveTaskContinuation,
  validateTaskDispatchRecord,
} from '../src/task-disposition.ts';
import {projectLaneView, projectTaskWait} from '../src/lane-view.ts';
import {observeCurrentSession, projectCurrentPolicy} from '../src/current-session.ts';
import {enqueueHandoverResume} from '../src/manual-self-continue.ts';
import {captureResultPublication, commitResultPublication} from '../src/result-publication.ts';
import {receiveAttachment} from '../src/attachment-storage.ts';
import {ContentStore, publishContentStream, purgeUnreferencedContent, verifyContent, type ContentWriteTracker} from '../src/content-storage.ts';
import {enumerateStorageReferences} from '../src/storage-references.ts';
import {eligibilityDecision, stopRevision} from '../src/lane-availability.ts';
import {nextQueued} from '../src/delivery.ts';
import {projectLaneStatusView} from '../ui/lane-status-view.ts';
import {canResumeChat, resumeAction} from '../ui/activity-state.ts';
import {sendManualStep} from '../ui/manual-continuation.ts';
import {intentRequest} from '../ui/composer-intent.ts';

function mkTemp(prefix: string): string {
  const base = process.env.AW_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, {recursive: true});
  return fs.mkdtempSync(path.join(base, prefix));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

function makeChatFixture(t: test.TestContext, opts?: {continuationMode?: 'continue' | 'single_step'; now?: number}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const stops = new OwnerStopStore(store);
  const chat = store.create({
    id: randomUUID(),
    title: 'SEQ109-Lane',
    project: 'proj-seq109',
    entity: 'Advisor',
    entityId: randomUUID(),
    cwd: process.cwd(),
    engine: 'codex',
    profile: '.codex-1',
    model: 'gpt-5.4',
    effort: 'medium',
    nativeId: 'native-seq109',
    autoContinue: false,
    status: 'running',
  });
  const getStopRev = (c = store.get(chat.id)) =>
    stopRevision(stops.snapshot(c, {laneControl: 'open', projectControl: 'open'}));
  tasks.disposition.setRuntimeGuards({
    isProjectStopped: (c) => stops.project(c.project)?.stopped === true,
    continuationStopRevision: (c) => getStopRev(c),
  });

  const ownerInputId = 'owner-' + randomUUID();
  const mode = opts?.continuationMode ?? 'continue';
  store.enqueue(chat.id, ownerInputId, 'Complete the task to a verified result', []);
  store.patchMessage(ownerInputId, {status: 'accepted', nativeTurnId: 'turn-1', continuationMode: mode});
  const w = tasks.bind(chat.id, ownerInputId, {
    continuationMode: mode,
    stopRevision: getStopRev(),
    now: opts?.now,
  })!;
  return {store, mail, tasks, stops, chat, ownerInputId, taskId: w.id, getStopRev};
}

test('SEQ109-R1 (109-P1-03): idempotent continue decisionKey, single deterministic message ID, single budget charge on duplicate final/report', (t) => {
  const {store, mail, tasks, chat, ownerInputId, taskId} = makeChatFixture(t);
  tasks.update(chat.id, {
    title: 'Idempotent task',
    goal: 'Verify deterministic CAS receipt',
    plan: [
      {step: 'Step 1', status: 'completed'},
      {step: 'Step 2', status: 'in_progress'},
    ],
  });
  tasks.report(chat.id, {status: 'continue', summary: 'Step 1 done', nextStep: 'Execute step 2'});
  store.patchMessage(ownerInputId, {status: 'completed', completionPending: false});
  tasks.finished(chat.id, ownerInputId, 'completed');

  const expectedKey = continuationDecisionKey(taskId, 1, ownerInputId, 'turn-1');
  const expectedMsgId = continuationMessageId(expectedKey);

  // Calling final() multiple times before pump MUST keep the SAME message ID and charge budget ONCE!
  tasks.disposition.final(chat.id, ownerInputId, 'turn-1');
  tasks.disposition.final(chat.id, ownerInputId, 'turn-1');
  tasks.disposition.final(chat.id, ownerInputId, 'turn-1');

  const queued = store.queuedMessages(chat.id);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].id, expectedMsgId);
  assert.equal(queued[0].role, 'system');
  assert.equal(queued[0].sender, 'AgentWorkspace · task');
  assert.equal(queued[0].taskDispatch?.decisionKey, expectedKey);
  assert.equal(queued[0].taskDispatch?.kind, 'immediate');

  const w = mail.get(taskId);
  assert.equal(w.continuationAuth?.immediateUsed, 1, 'Budget charged exactly once');
  assert.equal(w.taskDisposition?.dispatches, 1, 'Cumulative dispatches incremented exactly once');
  assert.equal(w.taskDisposition?.decisions?.[expectedKey]?.messageId, expectedMsgId);
  assert.equal(store.inputDispatchAllowed(queued[0]), true);
});

test('SEQ109-R2 (109-P1-02): zero blind nudges; planProvenance isolates old plan A from question B; passive missing_report only for current agent plan', (t) => {
  const {store, mail, tasks, chat, ownerInputId, taskId} = makeChatFixture(t);

  // Agent updates plan during owner input A and completes turn WITHOUT report_task
  tasks.update(chat.id, {
    title: 'Plan A',
    plan: [
      {step: 'Step 1', status: 'completed'},
      {step: 'Step 2', status: 'in_progress'},
    ],
  });
  const afterPlan = mail.get(taskId);
  assert.equal(afterPlan.planProvenance?.updatedBy, 'agent');
  assert.equal(afterPlan.planProvenance?.ownerInputId, ownerInputId);

  store.patchMessage(ownerInputId, {status: 'completed', completionPending: false});
  tasks.finished(chat.id, ownerInputId, 'completed');
  tasks.disposition.final(chat.id, ownerInputId, 'turn-1', {emptyFinalResponse: false});

  // ZERO automatic turns enqueued; passive missing_report recorded!
  assert.equal(store.queuedMessages(chat.id).length, 0, 'Must never enqueue a blind auto-nudge');
  const wA = mail.get(taskId);
  assert.equal(wA.taskDisposition?.outcome?.kind, 'missing_report');
  assert.equal(wA.taskDisposition?.outcome?.unfinishedSteps, 1);
  const twA = projectTaskWait(store.get(chat.id), wA);
  assert.equal(twA?.kind, 'missing_report');
  assert.equal(twA?.label, 'Turn ended without a report');
  assert.equal(twA?.canContinue, true);

  // Now owner asks a NEW question B ("how is it going?") without touching plan -> B MUST NOT inherit plan A's missing_report!
  const ownerB = 'owner-b-' + randomUUID();
  store.enqueue(chat.id, ownerB, 'how is it going?', []);
  store.patchMessage(ownerB, {status: 'accepted', nativeTurnId: 'turn-2', continuationMode: 'continue'});
  tasks.bind(chat.id, ownerB, {continuationMode: 'continue'});
  store.patchMessage(ownerB, {status: 'completed', completionPending: false});
  tasks.finished(chat.id, ownerB, 'completed');
  tasks.disposition.final(chat.id, ownerB, 'turn-2', {emptyFinalResponse: false});

  assert.equal(store.queuedMessages(chat.id).length, 0);
  const wB = mail.get(taskId);
  assert.equal(wB.taskDisposition?.outcome, undefined, 'Question B must NOT inherit unfinished plan A as missing_report');
  assert.equal(projectTaskWait(store.get(chat.id), wB), undefined);

  // Empty final response OR fromReconcile OR owner-edited plan MUST NOT trigger missing_report either!
  const ownerC = 'owner-c-' + randomUUID();
  store.enqueue(chat.id, ownerC, 'Do C', []);
  store.patchMessage(ownerC, {status: 'accepted', nativeTurnId: 'turn-3', continuationMode: 'continue'});
  tasks.bind(chat.id, ownerC, {continuationMode: 'continue'});
  tasks.update(chat.id, {plan: [{step: 'Owner edited step', status: 'pending'}]}, true); // owner = true!
  assert.equal(mail.get(taskId).planProvenance?.updatedBy, 'owner');
  store.patchMessage(ownerC, {status: 'completed', completionPending: false});
  tasks.finished(chat.id, ownerC, 'completed');
  tasks.disposition.final(chat.id, ownerC, 'turn-3', {emptyFinalResponse: false});
  assert.equal(mail.get(taskId).taskDisposition?.outcome, undefined, 'Owner-edited plan must not emit missing_report');

  // Agent updates plan on D, but emptyFinalResponse=true -> no missing_report
  const ownerD = 'owner-d-' + randomUUID();
  store.enqueue(chat.id, ownerD, 'Do D', []);
  store.patchMessage(ownerD, {status: 'accepted', nativeTurnId: 'turn-4', continuationMode: 'continue'});
  tasks.bind(chat.id, ownerD, {continuationMode: 'continue'});
  tasks.update(chat.id, {plan: [{step: 'Step D', status: 'in_progress'}]});
  store.patchMessage(ownerD, {status: 'completed', completionPending: false});
  tasks.finished(chat.id, ownerD, 'completed');
  tasks.disposition.final(chat.id, ownerD, 'turn-4', {emptyFinalResponse: true});
  assert.equal(mail.get(taskId).taskDisposition?.outcome, undefined, 'emptyFinalResponse must not emit missing_report');

  // fromReconcile=true on E -> no missing_report
  const ownerE = 'owner-e-' + randomUUID();
  store.enqueue(chat.id, ownerE, 'Do E', []);
  store.patchMessage(ownerE, {status: 'accepted', nativeTurnId: 'turn-5', continuationMode: 'continue'});
  tasks.bind(chat.id, ownerE, {continuationMode: 'continue'});
  tasks.update(chat.id, {plan: [{step: 'Step E', status: 'in_progress'}]});
  store.patchMessage(ownerE, {status: 'completed', completionPending: false});
  tasks.finished(chat.id, ownerE, 'completed');
  tasks.disposition.final(chat.id, ownerE, 'turn-5', {fromReconcile: true});
  assert.equal(mail.get(taskId).taskDisposition?.outcome, undefined, 'Reconcile must not emit missing_report');
});

test('SEQ109-R3 (109-P1-03 & 109-P2-02): resumeAfterSeconds validation + durable schedule × tick × double Check now CAS + overdue within/beyond deadline', (t) => {
  // 1. Strict schema validation (109-P2-02)
  assert.deepEqual(validateTaskReportContinuationOptions({status: 'continue'}), {});
  assert.deepEqual(validateTaskReportContinuationOptions({status: 'continue', resumeAfterSeconds: 0}), {
    resumeAfterSeconds: 0,
  });
  assert.deepEqual(
    validateTaskReportContinuationOptions({status: 'continue', resumeAfterSeconds: 30, progressCursor: '3/10'}),
    {resumeAfterSeconds: 30, progressCursor: '3/10'},
  );
  assert.deepEqual(validateTaskReportContinuationOptions({status: 'continue', resumeAfterSeconds: 3600}), {
    resumeAfterSeconds: 3600,
  });
  for (const bad of [
    {status: 'continue', resumeAfterSeconds: 1},
    {status: 'continue', resumeAfterSeconds: 29},
    {status: 'continue', resumeAfterSeconds: 3601},
    {status: 'continue', resumeAfterSeconds: -10},
    {status: 'continue', resumeAfterSeconds: 45.5},
    {status: 'continue', resumeAfterSeconds: '60'},
    {status: 'completed', resumeAfterSeconds: 60},
    {status: 'waiting_owner', resumeAfterSeconds: 60},
    {status: 'continue', progressCursor: 'x'.repeat(161)},
  ]) {
    assert.throws(
      () => validateTaskReportContinuationOptions(bad),
      (err: any) => err?.status === 400,
      `Expected HTTP 400 for ${JSON.stringify(bad)}`,
    );
  }

  // 2. Durable schedule + early tick (0 sends) + due tick × double "Check now" CAS (1 send, 1 budget charge)
  const t0 = 1_800_000_000_000;
  const {store, mail, tasks, chat, ownerInputId, taskId} = makeChatFixture(t, {now: t0});
  tasks.report(chat.id, {
    status: 'continue',
    summary: 'GPU instance is starting',
    nextStep: 'Check container status',
    resumeAfterSeconds: 120,
  });
  store.patchMessage(ownerInputId, {status: 'completed', completionPending: false});
  tasks.finished(chat.id, ownerInputId, 'completed');
  tasks.disposition.final(chat.id, ownerInputId, 'turn-1', {now: t0});

  assert.equal(store.get(chat.id).status, 'idle', 'Executor must remain FREE while waiting on DB timer');
  assert.equal(store.queuedMessages(chat.id).length, 0, '0 queued messages before resumeAt');
  const scheduled = mail.get(taskId).taskDisposition?.scheduled;
  assert.ok(scheduled, 'Durable schedule saved in SQLite');
  assert.equal(scheduled!.resumeAt, t0 + 120_000);

  // Tick before due -> 0 messages, schedule intact
  assert.deepEqual(tasks.disposition.tick(t0 + 60_000), []);
  assert.equal(store.queuedMessages(chat.id).length, 0);
  assert.ok(mail.get(taskId).taskDisposition?.scheduled);

  // Stale card decisionKey -> rejected 409 without firing!
  const staleClick = tasks.disposition.materializeScheduled(chat.id, {
    expectedTaskId: taskId,
    expectedDecisionKey: 'stale-decision-key',
    forceNow: true,
    now: t0 + 70_000,
  });
  assert.equal(staleClick.ok, false);
  assert.equal(staleClick.status, 409);
  assert.equal(store.queuedMessages(chat.id).length, 0);

  // First "Check now" succeeds; second click + tick return duplicate / 0 extra messages / 1 budget charge!
  const click1 = tasks.disposition.materializeScheduled(chat.id, {
    expectedTaskId: taskId,
    expectedDecisionKey: scheduled!.decisionKey,
    forceNow: true,
    now: t0 + 70_000,
  });
  assert.equal(click1.ok, true);
  if (click1.ok) assert.equal(click1.duplicate, false);

  const click2 = tasks.disposition.materializeScheduled(chat.id, {
    expectedTaskId: taskId,
    expectedDecisionKey: scheduled!.decisionKey,
    forceNow: true,
    now: t0 + 70_001,
  });
  assert.equal(click2.ok, true);
  if (click1.ok && click2.ok) {
    assert.equal(click2.duplicate, true);
    assert.equal(click2.messageId, click1.messageId);
  }
  assert.deepEqual(tasks.disposition.tick(t0 + 130_000), []);
  assert.equal(store.queuedMessages(chat.id).length, 1);
  assert.equal(mail.get(taskId).continuationAuth?.scheduledUsed, 1);
  assert.equal(mail.get(taskId).taskDisposition?.dispatches, 1);

  // 3. Overdue BEYOND agreed deadline -> ZERO deliveries, visible paused_limit!
  const f2 = makeChatFixture(t, {now: t0});
  f2.tasks.report(f2.chat.id, {
    status: 'continue',
    summary: 'Waiting for external job',
    nextStep: 'Check job',
    resumeAfterSeconds: 300,
  });
  f2.store.patchMessage(f2.ownerInputId, {status: 'completed', completionPending: false});
  f2.tasks.finished(f2.chat.id, f2.ownerInputId, 'completed');
  f2.tasks.disposition.final(f2.chat.id, f2.ownerInputId, 'turn-1', {now: t0});
  const changedAfterDeadline = f2.tasks.disposition.tick(t0 + DEFAULT_MAX_CONTINUATION_DURATION_MS + 1000);
  assert.deepEqual(changedAfterDeadline, [f2.chat.id]);
  assert.equal(f2.store.queuedMessages(f2.chat.id).length, 0, 'Overdue beyond deadline MUST produce 0 deliveries');
  assert.equal(f2.mail.get(f2.taskId).taskDisposition?.scheduled, undefined);
  assert.equal(f2.mail.get(f2.taskId).taskDisposition?.outcome?.kind, 'paused_limit');
  assert.equal(f2.mail.get(f2.taskId).taskDisposition?.outcome?.limitKind, 'deadline');
});

test('SEQ109-R4 (109-P1-01 & 109-P1-03): Stop+Resume, Project Stop, steer, engine/profile switch revoke old schedule/receipt permanently', (t) => {
  const t0 = 1_800_000_000_000;
  // 1. Stop -> Resume MUST NOT resurrect a revoked scheduled timer!
  const f1 = makeChatFixture(t, {now: t0});
  f1.tasks.report(f1.chat.id, {
    status: 'continue',
    summary: 'Waiting 60s',
    nextStep: 'Check again',
    resumeAfterSeconds: 60,
  });
  f1.store.patchMessage(f1.ownerInputId, {status: 'completed', completionPending: false});
  f1.tasks.finished(f1.chat.id, f1.ownerInputId, 'completed');
  f1.tasks.disposition.final(f1.chat.id, f1.ownerInputId, 'turn-1', {now: t0});
  assert.ok(f1.mail.get(f1.taskId).taskDisposition?.scheduled);

  // Lane Stop
  f1.stops.transitionLane(f1.chat.id, {
    scope: 'lane',
    targetId: f1.chat.id,
    expectedRevision: 0,
    operationId: randomUUID(),
    action: 'stop',
    at: new Date(t0 + 1000).toISOString(),
  });
  f1.tasks.disposition.revokeContinuation(f1.chat.id, 'stop', {now: t0 + 1000});
  // Ordinary Resume (unpause lane without new owner input)
  f1.stops.transitionLane(f1.chat.id, {
    scope: 'lane',
    targetId: f1.chat.id,
    expectedRevision: 1,
    operationId: randomUUID(),
    action: 'resume',
    at: new Date(t0 + 2000).toISOString(),
  });
  assert.deepEqual(f1.tasks.disposition.tick(t0 + 120_000), []);
  assert.equal(f1.store.queuedMessages(f1.chat.id).length, 0, 'Ordinary Resume must NEVER resurrect revoked timer');

  // 2. Profile / engine identity change invalidates already-queued taskDispatch before native send!
  const f2 = makeChatFixture(t, {now: t0});
  f2.tasks.report(f2.chat.id, {status: 'continue', summary: 'Step 1', nextStep: 'Step 2'});
  f2.store.patchMessage(f2.ownerInputId, {status: 'completed', completionPending: false});
  f2.tasks.finished(f2.chat.id, f2.ownerInputId, 'completed');
  f2.tasks.disposition.final(f2.chat.id, f2.ownerInputId, 'turn-1', {now: t0});
  const queuedStep = f2.store.queuedMessages(f2.chat.id)[0];
  assert.ok(queuedStep);
  assert.equal(f2.store.inputDispatchAllowed(queuedStep), true);

  // Switch profile while step is queued -> admission & beforeSend MUST reject and cancel!
  f2.store.update(f2.chat.id, {profile: '.codex-2'});
  assert.equal(f2.store.inputDispatchAllowed(queuedStep), false);
  assert.equal(f2.tasks.disposition.beforeSend(f2.store.get(f2.chat.id), queuedStep, t0 + 500), false);
  assert.equal(f2.store.message(queuedStep.id)?.status, 'cancelled');

  // 3a. Independent operational handover_resume (no absorbsDecisionKey) PRESERVES scheduled timer across handover turn (109-V1-P1-02)
  const f3 = makeChatFixture(t, {now: t0});
  f3.tasks.report(f3.chat.id, {
    status: 'continue',
    summary: 'Waiting',
    nextStep: 'Check build',
    resumeAfterSeconds: 60,
  });
  f3.store.patchMessage(f3.ownerInputId, {status: 'completed', completionPending: false});
  f3.tasks.finished(f3.chat.id, f3.ownerInputId, 'completed');
  f3.tasks.disposition.final(f3.chat.id, f3.ownerInputId, 'turn-1', {now: t0});
  const origSched = f3.mail.get(f3.taskId).taskDisposition?.scheduled;
  assert.ok(origSched);
  const hrKeep = enqueueHandoverResume({
    store: f3.store,
    mail: f3.mail,
    chatId: f3.chat.id,
    request: {
      resumeId: 'hr-op-101',
      taskId: f3.taskId,
      ownerInputId: f3.ownerInputId,
      text: 'Confirm new generation state',
    },
  });
  assert.equal(hrKeep.ok, true);
  assert.deepEqual(
    f3.mail.get(f3.taskId).taskDisposition?.scheduled,
    origSched,
    'Independent operational handover_resume must preserve scheduled timer verbatim',
  );
  // Simulate handover turn starting and finishing normally without report_task:
  f3.store.patchMessage('hr-op-101', {status: 'accepted'});
  f3.tasks.bind(f3.chat.id, 'hr-op-101');
  f3.store.patchMessage('hr-op-101', {status: 'completed', completionPending: false});
  f3.tasks.finished(f3.chat.id, 'hr-op-101', 'completed');
  f3.tasks.disposition.final(f3.chat.id, 'hr-op-101', 'turn-hr', {now: t0 + 10_000});
  assert.equal(f3.store.get(f3.chat.id).status, 'idle');
  assert.deepEqual(
    f3.mail.get(f3.taskId).taskDisposition?.scheduled,
    origSched,
    'Finishing operational handover_resume without report_task must preserve scheduled timer',
  );
  // At resumeAt, tick() materializes the original scheduled check ONCE and beforeSend/inputDispatchAllowed admits it!
  assert.deepEqual(f3.tasks.disposition.tick(t0 + 61_000), [f3.chat.id]);
  const schedMsg = f3.store.queuedMessages(f3.chat.id).find((m) => m.taskDispatch?.decisionKey === origSched.decisionKey);
  assert.ok(schedMsg, 'Scheduled check must materialize after independent handover turn');
  assert.equal(schedMsg.text, 'Check build');
  assert.equal(f3.store.inputDispatchAllowed(schedMsg), true);
  assert.equal(f3.tasks.disposition.beforeSend(f3.store.get(f3.chat.id), schedMsg, t0 + 61_500), true);
  assert.equal(f3.mail.get(f3.taskId).continuationAuth?.scheduledUsed, 1);

  // 3b. Explicit obligation-taking handover_resume (with matching absorbsDecisionKey) absorbs scheduled timer cleanly (109-V1-P1-02)
  const f3b = makeChatFixture(t, {now: t0});
  f3b.tasks.report(f3b.chat.id, {
    status: 'continue',
    summary: 'Waiting',
    nextStep: 'Check build',
    resumeAfterSeconds: 60,
  });
  f3b.store.patchMessage(f3b.ownerInputId, {status: 'completed', completionPending: false});
  f3b.tasks.finished(f3b.chat.id, f3b.ownerInputId, 'completed');
  f3b.tasks.disposition.final(f3b.chat.id, f3b.ownerInputId, 'turn-1', {now: t0});
  const schedB = f3b.mail.get(f3b.taskId).taskDisposition?.scheduled!;
  assert.ok(schedB);
  const hrMismatch = enqueueHandoverResume({
    store: f3b.store,
    mail: f3b.mail,
    chatId: f3b.chat.id,
    request: {
      resumeId: 'hr-bad-key',
      taskId: f3b.taskId,
      text: 'Wrong absorption key',
      absorbsDecisionKey: 'wrong-decision-key',
    },
  });
  assert.equal(hrMismatch.ok, false);
  assert.equal(hrMismatch.code, 'STALE_SCHEDULE');
  assert.ok(f3b.mail.get(f3b.taskId).taskDisposition?.scheduled);
  const hrAbsorb = enqueueHandoverResume({
    store: f3b.store,
    mail: f3b.mail,
    chatId: f3b.chat.id,
    request: {
      resumeId: 'hr-absorb-1',
      taskId: f3b.taskId,
      text: 'Check build (absorbed across handover)',
      absorbsDecisionKey: schedB.decisionKey,
    },
  });
  assert.equal(hrAbsorb.ok, true);
  assert.equal(f3b.mail.get(f3b.taskId).taskDisposition?.scheduled, undefined, 'Matching absorbsDecisionKey must absorb scheduled timer');
  assert.deepEqual(f3b.tasks.disposition.tick(t0 + 120_000), []);
});

test('SEQ109-R5 (109-P1-04): uncertain incoming mail & handoverFrozen block scheduled timer without losing receipt, and unfreezing delivers once', (t) => {
  const t0 = 1_800_000_000_000;
  let frozen = false;
  const f = makeChatFixture(t, {now: t0});
  f.tasks.disposition.setRuntimeGuards({isHandoverFrozen: () => frozen});
  f.tasks.report(f.chat.id, {
    status: 'continue',
    summary: 'Waiting 60s',
    nextStep: 'Check container status',
    resumeAfterSeconds: 60,
  });
  f.store.patchMessage(f.ownerInputId, {status: 'completed', completionPending: false});
  f.tasks.finished(f.chat.id, f.ownerInputId, 'completed');
  f.tasks.disposition.final(f.chat.id, f.ownerInputId, 'turn-1', {now: t0});
  assert.ok(f.mail.get(f.taskId).taskDisposition?.scheduled);

  // 1. Handover freeze holds due scheduled check WITHOUT deleting it from SQLite!
  frozen = true;
  assert.deepEqual(f.tasks.disposition.tick(t0 + 90_000), []);
  assert.equal(f.store.queuedMessages(f.chat.id).length, 0);
  assert.ok(f.mail.get(f.taskId).taskDisposition?.scheduled, 'Scheduled timer must remain preserved in SQLite while frozen');

  // 2. Unfreeze, but inject an uncertain incoming colleague work on the same lane -> timer MUST stay blocked!
  frozen = false;
  f.mail.sync([
    {project: f.chat.project, entity: f.chat.entity, id: f.chat.entityId, charter: 'A.md', cwd: '.'} as any,
    {project: f.chat.project, entity: 'Peer', charter: 'P.md', cwd: '.'} as any,
  ]);
  const peerAddr = f.mail.resolve(`${f.chat.project}/Peer`);
  const inc = f.mail.submit(peerAddr.id, {to: f.chat.entityId!, key: 'inc-uncertain-1', text: 'Colleague task'}).work;
  inc.conversationId = f.chat.id;
  inc.status = 'uncertain';
  inc.reason = 'Awaiting verification';
  f.mail.save(inc);

  assert.deepEqual(f.tasks.disposition.tick(t0 + 95_000), []);
  assert.equal(f.store.queuedMessages(f.chat.id).length, 0, 'Uncertain incoming mail must block scheduled owner check');
  assert.ok(f.mail.get(f.taskId).taskDisposition?.scheduled, 'Scheduled timer preserved while temporarily blocked');

  // 3. Resolve uncertain incoming work -> next tick delivers scheduled check ONCE!
  inc.status = 'completed';
  f.mail.save(inc);
  assert.deepEqual(f.tasks.disposition.tick(t0 + 100_000), [f.chat.id]);
  assert.equal(f.store.queuedMessages(f.chat.id).length, 1);
  assert.equal(f.mail.get(f.taskId).taskDisposition?.scheduled, undefined);
  assert.equal(f.mail.get(f.taskId).continuationAuth?.scheduledUsed, 1);
});

test('SEQ109-R6 (109-P1-05 & 109-P2-01): progressGuard hard stop inside final(), structural progress vs progressCursor, delayed checks exempt, separated 8/24/tree budgets', (t) => {
  const t0 = 1_800_000_000_000;

  // 1. Live bug #2 fix: progressGuard.blocked MUST NOT be overwritten by disposition.final()!
  const f1 = makeChatFixture(t, {now: t0});
  f1.tasks.update(f1.chat.id, {plan: [{step: 'Check 10 files', status: 'in_progress'}]});
  let currentId = f1.ownerInputId;
  for (let i = 1; i <= 4; i++) {
    const turnId = `turn-paraphrase-${i}`;
    f1.store.patchMessage(currentId, {status: 'accepted', nativeTurnId: turnId});
    f1.tasks.bind(f1.chat.id, currentId);
    // Paraphrased summary & nextStep every time, ZERO change in plan/checks/publications/children/progressCursor!
    f1.tasks.report(f1.chat.id, {
      status: 'continue',
      summary: `Paraphrased summary attempt #${i}`,
      nextStep: `Continue check variant #${i}`,
    });
    f1.store.patchMessage(currentId, {status: 'completed', completionPending: false});
    f1.tasks.finished(f1.chat.id, currentId, 'completed');
    f1.tasks.disposition.final(f1.chat.id, currentId, turnId, {now: t0 + i * 1000});
    if (i < 4) {
      const nextMsg = nextQueued(f1.store, f1.chat.id);
      assert.ok(nextMsg, `Step ${i} should enqueue before structural repeat limit (3 repeats = 4th observation)`);
      currentId = nextMsg!.id;
    } else {
      assert.equal(f1.store.queuedMessages(f1.chat.id).length, 0, '4th identical structure MUST trip progressGuard hard stop with 0 enqueued steps!');
      const blockedTask = f1.mail.get(f1.taskId);
      assert.ok(blockedTask.progressGuard?.blocked, 'progressGuard.blocked preserved');
      assert.equal(blockedTask.status, 'waiting_owner', 'Work stays waiting_owner, NOT overwritten to running');
      assert.equal(blockedTask.taskDisposition?.outcome?.kind, 'paused_guard');
      assert.equal(f1.store.get(f1.chat.id).status, 'completed', 'Chat stays completed (not false waiting_owner)');
    }
  }

  // 2. Legitimate multi-step progress inside ONE plan step via progressCursor succeeds up to immediate budget 8/8!
  const f2 = makeChatFixture(t, {now: t0});
  f2.tasks.update(f2.chat.id, {plan: [{step: 'Check 10 files', status: 'in_progress'}]});
  let cur2 = f2.ownerInputId;
  for (let step = 1; step <= DEFAULT_MAX_IMMEDIATE_STEPS + 1; step++) {
    const turnId = `turn-cursor-${step}`;
    f2.store.patchMessage(cur2, {status: 'accepted', nativeTurnId: turnId});
    f2.tasks.bind(f2.chat.id, cur2);
    f2.tasks.report(f2.chat.id, {
      status: 'continue',
      summary: `Checked file ${step}/10`,
      nextStep: `Check file ${step + 1}/10`,
      progressCursor: `file-${step}/10`,
    });
    f2.store.patchMessage(cur2, {status: 'completed', completionPending: false});
    f2.tasks.finished(f2.chat.id, cur2, 'completed');
    f2.tasks.disposition.final(f2.chat.id, cur2, turnId, {now: t0 + step * 1000});
    if (step <= DEFAULT_MAX_IMMEDIATE_STEPS) {
      const nextMsg = nextQueued(f2.store, f2.chat.id);
      assert.ok(nextMsg, `Immediate step ${step}/${DEFAULT_MAX_IMMEDIATE_STEPS} must enqueue`);
      cur2 = nextMsg!.id;
    } else {
      assert.equal(f2.store.queuedMessages(f2.chat.id).length, 0, 'Step 9 must hit 8/8 immediate budget');
      const outcome = f2.mail.get(f2.taskId).taskDisposition?.outcome;
      assert.equal(outcome?.kind, 'paused_limit');
      assert.equal(outcome?.limitKind, 'immediate');
      assert.equal(outcome?.used, DEFAULT_MAX_IMMEDIATE_STEPS);
      assert.equal(outcome?.limit, DEFAULT_MAX_IMMEDIATE_STEPS);
    }
  }

  // 3. Delayed scheduled polling does NOT falsely trip progressGuard even on identical observations,
  //    and stops cleanly at maxScheduledChecks (24/24) without altering immediateUsed or tree limits.maxDispatches!
  const f3 = makeChatFixture(t, {now: t0});
  assert.equal(f3.mail.limits(f3.mail.get(f3.taskId)).maxDispatches, 0, 'Tree maxDispatches stays 0 (unlimited) by default');
  let cur3 = f3.ownerInputId;
  let clock = t0;
  for (let poll = 1; poll <= DEFAULT_MAX_SCHEDULED_CHECKS + 1; poll++) {
    const turnId = `turn-poll-${poll}`;
    f3.store.patchMessage(cur3, {status: 'accepted', nativeTurnId: turnId});
    f3.tasks.bind(f3.chat.id, cur3);
    f3.tasks.report(f3.chat.id, {
      status: 'continue',
      summary: 'Build is still running',
      nextStep: 'Check build in 60s',
      resumeAfterSeconds: 60,
    });
    f3.store.patchMessage(cur3, {status: 'completed', completionPending: false});
    f3.tasks.finished(f3.chat.id, cur3, 'completed');
    f3.tasks.disposition.final(f3.chat.id, cur3, turnId, {now: clock});
    if (poll <= DEFAULT_MAX_SCHEDULED_CHECKS) {
      assert.ok(f3.mail.get(f3.taskId).taskDisposition?.scheduled, `Poll ${poll} scheduled`);
      clock += 60_000;
      const fired = f3.tasks.disposition.tick(clock);
      assert.deepEqual(fired, [f3.chat.id]);
      const nextMsg = nextQueued(f3.store, f3.chat.id);
      assert.ok(nextMsg, `Poll ${poll} materialized`);
      cur3 = nextMsg!.id;
    } else {
      assert.equal(f3.mail.get(f3.taskId).taskDisposition?.scheduled, undefined, '25th poll hits 24/24 scheduled cap');
      assert.equal(f3.mail.get(f3.taskId).taskDisposition?.outcome?.kind, 'paused_limit');
      assert.equal(f3.mail.get(f3.taskId).taskDisposition?.outcome?.limitKind, 'scheduled');
      assert.equal(f3.mail.get(f3.taskId).progressGuard?.blocked || '', '', 'Delayed polls must never falsely trip progressGuard');
    }
  }

  // 4. Explicit tree limits.maxDispatches=2 strictly caps local continuation even when local budget is 8!
  const f4 = makeChatFixture(t, {now: t0});
  f4.tasks.update(f4.chat.id, {limits: {maxDispatches: 2}}, true);
  let cur4 = f4.ownerInputId;
  for (let s = 1; s <= 3; s++) {
    const turnId = `turn-tree-${s}`;
    f4.store.patchMessage(cur4, {status: 'accepted', nativeTurnId: turnId});
    f4.tasks.bind(f4.chat.id, cur4);
    f4.tasks.report(f4.chat.id, {status: 'continue', summary: `S${s}`, nextStep: `N${s}`, progressCursor: `c${s}`});
    f4.store.patchMessage(cur4, {status: 'completed', completionPending: false});
    f4.tasks.finished(f4.chat.id, cur4, 'completed');
    f4.tasks.disposition.final(f4.chat.id, cur4, turnId, {now: t0 + s * 1000});
    if (s <= 2) {
      cur4 = nextQueued(f4.store, f4.chat.id)!.id;
    } else {
      assert.equal(f4.store.queuedMessages(f4.chat.id).length, 0);
      assert.equal(f4.mail.get(f4.taskId).taskDisposition?.outcome?.limitKind, 'tree');
    }
  }
});

test('SEQ109-R7: pre-SEQ109 legacy task fail-closed, LegacyWorker legacy pause honest LaneView (no false waiting_owner), and Codex duplicate instructions removed', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);

  // Simulate legacy pre-SEQ109 DB state: autoContinue=true OR false, NO continuationAuth,
  // chat.status='waiting_owner', error=null, w.report.status='continue', NO ownerAttentionReport!
  const legacyWorker = store.create({
    id: randomUUID(),
    title: 'LegacyWorker',
    project: 'proj-legacy',
    entity: 'LegacyWorker',
    entityId: randomUUID(),
    cwd: process.cwd(),
    engine: 'codex',
    profile: '.codex-1',
    model: 'gpt-5.4',
    nativeId: 'nat-legacy',
    autoContinue: true, // even with legacy autoContinue=true!
    status: 'waiting_owner',
    error: null,
  });
  const msg1 = 'legacy-in-1';
  store.enqueue(legacyWorker.id, msg1, 'Migrate now', []);
  store.patchMessage(msg1, {status: 'accepted', nativeTurnId: 'turn-legacy'});
  const w = tasks.bind(legacyWorker.id, msg1)!; // NO continuationMode -> NO continuationAuth!
  assert.equal(w.continuationAuth, undefined);
  assert.equal(hasActiveTaskContinuation(w), false, 'Pre-SEQ109 task without continuationAuth MUST be fail-closed');

  tasks.report(legacyWorker.id, {
    status: 'continue',
    summary: 'Transfer done, container is starting, no owner action required.',
    nextStep: 'Check container readiness',
  });
  store.patchMessage(msg1, {status: 'completed', completionPending: false});

  // 1. Even if final() ran on a legacy autoContinue=true chat without continuationAuth -> 0 auto-enqueues!
  tasks.finished(legacyWorker.id, msg1, 'completed');
  // Simulate pre-upgrade row sitting in waiting_owner BEFORE final() ran:
  const preUpgradeWork = mail.get(w.id);
  preUpgradeWork.status = 'waiting_owner';
  preUpgradeWork.taskDisposition = undefined;
  mail.save(preUpgradeWork);
  store.update(legacyWorker.id, {status: 'waiting_owner', error: null});

  const attention = store.ownerAttention.project(store.get(legacyWorker.id), []);
  assert.equal(attention.ownerAction, 'none', 'Legacy continue pause must NOT demand ownerAction');
  assert.equal(attention.waitKind, null, 'Legacy continue pause must NOT fall into unknown');

  const taskWait = projectTaskWait(store.get(legacyWorker.id), mail.get(w.id));
  assert.equal(taskWait?.kind, 'single_step_pause');
  assert.equal(taskWait?.label, 'Step complete · next step ready');

  const obs = observeCurrentSession({
    spec: {
      id: legacyWorker.entityId!,
      project: legacyWorker.project,
      entity: legacyWorker.entity,
      lastEngine: 'codex',
      defaultEngine: 'codex',
      engines: {
        codex: {profile: '.codex-1', sessionId: 'nat-legacy', model: 'gpt-5.4', filter: ''},
        claude: {profile: '', sessionId: '', model: '', filter: ''},
        gemini: {profile: '', sessionId: '', model: '', filter: ''},
      },
    },
    conversation: store.get(legacyWorker.id),
    active: null,
    observedAt: new Date().toISOString(),
    localHostId: 'local',
    managed: false,
    policy: projectCurrentPolicy(store.get(legacyWorker.id), eligibilityDecision('READY', 'rev-1'), [mail.get(w.id)]),
    attention,
    taskWait,
    continuationMode: 'step',
    allowed: {history: true, send: true, steer: false, interrupt: true, pauseQueue: true, resume: true, transfer: false},
  });
  assert.equal(obs.laneView?.ownerRequired, false, 'LegacyWorker MUST NOT show false ownerRequired / Waiting for you!');
  assert.equal(obs.laneView?.label, 'Step complete · next step ready');
  assert.equal(obs.laneView?.taskWait?.kind, 'single_step_pause');

  // Verify UI lane-status-view accepts the server laneView + taskWait cleanly (never falls back to syncing)
  const uiStatus = projectLaneStatusView(obs, {...store.get(legacyWorker.id), currentSession: obs});
  assert.equal(uiStatus.kind, 'ready');
  assert.equal(uiStatus.ownerRequired, false);
  assert.equal(uiStatus.label, 'Step complete. Next step ready.');

  // Verify resumeAction offers one-click 'Continue' for taskWait.canContinue
  const resAct = resumeAction({...store.get(legacyWorker.id), status: 'completed', currentSession: obs});
  assert.equal(resAct?.kind, 'resume');
  assert.equal(resAct?.label, 'Continue');

  // Verify duplicate taskInstructions removed from src/codex.ts send()
  const codexSrc = fs.readFileSync(path.resolve('src', 'codex.ts'), 'utf8');
  assert.equal(codexSrc.includes('this.conversation.autoContinue ? taskInstructions'), false);
});

test('SEQ109-LIVE-HTTP: POST /settings atomic 409 on autoContinue, POST /scheduled-resume/now CAS, POST /internal/handover-freeze, and report_task 400 before publish', async (t) => {
  const root = mkTemp('cohavero-seq109-http-');
  t.after(() => {
    try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const stateDir = path.join(root, 'state');
  const dbPath = path.join(root, 'data', 'workspace.sqlite');
  const vaultDir = path.join(root, 'vault');
  const prof1 = path.join(root, 'profiles', '.codex-1');
  const prof2 = path.join(root, 'profiles', '.codex-2');
  for (const d of [stateDir, path.dirname(dbPath), vaultDir, prof1, prof2]) fs.mkdirSync(d, {recursive: true});
  fs.writeFileSync(path.join(prof1, 'auth.json'), JSON.stringify({tokens: {access_token: 'tok1'}}), 'utf8');
  fs.writeFileSync(path.join(prof2, 'auth.json'), JSON.stringify({tokens: {access_token: 'tok2'}}), 'utf8');
  const sampleFile = path.join(root, 'result.txt');
  fs.writeFileSync(sampleFile, 'hello seq109', 'utf8');

  const projId = randomUUID();
  const entityIds = {
    missing_report: randomUUID(),
    single_step_pause: randomUUID(),
    legacy_worker: randomUUID(),
    blocked: randomUUID(),
    sibling: randomUUID(),
    peer: randomUUID(),
  };
  const entDir = path.join(vaultDir, 'Proj109', 'Entities');
  const metaDir = path.join(vaultDir, 'Proj109', '.cohavero');
  fs.mkdirSync(entDir, {recursive: true});
  fs.mkdirSync(metaDir, {recursive: true});
  fs.writeFileSync(
    path.join(metaDir, 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId: projId, name: 'Proj109', description: '', revision: 1}, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(vaultDir, 'Proj109', 'Project.md'), `---\ncwd: ${root.replaceAll('\\', '/')}\n---\n# Proj109\n`, 'utf8');
  for (const [name, eid] of [
    ['LaneMr', entityIds.missing_report],
    ['LaneSs', entityIds.single_step_pause],
    ['LaneLa', entityIds.legacy_worker],
    ['LaneBlk', entityIds.blocked],
    ['LaneSib', entityIds.sibling],
    ['Peer', entityIds.peer],
  ] as const) {
    fs.writeFileSync(
      path.join(entDir, `${name}.md`),
      `---\nentity_id: ${eid}\nentity: ${name}\nworkdir: ${root.replaceAll('\\', '/')}\nengine: codex\ncodex_home_profile: .codex-1\ncodex_model: gpt-5.4\ncodex_session_id: native-${name}\n---\n# ${name}\n`,
      'utf8',
    );
  }

  const cfgPath = path.join(root, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      runtime: stateDir,
      databasePath: dbPath,
      work: path.join(root, 'work'),
      cache: path.join(root, 'cache'),
      logsPath: path.join(root, 'logs'),
      projects: vaultDir,
      userRoot: path.join(root, 'profiles'),
      managerPort: port,
      testMode: true,
      dispatcherEnabled: true,
      profiles: [
        {id: '.codex-1', path: prof1, model: 'gpt-5.4', effort: 'medium'},
        {id: '.codex-2', path: prof2, model: 'gpt-5.4', effort: 'medium'},
      ],
    }),
    'utf8',
  );

  // Pre-seed a chat with an active running turn and another chat with a future scheduled check
  const seed = new Store(dbPath);
  const seedMail = new WorkspaceMail(seed);
  const seedTasks = new OwnerTasks(seed, seedMail);
  const chat = seed.create({
    id: randomUUID(),
    title: 'HTTP-SEQ109',
    project: 'p-http',
    cwd: root,
    engine: 'codex',
    profile: '.codex-1',
    pool: ['.codex-1'],
    quotaMode: 'pool',
    quotaReserve: true,
    model: 'gpt-5.4',
    effort: 'medium',
    nativeId: 'nat-http-1',
    autoContinue: false,
    status: 'idle',
  });
  const ownerId = randomUUID();
  seed.enqueue(chat.id, ownerId, 'Monitor task', []);
  seed.patchMessage(ownerId, {status: 'accepted', nativeTurnId: 'turn-http-1', continuationMode: 'continue'});
  const w = seedTasks.bind(chat.id, ownerId, {continuationMode: 'continue'})!;
  const now = Date.now();
  seedTasks.report(chat.id, {
    status: 'continue',
    summary: 'Waiting 10 minutes',
    nextStep: 'Check status',
    resumeAfterSeconds: 600,
  });
  seed.patchMessage(ownerId, {status: 'completed', completionPending: false});
  seedTasks.finished(chat.id, ownerId, 'completed');
  seedTasks.disposition.final(chat.id, ownerId, 'turn-http-1', {now});
  const schedKey = seedMail.get(w.id).taskDisposition!.scheduled!.decisionKey;

  // Second chat in running state to verify report_task HTTP 400 BEFORE publishChatFile!
  const chatReport = seed.create({
    id: randomUUID(),
    title: 'HTTP-REPORT',
    project: 'p-http',
    cwd: root,
    engine: 'codex',
    profile: '.codex-1',
    pool: ['.codex-1'],
    model: 'gpt-5.4',
    effort: 'medium',
    nativeId: 'nat-http-2',
    status: 'running',
  });
  const repIn = randomUUID();
  seed.enqueue(chatReport.id, repIn, 'Run check', []);
  seed.patchMessage(repIn, {status: 'accepted', nativeTurnId: 'turn-rep-1', continuationMode: 'continue'});
  seedTasks.bind(chatReport.id, repIn, {continuationMode: 'continue'});
  seed.update(chatReport.id, {
    status: 'running',
    executionBinding: {nativeSessionId: 'nat-http-2', engine: 'codex', profile: '.codex-1', executionHostId: null},
    currentExecution: {
      version: 1,
      conversationId: chatReport.id,
      inputId: repIn,
      nativeSessionId: 'nat-http-2',
      turnId: 'turn-rep-1',
      phase: 'running',
      startedAt: new Date().toISOString(),
      startStatus: 'known',
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });
  seed.close();

  const mgr = spawn(
    process.execPath,
    ['--import', 'tsx', '--import', './scripts/test-loader.mjs', 'src/manager.ts'],
    {cwd: process.cwd(), env: {...process.env, AW_CONFIG: cfgPath, AW_ROOT: root}, stdio: ['ignore', 'pipe', 'pipe']},
  );
  let stderr = '';
  mgr.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 8192) stderr = stderr.slice(-8192); });
  try {
    let stdout = '';
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('manager boot timeout: ' + stdout)), 15000);
      mgr.stdout.on('data', (d) => {
        stdout += d.toString();
        if (stdout.includes('"service":"manager"')) {
          clearTimeout(timer);
          resolve();
        }
      });
      mgr.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error('manager exited early: ' + code + ' ' + stdout));
      });
    });

    const waitSettled = async (chatIds: string[]) => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        let busy = false;
        for (const cid of chatIds) {
          const snap: any = await (await fetch(`${base}/api/conversations/${cid}`)).json();
          const st = snap.conversation?.status;
          const hasPending = Array.isArray(snap.messages) && snap.messages.some((m: any) => m.status === 'queued' || m.status === 'accepted');
          if (st === 'running' || hasPending) {
            busy = true;
            break;
          }
        }
        if (!busy) return;
        await new Promise((r) => setTimeout(r, 50));
      }
    };

    // 1. Mixed POST /settings with autoContinue + quotaReserve MUST return atomic 409 CONTINUATION_MOVED_TO_TASK with ZERO partial mutation!
    const badSettings = await fetch(`${base}/api/conversations/${chat.id}/settings`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({autoContinue: false, quotaReserve: false, quotaMode: 'fixed'}),
    });
    assert.equal(badSettings.status, 409);
    const badBody: any = await badSettings.json();
    assert.equal(badBody.code, 'CONTINUATION_MOVED_TO_TASK');
    assert.equal(badBody.settings.quotaReserve, true, 'Mixed POST must NOT partially mutate quotaReserve');
    assert.equal(badBody.settings.quotaMode, 'pool', 'Mixed POST must NOT partially mutate quotaMode');

    // Clean POST /settings without autoContinue succeeds cleanly and keeps read-only boolean autoContinue in response!
    const okSettings = await fetch(`${base}/api/conversations/${chat.id}/settings`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({quotaReserve: false, quotaMode: 'fixed'}),
    });
    assert.equal(okSettings.status, 200);
    const okBody: any = await okSettings.json();
    assert.equal(okBody.settings.quotaReserve, false);
    assert.equal(okBody.settings.quotaMode, 'fixed');
    assert.equal(typeof okBody.settings.autoContinue, 'boolean');

    // Put chatReport into live running state AFTER reconcileOnStartup() completed
    const livePatch = new Store(dbPath);
    livePatch.update(chatReport.id, {status: 'running'});
    livePatch.close();

    // 2. report_task with invalid resumeAfterSeconds=15 + publishPath MUST fail 400 BEFORE publishing attachment!
    const badReport = await fetch(`${base}/internal/conversations/${chatReport.id}/report_task`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        status: 'continue',
        summary: 'Invalid delay',
        nextStep: 'Wait 15s',
        resumeAfterSeconds: 15,
        publishPath: sampleFile,
      }),
    });
    assert.equal(badReport.status, 400);
    await badReport.text();
    const repSnap: any = await (await fetch(`${base}/api/conversations/${chatReport.id}`)).json();
    assert.equal(
      repSnap.messages.filter((m: any) => m.id.startsWith('result-')).length,
      0,
      'Invalid resumeAfterSeconds must fail BEFORE publishChatFile creates any attachment message',
    );

    // Valid report_task with resumeAfterSeconds=90 and progressCursor persists in effectiveReport & taskState!
    const okReport = await fetch(`${base}/internal/conversations/${chatReport.id}/report_task`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        status: 'continue',
        summary: 'Valid delay',
        nextStep: 'Check in 90s',
        resumeAfterSeconds: 90,
        progressCursor: 'batch-1/4',
      }),
    });
    const okRepText = await okReport.text();
    assert.equal(okReport.status, 200, `okReport failed: ${okRepText}`);
    const okRepBody: any = JSON.parse(okRepText);
    assert.equal(okRepBody.effectiveReport.resumeAfterSeconds, 90);
    assert.equal(okRepBody.effectiveReport.progressCursor, 'batch-1/4');

    // 3. POST /internal/handover-freeze freezes scheduler while preserving activeScheduledCount >= 1!
    const freezeRes = await fetch(`${base}/internal/handover-freeze`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({frozen: true}),
    });
    assert.equal(freezeRes.status, 200);
    const freezeBody: any = await freezeRes.json();
    assert.equal(freezeBody.ok, true);
    assert.equal(freezeBody.handoverFrozen, true);
    assert.equal(freezeBody.activeScheduledCount, 1);

    // 109-V1-P2-01: While frozen, manual POST /scheduled-resume/now with valid keys MUST return 409 FROZEN
    // and preserve scheduled receipt & untouched budget!
    const frozenNow = await fetch(`${base}/api/conversations/${chat.id}/scheduled-resume/now`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({taskId: w.id, decisionKey: schedKey}),
    });
    assert.equal(frozenNow.status, 409);
    const frozenNowBody: any = await frozenNow.json();
    assert.equal(frozenNowBody.code, 'FROZEN');
    const checkFrozen = new Store(dbPath);
    const checkMail = new WorkspaceMail(checkFrozen);
    assert.ok(checkMail.get(w.id).taskDisposition?.scheduled, 'Scheduled receipt must survive manual attempt during freeze');
    assert.equal(checkMail.get(w.id).continuationAuth?.scheduledUsed, 0, 'Budget must stay untouched during freeze');
    checkFrozen.close();

    // Unfreeze before testing manual scheduled-resume/now
    const unfreezeRes = await fetch(`${base}/internal/handover-freeze`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({frozen: false}),
    });
    assert.equal(unfreezeRes.status, 200);
    await unfreezeRes.text();

    // 109-V1-P2-02: Public POST /scheduled-resume/now MUST reject empty body or missing taskId/decisionKey with 400!
    for (const badPayload of [{}, {taskId: w.id}, {decisionKey: schedKey}]) {
      const badReq = await fetch(`${base}/api/conversations/${chat.id}/scheduled-resume/now`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(badPayload),
      });
      assert.equal(badReq.status, 400);
      const badJson: any = await badReq.json();
      assert.equal(badJson.code, 'INVALID_REQUEST');
      assert.equal(badJson.notAccepted, true);
    }

    // 4. Stale decisionKey on POST /scheduled-resume/now -> 409; exact decisionKey -> 202 and duplicate -> 202 duplicate=true!
    const staleNow = await fetch(`${base}/api/conversations/${chat.id}/scheduled-resume/now`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({taskId: w.id, decisionKey: 'wrong-key'}),
    });
    assert.equal(staleNow.status, 409);
    await staleNow.text();

    const runNow1 = await fetch(`${base}/api/conversations/${chat.id}/scheduled-resume/now`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({taskId: w.id, decisionKey: schedKey}),
    });
    assert.equal(runNow1.status, 202);
    const body1: any = await runNow1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.duplicate, false);

    const runNow2 = await fetch(`${base}/api/conversations/${chat.id}/scheduled-resume/now`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({taskId: w.id, decisionKey: schedKey}),
    });
    assert.equal(runNow2.status, 202);
    const body2: any = await runNow2.json();
    assert.equal(body2.ok, true);
    assert.equal(body2.duplicate, true);
    assert.equal(body2.messageId, body1.messageId);

    // 5. 109-V1-P1-03: Legacy client omitting continuationMode & pre-upgrade saved intent stay fail-closed single_step!
    const legacyMsgId = 'legacy-pre109-' + randomUUID();
    const legacyIntent = intentRequest({
      id: legacyMsgId,
      text: 'Prepare a brief status in one reply',
      attachments: [],
      mode: 'after_step',
    });
    assert.equal('continuationMode' in legacyIntent, false);
    const legacyPost1 = await fetch(`${base}/api/conversations/${chat.id}/messages`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(legacyIntent),
    });
    assert.equal(legacyPost1.status, 202);
    await legacyPost1.text();
    const legacyPost2 = await fetch(`${base}/api/conversations/${chat.id}/messages`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(legacyIntent),
    });
    assert.equal(legacyPost2.status, 202);
    assert.equal((await legacyPost2.json() as any).duplicate, true);
    await waitSettled([chat.id]);
    const checkLegacy = new Store(dbPath);
    const checkLegacyMail = new WorkspaceMail(checkLegacy);
    const legacyTask = checkLegacyMail.get(checkLegacy.get(chat.id).activeTaskId!);
    assert.equal(legacyTask.continuationAuth?.ownerInputId, legacyMsgId);
    assert.equal(legacyTask.continuationAuth?.mode, 'single_step', 'Omitted continuationMode MUST default fail-closed to single_step');
    checkLegacy.close();

    // 6. 109-V1-P1-04: Entity chat with empty queue in all 3 states (missing_report, single_step_pause, legacy worker)
    // exposes visible "Continue" (taskWait.canContinue=true, resumeAction=resume, canResumeChat=true)
    // while preserving precedence of Stop & blocking incoming colleague work!
    const statesDb = new Store(dbPath);
    const statesMail = new WorkspaceMail(statesDb);
    const seedStateChat = (
      title: string,
      entityName: string,
      entityId: string,
      kind: 'missing_report' | 'single_step_pause' | 'legacy_worker',
    ) => {
      const c = statesDb.create({
        title,
        project: projId,
        entity: entityName,
        entityId,
        cwd: root,
        engine: 'codex',
        profile: '.codex-1',
        model: 'gpt-5.4',
        effort: 'medium',
        pool: ['.codex-1'],
        quotaMode: 'pool',
        quotaReserve: true,
        nativeId: 'native-' + entityName,
      });
      const inputId = 'inp-' + entityName + '-' + kind;
      statesDb.enqueue(c.id, inputId, 'Complete the task', []);
      statesDb.patchMessage(inputId, {status: 'completed'});
      const ot = new OwnerTasks(statesDb, statesMail);
      const task = ot.create(c.id, 'input-' + inputId, title, 'Complete the task');
      task.messageId = inputId;
      if (kind === 'missing_report') {
        task.status = 'running';
        task.plan = [{step: 'Step 1', status: 'in_progress'}];
        task.taskDisposition = {
          version: 1,
          dispatches: 0,
          outcome: {
            version: 1,
            kind: 'missing_report',
            inputId,
            turnId: 'turn-mr',
            ownerInputId: inputId,
            reason: 'Turn ended without report_task while the task plan is still open.',
            unfinishedSteps: 1,
            recordedAt: Date.now(),
          },
        };
        statesMail.save(task);
        statesDb.update(c.id, {status: 'completed', error: null});
      } else if (kind === 'single_step_pause') {
        task.status = 'running';
        task.report = {status: 'continue', summary: 'Step 1 done', nextStep: 'Step 2', attachments: [], messageId: inputId, turnId: 'turn-ss'};
        task.taskDisposition = {
          version: 1,
          dispatches: 0,
          outcome: {
            version: 1,
            kind: 'single_step_pause',
            inputId,
            turnId: 'turn-ss',
            ownerInputId: inputId,
            reason: 'Step 1 done',
            nextStep: 'Step 2',
            recordedAt: Date.now(),
          },
        };
        statesMail.save(task);
        statesDb.update(c.id, {status: 'completed', error: null});
      } else {
        // Exact pre-SEQ109 legacy pause shape: waiting_owner + report.status=continue, no error/ownerAttentionReport/continuationAuth
        task.status = 'waiting_owner';
        task.report = {status: 'continue', summary: 'Queue is running', nextStep: 'Check container', attachments: [], messageId: inputId, turnId: 'turn-la'};
        statesMail.save(task);
        statesDb.update(c.id, {status: 'waiting_owner', error: null, ownerAttentionReport: undefined});
      }
      return {chatId: c.id, taskId: task.id};
    };

    const seededMr = seedStateChat('MissingReportEntity', 'LaneMr', entityIds.missing_report, 'missing_report');
    const seededSs = seedStateChat('SingleStepEntity', 'LaneSs', entityIds.single_step_pause, 'single_step_pause');
    const seededLa = seedStateChat('LegacyWorkerEntity', 'LaneLa', entityIds.legacy_worker, 'legacy_worker');
    const seededBlk = seedStateChat('BlockedByIncoming', 'LaneBlk', entityIds.blocked, 'missing_report');
    const activeSibChat = seedStateChat('ActiveSibEntity', 'LaneSib', entityIds.sibling, 'missing_report');
    const incWork = statesMail.submit(entityIds.peer, {to: entityIds.blocked, key: 'inc-block-p104', text: 'Uncertain colleague task'}).work;
    incWork.conversationId = seededBlk.chatId;
    incWork.status = 'uncertain';
    incWork.reason = 'Awaiting verification';
    statesMail.save(incWork);
    statesDb.close();

    for (const item of [seededMr, seededSs, seededLa]) {
      const det: any = await (await fetch(`${base}/api/conversations/${item.chatId}`)).json();
      const conv = det.conversation;
      assert.ok(conv.activity, `${item.chatId}: live detail must include activity`);
      assert.equal(
        conv.currentSession?.laneView?.taskWait?.canContinue,
        true,
        `${item.chatId}: taskWait.canContinue must be true (got laneView=${JSON.stringify(conv.currentSession?.laneView)} resume=${JSON.stringify(conv.currentSession?.capabilities?.resume)})`,
      );
      assert.equal(conv.currentSession?.laneView?.ownerRequired, false, `${item.chatId}: ownerRequired must be false`);
      assert.equal(canResumeChat(conv, 0), true, `${item.chatId}: canResumeChat must be true`);
      const act = resumeAction(conv, 0);
      assert.equal(act?.kind, 'resume', `${item.chatId}: resumeAction must offer executable resume`);
      assert.equal(act?.label, 'Continue');

      // Clicking "Continue" -> POST /resume returns 202 with READY eligibility and enqueues 1 owner input!
      const resResp = await fetch(`${base}/api/conversations/${item.chatId}/resume`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: '{}',
      });
      assert.equal(resResp.status, 202, `${item.chatId}: POST /resume must return 202`);
      const resJson: any = await resResp.json();
      assert.equal(resJson.ok, true);
      assert.equal(resJson.eligibility?.allowed, true);
    }

    // Precedence check 1: really blocking incoming colleague work (uncertain) MUST flip taskWait.canContinue=false and block POST /resume with 409!
    const blkDet: any = await (await fetch(`${base}/api/conversations/${seededBlk.chatId}`)).json();
    const blkConv = blkDet.conversation;
    assert.equal(blkConv.currentSession?.laneView?.taskWait?.canContinue, false, 'Blocking uncertain incoming work must disable taskWait.canContinue');
    assert.notEqual(resumeAction(blkConv, 0)?.kind, 'resume');
    const blkResume = await fetch(`${base}/api/conversations/${seededBlk.chatId}/resume`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: '{}',
    });
    assert.equal(blkResume.status, 409);
    assert.equal((await blkResume.json() as any).code, 'RESULT_UNKNOWN');
    await waitSettled([seededMr.chatId, seededSs.chatId, seededLa.chatId]);

    // 7. 109-V2-P1-03: Delayed POST /resume MUST also reject (409 TASK_BLOCKED / 409 RESULT_UNKNOWN, 0 new messages)
    // when (a) incoming work on THIS chat is waiting_children, OR (b) incoming work on a SIBLING chat of the SAME entity is uncertain!
    const p103Db = new Store(dbPath);
    const p103Mail = new WorkspaceMail(p103Db);
    // (a) waiting_children on LaneMr
    const waitChildChat = p103Db.create({
      title: 'WaitingChildrenRace',
      project: projId,
      entity: 'LaneMr',
      entityId: entityIds.missing_report,
      cwd: root,
      engine: 'codex',
      profile: '.codex-1',
      model: 'gpt-5.4',
      effort: 'medium',
      pool: ['.codex-1'],
      quotaMode: 'pool',
      quotaReserve: true,
      nativeId: 'native-LaneMr',
    });
    const wcWork = p103Mail.submit(entityIds.peer, {to: entityIds.missing_report, key: 'inc-wc-p103', text: 'Incoming waiting_children'}).work;
    wcWork.conversationId = waitChildChat.id;
    wcWork.status = 'waiting_children';
    p103Mail.save(wcWork);
    // (b) uncertain on a DIFFERENT conversation of LaneSib (idle primary chat + sibling uncertain chat)
    const siblingUncertainChat = p103Db.create({
      title: 'SiblingUncertainOld',
      project: projId,
      entity: 'LaneSib',
      entityId: entityIds.sibling,
      cwd: root,
      engine: 'codex',
      profile: '.codex-1',
      model: 'gpt-5.4',
      effort: 'medium',
      pool: ['.codex-1'],
      quotaMode: 'pool',
      quotaReserve: true,
      nativeId: 'native-old-sibling',
    });
    const sibWork = p103Mail.submit(entityIds.peer, {to: entityIds.sibling, key: 'inc-sib-p103', text: 'Sibling uncertain'}).work;
    sibWork.conversationId = siblingUncertainChat.id;
    sibWork.status = 'uncertain';
    p103Mail.save(sibWork);
    const msgsBeforeWc = p103Db.messages(waitChildChat.id).length;
    const msgsBeforeSib = p103Db.messages(activeSibChat.chatId).length;
    p103Db.close();

    const wcResume = await fetch(`${base}/api/conversations/${waitChildChat.id}/resume`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: '{}',
    });
    assert.equal(wcResume.status, 409, 'waiting_children incoming work MUST reject POST /resume with 409');
    assert.equal((await wcResume.json() as any).code, 'TASK_BLOCKED');

    const sibResume = await fetch(`${base}/api/conversations/${activeSibChat.chatId}/resume`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: '{}',
    });
    assert.equal(sibResume.status, 409, 'Sibling-chat uncertain incoming work for same entity MUST reject POST /resume with 409');
    assert.equal((await sibResume.json() as any).code, 'RESULT_UNKNOWN');

    const verifyNoEnqueue = new Store(dbPath);
    assert.equal(verifyNoEnqueue.messages(waitChildChat.id).length, msgsBeforeWc, 'Rejected waiting_children resume must enqueue 0 messages');
    assert.equal(verifyNoEnqueue.messages(activeSibChat.chatId).length, msgsBeforeSib, 'Rejected sibling-uncertain resume must enqueue 0 messages');
    verifyNoEnqueue.close();

    // 8. 109-V2-P2-01: Exact retry of an already-accepted ordinary mode='immediate' message while its Codex turn is STILL running
    // MUST return 202 duplicate:true (NEVER 400 notAccepted:true from steerMessage)!
    const retryDb = new Store(dbPath);
    const runningOrdId = 'ord-retry-' + randomUUID();
    retryDb.enqueue(chatReport.id, runningOrdId, 'Ordinary message from old tab', [], {deliveryMode: 'immediate'});
    retryDb.patchMessage(runningOrdId, {status: 'accepted', nativeTurnId: 'turn-ord-1'});
    retryDb.update(chatReport.id, {status: 'running'});
    retryDb.close();
    const retryResp = await fetch(`${base}/api/conversations/${chatReport.id}/messages`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        id: runningOrdId,
        text: 'Ordinary message from old tab',
        attachments: [],
        mode: 'immediate',
      }),
    });
    assert.equal(retryResp.status, 202, 'Exact retry of accepted ordinary immediate message during running turn must return 202');
    const retryBody: any = await retryResp.json();
    assert.equal(retryBody.duplicate, true);
    assert.equal(retryBody.message?.id, runningOrdId);

    // 9. 109-V4-P1-02 & 109-V4-P2-01 over live HTTP: maxDispatches=1 with 1 pending scheduled timer
    //    rejects competing immediate handover report_task with 409 JSON including code='SCHEDULED_BUDGET_RESERVED'
    //    BEFORE publishing publishPath!
    const capDb = new Store(dbPath);
    const capMail = new WorkspaceMail(capDb);
    const capTasks = new OwnerTasks(capDb, capMail);
    const capChat = capDb.create({
      id: randomUUID(),
      title: 'HTTP-CAP-V5',
      project: 'p-http',
      cwd: root,
      engine: 'codex',
      profile: '.codex-1',
      pool: ['.codex-1'],
      model: 'gpt-5.4',
      effort: 'medium',
      nativeId: 'nat-cap-v5',
      status: 'running',
    });
    const capIn = 'cap-in-' + randomUUID();
    capDb.enqueue(capChat.id, capIn, 'Reserve slot for S1', []);
    capDb.patchMessage(capIn, {status: 'accepted', nativeTurnId: 'turn-cap-1', continuationMode: 'continue'});
    const capW = capTasks.bind(capChat.id, capIn, {continuationMode: 'continue', now})!;
    capTasks.update(capChat.id, {limits: {maxDispatches: 1}}, true);
    capTasks.report(capChat.id, {status: 'continue', summary: 'S1', nextStep: 'Timer S1', resumeAfterSeconds: 300});
    capDb.patchMessage(capIn, {status: 'completed', completionPending: false});
    capTasks.finished(capChat.id, capIn, 'completed');
    capTasks.disposition.final(capChat.id, capIn, 'turn-cap-1', {now});
    const capHr = 'cap-hr-' + randomUUID();
    capDb.enqueue(capChat.id, capHr, 'Independent handover', [], {role: 'system', sender: 'AgentWorkspace · handover', taskId: capW.id});
    capDb.patchMessage(capHr, {
      status: 'accepted',
      nativeTurnId: 'turn-cap-hr',
      selfContinue: {version: 1, kind: 'handover_resume', taskId: capW.id, ownerInputId: capIn, resumeId: capHr, createdAt: new Date().toISOString()},
    });
    capTasks.bind(capChat.id, capHr);
    capDb.update(capChat.id, {status: 'running'});
    capDb.close();

    const capReject = await fetch(`${base}/internal/conversations/${capChat.id}/report_task`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        status: 'continue',
        summary: 'Competing immediate step',
        nextStep: 'Should not steal S1 slot',
        publishPath: sampleFile,
      }),
    });
    assert.equal(capReject.status, 409);
    const capRejectJson: any = await capReject.json();
    assert.equal(capRejectJson.code, 'SCHEDULED_BUDGET_RESERVED', '409 JSON MUST expose machine code SCHEDULED_BUDGET_RESERVED');
    assert.ok(typeof capRejectJson.error === 'string' && capRejectJson.error.length > 0);
    const capSnap: any = await (await fetch(`${base}/api/conversations/${capChat.id}`)).json();
    assert.equal(capSnap.messages.filter((m: any) => m.id.startsWith('result-')).length, 0, 'Rejected 409 must not publish attachment');
  } catch (err: any) {
    throw new Error(`SEQ109-LIVE-HTTP failed (exit=${mgr.exitCode} sig=${mgr.signalCode}): ${err?.stack || err}\n--- mgr stderr ---\n${stderr}`, {cause: err});
  } finally {
    try { mgr.kill(); } catch {}
  }
});

test('SEQ109-V2-AUDIT (109-V1-P1-01 & 109-V1-P1-03): final(A) preserves queued B continuationAuth and sendManualStep passes single_step', async (t) => {
  const t0 = 1_800_000_000_000;
  const f = makeChatFixture(t, {now: t0});

  // 1. Active turn A calls report_task(continue); BEFORE A finishes, owner sends B (after_step, continuationMode='continue')
  f.tasks.report(f.chat.id, {status: 'continue', summary: 'A step done', nextStep: 'Old step from A'});
  const inputB = 'owner-B-' + randomUUID();
  f.store.enqueue(f.chat.id, inputB, 'New assignment B', [], {deliveryMode: 'after_step'});
  f.store.patchMessage(inputB, {continuationMode: 'continue'});
  f.tasks.bind(f.chat.id, inputB, {continuationMode: 'continue', stopRevision: f.getStopRev(), now: t0 + 1000});

  // Immediately after B is queued, continuationAuth belongs to B at revision 2 (unrevoked)
  let w = f.mail.get(f.taskId);
  assert.equal(w.continuationAuth?.ownerInputId, inputB);
  assert.equal(w.continuationAuth?.revision, 2);
  assert.equal(w.continuationAuth?.revokedAt, undefined);

  // Now A finishes -> final(A) MUST NOT spawn A's step AND MUST NOT revoke B's continuationAuth!
  f.store.patchMessage(f.ownerInputId, {status: 'completed', completionPending: false});
  f.tasks.finished(f.chat.id, f.ownerInputId, 'completed');
  f.tasks.disposition.final(f.chat.id, f.ownerInputId, 'turn-A', {now: t0 + 2000});

  w = f.mail.get(f.taskId);
  assert.equal(w.continuationAuth?.ownerInputId, inputB);
  assert.equal(w.continuationAuth?.revision, 2, 'final(A) must NOT bump/revoke B continuationAuth');
  assert.equal(w.continuationAuth?.revokedAt, undefined);
  assert.equal(w.continuationAuth?.revokedReason, undefined);
  // Only B is queued (no stale step from A)
  assert.deepEqual(f.store.queuedMessages(f.chat.id).map((m) => m.id), [inputB]);

  // Now B runs ONCE, calls report_task(continue) with its own nextStep, and finishes -> B's next step runs ONCE!
  f.store.patchMessage(inputB, {status: 'accepted', nativeTurnId: 'turn-B1'});
  f.store.update(f.chat.id, {status: 'running'});
  f.tasks.bind(f.chat.id, inputB);
  f.tasks.report(f.chat.id, {status: 'continue', summary: 'B step 1 done', nextStep: 'Execute B step 2'});
  f.store.patchMessage(inputB, {status: 'completed', completionPending: false});
  f.tasks.finished(f.chat.id, inputB, 'completed');
  f.tasks.disposition.final(f.chat.id, inputB, 'turn-B1', {now: t0 + 3000});

  w = f.mail.get(f.taskId);
  assert.equal(w.continuationAuth?.immediateUsed, 1);
  const queuedAfterB = f.store.queuedMessages(f.chat.id);
  assert.equal(queuedAfterB.length, 1);
  assert.equal(queuedAfterB[0].text, 'Execute B step 2');
  assert.equal(queuedAfterB[0].taskDispatch?.ownerInputId, inputB);
  assert.equal(f.store.inputDispatchAllowed(queuedAfterB[0]), true);

  // 2. Separate Stop on B still revokes B cleanly
  f.tasks.disposition.revokeContinuation(f.chat.id, 'stop', {now: t0 + 4000});
  w = f.mail.get(f.taskId);
  assert.equal(w.continuationAuth?.revokedReason, 'stop');
  assert.equal(f.store.inputDispatchAllowed(queuedAfterB[0]), false);

  // 3. sendManualStep explicitly sends continuationMode: 'single_step' (109-V1-P1-03)
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); },
  };
  const posted: any[] = [];
  await sendManualStep(
    {id: 'c1', activeTaskId: 't1', turnId: 'turn-1'},
    async (p, body) => { posted.push({p, body}); return {ok: true}; },
    storage,
    () => 'manual-step-id-1',
  );
  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.continuationMode, 'single_step');
});

test('SEQ109-V3-AUDIT (109-V2-P1-01 & 109-V2-P1-02): steer on A preserves queued B in both event orders; dual timers across handover both fire once at their own deadlines', (t) => {
  const t0 = 1_800_000_000_000;

  // 1. 109-V2-P1-01: B queued with continue -> steer S_A targets active A (inserted AFTER B in messages!)
  // Neither latestOwnerInstructionId nor item/completed(userMessage) with undefined steerAuthRev may break B!
  const f1 = makeChatFixture(t, {now: t0});
  const inputB = 'owner-B-steer-' + randomUUID();
  f1.store.enqueue(f1.chat.id, inputB, 'Assignment B', [], {deliveryMode: 'after_step'});
  f1.store.patchMessage(inputB, {continuationMode: 'continue'});
  f1.tasks.bind(f1.chat.id, inputB, {continuationMode: 'continue', stopRevision: f1.getStopRev(), now: t0 + 500});
  assert.equal(f1.mail.get(f1.taskId).continuationAuth?.ownerInputId, inputB);
  assert.equal(f1.mail.get(f1.taskId).continuationAuth?.revision, 2);

  // Steer S_A arrives targeting turn-A (inserted AFTER B in messages, steerAuthRev=undefined because auth belongs to B)
  const steerA = 'steer-A-' + randomUUID();
  f1.store.enqueue(f1.chat.id, steerA, 'Clarification for turn A', [], {deliveryMode: 'immediate'});
  f1.store.patchMessage(steerA, {status: 'steered_completed', nativeTurnId: 'turn-A', taskId: f1.taskId});

  // A finishes -> B runs -> B calls report_task(continue) -> B MUST get its 1 authorized next step!
  f1.store.patchMessage(f1.ownerInputId, {status: 'completed', completionPending: false});
  f1.tasks.finished(f1.chat.id, f1.ownerInputId, 'completed');
  f1.tasks.disposition.final(f1.chat.id, f1.ownerInputId, 'turn-A', {now: t0 + 1000});

  f1.store.patchMessage(inputB, {status: 'accepted', nativeTurnId: 'turn-B'});
  f1.store.update(f1.chat.id, {status: 'running'});
  f1.tasks.bind(f1.chat.id, inputB);
  f1.tasks.report(f1.chat.id, {status: 'continue', summary: 'B step 1', nextStep: 'B step 2 after steer on A'});
  f1.store.patchMessage(inputB, {status: 'completed', completionPending: false});
  f1.tasks.finished(f1.chat.id, inputB, 'completed');
  f1.tasks.disposition.final(f1.chat.id, inputB, 'turn-B', {now: t0 + 2000});

  const w1 = f1.mail.get(f1.taskId);
  assert.equal(w1.continuationAuth?.ownerInputId, inputB);
  assert.equal(w1.continuationAuth?.revision, 2, 'B auth must stay unrevoked at revision 2');
  assert.equal(w1.continuationAuth?.immediateUsed, 1);
  const queuedB2 = f1.store.queuedMessages(f1.chat.id);
  assert.equal(queuedB2.length, 1);
  assert.equal(queuedB2[0].text, 'B step 2 after steer on A');
  assert.equal(f1.store.inputDispatchAllowed(queuedB2[0]), true);

  // Stale revokeContinuation with wrong onlyIfAuthRev must NOT cancel B's queued step either!
  assert.equal(f1.tasks.disposition.revokeContinuation(f1.chat.id, 'steer', {onlyIfAuthRev: 1, now: t0 + 2100}), false);
  assert.equal(f1.store.message(queuedB2[0].id)?.status, 'queued');

  // 2. 109-V2-P1-02: Task A schedules check S1 (30s); independent handover-resume H registers second check S2 (45s).
  // BOTH S1 (at +30s) and S2 (at +45s) MUST survive, execute ONCE each with exact texts, and stay idempotent!
  const f2 = makeChatFixture(t, {now: t0});
  f2.tasks.report(f2.chat.id, {
    status: 'continue',
    summary: 'Waiting original check',
    nextStep: 'Original check A at 30s',
    resumeAfterSeconds: 30,
  });
  f2.store.patchMessage(f2.ownerInputId, {status: 'completed', completionPending: false});
  f2.tasks.finished(f2.chat.id, f2.ownerInputId, 'completed');
  f2.tasks.disposition.final(f2.chat.id, f2.ownerInputId, 'turn-A1', {now: t0});
  const s1 = f2.mail.get(f2.taskId).taskDisposition?.scheduled!;
  assert.ok(s1);

  const hr = enqueueHandoverResume({
    store: f2.store,
    mail: f2.mail,
    chatId: f2.chat.id,
    request: {
      resumeId: 'hr-dual-timers-1',
      taskId: f2.taskId,
      ownerInputId: f2.ownerInputId,
      text: 'Keep the prior check and separately check new web in 45s',
    },
  });
  assert.equal(hr.ok, true);

  // Handover turn runs and schedules S2 at +45s (at t0 + 2s -> resumeAt = t0 + 47s)
  f2.store.patchMessage('hr-dual-timers-1', {status: 'accepted', nativeTurnId: 'turn-HR'});
  f2.store.update(f2.chat.id, {status: 'running'});
  f2.tasks.bind(f2.chat.id, 'hr-dual-timers-1');
  f2.tasks.report(f2.chat.id, {
    status: 'continue',
    summary: 'Waiting web check',
    nextStep: 'Second check web at 45s',
    resumeAfterSeconds: 45,
  });
  f2.store.patchMessage('hr-dual-timers-1', {status: 'completed', completionPending: false});
  f2.tasks.finished(f2.chat.id, 'hr-dual-timers-1', 'completed');
  f2.tasks.disposition.final(f2.chat.id, 'hr-dual-timers-1', 'turn-HR', {now: t0 + 2_000});

  const dispBoth = f2.mail.get(f2.taskId).taskDisposition!;
  assert.equal(dispBoth.scheduled?.decisionKey, s1.decisionKey, 'Earliest check S1 must remain primary scheduled');
  assert.equal(dispBoth.scheduledQueue?.length, 2, 'Both S1 and S2 must be durably preserved');
  const s2 = dispBoth.scheduledQueue!.find((x) => x.decisionKey !== s1.decisionKey)!;
  assert.ok(s2);
  assert.equal(s2.text, 'Second check web at 45s');

  // At t0 + 31s -> S1 fires ONCE, leaving S2 still scheduled!
  assert.deepEqual(f2.tasks.disposition.tick(t0 + 31_000), [f2.chat.id]);
  const q1 = f2.store.queuedMessages(f2.chat.id);
  assert.equal(q1.length, 1);
  assert.equal(q1[0].id, s1.id);
  assert.equal(q1[0].text, 'Original check A at 30s');
  assert.equal(f2.store.inputDispatchAllowed(q1[0]), true);
  assert.equal(f2.tasks.disposition.beforeSend(f2.store.get(f2.chat.id), q1[0], t0 + 31_100), true);
  assert.equal(f2.mail.get(f2.taskId).taskDisposition?.scheduled?.decisionKey, s2.decisionKey);

  // S1 executes and finishes cleanly without report_task -> S2 MUST remain scheduled and chat idle!
  f2.store.patchMessage(q1[0].id, {status: 'accepted', nativeTurnId: 'turn-S1'});
  f2.store.update(f2.chat.id, {status: 'running'});
  f2.tasks.bind(f2.chat.id, q1[0].id);
  f2.store.patchMessage(q1[0].id, {status: 'completed', completionPending: false});
  f2.tasks.finished(f2.chat.id, q1[0].id, 'completed');
  f2.tasks.disposition.final(f2.chat.id, q1[0].id, 'turn-S1', {now: t0 + 35_000});
  assert.equal(f2.store.get(f2.chat.id).status, 'idle');
  assert.equal(f2.mail.get(f2.taskId).taskDisposition?.scheduled?.decisionKey, s2.decisionKey);

  // Before S2 is due (t0 + 40s) -> tick does nothing
  assert.deepEqual(f2.tasks.disposition.tick(t0 + 40_000), []);
  // At t0 + 48s -> S2 fires ONCE and passes beforeSend/inputDispatchAllowed!
  assert.deepEqual(f2.tasks.disposition.tick(t0 + 48_000), [f2.chat.id]);
  const q2 = f2.store.queuedMessages(f2.chat.id);
  assert.equal(q2.length, 1);
  assert.equal(q2[0].id, s2.id);
  assert.equal(q2[0].text, 'Second check web at 45s');
  assert.equal(f2.store.inputDispatchAllowed(q2[0]), true);
  assert.equal(f2.tasks.disposition.beforeSend(f2.store.get(f2.chat.id), q2[0], t0 + 48_100), true);
  assert.equal(f2.mail.get(f2.taskId).continuationAuth?.scheduledUsed, 2);
  assert.equal(f2.mail.get(f2.taskId).taskDisposition?.scheduled, undefined);
});

test('SEQ109-V4-AUDIT (109-V3-P1-01 & 109-V3-P2-01): dual immediate steps across handover preserve both steps in both unfreeze orders; 17..24 concurrent scheduled timers survive without truncation and 25th fails 409 before commit', (t) => {
  const t0 = 1_800_000_000_000;

  // 1. 109-V3-P1-01: Verify BOTH unfreeze orders (freeze lifted AFTER handover report AND BEFORE handover report)
  for (const unfreezeBeforeReport of [false, true]) {
    const fLive = makeChatFixture(t, {now: t0});
    let liveFrozen = false;
    fLive.tasks.disposition.setRuntimeGuards({isHandoverFrozen: () => liveFrozen});
    fLive.store.taskDispatchAdmission = (m) => {
      if (liveFrozen) return false;
      const c = fLive.store.get(m.conversationId);
      const w = fLive.mail.get(fLive.taskId);
      return validateTaskDispatchRecord(
        c,
        w,
        m,
        fLive.ownerInputId,
        {
          isHandoverFrozen: () => liveFrozen,
          continuationStopRevision: (conv) => fLive.getStopRev(conv),
          getMessage: (msgId) => fLive.store.message(msgId),
        },
        t0 + 5_000,
      );
    };
    // Turn A requests immediate deploy check D1
    fLive.tasks.report(fLive.chat.id, {
      status: 'continue',
      summary: 'A done',
      nextStep: 'Verify deployment D1',
    });
    fLive.store.patchMessage(fLive.ownerInputId, {status: 'completed', completionPending: false});
    fLive.tasks.finished(fLive.chat.id, fLive.ownerInputId, 'completed');
    fLive.tasks.disposition.final(fLive.chat.id, fLive.ownerInputId, 'turn-A', {now: t0});

    const d1 = fLive.store.queuedMessages(fLive.chat.id)[0];
    assert.ok(d1, `D1 must be queued (unfreezeBeforeReport=${unfreezeBeforeReport})`);
    assert.equal(d1.text, 'Verify deployment D1');
    assert.equal(fLive.mail.get(fLive.taskId).continuationAuth?.immediateUsed, 1);

    // Freeze holds D1 without cancelling it (both admission AND beforeSend!)
    liveFrozen = true;
    assert.equal(fLive.store.inputDispatchAllowed(d1), false, 'Frozen manager holds D1 without cancelling it');
    assert.equal(fLive.tasks.disposition.beforeSend(fLive.store.get(fLive.chat.id), d1, t0 + 100), false);
    assert.equal(fLive.store.message(d1.id)?.status, 'queued', 'Temporary freeze must never cancel D1');

    const hr = enqueueHandoverResume({
      store: fLive.store,
      mail: fLive.mail,
      chatId: fLive.chat.id,
      request: {
        resumeId: `hr-imm-${unfreezeBeforeReport ? 'before' : 'after'}`,
        taskId: fLive.taskId,
        ownerInputId: fLive.ownerInputId,
        text: 'Keep deployment check and also verify new web',
      },
    });
    assert.equal(hr.ok, true);
    const hrId = hr.ok ? hr.message.id : '';

    // H runs
    fLive.store.patchMessage(hrId, {status: 'accepted', nativeTurnId: 'turn-HR'});
    fLive.store.update(fLive.chat.id, {status: 'running'});
    fLive.tasks.bind(fLive.chat.id, hrId);

    if (unfreezeBeforeReport) {
      liveFrozen = false;
    }

    // H calls report_task(continue) with immediate nextStep D2
    fLive.tasks.report(fLive.chat.id, {
      status: 'continue',
      summary: 'Handover check queued',
      nextStep: 'Verify new web D2',
    });
    fLive.store.patchMessage(hrId, {status: 'completed', completionPending: false});
    fLive.tasks.finished(fLive.chat.id, hrId, 'completed');
    fLive.tasks.disposition.final(fLive.chat.id, hrId, 'turn-HR', {now: t0 + 2_000});

    if (!unfreezeBeforeReport) {
      liveFrozen = false;
    }

    // BOTH D1 and D2 MUST remain queued, 0 cancelled, immediateUsed=2!
    const queuedBoth = fLive.store.queuedMessages(fLive.chat.id);
    assert.equal(queuedBoth.length, 2, `Both D1 and D2 must remain queued (unfreezeBeforeReport=${unfreezeBeforeReport})`);
    assert.equal(queuedBoth[0].id, d1.id);
    assert.equal(queuedBoth[0].text, 'Verify deployment D1');
    const d2 = queuedBoth[1];
    assert.equal(d2.text, 'Verify new web D2');
    assert.equal(fLive.mail.get(fLive.taskId).continuationAuth?.immediateUsed, 2);
    assert.equal(fLive.mail.get(fLive.taskId).taskDisposition?.dispatches, 2);
    assert.equal(allActiveDispatches(fLive.mail.get(fLive.taskId).taskDisposition).length, 2);

    // Execute D1 first (admitted -> beginSend -> nativeStarted -> completed without report_task)
    const pick1 = nextQueued(fLive.store, fLive.chat.id);
    assert.equal(pick1?.id, d1.id, 'D1 executes first in FIFO order');
    assert.equal(fLive.tasks.disposition.beforeSend(fLive.store.get(fLive.chat.id), d1, t0 + 3_000), true);
    fLive.tasks.disposition.beginSend(fLive.store.get(fLive.chat.id), d1);
    fLive.store.patchMessage(d1.id, {status: 'accepted', nativeTurnId: 'turn-D1'});
    fLive.store.update(fLive.chat.id, {status: 'running'});
    fLive.tasks.bind(fLive.chat.id, d1.id);
    fLive.tasks.disposition.nativeStarted(fLive.store.get(fLive.chat.id), d1, 'turn-D1');
    fLive.store.patchMessage(d1.id, {status: 'completed', completionPending: false});
    fLive.tasks.disposition.nativeFinished(fLive.chat.id, d1.id, 'turn-D1', 'completed');
    fLive.tasks.finished(fLive.chat.id, d1.id, 'completed');
    fLive.tasks.disposition.final(fLive.chat.id, d1.id, 'turn-D1', {now: t0 + 4_000});

    assert.equal(fLive.store.get(fLive.chat.id).status, 'idle', 'Chat must stay idle so queued D2 runs immediately');
    assert.equal(fLive.store.message(d2.id)?.status, 'queued', 'Finishing D1 must NOT cancel queued D2');

    // Execute D2 second
    const pick2 = nextQueued(fLive.store, fLive.chat.id);
    assert.equal(pick2?.id, d2.id, 'D2 executes second');
    assert.equal(fLive.tasks.disposition.beforeSend(fLive.store.get(fLive.chat.id), d2, t0 + 5_000), true);
    fLive.tasks.disposition.beginSend(fLive.store.get(fLive.chat.id), d2);
    fLive.store.patchMessage(d2.id, {status: 'accepted', nativeTurnId: 'turn-D2'});
    fLive.store.update(fLive.chat.id, {status: 'running'});
    fLive.tasks.bind(fLive.chat.id, d2.id);
    fLive.tasks.disposition.nativeStarted(fLive.store.get(fLive.chat.id), d2, 'turn-D2');
    fLive.store.patchMessage(d2.id, {status: 'completed', completionPending: false});
    fLive.tasks.disposition.nativeFinished(fLive.chat.id, d2.id, 'turn-D2', 'completed');
    fLive.tasks.finished(fLive.chat.id, d2.id, 'completed');
    fLive.tasks.disposition.final(fLive.chat.id, d2.id, 'turn-D2', {now: t0 + 6_000});

    assert.equal(fLive.store.queuedMessages(fLive.chat.id).length, 0);
    assert.equal(fLive.store.message(d1.id)?.status, 'completed');
    assert.equal(fLive.store.message(d1.id)?.nativeTurnId, 'turn-D1');
    assert.equal(fLive.store.message(d2.id)?.status, 'completed');
    assert.equal(fLive.store.message(d2.id)?.nativeTurnId, 'turn-D2');
    assert.equal(fLive.mail.get(fLive.taskId).continuationAuth?.immediateUsed, 2);
  }

  // 2. Explicit absorbsDecisionKey on one of two queued immediate dispatches cancels ONLY that step and preserves the sibling!
  {
    const fAbs = makeChatFixture(t, {now: t0});
    fAbs.tasks.report(fAbs.chat.id, {status: 'continue', summary: 'A', nextStep: 'Step D1'});
    fAbs.store.patchMessage(fAbs.ownerInputId, {status: 'completed', completionPending: false});
    fAbs.tasks.finished(fAbs.chat.id, fAbs.ownerInputId, 'completed');
    fAbs.tasks.disposition.final(fAbs.chat.id, fAbs.ownerInputId, 'turn-A', {now: t0});
    const d1 = fAbs.store.queuedMessages(fAbs.chat.id)[0];

    const hr1 = enqueueHandoverResume({
      store: fAbs.store,
      mail: fAbs.mail,
      chatId: fAbs.chat.id,
      request: {resumeId: 'hr-abs-add', taskId: fAbs.taskId, ownerInputId: fAbs.ownerInputId, text: 'Add D2'},
    });
    assert.equal(hr1.ok, true);
    fAbs.store.patchMessage('hr-abs-add', {status: 'accepted', nativeTurnId: 'turn-H1'});
    fAbs.store.update(fAbs.chat.id, {status: 'running'});
    fAbs.tasks.bind(fAbs.chat.id, 'hr-abs-add');
    fAbs.tasks.report(fAbs.chat.id, {status: 'continue', summary: 'H1', nextStep: 'Step D2'});
    fAbs.store.patchMessage('hr-abs-add', {status: 'completed', completionPending: false});
    fAbs.tasks.finished(fAbs.chat.id, 'hr-abs-add', 'completed');
    fAbs.tasks.disposition.final(fAbs.chat.id, 'hr-abs-add', 'turn-H1', {now: t0 + 1_000});

    const d2 = fAbs.store.queuedMessages(fAbs.chat.id).find((m) => m.id !== d1.id)!;
    assert.ok(d2);
    const hrTake = enqueueHandoverResume({
      store: fAbs.store,
      mail: fAbs.mail,
      chatId: fAbs.chat.id,
      request: {
        resumeId: 'hr-abs-only-d1',
        taskId: fAbs.taskId,
        ownerInputId: fAbs.ownerInputId,
        text: 'Take over D1 explicitly',
        absorbsDecisionKey: d1.taskDispatch!.decisionKey!,
      },
    });
    assert.equal(hrTake.ok, true);
    assert.equal(fAbs.store.message(d1.id)?.status, 'cancelled', 'Absorbed D1 must be cancelled');
    assert.equal(fAbs.store.message(d2.id)?.status, 'queued', 'Non-absorbed sibling D2 must remain queued');
    assert.equal(fAbs.store.inputDispatchAllowed(d2), true);
  }

  // 3. 109-V3-P2-01: 17 and up to 24 concurrent pending scheduled checks survive without truncation;
  //    25th is rejected BEFORE report_task confirmation with HTTP 409 preserving all 24 timers!
  {
    const fSched = makeChatFixture(t, {now: t0});
    fSched.tasks.report(fSched.chat.id, {
      status: 'continue',
      summary: 'Timer #1',
      nextStep: 'Scheduled check #1',
      resumeAfterSeconds: 60,
    });
    fSched.store.patchMessage(fSched.ownerInputId, {status: 'completed', completionPending: false});
    fSched.tasks.finished(fSched.chat.id, fSched.ownerInputId, 'completed');
    fSched.tasks.disposition.final(fSched.chat.id, fSched.ownerInputId, 'turn-S1', {now: t0});

    // Add 23 more concurrent scheduled checks (total = 24 = DEFAULT_MAX_SCHEDULED_CHECKS, 0/24 used)
    for (let i = 2; i <= DEFAULT_MAX_SCHEDULED_CHECKS; i++) {
      const hrId = `hr-sched-${i}`;
      const res = enqueueHandoverResume({
        store: fSched.store,
        mail: fSched.mail,
        chatId: fSched.chat.id,
        request: {resumeId: hrId, taskId: fSched.taskId, ownerInputId: fSched.ownerInputId, text: `Handover #${i}`},
      });
      assert.equal(res.ok, true, `Handover #${i} must enqueue`);
      fSched.store.patchMessage(hrId, {status: 'accepted', nativeTurnId: `turn-S${i}`});
      fSched.store.update(fSched.chat.id, {status: 'running'});
      fSched.tasks.bind(fSched.chat.id, hrId);
      fSched.tasks.report(fSched.chat.id, {
        status: 'continue',
        summary: `Timer #${i}`,
        nextStep: `Scheduled check #${i}`,
        resumeAfterSeconds: 60 + i * 30,
      });
      fSched.store.patchMessage(hrId, {status: 'completed', completionPending: false});
      fSched.tasks.finished(fSched.chat.id, hrId, 'completed');
      fSched.tasks.disposition.final(fSched.chat.id, hrId, `turn-S${i}`, {now: t0 + i * 100});
      if (i === 17) {
        const at17 = allPendingScheduled(fSched.mail.get(fSched.taskId).taskDisposition);
        assert.equal(at17.length, 17, '17th concurrent scheduled check MUST NOT be truncated to 16');
      }
    }

    const all24 = allPendingScheduled(fSched.mail.get(fSched.taskId).taskDisposition);
    assert.equal(all24.length, DEFAULT_MAX_SCHEDULED_CHECKS, 'All 24 concurrent pending scheduled checks must persist');
    const latestTimer = all24[all24.length - 1];
    assert.equal(latestTimer.text, `Scheduled check #${DEFAULT_MAX_SCHEDULED_CHECKS}`);

    // 25th concurrent pending check MUST fail BEFORE report_task confirmation with HTTP 409!
    const hr25 = enqueueHandoverResume({
      store: fSched.store,
      mail: fSched.mail,
      chatId: fSched.chat.id,
      request: {resumeId: 'hr-sched-25', taskId: fSched.taskId, ownerInputId: fSched.ownerInputId, text: 'Handover #25'},
    });
    assert.equal(hr25.ok, true);
    fSched.store.patchMessage('hr-sched-25', {status: 'accepted', nativeTurnId: 'turn-S25'});
    fSched.store.update(fSched.chat.id, {status: 'running'});
    fSched.tasks.bind(fSched.chat.id, 'hr-sched-25');
    assert.throws(
      () =>
        fSched.tasks.report(fSched.chat.id, {
          status: 'continue',
          summary: 'Timer #25 overflow',
          nextStep: 'Should reject 409',
          resumeAfterSeconds: 3000,
        }),
      (err: any) => err?.status === 409 && err?.code === 'SCHEDULED_BUDGET_RESERVED',
      '25th concurrent scheduled check must throw 409 SCHEDULED_BUDGET_RESERVED before confirmation',
    );
    // Finish hr-sched-25 without report_task -> all 24 existing timers MUST remain intact!
    fSched.store.patchMessage('hr-sched-25', {status: 'completed', completionPending: false});
    fSched.tasks.finished(fSched.chat.id, 'hr-sched-25', 'completed');
    fSched.tasks.disposition.final(fSched.chat.id, 'hr-sched-25', 'turn-S25', {now: t0 + 10_000});

    const afterReject = allPendingScheduled(fSched.mail.get(fSched.taskId).taskDisposition);
    assert.equal(afterReject.length, DEFAULT_MAX_SCHEDULED_CHECKS, 'All 24 existing timers must survive rejected 25th');

    // Manual "Check now" on the 24th (highest resumeAt) timer MUST succeed (NOT 409 STALE_SCHEDULE)!
    const run24 = fSched.tasks.disposition.materializeScheduled(fSched.chat.id, {
      expectedTaskId: fSched.taskId,
      expectedDecisionKey: latestTimer.decisionKey,
      forceNow: true,
      now: t0 + 11_000,
    });
    assert.equal(run24.ok, true, `24th timer must materialize cleanly, got ${JSON.stringify(run24)}`);
    assert.equal(allPendingScheduled(fSched.mail.get(fSched.taskId).taskDisposition).length, DEFAULT_MAX_SCHEDULED_CHECKS - 1);
    assert.equal(fSched.mail.get(fSched.taskId).continuationAuth?.scheduledUsed, 1);
  }
});

test('SEQ109-V5-AUDIT (109-V4-P1-01, 109-V4-P1-02 & 109-V4-P2-01): D1 publishes results with own binding despite trailing H/D2; maxDispatches reserves slots for earlier scheduled timers; 409 JSON includes machine code', (t) => {
  const t0 = 1_800_000_000_000;

  // 1. 109-V4-P1-01: Active D1 publishes results (standalone + report_task publishPath) bound to D1/turn-D1
  //    even though settled same-auth handover_resume H and queued sibling D2 appear after D1 in journal.
  {
    const f = makeChatFixture(t, {now: t0});
    f.store.update(f.chat.id, {
      executionBinding: {
        nativeSessionId: 'native-seq109',
        engine: 'codex',
        profile: '.codex-1',
        executionHostId: null,
      },
    });
    f.tasks.report(f.chat.id, {status: 'continue', summary: 'A done', nextStep: 'Check deploy D1'});
    f.store.patchMessage(f.ownerInputId, {status: 'completed', completionPending: false});
    f.tasks.finished(f.chat.id, f.ownerInputId, 'completed');
    f.tasks.disposition.final(f.chat.id, f.ownerInputId, 'turn-A', {now: t0});
    const d1 = f.store.queuedMessages(f.chat.id)[0];
    assert.ok(d1);

    // Independent handover H runs & adds sibling D2 after D1 in messages table
    const hr = enqueueHandoverResume({
      store: f.store,
      mail: f.mail,
      chatId: f.chat.id,
      request: {resumeId: 'hr-pub-v5-1', taskId: f.taskId, ownerInputId: f.ownerInputId, text: 'Also check web'},
    });
    assert.equal(hr.ok, true);
    f.store.patchMessage('hr-pub-v5-1', {status: 'accepted', nativeTurnId: 'turn-H'});
    f.store.update(f.chat.id, {status: 'running'});
    f.tasks.bind(f.chat.id, 'hr-pub-v5-1');
    f.tasks.report(f.chat.id, {status: 'continue', summary: 'H queued D2', nextStep: 'Check web D2'});
    f.store.reply(f.chat.id, 'reply-hr-pub-1', 'Handover ok');
    f.store.patchMessage('hr-pub-v5-1', {status: 'completed', completionPending: false});
    f.tasks.finished(f.chat.id, 'hr-pub-v5-1', 'completed');
    f.tasks.disposition.final(f.chat.id, 'hr-pub-v5-1', 'turn-H', {now: t0 + 1_000});

    const d2 = f.store.queuedMessages(f.chat.id).find((m) => m.id !== d1.id)!;
    assert.ok(d2);

    // D1 starts running with confirmed native ACK
    f.tasks.disposition.beginSend(f.store.get(f.chat.id), d1);
    f.store.patchMessage(d1.id, {status: 'accepted', nativeTurnId: 'turn-D1'});
    f.tasks.bind(f.chat.id, d1.id);
    f.tasks.disposition.nativeStarted(f.store.get(f.chat.id), d1, 'turn-D1');
    f.store.update(f.chat.id, {
      status: 'running',
      currentExecution: {
        version: 1,
        conversationId: f.chat.id,
        inputId: d1.id,
        nativeSessionId: 'native-seq109',
        turnId: 'turn-D1',
        phase: 'running',
        startedAt: new Date(t0 + 2_000).toISOString(),
        startStatus: 'known',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });

    // Both standalone publish_result AND second publish (report_task publishPath) MUST succeed bound to D1!
    const snap1 = captureResultPublication(f.store, f.chat.id, f.mail.get(f.taskId));
    assert.equal(snap1.publicationBinding?.inputId, d1.id);
    assert.equal(snap1.publicationBinding?.turnId, 'turn-D1');
    const pub1 = commitResultPublication(
      f.store,
      f.chat.id,
      snap1,
      {id: 'att-d1-1', name: 'd1-report.txt', mime: 'text/plain', size: 12, path: 'd1-report.txt', sha256: 'a'.repeat(64), createdAt: new Date(t0).toISOString()},
      () => ({ownerTask: f.mail.get(f.taskId)}),
    );
    assert.equal(pub1.publicationBinding?.inputId, d1.id);
    assert.equal(pub1.publicationBinding?.turnId, 'turn-D1');

    const snap2 = captureResultPublication(f.store, f.chat.id, f.mail.get(f.taskId));
    const pub2 = commitResultPublication(
      f.store,
      f.chat.id,
      snap2,
      {id: 'att-d1-2', name: 'd1-extra.txt', mime: 'text/plain', size: 12, path: 'd1-extra.txt', sha256: 'b'.repeat(64), createdAt: new Date(t0).toISOString()},
      () => ({ownerTask: f.mail.get(f.taskId)}),
    );
    assert.equal(pub2.publicationBinding?.inputId, d1.id);

    // Negative control A: unconfirmed handover (completionPending: true) MUST reject 409 [RESULT_BINDING]!
    f.store.patchMessage('hr-pub-v5-1', {completionPending: true});
    assert.throws(
      () => captureResultPublication(f.store, f.chat.id, f.mail.get(f.taskId)),
      (err: any) => err?.status === 409 && String(err?.message).includes('[RESULT_BINDING]'),
    );
    f.store.patchMessage('hr-pub-v5-1', {completionPending: false});

    // Negative control B: unknown dispatch state MUST reject 409 [RESULT_BINDING]!
    const wUnk = f.mail.get(f.taskId);
    const savedDisp = structuredClone(wUnk.taskDisposition);
    wUnk.taskDisposition = {...wUnk.taskDisposition!, dispatch: {...wUnk.taskDisposition!.dispatch!, state: 'unknown'}};
    f.mail.save(wUnk);
    assert.throws(
      () => captureResultPublication(f.store, f.chat.id, f.mail.get(f.taskId)),
      (err: any) => err?.status === 409 && String(err?.message).includes('[RESULT_BINDING]'),
    );
    const wRestored = f.mail.get(f.taskId);
    wRestored.taskDisposition = savedDisp;
    f.mail.save(wRestored);

    // Negative control C: new direct owner input B after D2 MUST reject 409 [RESULT_BINDING]!
    const newOwnerId = 'owner-new-' + randomUUID();
    f.store.enqueue(f.chat.id, newOwnerId, 'New owner assignment', []);
    assert.throws(
      () => captureResultPublication(f.store, f.chat.id, f.mail.get(f.taskId)),
      (err: any) => err?.status === 409 && String(err?.message).includes('[RESULT_BINDING]'),
    );
  }

  // 2. 109-V4-P1-02: Tree maxDispatches reserves slots for earlier pending scheduled timers!
  // (a) maxDispatches=1 + 1 timer S1 -> independent handover immediate step rejected 409 SCHEDULED_BUDGET_RESERVED; S1 runs!
  {
    const f1 = makeChatFixture(t, {now: t0});
    f1.tasks.update(f1.chat.id, {limits: {maxDispatches: 1}}, true);
    f1.tasks.report(f1.chat.id, {status: 'continue', summary: 'Wait 30s', nextStep: 'Timer S1', resumeAfterSeconds: 30});
    f1.store.patchMessage(f1.ownerInputId, {status: 'completed', completionPending: false});
    f1.tasks.finished(f1.chat.id, f1.ownerInputId, 'completed');
    f1.tasks.disposition.final(f1.chat.id, f1.ownerInputId, 'turn-A', {now: t0});
    const s1 = f1.mail.get(f1.taskId).taskDisposition?.scheduled!;
    assert.ok(s1);

    const hr = enqueueHandoverResume({
      store: f1.store,
      mail: f1.mail,
      chatId: f1.chat.id,
      request: {resumeId: 'hr-cap-1-ind', taskId: f1.taskId, ownerInputId: f1.ownerInputId, text: 'Save S1 and check service'},
    });
    assert.equal(hr.ok, true);
    f1.store.patchMessage('hr-cap-1-ind', {status: 'accepted', nativeTurnId: 'turn-H'});
    f1.store.update(f1.chat.id, {status: 'running'});
    f1.tasks.bind(f1.chat.id, 'hr-cap-1-ind');
    assert.throws(
      () => f1.tasks.report(f1.chat.id, {status: 'continue', summary: 'Extra', nextStep: 'Steal slot'}),
      (err: any) => err?.status === 409 && err?.code === 'SCHEDULED_BUDGET_RESERVED',
      'Immediate handover step must be rejected 409 SCHEDULED_BUDGET_RESERVED when maxDispatches=1 is reserved by S1',
    );
    f1.store.patchMessage('hr-cap-1-ind', {status: 'completed', completionPending: false});
    f1.tasks.finished(f1.chat.id, 'hr-cap-1-ind', 'completed');
    f1.tasks.disposition.final(f1.chat.id, 'hr-cap-1-ind', 'turn-H', {now: t0 + 5_000});

    assert.equal(f1.mail.get(f1.taskId).taskDisposition?.scheduled?.decisionKey, s1.decisionKey, 'S1 preserved');
    assert.deepEqual(f1.tasks.disposition.tick(t0 + 31_000), [f1.chat.id]);
    assert.equal(f1.store.queuedMessages(f1.chat.id)[0]?.text, 'Timer S1');
    assert.equal(f1.mail.get(f1.taskId).continuationAuth?.scheduledUsed, 1);
    assert.equal(f1.mail.get(f1.taskId).continuationAuth?.immediateUsed, 0);
  }

  // (b) maxDispatches=1 + 1 timer S1 + handover WITH explicit absorbsDecisionKey=S1 -> allowed, replacement executes once!
  {
    const f1a = makeChatFixture(t, {now: t0});
    f1a.tasks.update(f1a.chat.id, {limits: {maxDispatches: 1}}, true);
    f1a.tasks.report(f1a.chat.id, {status: 'continue', summary: 'Wait 30s', nextStep: 'Timer S1', resumeAfterSeconds: 30});
    f1a.store.patchMessage(f1a.ownerInputId, {status: 'completed', completionPending: false});
    f1a.tasks.finished(f1a.chat.id, f1a.ownerInputId, 'completed');
    f1a.tasks.disposition.final(f1a.chat.id, f1a.ownerInputId, 'turn-A', {now: t0});
    const s1 = f1a.mail.get(f1a.taskId).taskDisposition?.scheduled!;

    const hrAbs = enqueueHandoverResume({
      store: f1a.store,
      mail: f1a.mail,
      chatId: f1a.chat.id,
      request: {
        resumeId: 'hr-cap-1-abs',
        taskId: f1a.taskId,
        ownerInputId: f1a.ownerInputId,
        text: 'Take over S1',
        absorbsDecisionKey: s1.decisionKey,
      },
    });
    assert.equal(hrAbs.ok, true);
    f1a.store.patchMessage('hr-cap-1-abs', {status: 'accepted', nativeTurnId: 'turn-H'});
    f1a.store.update(f1a.chat.id, {status: 'running'});
    f1a.tasks.bind(f1a.chat.id, 'hr-cap-1-abs');
    f1a.tasks.report(f1a.chat.id, {status: 'continue', summary: 'Replacement', nextStep: 'Immediate replacement'});
    f1a.store.patchMessage('hr-cap-1-abs', {status: 'completed', completionPending: false});
    f1a.tasks.finished(f1a.chat.id, 'hr-cap-1-abs', 'completed');
    f1a.tasks.disposition.final(f1a.chat.id, 'hr-cap-1-abs', 'turn-H', {now: t0 + 5_000});
    assert.equal(f1a.store.queuedMessages(f1a.chat.id).length, 1);
    assert.equal(f1a.store.queuedMessages(f1a.chat.id)[0].text, 'Immediate replacement');
    assert.equal(f1a.mail.get(f1a.taskId).taskDisposition?.scheduled, undefined);
  }

  // (c) maxDispatches=2 + 2 timers S1(30s), S2(45s) -> independent handover immediate step rejected 409; BOTH S1 and S2 run!
  //     And absorbing ONLY S2 frees 1 slot so immediate step + S1 BOTH run!
  {
    const f2 = makeChatFixture(t, {now: t0});
    f2.tasks.update(f2.chat.id, {limits: {maxDispatches: 2}}, true);
    f2.tasks.report(f2.chat.id, {status: 'continue', summary: 'W1', nextStep: 'Timer S1', resumeAfterSeconds: 30});
    f2.store.patchMessage(f2.ownerInputId, {status: 'completed', completionPending: false});
    f2.tasks.finished(f2.chat.id, f2.ownerInputId, 'completed');
    f2.tasks.disposition.final(f2.chat.id, f2.ownerInputId, 'turn-A', {now: t0});

    enqueueHandoverResume({
      store: f2.store,
      mail: f2.mail,
      chatId: f2.chat.id,
      request: {resumeId: 'hr-cap-2-add', taskId: f2.taskId, ownerInputId: f2.ownerInputId, text: 'Add S2'},
    });
    f2.store.patchMessage('hr-cap-2-add', {status: 'accepted', nativeTurnId: 'turn-H1'});
    f2.store.update(f2.chat.id, {status: 'running'});
    f2.tasks.bind(f2.chat.id, 'hr-cap-2-add');
    f2.tasks.report(f2.chat.id, {status: 'continue', summary: 'W2', nextStep: 'Timer S2', resumeAfterSeconds: 45});
    f2.store.patchMessage('hr-cap-2-add', {status: 'completed', completionPending: false});
    f2.tasks.finished(f2.chat.id, 'hr-cap-2-add', 'completed');
    f2.tasks.disposition.final(f2.chat.id, 'hr-cap-2-add', 'turn-H1', {now: t0 + 1_000});
    assert.equal(allPendingScheduled(f2.mail.get(f2.taskId).taskDisposition).length, 2);

    // 3rd independent immediate step MUST reject 409 SCHEDULED_BUDGET_RESERVED!
    enqueueHandoverResume({
      store: f2.store,
      mail: f2.mail,
      chatId: f2.chat.id,
      request: {resumeId: 'hr-cap-2-over', taskId: f2.taskId, ownerInputId: f2.ownerInputId, text: 'Over budget'},
    });
    f2.store.patchMessage('hr-cap-2-over', {status: 'accepted', nativeTurnId: 'turn-H2'});
    f2.store.update(f2.chat.id, {status: 'running'});
    f2.tasks.bind(f2.chat.id, 'hr-cap-2-over');
    assert.throws(
      () => f2.tasks.report(f2.chat.id, {status: 'continue', summary: 'Too many', nextStep: 'Steal S2 slot'}),
      (err: any) => err?.status === 409 && err?.code === 'SCHEDULED_BUDGET_RESERVED',
    );
    f2.store.patchMessage('hr-cap-2-over', {status: 'completed', completionPending: false});
    f2.tasks.finished(f2.chat.id, 'hr-cap-2-over', 'completed');
    f2.tasks.disposition.final(f2.chat.id, 'hr-cap-2-over', 'turn-H2', {now: t0 + 2_000});
    assert.equal(allPendingScheduled(f2.mail.get(f2.taskId).taskDisposition).length, 2);

    // Both S1 (at +30s) and S2 (at +46s) execute cleanly!
    assert.deepEqual(f2.tasks.disposition.tick(t0 + 31_000), [f2.chat.id]);
    const m1 = f2.store.queuedMessages(f2.chat.id)[0];
    assert.equal(m1.text, 'Timer S1');
    f2.store.patchMessage(m1.id, {status: 'completed', completionPending: false});
    f2.tasks.bind(f2.chat.id, m1.id);
    f2.tasks.disposition.final(f2.chat.id, m1.id, 'turn-S1', {now: t0 + 32_000});

    assert.deepEqual(f2.tasks.disposition.tick(t0 + 47_000), [f2.chat.id]);
    const m2 = f2.store.queuedMessages(f2.chat.id)[0];
    assert.equal(m2.text, 'Timer S2');
    assert.equal(f2.mail.get(f2.taskId).continuationAuth?.scheduledUsed, 2);
  }
});

test('SEQ109-V6-AUDIT (109-V5-P1-01 & 109-V5-P1-02): confirmed steer on D1 allows result publication with D2 cancelled while keeping Stop/new-input/unfinished-H/unknown rejected; out-of-deadline handover request preserves earlier valid timer S1', (t) => {
  const t0 = 1_800_000_000_000;

  // 1. 109-V5-P1-01: Test both steer confirmation states ('steered' and 'steered_completed')
  for (const steerStatus of ['steered', 'steered_completed'] as const) {
    const f = makeChatFixture(t, {now: t0});
    f.store.update(f.chat.id, {
      executionBinding: {
        nativeSessionId: 'native-seq109',
        engine: 'codex',
        profile: '.codex-1',
        executionHostId: null,
      },
    });
    f.tasks.report(f.chat.id, {status: 'continue', summary: 'A done', nextStep: 'Check deploy D1'});
    f.store.patchMessage(f.ownerInputId, {status: 'completed', completionPending: false});
    f.tasks.finished(f.chat.id, f.ownerInputId, 'completed');
    f.tasks.disposition.final(f.chat.id, f.ownerInputId, 'turn-A', {now: t0});
    const d1 = f.store.queuedMessages(f.chat.id)[0];

    const hr = enqueueHandoverResume({
      store: f.store,
      mail: f.mail,
      chatId: f.chat.id,
      request: {resumeId: `hr-steer-pub-${steerStatus}`, taskId: f.taskId, ownerInputId: f.ownerInputId, text: 'Also check web'},
    });
    assert.equal(hr.ok, true);
    f.store.patchMessage(`hr-steer-pub-${steerStatus}`, {status: 'accepted', nativeTurnId: 'turn-H'});
    f.store.update(f.chat.id, {status: 'running'});
    f.tasks.bind(f.chat.id, `hr-steer-pub-${steerStatus}`);
    f.tasks.report(f.chat.id, {status: 'continue', summary: 'H queued D2', nextStep: 'Check web D2'});
    f.store.patchMessage(`hr-steer-pub-${steerStatus}`, {status: 'completed', completionPending: false});
    f.tasks.finished(f.chat.id, `hr-steer-pub-${steerStatus}`, 'completed');
    f.tasks.disposition.final(f.chat.id, `hr-steer-pub-${steerStatus}`, 'turn-H', {now: t0 + 1_000});
    const d2 = f.store.queuedMessages(f.chat.id).find((m) => m.id !== d1.id)!;
    assert.ok(d2);

    // D1 starts running
    f.tasks.disposition.beginSend(f.store.get(f.chat.id), d1);
    f.store.patchMessage(d1.id, {status: 'accepted', nativeTurnId: 'turn-D1'});
    f.tasks.bind(f.chat.id, d1.id);
    f.tasks.disposition.nativeStarted(f.store.get(f.chat.id), d1, 'turn-D1');
    f.store.update(f.chat.id, {
      status: 'running',
      currentExecution: {
        version: 1,
        conversationId: f.chat.id,
        inputId: d1.id,
        nativeSessionId: 'native-seq109',
        turnId: 'turn-D1',
        phase: 'running',
        startedAt: new Date(t0 + 2_000).toISOString(),
        startStatus: 'known',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });

    // Owner confirms steer on active D1 -> revokes future continuations (reason='steer', rev 1->2) and cancels D2!
    const steerId = 'steer-d1-' + randomUUID();
    f.store.enqueue(f.chat.id, steerId, 'Attach the final file in this turn and finish the task', [], {deliveryMode: 'immediate'});
    f.store.patchMessage(steerId, {status: steerStatus, nativeTurnId: 'turn-D1', taskId: f.taskId});
    f.tasks.disposition.revokeContinuation(f.chat.id, 'steer', {now: t0 + 2_500});

    assert.equal(f.store.message(d2.id)?.status, 'cancelled', 'D2 must remain cancelled after steer on D1');
    assert.equal(f.mail.get(f.taskId).continuationAuth?.revokedReason, 'steer');

    // Both standalone publish_result AND report_task(completed, publishPath) MUST succeed bound to D1/turn-D1!
    const snap1 = captureResultPublication(f.store, f.chat.id, f.mail.get(f.taskId));
    assert.equal(snap1.publicationBinding?.inputId, d1.id);
    assert.equal(snap1.publicationBinding?.turnId, 'turn-D1');
    const pub1 = commitResultPublication(
      f.store,
      f.chat.id,
      snap1,
      {id: `att-steer-1-${steerStatus}`, name: 'd1-a.txt', mime: 'text/plain', size: 10, path: 'd1-a.txt', sha256: 'c'.repeat(64), createdAt: new Date(t0).toISOString()},
      () => ({ownerTask: f.mail.get(f.taskId)}),
    );
    assert.equal(pub1.publicationBinding?.inputId, d1.id);

    const snap2 = captureResultPublication(f.store, f.chat.id, f.mail.get(f.taskId));
    const pub2 = commitResultPublication(
      f.store,
      f.chat.id,
      snap2,
      {id: `att-steer-2-${steerStatus}`, name: 'd1-b.txt', mime: 'text/plain', size: 10, path: 'd1-b.txt', sha256: 'd'.repeat(64), createdAt: new Date(t0).toISOString()},
      () => ({ownerTask: f.mail.get(f.taskId)}),
    );
    assert.equal(pub2.publicationBinding?.inputId, d1.id);

    // Negative control 1: Stop flag rejects 409 [RESULT_BINDING]
    assert.throws(
      () => captureResultPublication(f.store, f.chat.id, f.mail.get(f.taskId), undefined, {stopped: true}),
      (err: any) => err?.status === 409 && String(err?.message).includes('[RESULT_BINDING]'),
    );

    // Negative control 2: Unfinished H rejects 409 [RESULT_BINDING]
    f.store.patchMessage(`hr-steer-pub-${steerStatus}`, {completionPending: true});
    assert.throws(
      () => captureResultPublication(f.store, f.chat.id, f.mail.get(f.taskId)),
      (err: any) => err?.status === 409 && String(err?.message).includes('[RESULT_BINDING]'),
    );
    f.store.patchMessage(`hr-steer-pub-${steerStatus}`, {completionPending: false});

    // Negative control 3: Stop revocation upgrading 'steer' -> 'stop' permanently blocks publication even without stopped flag!
    f.tasks.disposition.revokeContinuation(f.chat.id, 'stop', {now: t0 + 3_000});
    assert.equal(f.mail.get(f.taskId).continuationAuth?.revokedReason, 'stop');
    assert.throws(
      () => captureResultPublication(f.store, f.chat.id, f.mail.get(f.taskId)),
      (err: any) => err?.status === 409 && String(err?.message).includes('[RESULT_BINDING]'),
    );
  }

  // 2. 109-V5-P1-02: Task with 90s remaining before 6h deadline accepts S1 (+30s);
  //    independent handover requesting +120s MUST NOT delete S1 (both at report() and final() layers)!
  {
    const nowReal = Date.now();
    const authStart = nowReal - (DEFAULT_MAX_CONTINUATION_DURATION_MS - 90_000); // 90s left until deadlineAt!
    const f = makeChatFixture(t, {now: authStart});
    const auth0 = f.mail.get(f.taskId).continuationAuth!;
    assert.ok(auth0.deadlineAt - nowReal >= 85_000 && auth0.deadlineAt - nowReal <= 91_000);

    // Turn A schedules S1 at +30s (within remaining 90s)
    f.tasks.report(f.chat.id, {status: 'continue', summary: 'Wait 30s', nextStep: 'Check S1 in 30s', resumeAfterSeconds: 30});
    f.store.patchMessage(f.ownerInputId, {status: 'completed', completionPending: false});
    f.tasks.finished(f.chat.id, f.ownerInputId, 'completed');
    f.tasks.disposition.final(f.chat.id, f.ownerInputId, 'turn-A', {now: nowReal});
    const s1 = f.mail.get(f.taskId).taskDisposition?.scheduled!;
    assert.ok(s1);
    assert.equal(s1.resumeAt, nowReal + 30_000);

    // Layer 1: Independent handover requesting +120s (> 90s left) rejects 409 SCHEDULED_BEYOND_DEADLINE before confirmation!
    const hr1 = enqueueHandoverResume({
      store: f.store,
      mail: f.mail,
      chatId: f.chat.id,
      request: {resumeId: 'hr-deadline-v6-1', taskId: f.taskId, ownerInputId: f.ownerInputId, text: 'Over deadline check'},
    });
    assert.equal(hr1.ok, true);
    f.store.patchMessage('hr-deadline-v6-1', {status: 'accepted', nativeTurnId: 'turn-H1'});
    f.store.update(f.chat.id, {status: 'running'});
    f.tasks.bind(f.chat.id, 'hr-deadline-v6-1');
    assert.throws(
      () => f.tasks.report(f.chat.id, {status: 'continue', summary: 'Too late', nextStep: 'Check in 120s', resumeAfterSeconds: 120}),
      (err: any) => err?.status === 409 && err?.code === 'SCHEDULED_BEYOND_DEADLINE',
      'Out-of-deadline second check must throw 409 SCHEDULED_BEYOND_DEADLINE before confirmation',
    );
    f.store.patchMessage('hr-deadline-v6-1', {status: 'completed', completionPending: false});
    f.tasks.finished(f.chat.id, 'hr-deadline-v6-1', 'completed');
    f.tasks.disposition.final(f.chat.id, 'hr-deadline-v6-1', 'turn-H1', {now: nowReal + 1_000});

    // S1 MUST be intact with exact original decisionKey, resumeAt, text, and 0 budget used!
    const afterL1 = f.mail.get(f.taskId).taskDisposition?.scheduled!;
    assert.deepEqual(afterL1, s1);

    // Layer 2 (defense-in-depth): Even if a report_task(+60s) succeeded at nowReal (when 90s remained),
    // and final() runs 40s later (when only 50s remain so +60s now exceeds deadlineAt), S1 MUST STILL be preserved!
    const hr2 = enqueueHandoverResume({
      store: f.store,
      mail: f.mail,
      chatId: f.chat.id,
      request: {resumeId: 'hr-deadline-v6-2', taskId: f.taskId, ownerInputId: f.ownerInputId, text: 'Borderline deadline check'},
    });
    assert.equal(hr2.ok, true);
    f.store.patchMessage('hr-deadline-v6-2', {status: 'accepted', nativeTurnId: 'turn-H2'});
    f.store.update(f.chat.id, {status: 'running'});
    f.tasks.bind(f.chat.id, 'hr-deadline-v6-2');
    f.tasks.report(f.chat.id, {status: 'continue', summary: 'Borderline 60s', nextStep: 'Check in 60s', resumeAfterSeconds: 60});
    f.store.patchMessage('hr-deadline-v6-2', {status: 'completed', completionPending: false});
    f.tasks.finished(f.chat.id, 'hr-deadline-v6-2', 'completed');
    // Simulate clock advancing by 40s before final() -> nowReal + 40s + 60s = nowReal + 100s > deadlineAt (nowReal + 90s)!
    // S1 (at nowReal + 30s) is STILL <= deadlineAt and MUST survive!
    f.tasks.disposition.final(f.chat.id, 'hr-deadline-v6-2', 'turn-H2', {now: nowReal + 40_000});

    const afterL2 = f.mail.get(f.taskId).taskDisposition?.scheduled!;
    assert.deepEqual(afterL2, s1, 'final() holding an out-of-deadline second request MUST preserve S1 verbatim');
    assert.equal(f.store.get(f.chat.id).status, 'idle');

    // At nowReal + 41s (still 49s before deadlineAt), S1 fires ONCE and repeat key returns duplicate:true!
    assert.deepEqual(f.tasks.disposition.tick(nowReal + 41_000), [f.chat.id]);
    assert.equal(f.store.queuedMessages(f.chat.id)[0]?.id, s1.id);
    assert.equal(f.store.queuedMessages(f.chat.id)[0]?.text, 'Check S1 in 30s');
    assert.equal(f.mail.get(f.taskId).continuationAuth?.scheduledUsed, 1);
    const dup = f.tasks.disposition.materializeScheduled(f.chat.id, {
      expectedTaskId: f.taskId,
      expectedDecisionKey: s1.decisionKey,
      forceNow: true,
      now: nowReal + 41_500,
    });
    assert.equal(dup.ok, true);
    if (dup.ok) assert.equal(dup.duplicate, true);
  }

  // Control: when NO earlier pending checks remain, out-of-deadline request transitions cleanly to paused_limit
  {
    const nowReal = Date.now();
    const authStart = nowReal - (DEFAULT_MAX_CONTINUATION_DURATION_MS - 90_000);
    const fCtrl = makeChatFixture(t, {now: authStart});
    fCtrl.tasks.report(fCtrl.chat.id, {status: 'continue', summary: 'Over 90s', nextStep: 'Check in 120s', resumeAfterSeconds: 120});
    fCtrl.store.patchMessage(fCtrl.ownerInputId, {status: 'completed', completionPending: false});
    fCtrl.tasks.finished(fCtrl.chat.id, fCtrl.ownerInputId, 'completed');
    fCtrl.tasks.disposition.final(fCtrl.chat.id, fCtrl.ownerInputId, 'turn-A', {now: nowReal});
    assert.equal(fCtrl.mail.get(fCtrl.taskId).taskDisposition?.outcome?.kind, 'paused_limit');
    assert.equal(fCtrl.mail.get(fCtrl.taskId).taskDisposition?.outcome?.limitKind, 'deadline');
    assert.equal(fCtrl.mail.get(fCtrl.taskId).taskDisposition?.scheduled, undefined);
  }

  // 3. 109-V6-P1-01: Project Stop blocks BOTH capture and commit of result publication from ordinary active D1
  //    (WITHOUT any handover H/D2 in history) identically to D1 with H/D2, while control without Stop still succeeds!
  for (const withHandover of [false, true]) {
    const fStop = makeChatFixture(t, {now: t0});
    fStop.store.update(fStop.chat.id, {
      executionBinding: {
        nativeSessionId: 'native-seq109',
        engine: 'codex',
        profile: '.codex-1',
        executionHostId: null,
      },
    });
    fStop.tasks.report(fStop.chat.id, {status: 'continue', summary: 'A done', nextStep: 'Check deploy D1'});
    fStop.store.patchMessage(fStop.ownerInputId, {status: 'completed', completionPending: false});
    fStop.tasks.finished(fStop.chat.id, fStop.ownerInputId, 'completed');
    fStop.tasks.disposition.final(fStop.chat.id, fStop.ownerInputId, 'turn-A', {now: t0});
    const d1 = fStop.store.queuedMessages(fStop.chat.id)[0];

    if (withHandover) {
      enqueueHandoverResume({
        store: fStop.store,
        mail: fStop.mail,
        chatId: fStop.chat.id,
        request: {resumeId: 'hr-v6-p101', taskId: fStop.taskId, ownerInputId: fStop.ownerInputId, text: 'Add D2'},
      });
      fStop.store.patchMessage('hr-v6-p101', {status: 'accepted', nativeTurnId: 'turn-H'});
      fStop.store.update(fStop.chat.id, {status: 'running'});
      fStop.tasks.bind(fStop.chat.id, 'hr-v6-p101');
      fStop.tasks.report(fStop.chat.id, {status: 'continue', summary: 'H', nextStep: 'D2'});
      fStop.store.patchMessage('hr-v6-p101', {status: 'completed', completionPending: false});
      fStop.tasks.finished(fStop.chat.id, 'hr-v6-p101', 'completed');
      fStop.tasks.disposition.final(fStop.chat.id, 'hr-v6-p101', 'turn-H', {now: t0 + 500});
    }

    fStop.tasks.disposition.beginSend(fStop.store.get(fStop.chat.id), d1);
    fStop.store.patchMessage(d1.id, {status: 'accepted', nativeTurnId: 'turn-D1'});
    fStop.tasks.bind(fStop.chat.id, d1.id);
    fStop.tasks.disposition.nativeStarted(fStop.store.get(fStop.chat.id), d1, 'turn-D1');
    fStop.store.update(fStop.chat.id, {
      status: 'running',
      currentExecution: {
        version: 1,
        conversationId: fStop.chat.id,
        inputId: d1.id,
        nativeSessionId: 'native-seq109',
        turnId: 'turn-D1',
        phase: 'running',
        startedAt: new Date(t0 + 1_000).toISOString(),
        startStatus: 'known',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });
    const steerId = 'steer-v6-stop-' + randomUUID();
    fStop.store.enqueue(fStop.chat.id, steerId, 'Attach file', [], {deliveryMode: 'immediate'});
    fStop.store.patchMessage(steerId, {status: 'steered', nativeTurnId: 'turn-D1', taskId: fStop.taskId});
    fStop.tasks.disposition.revokeContinuation(fStop.chat.id, 'steer', {now: t0 + 1_200});

    // Before project Stop -> capture succeeds!
    const snapBeforeStop = captureResultPublication(fStop.store, fStop.chat.id, fStop.mail.get(fStop.taskId));
    assert.equal(snapBeforeStop.publicationBinding?.inputId, d1.id);

    // Apply project Stop (revokedReason='project_stop', stopped=true) -> BOTH capture AND commit MUST reject 409 [RESULT_BINDING]!
    fStop.tasks.disposition.revokeContinuation(fStop.chat.id, 'project_stop', {now: t0 + 1_500});
    assert.equal(fStop.mail.get(fStop.taskId).continuationAuth?.revokedReason, 'project_stop');
    assert.throws(
      () => captureResultPublication(fStop.store, fStop.chat.id, fStop.mail.get(fStop.taskId), undefined, {stopped: true}),
      (err: any) => err?.status === 409 && String(err?.message).includes('[RESULT_BINDING]'),
      `Capture must reject 409 under project_stop (withHandover=${withHandover})`,
    );
    assert.throws(
      () => captureResultPublication(fStop.store, fStop.chat.id, fStop.mail.get(fStop.taskId)),
      (err: any) => err?.status === 409 && String(err?.message).includes('[RESULT_BINDING]'),
      `Capture must reject 409 from revokedReason=project_stop alone (withHandover=${withHandover})`,
    );
    assert.throws(
      () =>
        commitResultPublication(
          fStop.store,
          fStop.chat.id,
          snapBeforeStop,
          {id: `att-blocked-${withHandover}`, name: 'blocked.txt', mime: 'text/plain', size: 8, path: 'blocked.txt', sha256: 'e'.repeat(64), createdAt: new Date(t0).toISOString()},
          () => ({ownerTask: fStop.mail.get(fStop.taskId)}),
          {stopped: () => true},
        ),
      (err: any) => err?.status === 409 && String(err?.message).includes('[RESULT_BINDING]'),
      `Commit stage must also reject 409 if project_stop arrived during upload (withHandover=${withHandover})`,
    );
  }
});

test('SEQ109-V8-AUDIT (109-V7-P1-01): rejected result publication mid-read or at commit leaves 0 attachments, 0 history artifacts, 0 temp files, and purges unreferenced content.sqlite objects/chunks while preserving deduplicated existing references', async (t) => {
  const prevSqliteWrite = process.env.COHAVERO_SQLITE_STORAGE_WRITE;
  process.env.COHAVERO_SQLITE_STORAGE_WRITE = '1';
  t.after(() => {
    if (prevSqliteWrite === undefined) delete process.env.COHAVERO_SQLITE_STORAGE_WRITE;
    else process.env.COHAVERO_SQLITE_STORAGE_WRITE = prevSqliteWrite;
  });

  const root = mkTemp('cohavero-seq109-v8-');
  t.after(() => {
    try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const dbPath = path.join(root, 'data', 'workspace.sqlite');
  const contentDb = path.join(root, 'data', 'content.sqlite');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  fs.mkdirSync(workDir, {recursive: true});

  const store = new Store(dbPath);
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const t0 = Date.now();
  const chat = store.create({
    id: randomUUID(),
    title: 'V8-Atomic-Pub',
    project: 'proj-v8',
    cwd: root,
    engine: 'codex',
    profile: '.codex-1',
    model: 'gpt-5.4',
    effort: 'medium',
    nativeId: 'nat-v8',
    status: 'running',
    executionBinding: {nativeSessionId: 'nat-v8', engine: 'codex', profile: '.codex-1', executionHostId: null},
  });
  const ownerId = 'owner-v8-' + randomUUID();
  store.enqueue(chat.id, ownerId, 'Publish file', []);
  store.patchMessage(ownerId, {status: 'accepted', nativeTurnId: 'turn-v8', continuationMode: 'continue'});
  const w = tasks.bind(chat.id, ownerId, {continuationMode: 'continue', now: t0})!;
  store.update(chat.id, {
    status: 'running',
    currentExecution: {
      version: 1,
      conversationId: chat.id,
      inputId: ownerId,
      nativeSessionId: 'nat-v8',
      turnId: 'turn-v8',
      phase: 'running',
      startedAt: new Date(t0).toISOString(),
      startStatus: 'known',
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });

  const countAttachments = () => Number((store.db.prepare('SELECT COUNT(*) AS n FROM attachments').get() as any).n);
  const countArtifacts = () => Number((store.db.prepare("SELECT COUNT(*) AS n FROM history_artifacts WHERE kind='attachment'").get() as any).n);
  const isReferenced = (objectId: string) => {
    for (const r of enumerateStorageReferences(store.db)) {
      if (r.ref.version === 4 && r.ref.objectId === objectId) return true;
    }
    return false;
  };

  // 1. Stop arrives mid-stream while reading 1 MiB file -> aborts BEFORE opening content.sqlite; 0 rows, 0 files!
  {
    let stopped = false;
    const before = captureResultPublication(store, chat.id, mail.get(w.id), undefined, {stopped: false});
    const validate = () => {
      const cur = captureResultPublication(store, chat.id, mail.get(w.id), undefined, {stopped});
      if (JSON.stringify(cur) !== JSON.stringify(before)) throw Object.assign(Error('[RESULT_BINDING] changed'), {status: 409});
    };
    async function* slowChunks() {
      for (let i = 0; i < 16; i++) {
        if (i === 5) stopped = true;
        yield Buffer.alloc(65536, i + 1);
      }
    }
    await assert.rejects(
      receiveAttachment(store, workDir, 'mid-abort.bin', 'application/octet-stream', 10 * 1024 * 1024, slowChunks(), undefined, contentDb, {
        validate,
        isContentObjectReferenced: isReferenced,
        commit: (att, bind) =>
          commitResultPublication(store, chat.id, before, att, () => ({ownerTask: mail.get(w.id)}), {
            stopped: () => stopped,
            registerAttachment: () => {
              bind();
              store.addAttachment(att);
            },
          }),
      }),
      (err: any) => err?.status === 409 && String(err?.message).includes('[RESULT_BINDING]'),
    );
    assert.equal(countAttachments(), 0, 'Mid-read Stop must leave 0 attachments');
    assert.equal(countArtifacts(), 0, 'Mid-read Stop must leave 0 attachment history_artifacts');
    assert.equal(fs.readdirSync(path.join(workDir, 'attachments')).length, 0, 'No staging dirs left');
    if (fs.existsSync(contentDb)) {
      const cs1 = new ContentStore(contentDb);
      try {
        assert.equal((cs1.db.prepare('SELECT COUNT(*) AS n FROM content_objects').get() as any).n, 0, 'Mid-read Stop wrote 0 content_objects');
        assert.equal((cs1.db.prepare('SELECT COUNT(*) AS n FROM content_chunks').get() as any).n, 0, 'Mid-read Stop wrote 0 content_chunks');
      } finally {
        cs1.close();
      }
    }
  }

  // 2. Stop arrives AFTER publishContentStream wrote object/chunks into content.sqlite, right at commit stage ->
  //    0 attachments, 0 history_artifacts, 0 result messages, AND content_objects/content_chunks purged!
  {
    const storeIdBefore = store.getContentStoreId();
    let stoppedAtCommit = false;
    const before = captureResultPublication(store, chat.id, mail.get(w.id), undefined, {stopped: false});
    const uniquePayload = Buffer.alloc(300_000, 0x7a);
    await assert.rejects(
      receiveAttachment(store, workDir, 'commit-abort.bin', 'application/octet-stream', 10 * 1024 * 1024, [uniquePayload] as any, undefined, contentDb, {
        validate: () => {},
        isContentObjectReferenced: isReferenced,
        commit: (att, bind) => {
          stoppedAtCommit = true;
          commitResultPublication(store, chat.id, before, att, () => ({ownerTask: mail.get(w.id)}), {
            stopped: () => stoppedAtCommit,
            registerAttachment: () => {
              bind();
              store.addAttachment(att);
            },
          });
        },
      }),
      (err: any) => err?.status === 409 && String(err?.message).includes('[RESULT_BINDING]'),
    );
    assert.equal(countAttachments(), 0, 'Commit-stage Stop must leave 0 attachments');
    assert.equal(countArtifacts(), 0, 'Commit-stage Stop must leave 0 attachment history_artifacts');
    assert.equal(store.getContentStoreId(), storeIdBefore, 'main_content_store binding must remain unchanged on rollback');
    const cs = new ContentStore(contentDb);
    try {
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_objects').get() as any).n, 0, 'Rejected object purged');
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_parts').get() as any).n, 0, 'Rejected parts purged');
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_chunks').get() as any).n, 0, 'Rejected unique chunks purged');
    } finally {
      cs.close();
    }
  }

  // 3. Deduplication preservation: commit real attachment A (chunk C1), then abort (a) exact duplicate of A
  //    and (b) overlapping file [C1, C2] at commit -> A stays 100% intact & verifiable while unique chunk C2 is purged!
  {
    const chunkC1 = Buffer.alloc(128 * 1024, 0x31);
    const chunkC2 = Buffer.alloc(128 * 1024, 0x42);
    const beforeOk = captureResultPublication(store, chat.id, mail.get(w.id), undefined, {stopped: false});
    const committedA = await receiveAttachment(
      store,
      workDir,
      'good-a.bin',
      'application/octet-stream',
      10 * 1024 * 1024,
      [chunkC1] as any,
      undefined,
      contentDb,
      {
        isContentObjectReferenced: isReferenced,
        commit: (att, bind) =>
          commitResultPublication(store, chat.id, beforeOk, att, () => ({ownerTask: mail.get(w.id)}), {
            stopped: () => false,
            registerAttachment: () => {
              bind();
              store.addAttachment(att);
            },
          }),
      },
    );
    assert.equal(countAttachments(), 1);
    assert.equal(countArtifacts(), 1);

    // (a) Abort exact duplicate of committedA at commit stage
    const beforeDup = captureResultPublication(store, chat.id, mail.get(w.id), undefined, {stopped: false});
    await assert.rejects(
      receiveAttachment(store, workDir, 'dup-abort.bin', 'application/octet-stream', 10 * 1024 * 1024, [chunkC1] as any, undefined, contentDb, {
        isContentObjectReferenced: isReferenced,
        commit: (att, bind) =>
          commitResultPublication(store, chat.id, beforeDup, att, () => ({ownerTask: mail.get(w.id)}), {
            stopped: () => true,
            registerAttachment: () => {
              bind();
              store.addAttachment(att);
            },
          }),
      }),
      (err: any) => err?.status === 409,
    );

    // (b) Abort overlapping file [chunkC1, chunkC2] at commit stage
    await assert.rejects(
      receiveAttachment(
        store,
        workDir,
        'overlap-abort.bin',
        'application/octet-stream',
        10 * 1024 * 1024,
        [Buffer.concat([chunkC1, chunkC2])] as any,
        undefined,
        contentDb,
        {
          isContentObjectReferenced: isReferenced,
          commit: (att, bind) =>
            commitResultPublication(store, chat.id, beforeDup, att, () => ({ownerTask: mail.get(w.id)}), {
              stopped: () => true,
              registerAttachment: () => {
                bind();
                store.addAttachment(att);
              },
            }),
        },
      ),
      (err: any) => err?.status === 409,
    );

    // Verify committedA is 100% intact, countAttachments === 1, and ONLY chunkC1/committedA remain in content.sqlite!
    assert.equal(countAttachments(), 1, 'Aborted dup/overlap uploads must not add attachments');
    assert.equal(countArtifacts(), 1, 'Aborted dup/overlap uploads must not add artifacts');
    const verified = verifyContent(committedA.storage as any);
    assert.equal(verified.verified, true);
    assert.equal(verified.sha256, committedA.sha256);
    const cs = new ContentStore(contentDb);
    try {
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_objects').get() as any).n, 1, 'Only committedA object remains');
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_chunks').get() as any).n, 1, 'Unique chunk C2 purged, shared C1 preserved');
    } finally {
      cs.close();
    }
  }
});

test('SEQ109-V9-AUDIT (109-V8-P1-01): stopping upload A never deletes shared chunks or identical objects pinned by concurrent upload B, purges unique A chunks, and leaves 0 orphans when both abort', async (t) => {
  const prevSqliteWrite = process.env.COHAVERO_SQLITE_STORAGE_WRITE;
  process.env.COHAVERO_SQLITE_STORAGE_WRITE = '1';
  t.after(() => {
    if (prevSqliteWrite === undefined) delete process.env.COHAVERO_SQLITE_STORAGE_WRITE;
    else process.env.COHAVERO_SQLITE_STORAGE_WRITE = prevSqliteWrite;
  });

  const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
  const makeChunk = (fill: number, tag: string) => {
    const b = Buffer.alloc(128 * 1024, fill);
    b.write(tag, 0, 'utf8');
    return b;
  };
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return {promise, resolve};
  };

  // 1. Deterministic barrier on publishContentStream: A writes [sharedC, uniqueA1] & aborts while B holds sharedC before publish()!
  {
    const root = mkTemp('cohavero-seq109-v9-barrier-');
    t.after(() => {
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    });
    const contentDb = path.join(root, 'content.sqlite');
    const sharedC = makeChunk(0x11, 'shared-C-barrier');
    const uniqueA1 = makeChunk(0x21, 'unique-A1-barrier');
    const uniqueA2 = makeChunk(0x22, 'unique-A2-barrier');
    const uniqueB1 = makeChunk(0x31, 'unique-B1-barrier');
    const uniqueB2 = makeChunk(0x32, 'unique-B2-barrier');
    const expectedB = Buffer.concat([sharedC, uniqueB1, uniqueB2]);

    const aWroteShared = deferred();
    const bPinnedShared = deferred();
    const aPurged = deferred();
    let stopA = false;

    const trackerA: ContentWriteTracker = {insertedChunks: [], touchedChunks: []};
    const trackerB: ContentWriteTracker = {insertedChunks: [], touchedChunks: []};

    async function* streamA() {
      yield sharedC;
      yield uniqueA1;
      aWroteShared.resolve();
      await bPinnedShared.promise;
      stopA = true;
      yield uniqueA2;
    }
    async function* streamB() {
      await aWroteShared.promise;
      yield sharedC;
      yield uniqueB1;
      bPinnedShared.resolve();
      await aPurged.promise;
      yield uniqueB2;
    }

    const runA = (async () => {
      try {
        await publishContentStream(contentDb, streamA(), {
          tracker: trackerA,
          validate: () => {
            if (stopA) throw Object.assign(Error('[RESULT_BINDING] project A stopped'), {status: 409});
          },
        });
        assert.fail('Writer A must reject on project A stop');
      } catch (err: any) {
        assert.equal(err?.status, 409);
        purgeUnreferencedContent(contentDb, trackerA, () => false);
      } finally {
        aPurged.resolve();
      }
    })();

    const runB = publishContentStream(contentDb, streamB(), {
      expected: {bytes: expectedB.length, sha256: sha256(expectedB)},
      tracker: trackerB,
    });

    const [, refB] = await Promise.all([runA, runB]);
    const verifiedB = verifyContent(refB);
    assert.equal(verifiedB.verified, true);
    assert.equal(verifiedB.sha256, sha256(expectedB));

    const cs = new ContentStore(contentDb);
    try {
      const chunkShas = (cs.db.prepare('SELECT sha256 FROM content_chunks').all() as Array<{sha256: string}>).map((r) => r.sha256);
      assert.equal(chunkShas.includes(sha256(sharedC)), true, 'sharedC must survive A purge');
      assert.equal(chunkShas.includes(sha256(uniqueB1)), true, 'uniqueB1 must remain');
      assert.equal(chunkShas.includes(sha256(uniqueB2)), true, 'uniqueB2 must remain');
      assert.equal(chunkShas.includes(sha256(uniqueA1)), false, 'uniqueA1 from stopped A must be purged');
      assert.equal(chunkShas.includes(sha256(uniqueA2)), false, 'uniqueA2 must not exist');
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_objects').get() as any).n, 1);
    } finally {
      cs.close();
    }
  }

  // 2. Full receiveAttachment concurrency across BOTH ordinary upload B (/api/uploads) AND result publication B (publish_result/report_task)
  for (const modeB of ['ordinary_upload', 'result_publication'] as const) {
    const root = mkTemp(`cohavero-seq109-v9-${modeB}-`);
    t.after(() => {
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    });
    const dbPath = path.join(root, 'data', 'workspace.sqlite');
    const contentDb = path.join(root, 'data', 'content.sqlite');
    const workDir = path.join(root, 'work');
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    fs.mkdirSync(workDir, {recursive: true});

    const store = new Store(dbPath);
    t.after(() => store.close());
    const mail = new WorkspaceMail(store);
    const tasks = new OwnerTasks(store, mail);
    const t0 = Date.now();

    const mkActiveChat = (title: string, project: string, natId: string) => {
      const c = store.create({
        id: randomUUID(),
        title,
        project,
        cwd: root,
        engine: 'codex',
        profile: '.codex-1',
        model: 'gpt-5.4',
        effort: 'medium',
        nativeId: natId,
        status: 'running',
        executionBinding: {nativeSessionId: natId, engine: 'codex', profile: '.codex-1', executionHostId: null},
      });
      const inputId = `owner-${project}-${randomUUID()}`;
      store.enqueue(c.id, inputId, `Task ${project}`, []);
      store.patchMessage(inputId, {status: 'accepted', nativeTurnId: `turn-${project}`, continuationMode: 'continue'});
      const w = tasks.bind(c.id, inputId, {continuationMode: 'continue', now: t0})!;
      store.update(c.id, {
        status: 'running',
        currentExecution: {
          version: 1,
          conversationId: c.id,
          inputId,
          nativeSessionId: natId,
          turnId: `turn-${project}`,
          phase: 'running',
          startedAt: new Date(t0).toISOString(),
          startStatus: 'known',
          startSource: 'native_turn_started_at',
          precision: 'seconds',
        },
      });
      return {chat: c, taskId: w.id};
    };

    const aCtx = mkActiveChat('Chat-A', 'proj-a', 'nat-a');
    const bCtx = mkActiveChat('Chat-B', 'proj-b', 'nat-b');
    const isReferenced = (objectId: string) => {
      for (const r of enumerateStorageReferences(store.db)) {
        if (r.ref.version === 4 && r.ref.objectId === objectId) return true;
      }
      return false;
    };

    const sharedChunk = makeChunk(0x55, `shared-${modeB}`);
    const uniqueAChunks = Array.from({length: 16}, (_, i) => makeChunk(0x60 + i, `A-${modeB}-${i}`));
    const uniqueBChunks = Array.from({length: 8}, (_, i) => makeChunk(0x80 + i, `B-${modeB}-${i}`));
    const payloadA = Buffer.concat([sharedChunk, ...uniqueAChunks]);
    const payloadB = Buffer.concat([sharedChunk, ...uniqueBChunks]);

    let stoppedA = false;
    let validateCallsA = 0;
    const beforeA = captureResultPublication(store, aCtx.chat.id, mail.get(aCtx.taskId), undefined, {stopped: false});
    const beforeB = captureResultPublication(store, bCtx.chat.id, mail.get(bCtx.taskId), undefined, {stopped: false});

    // Trigger Stop for project A inside publishContentStream AFTER several chunks of A (and sharedChunk of B) hit content.sqlite
    const validateA = () => {
      validateCallsA++;
      // ReceiveAttachment runs validate at start (1), transform ticks (~8 for 2.1MiB), pre-content (10), then every feed() in publishContentStream.
      if (validateCallsA >= 14) stoppedA = true;
      const cur = captureResultPublication(store, aCtx.chat.id, mail.get(aCtx.taskId), undefined, {stopped: stoppedA});
      if (JSON.stringify(cur) !== JSON.stringify(beforeA)) {
        throw Object.assign(Error('[RESULT_BINDING] project A stopped mid-content-write'), {status: 409});
      }
    };

    const promiseA = receiveAttachment(
      store,
      workDir,
      'a-stopped.bin',
      'application/octet-stream',
      20 * 1024 * 1024,
      [payloadA] as any,
      undefined,
      contentDb,
      {
        validate: validateA,
        isContentObjectReferenced: isReferenced,
        commit: (att, bind) =>
          commitResultPublication(store, aCtx.chat.id, beforeA, att, () => ({ownerTask: mail.get(aCtx.taskId)}), {
            stopped: () => stoppedA,
            registerAttachment: () => {
              bind();
              store.addAttachment(att);
            },
          }),
      },
    );

    const promiseB =
      modeB === 'ordinary_upload'
        ? receiveAttachment(store, workDir, 'b-ordinary.bin', 'application/octet-stream', 20 * 1024 * 1024, [payloadB] as any, undefined, contentDb)
        : receiveAttachment(
            store,
            workDir,
            'b-result.bin',
            'application/octet-stream',
            20 * 1024 * 1024,
            [payloadB] as any,
            undefined,
            contentDb,
            {
              validate: () => {
                const cur = captureResultPublication(store, bCtx.chat.id, mail.get(bCtx.taskId), undefined, {stopped: false});
                if (JSON.stringify(cur) !== JSON.stringify(beforeB)) throw Object.assign(Error('[RESULT_BINDING] B changed'), {status: 409});
              },
              isContentObjectReferenced: isReferenced,
              commit: (att, bind) =>
                commitResultPublication(store, bCtx.chat.id, beforeB, att, () => ({ownerTask: mail.get(bCtx.taskId)}), {
                  stopped: () => false,
                  registerAttachment: () => {
                    bind();
                    store.addAttachment(att);
                  },
                }),
            },
          );

    const [resA, resB] = await Promise.allSettled([promiseA, promiseB]);
    assert.equal(resA.status, 'rejected', `A must be rejected in ${modeB}`);
    assert.equal((resA.reason as any)?.status, 409);
    assert.equal(resB.status, 'fulfilled', `B must succeed on FIRST try in ${modeB}, got ${resB.status === 'rejected' ? String(resB.reason) : 'ok'}`);

    const attB = resB.value;
    assert.equal(attB.sha256, sha256(payloadB));
    const verified = verifyContent(attB.storage as any);
    assert.equal(verified.verified, true);
    assert.equal(verified.sha256, sha256(payloadB));

    assert.equal(Number((store.db.prepare('SELECT COUNT(*) AS n FROM attachments').get() as any).n), 1, 'Only B attachment committed');
    const cs = new ContentStore(contentDb);
    try {
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_objects').get() as any).n, 1, 'Only B object remains');
      const remaining = new Set((cs.db.prepare('SELECT sha256 FROM content_chunks').all() as Array<{sha256: string}>).map((r) => r.sha256));
      assert.equal(remaining.has(sha256(sharedChunk)), true, 'Shared chunk preserved for B');
      for (const ua of uniqueAChunks) {
        assert.equal(remaining.has(sha256(ua)), false, 'Every unique chunk of stopped A must be purged');
      }
      assert.equal(remaining.size, 1 + uniqueBChunks.length, 'Only sharedChunk + uniqueBChunks remain');
    } finally {
      cs.close();
    }
  }

  // 3. Concurrent IDENTICAL-SHA uploads A & B: A aborts at commit while B holds onObjectPinned pin before committing -> B succeeds!
  {
    const root = mkTemp('cohavero-seq109-v9-same-sha-');
    t.after(() => {
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    });
    const contentDb = path.join(root, 'content.sqlite');
    const samePayload = Buffer.concat([makeChunk(0xaa, 'same-1'), makeChunk(0xbb, 'same-2')]);
    const expected = {bytes: samePayload.length, sha256: sha256(samePayload)};

    const trackerA: ContentWriteTracker = {insertedChunks: [], touchedChunks: []};
    const trackerB: ContentWriteTracker = {insertedChunks: [], touchedChunks: []};
    let releasePinA: (() => void) | undefined;
    let releasePinB: (() => void) | undefined;

    const [refA, refB] = await Promise.all([
      publishContentStream(contentDb, [samePayload], {
        expected,
        tracker: trackerA,
        onObjectPinned: (rel) => { releasePinA = rel; },
      }),
      publishContentStream(contentDb, [samePayload], {
        expected,
        tracker: trackerB,
        onObjectPinned: (rel) => { releasePinB = rel; },
      }),
    ]);
    assert.equal(refA.objectId, refB.objectId);
    assert.ok(releasePinA && releasePinB);

    // A fails at commit (before B commits workspace row): A releases its pin and purges -> B's activeObjectPin MUST protect the object!
    releasePinA!();
    purgeUnreferencedContent(contentDb, trackerA, () => false);
    const verifiedB = verifyContent(refB);
    assert.equal(verifiedB.verified, true);
    assert.equal(verifiedB.sha256, expected.sha256);

    // Now simulate B ALSO failing instead of committing -> releasing B's pin + purge deletes EVERYTHING cleanly (0 orphans)!
    releasePinB!();
    purgeUnreferencedContent(contentDb, trackerB, () => false);
    const cs = new ContentStore(contentDb);
    try {
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_objects').get() as any).n, 0, 'Double-aborted identical object purged');
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_parts').get() as any).n, 0, 'Double-aborted parts purged');
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_chunks').get() as any).n, 0, 'Double-aborted chunks purged');
    } finally {
      cs.close();
    }
  }

  // 4. Shared-chunk DOUBLE-ABORT: A writes sharedC & aborts while B holds sharedC; then B also aborts -> 0 leftover chunks!
  {
    const root = mkTemp('cohavero-seq109-v9-double-abort-');
    t.after(() => {
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    });
    const contentDb = path.join(root, 'content.sqlite');
    const sharedC = makeChunk(0xc1, 'shared-double-abort');
    const uniqueA = makeChunk(0xc2, 'unique-A-double-abort');
    const uniqueB = makeChunk(0xc3, 'unique-B-double-abort');
    const aWrote = deferred();
    const bPinned = deferred();
    const aDone = deferred();
    let stopA = false;
    let stopB = false;
    const trackerA: ContentWriteTracker = {insertedChunks: [], touchedChunks: []};
    const trackerB: ContentWriteTracker = {insertedChunks: [], touchedChunks: []};

    async function* sA() {
      yield sharedC;
      yield uniqueA;
      aWrote.resolve();
      await bPinned.promise;
      stopA = true;
      yield makeChunk(0xc4, 'tail-a');
    }
    async function* sB() {
      await aWrote.promise;
      yield sharedC;
      yield uniqueB;
      bPinned.resolve();
      await aDone.promise;
      stopB = true;
      yield makeChunk(0xc5, 'tail-b');
    }

    await Promise.all([
      publishContentStream(contentDb, sA(), {
        tracker: trackerA,
        validate: () => { if (stopA) throw Object.assign(Error('stop A'), {status: 409}); },
      }).catch(() => {
        purgeUnreferencedContent(contentDb, trackerA, () => false);
      }).finally(() => aDone.resolve()),
      publishContentStream(contentDb, sB(), {
        tracker: trackerB,
        validate: () => { if (stopB) throw Object.assign(Error('stop B'), {status: 409}); },
      }).catch(() => {
        purgeUnreferencedContent(contentDb, trackerB, () => false);
      }),
    ]);

    const cs = new ContentStore(contentDb);
    try {
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_objects').get() as any).n, 0);
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_parts').get() as any).n, 0);
      assert.equal((cs.db.prepare('SELECT COUNT(*) AS n FROM content_chunks').get() as any).n, 0, 'Double-abort must purge sharedC too');
    } finally {
      cs.close();
    }
  }
});
