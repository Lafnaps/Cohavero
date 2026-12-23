import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {stopRevision} from '../src/lane-availability.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import {nextQueued} from '../src/delivery.ts';
import {NetworkRecovery} from '../src/network-recovery.ts';
import {createBeforeTurnGuard} from '../src/manager-agent-pool.ts';
import {createParentWakeAdmission, createWorkspaceDispatch} from '../src/manager-dispatch-loop.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {reconcileRetiredParentWake, observeNativeChild} from '../src/manual-parent-wake.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function twoChildFixture(t: any, options?: {thirdChild?: boolean}) {
  const store = new Store(':memory:');
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  t.after(() => store.close());

  const dispatcher = new Dispatcher({manualMode: true} as any, store, {specs: () => [], changed: () => {}});
  const autoMeta = dispatcher.setAutoDispatch(true);
  const project = 'RetiredWake-' + randomUUID();
  const entities = options?.thirdChild ? ['Parent', 'ChildA', 'ChildB', 'ChildC'] : ['Parent', 'ChildA', 'ChildB'];
  const specs = entities.map((entity) => ({project, entity, charter: entity + '.md', cwd: '.'})) as any;
  mail.sync(specs);

  const root = mail.resolve(project + '/Parent');
  const workerA = mail.resolve(project + '/ChildA');
  const workerB = mail.resolve(project + '/ChildB');
  const workerC = options?.thirdChild ? mail.resolve(project + '/ChildC') : null;

  const c = store.create({
    engine: 'codex',
    profile: 'private',
    cwd: '.',
    project,
    entity: 'Parent',
    nativeId: 'parent-native',
    autoContinue: true,
  });
  const peerA = store.create({
    engine: 'codex',
    profile: 'private',
    cwd: '.',
    project,
    entity: 'ChildA',
    nativeId: 'child-a-native',
  });
  const peerB = store.create({
    engine: 'codex',
    profile: 'private',
    cwd: '.',
    project,
    entity: 'ChildB',
    nativeId: 'child-b-native',
  });
  const peerC = workerC
    ? store.create({
        engine: 'codex',
        profile: 'private',
        cwd: '.',
        project,
        entity: 'ChildC',
        nativeId: 'child-c-native',
      })
    : null;

  const mid1 = 'owner-1-' + randomUUID();
  const text1 = 'Coordinate child workers and collect results';
  store.enqueue(c.id, mid1, text1, []);
  store.patchMessage(mid1, {status: 'accepted', nativeTurnId: 'parent-turn-1', continuationMode: 'continue'});
  const parent = tasks.bind(c.id, mid1, {continuationMode: 'continue'})!;
  tasks.update(c.id, {
    ownerScope: {
      ownerInputId: mid1,
      quote: text1,
      obligations: [
        {
          id: 'coord',
          title: 'Collect child results',
          nextStep: 'Wait for children',
          priority: 1,
          authority: {ownerInputId: mid1, quote: text1},
        },
      ],
    },
  });

  const dispatchChild = (
    workerAddrId: string,
    peerId: string,
    turnId: string,
    label: string,
    ownerInputId = mid1,
  ) => {
    const peer = store.get(peerId);
    const child = mail.submit(root.id, {
      to: workerAddrId,
      key: randomUUID(),
      parent: parent.id,
      text: label,
    }).work;
    const peerStopRev = stopRevision(
      new OwnerStopStore(store).snapshot(peer, {laneControl: 'open', projectControl: 'open'}),
    )!;
    const childMid = mail.attachAutoDispatch(child.id, peerId, () => {}, {
      ownerConversationId: c.id,
      ownerInputId,
      ownerTaskId: parent.id,
      expectedStopRevision: peerStopRev,
      policyUpdatedAt: 1,
      autoDispatchSince: autoMeta.since,
      cutoffWorkRowId: autoMeta.cutoffWorkRowId,
    })!;
    store.patchMessage(childMid, {status: 'accepted', nativeTurnId: turnId});
    mail.started(store.message(childMid)!);
    store.update(peerId, {
      status: 'running',
      currentExecution: {
        version: 1,
        conversationId: peerId,
        inputId: childMid,
        turnId,
        nativeSessionId: peer.nativeId!,
        phase: 'running',
        startStatus: 'known',
        startedAt: '2026-12-23T01:00:00.000Z',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });
    return {child, childMid};
  };

  const a = dispatchChild(workerA.id, peerA.id, 'child-a-turn-1', 'Child A task');
  const b = dispatchChild(workerB.id, peerB.id, 'child-b-turn-1', 'Child B task');
  const chC = workerC && peerC ? dispatchChild(workerC.id, peerC.id, 'child-c-turn-1', 'Child C task') : null;

  const settle = (chatId: string, inputId: string, turnId: string, status: 'completed' | 'waiting_children' = 'completed') => {
    const actual = store.get(chatId);
    store.patchMessage(inputId, {status: 'completed', completionPending: false});
    store.update(chatId, {
      status,
      error: null,
      executionBinding: {
        engine: actual.engine,
        profile: actual.profile,
        nativeSessionId: actual.nativeId!,
        executionHostId: null,
      },
      currentExecution: {
        version: 1,
        conversationId: chatId,
        inputId,
        turnId,
        nativeSessionId: actual.nativeId!,
        phase: 'finished',
        startStatus: 'known',
        startedAt: '2026-12-23T01:00:00.000Z',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });
  };

  tasks.report(c.id, {status: 'waiting_children', summary: 'Waiting for children A and B'});
  settle(c.id, mid1, 'parent-turn-1', 'waiting_children');
  tasks.finished(c.id, mid1, 'completed');
  tasks.disposition.final(c.id, mid1, 'parent-turn-1');

  const sent: Array<{text: string; message: any}> = [];
  const notified: string[] = [];
  const lanes = new LaneRuntime();
  const nativeAgent: any = {};
  lanes.setAgent(c.id, nativeAgent);
  const cfg: any = {manualMode: true, automaticIntervention: false, dispatcherEnabled: false};
  const patch = (id: string, p: any) => store.update(id, p);
  const laneStopDecision = (_conv: any, explicit?: boolean) => (explicit ? null : {code: 'OWNER_LANE_STOP'});

  const ctx = createTestManagerContext({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks: tasks,
    dispatcher,
    lanes,
    networkRecovery: new NetworkRecovery(),
    laneStopDecision,
    isExplicitlyAdmittedManualInput: () => true,
    patch,
    notify: (id: string) => notified.push(id),
    allEntities: () => specs,
    allProfiles: () => [{id: 'private'}] as any,
    schedulePump: () => {},
    pool: {
      ensureAgent: async () =>
        ({
          conversation: {},
          send: async (text: string) => {
            const message = store.messages(c.id).findLast((m) => m.status === 'sending')!;
            beforeTurn({threadId: store.get(c.id).nativeId!, clientUserMessageId: message.id});
            sent.push({text, message});
            return 'parent-wake-turn-' + sent.length;
          },
        }) as any,
    },
  });
  const beforeTurn = createBeforeTurnGuard(ctx, c.id, nativeAgent);
  mail.setParentWakeAdmission(createParentWakeAdmission(ctx));
  mail.setConversationBusyCheck((cid) => lanes.isBusy(cid, {includeRequests: true}));
  const dispatch = createWorkspaceDispatch(ctx);
  ctx.dispatch = {
    ...dispatch,
    accountChoice: () => ({profile: 'private'}),
    dispatchHeld: () => false,
    incomingAdmission: () => ({allowed: false}),
  };
  const engine = createTurnEngine(ctx);

  const finishChild = (
    peerId: string,
    childMid: string,
    turnId: string,
    status: 'completed' | 'waiting_owner',
    summary: string,
  ) => {
    mail.report(peerId, {
      status,
      summary,
      ...(status === 'waiting_owner' ? {waitFor: 'owner'} : {}),
    });
    settle(peerId, childMid, turnId);
    mail.finished(store.message(childMid)!, 'completed');
  };

  const resumeAndCompleteChild = (workId: string, peerId: string, newTurnId: string, summary: string) => {
    mail.resume(workId, 'Proceed');
    const peer = store.get(peerId);
    const peerStopRev = stopRevision(
      new OwnerStopStore(store).snapshot(peer, {laneControl: 'open', projectControl: 'open'}),
    )!;
    const latestOwner = store
      .messages(c.id)
      .findLast((m) => m.role === 'user' && !m.sender && !m.workId && m.status !== 'cancelled')!.id;
    const newMid = mail.attachAutoDispatch(workId, peerId, () => {}, {
      ownerConversationId: c.id,
      ownerInputId: latestOwner,
      ownerTaskId: parent.id,
      expectedStopRevision: peerStopRev,
      policyUpdatedAt: 1,
      autoDispatchSince: autoMeta.since,
      cutoffWorkRowId: autoMeta.cutoffWorkRowId,
    })!;
    store.patchMessage(newMid, {status: 'accepted', nativeTurnId: newTurnId});
    mail.started(store.message(newMid)!);
    store.update(peerId, {
      status: 'running',
      currentExecution: {
        version: 1,
        conversationId: peerId,
        inputId: newMid,
        turnId: newTurnId,
        nativeSessionId: peer.nativeId!,
        phase: 'running',
        startStatus: 'known',
        startedAt: '2026-12-23T01:05:00.000Z',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });
    finishChild(peerId, newMid, newTurnId, 'completed', summary);
    return newMid;
  };

  return {
    store,
    mail,
    tasks,
    lanes,
    c,
    peerA,
    peerB,
    peerC,
    mid1,
    parent,
    a,
    b,
    chC,
    settle,
    finishChild,
    resumeAndCompleteChild,
    tick: dispatch.workspaceTick,
    pump: () => engine.pump(c.id),
    sent,
    notified,
  };
}

test('retires obsolete queued child-blocked wake overtaken by newer owner turn so sibling completion wakes parent', async (t) => {
  const f = twoChildFixture(t);

  // 1) Child A reports waiting_owner -> enqueues child-blocked-* on parent (stays queued, not pumped)
  f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Need confirmation');
  const staleBlocked = f.store
    .queuedMessages(f.c.id)
    .find((m) => m.id.startsWith('child-blocked-') && m.parentWake);
  assert.ok(staleBlocked, 'child-blocked-* must be enqueued when child A blocks');

  // 2) Owner sends an immediate follow-up message (mid2) while staleBlocked is still queued;
  //    Child A completes while mid2 is running (staleBlocked cannot be retired mid-turn).
  //    Then owner sends a later follow-up turn (mid3) after work-result-A is already in chat history
  //    (matching the exact sequence where work-result-A predates the final owner turn).
  const mid2 = 'owner-2-' + randomUUID();
  f.store.enqueue(f.c.id, mid2, 'Check worker A', [], {deliveryMode: 'immediate'});
  f.store.patchMessage(mid2, {status: 'accepted', nativeTurnId: 'parent-turn-2', taskId: f.parent.id});
  f.tasks.bind(f.c.id, mid2);
  f.store.update(f.c.id, {status: 'running'});

  // Child A finishes while parent is running mid2 (so staleBlocked cannot be retired mid-turn)
  f.resumeAndCompleteChild(f.a.child.id, f.peerA.id, 'child-a-turn-2', 'Child A completed');
  assert.equal(f.store.message(staleBlocked.id)?.status, 'queued', 'must not retire stale wake while parent is running');

  // Owner sends mid3 after work-result-A is already in history, and mid3 settles with waiting_children
  f.settle(f.c.id, mid2, 'parent-turn-2', 'completed');
  const mid3 = 'owner-3-' + randomUUID();
  f.store.enqueue(f.c.id, mid3, 'Wait for child B', [], {deliveryMode: 'immediate'});
  f.store.patchMessage(mid3, {status: 'accepted', nativeTurnId: 'parent-turn-3', taskId: f.parent.id});
  f.tasks.bind(f.c.id, mid3);
  f.tasks.report(f.c.id, {status: 'waiting_children', summary: 'Still waiting for child B'});
  f.settle(f.c.id, mid3, 'parent-turn-3', 'waiting_children');
  f.tasks.finished(f.c.id, mid3, 'completed');
  f.tasks.disposition.final(f.c.id, mid3, 'parent-turn-3');

  // 3) Child B completes -> unblockParents / workspaceTick must retire staleBlocked and enqueue children-*!
  f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'Child B completed');
  await f.tick();

  assert.equal(
    f.store.message(staleBlocked.id)?.status,
    'cancelled',
    'obsolete child-blocked-* must be retired to cancelled',
  );
  const freshWake = nextQueued(f.store, f.c.id);
  assert.ok(freshWake?.parentWake, 'fresh parentWake must be enqueued for completed children');
  assert.ok(freshWake.id.startsWith('children-'), `expected children-* wake id, got ${freshWake.id}`);
  assert.equal(freshWake.parentWake.sourceInputId, mid3);
  assert.equal(freshWake.parentWake.ownerInputId, mid3);
  assert.equal(f.store.inputDispatchAllowed(freshWake), true);

  await f.pump();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].message.id, freshWake.id);
});

test('retires queued child-blocked wake when blocker resolves without any new owner turn and restores waiting_children', async (t) => {
  const f = twoChildFixture(t);

  // Child A blocks -> notifyBlockedChildrenWork sets p.status='running', chat.status='queued'
  f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Blocked on A');
  const staleBlocked = f.store
    .queuedMessages(f.c.id)
    .find((m) => m.id.startsWith('child-blocked-') && m.parentWake);
  assert.ok(staleBlocked);
  assert.equal(f.mail.get(f.parent.id).status, 'running');
  assert.equal(f.store.get(f.c.id).status, 'queued');

  // Owner resumes child A (now queued/in-progress again) while child B is still running:
  f.mail.resume(f.a.child.id, 'Resume A');
  const retired = reconcileRetiredParentWake(f.store, f.mail, f.c.id);
  assert.deepEqual(retired, [staleBlocked.id]);
  assert.equal(f.store.message(staleBlocked.id)?.status, 'cancelled');
  assert.equal(f.mail.get(f.parent.id).status, 'waiting_children');
  assert.equal(f.store.get(f.c.id).status, 'waiting_children');

  // Now complete both child A and child B -> direct unblockParents() must wake parent!
  const peerA = f.store.get(f.peerA.id);
  const peerStopRev = stopRevision(
    new OwnerStopStore(f.store).snapshot(peerA, {laneControl: 'open', projectControl: 'open'}),
  )!;
  const newMidA = f.mail.attachAutoDispatch(f.a.child.id, f.peerA.id, () => {}, {
    ownerConversationId: f.c.id,
    ownerInputId: f.mid1,
    ownerTaskId: f.parent.id,
    expectedStopRevision: peerStopRev,
    policyUpdatedAt: 1,
    autoDispatchSince: 0,
    cutoffWorkRowId: 0,
  })!;
  f.store.patchMessage(newMidA, {status: 'accepted', nativeTurnId: 'child-a-turn-2'});
  f.mail.started(f.store.message(newMidA)!);
  f.finishChild(f.peerA.id, newMidA, 'child-a-turn-2', 'completed', 'A done');
  f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');

  const freshWake = nextQueued(f.store, f.c.id);
  assert.ok(freshWake?.parentWake, 'parent must wake after direct finishWorkTurn -> unblockParents');
  await f.pump();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].message.id, freshWake.id);
});

test('direct unblockParents restores p.status=running -> waiting_children and wakes parent when blocker and sibling both finish while child-blocked stayed queued', async (t) => {
  const f = twoChildFixture(t);

  f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Blocked on A');
  const staleBlocked = f.store
    .queuedMessages(f.c.id)
    .find((m) => m.id.startsWith('child-blocked-') && m.parentWake);
  assert.ok(staleBlocked);
  assert.equal(f.mail.get(f.parent.id).status, 'running');

  // Without calling reconcileRetiredParentWake manually, resume+complete A and complete B:
  f.resumeAndCompleteChild(f.a.child.id, f.peerA.id, 'child-a-turn-2', 'A completed');
  f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B completed');

  assert.equal(f.store.message(staleBlocked.id)?.status, 'cancelled');
  const freshWake = nextQueued(f.store, f.c.id);
  assert.ok(freshWake?.parentWake);
  await f.pump();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].message.id, freshWake.id);
});

test('retires mixed [blocked, completed] queued parentWake when blocked child settles', async (t) => {
  const f = twoChildFixture(t, {thirdChild: true});

  // Pause automatic unblock during setup so child B completes and child A blocks before unblockParents runs once
  const origUnblock = f.mail.unblockParents.bind(f.mail);
  f.mail.unblockParents = () => {};
  f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'Child B done early');
  f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Child A blocked');
  f.mail.unblockParents = origUnblock;

  // One unblockParents call enqueues a single parentWake containing BOTH blocked(A) and completed(B)
  f.mail.unblockParents();
  const mixedWake = f.store.queuedMessages(f.c.id).find((m) => m.parentWake);
  assert.ok(mixedWake?.parentWake);
  assert.equal(mixedWake.parentWake.events.length, 2);
  assert.ok(mixedWake.parentWake.events.some((e) => e.event === 'blocked' && e.childId === f.a.child.id));
  assert.ok(mixedWake.parentWake.events.some((e) => e.event === 'completed' && e.childId === f.b.child.id));

  // Child A resolves and Child C finishes before mixedWake could run
  f.resumeAndCompleteChild(f.a.child.id, f.peerA.id, 'child-a-turn-2', 'Child A done');
  f.finishChild(f.peerC!.id, f.chC!.childMid, 'child-c-turn-1', 'completed', 'Child C done');

  assert.equal(f.store.message(mixedWake.id)?.status, 'cancelled', 'mixed wake must retire once blocked child settled');
  const freshWake = nextQueued(f.store, f.c.id);
  assert.ok(freshWake?.parentWake);
  assert.notEqual(freshWake.id, mixedWake.id);
  await f.pump();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].message.id, freshWake.id);
});

test('retires queued parentWake on taskRetired, sessionRotated, and Stop->Resume (without replaying pre-Stop wake)', async (t) => {
  // 1) taskRetired
  {
    const f = twoChildFixture(t);
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'completed', 'A done');
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');
    const wake = nextQueued(f.store, f.c.id)!;
    assert.ok(wake?.parentWake);
    const p = f.mail.get(f.parent.id);
    p.status = 'completed';
    f.mail.save(p);

    const retired = reconcileRetiredParentWake(f.store, f.mail, f.c.id);
    assert.deepEqual(retired, [wake.id]);
    assert.equal(f.store.message(wake.id)?.status, 'cancelled');
    assert.equal(f.store.get(f.c.id).status, 'idle');
  }

  // 2) sessionRotated (nativeId cleared to null as in New Session, and rotated to a new session ID)
  for (const rotatedNativeId of [null, 'parent-native-2'] as const) {
    const f = twoChildFixture(t);
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'completed', 'A done');
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');
    const wake = nextQueued(f.store, f.c.id)!;
    assert.ok(wake?.parentWake);
    f.store.update(f.c.id, {nativeId: rotatedNativeId, currentExecution: null, executionBinding: undefined});

    const retired = reconcileRetiredParentWake(f.store, f.mail, f.c.id);
    assert.deepEqual(retired, [wake.id], `must retire on nativeId=${String(rotatedNativeId)}`);
    assert.equal(f.store.message(wake.id)?.status, 'cancelled');
    assert.equal(f.store.get(f.c.id).status, 'idle');
  }

  // 3) Stop -> Resume (must NOT mutate while stopped; after Resume retires pre-Stop wake and never replays it)
  {
    const f = twoChildFixture(t);
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'completed', 'A done');
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');
    const wake = nextQueued(f.store, f.c.id)!;
    assert.ok(wake?.parentWake);

    const stops = new OwnerStopStore(f.store);
    stops.transitionLane(f.c.id, {
      scope: 'lane',
      targetId: f.c.id,
      expectedRevision: 0,
      operationId: randomUUID(),
      action: 'stop',
      at: new Date().toISOString(),
    });
    f.tasks.disposition.revokeContinuation(f.c.id, 'stop');
    f.store.update(f.c.id, {status: 'paused_by_owner'});

    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
    assert.equal(f.store.message(wake.id)?.status, 'queued', 'must not mutate while Stop is active');

    stops.transitionLane(f.c.id, {
      scope: 'lane',
      targetId: f.c.id,
      expectedRevision: 1,
      operationId: randomUUID(),
      action: 'resume',
      at: new Date().toISOString(),
    });
    f.store.update(f.c.id, {status: 'queued'});

    const retired = reconcileRetiredParentWake(f.store, f.mail, f.c.id);
    assert.deepEqual(retired, [wake.id]);
    assert.equal(f.store.message(wake.id)?.status, 'cancelled');
    assert.equal(f.store.get(f.c.id).status, 'idle');
    assert.equal(f.mail.get(f.parent.id).status, 'running', 'must not re-arm waiting_children after Stop->Resume');

    await f.tick();
    await f.pump();
    assert.equal(f.sent.length, 0, 'pre-Stop parentWake must never replay after Resume');
  }
});

test('retires queued native-children wake when nativeChildren cohort is cleared or becomes unknown', (t) => {
  const f = twoChildFixture(t);
  // Simulate a running root turn registering a Codex native child cohort, then completing
  const mid = f.mid1;
  f.store.patchMessage(mid, {status: 'accepted', nativeTurnId: 'parent-turn-1'});
  f.store.update(f.c.id, {
    status: 'running',
    currentExecution: {
      version: 1,
      conversationId: f.c.id,
      inputId: mid,
      turnId: 'parent-turn-1',
      nativeSessionId: 'parent-native',
      phase: 'running',
      startStatus: 'known',
      startedAt: '2026-12-23T01:00:00.000Z',
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });
  assert.equal(
    observeNativeChild(f.store, f.mail, f.store.get(f.c.id), {
      rootThreadId: 'parent-native',
      rootTurnId: 'parent-turn-1',
      threadId: 'helper-1',
      turnId: 'helper-turn-1',
      state: 'running',
      registered: true,
    }),
    true,
  );
  f.settle(f.c.id, mid, 'parent-turn-1', 'waiting_children');
  assert.equal(
    observeNativeChild(f.store, f.mail, f.store.get(f.c.id), {
      rootThreadId: 'parent-native',
      rootTurnId: 'parent-turn-1',
      threadId: 'helper-1',
      turnId: 'helper-turn-1',
      state: 'completed',
      registered: false,
    }),
    true,
  );

  f.mail.unblockParents();
  const nativeWake = f.store
    .queuedMessages(f.c.id)
    .find((m) => m.id.startsWith('native-children-') && m.parentWake);
  assert.ok(nativeWake, 'native-children-* wake must be queued');

  // Cohort transitions to unknown -> wake can never pass admission again
  assert.equal(
    observeNativeChild(f.store, f.mail, f.store.get(f.c.id), {
      rootThreadId: 'parent-native',
      rootTurnId: 'parent-turn-1',
      threadId: 'helper-1',
      turnId: 'helper-turn-1',
      state: 'unknown',
      registered: false,
    }),
    true,
  );
  const retired = reconcileRetiredParentWake(f.store, f.mail, f.c.id);
  assert.deepEqual(retired, [nativeWake.id]);
  assert.equal(f.store.message(nativeWake.id)?.status, 'cancelled');
});

test('clearing stale parentWake in waiting_quota unblocks queued owner message and preserves independent incoming waiting_owner', async (t) => {
  // 1) Stale parentWake in waiting_quota with queued owner input behind it -> pump clears quota hold and sends owner message
  {
    const f = twoChildFixture(t);
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Blocked');
    const staleBlocked = f.store.queuedMessages(f.c.id).find((m) => m.parentWake)!;
    assert.ok(staleBlocked);

    const ownerMsgId = 'owner-next-' + randomUUID();
    f.store.enqueue(f.c.id, ownerMsgId, 'Owner override prompt', [], {deliveryMode: 'after_step'});
    f.store.update(f.c.id, {
      status: 'waiting_quota',
      error: 'Quota exhausted for background wake',
      retryAt: new Date(Date.now() + 600_000).toISOString(),
    });

    await f.pump();
    assert.equal(f.store.message(staleBlocked.id)?.status, 'cancelled');
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].message.id, ownerMsgId);
  }

  // 2) Independent blocking incoming work on the lane -> empty queue after retirement settles to waiting_owner, not idle
  {
    const f = twoChildFixture(t);
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'completed', 'A done');
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');
    const wake = nextQueued(f.store, f.c.id)!;
    assert.ok(wake?.parentWake);

    // Add an independent blocking incoming work on parent lane
    const peerAddr = f.mail.resolve(f.c.project + '/ChildA');
    const parentAddr = f.mail.resolve(f.c.project + '/Parent');
    const incoming = f.mail.submit(peerAddr.id, {to: parentAddr.id, key: randomUUID(), text: 'Incoming work'}).work;
    incoming.status = 'waiting_owner';
    incoming.conversationId = f.c.id;
    incoming.reason = 'Awaiting owner verification';
    f.mail.save(incoming);

    // Retire the parent task so wake is obsolete
    const p = f.mail.get(f.parent.id);
    p.status = 'completed';
    f.mail.save(p);
    f.store.update(f.c.id, {status: 'queued'});

    const retired = reconcileRetiredParentWake(f.store, f.mail, f.c.id);
    assert.deepEqual(retired, [wake.id]);
    assert.equal(f.store.get(f.c.id).status, 'waiting_owner');
  }
});

test('negative guards: never retires valid wake, busy/running/reconciling/stopped/bound lanes, and performs zero writes when idle', (t) => {
  const f = twoChildFixture(t);

  // Zero-write fast path when no queued parentWake exists
  let txCalls = 0;
  const origTx = f.store.transaction.bind(f.store);
  f.store.transaction = ((fn: any, immediate?: boolean) => {
    txCalls++;
    return origTx(fn, immediate);
  }) as any;
  assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
  assert.equal(txCalls, 0, 'fast path must not open a write transaction when no queued parentWake exists');
  f.store.transaction = origTx;

  // Create a genuinely valid queued parentWake
  f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'completed', 'A done');
  f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');
  const validWake = nextQueued(f.store, f.c.id)!;
  assert.ok(validWake?.parentWake);

  // Valid wake MUST NOT be retired
  assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
  assert.equal(f.store.message(validWake.id)?.status, 'queued');

  // Now make it stale (complete parent task), then verify every safety fence blocks retirement:
  const p = f.mail.get(f.parent.id);
  p.status = 'completed';
  f.mail.save(p);

  // 1) isConversationBusy === true
  assert.deepEqual(
    reconcileRetiredParentWake(f.store, f.mail, f.c.id, {isConversationBusy: () => true}),
    [],
  );
  assert.equal(f.store.message(validWake.id)?.status, 'queued');

  // 2) mail.stopped === true
  f.mail.stopped = true;
  assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
  f.mail.stopped = false;

  // 3) chat.status === 'running' or 'reconciling'
  for (const st of ['running', 'reconciling'] as const) {
    f.store.update(f.c.id, {status: st});
    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), [], `must skip when status=${st}`);
  }
  f.store.update(f.c.id, {status: 'queued'});

  // 4) project stopped (projectMode === 'paused')
  const projectStops = new OwnerStopStore(f.store);
  projectStops.transitionProject(f.c.project, {
    scope: 'project',
    targetId: f.c.project,
    expectedRevision: 0,
    operationId: randomUUID(),
    action: 'stop',
    at: new Date().toISOString(),
  });
  assert.equal(f.mail.projectMode(f.c.project), 'paused');
  assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
  projectStops.transitionProject(f.c.project, {
    scope: 'project',
    targetId: f.c.project,
    expectedRevision: 1,
    operationId: randomUUID(),
    action: 'resume',
    at: new Date().toISOString(),
  });
  assert.equal(f.mail.projectMode(f.c.project), 'auto');

  // 5) executionBinding.pendingInputId === validWake.id
  const origBinding = f.store.get(f.c.id).executionBinding!;
  f.store.update(f.c.id, {executionBinding: {...origBinding, pendingInputId: validWake.id}});
  assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
  f.store.update(f.c.id, {executionBinding: origBinding});

  // 6) another sending message in pendingInputMetadata(chatId, false)
  const inflightId = 'inflight-' + randomUUID();
  f.store.enqueue(f.c.id, inflightId, 'In-flight turn', []);
  f.store.patchMessage(inflightId, {status: 'sending'});
  assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
  f.store.patchMessage(inflightId, {status: 'cancelled'});

  // Once all fences clear, retirement proceeds cleanly
  assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), [validWake.id]);
  assert.equal(f.store.message(validWake.id)?.status, 'cancelled');
});
