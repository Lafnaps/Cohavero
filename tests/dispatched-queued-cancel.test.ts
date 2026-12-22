import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {Store} from '../src/store.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {pendingInputs} from '../src/delivery.ts';
import {commandRejectedBody, isCommandRejectedError} from '../src/command-errors.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import {I18nProvider} from '../ui/i18n/index.ts';
import {PendingDelivery} from '../ui/pending-delivery.tsx';

function setupFixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), 'dispatched-cancel-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const lanes = new LaneRuntime();

  mail.sync([
    {
      entityId: randomUUID(),
      project: 'proj-alpha',
      entity: 'Lead',
      title: 'Lead',
      charter: '',
      cwd: dir,
      engine: 'gemini',
      profile: '.gemini',
      model: 'gemini-4-neon',
      effort: 'high',
      pool: ['.gemini'],
      autoContinue: false,
      bootstrap: '',
      aliases: [],
    } as any,
    {
      entityId: randomUUID(),
      project: 'proj-alpha',
      entity: 'Reviewer',
      title: 'Reviewer',
      charter: '',
      cwd: dir,
      engine: 'gemini',
      profile: '.gemini',
      model: 'claude-opus-5-5',
      effort: 'high',
      pool: ['.gemini'],
      autoContinue: false,
      bootstrap: '',
      aliases: [],
    } as any,
    {
      entityId: randomUUID(),
      project: 'proj-alpha',
      entity: 'Helper',
      title: 'Helper',
      charter: '',
      cwd: dir,
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-6.2-astra',
      effort: 'high',
      pool: ['.codex'],
      autoContinue: false,
      bootstrap: '',
      aliases: [],
    } as any,
    {
      entityId: randomUUID(),
      project: 'proj-alpha',
      entity: 'Runner',
      title: 'Runner',
      charter: '',
      cwd: dir,
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-6.2-astra',
      effort: 'high',
      pool: ['.codex'],
      autoContinue: false,
      bootstrap: '',
      aliases: [],
    } as any,
  ]);

  const leadEnt = mail.resolve('proj-alpha/Lead');
  const revEnt = mail.resolve('proj-alpha/Reviewer');
  const helperEnt = mail.resolve('proj-alpha/Helper');
  const runnerEnt = mail.resolve('proj-alpha/Runner');

  const leadChat = store.create({
    engine: 'gemini',
    profile: '.gemini',
    cwd: dir,
    project: 'proj-alpha',
    entity: 'Lead',
    title: 'Lead',
    status: 'running',
  });
  const revChat = store.create({
    engine: 'gemini',
    profile: '.gemini',
    cwd: dir,
    project: 'proj-alpha',
    entity: 'Reviewer',
    title: 'Reviewer',
    status: 'idle',
  });
  const helperChat = store.create({
    engine: 'codex',
    profile: '.codex',
    cwd: dir,
    project: 'proj-alpha',
    entity: 'Helper',
    title: 'Helper',
    status: 'idle',
  });
  const runnerChat = store.create({
    engine: 'codex',
    profile: '.codex',
    cwd: dir,
    project: 'proj-alpha',
    entity: 'Runner',
    title: 'Runner',
    status: 'idle',
  });

  const leadInputId = 'owner-lead-' + randomUUID().slice(0, 8);
  store.enqueue(leadChat.id, leadInputId, 'Coordinate review', []);
  store.patchMessage(leadInputId, {status: 'accepted', nativeTurnId: 'turn-lead-1', continuationMode: 'continue'});
  const rootTask = ownerTasks.bind(leadChat.id, leadInputId, {continuationMode: 'continue'})!;

  const notifications: Array<{id: string; list?: boolean}> = [];
  const stoppedChats = new Set<string>();
  const historicalChats = new Set<string>();

  const ctx = createTestManagerContext({
    cfg: {runtime: dir, work: dir, cache: dir, projects: dir} as any,
    store,
    workspaceMail: mail,
    ownerTasks,
    lanes,
    submitWorkspaceWork: (from, input) => mail.submit(from, input),
    laneStopDecision: (c) => (stoppedChats.has(c.id) ? ({code: 'OWNER_LANE_STOP'} as any) : null),
    notify: (id, list) => {
      notifications.push({id, list});
    },
    dispatch: {
      assertCurrentEntity: (c: any) => {
        if (historicalChats.has(c.id)) {
          throw Error('Conversation is no longer the current session of this entity');
        }
      },
      workspaceTick: async () => {},
    } as any,
    body: async (req) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      return raw.trim() ? JSON.parse(raw) : {};
    },
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === 'internal' && (await handleManagerInternalRoute(req, res, url, parts, ctx))) return;
      if (
        parts[0] === 'api' &&
        parts[1] === 'conversations' &&
        parts[2] &&
        req.method === 'GET' &&
        (await handleConversationReadRoute(req, res, url, parts, store.get(parts[2]), ctx))
      ) {
        return;
      }
      if (await handleManagerWorkspaceRoute(req, res, url, parts, ctx)) return;
      res.writeHead(404, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({error: 'Not found'}));
    } catch (e: any) {
      if (isCommandRejectedError(e) || e?.notAccepted === true) {
        res.writeHead(e.status || 409, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(commandRejectedBody(e)));
        return;
      }
      res.writeHead(e?.status || 400, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({error: e?.message || String(e)}));
    }
  });

  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  function dispatchQueued(workId: string, chatId: string) {
    const mid = mail.attachAutoDispatch(
      workId,
      chatId,
      () => {},
      {
        expectedStopRevision: 'rev-1',
        policyUpdatedAt: Date.now(),
        autoDispatchSince: Date.now(),
        cutoffWorkRowId: 0,
        ownerConversationId: leadChat.id,
        ownerTaskId: rootTask.id,
      },
    );
    assert.ok(mid, 'attachAutoDispatch must produce a queued message id');
    return mid;
  }

  function dispatchQueuedToQuotaWait(workId: string, chatId: string) {
    const mid = dispatchQueued(workId, chatId);
    store.update(chatId, {
      status: 'waiting_quota',
      error: '.gemini: 10% quota reserve kept for owner',
      retryAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    return mid;
  }

  return {
    dir,
    store,
    mail,
    ownerTasks,
    lanes,
    leadEnt,
    revEnt,
    helperEnt,
    runnerEnt,
    leadChat,
    revChat,
    helperChat,
    runnerChat,
    rootTask,
    notifications,
    stoppedChats,
    historicalChats,
    server,
    dispatchQueued,
    dispatchQueuedToQuotaWait,
  };
}

test('MCP cancel_work cancels an unstarted dispatched work waiting for quota and resets the recipient lane to idle', async (t) => {
  const f = setupFixture(t);
  await new Promise<void>((r) => f.server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(f.server.address() as any).port}`;

  const child = f.mail.submit(f.leadEnt.id, {
    to: f.revEnt.id,
    key: 'review-r1-' + randomUUID().slice(0, 8),
    text: 'Read-only audit',
    parent: f.rootTask.id,
    cause: f.rootTask.id,
  }).work;
  const mid = f.dispatchQueuedToQuotaWait(child.id, f.revChat.id);

  assert.equal(f.mail.get(child.id).status, 'dispatched');
  assert.equal(f.store.message(mid)?.status, 'queued');
  assert.equal(f.store.get(f.revChat.id).status, 'waiting_quota');

  const res = await fetch(`${base}/internal/conversations/${f.leadChat.id}/cancel_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: child.id, cancelQueuedChildren: true, reason: 'Superseded by another reviewer'}),
  });
  assert.equal(res.status, 200);
  const body: any = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.work.status, 'cancelled');
  assert.equal(body.work.reason, 'Superseded by another reviewer');

  assert.equal(f.mail.get(child.id).status, 'cancelled');
  assert.equal(f.store.message(mid)?.status, 'cancelled');
  const attempt = f.store.db
    .prepare('SELECT data FROM workspace_attempts WHERE id=? AND work_id=?')
    .get(mid, child.id) as {data: string};
  const attemptData = JSON.parse(attempt.data);
  assert.equal(attemptData.status, 'cancelled');
  assert.equal(typeof attemptData.finishedAt, 'number');

  const revAfter = f.store.get(f.revChat.id);
  assert.equal(revAfter.status, 'idle');
  assert.equal(revAfter.error, null);
  assert.equal(revAfter.retryAt, null);
  assert.equal(pendingInputs(f.store, f.revChat.id).length, 0);

  assert.ok(f.notifications.some((n) => n.id === f.leadChat.id && n.list === true));
  assert.ok(f.notifications.some((n) => n.id === f.revChat.id && n.list === true));
});

test('MCP cancel_work rejects started, pumping, reconciling, running, or stopped dispatched works and preserves owner pause', async (t) => {
  const f = setupFixture(t);
  await new Promise<void>((r) => f.server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(f.server.address() as any).port}`;

  const child = f.mail.submit(f.leadEnt.id, {
    to: f.revEnt.id,
    key: 'review-guard-' + randomUUID().slice(0, 8),
    text: 'Guarded audit',
    parent: f.rootTask.id,
    cause: f.rootTask.id,
  }).work;
  const mid = f.dispatchQueuedToQuotaWait(child.id, f.revChat.id);

  // 1. Pump in flight (race during ensureAgent / profile switch) -> rejected
  f.lanes.setPumping(f.revChat.id, true);
  let res = await fetch(`${base}/internal/conversations/${f.leadChat.id}/cancel_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: child.id}),
  });
  assert.equal(res.status, 400);
  assert.equal(f.mail.get(child.id).status, 'dispatched');
  assert.equal(f.store.message(mid)?.status, 'queued');
  f.lanes.setPumping(f.revChat.id, false);

  // 2. Recipient lane in reconciling -> rejected
  f.store.update(f.revChat.id, {status: 'reconciling'});
  res = await fetch(`${base}/internal/conversations/${f.leadChat.id}/cancel_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: child.id}),
  });
  assert.equal(res.status, 400);
  assert.equal(f.mail.get(child.id).status, 'dispatched');
  f.store.update(f.revChat.id, {status: 'waiting_quota'});

  // 3. Sender lane stopped -> rejected
  f.stoppedChats.add(f.leadChat.id);
  res = await fetch(`${base}/internal/conversations/${f.leadChat.id}/cancel_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: child.id}),
  });
  assert.equal(res.status, 400);
  assert.equal(f.mail.get(child.id).status, 'dispatched');
  f.stoppedChats.delete(f.leadChat.id);

  // 4. Linked message transitioned to sending -> rejected
  f.store.patchMessage(mid, {status: 'sending'});
  res = await fetch(`${base}/internal/conversations/${f.leadChat.id}/cancel_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: child.id}),
  });
  assert.equal(res.status, 400);
  assert.equal(f.mail.get(child.id).status, 'dispatched');
  f.store.patchMessage(mid, {status: 'queued'});

  // 5. Native turn already bound via executionBinding.pendingInputId -> rejected
  f.store.update(f.revChat.id, {
    executionBinding: {nativeSessionId: 's1', engine: 'gemini', profile: '.gemini', executionHostId: null, pendingInputId: mid},
  });
  res = await fetch(`${base}/internal/conversations/${f.leadChat.id}/cancel_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: child.id}),
  });
  assert.equal(res.status, 400);
  assert.equal(f.mail.get(child.id).status, 'dispatched');
  f.store.update(f.revChat.id, {executionBinding: undefined});

  // 6. Attempt already marked started -> rejected
  f.mail.attempt(mid, {startedAt: Date.now()});
  res = await fetch(`${base}/internal/conversations/${f.leadChat.id}/cancel_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: child.id}),
  });
  assert.equal(res.status, 400);
  assert.equal(f.mail.get(child.id).status, 'dispatched');
  f.store.db
    .prepare('UPDATE workspace_attempts SET data=? WHERE id=? AND work_id=?')
    .run(JSON.stringify({id: mid, workId: child.id, conversationId: f.revChat.id, status: 'queued', createdAt: Date.now()}), mid, child.id);

  // 7. Recipient lane paused_by_owner: cancelling unstarted dispatched work succeeds WITHOUT lifting owner pause
  f.store.update(f.revChat.id, {status: 'paused_by_owner'});
  res = await fetch(`${base}/internal/conversations/${f.leadChat.id}/cancel_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: child.id, reason: 'Cancelled while paused'}),
  });
  assert.equal(res.status, 200);
  assert.equal(f.mail.get(child.id).status, 'cancelled');
  assert.equal(f.store.message(mid)?.status, 'cancelled');
  assert.equal(f.store.get(f.revChat.id).status, 'paused_by_owner');
});

test('cancelTree with cancelQueuedChildren cancels queued and unstarted dispatched descendants while skipping started ones', (t) => {
  const f = setupFixture(t);

  const parent = f.mail.submit(f.leadEnt.id, {
    to: f.revEnt.id,
    key: 'parent-tree-' + randomUUID().slice(0, 8),
    text: 'Parent task',
    parent: f.rootTask.id,
    cause: f.rootTask.id,
  }).work;
  parent.status = 'waiting_children';
  f.mail.save(parent);

  const queuedChild = f.mail.submit(f.revEnt.id, {
    to: f.helperEnt.id,
    key: 'child-queued-' + randomUUID().slice(0, 8),
    text: 'Pure queued child',
    parent: parent.id,
    cause: parent.id,
  }).work;

  const dispatchedQuotaChild = f.mail.submit(f.revEnt.id, {
    to: f.helperEnt.id,
    key: 'child-disp-quota-' + randomUUID().slice(0, 8),
    text: 'Unstarted dispatched child',
    parent: parent.id,
    cause: parent.id,
  }).work;
  const quotaMid = f.dispatchQueuedToQuotaWait(dispatchedQuotaChild.id, f.helperChat.id);

  const startedChild = f.mail.submit(f.revEnt.id, {
    to: f.runnerEnt.id,
    key: 'child-disp-started-' + randomUUID().slice(0, 8),
    text: 'Already sending child',
    parent: parent.id,
    cause: parent.id,
  }).work;
  const startedMid = f.dispatchQueued(startedChild.id, f.runnerChat.id);
  f.store.patchMessage(startedMid, {status: 'sending'});

  const out = f.mail.cancelTree(parent.id, {
    cancelQueuedChildren: true,
    reason: 'Branch superseded',
    assertConversationInactive: (cid) => {
      if (f.lanes.isBusy(cid, {includeRequests: true}) || f.store.get(cid).status === 'running') {
        throw Error('Busy');
      }
    },
  });

  assert.equal(out.work.status, 'cancelled');
  assert.ok(out.cancelledChildren.includes(queuedChild.id));
  assert.ok(out.cancelledChildren.includes(dispatchedQuotaChild.id));
  assert.ok(!out.cancelledChildren.includes(startedChild.id));
  assert.equal(f.mail.get(queuedChild.id).status, 'cancelled');
  assert.equal(f.mail.get(dispatchedQuotaChild.id).status, 'cancelled');
  assert.equal(f.store.message(quotaMid)?.status, 'cancelled');
  assert.equal(f.store.get(f.helperChat.id).status, 'idle');
  assert.equal(f.mail.get(startedChild.id).status, 'dispatched');
  assert.ok(out.affectedConversationIds.includes(f.helperChat.id));
});

test('pending-inputs marks unstarted dispatched work cancellable and CAS POST /api/workspace/work/:id/cancel enforces version and lane guards', async (t) => {
  const f = setupFixture(t);
  await new Promise<void>((r) => f.server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(f.server.address() as any).port}`;

  // User queued message is NOT marked canCancelWork
  const userMsgId = 'user-q-' + randomUUID().slice(0, 8);
  f.store.enqueue(f.helperChat.id, userMsgId, 'Owner note in queue', []);
  const helperPending = pendingInputs(f.store, f.helperChat.id);
  assert.equal(helperPending.length, 1);
  assert.equal((helperPending[0] as any).canCancelWork, undefined);

  // Dispatched colleague work waiting for quota IS marked canCancelWork with workUpdatedAt
  const child = f.mail.submit(f.leadEnt.id, {
    to: f.revEnt.id,
    key: 'ui-cancel-' + randomUUID().slice(0, 8),
    text: 'Pending UI audit',
    parent: f.rootTask.id,
    cause: f.rootTask.id,
  }).work;
  const mid = f.dispatchQueuedToQuotaWait(child.id, f.revChat.id);
  const workBefore = f.mail.get(child.id);

  // Read via GET /api/conversations/:id/pending-inputs
  let pendingRes = await fetch(`${base}/api/conversations/${f.revChat.id}/pending-inputs`);
  assert.equal(pendingRes.status, 200);
  let pendingJson: any = await pendingRes.json();
  assert.equal(pendingJson.items.length, 1);
  assert.equal(pendingJson.items[0].id, mid);
  assert.equal(pendingJson.items[0].workId, child.id);
  assert.equal(pendingJson.items[0].canCancelWork, true);
  assert.equal(pendingJson.items[0].workUpdatedAt, workBefore.updatedAt);

  // Busy or historical hides canCancelWork
  f.lanes.setPumping(f.revChat.id, true);
  pendingJson = await (await fetch(`${base}/api/conversations/${f.revChat.id}/pending-inputs`)).json();
  assert.equal(pendingJson.items[0].canCancelWork, undefined);
  f.lanes.setPumping(f.revChat.id, false);

  f.historicalChats.add(f.revChat.id);
  pendingJson = await (await fetch(`${base}/api/conversations/${f.revChat.id}/pending-inputs`)).json();
  assert.equal(pendingJson.items[0].canCancelWork, undefined);
  f.historicalChats.delete(f.revChat.id);

  // Invalid CAS payload -> 400 INVALID_INPUT
  let cancelRes = await fetch(`${base}/api/workspace/work/${child.id}/cancel`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      expectedConversationId: f.revChat.id,
      expectedStatus: 'running',
      expectedMessageId: mid,
    }),
  });
  assert.equal(cancelRes.status, 400);
  assert.equal((await cancelRes.json() as any).code, 'INVALID_INPUT');

  // Wrong expectedMessageId -> 409 INCOMING_WORK_CHANGED
  cancelRes = await fetch(`${base}/api/workspace/work/${child.id}/cancel`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      expectedConversationId: f.revChat.id,
      expectedStatus: 'dispatched',
      expectedMessageId: 'wrong-message-id',
      expectedUpdatedAt: workBefore.updatedAt,
    }),
  });
  assert.equal(cancelRes.status, 409);
  const wrongMsgBody: any = await cancelRes.json();
  assert.equal(wrongMsgBody.code, 'INCOMING_WORK_CHANGED');
  assert.equal(wrongMsgBody.notAccepted, true);

  // Busy lane -> 409 BUSY
  f.lanes.setPumping(f.revChat.id, true);
  cancelRes = await fetch(`${base}/api/workspace/work/${child.id}/cancel`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      expectedConversationId: f.revChat.id,
      expectedStatus: 'dispatched',
      expectedMessageId: mid,
      expectedUpdatedAt: workBefore.updatedAt,
    }),
  });
  assert.equal(cancelRes.status, 409);
  assert.equal((await cancelRes.json() as any).code, 'BUSY');
  f.lanes.setPumping(f.revChat.id, false);

  // Valid CAS cancel -> 200 OK, resets waiting_quota -> idle, notifies both reviewer and parent lead
  f.notifications.length = 0;
  cancelRes = await fetch(`${base}/api/workspace/work/${child.id}/cancel`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      reason: 'Cancelled by owner in lane chat',
      expectedConversationId: f.revChat.id,
      expectedStatus: 'dispatched',
      expectedMessageId: mid,
      expectedUpdatedAt: workBefore.updatedAt,
    }),
  });
  assert.equal(cancelRes.status, 200);
  const okBody: any = await cancelRes.json();
  assert.equal(okBody.status, 'cancelled');
  assert.equal(f.store.message(mid)?.status, 'cancelled');
  assert.equal(f.store.get(f.revChat.id).status, 'idle');
  assert.equal(f.store.get(f.revChat.id).error, null);
  assert.ok(f.notifications.some((n) => n.id === f.revChat.id && n.list === true));
  assert.ok(f.notifications.some((n) => n.id === f.leadChat.id && n.list === true));

  // Repeated CAS cancel after state already changed -> 409 INCOMING_WORK_CHANGED
  cancelRes = await fetch(`${base}/api/workspace/work/${child.id}/cancel`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      expectedConversationId: f.revChat.id,
      expectedStatus: 'dispatched',
      expectedMessageId: mid,
      expectedUpdatedAt: workBefore.updatedAt,
    }),
  });
  assert.equal(cancelRes.status, 409);
  assert.equal((await cancelRes.json() as any).code, 'INCOMING_WORK_CHANGED');
});

test('PendingDelivery renders Cancel assignment button only for verified queued workspace_work items when post is provided', () => {
  const verifiedItem = {
    id: 'msg-q-1',
    deliveryState: 'queued',
    deliveryMode: 'immediate',
    purpose: 'workspace_work',
    workId: 'work-q-1',
    canCancelWork: true,
    workUpdatedAt: 1797780889276,
    text: 'Queued audit waiting for quota',
    reason: 'Waiting for the current runner to become available.',
  };
  const userItem = {
    id: 'msg-u-1',
    deliveryState: 'queued',
    deliveryMode: 'immediate',
    text: 'Normal owner queued message',
    reason: 'Waiting for the current runner to become available.',
  };

  const htmlWithCancel = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      {},
      React.createElement(PendingDelivery, {
        chatId: 'chat-1',
        revision: 'r1',
        api: async () => ({conversationId: 'chat-1', items: [], complete: true}),
        post: async () => ({ok: true}),
        snapshotData: {conversationId: 'chat-1', items: [verifiedItem, userItem], complete: true},
      }),
    ),
  );
  assert.match(htmlWithCancel, /pending-delivery-cancel/);
  assert.match(htmlWithCancel, /Cancel assignment/);
  assert.equal((htmlWithCancel.match(/pending-delivery-cancel/g) || []).length, 1);

  const htmlWithoutPost = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      {},
      React.createElement(PendingDelivery, {
        chatId: 'chat-1',
        revision: 'r1',
        api: async () => ({conversationId: 'chat-1', items: [], complete: true}),
        snapshotData: {conversationId: 'chat-1', items: [verifiedItem], complete: true},
      }),
    ),
  );
  assert.doesNotMatch(htmlWithoutPost, /pending-delivery-cancel/);
});
