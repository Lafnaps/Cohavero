import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore, isProjectStoppedInDb} from '../src/owner-stop-store.ts';
import {classifyLaneStop, stopRevision} from '../src/lane-availability.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import {nextQueued} from '../src/delivery.ts';
import {
  buildContinuationStopSnapshot,
  isExplicitlyAdmittedManualInput as checkExplicitlyAdmittedManualInput,
} from '../src/dispatch-policy.ts';
import {NetworkRecovery} from '../src/network-recovery.ts';
import {createBeforeTurnGuard} from '../src/manager-agent-pool.ts';
import {createParentWakeAdmission, createWorkspaceDispatch} from '../src/manager-dispatch-loop.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {reconcileRetiredParentWake, observeNativeChild} from '../src/manual-parent-wake.ts';
import type {Conversation, Message} from '../src/types.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function twoChildFixture(
  t: any,
  options?: {
    thirdChild?: boolean;
    continuationMode?: 'continue' | 'single_step';
    initialReportStatus?: 'waiting_children' | 'continue';
  },
) {
  const store = new Store(':memory:');
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  t.after(() => store.close());

  const ownerStops = new OwnerStopStore(store);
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

  const continuationMode = options?.continuationMode ?? 'continue';
  const initialReportStatus = options?.initialReportStatus ?? 'waiting_children';

  const c = store.create({
    engine: 'codex',
    profile: 'private',
    cwd: '.',
    project,
    entity: 'Parent',
    nativeId: 'parent-native',
    autoContinue: continuationMode === 'continue',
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
  store.patchMessage(mid1, {status: 'accepted', nativeTurnId: 'parent-turn-1', continuationMode});
  const parent = tasks.bind(c.id, mid1, {continuationMode})!;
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
    const peerStopRev = stopRevision(ownerStops.snapshot(peer, {laneControl: 'open', projectControl: 'open'}))!;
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

  const settle = (
    chatId: string,
    inputId: string,
    turnId: string,
    status: 'completed' | 'waiting_children' = 'completed',
  ) => {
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

  if (initialReportStatus === 'continue') {
    tasks.report(c.id, {
      status: 'continue',
      summary: 'Waiting for children after single-step turn',
      nextStep: 'Review child results once complete',
    });
  } else {
    tasks.report(c.id, {status: 'waiting_children', summary: 'Waiting for children A and B'});
  }
  settle(c.id, mid1, 'parent-turn-1', 'completed');
  tasks.finished(c.id, mid1, 'completed');
  tasks.disposition.final(c.id, mid1, 'parent-turn-1');

  const sent: Array<{text: string; message: Message; admittedInputId: string | undefined}> = [];
  const notified: string[] = [];
  const pendingPumps = new Set<Promise<void>>();
  const lanes = new LaneRuntime();
  const nativeAgent: any = {};
  lanes.setAgent(c.id, nativeAgent);
  const cfg: any = {manualMode: true, automaticIntervention: false, dispatcherEnabled: false};
  const patch = (id: string, p: any) => store.update(id, p);
  const isProjectStopped = (conv: Pick<Conversation, 'id' | 'project'>) => {
    const projectStop = ownerStops.project(conv.project || 'personal:' + conv.id);
    return Boolean(projectStop?.stopped) || isProjectStoppedInDb(store.db, conv.project);
  };
  const laneStopDecision = (conv: Conversation, _explicitManualWork = false) => {
    const snapshot = buildContinuationStopSnapshot(ownerStops, conv, mail.projectMode(conv.project));
    return classifyLaneStop(snapshot, {
      status: conv.status,
      released: conv.released,
      autoContinue: conv.autoContinue,
      events: [],
    });
  };
  const isExplicitlyAdmittedManualInput = (_conv: Conversation, input: Message): boolean =>
    checkExplicitlyAdmittedManualInput(store, input);

  const trackPump = (id: string) => {
    const p = Promise.resolve()
      .then(() => engine.pump(id))
      .finally(() => {
        pendingPumps.delete(p);
      });
    pendingPumps.add(p);
    return p;
  };

  const ctx = createTestManagerContext({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks: tasks,
    dispatcher,
    lanes,
    networkRecovery: new NetworkRecovery(),
    isProjectStopped,
    laneStopDecision,
    isExplicitlyAdmittedManualInput,
    patch,
    notify: (id: string) => notified.push(id),
    allEntities: () => specs,
    allProfiles: () => [{id: 'private'}] as any,
    schedulePump: (id: string) => {
      setImmediate(() => void trackPump(id));
    },
    pool: {
      ensureAgent: async (convId: string, admittedInputId?: string) => {
        const queuedForSend = nextQueued(store, convId);
        assert.ok(queuedForSend, 'ensureAgent must be called for a queued input');
        assert.equal(
          admittedInputId,
          queuedForSend.id,
          'production pump must pass verified admittedInputId matching the queued input to ensureAgent',
        );
        return {
          conversation: {},
          send: async (text: string) => {
            const message = store.messages(convId).findLast((m) => m.status === 'sending')!;
            beforeTurn({threadId: store.get(convId).nativeId!, clientUserMessageId: message.id});
            sent.push({text, message, admittedInputId});
            return 'parent-wake-turn-' + sent.length;
          },
        } as any;
      },
    },
  });

  const beforeTurn = createBeforeTurnGuard(ctx, c.id, nativeAgent);
  mail.setParentWakeAdmission(createParentWakeAdmission(ctx));
  mail.setConversationBusyCheck((cid) => lanes.isRuntimeBusy(cid));
  const dispatch = createWorkspaceDispatch(ctx);
  ctx.dispatch = {
    ...dispatch,
    accountChoice: () => ({profile: 'private'}),
  };
  const engine = createTurnEngine(ctx);
  ctx.turnEngine = {
    ...engine,
    pump: (id: string, forceQuotaCheck?: boolean) => {
      const p = Promise.resolve()
        .then(() => engine.pump(id, forceQuotaCheck))
        .finally(() => {
          pendingPumps.delete(p);
        });
      pendingPumps.add(p);
      return p;
    },
  };

  const drainScheduled = async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (pendingPumps.size > 0) {
        await Promise.all([...pendingPumps]);
      }
    }
  };

  const tickAndDrain = async () => {
    await dispatch.workspaceTick();
    await drainScheduled();
  };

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
    const peerStopRev = stopRevision(ownerStops.snapshot(peer, {laneControl: 'open', projectControl: 'open'}))!;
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
    ownerStops,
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
    tickAndDrain,
    drainScheduled,
    pump: () => ctx.turnEngine.pump(c.id),
    sent,
    notified,
  };
}

test('retires obsolete queued child-blocked wake overtaken by newer owner turn and dispatches replacement via scheduled workspaceTick pump', async (t) => {
  const f = twoChildFixture(t);

  // 1) Child A reports waiting_owner -> enqueues child-blocked-* on parent (stays queued)
  f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Need confirmation');
  const staleBlocked = f.store
    .queuedMessages(f.c.id)
    .find((m) => m.id.startsWith('child-blocked-') && m.parentWake);
  assert.ok(staleBlocked, 'child-blocked-* must be enqueued when child A blocks');

  // 2) Owner sends an immediate follow-up message (mid2) while staleBlocked is still queued;
  //    Child A completes while mid2 is running (staleBlocked cannot be retired mid-turn).
  //    Then owner sends mid3 after work-result-A is already in chat history.
  const mid2 = 'owner-2-' + randomUUID();
  f.store.enqueue(f.c.id, mid2, 'Check worker A', [], {deliveryMode: 'immediate'});
  f.store.patchMessage(mid2, {status: 'accepted', nativeTurnId: 'parent-turn-2', taskId: f.parent.id});
  f.tasks.bind(f.c.id, mid2);
  f.store.update(f.c.id, {status: 'running'});

  f.resumeAndCompleteChild(f.a.child.id, f.peerA.id, 'child-a-turn-2', 'Child A completed');
  assert.equal(f.store.message(staleBlocked.id)?.status, 'queued', 'must not retire stale wake while parent is running');

  f.settle(f.c.id, mid2, 'parent-turn-2', 'completed');
  const mid3 = 'owner-3-' + randomUUID();
  f.store.enqueue(f.c.id, mid3, 'Wait for child B', [], {deliveryMode: 'immediate'});
  f.store.patchMessage(mid3, {status: 'accepted', nativeTurnId: 'parent-turn-3', taskId: f.parent.id});
  f.tasks.bind(f.c.id, mid3);
  f.tasks.report(f.c.id, {status: 'waiting_children', summary: 'Still waiting for child B'});
  f.settle(f.c.id, mid3, 'parent-turn-3', 'waiting_children');
  f.tasks.finished(f.c.id, mid3, 'completed');
  f.tasks.disposition.final(f.c.id, mid3, 'parent-turn-3');

  // 3) Child B completes -> workspaceTick MUST retire staleBlocked, enqueue children-*, AND schedule+deliver via real turnEngine (no manual pump!)
  f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'Child B completed');
  await f.tickAndDrain();

  assert.equal(f.store.message(staleBlocked.id)?.status, 'cancelled');
  assert.equal(f.sent.length, 1, 'workspaceTick must schedule and deliver replacement wake via real turnEngine');
  const delivered = f.sent[0].message;
  assert.ok(delivered.id.startsWith('children-'), `expected children-* wake id, got ${delivered.id}`);
  assert.equal(delivered.parentWake?.sourceInputId, mid3);
  assert.equal(delivered.parentWake?.ownerInputId, mid3);
});

test('R1-01: cancelling blocked child A in mixed [blocked A, completed B] wake preserves completed B and wakes parent once (while Stop->Resume still blocks replay)', async (t) => {
  // Case 1: Only A (blocked) and B (completed) exist; A is cancelled -> B is the ONLY completed sibling and must wake parent!
  {
    const f = twoChildFixture(t);
    const origUnblock = f.mail.unblockParents.bind(f.mail);
    f.mail.unblockParents = () => {};
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'Child B completed');
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Child A blocked');
    f.mail.unblockParents = origUnblock;

    f.mail.unblockParents();
    const mixedWake = f.store.queuedMessages(f.c.id).find((m) => m.parentWake);
    assert.ok(mixedWake?.parentWake);
    assert.equal(mixedWake.parentWake.events.length, 2);

    // Cancel Child A (terminal); Child B is now the sole completed sibling!
    f.mail.cancel(f.a.child.id, {reason: 'Owner cancelled blocked child A'});
    await f.tickAndDrain();

    const retiredMsg = f.store.message(mixedWake.id)!;
    assert.equal(retiredMsg.status, 'cancelled');
    assert.equal(retiredMsg.parentWake?.retiredReason, 'event_invalidated');
    assert.equal(retiredMsg.parentWake?.retiredUnconsumedFacts?.length, 1);

    assert.equal(f.sent.length, 1, 'preserved completed sibling B must wake parent via scheduled turnEngine');
    const replacement = f.sent[0].message;
    assert.notEqual(replacement.id, mixedWake.id);
    assert.ok(replacement.id.startsWith('children-'));
    assert.deepEqual(
      replacement.parentWake?.events.map((e) => ({childId: e.childId, event: e.event})),
      [{childId: f.b.child.id, event: 'completed'}],
    );

    // Re-running workspaceTick must NOT duplicate the wake for B
    await f.tickAndDrain();
    assert.equal(f.sent.length, 1);
  }

  // Case 2: Third child C is still running when A is cancelled -> completed B still gets a replacement child-update-* wake!
  // Tests BOTH post-upgrade (with parentWakePending) AND pre-upgrade legacy records (parentWakePending absent, R2-01)!
  for (const legacyPreUpgrade of [false, true]) {
    const f = twoChildFixture(t, {thirdChild: true});
    const origUnblock = f.mail.unblockParents.bind(f.mail);
    f.mail.unblockParents = () => {};
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'Child B completed');
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Child A blocked');
    f.mail.unblockParents = origUnblock;

    f.mail.unblockParents();
    const mixedWake = f.store.queuedMessages(f.c.id).find((m) => m.parentWake)!;
    assert.equal(mixedWake.parentWake?.events.length, 2);
    if (legacyPreUpgrade) {
      const workRow = f.mail.get(f.parent.id);
      workRow.parentWakePending = undefined;
      f.mail.save(workRow);
      assert.equal(f.mail.get(f.parent.id).parentWakePending, undefined);
    }

    f.mail.cancel(f.a.child.id, {reason: 'Cancel A while C is still running'});
    await f.tickAndDrain();

    assert.equal(f.store.message(mixedWake.id)?.status, 'cancelled');
    assert.equal(
      f.sent.length,
      1,
      `completed B must wake parent via child-update-* while C runs (legacy=${legacyPreUpgrade})`,
    );
    assert.notEqual(f.sent[0].message.id, mixedWake.id);
    assert.ok(f.sent[0].message.id.startsWith('child-update-'));
    assert.equal(f.sent[0].admittedInputId, f.sent[0].message.id);
    assert.deepEqual(
      f.sent[0].message.parentWake?.events.map((e) => ({childId: e.childId, event: e.event})),
      [{childId: f.b.child.id, event: 'completed'}],
    );

    // Second tick must NOT re-deliver B
    await f.tickAndDrain();
    assert.equal(f.sent.length, 1);
  }

  // Case 3: Stop -> Resume AFTER mixed wake is retired MUST NOT replay preserved sibling B!
  {
    const f = twoChildFixture(t);
    const origUnblock = f.mail.unblockParents.bind(f.mail);
    f.mail.unblockParents = () => {};
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'Child B completed');
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Child A blocked');
    f.mail.unblockParents = origUnblock;

    f.mail.unblockParents();
    const mixedWake = f.store.queuedMessages(f.c.id).find((m) => m.parentWake)!;
    assert.ok(mixedWake);

    // Owner stops lane BEFORE A is cancelled, then cancels A, then resumes lane -> B must NEVER auto-replay!
    f.ownerStops.transitionLane(f.c.id, {
      scope: 'lane',
      targetId: f.c.id,
      expectedRevision: 0,
      operationId: randomUUID(),
      action: 'stop',
      at: new Date().toISOString(),
    });
    f.tasks.disposition.revokeContinuation(f.c.id, 'stop');
    f.store.update(f.c.id, {status: 'paused_by_owner'});

    f.mail.cancel(f.a.child.id, {reason: 'Cancelled while parent stopped'});
    assert.equal(f.store.message(mixedWake.id)?.status, 'queued', 'must not retire while stopped');

    f.ownerStops.transitionLane(f.c.id, {
      scope: 'lane',
      targetId: f.c.id,
      expectedRevision: 1,
      operationId: randomUUID(),
      action: 'resume',
      at: new Date().toISOString(),
    });
    f.store.update(f.c.id, {status: 'queued'});

    await f.tickAndDrain();
    assert.equal(f.store.message(mixedWake.id)?.status, 'cancelled');
    assert.equal(f.store.message(mixedWake.id)?.parentWake?.retiredReason, undefined);
    assert.equal(f.sent.length, 0, 'Stop->Resume must permanently block replay of pre-Stop sibling B');
  }
});

test('R1-02 & R2-02: single-step parent with continue report restores waiting_children after blocker retirement (both with and without parentWakePending) and wakes on remaining child completion', async (t) => {
  for (const legacyPreUpgrade of [false, true]) {
    const f = twoChildFixture(t, {
      continuationMode: 'single_step',
      initialReportStatus: 'continue',
    });

    // Verify single-step disposition placed parent into waiting_children while keeping report.status === 'continue'
    assert.equal(f.mail.get(f.parent.id).status, 'waiting_children');
    assert.equal(f.mail.get(f.parent.id).report?.status, 'continue');
    assert.equal(f.store.get(f.c.id).status, 'waiting_children');

    // Child A blocks -> notifyBlockedChildrenWork enqueues child-blocked-*, sets p.status='running'
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Blocked on A');
    const staleBlocked = f.store
      .queuedMessages(f.c.id)
      .find((m) => m.id.startsWith('child-blocked-') && m.parentWake);
    assert.ok(staleBlocked);
    assert.equal(f.mail.get(f.parent.id).status, 'running');
    if (legacyPreUpgrade) {
      const workRow = f.mail.get(f.parent.id);
      workRow.parentWakePending = undefined;
      f.mail.save(workRow);
      assert.equal(f.mail.get(f.parent.id).parentWakePending, undefined);
    } else {
      assert.equal(f.mail.get(f.parent.id).parentWakePending?.priorStatus, 'waiting_children');
      assert.equal(f.mail.get(f.parent.id).parentWakePending?.wakeMessageId, staleBlocked.id);
    }

    // Resume Child A while Child B is still running -> retirement MUST restore p.status & chat.status back to waiting_children!
    f.mail.resume(f.a.child.id, 'Proceed on A');
    const retired = reconcileRetiredParentWake(f.store, f.mail, f.c.id);
    assert.deepEqual(retired, [staleBlocked.id]);
    assert.equal(
      f.mail.get(f.parent.id).status,
      'waiting_children',
      `single-step continue parent must restore waiting_children (legacy=${legacyPreUpgrade})`,
    );
    assert.equal(f.mail.get(f.parent.id).parentWakePending, undefined);
    assert.equal(f.store.get(f.c.id).status, 'waiting_children');

    // Now cancel A and complete B -> single-step parent MUST wake automatically via scheduled workspaceTick pump!
    f.mail.cancel(f.a.child.id, {reason: 'No longer needed'});
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B finished');
    await f.tickAndDrain();

    assert.equal(f.sent.length, 1, `single-step parent must wake after restored waiting_children completes (legacy=${legacyPreUpgrade})`);
    assert.ok(f.sent[0].message.id.startsWith('children-'));
    assert.equal(f.sent[0].admittedInputId, f.sent[0].message.id);
  }
});

test('R1-03, R2-03 & R2-04: unresolved incoming work (waiting_owner/uncertain) holds waiting_quota and completed lanes even with queued owner input, and standalone cancel of last blocker releases hold for one scheduled delivery', async (t) => {
  for (const laneStatus of ['waiting_quota', 'completed'] as const) {
    for (const incomingStatus of ['waiting_owner', 'uncertain'] as const) {
      const f = twoChildFixture(t);
      f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Blocked');
      const staleBlocked = f.store.queuedMessages(f.c.id).find((m) => m.parentWake)!;
      assert.ok(staleBlocked);

      // Queue an eligible owner message behind the stale parentWake
      const ownerMsgId = 'owner-next-' + randomUUID();
      f.store.enqueue(f.c.id, ownerMsgId, 'Owner prompt queued while incoming work is unresolved', [], {
        deliveryMode: 'after_step',
      });

      // Attach an independent blocking incoming work (waiting_owner or uncertain) on this lane
      const peerAddr = f.mail.resolve(f.c.project + '/ChildA');
      const parentAddr = f.mail.resolve(f.c.project + '/Parent');
      const incoming = f.mail.submit(peerAddr.id, {
        to: parentAddr.id,
        key: randomUUID(),
        text: 'Independent incoming assignment',
      }).work;
      incoming.status = incomingStatus;
      incoming.conversationId = f.c.id;
      incoming.reason = `Incoming ${incomingStatus} requires owner decision`;
      f.mail.save(incoming);

      f.store.update(f.c.id, {
        status: laneStatus,
        error: laneStatus === 'waiting_quota' ? 'Quota exhausted' : null,
        retryAt: laneStatus === 'waiting_quota' ? new Date(Date.now() + 600_000).toISOString() : null,
      });
      f.mail.resume(f.a.child.id, 'Proceed');

      // Scheduled workspaceTick MUST retire staleBlocked, hold lane in waiting_owner, and send NOTHING (no manual pump!)
      await f.tickAndDrain();

      assert.equal(
        f.store.message(staleBlocked.id)?.status,
        'cancelled',
        `stale wake retires (${laneStatus}/${incomingStatus})`,
      );
      assert.equal(
        f.store.get(f.c.id).status,
        'waiting_owner',
        `lane must hold in waiting_owner (${laneStatus}/${incomingStatus}) despite queued owner message`,
      );
      assert.equal(
        f.store.message(ownerMsgId)?.status,
        'queued',
        `queued owner message must remain queued behind ${incomingStatus} hold`,
      );
      assert.equal(f.sent.length, 0, `scheduled pump must send nothing while incoming work is ${incomingStatus}`);

      // R2-04: Standalone cancellation of the last incoming blocker atomically releases hold to idle
      // and scheduled workspaceTick delivers the queued owner message exactly once!
      f.mail.cancel(incoming.id, {reason: 'Owner cancelled incoming blocker'});
      assert.equal(f.store.get(f.c.id).status, 'idle', 'cancelling last blocker must release waiting_owner hold');
      await f.tickAndDrain();

      assert.equal(f.sent.length, 1, `cancelling last blocker must allow scheduled delivery (${laneStatus}/${incomingStatus})`);
      assert.equal(f.sent[0].message.id, ownerMsgId);
      assert.equal(f.sent[0].admittedInputId, ownerMsgId);
    }
  }

  // R2-04 safety: standalone cancel MUST preserve waiting_owner hold when a second blocker or pending native question remains
  for (const extraHold of ['second_blocker', 'native_question'] as const) {
    const f = twoChildFixture(t);
    const peerAddr = f.mail.resolve(f.c.project + '/ChildA');
    const parentAddr = f.mail.resolve(f.c.project + '/Parent');
    const incoming1 = f.mail.submit(peerAddr.id, {to: parentAddr.id, key: randomUUID(), text: 'Blocker 1'}).work;
    incoming1.status = 'waiting_owner';
    incoming1.conversationId = f.c.id;
    f.mail.save(incoming1);

    const ownerMsgId = 'owner-held-' + randomUUID();
    f.store.enqueue(f.c.id, ownerMsgId, 'Owner prompt still held', [], {deliveryMode: 'after_step'});
    f.store.update(f.c.id, {status: 'waiting_owner'});

    if (extraHold === 'second_blocker') {
      const incoming2 = f.mail.submit(peerAddr.id, {to: parentAddr.id, key: randomUUID(), text: 'Blocker 2'}).work;
      incoming2.status = 'uncertain';
      incoming2.conversationId = f.c.id;
      f.mail.save(incoming2);
    } else {
      f.lanes.requests.set('pending-q', {conversationId: f.c.id, delivery: 'pending'} as any);
    }

    f.mail.cancel(incoming1.id, {reason: 'Cancel first blocker'});
    assert.equal(f.store.get(f.c.id).status, 'waiting_owner', `must preserve waiting_owner under ${extraHold}`);
    await f.tickAndDrain();
    assert.equal(f.sent.length, 0, `must not dispatch owner message under ${extraHold}`);
  }
});

test('clearing stale parentWake in waiting_quota without blocking incoming work unblocks queued owner message via real pump', async (t) => {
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

  await f.tickAndDrain();
  assert.equal(f.store.message(staleBlocked.id)?.status, 'cancelled');
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].message.id, ownerMsgId);
});

test('R1-04: direct reconcileRetiredParentWake enforces full LaneRuntime isRuntimeBusy across all 8 runtime states without passing options callback', (t) => {
  const f = twoChildFixture(t);
  f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'completed', 'A done');
  f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');
  const wake = nextQueued(f.store, f.c.id)!;
  assert.ok(wake?.parentWake);

  // Make wake stale so ONLY runtime-busy fences can prevent retirement
  const p = f.mail.get(f.parent.id);
  p.status = 'completed';
  f.mail.save(p);

  const cases: Array<{name: string; setup: () => void; teardown: () => void}> = [
    {
      name: 'liveTurn (agent.turnId)',
      setup: () => f.lanes.setAgent(f.c.id, {turnId: 'live-native-turn'} as any),
      teardown: () => f.lanes.setAgent(f.c.id, {} as any),
    },
    {
      name: 'assignment',
      setup: () => f.lanes.setAssignment(f.c.id, 'private'),
      teardown: () => f.lanes.clearAssignment(f.c.id),
    },
    {
      name: 'starting',
      setup: () => f.lanes.setStarting(f.c.id, new Promise(() => {}), 'input-1'),
      teardown: () => f.lanes.clearStarting(f.c.id, 'input-1'),
    },
    {
      name: 'pumping',
      setup: () => f.lanes.setPumping(f.c.id, true),
      teardown: () => f.lanes.setPumping(f.c.id, false),
    },
    {
      name: 'changing',
      setup: () => f.lanes.setChanging(f.c.id, true),
      teardown: () => f.lanes.setChanging(f.c.id, false),
    },
    {
      name: 'finishing',
      setup: () => f.lanes.setFinishing(f.c.id, true),
      teardown: () => f.lanes.setFinishing(f.c.id, false),
    },
    {
      name: 'recovering',
      setup: () => f.lanes.setRecovering(f.c.id, true),
      teardown: () => f.lanes.setRecovering(f.c.id, false),
    },
    {
      name: 'pendingRequests',
      setup: () => f.lanes.requests.set('req-1', {conversationId: f.c.id, delivery: 'pending'} as any),
      teardown: () => f.lanes.requests.delete('req-1'),
    },
  ];

  for (const tc of cases) {
    tc.setup();
    assert.equal(f.lanes.isRuntimeBusy(f.c.id), true, `isRuntimeBusy must be true for ${tc.name}`);
    assert.deepEqual(
      reconcileRetiredParentWake(f.store, f.mail, f.c.id),
      [],
      `direct reconcileRetiredParentWake must refuse retirement during ${tc.name}`,
    );
    assert.equal(f.store.message(wake.id)?.status, 'queued', `wake must stay queued during ${tc.name}`);
    tc.teardown();
  }

  // Once runtime is calm, direct call retires cleanly
  assert.equal(f.lanes.isRuntimeBusy(f.c.id), false);
  assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), [wake.id]);
  assert.equal(f.store.message(wake.id)?.status, 'cancelled');
});

test('R1-05: non-404 work read/decode failures roll back entire retirement transaction atomically, while genuine 404 absent works still retire', (t) => {
  // 1) Corrupt activeWork JSON -> must NOT retire wake
  {
    const f = twoChildFixture(t);
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'completed', 'A done');
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');
    const wake = nextQueued(f.store, f.c.id)!;
    assert.ok(wake?.parentWake);

    const origData = (
      f.store.db.prepare('SELECT data FROM workspace_work WHERE id=?').get(f.parent.id) as {data: string}
    ).data;
    f.store.db.prepare('UPDATE workspace_work SET data=? WHERE id=?').run('{corrupt-json', f.parent.id);

    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
    assert.equal(f.store.message(wake.id)?.status, 'queued', 'corrupt activeWork must not trigger retirement');
    assert.equal(f.store.get(f.c.id).status, 'queued');

    f.store.db.prepare('UPDATE workspace_work SET data=? WHERE id=?').run(origData, f.parent.id);
  }

  // 2) Corrupt child work JSON on candidate #2 rolls back candidate #1 cancellation atomically!
  {
    const f = twoChildFixture(t);
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Blocked A');
    const wake1 = f.store.queuedMessages(f.c.id).find((m) => m.parentWake)!;
    assert.ok(wake1?.parentWake);

    // Enqueue a second queued parentWake candidate that references Child B, while making wake1 stale via cancelled Child A
    const wake2Id = 'child-update-' + randomUUID();
    f.store.enqueue(f.c.id, wake2Id, 'Second candidate referencing B', [], {
      role: 'system',
      taskId: f.parent.id,
      deliveryMode: 'after_step',
    });
    f.store.patchMessage(wake2Id, {
      parentWake: {
        ...wake1.parentWake,
        events: [
          {
            childId: f.b.child.id,
            inputId: f.b.childMid,
            turnId: 'child-b-turn-1',
            event: 'blocked',
            facts: 'facts-b',
          },
        ],
      },
    });

    // Make Child A genuinely cancelled (so candidate #1 WOULD retire), then corrupt Child B JSON (non-404!)
    const childA = f.mail.get(f.a.child.id);
    childA.status = 'cancelled';
    f.mail.save(childA);
    f.store.db.prepare('UPDATE workspace_work SET data=? WHERE id=?').run('{bad-json', f.b.child.id);

    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
    assert.equal(
      f.store.message(wake1.id)?.status,
      'queued',
      'candidate #1 cancellation must roll back atomically when candidate #2 hits a decode error',
    );
    assert.equal(f.store.message(wake2Id)?.status, 'queued');
  }

  // 3) Genuine 404 (deleted child row and missing activeWork) IS verified absent and retires cleanly
  {
    const f = twoChildFixture(t);
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'waiting_owner', 'Blocked A');
    const wake = f.store.queuedMessages(f.c.id).find((m) => m.parentWake)!;
    assert.ok(wake?.parentWake);

    f.store.db.prepare('DELETE FROM workspace_attempts WHERE work_id=?').run(f.a.child.id);
    f.store.db.prepare('DELETE FROM workspace_work WHERE id=?').run(f.a.child.id);
    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), [wake.id]);
    assert.equal(f.store.message(wake.id)?.status, 'cancelled');
  }
});

test('retires queued parentWake on taskRetired, sessionRotated, nativeChildren invalidation, and respects all safety fences + zero-write fast path', async (t) => {
  // 1) taskRetired
  {
    const f = twoChildFixture(t);
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'completed', 'A done');
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');
    const wake = nextQueued(f.store, f.c.id)!;
    const p = f.mail.get(f.parent.id);
    p.status = 'completed';
    f.mail.save(p);

    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), [wake.id]);
    assert.equal(f.store.message(wake.id)?.status, 'cancelled');
    assert.equal(f.store.get(f.c.id).status, 'idle');
  }

  // 2) sessionRotated (null and rotated ID)
  for (const rotatedNativeId of [null, 'parent-native-2'] as const) {
    const f = twoChildFixture(t);
    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'completed', 'A done');
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');
    const wake = nextQueued(f.store, f.c.id)!;
    f.store.update(f.c.id, {nativeId: rotatedNativeId, currentExecution: null, executionBinding: undefined});

    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), [wake.id]);
    assert.equal(f.store.message(wake.id)?.status, 'cancelled');
    assert.equal(f.store.get(f.c.id).status, 'idle');
  }

  // 3) native-children invalidation
  {
    const f = twoChildFixture(t);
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
    assert.ok(nativeWake);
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
    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), [nativeWake.id]);
    assert.equal(f.store.message(nativeWake.id)?.status, 'cancelled');
  }

  // 4) Zero-write fast path + safety fences (valid wake, mail.stopped, running/reconciling, project stop, pendingInputId, inflight turn)
  {
    const f = twoChildFixture(t);
    let txCalls = 0;
    const origTx = f.store.transaction.bind(f.store);
    f.store.transaction = ((fn: any, immediate?: boolean) => {
      txCalls++;
      return origTx(fn, immediate);
    }) as any;
    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
    assert.equal(txCalls, 0);
    f.store.transaction = origTx;

    f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'completed', 'A done');
    f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');
    const validWake = nextQueued(f.store, f.c.id)!;
    assert.ok(validWake?.parentWake);

    // Valid wake must NOT be retired
    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
    assert.equal(f.store.message(validWake.id)?.status, 'queued');

    // Make wake stale, verify every fence holds
    const p = f.mail.get(f.parent.id);
    p.status = 'completed';
    f.mail.save(p);

    f.mail.stopped = true;
    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
    f.mail.stopped = false;

    for (const st of ['running', 'reconciling'] as const) {
      f.store.update(f.c.id, {status: st});
      assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
    }
    f.store.update(f.c.id, {status: 'queued'});

    f.ownerStops.transitionProject(f.c.project, {
      scope: 'project',
      targetId: f.c.project,
      expectedRevision: 0,
      operationId: randomUUID(),
      action: 'stop',
      at: new Date().toISOString(),
    });
    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
    f.ownerStops.transitionProject(f.c.project, {
      scope: 'project',
      targetId: f.c.project,
      expectedRevision: 1,
      operationId: randomUUID(),
      action: 'resume',
      at: new Date().toISOString(),
    });

    const origBinding = f.store.get(f.c.id).executionBinding!;
    f.store.update(f.c.id, {executionBinding: {...origBinding, pendingInputId: validWake.id}});
    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
    f.store.update(f.c.id, {executionBinding: origBinding});

    const inflightId = 'inflight-' + randomUUID();
    f.store.enqueue(f.c.id, inflightId, 'In-flight turn', []);
    f.store.patchMessage(inflightId, {status: 'sending'});
    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), []);
    f.store.patchMessage(inflightId, {status: 'cancelled'});

    assert.deepEqual(reconcileRetiredParentWake(f.store, f.mail, f.c.id), [validWake.id]);
    assert.equal(f.store.message(validWake.id)?.status, 'cancelled');
  }
});

test('R2-06: missing active work (404) on a native-children lane retires stale wake cleanly without aborting unblockParents or workspaceTick for unrelated eligible lanes', async (t) => {
  const f = twoChildFixture(t);

  // Create a second unrelated lane with a nativeChildren cohort whose activeTaskId is missing (404)
  // AND a stale queued native-children-* wake referencing that missing active work.
  const ghostChat = f.store.create({
    engine: 'codex',
    profile: 'private',
    cwd: '.',
    project: f.c.project,
    entity: 'ChildB',
    nativeId: 'ghost-native',
  });
  const missingTaskId = 'missing-task-' + randomUUID();
  const ghostWakeId = 'native-children-' + randomUUID();
  f.store.update(ghostChat.id, {
    activeTaskId: missingTaskId,
    status: 'queued',
    nativeChildren: {
      version: 1,
      taskId: missingTaskId,
      sourceInputId: 'missing-source',
      rootTurnId: 'ghost-turn',
      nativeSessionId: 'ghost-native',
      ownerInputId: 'missing-owner',
      authority: 'ghost-auth',
      stopRevision: 'ghost-rev',
      children: [{threadId: 'helper-ghost', turnId: 'h-turn', state: 'completed'}],
    },
  });
  f.store.enqueue(ghostChat.id, ghostWakeId, 'Stale native wake for missing active work', [], {
    role: 'system',
    taskId: missingTaskId,
    deliveryMode: 'after_step',
  });
  f.store.patchMessage(ghostWakeId, {
    parentWake: {
      version: 1,
      taskId: missingTaskId,
      sourceInputId: 'missing-source',
      sourceTurnId: 'ghost-turn',
      ownerInputId: 'missing-owner',
      authority: 'ghost-auth',
      stopRevision: 'ghost-rev',
      events: [
        {
          source: 'codex',
          childId: 'ghost-native',
          inputId: 'missing-source',
          turnId: 'ghost-turn',
          event: 'completed',
          facts: 'ghost-facts',
        },
      ],
    },
  });

  // Also complete both children of the unrelated eligible lane f.c
  const origUnblock = f.mail.unblockParents.bind(f.mail);
  f.mail.unblockParents = () => {};
  f.finishChild(f.peerA.id, f.a.childMid, 'child-a-turn-1', 'completed', 'A done');
  f.finishChild(f.peerB.id, f.b.childMid, 'child-b-turn-1', 'completed', 'B done');
  f.mail.unblockParents = origUnblock;

  // Running unblockParents and workspaceTick MUST NOT throw or set registryError,
  // MUST retire ghostWakeId, AND MUST wake and deliver on the unrelated eligible lane f.c!
  assert.doesNotThrow(() => f.mail.unblockParents());
  await f.tickAndDrain();

  assert.equal(f.mail.registryError, '', 'missing native active work must not trigger registryError');
  assert.equal(f.store.message(ghostWakeId)?.status, 'cancelled', 'stale native wake for missing work must retire');
  assert.equal(f.store.get(ghostChat.id).status, 'idle');
  assert.equal(f.sent.length, 1, 'unrelated eligible lane must still wake and dispatch via scheduled turnEngine');
  assert.ok(f.sent[0].message.id.startsWith('children-'));
  assert.equal(f.sent[0].admittedInputId, f.sent[0].message.id);
});
