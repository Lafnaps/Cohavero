import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {bindingToken, entities} from '../src/catalog.ts';
import {findEntitySpec} from '../src/lane-identity.ts';
import {accountQueuedInput} from '../src/account-queued-input.ts';
import {autoDispatchRequestHash, autoAdmittedInput} from '../src/harness-workflow/manual-work.ts';
import {eligibilityDecision, stopRevision, classifyLaneStop, validLaneEligibility} from '../src/lane-availability.ts';
import {incomingLaneAdmission, admitIncomingDelivery} from '../src/incoming-admission.ts';
import {nextQueued, deliveryReady} from '../src/delivery.ts';
import {observeCurrentSession} from '../src/current-session.ts';
import {projectCurrentPolicy} from '../src/current-session.ts';
import {projectLaneStatusView} from '../ui/lane-status-view.ts';
import {laneDelegation, waitingLanes} from '../src/waiting-lanes.ts';
import {createWorkspaceDispatch} from '../src/manager-dispatch-loop.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {Conversation, EntitySpec} from '../src/types.ts';
import type {CurrentSessionObservation} from '../src/current-session.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeObservation(chat: Conversation, controlRevision: string, overrides?: {pendingQuestionCount?: number; executionState?: 'absent' | 'running' | 'unknown'}): CurrentSessionObservation {
  return {
    schemaVersion: 1,
    revision: 'rev-' + controlRevision,
    controlRevision,
    observedAt: new Date().toISOString(),
    identity: {
      scope: chat.entity ? 'entity_lane' : 'personal_conversation',
      projectId: chat.project,
      entityId: chat.entityId || null,
      entityName: chat.entity,
      conversationId: chat.id,
      engine: chat.engine,
      profile: chat.profile,
      nativeSessionId: chat.nativeId,
      hostId: 'local-host',
      runId: null,
      processIncarnation: null,
    },
    execution: {
      kind: 'saved',
      state: overrides?.executionState ?? 'absent',
      reason: 'Last confirmed input completed.',
    },
    ownership: {mode: 'saved', reason: 'Last confirmed input completed.'},
    revisions: {owner: null, process: null, hostJournal: null, source: null},
    capabilities: {
      history: {status: 'supported', allowed: true, reason: 'ok'},
      send: {status: 'supported', allowed: true, reason: 'ok'},
      steer: {status: 'supported', allowed: false, reason: 'no turn'},
      interrupt: {status: 'supported', allowed: true, reason: 'ok'},
      pauseQueue: {status: 'supported', allowed: true, reason: 'ok'},
      resume: {status: 'supported', allowed: true, reason: 'ok'},
      transfer: {status: 'unsupported', allowed: false, reason: 'no run'},
    },
    policy: projectCurrentPolicy(chat, eligibilityDecision('READY')),
    attention: {
      version: 1,
      conversationId: chat.id,
      nativeSessionId: chat.nativeId,
      revision: new Date().toISOString(),
      ownerAction: 'unknown',
      waitKind: 'unknown',
      source: null,
      pendingQuestionCount: overrides?.pendingQuestionCount ?? 0,
    },
    history: {state: 'current', revision: 'r1'},
  };
}

test('G127-FIX-2: accountQueuedInput accepts verified autoDispatch work in waiting_quota and rejects tampered/stopped/manual cases', (t) => {
  const store = new Store(':memory:');
  const mail = new WorkspaceMail(store);
  t.after(() => store.close());

  const projectId = '11111111-1111-4111-8111-111111111111';
  const entityId = '22222222-2222-4222-8222-222222222222';
  const senderId = '44444444-4444-4444-8444-444444444444';
  const now = Date.now();
  store.db.prepare('CREATE TABLE IF NOT EXISTS dispatcher_meta(id TEXT PRIMARY KEY,data TEXT NOT NULL)').run();
  store.db.prepare('INSERT INTO dispatcher_meta(id,data) VALUES(?,?)').run(
    'auto_dispatch',
    JSON.stringify({enabled: true, since: now - 10000, cutoffWorkRowId: 0, updatedAt: now - 10000}),
  );

  const c = store.create({
    project: projectId,
    entity: 'Network',
    entityId,
    title: 'Network',
    cwd: '.',
    engine: 'codex',
    profile: '.codex-a',
    pool: ['.codex-a'],
    model: 'gpt-6.2-astra',
    nativeId: '55555555-5555-4555-8555-555555555555',
    status: 'waiting_quota',
    error: '.codex-a: automatic selection is disabled',
    retryAt: new Date(now + 60000).toISOString(),
  });
  const stopRev = stopRevision({laneId: c.id, projectId, lane: null, project: null, laneControl: 'open', projectControl: 'open'})!;
  const workId = randomUUID();
  const input = store.enqueue(c.id, randomUUID(), 'Audit P1 and P2', []).message;
  store.patchMessage(input.id, {role: 'system', sender: `${projectId}/Worker-Lead`, purpose: 'workspace_work', workId});
  const meta = {
    expectedStopRevision: stopRev,
    policyUpdatedAt: now - 20000,
    autoDispatchSince: now - 10000,
    cutoffWorkRowId: 0,
  };
  const autoReceipt = {
    version: 1 as const,
    workId,
    conversationId: c.id,
    inputId: input.id,
    ...meta,
    requestHash: autoDispatchRequestHash(workId, c.id, meta),
    admittedAt: new Date(now).toISOString(),
  };
  const workObj = {
    id: workId,
    key: 'network-audit',
    from: senderId,
    to: entityId,
    kind: 'task',
    text: 'Audit',
    attachments: [],
    parent: null,
    root: workId,
    depth: 1,
    status: 'dispatched',
    reason: '',
    createdAt: now,
    updatedAt: now,
    conversationId: c.id,
    messageId: input.id,
    autoDispatch: autoReceipt,
  };
  store.db.prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)')
    .run(workId, senderId, 'network-audit', entityId, null, 'dispatched', JSON.stringify(workObj));
  store.db.prepare('INSERT INTO workspace_attempts(id,work_id,data) VALUES(?,?,?)')
    .run(input.id, workId, JSON.stringify({id: input.id, workId, conversationId: c.id, status: 'queued', autoDispatch: true, createdAt: now}));

  const found = accountQueuedInput(store, store.get(c.id), input.id, stopRev);
  assert.equal(found?.id, input.id);

  // Attempt provenance mismatch (missing autoDispatch=true on attempt) must fail closed.
  store.db.prepare("UPDATE workspace_attempts SET data=json_remove(data,'$.autoDispatch') WHERE id=?").run(input.id);
  assert.throws(() => accountQueuedInput(store, store.get(c.id), input.id, stopRev), /unconfirmed/);
  store.db.prepare("UPDATE workspace_attempts SET data=json_set(data,'$.autoDispatch',json('true')) WHERE id=?").run(input.id);

  // Stale stop revision must fail closed.
  assert.throws(() => accountQueuedInput(store, store.get(c.id), input.id, 'different-stop-rev'), /unconfirmed/);

  // Disabling global auto_dispatch must revoke autoDispatch account selection immediately.
  store.db.prepare('UPDATE dispatcher_meta SET data=? WHERE id=?').run(
    JSON.stringify({enabled: false, since: now - 10000, cutoffWorkRowId: 0, updatedAt: now}),
    'auto_dispatch',
  );
  assert.throws(() => accountQueuedInput(store, store.get(c.id), input.id, stopRev), /unconfirmed/);

  // Restore auto_dispatch, then tamper requestHash -> must fail closed.
  store.db.prepare('UPDATE dispatcher_meta SET data=? WHERE id=?').run(
    JSON.stringify({enabled: true, since: now - 10000, cutoffWorkRowId: 0, updatedAt: now - 10000}),
    'auto_dispatch',
  );
  store.db.prepare("UPDATE workspace_work SET data=json_set(data,'$.autoDispatch.requestHash','badhash') WHERE id=?").run(workId);
  assert.throws(() => accountQueuedInput(store, store.get(c.id), input.id, stopRev), /unconfirmed/);
  void mail;
});

test('G127-FIX-3: pump retries waiting_quota incoming work after retryAt without self-deadlock, preserves Stop, and passes QUOTA_WAIT detail', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-quota-pump-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  const mail = new WorkspaceMail(store);
  const projectId = '11111111-1111-4111-8111-111111111111';
  const entityId = '22222222-2222-4222-8222-222222222222';
  const entityId2 = '33333333-3333-4333-8333-333333333333';
  const senderId = '44444444-4444-4444-8444-444444444444';
  const spec = {id: entityId, project: projectId, entity: 'Network', cwd: dir, engines: {codex: {profile: '.codex-a'}}} as any;
  const spec2 = {id: entityId2, project: projectId, entity: 'Network-recover', cwd: dir, engines: {codex: {profile: '.codex-a'}}} as any;
  const allSpecs: any[] = [spec, spec2];
  const dispatcher = new Dispatcher({work: dir} as any, store, {specs: () => allSpecs, changed: () => {}});
  dispatcher.setAutoDispatch(true);
  const ownerStops = new OwnerStopStore(store);
  t.after(() => {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const c = store.create({
    project: projectId,
    entity: 'Network',
    entityId,
    title: 'Network',
    cwd: dir,
    engine: 'codex',
    profile: '.codex-a',
    pool: ['.codex-a'],
    model: 'gpt-6.2-astra',
    nativeId: '55555555-5555-4555-8555-555555555555',
    status: 'completed',
  });
  mail.sync([
    {id: senderId, project: projectId, entity: 'Worker-Lead', cwd: dir, charter: 'NA.md'} as any,
    {...spec, charter: 'Network.md'},
    {...spec2, charter: 'Network2.md'},
  ]);
  const submitted = mail.submit(senderId, {to: entityId, key: 'k-quota-retry', text: 'Audit'}).work;
  const stopRev = stopRevision({laneId: c.id, projectId, lane: null, project: null, laneControl: 'open', projectControl: 'open'})!;
  const autoMeta = dispatcher.autoDispatchState();
  const mid = mail.attachAutoDispatch(submitted.id, c.id, () => {}, {
    expectedStopRevision: stopRev,
    policyUpdatedAt: 1,
    autoDispatchSince: autoMeta.since,
    cutoffWorkRowId: autoMeta.cutoffWorkRowId,
  })!;

  let accountChoiceCalls = 0;
  let accountAvailable = false;
  let availableProfile = '.codex-a';
  let sends = 0;
  let notifyCalls = 0;
  const statusHistory: string[] = [];
  const origUpdate = store.update.bind(store);
  store.update = ((id: string, patchVal: Partial<Conversation>) => {
    if (patchVal.status) statusHistory.push(patchVal.status);
    return origUpdate(id, patchVal);
  }) as typeof store.update;

  const patch = (id: string, value: Partial<Conversation>, ownerResume = false) => {
    if (!ownerResume && store.get(id).status === 'paused_by_owner' && value.status && value.status !== 'paused_by_owner') return;
    store.update(id, value);
    notifyCalls++;
  };
  const continuationStopSnapshot = (conv: Conversation) =>
    ownerStops.snapshot({...conv, project: conv.project || 'personal:' + conv.id}, {
      laneControl: conv.released ? 'released' : conv.status === 'paused_by_owner' ? 'paused' : 'open',
      projectControl: mail.projectMode(conv.project) === 'paused' ? 'paused' : 'open',
    });
  const laneStopDecision = (conv: Conversation) => {
    const snapshot = continuationStopSnapshot(conv);
    return classifyLaneStop(snapshot, {status: conv.status, released: conv.released, autoContinue: conv.autoContinue, events: []});
  };
  const lanes = new LaneRuntime();
  const ownerTasks: any = {
    current: () => undefined,
    bind: () => {},
    disposition: {beforeSend: () => true, beginSend: () => {}, nativeStarted: () => {}},
  };
  const ctx = createTestManagerContext({
    cfg: {work: dir, dispatcherEnabled: true} as any,
    store,
    workspaceMail: mail,
    ownerTasks,
    dispatcher,
    lanes,
    entitySpec: (conv) => findEntitySpec(allSpecs, conv),
    continuationStopSnapshot,
    laneStopDecision,
    notify: () => { notifyCalls++; },
    patch,
    allEntities: () => allSpecs,
    allProfiles: () => [{id: '.codex-a'}, {id: '.codex-b'}] as any,
    pool: {
      ensureAgent: async () => ({
        conversation: {},
        send: async () => {
          sends++;
          return 'turn-after-quota';
        },
      } as any),
    },
  });
  const dispatch = createWorkspaceDispatch(ctx);
  ctx.dispatch = {
    ...dispatch,
    accountChoice: () => {
      accountChoiceCalls++;
      return accountAvailable
        ? {profile: availableProfile, reason: 'Account available'}
        : {retryAt: Date.now() + 60000, reason: '.codex-a: automatic selection is disabled'};
    },
    workspaceTick: async () => {},
  };
  const turnEngine = createTurnEngine(ctx);
  ctx.turnEngine = turnEngine;
  const api = {pump: turnEngine.pump, incomingAdmission: dispatch.incomingAdmission};

  // 1. Initial pump hits disabled account -> enters waiting_quota with zero fake 'queued' flash.
  await api.pump(c.id);
  assert.equal(store.get(c.id).status, 'waiting_quota');
  assert.equal(store.get(c.id).error, '.codex-a: automatic selection is disabled');
  assert.equal(sends, 0);
  assert.equal(accountChoiceCalls, 1);
  assert.deepEqual(statusHistory, ['waiting_quota'], 'must not flash queued before accountChoice rejects');

  // QUOTA_WAIT eligibility must carry the exact account reason in detail and stay valid under validLaneEligibility.
  const adm = api.incomingAdmission(c.id, store.message(mid) || undefined);
  assert.equal(adm.allowed, false);
  assert.equal(adm.eligibility.code, 'QUOTA_WAIT');
  assert.match(adm.eligibility.detail || '', /\.codex-a: automatic selection is disabled/);
  assert.equal(validLaneEligibility(adm.eligibility), true);

  // 2. While retryAt is in the future, normal pump must not busy-spin accountChoice,
  // and forceQuotaCheck=true when still unavailable with same reason must NOT mutate conversation (0 controlRevision churn).
  await api.pump(c.id);
  assert.equal(accountChoiceCalls, 1);
  statusHistory.length = 0;
  const beforeForcedUpdatedAt = store.get(c.id).updatedAt;
  await api.pump(c.id, true);
  assert.equal(accountChoiceCalls, 2);
  assert.deepEqual(statusHistory, [], 'forceQuotaCheck with unchanged waiting_quota reason must not mutate status/controlRevision');
  assert.equal(store.get(c.id).updatedAt, beforeForcedUpdatedAt);

  // 3. After retryAt expires while account is STILL unavailable, pump re-checks without flashing queued.
  store.update(c.id, {retryAt: new Date(Date.now() - 1000).toISOString()});
  statusHistory.length = 0;
  await api.pump(c.id);
  assert.equal(accountChoiceCalls, 3);
  assert.equal(store.get(c.id).status, 'waiting_quota');
  assert.deepEqual(statusHistory, ['waiting_quota']);
  assert.equal(sends, 0);

  // 4. Owner Stop set during waiting_quota MUST still block even when account becomes available & retryAt cleared!
  accountAvailable = true;
  store.update(c.id, {retryAt: null});
  ownerStops.transitionLane(c.id, {
    scope: 'lane',
    targetId: c.id,
    expectedRevision: 0,
    operationId: 'stop-during-quota-1',
    action: 'stop',
    at: new Date().toISOString(),
  }, () => store.update(c.id, {status: 'paused_by_owner'}));
  await api.pump(c.id);
  assert.equal(sends, 0, 'Stop must always win over quota recovery');

  // 5. Fresh non-stopped conversation recovers cleanly once retryAt is cleared and account becomes available.
  const c2 = store.create({
    project: projectId,
    entity: 'Network-recover',
    entityId: entityId2,
    title: 'Network-recover',
    cwd: dir,
    engine: 'codex',
    profile: '.codex-a',
    pool: ['.codex-a'],
    model: 'gpt-6.2-astra',
    nativeId: '55555555-5555-4555-8555-555555555556',
    status: 'completed',
  });
  const w2 = mail.submit(senderId, {to: entityId2, key: 'k-quota-retry-2', text: 'Audit 2'}).work;
  const stopRev2 = stopRevision({laneId: c2.id, projectId, lane: null, project: null, laneControl: 'open', projectControl: 'open'})!;
  const mid2 = mail.attachAutoDispatch(w2.id, c2.id, () => {}, {
    expectedStopRevision: stopRev2,
    policyUpdatedAt: 1,
    autoDispatchSince: autoMeta.since,
    cutoffWorkRowId: autoMeta.cutoffWorkRowId,
  })!;
  assert.ok(mid2, 'attachAutoDispatch must succeed for fresh lane');
  accountAvailable = false;
  await api.pump(c2.id);
  assert.equal(store.get(c2.id).status, 'waiting_quota');
  assert.equal(sends, 0);

  accountAvailable = true;
  availableProfile = '.codex-a';
  // Immediate wake via forceQuotaCheck=true (as triggered by policy enable or capacityRevision) recovers even while retryAt is in the future.
  await api.pump(c2.id, true);
  assert.equal(sends, 1, 'pump(id, true) must recover waiting_quota incoming work immediately once account becomes eligible');
  assert.equal(store.message(mid2)?.status, 'accepted');
  assert.equal(store.get(c2.id).status, 'running');
});

test('G127-FIX-4: laneView surfaces waiting_quota/WorkspaceCwdMismatch and waitingLanes reports dispatched waiting_quota peer', (t) => {
  const store = new Store(':memory:');
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  t.after(() => store.close());

  const projectId = '11111111-1111-4111-8111-111111111111';
  const netSpec: any = {
    id: '22222222-2222-4222-8222-222222222222',
    project: projectId,
    entity: 'Network',
    title: 'Network',
    cwd: '.',
    charter: 'Network.md',
    lastEngine: 'codex',
    engines: {codex: {profile: '.codex-a', sessionId: 'nat-net'}},
  };
  const routerSpec: any = {
    id: '33333333-3333-4333-8333-333333333333',
    project: projectId,
    entity: 'Router',
    title: 'Router',
    cwd: '.',
    charter: 'Router.md',
    lastEngine: 'codex',
    engines: {codex: {profile: '.codex-work', sessionId: 'nat-router'}},
  };
  const advSpec: any = {
    id: '44444444-4444-4444-8444-444444444444',
    project: projectId,
    entity: 'Worker-Lead',
    title: 'Worker-Lead',
    cwd: '.',
    charter: 'Worker-Lead.md',
    lastEngine: 'gemini',
    engines: {gemini: {profile: '.gemini', sessionId: 'nat-adv'}},
  };
  mail.sync([advSpec, netSpec, routerSpec]);

  const now = new Date().toISOString();
  // 1. Network in waiting_quota must NOT collapse to idle/'Ready'.
  const netChat = store.create({
    project: projectId,
    entity: 'Network',
    entityId: netSpec.id,
    title: 'Network',
    cwd: '.',
    engine: 'codex',
    profile: '.codex-a',
    nativeId: 'nat-net',
    status: 'waiting_quota',
    error: '.codex-a: automatic selection is disabled',
  });
  const netObs = observeCurrentSession({
    spec: netSpec,
    conversation: netChat,
    active: null,
    observedAt: now,
    localHostId: 'host-alpha',
    managed: false,
    policy: projectCurrentPolicy(netChat, eligibilityDecision('QUOTA_WAIT', null, netChat.error!)),
    attention: store.ownerAttention.project(netChat, []),
  });
  assert.equal(netObs.laneView?.runState, 'waiting_children');
  assert.equal(netObs.laneView?.label, 'Waiting for quota');
  assert.equal(netObs.laneView?.reason, '.codex-a: automatic selection is disabled');
  const netUi = projectLaneStatusView(netObs, netChat);
  assert.equal(netUi.kind, 'waiting');
  assert.equal(netUi.treeKind, 'waiting');
  assert.equal(netUi.waitKind, 'technical');
  assert.equal(netUi.label, 'Waiting for quota');

  // 2. Router in waiting_owner with RUN binding error must surface exact error and canClearCheck=true.
  const routerChat = store.create({
    project: projectId,
    entity: 'Router',
    entityId: routerSpec.id,
    title: 'Router',
    cwd: '.',
    engine: 'codex',
    profile: '.codex-work',
    nativeId: 'nat-router',
    status: 'waiting_owner',
    error: 'Reply received, but RUN binding requires verification: WorkspaceCwdMismatch',
    runFile: 'C:\\runs\\router.json',
  });
  const routerObs = observeCurrentSession({
    spec: routerSpec,
    conversation: routerChat,
    active: null,
    observedAt: now,
    localHostId: 'host-alpha',
    managed: false,
    policy: projectCurrentPolicy(routerChat, eligibilityDecision('READY')),
    attention: store.ownerAttention.project(routerChat, []),
  });
  assert.equal(routerObs.laneView?.runState, 'waiting_input');
  assert.match(routerObs.laneView?.reason || '', /WorkspaceCwdMismatch/);
  assert.match(routerObs.laneView?.ownerDetail || '', /WorkspaceCwdMismatch/);

  // 3. Parent Worker-Lead waiting on dispatched Network chat in waiting_quota sees executionStatus='waiting_quota'.
  const advChat = store.create({
    project: projectId,
    entity: 'Worker-Lead',
    entityId: advSpec.id,
    title: 'Worker-Lead',
    cwd: '.',
    engine: 'gemini',
    profile: '.gemini',
    nativeId: 'nat-adv',
    status: 'completed',
  });
  const ownerIn = store.enqueue(advChat.id, randomUUID(), 'Run audit', []).message;
  store.patchMessage(ownerIn.id, {status: 'accepted', nativeTurnId: 'gem-1'});
  const rootTask = tasks.bind(advChat.id, ownerIn.id)!;
  const netDisp = new Dispatcher({work: '.'} as any, store, {specs: () => [netSpec], changed: () => {}});
  netDisp.setAutoDispatch(true);
  const netAuto = netDisp.autoDispatchState();
  const child = mail.submit(advSpec.id, {to: netSpec.id, key: 'child-net-quota', text: 'Audit', parent: rootTask.id}).work;
  const stopRevNet = stopRevision({laneId: netChat.id, projectId, lane: null, project: null, laneControl: 'open', projectControl: 'open'})!;
  const childMid = mail.attachAutoDispatch(child.id, netChat.id, () => {}, {
    expectedStopRevision: stopRevNet,
    policyUpdatedAt: 1,
    autoDispatchSince: netAuto.since,
    cutoffWorkRowId: netAuto.cutoffWorkRowId,
  })!;
  assert.ok(childMid, 'attachAutoDispatch must succeed for Network peer');
  // Simulate pump() hitting disabled account after auto-dispatch attached the queued work:
  store.update(netChat.id, {status: 'waiting_quota', error: '.codex-a: automatic selection is disabled'});
  tasks.report(advChat.id, {status: 'waiting_children', summary: 'Waiting for Network'});
  store.patchMessage(ownerIn.id, {status: 'completed', completionPending: false});
  tasks.finished(advChat.id, ownerIn.id, 'completed');
  store.update(advChat.id, {status: 'completed'});

  const wf = waitingLanes(store, store.get(advChat.id));
  assert.equal(wf?.lanes.length, 1);
  assert.equal(wf?.lanes[0].workId, child.id);
  assert.equal(wf?.lanes[0].status, 'dispatched');
  assert.equal(wf?.lanes[0].executionStatus, 'waiting_quota');
  const del = laneDelegation(store, store.get(advChat.id));
  assert.equal(del?.waitingOn?.lanes[0].executionStatus, 'waiting_quota');
});
