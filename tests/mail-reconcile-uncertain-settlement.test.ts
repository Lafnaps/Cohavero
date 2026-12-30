import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {IncomingMessage, ServerResponse} from 'node:http';
import {Socket} from 'node:net';
import {emptyRunSnapshot} from '../src/entity-session.ts';
import {settingsIdentity} from '../src/execution-settings.ts';
import {body} from '../src/http.ts';
import {handleManagerChatRoute} from '../src/manager-chat-routes.ts';
import type {ManagerContext, SessionProjector} from '../src/manager-context.ts';
import {createWorkspaceDispatch} from '../src/manager-dispatch-loop.ts';
import {createSessionProjector} from '../src/manager-session-projection.ts';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {Store} from '../src/store.ts';
import {EN_HOLD_APPLICATION_UNKNOWN} from '../src/system-facts.ts';
import {settleUnsettledIncomingWorkMessage} from '../src/workflow/mail-lifecycle.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function fakeHttpPair(method: string, path: string, data: unknown) {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = path;
  req.headers = {'content-type': 'application/json'};
  req.push(Buffer.from(JSON.stringify(data)));
  req.push(null);
  const res = new ServerResponse(req);
  return {req, res, url: new URL(path, 'http://localhost'), status: () => res.headersSent ? res.statusCode : 0};
}

// The settlement routes only inspect the adapter turn and session ownership during teardown.
type IdleAdapter = {turnId: string | null; close(): Promise<void>};
type SettlementContext = Omit<ManagerContext, 'lanes' | 'sessions'> & {
  lanes: {
    setAgent(id: string, agent: IdleAdapter): void;
    getAgent(id: string): IdleAdapter;
  } & ManagerContext['lanes'];
  get sessions(): SessionProjector;
  set sessions(value: {
    currentSessionForConversation(): Promise<{execution: {kind: string}; ownership: {mode: string}}>;
  });
};

function setupHarness(t: test.TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const ownerStops = new OwnerStopStore(store);
  const netEntityId = randomUUID();
  const androidEntityId = randomUUID();
  const androidProjectId = randomUUID();
  const netChat = store.create({
    project: randomUUID(), entity: 'Lead-Alpha', entityId: netEntityId, cwd: '.',
    engine: 'gemini', profile: '.gemini', nativeId: 'nat-net', status: 'waiting_children',
  });
  const androidChat = store.create({
    project: androidProjectId, entity: 'Worker-Beta', entityId: androidEntityId, cwd: '.',
    engine: 'codex', profile: '.codex-work', nativeId: 'nat-android', status: 'completed',
  });
  const notified: string[] = [];
  const pumpCalls: string[] = [];
  const ctx = createTestManagerContext({
    store, workspaceMail: mail, ownerTasks, ownerStops, body,
    isProjectStopped: (c) => Boolean(ownerStops.project(c.project)?.stopped),
    notify: (cid) => { notified.push(cid); },
    turnEngine: {pump: async (cid) => { pumpCalls.push(cid); }},
  }) as SettlementContext;
  const projector = createSessionProjector(ctx);
  const androidSpec = projector.personalSessionSpec(androidChat);
  const specs = [projector.personalSessionSpec(netChat), androidSpec];
  mail.sync(specs);
  ctx.entitySpec = (c) => specs.find((spec) => spec.id === c.entityId);
  ctx.allEntities = () => specs;
  return {
    ctx, store, mail, ownerTasks, ownerStops, netChat, androidChat, netEntityId, androidEntityId,
    androidProjectId, androidSpec, projector, notified, getPumpCalls: () => pumpCalls,
  };
}

function finishWaitingOwnerWork(
  store: Store, mail: WorkspaceMail, cid: string, workId: string, summary: string,
  waitFor: 'owner', status: 'waiting_owner' | 'completed',
) {
  const work = mail.get(workId);
  const chat = store.get(cid);
  const mid = randomUUID();
  const turnId = randomUUID();
  store.enqueue(cid, mid, work.text || 'task', [], work.origin === 'chat'
    ? {role: 'user', taskId: workId} : {role: 'system'});
  store.patchMessage(mid, {
    status: 'completed', nativeTurnId: turnId, completionPending: false,
    ...(work.origin === 'chat' ? {} : {purpose: 'workspace_work', workId}),
  });
  mail.save({
    ...work, status: 'waiting_owner', conversationId: cid, messageId: mid, reason: summary,
    report: {
      status: 'waiting_owner', waitFor, summary, nextStep: 'Verify', attachments: [],
      messageId: mid, turnId, settingsIdentity: settingsIdentity(chat),
    },
  });
  store.update(cid, {
    status, ...(work.origin === 'chat' ? {activeTaskId: workId} : {}),
    currentExecution: {
      version: 1, conversationId: cid, inputId: mid, nativeSessionId: chat.nativeId!, turnId,
      phase: 'finished', startStatus: 'known', startSource: 'native_turn_started_at',
      startedAt: '2026-12-02T05:00:00.000Z', precision: 'seconds',
    },
  });
  store.ownerAttention.commit(mail.get(workId), store.message(mid)!, 'completed');
  return {mid};
}

test('Reconciliation blocks resume until a completed assignment can safely be requeued', async (t) => {
  const h = setupHarness(t);
  const cid = h.androidChat.id;
  const parent = h.ownerTasks.create(h.netChat.id, randomUUID());
  const child = h.mail.submit(h.netEntityId, {
    to: h.androidEntityId, key: randomUUID(), text: 'Check reconciliation', parent: parent.id,
  }).work;
  finishWaitingOwnerWork(h.store, h.mail, cid, child.id, 'Waiting for decision', 'owner', 'completed');
  const workBefore = h.mail.get(child.id);
  h.store.update(cid, {status: 'reconciling'});
  const recObs = h.projector.currentSessionForSpec(h.androidSpec, emptyRunSnapshot(), h.store.get(cid));
  const recOa = recObs.laneView?.blockingIncomingWork?.overrideActions;
  assert.equal(recOa?.canResume, false);
  assert.match(recOa?.resumeReason || '', /Reconcile/i);

  h.store.update(cid, {status: 'completed'});
  const dispatch = createWorkspaceDispatch(h.ctx);
  h.ctx.dispatch.assertCurrentEntity = (c) => dispatch.assertCurrentEntity(c, [h.androidSpec]);
  h.ctx.lanes.setAgent(cid, {turnId: null, close: async () => {}});
  const path = '/api/workspace/work/' + child.id + '/resume';
  const req = fakeHttpPair('POST', path, {resolution: 'Approved', expectedConversationId: cid});
  await handleManagerWorkspaceRoute(req.req, req.res, req.url, path.slice(1).split('/'), h.ctx);
  assert.equal(req.status(), 200);
  assert.equal(h.mail.get(child.id).status, 'queued');
  assert.equal(h.store.message(workBefore.messageId!)?.status, 'completed');
});

type IncomingAction = 'resume' | 'cancel' | 'cancel CAS' | 'cancel_and_send';

function unsettledIncoming(t: test.TestContext) {
  const h = setupHarness(t);
  const {store, mail, ctx, netChat, androidChat} = h;
  const cid = androidChat.id;
  const parent = h.ownerTasks.create(netChat.id, randomUUID());
  const work = mail.submit(h.netEntityId, {
    to: h.androidEntityId, key: randomUUID(), text: 'Verify the build', parent: parent.id,
  }).work;
  const mid = mail.attachAutoDispatch(work.id, cid, () => {}, {
    expectedStopRevision: 'open', policyUpdatedAt: 1, autoDispatchSince: 1, cutoffWorkRowId: 0,
  })!;
  const turn = 'turn-' + mid;
  const msg = store.patchMessage(mid, {status: 'accepted', nativeTurnId: turn});
  mail.started(msg);
  mail.finished(msg, 'uncertain');
  store.reply(cid, 'orphan', 'Draft', 'streaming', {nativeTurnId: turn}, {draft: true});
  store.reply(cid, 'unrelated', 'Another turn', 'streaming', {nativeTurnId: 'different'});
  store.update(cid, {
    status: 'waiting_owner', error: 'Verify receipt',
    executionBinding: {...store.executionTiming.identity(androidChat), pendingInputId: mid},
    currentExecution: {
      version: 1, conversationId: cid, inputId: mid, nativeSessionId: androidChat.nativeId!,
      turnId: turn, phase: 'running', startedAt: null, startStatus: 'unavailable', startSource: null, precision: null,
    },
  });
  mail.setConversationBusyCheck((id) => ctx.lanes.isRuntimeBusy(id));
  const closed = t.mock.fn(async () => {
    assert.equal(ctx.lanes.isChanging(cid), true);
    assert.equal(ctx.lanes.hasAgent(cid), true);
  });
  ctx.lanes.setAgent(cid, {turnId: null, close: closed});
  const ownerId = 'owner-' + randomUUID();
  const post = async (action: IncomingAction) => {
    const send = action === 'cancel_and_send';
    const path = send ? '/api/conversations/' + cid + '/messages'
      : '/api/workspace/work/' + work.id + (action === 'resume' ? '/resume' : '/cancel');
    const expectedUpdatedAt = mail.get(work.id).updatedAt;
    const req = fakeHttpPair('POST', path, send ? {
      id: ownerId, text: 'New owner request', mode: 'after_step', attachments: [],
      overrideIncomingWork: {workId: work.id, action, expectedUpdatedAt},
    } : action === 'resume' ? {resolution: 'Verified, continue', expectedConversationId: cid}
      : action === 'cancel CAS' ? {expectedConversationId: cid, expectedStatus: 'uncertain', expectedUpdatedAt} : {});
    const route = send ? handleManagerChatRoute : handleManagerWorkspaceRoute;
    await route(req.req, req.res, req.url, path.slice(1).split('/'), ctx);
    return req.status();
  };
  return {...h, cid, mid, work, ownerId, post, closed};
}

for (const action of ['resume', 'cancel', 'cancel CAS', 'cancel_and_send'] as const) {
  test(action + ' settles only the verified incoming input and releases its lane', async (t) => {
    const h = unsettledIncoming(t);
    const {store, mail, cid, mid, work, ownerId} = h;
    const send = action === 'cancel_and_send';
    assert.equal(await h.post(action), send ? 202 : 200);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.closed.mock.callCount(), 1);
    assert.equal(h.ctx.lanes.hasAgent(cid), false);
    assert.equal(h.ctx.lanes.isChanging(cid), false);
    assert.equal(mail.get(work.id).status, action === 'resume' ? 'queued' : 'cancelled');
    assert.equal(store.message(mid)?.status, 'owner_reconciled');
    assert.equal(store.message('orphan')?.status, 'interrupted');
    assert.equal(store.message('unrelated')?.status, 'streaming');
    const chat = store.get(cid);
    assert.equal(chat.executionBinding?.pendingInputId, null);
    assert.equal(chat.currentExecution?.phase, 'finished');
    assert.ok(chat.currentExecution && 'finishedAt' in chat.currentExecution && chat.currentExecution.finishedAt);
    assert.equal(chat.status, 'idle');
    assert.equal(chat.error, null);
    assert.deepEqual(store.pendingInputMetadata(cid, false), []);
    assert.ok(h.notified.includes(h.netChat.id));
    if (action !== 'resume') {
      const attempt = store.db.prepare('SELECT data FROM workspace_attempts WHERE id=? AND work_id=?').get(mid, work.id);
      assert.equal(JSON.parse(String(attempt?.data)).status, 'cancelled');
    }
    if (send) {
      assert.equal(store.message(ownerId)?.status, 'queued');
      assert.ok(chat.activeTaskId);
      assert.equal(store.message(ownerId)?.taskId, chat.activeTaskId);
      assert.deepEqual(h.getPumpCalls(), [cid]);
    }
  });
}

for (const action of ['resume', 'cancel', 'cancel CAS', 'cancel_and_send'] as const) {
  for (const reason of ['second input', 'completionPending', 'steering', 'steered', 'steer_uncertain', 'wrong work',
    'waiting_owner', 'running', 'reconciling', 'busy', 'busy on close', 'live turn', 'assignment',
    'external on close', 'external', 'unknown']) {
    test(action + ' refuses unsettled incoming work with ' + reason, async (t) => {
      const {post, ctx, cid, store, mail, mid, work, ownerId, closed} = unsettledIncoming(t);
      if (reason === 'second input') {
        store.enqueue(cid, 'other-input', 'Still pending', []);
        store.patchMessage('other-input', {status: 'sending'});
      }
      if (reason === 'completionPending') store.patchMessage(mid, {completionPending: true});
      if (reason.startsWith('steer')) store.patchMessage(mid, {status: reason});
      if (reason === 'wrong work') store.patchMessage(mid, {workId: randomUUID()});
      if (reason === 'waiting_owner') mail.save({...mail.get(work.id), status: 'waiting_owner'});
      if (reason === 'running' || reason === 'reconciling') store.update(cid, {status: reason});
      if (reason === 'busy') ctx.lanes.setPumping(cid, true);
      if (reason === 'live turn') ctx.lanes.getAgent(cid).turnId = 'live';
      if (reason === 'assignment') ctx.lanes.setAssignment(cid, 'assigned');
      if (reason === 'busy on close') closed.mock.mockImplementation(async () => ctx.lanes.setPumping(cid, true));
      if (reason.startsWith('external') || reason === 'unknown') {
        ctx.sessions = {currentSessionForConversation: async () => {
          const external = reason === 'external' || closed.mock.callCount() > 0;
          const mode = external ? 'external' : reason === 'unknown' ? 'unknown' : 'saved';
          return {execution: {kind: external ? 'external_run' : mode}, ownership: {mode}};
        }};
      }
      const before = store.message(mid);
      const beforeChat = store.get(cid);
      const beforeWork = mail.get(work.id);
      const beforePending = store.pendingInputMetadata(cid, false);
      const resumeCode = reason === 'reconciling' ? 'NEEDS_RECOVERY'
        : reason.startsWith('external') ? 'EXTERNAL_SESSION_ACTIVE'
        : reason === 'unknown' ? 'INCOMING_WORK_UNCONFIRMED' : 'BUSY';
      await assert.rejects(() => post(action), {status: 409, ...(action === 'resume' ? {code: resumeCode} : {})});
      assert.equal(closed.mock.callCount(), reason.endsWith('on close') ? 1 : 0);
      assert.equal(ctx.lanes.hasAgent(cid), !reason.endsWith('on close'));
      assert.equal(ctx.lanes.isChanging(cid), false);
      assert.deepEqual(store.get(cid), beforeChat);
      assert.deepEqual(mail.get(work.id), beforeWork);
      assert.deepEqual(store.pendingInputMetadata(cid, false), beforePending);
      assert.equal(mail.get(work.id).status, reason === 'waiting_owner' ? 'waiting_owner' : 'uncertain');
      assert.deepEqual(store.message(mid), before);
      assert.equal(store.message('orphan')?.status, 'streaming');
      assert.equal(store.get(cid).executionBinding?.pendingInputId, mid);
      assert.equal(store.message(ownerId), null);
    });
  }
}

test('Settlement refuses terminal, steering and completion-pending messages even when called directly', (t) => {
  const {store, cid, mid} = unsettledIncoming(t);
  const stale = store.message(mid)!;
  for (const status of ['completed', 'failed', 'steering', 'steered', 'steer_uncertain', 'accepted']) {
    const msg = store.patchMessage(mid, {status, completionPending: status === 'accepted'});
    assert.throws(() => settleUnsettledIncomingWorkMessage(store, cid, msg), {status: 409});
    assert.throws(() => settleUnsettledIncomingWorkMessage(store, cid, stale), {status: 409});
    assert.deepEqual(store.message(mid), msg);
    assert.equal(store.message('orphan')?.status, 'streaming');
    assert.equal(store.get(cid).executionBinding?.pendingInputId, mid);
  }
});

test('Resume of a chat task preserves the completed owner input and queues a separate reply', async (t) => {
  const {store, mail, androidChat, ownerTasks, ctx} = setupHarness(t);
  const cid = androidChat.id;
  const task = ownerTasks.create(cid, randomUUID());
  const {mid} = finishWaitingOwnerWork(store, mail, cid, task.id, 'Verify', 'owner', 'waiting_owner');
  const path = '/api/workspace/work/' + task.id + '/resume';
  const req = fakeHttpPair('POST', path, {resolution: 'Approved'});
  await handleManagerWorkspaceRoute(req.req, req.res, req.url, path.slice(1).split('/'), ctx);
  assert.equal(req.status(), 200);
  assert.equal(store.message(mid)?.status, 'completed');
  assert.deepEqual(store.queuedMessages(cid).map((m) => m.taskId), [task.id]);
  assert.equal(store.get(cid).status, 'idle');
});

for (const drift of ['replacement agent', 'work status', 'pending completion', 'session identity']) {
  test('Resume rechecks ' + drift + ' after closing the adapter', async (t) => {
    const {ctx, cid, store, mail, mid, work, post, closed} = unsettledIncoming(t);
    ctx.sessions = {currentSessionForConversation: async () => ({execution: {kind: 'saved'}, ownership: {mode: 'saved'}})};
    closed.mock.mockImplementation(async () => {
      if (drift === 'replacement agent') ctx.lanes.setAgent(cid, {turnId: '', close: closed});
      if (drift === 'work status') store.db.prepare("UPDATE workspace_work SET status='waiting_owner' WHERE id=?").run(work.id);
      if (drift === 'pending completion') store.patchMessage(mid, {completionPending: true});
      if (drift === 'session identity') store.update(cid, {nativeId: randomUUID()});
    });
    const changed = drift === 'work status' || drift === 'session identity';
    await assert.rejects(() => post('resume'), {status: 409, code: changed ? 'INCOMING_WORK_CHANGED' : 'BUSY'});
    assert.equal(closed.mock.callCount(), 1);
    assert.equal(ctx.lanes.isChanging(cid), false);
    assert.equal(ctx.lanes.hasAgent(cid), drift === 'replacement agent');
    assert.equal(mail.get(work.id).status, drift === 'work status' ? 'waiting_owner' : 'uncertain');
    assert.equal(store.message(mid)?.status, 'accepted');
    assert.equal(store.message('orphan')?.status, 'streaming');
    assert.equal(store.get(cid).status, 'waiting_owner');
  });
}

for (const status of ['completed', 'failed']) {
  test('Resume preserves an already ' + status + ' input and clears safe stale diagnostics', async (t) => {
    const {store, cid, mid, post, closed} = unsettledIncoming(t);
    const previous = store.patchMessage(mid, {status});
    const laneStatus = status === 'completed' ? 'completed' : 'idle';
    store.update(cid, {status: laneStatus, retryAt: new Date().toISOString()});
    assert.equal(await post('resume'), 200);
    assert.equal(closed.mock.callCount(), 1);
    assert.deepEqual(store.message(mid), previous);
    assert.equal(store.message('orphan')?.status, 'streaming');
    assert.equal(store.get(cid).status, laneStatus);
    assert.equal(store.get(cid).error, null);
    assert.equal(store.get(cid).retryAt, null);
  });
}

test('Resume rejects a settled input belonging to a different work before closing the adapter', async (t) => {
  const {store, mail, work, mid, post, closed, ctx, cid} = unsettledIncoming(t);
  const previous = store.patchMessage(mid, {status: 'completed', workId: randomUUID()});
  await assert.rejects(() => post('resume'), {status: 409, code: 'INCOMING_WORK_CHANGED'});
  assert.equal(closed.mock.callCount(), 0);
  assert.equal(ctx.lanes.hasAgent(cid), true);
  assert.deepEqual(store.message(mid), previous);
  assert.equal(mail.get(work.id).status, 'uncertain');
});

function addIncomingBlocker(h: ReturnType<typeof unsettledIncoming>) {
  const extra = h.mail.submit(h.netEntityId, {to: h.androidEntityId, key: randomUUID(), text: 'Check again'}).work;
  h.mail.save({...extra, status: 'waiting_owner', conversationId: h.cid});
}

for (const hold of ['released', 'project Stop', 'second blocker', 'chat decision', 'other report', 'system queue', 'waiting children', 'application unknown', 'network recovery']) {
  for (const action of (hold === 'application unknown' || hold === 'network recovery' ? ['resume', 'cancel'] : ['resume']) as readonly IncomingAction[]) {
    test(action + ' respects the remaining lane hold for ' + hold, async (t) => {
      const h = unsettledIncoming(t);
      const {store, mail, cid, work, ownerTasks, ownerStops, androidProjectId} = h;
      let expectedError: string | null = 'Verify receipt';
      if (hold === 'released') store.update(cid, {released: true});
      if (hold === 'project Stop') ownerStops.transitionProject(androidProjectId, {
        scope: 'project', targetId: androidProjectId, expectedRevision: 0,
        operationId: randomUUID(), action: 'stop', at: new Date().toISOString(),
      });
      if (hold === 'second blocker') addIncomingBlocker(h);
      if (hold === 'other report') store.update(cid, {ownerAttentionReport: {taskId: randomUUID(), inputId: randomUUID()}});
      if (hold === 'system queue') store.enqueue(cid, randomUUID(), 'Held', [], {role: 'system'});
      if (hold === 'chat decision' || hold === 'waiting children') {
        const task = ownerTasks.create(cid, randomUUID());
        mail.save({...task, status: hold === 'chat decision' ? 'waiting_owner' : 'waiting_children'});
        store.update(cid, {activeTaskId: task.id});
      }
      if (hold === 'application unknown') {
        expectedError = EN_HOLD_APPLICATION_UNKNOWN;
        store.update(cid, {error: EN_HOLD_APPLICATION_UNKNOWN});
      }
      if (hold === 'network recovery') {
        store.update(cid, {networkRecovery: {since: Date.now(), attempts: 1}});
      }
      const retryAt = new Date().toISOString();
      store.update(cid, {retryAt});
      assert.equal(await h.post(action), 200);
      assert.equal(mail.get(work.id).status, action === 'resume' ? 'queued' : 'cancelled');
      const chat = store.get(cid);
      assert.equal(chat.status, hold === 'waiting children' ? 'waiting_children' : 'waiting_owner');
      assert.equal(chat.error, hold === 'waiting children' ? null : expectedError);
      assert.equal(chat.retryAt, hold === 'waiting children' ? null : retryAt);
    });
  }
}

for (const action of ['resume', 'cancel', 'cancel_and_send'] as const) {
  test(action + ' keeps the adapter tracked when close rejects and re-attempts close on retry', async (t) => {
    const h = unsettledIncoming(t);
    const {ctx, cid, mid, store, mail, work, post, ownerId, closed} = h;
    let shouldFail = true;
    closed.mock.mockImplementation(async () => {
      assert.equal(ctx.lanes.isChanging(cid), true);
      assert.equal(ctx.lanes.hasAgent(cid), true);
      if (shouldFail) throw Error('CODEX_TERMINATION_UNCONFIRMED');
    });
    await assert.rejects(() => post(action), /CODEX_TERMINATION_UNCONFIRMED/);
    assert.equal(closed.mock.callCount(), 1);
    assert.equal(ctx.lanes.isChanging(cid), false);
    assert.equal(ctx.lanes.hasAgent(cid), true);
    assert.equal(mail.get(work.id).status, 'uncertain');
    assert.equal(store.message(mid)?.status, 'accepted');
    assert.equal(store.message('orphan')?.status, 'streaming');
    assert.equal(store.message(ownerId), null);

    // Retry while termination still fails must still invoke close() and refuse.
    await assert.rejects(() => post(action), /CODEX_TERMINATION_UNCONFIRMED/);
    assert.equal(closed.mock.callCount(), 2);
    assert.equal(ctx.lanes.hasAgent(cid), true);
    assert.equal(mail.get(work.id).status, 'uncertain');

    // Once close() succeeds on retry, adapter detaches and settlement commits cleanly.
    shouldFail = false;
    assert.equal(await post(action), action === 'cancel_and_send' ? 202 : 200);
    assert.equal(closed.mock.callCount(), 3);
    assert.equal(ctx.lanes.hasAgent(cid), false);
    assert.equal(mail.get(work.id).status, action === 'resume' ? 'queued' : 'cancelled');
    assert.equal(store.message(mid)?.status, 'owner_reconciled');
  });
}

test('cancel_and_send rechecks blockers after process observation before closing an idle adapter', async (t) => {
  const h = unsettledIncoming(t);
  const {ctx, cid, store, mid, work, mail, ownerId, closed} = h;
  ctx.sessions = {currentSessionForConversation: async () => {
    addIncomingBlocker(h);
    return {execution: {kind: 'saved'}, ownership: {mode: 'saved'}};
  }};
  await assert.rejects(() => h.post('cancel_and_send'), {status: 409, code: 'INCOMING_WORK_UNCONFIRMED'});
  assert.equal(mail.blockingIncomingWorks(cid).length, 2);
  assert.equal(closed.mock.callCount(), 0);
  assert.equal(ctx.lanes.hasAgent(cid), true);
  assert.equal(ctx.lanes.isChanging(cid), false);
  assert.equal(mail.get(work.id).status, 'uncertain');
  assert.equal(store.message(mid)?.status, 'accepted');
  assert.equal(store.message(ownerId), null);
});

test('Owner cancellation of a pre-ACK incoming attempt preserves Stop', (t) => {
  const {ctx, cid, mid, store, mail, work} = unsettledIncoming(t);
  ctx.lanes.deleteAgent(cid);
  store.patchMessage(mid, {status: 'sending'});
  store.update(cid, {status: 'paused_by_owner'});
  store.transaction(() => mail.cancelUncertainInTransaction(work.id, cid), true);
  assert.equal(store.message(mid)?.status, 'owner_reconciled');
  assert.equal(store.get(cid).status, 'paused_by_owner');
  assert.equal(mail.get(work.id).status, 'cancelled');
});

for (const action of ['resume', 'cancel', 'cancel CAS', 'cancel_and_send'] as const) {
  test(action + ' rolls back the work and message if draft settlement fails', async (t) => {
    const {ctx, cid, mid, store, mail, work, post, ownerId} = unsettledIncoming(t);
    const patch = store.patchMessage.bind(store);
    t.mock.method(store, 'patchMessage', (...args: Parameters<typeof patch>) => {
      if (args[0] === 'orphan') throw Error('Draft write failed');
      return patch(...args);
    });
    await assert.rejects(() => post(action), /Draft write failed/);
    assert.equal(mail.get(work.id).status, 'uncertain');
    assert.equal(store.message(mid)?.status, 'accepted');
    assert.equal(store.message(ownerId), null);
    assert.equal(store.get(cid).status, 'waiting_owner');
    assert.equal(ctx.lanes.isChanging(cid), false);
  });
}
