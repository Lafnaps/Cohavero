import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.ts';
import { WorkspaceMail } from '../src/workspace-mail.ts';
import { OwnerTasks } from '../src/owner-tasks.ts';
import { WorkspaceInsights } from '../src/workspace-insights.ts';
import { waitingLanes } from '../src/waiting-lanes.ts';
import { readWorkspaceSummary } from '../src/workspace-summary.ts';
import { observeCurrentSession, projectCurrentPolicy } from '../src/current-session.ts';
import { eligibilityDecision } from '../src/lane-availability.ts';
import { settingsIdentity } from '../src/execution-settings.ts';
import { mergeAttention, ownerAttention, validAttention } from '../ui/attention-state.ts';

function setupEnv(t: any) {
  const store = new Store(':memory:');
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const insights = new WorkspaceInsights(store, mail);
  t.after(() => {
    insights.close();
    store.close();
  });

  const netId = randomUUID();
  const androidId = randomUUID();
  mail.sync([
    { id: netId, project: 'InfraDemo', entity: 'Infra-Lead', cwd: '.', defaultEngine: 'gemini', lastEngine: 'gemini', engines: { gemini: { profile: '.gemini', sessionId: 'nat-net' } } } as any,
    { id: androidId, project: 'MobileDemo', entity: 'Mobile-Worker', cwd: '.', defaultEngine: 'codex', lastEngine: 'codex', engines: { codex: { profile: '.codex-work', sessionId: 'nat-mobile' } } } as any,
  ]);

  const netChat = store.create({
    project: 'InfraDemo',
    entity: 'Infra-Lead',
    entityId: netId,
    title: 'Infra-Lead',
    cwd: '.',
    engine: 'gemini',
    profile: '.gemini',
    nativeId: 'nat-net',
    status: 'waiting_children',
  });
  const androidChat = store.create({
    project: 'MobileDemo',
    entity: 'Mobile-Worker',
    entityId: androidId,
    title: 'Mobile-Worker',
    cwd: '.',
    engine: 'codex',
    profile: '.codex-work',
    nativeId: 'nat-mobile',
    status: 'completed',
  });

  return { store, mail, ownerTasks, insights, netId, androidId, netChat, androidChat };
}

function finishWaitingOwnerWork(
  store: Store,
  mail: WorkspaceMail,
  chatId: string,
  workId: string,
  summary: string,
  waitFor: 'owner' | 'external' = 'owner',
) {
  const c = store.get(chatId);
  const mid = 'in-' + randomUUID();
  const turnId = 'turn-' + randomUUID();
  const work = mail.get(workId);
  const isChatOrigin = work.origin === 'chat';
  store.enqueue(chatId, mid, work.text || 'task', [], {
    role: isChatOrigin ? 'user' : 'system',
    ...(isChatOrigin ? { taskId: workId } : { purpose: 'workspace_work', workId }),
  });
  store.patchMessage(mid, {
    status: 'completed',
    completionPending: false,
    nativeTurnId: turnId,
  });
  const identity = settingsIdentity(store.get(chatId));
  mail.save({
    ...work,
    status: 'waiting_owner',
    conversationId: chatId,
    messageId: mid,
    reason: summary,
    report: {
      status: 'waiting_owner',
      waitFor,
      summary,
      nextStep: '',
      attachments: [],
      messageId: mid,
      turnId,
      settingsIdentity: identity,
    },
  });
  store.update(chatId, {
    status: 'completed',
    error: null,
    ...(isChatOrigin ? { activeTaskId: workId } : {}),
    currentExecution: {
      version: 1,
      conversationId: chatId,
      inputId: mid,
      nativeSessionId: c.nativeId!,
      turnId,
      phase: 'finished',
      startStatus: 'known',
      startSource: 'native_turn_started_at',
      startedAt: '2026-12-01T19:00:00.000Z',
      precision: 'seconds',
    },
  });
  store.ownerAttention.commit(mail.get(workId), store.message(mid)!, 'completed');
  return { mid, turnId };
}

test('delegated child waiting_owner does not duplicate yellow owner gate on child lane while preserving parent waitingLanes waitFor', (t) => {
  const { store, mail, ownerTasks, insights, netId, androidId, netChat, androidChat } = setupEnv(t);

  // Parent owner task on Infra-Lead waiting for delegated Mobile-Worker child
  const parentTask = ownerTasks.create(netChat.id, 'key-net-root', 'Rollout Relay-Demo', 'Install controller on Device-Alpha');
  const parentMid = 'in-parent-' + parentTask.id;
  store.enqueue(netChat.id, parentMid, 'Install controller', [], { role: 'user', taskId: parentTask.id });
  store.patchMessage(parentMid, { status: 'completed', completionPending: false, nativeTurnId: 'turn-parent' });
  mail.save({
    ...mail.get(parentTask.id),
    status: 'waiting_children',
    conversationId: netChat.id,
    messageId: parentMid,
  });
  store.update(netChat.id, { activeTaskId: parentTask.id, status: 'waiting_children' });

  // Delegated child work from Infra-Lead -> Mobile-Worker
  const child = mail.submit(netId, {
    to: androidId,
    key: 'wave2-mobile-' + randomUUID(),
    text: 'Wave 2: install controller on Device-Alpha',
    parent: parentTask.id,
  }).work;
  finishWaitingOwnerWork(
    store,
    mail,
    androidChat.id,
    child.id,
    'Dedicated USB or Lab Wi-Fi is required on Device-Alpha.',
    'owner',
  );

  // 1) Mobile-Worker itself must NOT show waiting_owner / Waiting for you / needs_check!
  const freshAndroid = store.get(androidChat.id);
  const childAttention = store.ownerAttention.project(freshAndroid, []);
  assert.equal(childAttention.ownerAction, 'none');
  assert.equal(childAttention.waitKind, null);

  const androidSpec: any = {
    id: androidId,
    project: 'MobileDemo',
    entity: 'Mobile-Worker',
    lastEngine: 'codex',
    engines: { codex: { profile: '.codex-work', sessionId: 'nat-mobile' } },
  };
  const androidObs = observeCurrentSession({
    spec: androidSpec,
    conversation: freshAndroid,
    active: null,
    managed: true,
    managedRunning: false,
    localHostId: 'host-alpha',
    observedAt: '2026-12-01T19:15:00.000Z',
    policy: projectCurrentPolicy(freshAndroid, eligibilityDecision('READY')),
    attention: childAttention,
  });
  assert.equal(androidObs.laneView?.runState, 'idle');
  assert.equal(androidObs.laneView?.ownerRequired, false);
  assert.equal(androidObs.laneView?.label, 'Ready');

  // 2) Workspace summary & live insights must NOT mark Mobile-Worker as attention/blocked
  const wsSummary = readWorkspaceSummary({
    registryError: '',
    directory: () => mail.directory(),
    store,
  });
  assert.equal(wsSummary.summary?.['MobileDemo/Mobile-Worker']?.attention, false);
  const live = insights.unreadTracker.liveNotices();
  assert.equal(
    live.some((item) => item.topic === 'work:' + child.id),
    false,
    'delegated child waiting_owner must not emit duplicate live blocked/work notice',
  );

  // 3) Parent Infra-Lead STILL sees Mobile-Worker in waitingLanes with verified waitFor='owner' and reason!
  const parentWaiting = waitingLanes(store, store.get(netChat.id));
  assert.ok(parentWaiting, 'parent must still observe waitingLanes');
  assert.equal(parentWaiting.lanes.length, 1);
  assert.equal(parentWaiting.lanes[0].workId, child.id);
  assert.equal(parentWaiting.lanes[0].status, 'waiting_owner');
  assert.equal(parentWaiting.lanes[0].waitFor, 'owner');
  assert.match(parentWaiting.lanes[0].reason, /Dedicated USB/);

  // 4) Even if ownerAttentionReport were absent on the child chat, fallback never turns it into false unknown/needs_check
  store.update(androidChat.id, { ownerAttentionReport: undefined });
  const fallbackAttention = store.ownerAttention.project(store.get(androidChat.id), []);
  assert.equal(fallbackAttention.ownerAction, 'none');
  assert.equal(fallbackAttention.waitKind, null);

  // 5) Uncertain delegated child work STILL surfaces unknown (fail-closed)
  mail.save({ ...mail.get(child.id), status: 'uncertain' });
  const uncertainAttention = store.ownerAttention.project(store.get(androidChat.id), []);
  assert.equal(uncertainAttention.ownerAction, 'unknown');
  assert.equal(uncertainAttention.waitKind, 'unknown');
});

test('115-P1-01: cancelled, completed, uncertain, missing, or superseded parent immediately restores child waiting_owner across card, summary, and insights', (t) => {
  const { store, mail, ownerTasks, insights, netId, androidId, netChat, androidChat } = setupEnv(t);

  const parentTask = ownerTasks.create(netChat.id, 'key-net-p1', 'Parent task', 'Goal');
  const parentMid = 'in-parent-' + randomUUID();
  store.enqueue(netChat.id, parentMid, 'Parent input', [], { role: 'user', taskId: parentTask.id });
  store.patchMessage(parentMid, { status: 'completed', completionPending: false, nativeTurnId: 'turn-parent-p1' });
  mail.save({
    ...mail.get(parentTask.id),
    status: 'waiting_children',
    conversationId: netChat.id,
    messageId: parentMid,
  });
  store.update(netChat.id, { activeTaskId: parentTask.id, status: 'waiting_children' });

  const child = mail.submit(netId, {
    to: androidId,
    key: 'child-p1-' + randomUUID(),
    text: 'Child work',
    parent: parentTask.id,
  }).work;
  finishWaitingOwnerWork(store, mail, androidChat.id, child.id, 'Connect the USB cable.', 'owner');

  const checkRestored = (label: string) => {
    const att = store.ownerAttention.project(store.get(androidChat.id), []);
    assert.equal(att.ownerAction, 'required', `${label}: card must restore ownerAction=required`);
    assert.equal(att.waitKind, 'owner_decision', `${label}: card waitKind=owner_decision`);
    assert.equal(att.reason, 'From Infra-Lead: Connect the USB cable.', `${label}: reason preserved`);
    const wsSummary = readWorkspaceSummary({ registryError: '', directory: () => mail.directory(), store });
    assert.equal(wsSummary.summary?.['MobileDemo/Mobile-Worker']?.attention, true, `${label}: summary attention=true`);
    const live = insights.unreadTracker.liveNotices();
    assert.ok(
      live.some((item) => item.topic === 'work:' + child.id && item.kind === 'blocked'),
      `${label}: insights must emit blocked notice`,
    );
  };

  // Active parent suppresses duplicates across all 3 projections
  assert.equal(store.ownerAttention.project(store.get(androidChat.id), []).ownerAction, 'none');

  // Case 1: Parent cancelled
  mail.save({ ...mail.get(parentTask.id), status: 'cancelled', reason: 'Cancelled by owner' });
  checkRestored('cancelled parent');

  // Case 2: Parent completed
  mail.save({ ...mail.get(parentTask.id), status: 'completed', result: 'Done without child' });
  checkRestored('completed parent');

  // Case 3: Parent uncertain
  mail.save({ ...mail.get(parentTask.id), status: 'uncertain' });
  checkRestored('uncertain parent');

  // Case 4: Parent active again, but parent chat switched to a different activeTaskId
  mail.save({ ...mail.get(parentTask.id), status: 'waiting_children' });
  store.update(netChat.id, { activeTaskId: 'other-active-task-id' });
  checkRestored('superseded activeTaskId');

  // Case 5: Parent row completely missing
  store.update(netChat.id, { activeTaskId: parentTask.id });
  store.db.prepare('DELETE FROM workspace_work WHERE id=?').run(parentTask.id);
  checkRestored('missing parent');
});

test('115-P2-01: ChatAttention.reason enforces 512-char limit AFTER adding initiator prefix', (t) => {
  const { store, mail, netId, androidId, androidChat } = setupEnv(t);
  const standalone = mail.submit(netId, {
    to: androidId,
    key: 'long-reason-' + randomUUID(),
    text: 'Long report task',
  }).work;
  const longSummary = 'A'.repeat(650);
  finishWaitingOwnerWork(store, mail, androidChat.id, standalone.id, longSummary, 'owner');

  const att = store.ownerAttention.project(store.get(androidChat.id), []);
  assert.equal(att.ownerAction, 'required');
  assert.ok(att.reason && att.reason.startsWith('From Infra-Lead: '), 'prefix preserved');
  assert.equal(att.reason.length, 512, 'final reason including prefix must not exceed 512 chars');
  assert.ok(att.reason.endsWith('…'), 'truncated reason ends with ellipsis');
});

test('standalone incoming work and direct owner task surface real report.summary reason instead of generic fallback', (t) => {
  const { store, mail, ownerTasks, netId, androidId, netChat, androidChat } = setupEnv(t);

  // Case A: Standalone parentless incoming colleague work waiting_owner
  const standalone = mail.submit(netId, {
    to: androidId,
    key: 'standalone-mobile-' + randomUUID(),
    text: 'Check Device-Alpha',
  }).work;
  finishWaitingOwnerWork(
    store,
    mail,
    androidChat.id,
    standalone.id,
    'Connect Device-Alpha via USB to HOST-ALPHA.',
    'owner',
  );

  const freshAndroid = store.get(androidChat.id);
  const standaloneAttention = store.ownerAttention.project(freshAndroid, []);
  assert.equal(standaloneAttention.ownerAction, 'required');
  assert.equal(standaloneAttention.waitKind, 'owner_decision');
  assert.equal(standaloneAttention.source, 'task_report');
  assert.equal(standaloneAttention.reason, 'From Infra-Lead: Connect Device-Alpha via USB to HOST-ALPHA.');

  const androidSpec: any = {
    id: androidId,
    project: 'MobileDemo',
    entity: 'Mobile-Worker',
    lastEngine: 'codex',
    engines: { codex: { profile: '.codex-work', sessionId: 'nat-mobile' } },
  };
  const standaloneObs = observeCurrentSession({
    spec: androidSpec,
    conversation: freshAndroid,
    active: null,
    managed: true,
    managedRunning: false,
    localHostId: 'host-alpha',
    observedAt: '2026-12-01T19:20:00.000Z',
    policy: projectCurrentPolicy(freshAndroid, eligibilityDecision('READY')),
    attention: standaloneAttention,
  });
  assert.equal(standaloneObs.laneView?.runState, 'waiting_input');
  assert.equal(standaloneObs.laneView?.ownerRequired, true);
  assert.equal(
    standaloneObs.laneView?.ownerDetail,
    'From Infra-Lead: Connect Device-Alpha via USB to HOST-ALPHA.',
  );
  assert.equal(standaloneObs.laneView?.reason, standaloneObs.laneView?.ownerDetail);

  // Client boundary preserves attention.reason cleanly
  const validated = validAttention(freshAndroid, standaloneAttention);
  assert.equal(validated?.reason, standaloneAttention.reason);
  const merged = mergeAttention(freshAndroid, { attention: standaloneAttention });
  assert.equal(ownerAttention(merged).detail, 'From Infra-Lead: Connect Device-Alpha via USB to HOST-ALPHA.');

  // Case B: Direct owner task waiting_owner (waitFor='owner' and waitFor='external')
  const ownerTask = ownerTasks.create(netChat.id, 'key-owner-direct', 'Direct task', 'Goal');
  finishWaitingOwnerWork(
    store,
    mail,
    netChat.id,
    ownerTask.id,
    'Choose option 1 or option 2.',
    'owner',
  );
  const ownerAtt = store.ownerAttention.project(store.get(netChat.id), []);
  assert.equal(ownerAtt.ownerAction, 'required');
  assert.equal(ownerAtt.reason, 'Choose option 1 or option 2.');

  finishWaitingOwnerWork(
    store,
    mail,
    netChat.id,
    ownerTask.id,
    'Waiting for external CI build to finish.',
    'external',
  );
  const extAtt = store.ownerAttention.project(store.get(netChat.id), []);
  assert.equal(extAtt.ownerAction, 'none');
  assert.equal(extAtt.waitKind, 'external');
  assert.equal(extAtt.reason, 'Waiting for external CI build to finish.');
});


test('115-V2-P1-02: new standalone question in colleague or owner-task parent chat re-surfaces delegated child waiting_owner on all 4 surfaces', (t) => {
  const { store, mail, ownerTasks, insights, netId, androidId, netChat, androidChat } = setupEnv(t);
  const rootId = randomUUID();
  mail.sync([
    { id: rootId, project: 'Cohavero', entity: 'Advisor', cwd: '.', defaultEngine: 'gemini', lastEngine: 'gemini', engines: { gemini: { profile: '.gemini', sessionId: 'nat-adv' } } } as any,
    { id: netId, project: 'InfraDemo', entity: 'Infra-Lead', cwd: '.', defaultEngine: 'gemini', lastEngine: 'gemini', engines: { gemini: { profile: '.gemini', sessionId: 'nat-net' } } } as any,
    { id: androidId, project: 'MobileDemo', entity: 'Mobile-Worker', cwd: '.', defaultEngine: 'codex', lastEngine: 'codex', engines: { codex: { profile: '.codex-work', sessionId: 'nat-mobile' } } } as any,
  ]);
  const androidSpec: any = {
    id: androidId,
    project: 'MobileDemo',
    entity: 'Mobile-Worker',
    lastEngine: 'codex',
    engines: { codex: { profile: '.codex-work', sessionId: 'nat-mobile' } },
  };
  const assertChildGate = (expected: boolean, label: string) => {
    const freshAndroid = store.get(androidChat.id);
    const att = store.ownerAttention.project(freshAndroid, []);
    const obs = observeCurrentSession({
      spec: androidSpec,
      conversation: freshAndroid,
      active: null,
      managed: true,
      managedRunning: false,
      localHostId: 'host-alpha',
      observedAt: '2026-12-02T01:00:00.000Z',
      policy: projectCurrentPolicy(freshAndroid, eligibilityDecision('READY')),
      attention: att,
    });
    const wsSummary = readWorkspaceSummary({
      registryError: '',
      directory: () => mail.directory(),
      store,
    });
    const liveItems = insights.unreadTracker.liveNotices();
    assert.equal(att.ownerAction === 'required', expected, `${label}: OwnerAttention`);
    assert.equal(obs.laneView?.ownerRequired === true, expected, `${label}: laneView.ownerRequired`);
    assert.equal(Boolean(wsSummary.summary?.['MobileDemo/Mobile-Worker']?.attention), expected, `${label}: workspaceSummary`);
    assert.equal(
      liveItems.some((item) => item.entity === 'Mobile-Worker' && item.kind === 'blocked'),
      expected,
      `${label}: insights.unreadTracker.liveNotices`,
    );
  };

  // --- Scenario A: Colleague parent (origin !== 'chat') waiting_children -> new standalone direct question in parent chat ---
  const colleagueParent = mail.submit(rootId, {
    to: netId,
    key: 'colleague-parent-' + randomUUID(),
    text: 'Coordinate mobile rollout',
  }).work;
  const parentWorkMsgId = 'in-colleague-parent-' + randomUUID();
  store.enqueue(netChat.id, parentWorkMsgId, 'Coordinate mobile rollout', [], {
    role: 'system',
    sender: 'Advisor',
  });
  store.patchMessage(parentWorkMsgId, {status: 'completed', completionPending: false, workId: colleagueParent.id, nativeTurnId: 't-cp-1'});
  mail.save({
    ...mail.get(colleagueParent.id),
    status: 'waiting_children',
    conversationId: netChat.id,
    messageId: parentWorkMsgId,
  });
  store.update(netChat.id, {status: 'waiting_children'});

  const childA = mail.submit(netId, {
    to: androidId,
    key: 'child-a-' + randomUUID(),
    text: 'Install on Device-Alpha',
    parent: colleagueParent.id,
  }).work;
  finishWaitingOwnerWork(store, mail, androidChat.id, childA.id, 'Connect Device-Alpha via USB.', 'owner');

  // Before standalone question: parent waitingLanes shows [owner], child suppresses duplicate
  assert.equal(waitingLanes(store, store.get(netChat.id))?.lanes[0]?.waitFor, 'owner');
  assertChildGate(false, 'colleague parent active');

  // Standalone direct question completes in colleague parent's chat -> parent waitingLanes empties -> child MUST re-surface!
  const sideQuestionId = 'in-side-q-' + randomUUID();
  store.enqueue(netChat.id, sideQuestionId, 'Quick status question', [], {role: 'user'});
  store.patchMessage(sideQuestionId, {status: 'completed', completionPending: false, nativeTurnId: 't-side-1'});
  assert.equal(waitingLanes(store, store.get(netChat.id)), undefined);
  assertChildGate(true, 'colleague parent detached by standalone question');

  // Cancel childA before Scenario B
  mail.save({...mail.get(childA.id), status: 'cancelled'});

  // --- Scenario B: Owner-task parent (origin === 'chat') waiting_children -> new standalone direct question in parent chat ---
  const ownerParent = ownerTasks.create(netChat.id, 'owner-parent-' + randomUUID(), 'Owner rollout', 'Goal');
  const ownerParentMid = 'in-owner-parent-' + randomUUID();
  store.enqueue(netChat.id, ownerParentMid, 'Start owner rollout', [], {role: 'user', taskId: ownerParent.id});
  store.patchMessage(ownerParentMid, {status: 'completed', completionPending: false, nativeTurnId: 't-op-1'});
  mail.save({
    ...mail.get(ownerParent.id),
    status: 'waiting_children',
    conversationId: netChat.id,
    messageId: ownerParentMid,
  });
  store.update(netChat.id, {activeTaskId: ownerParent.id, status: 'waiting_children'});

  const childB = mail.submit(netId, {
    to: androidId,
    key: 'child-b-' + randomUUID(),
    text: 'Verify Device-Alpha',
    parent: ownerParent.id,
  }).work;
  finishWaitingOwnerWork(store, mail, androidChat.id, childB.id, 'Confirm Demo-Mode setting.', 'owner');

  assert.equal(waitingLanes(store, store.get(netChat.id))?.lanes[0]?.waitFor, 'owner');
  assertChildGate(false, 'owner-task parent active');

  const sideQuestion2Id = 'in-side-q2-' + randomUUID();
  store.enqueue(netChat.id, sideQuestion2Id, 'Unrelated standalone question', [], {role: 'user'});
  store.patchMessage(sideQuestion2Id, {status: 'completed', completionPending: false, nativeTurnId: 't-side-2'});
  assert.equal(waitingLanes(store, store.get(netChat.id)), undefined);
  assertChildGate(true, 'owner-task parent detached by standalone question');
});
