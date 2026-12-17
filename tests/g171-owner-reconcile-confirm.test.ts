import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {PassThrough} from 'node:stream';

import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {createReconciler} from '../src/manager-reconcile.ts';
import {createSessionProjector} from '../src/manager-session-projection.ts';
import {handleManagerChatControlRoute} from '../src/manager-chat-control-routes.ts';
import {evaluateOwnerReconcileConfirm} from '../src/owner-reconcile-confirm.ts';
import {laneResumeBlocker} from '../src/incoming-admission.ts';
import {classifyLaneStop, stopRevision} from '../src/lane-availability.ts';
import {hasUnknownTaskDispatch} from '../src/task-disposition.ts';
import {projectLaneStatusView} from '../ui/lane-status-view.ts';
import {describeStatusBanner} from '../ui/status-banner.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function makeFixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g171-'));
  const cleanups: Array<() => void> = [];
  t.after(() => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        cleanups[i]();
      } catch {}
    }
    fs.rmSync(root, {recursive: true, force: true});
  });

  const store = new Store(path.join(root, 'workspace.sqlite'));
  cleanups.push(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  let pumpCalls = 0;
  let projectStopped = false;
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
    testMode: true,
  };

  const conv = store.create({
    title: 'Worker-Dev',
    project: '',
    entity: '',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  const nativeId = randomUUID();
  store.update(conv.id, {
    nativeId,
    executionBinding: {
      nativeSessionId: nativeId,
      engine: 'gemini',
      profile: '.gemini',
      executionHostId: null,
      pendingInputId: null,
      previousTurnId: null,
    },
  });

  const stopSnapshotFor = (c: any) => ({
    laneId: c.id,
    projectId: c.project || 'personal:' + c.id,
    lane: c.ownerStop || null,
    project: projectStopped
      ? {
          version: 1 as const,
          scope: 'project' as const,
          targetId: c.project || 'personal:' + c.id,
          revision: 1,
          previousRevision: 0,
          stopped: true,
          operationId: 'proj-stop-12345678',
          action: 'stop' as const,
          at: new Date().toISOString(),
          source: 'owner_http' as const,
        }
      : null,
    laneControl: (c.released ? 'released' : c.status === 'paused_by_owner' ? 'paused' : 'open') as 'open' | 'paused' | 'released',
    projectControl: (projectStopped ? 'paused' : 'open') as 'open' | 'paused',
  });

  const ctx = createTestManagerContext({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    body: async (req: any) => {
      let text = '';
      for await (const chunk of req) text += String(chunk);
      return text ? JSON.parse(text) : {};
    },
    event: (id, type, title, value = {}) => {
      store.event(id, type, title, value);
    },
    patch: (id, value) => store.update(id, value),
    isProjectStopped: () => projectStopped,
    continuationStopSnapshot: (c) => stopSnapshotFor(c),
    continuationStopRevision: (c) => stopRevision(stopSnapshotFor(c)),
    resumeExecutionBlocker: (c, options) => {
      const pending = store.pendingInputMetadata(c.id);
      const works = mail.activeWorksForConversation(c.id);
      return laneResumeBlocker(c, pending, works, stopRevision(stopSnapshotFor(c)), {
        busy: ctx.lanes.isBusy(c.id, {ignoreChanging: !!options?.ownPreparation}),
      });
    },
    laneStopDecision: (c, _manual, precomputed, options) => {
      const stopped = classifyLaneStop(stopSnapshotFor(c), {
        status: c.status,
        released: c.released,
        autoContinue: c.autoContinue,
        events: [],
      });
      return stopped && ['OWNER_LANE_STOP', 'SESSION_RELEASED', 'MODEL_CHANGED'].includes(stopped.code)
        ? (precomputed !== undefined ? precomputed : ctx.resumeExecutionBlocker(c, options)) || stopped
        : stopped;
    },
    turnEngine: {
      pump: () => {
        pumpCalls++;
      },
      finish: async () => {},
    } as any,
  });
  ctx.sessions = createSessionProjector(ctx);
  ctx.reconciler = createReconciler(ctx);

  async function postControl(action: string, payload: unknown) {
    const req: any = new PassThrough();
    req.method = 'POST';
    req.url = `/api/conversations/${conv.id}/${action}`;
    req.headers = {'content-type': 'application/json'};
    req.end(JSON.stringify(payload));
    let statusCode = 200;
    let bodyText = '';
    const res: any = {
      statusCode: 200,
      headers: {} as Record<string, string>,
      setHeader(k: string, v: string) {
        this.headers[k.toLowerCase()] = String(v);
      },
      writeHead(code: number, headers?: Record<string, string>) {
        statusCode = code;
        this.statusCode = code;
        if (headers) {
          for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = String(v);
        }
      },
      end(chunk?: string | Buffer) {
        if (chunk) bodyText += String(chunk);
      },
    };
    try {
      const handled = await handleManagerChatControlRoute(
        req,
        res,
        ['api', 'conversations', conv.id, action],
        conv.id,
        store.get(conv.id),
        ctx,
      );
      return {handled, status: statusCode, body: bodyText ? JSON.parse(bodyText) : null};
    } catch (err: any) {
      return {
        handled: true,
        status: err?.status || 500,
        body: {error: err?.message || String(err), code: err?.code},
      };
    }
  }

  return {
    root,
    store,
    mail,
    ownerTasks,
    ctx,
    conv,
    nativeId,
    postControl,
    getPumpCalls: () => pumpCalls,
    setProjectStopped: (v: boolean) => {
      projectStopped = v;
    },
  };
}

test('G171: Worker-Dev silence-timeout deadlock: reconcile stop + restart preserves detail, confirm-reconcile unlocks without auto-replay', async (t) => {
  const fx = makeFixture(t);
  const {store, ctx, conv, nativeId, postControl} = fx;

  // 1. Enqueue user message in accepted state + orphaned streaming assistant draft + silence timeout event.
  const msgId = randomUUID();
  const turnId = 'gemini-' + msgId;
  store.enqueue(conv.id, msgId, 'Run smoke_s3.log and finish stage 3', []);
  store.patchMessage(msgId, {
    status: 'accepted',
    nativeTurnId: turnId,
    turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: turnId, inputId: msgId},
  });
  const orphanDraftId = `native-gemini-${msgId}-assistant-2`;
  const draft = store.reply(conv.id, orphanDraftId, 'Waiting for task-8552 to finish...', 'streaming');
  store.patchMessage(draft.id, {nativeTurnId: turnId, authorKind: 'primary'});

  store.event(conv.id, 'native', 'gemini/silence_timeout', {
    sessionId: nativeId,
    inputId: msgId,
    turnId,
    timeoutMs: 1800000,
    mode: 'tool_active',
    openToolCount: 1,
    backgroundTaskCount: 0,
  });
  store.update(conv.id, {
    status: 'reconciling',
    error: 'Gemini prompt silent for 1800000ms; outcome unknown',
    autoContinue: true,
    currentExecution: {
      version: 1,
      conversationId: conv.id,
      nativeSessionId: nativeId,
      turnId,
      inputId: msgId,
      phase: 'finished',
      startedAt: null,
      startStatus: 'unavailable',
      startSource: null,
      precision: null,
      dispatchedAt: new Date().toISOString(),
    },
  });

  // Before reconcile has run, confirm-reconcile MUST be denied (forces "Reconcile history" first).
  const preObs = await ctx.sessions.currentSessionForConversation(store.get(conv.id), true);
  assert.equal(preObs.capabilities.send.allowed, false);
  assert.equal(preObs.laneView?.ownerReconcileConfirm, undefined);
  const earlyRes = await postControl('confirm-reconcile', {
    expectedMessageIds: [msgId],
    expectedControlRevision: preObs.controlRevision,
  });
  assert.equal(earlyRes.status, 409);
  assert.equal(earlyRes.body?.code, 'CONFIRM_RECONCILE_DENIED');
  assert.equal(store.message(msgId)?.status, 'accepted');

  // 2. Run reconcile() with frozen transcript showing unfinished background task-8552.
  ctx.pool = {
    ensureAgent: async () => ({
      read: async () => ({
        thread: {
          id: nativeId,
          turns: [
            {
              id: turnId,
              status: 'interrupted',
              items: [
                {type: 'userMessage', id: msgId, clientId: msgId, content: [{type: 'text', text: 'Run smoke_s3.log'}]},
                {type: 'toolCall', id: 'tc-1', name: 'task-8552', status: 'inProgress'},
              ],
            },
          ],
        },
      }),
    }),
  } as any;
  await ctx.reconciler.reconcile(conv.id, true);

  assert.equal(store.get(conv.id).status, 'waiting_owner');
  assert.equal(store.message(msgId)?.status, 'accepted');

  // After reconcile stopped, ownerReconcileConfirm MUST be allowed with exact detail.
  const waitingObs = await ctx.sessions.currentSessionForConversation(store.get(conv.id), true);
  assert.equal(waitingObs.capabilities.send.allowed, false);
  assert.equal(waitingObs.laneView?.ownerReconcileConfirm?.allowed, true);
  assert.deepEqual(waitingObs.laneView?.ownerReconcileConfirm?.messageIds, [msgId]);
  assert.match(waitingObs.laneView?.ownerReconcileConfirm?.detail || '', /task-8552/);

  // 3. Simulate manager restart (reconcileOnStartup flips waiting_owner + accepted back to reconciling).
  ctx.reconciler.reconcileOnStartup();
  assert.equal(store.get(conv.id).status, 'reconciling');
  assert.match(store.get(conv.id).error || '', /Manager restarted/);

  // Attach an idle agent BEFORE capturing the current observation (matching live reconcile state).
  let idleAgentClosed = false;
  ctx.lanes.setAgent(conv.id, {
    close: async () => {
      idleAgentClosed = true;
    },
  } as any);

  // Even after restart, ownerReconcileConfirm stays allowed AND surfaces the saved task-8552 reason!
  const restartedObs = await ctx.sessions.currentSessionForConversation(store.get(conv.id), true);
  assert.equal(restartedObs.capabilities.send.allowed, false);
  assert.equal(restartedObs.laneView?.ownerReconcileConfirm?.allowed, true);
  assert.deepEqual(restartedObs.laneView?.ownerReconcileConfirm?.messageIds, [msgId]);
  assert.match(restartedObs.laneView?.ownerReconcileConfirm?.detail || '', /task-8552/);

  // 4. Confirm reconcile via HTTP route.
  const confirmRes = await postControl('confirm-reconcile', {
    expectedMessageIds: [msgId],
    expectedControlRevision: restartedObs.controlRevision,
  });
  assert.equal(confirmRes.status, 200);
  assert.equal(confirmRes.body?.ok, true);
  assert.deepEqual(confirmRes.body?.confirmedMessageIds, [msgId]);
  assert.deepEqual(confirmRes.body?.closedStreamingIds, [orphanDraftId]);
  assert.equal(idleAgentClosed, true);

  // Verify DB state, zero auto-replay, and unlocked send capability.
  assert.equal(store.get(conv.id).status, 'idle');
  assert.equal(store.get(conv.id).error, null);
  assert.equal(store.get(conv.id).autoContinue, false);
  assert.equal(store.message(msgId)?.status, 'owner_reconciled');
  assert.equal(store.message(orphanDraftId)?.status, 'interrupted');
  assert.equal(fx.getPumpCalls(), 0, 'confirm-reconcile must NEVER auto-replay or pump');

  const unlockedObs = await ctx.sessions.currentSessionForConversation(store.get(conv.id), true);
  assert.equal(unlockedObs.capabilities.send.allowed, true);
  assert.equal(unlockedObs.capabilities.resume.allowed, true);
  assert.equal(unlockedObs.laneView?.ownerReconcileConfirm, undefined);
  assert.equal(unlockedObs.laneView?.runState, 'idle');

  const auditRow = store.db
    .prepare(
      `SELECT title, body FROM events WHERE conversation_id=? AND type='recovery' AND title='Owner confirmed reconciliation of interrupted turn' ORDER BY seq DESC LIMIT 1`,
    )
    .get(conv.id) as {title: string; body: string} | undefined;
  assert.ok(auditRow);
  const auditBody = JSON.parse(auditRow.body);
  assert.deepEqual(auditBody.confirmedMessageIds, [msgId]);
  assert.match(auditBody.reason, /task-8552/);
});

test('G171: backwards compatibility with legacy recovery event lacking messageIds (exact live Worker-Dev event shape)', async (t) => {
  const fx = makeFixture(t);
  const {store, ctx, conv} = fx;

  const msgId = randomUUID();
  store.enqueue(conv.id, msgId, 'Continue stage 3', []);
  store.patchMessage(msgId, {status: 'accepted', createdAt: '2026-12-15T19:59:43.130Z'});

  // Legacy event saved before G171 (no messageIds field in body, timestamp after msg createdAt).
  store.db
    .prepare(`INSERT INTO events(conversation_id,type,title,body,created_at) VALUES(?,?,?,?,?)`)
    .run(
      conv.id,
      'recovery',
      'Automatic retry stopped',
      JSON.stringify({
        reason: 'Gemini turn interrupted after silence timeout (30 min; active background task: task-8552; open tools: 1).',
        taskId: '11111111-1111-4111-8111-111111111111',
      }),
      '2026-12-15T20:53:18.899Z',
    );
  store.update(conv.id, {
    status: 'reconciling',
    error: 'Manager restarted. Native history reconciliation is required before continuing.',
  });

  const obs = await ctx.sessions.currentSessionForConversation(store.get(conv.id), true);
  assert.equal(obs.laneView?.ownerReconcileConfirm?.allowed, true);
  assert.deepEqual(obs.laneView?.ownerReconcileConfirm?.messageIds, [msgId]);
  assert.match(obs.laneView?.ownerReconcileConfirm?.detail || '', /task-8552/);
});

test('G171: fail-closed guards reject Stop, project Stop, incoming colleague work, completionPending, steer_uncertain, and stale CAS', async (t) => {
  const fx = makeFixture(t);
  const {store, ctx, conv, postControl, setProjectStopped} = fx;

  const msgId = randomUUID();
  store.enqueue(conv.id, msgId, 'Fix tests', []);
  store.patchMessage(msgId, {status: 'accepted'});
  store.update(conv.id, {
    status: 'waiting_owner',
    error: 'An operation with an unconfirmed outcome remains after the disconnect.',
  });

  const baseObs = await ctx.sessions.currentSessionForConversation(store.get(conv.id), true);
  assert.equal(baseObs.laneView?.ownerReconcileConfirm?.allowed, true);

  // 1. Stale controlRevision -> 409 REVISION_CHANGED
  const staleRev = await postControl('confirm-reconcile', {
    expectedMessageIds: [msgId],
    expectedControlRevision: 'stale-revision',
  });
  assert.equal(staleRev.status, 409);
  assert.equal(staleRev.body?.code, 'REVISION_CHANGED');

  // 2. Wrong expectedMessageIds -> 409 RECONCILE_MESSAGES_CHANGED
  const wrongMsg = await postControl('confirm-reconcile', {
    expectedMessageIds: ['other-message-id'],
    expectedControlRevision: baseObs.controlRevision,
  });
  assert.equal(wrongMsg.status, 409);
  assert.equal(wrongMsg.body?.code, 'RECONCILE_MESSAGES_CHANGED');

  // 3. Invalid empty payload -> 400 INVALID_INPUT
  const badBody = await postControl('confirm-reconcile', {expectedMessageIds: []});
  assert.equal(badBody.status, 400);
  assert.equal(badBody.body?.code, 'INVALID_INPUT');

  // 4. Lane Stop -> 409 CONFIRM_RECONCILE_DENIED + zero idleAgent.close() side effects!
  let closedDuringStop = false;
  ctx.lanes.setAgent(conv.id, {
    close: async () => {
      closedDuringStop = true;
    },
  } as any);
  store.update(conv.id, {
    ownerStop: {
      version: 1,
      scope: 'lane',
      targetId: conv.id,
      revision: 1,
      previousRevision: 0,
      stopped: true,
      operationId: 'op-stop-12345678',
      action: 'stop',
      at: new Date().toISOString(),
      source: 'owner_http',
    },
  });
  const stoppedObs = await ctx.sessions.currentSessionForConversation(store.get(conv.id), true);
  assert.equal(stoppedObs.laneView?.ownerReconcileConfirm, undefined);
  const stopRes = await postControl('confirm-reconcile', {
    expectedMessageIds: [msgId],
    expectedControlRevision: stoppedObs.controlRevision,
  });
  assert.equal(stopRes.status, 409);
  assert.equal(stopRes.body?.code, 'CONFIRM_RECONCILE_DENIED');
  assert.equal(closedDuringStop, false, 'Denied confirm-reconcile on Stop must do 0 agent.close() side effects');
  store.update(conv.id, {ownerStop: undefined});
  ctx.lanes.deleteAgent(conv.id);

  // 5. Project Stop -> denied
  setProjectStopped(true);
  const projStoppedObs = await ctx.sessions.currentSessionForConversation(store.get(conv.id), true);
  assert.equal(projStoppedObs.laneView?.ownerReconcileConfirm, undefined);
  const projStopRes = await postControl('confirm-reconcile', {
    expectedMessageIds: [msgId],
    expectedControlRevision: projStoppedObs.controlRevision,
  });
  assert.equal(projStopRes.status, 409);
  setProjectStopped(false);

  // 6. Blocking incoming colleague work (uncertain) -> denied
  const incWorkId = randomUUID();
  store.db
    .prepare(
      `INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)`,
    )
    .run(
      incWorkId,
      'other-entity',
      'k-' + incWorkId,
      'ent-worker-dev',
      null,
      'uncertain',
      JSON.stringify({
        id: incWorkId,
        key: 'k-' + incWorkId,
        fingerprint: createHash('sha256').update(incWorkId).digest('hex'),
        from: 'other-entity',
        to: 'ent-worker-dev',
        kind: 'task',
        origin: 'workspace',
        text: 'Colleague assignment',
        title: 'Colleague assignment',
        attachments: [],
        parent: null,
        replyTo: null,
        root: incWorkId,
        depth: 1,
        status: 'uncertain',
        reason: 'Assignment reconciliation required',
        createdAt: Date.now() - 1000,
        updatedAt: Date.now(),
        conversationId: conv.id,
      }),
    );
  const incEval = evaluateOwnerReconcileConfirm({
    store,
    conversation: store.get(conv.id),
    externalActive: false,
    shuttingDown: false,
    busy: false,
    hasLiveRequest: false,
    stopped: false,
    blockingIncomingWorks: fx.mail.blockingIncomingWorks(conv.id),
    activeIncomingWorks: fx.mail.activeWorksForConversation(conv.id),
  });
  assert.equal(incEval.allowed, false);
  assert.match(incEval.denyReason || '', /incoming colleague work/i);
  store.db.prepare(`DELETE FROM workspace_work WHERE id=?`).run(incWorkId);

  // 7. completionPending -> denied
  store.patchMessage(msgId, {status: 'completed', completionPending: true});
  const cpEval = evaluateOwnerReconcileConfirm({
    store,
    conversation: store.get(conv.id),
    externalActive: false,
    shuttingDown: false,
    busy: false,
    hasLiveRequest: false,
    stopped: false,
    blockingIncomingWorks: [],
  });
  assert.equal(cpEval.allowed, false);
  assert.match(cpEval.denyReason || '', /Reconcile history/i);

  // 8. steer_uncertain -> denied
  store.patchMessage(msgId, {status: 'steer_uncertain', completionPending: false});
  const steerEval = evaluateOwnerReconcileConfirm({
    store,
    conversation: store.get(conv.id),
    externalActive: false,
    shuttingDown: false,
    busy: false,
    hasLiveRequest: false,
    stopped: false,
    blockingIncomingWorks: [],
  });
  assert.equal(steerEval.allowed, false);
  assert.match(steerEval.denyReason || '', /steer/i);

  // 9. APPLICATION_UNKNOWN -> denied
  store.patchMessage(msgId, {status: 'accepted'});
  store.update(conv.id, {error: 'Continuation held: application_or_effect_state_unknown'});
  const appEval = evaluateOwnerReconcileConfirm({
    store,
    conversation: store.get(conv.id),
    externalActive: false,
    shuttingDown: false,
    busy: false,
    hasLiveRequest: false,
    stopped: false,
    blockingIncomingWorks: [],
  });
  assert.equal(appEval.allowed, false);
  assert.match(appEval.denyReason || '', /application state/i);
});

test('G171: confirm-reconcile clears unknown taskDispatch on interrupted ownerContinuation + UI validation & banner key', async (t) => {
  const fx = makeFixture(t);
  const {store, ctx, conv, postControl} = fx;

  const taskId = randomUUID();
  const dispatchId = 'task-step-' + createHash('sha256').update(taskId).digest('hex').slice(0, 24);
  const taskWork: any = {
    id: taskId,
    key: 'input-' + randomUUID(),
    fingerprint: createHash('sha256').update(taskId).digest('hex'),
    from: 'chat:' + conv.id,
    to: 'ent-worker-dev',
    kind: 'task',
    origin: 'chat',
    text: 'Execute task',
    title: 'Task',
    attachments: [],
    parent: null,
    replyTo: null,
    root: taskId,
    depth: 0,
    reason: '',
    createdAt: Date.now() - 10000,
    updatedAt: Date.now() - 1000,
    conversationId: conv.id,
    messageId: dispatchId,
    status: 'running',
    taskDisposition: {
      version: 1,
      dispatches: 1,
      dispatch: {
        version: 1,
        taskId,
        id: dispatchId,
        sourceInputId: 'src-1',
        sourceTurnId: 'turn-1',
        text: 'Continue next step',
        state: 'unknown',
      },
    },
  };
  store.db
    .prepare(`INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)`)
    .run(taskId, taskWork.from, taskWork.key, taskWork.to, null, 'running', JSON.stringify(taskWork));

  store.enqueue(conv.id, dispatchId, 'Continue next step', [], {
    role: 'system',
    sender: 'AgentWorkspace · task',
  });
  store.patchMessage(dispatchId, {
    status: 'accepted',
    taskId,
    nativeTurnId: 'gemini-' + dispatchId,
    taskDispatch: {
      version: 1,
      taskId,
      id: dispatchId,
      sourceInputId: 'src-1',
      sourceTurnId: 'turn-1',
      state: 'unknown',
    },
  });
  store.update(conv.id, {
    activeTaskId: taskId,
    status: 'waiting_owner',
    error: 'Service continuation held: tool outcome unconfirmed.',
  });

  const obs = await ctx.sessions.currentSessionForConversation(store.get(conv.id), true);
  assert.equal(obs.laneView?.ownerReconcileConfirm?.allowed, true);

  // Verify UI lane-status-view & status-banner accept valid ownerReconcileConfirm and change banner key.
  const chatView = {id: conv.id, project: conv.project, entity: conv.entity, status: 'waiting_owner', currentSession: obs};
  const statusView = projectLaneStatusView(obs, chatView);
  assert.equal(statusView.kind, 'help');
  assert.equal(statusView.server?.ownerReconcileConfirm?.allowed, true);
  const bannerWithConfirm = describeStatusBanner(chatView, obs);
  assert.equal(bannerWithConfirm.control.kind, 'help');
  const obsWithoutConfirm = {
    ...obs,
    laneView: {...obs.laneView!, ownerReconcileConfirm: undefined},
  };
  const bannerWithoutConfirm = describeStatusBanner({...chatView, currentSession: obsWithoutConfirm}, obsWithoutConfirm);
  assert.notEqual(bannerWithConfirm.key, bannerWithoutConfirm.key);

  // Malformed ownerReconcileConfirm must fail closed into syncing.
  const malformedObs = {
    ...obs,
    laneView: {...obs.laneView!, ownerReconcileConfirm: {allowed: 'yes', messageIds: [123]} as any},
  };
  assert.equal(projectLaneStatusView(malformedObs, chatView).kind, 'syncing');

  // Execute confirm-reconcile and verify unknown taskDispatch is transitioned to cancelled!
  const res = await postControl('confirm-reconcile', {
    expectedMessageIds: [dispatchId],
    expectedControlRevision: obs.controlRevision,
  });
  assert.equal(res.status, 200);
  const updatedWork = fx.mail.get(taskId);
  assert.equal(hasUnknownTaskDispatch(updatedWork.taskDisposition), false);
  assert.equal(store.message(dispatchId)?.status, 'owner_reconciled');
});
