import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {stopRevision} from '../src/lane-availability.ts';
import {nextQueued} from '../src/delivery.ts';
import {resolveSameTaskOwnerId} from '../src/same-task-authority.ts';
import {effectiveSettings} from '../ui/effective-settings.ts';

function setupWorkspace(t: any) {
  const store = new Store(':memory:');
  store.db.exec('CREATE TABLE IF NOT EXISTS dispatcher_meta(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  t.after(() => store.close());

  const project = 'Chain-' + randomUUID();
  const specs = ['Orchestration', 'UI', 'Delivery'].map(entity => ({
    project, entity, charter: entity + '.md', cwd: '.',
  })) as any;
  mail.sync(specs);
  mail.setParentWakeAdmission((c) => !c.ownerStop?.stopped && !new OwnerStopStore(store).project(c.project)?.stopped);

  const rootEntity = mail.resolve(project + '/Orchestration');
  const uiEntity = mail.resolve(project + '/UI');
  const deliveryEntity = mail.resolve(project + '/Delivery');

  const root = store.create({
    engine: 'codex', profile: 'private', cwd: '.', project, entity: 'Orchestration',
    nativeId: 'orch-native', autoContinue: true,
  });
  const ui = store.create({
    engine: 'codex', profile: 'private', cwd: '.', project, entity: 'UI', nativeId: 'ui-native',
  });
  const delivery = store.create({
    engine: 'gemini', profile: '.gemini', cwd: '.', project, entity: 'Delivery', nativeId: 'gemini-native',
  });

  // 62 historical unactivated works that must remain completely untouched
  const historical = Array.from({length: 62}, () =>
    mail.submit(rootEntity.id, {to: uiEntity.id, key: randomUUID(), text: 'Historical unactivated'}).work.id);
  const snapshotHistorical = () =>
    JSON.stringify(historical.map(id => store.db.prepare('SELECT * FROM workspace_work WHERE id=?').get(id)));
  const historicalBefore = snapshotHistorical();

  const stopSnap = (c: any) => stopRevision(new OwnerStopStore(store).snapshot(c, {laneControl: 'open', projectControl: 'open'}))!;

  // Direct call to extracted production helper src/same-task-authority.ts (no source.indexOf copy!)
  const resolveActivateOwnerId = () => {
    const c = store.get(root.id), task = tasks.current(root.id), input = store.activeInput(root.id);
    return resolveSameTaskOwnerId({
      input, task, conversation: c, store, workspaceMail: mail,
      laneStopDecision: (chat: any) => Boolean(chat?.ownerStop?.stopped),
    });
  };

  const startTurn = (chatId: string, msgId: string, turnId: string) => {
    const chat = store.get(chatId);
    const isGemini = chat.engine === 'gemini';
    const actualTurnId = isGemini ? 'gemini-' + msgId : turnId;
    store.patchMessage(msgId, {
      status: 'accepted', nativeTurnId: actualTurnId,
      ...(isGemini ? {turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: actualTurnId, inputId: msgId}} : {}),
    });
    const m = store.message(msgId)!;
    if (m.workId) mail.started(m);
    else tasks.bind(chatId, msgId);
    store.update(chatId, {
      status: 'running', error: null,
      executionBinding: {engine: chat.engine, profile: chat.profile, nativeSessionId: chat.nativeId!, executionHostId: null},
      currentExecution: {
        version: 1, conversationId: chatId, inputId: msgId, turnId: actualTurnId, nativeSessionId: chat.nativeId!,
        phase: 'running',
        startStatus: isGemini ? 'unavailable' : 'known',
        startedAt: isGemini ? null : '2026-11-19T07:00:00.000Z',
        startSource: isGemini ? null : 'native_turn_started_at',
        precision: isGemini ? null : 'seconds',
        ...(isGemini ? {turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: actualTurnId, inputId: msgId}} : {}),
      },
    });
    return actualTurnId;
  };

  const finishTurn = (chatId: string, msgId: string, turnId: string, replyText?: string) => {
    if (replyText) {
      const rid = 'reply-' + randomUUID();
      store.reply(chatId, rid, replyText);
      store.patchMessage(rid, {status: 'completed', nativeTurnId: turnId});
    }
    const m = store.message(msgId)!;
    store.patchMessage(msgId, {status: 'completed', completionPending: false});
    const cur = store.get(chatId).currentExecution!;
    store.update(chatId, {status: 'completed', currentExecution: {...cur, phase: 'finished'}});
    if (m.workId) mail.finished(store.message(msgId)!, 'completed');
    else tasks.disposition.final(chatId, msgId, turnId);
  };

  return {
    store, mail, tasks, root, ui, delivery, rootEntity, uiEntity, deliveryEntity,
    stopSnap, resolveActivateOwnerId, startTurn, finishTurn, snapshotHistorical, historicalBefore,
  };
}

test('multi-hop Owner -> Child1 (Codex) -> parentWake -> activate_work + bind Child2 (Gemini) -> parentWake -> completed with ZERO manual "Continue"', t => {
  const f = setupWorkspace(t);

  // 1. Single owner message (with trailing space to test quote trim simultaneously!)
  const ownerId = 'owner-' + randomUUID();
  const ownerText = 'Fix the UI and verify delivery end to end ';
  f.store.enqueue(f.root.id, ownerId, ownerText, []);
  const rootTurn1 = f.startTurn(f.root.id, ownerId, 'orch-turn-1');

  // Register scope using trimmed quote (no trailing space) -> must succeed cleanly!
  const trimmedQuote = ownerText.trim();
  f.tasks.update(f.root.id, {
    title: 'Fix and delivery',
    ownerScope: {
      ownerInputId: ownerId,
      quote: trimmedQuote,
      obligations: [{
        id: 'full-fix', title: 'Fix and verification', nextStep: 'Launch UI lane', priority: 1,
        authority: {ownerInputId: ownerId, quote: trimmedQuote},
      }],
    },
  });
  const parentTask = f.tasks.current(f.root.id)!;

  // Activate Child 1 (UI) WITHOUT pre-binding o.dependencies (simulating async child start after report_task!)
  const child1 = f.mail.submit(f.rootEntity.id, {to: f.uiEntity.id, key: randomUUID(), parent: parentTask.id, text: 'Fix UI'}).work;
  const ownerForChild1 = f.resolveActivateOwnerId();
  assert.equal(ownerForChild1, ownerId);
  const child1Mid = f.mail.attachAutoDispatch(child1.id, f.ui.id, () => {}, {
    ownerConversationId: f.root.id, ownerInputId: ownerForChild1!,
    ownerTaskId: parentTask.id, expectedStopRevision: f.stopSnap(f.ui),
    policyUpdatedAt: 1, autoDispatchSince: 1, cutoffWorkRowId: 0,
  })!;

  // Orchestration calls report_task(waiting_children) -> effectiveReport is 'waiting_children', w.status becomes 'waiting_children'
  const rep1 = f.tasks.report(f.root.id, {status: 'waiting_children', summary: 'UI dispatched'});
  assert.equal((rep1 as any).effectiveReport.status, 'waiting_children');
  f.finishTurn(f.root.id, ownerId, rootTurn1);
  assert.equal(f.mail.get(parentTask.id).status, 'waiting_children');

  // Child 1 now starts and completes
  const child1Turn = f.startTurn(f.ui.id, child1Mid, 'ui-turn-1');
  f.mail.report(f.ui.id, {status: 'completed', summary: 'UI fixed cleanly'});
  f.finishTurn(f.ui.id, child1Mid, child1Turn);

  // unblockParents MUST wake Orchestration even though parent status was 'running' (repStatus='continue')!
  f.mail.unblockParents();
  const wake1 = nextQueued(f.store, f.root.id);
  assert.ok(wake1?.parentWake, 'Parent must wake automatically after Child 1 finishes');
  assert.equal(f.store.inputDispatchAllowed(wake1!), true);

  // 2. Orchestration runs inside wake1 (service turn - no manual "Continue" from owner)
  const rootTurn2 = f.startTurn(f.root.id, wake1!.id, 'orch-turn-2');
  const ownerForChild2 = f.resolveActivateOwnerId();
  assert.equal(ownerForChild2, ownerId, 'Service turn must resolve latest verified ownerInputId for activate_work');

  // Orchestration submits & activates Child 2 (Delivery on Gemini!) inside service turn!
  const child2 = f.mail.submit(f.rootEntity.id, {to: f.deliveryEntity.id, key: randomUUID(), parent: parentTask.id, text: 'Verify Gemini lane'}).work;
  const child2Mid = f.mail.attachAutoDispatch(child2.id, f.delivery.id, () => {}, {
    ownerConversationId: f.root.id, ownerInputId: ownerForChild2!,
    ownerTaskId: parentTask.id, expectedStopRevision: f.stopSnap(f.delivery),
    policyUpdatedAt: 1, autoDispatchSince: 1, cutoffWorkRowId: 0,
  })!;
  const child2Turn = f.startTurn(f.delivery.id, child2Mid, 'unused-for-gemini');

  // Orchestration binds Child 2 dependency in update_task FROM INSIDE parentWake service turn!
  f.tasks.update(f.root.id, {
    ownerScope: {
      ownerInputId: ownerId,
      quote: trimmedQuote,
      obligations: [{
        id: 'full-fix', title: 'Fix and verification', nextStep: 'Launch UI lane', priority: 1,
        authority: {ownerInputId: ownerId, quote: trimmedQuote},
        dependencies: [{kind: 'child', workId: child2.id, inputId: child2Mid, turnId: child2Turn, nativeId: 'gemini-native'}],
      }],
    },
  });
  const rep2 = f.tasks.report(f.root.id, {status: 'waiting_children', summary: 'Waiting for Gemini Delivery'});
  assert.equal((rep2 as any).effectiveReport.status, 'waiting_children');
  f.finishTurn(f.root.id, wake1!.id, rootTurn2);
  assert.equal(f.mail.get(parentTask.id).status, 'waiting_children');

  // Child 2 (Gemini, startStatus='unavailable' + verified adapter_input_id) completes!
  f.mail.report(f.delivery.id, {status: 'completed', summary: 'Gemini verified'});
  f.finishTurn(f.delivery.id, child2Mid, child2Turn);

  // unblockParents MUST wake Orchestration a SECOND time from wake1 -> wake2!
  f.mail.unblockParents();
  const wake2 = nextQueued(f.store, f.root.id);
  assert.ok(wake2?.parentWake, 'Parent must wake automatically after Child 2 (Gemini) finishes');
  assert.notEqual(wake2!.id, wake1!.id);
  assert.equal(f.store.inputDispatchAllowed(wake2!), true);

  // 3. Orchestration runs wake2, publishes final reply, and completes the entire task!
  const rootTurn3 = f.startTurn(f.root.id, wake2!.id, 'orch-turn-3');
  const finalReplyId = 'reply-final-' + randomUUID();
  f.store.reply(f.root.id, finalReplyId, 'Everything fixed and verified without a single manual Continue.');
  f.store.patchMessage(finalReplyId, {status: 'completed', authorKind: 'primary', taskId: parentTask.id, nativeTurnId: rootTurn3});
  const rep3 = f.tasks.report(f.root.id, {
    status: 'completed',
    summary: 'Complete',
    obligationResults: [{id: 'full-fix', evidence: [finalReplyId]}],
  });
  assert.equal((rep3 as any).effectiveReport.status, 'completed');
  f.finishTurn(f.root.id, wake2!.id, rootTurn3);

  assert.equal(f.mail.get(parentTask.id).status, 'completed');
  assert.equal(f.snapshotHistorical(), f.historicalBefore, 'All 62 historical queued works remain untouched');
});

test('Stop blocks same-task service activate_work; Codex with unavailable startStatus is still refused', t => {
  const f = setupWorkspace(t);
  const ownerId = 'owner-' + randomUUID(), ownerText = 'Check Stop fence';
  f.store.enqueue(f.root.id, ownerId, ownerText, []);
  const t1 = f.startTurn(f.root.id, ownerId, 't1');
  f.tasks.update(f.root.id, {
    ownerScope: {
      ownerInputId: ownerId, quote: ownerText,
      obligations: [{id: 'ob1', title: 'Ob1', nextStep: 'Step', priority: 1, authority: {ownerInputId: ownerId, quote: ownerText}}],
    },
  });
  const task = f.tasks.current(f.root.id)!;
  const c1 = f.mail.submit(f.rootEntity.id, {to: f.uiEntity.id, key: randomUUID(), parent: task.id, text: 'C1'}).work;
  const c1Mid = f.mail.attachAutoDispatch(c1.id, f.ui.id, () => {}, {
    ownerConversationId: f.root.id, ownerInputId: ownerId,
    ownerTaskId: task.id, expectedStopRevision: f.stopSnap(f.ui),
    policyUpdatedAt: 1, autoDispatchSince: 1, cutoffWorkRowId: 0,
  })!;
  f.tasks.report(f.root.id, {status: 'waiting_children', summary: 'Wait'});
  f.finishTurn(f.root.id, ownerId, t1);

  const c1Turn = f.startTurn(f.ui.id, c1Mid, 'ui-t1');
  f.mail.report(f.ui.id, {status: 'completed', summary: 'Done'});
  f.finishTurn(f.ui.id, c1Mid, c1Turn);

  // Corrupting Codex child startStatus to 'unavailable' must refuse parentWake!
  const savedExec = f.store.get(f.ui.id).currentExecution!;
  f.store.update(f.ui.id, {currentExecution: {...savedExec, startStatus: 'unavailable'}});
  f.mail.unblockParents();
  assert.equal(nextQueued(f.store, f.root.id), undefined, 'Codex with unavailable startStatus must never wake parent');

  // Restore valid Codex execution -> wakes parent; then owner presses Stop -> service turn cannot activate_work!
  f.store.update(f.ui.id, {currentExecution: savedExec});
  f.mail.unblockParents();
  const wake = nextQueued(f.store, f.root.id)!;
  assert.ok(wake?.parentWake);
  f.startTurn(f.root.id, wake.id, 't2');
  new OwnerStopStore(f.store).transitionLane(f.root.id, {
    scope: 'lane', targetId: f.root.id, expectedRevision: 0, operationId: randomUUID(), action: 'stop', at: new Date().toISOString(),
  });
  assert.equal(f.resolveActivateOwnerId(), undefined, 'Stopped lane must never admit service activate_work');
});

test('Gemini executionSettings acknowledgment resolves real model and effort in UI effectiveSettings instead of unknown', () => {
  const store = new Store(':memory:');
  try {
    const conn = {};
    const chat = store.create({
      engine: 'gemini', profile: '.gemini', cwd: '.', nativeId: 'gem-session-1',
      model: 'gemini-4-carbon', effort: 'high', status: 'running',
    });
    const mid = 'msg-' + randomUUID(), turnId = 'gemini-' + mid;
    const id = {conversationId: chat.id, nativeSessionId: 'gem-session-1', engine: 'gemini' as const, profile: '.gemini', executionHostId: null};
    store.enqueue(chat.id, mid, 'Hello Gemini', []);
    store.patchMessage(mid, {status: 'sending'});
    // Exact order of GeminiAgent.send -> settingsTurnStarting -> turnAcknowledged -> executionSettings
    store.executionSettings.begin(id, mid, conn);
    store.patchMessage(mid, {status: 'accepted', nativeTurnId: turnId});
    store.update(chat.id, {
      status: 'running',
      executionBinding: {engine: 'gemini', profile: '.gemini', nativeSessionId: 'gem-session-1', executionHostId: null},
      currentExecution: {
        version: 1, conversationId: chat.id, inputId: mid, turnId, nativeSessionId: 'gem-session-1',
        phase: 'running', startStatus: 'unavailable', startedAt: null, startSource: null, precision: null,
        turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: turnId, inputId: mid},
      },
    });
    store.executionSettings.acknowledged({
      ...id, version: 1, inputId: mid, turnId, phase: 'running',
      model: {value: 'gemini-4-carbon', status: 'accepted', source: 'turn_start_ack'},
      effort: {value: 'high', status: 'accepted', source: 'turn_start_ack'},
      serviceTier: {value: null, status: 'unknown', source: null},
    }, conn);

    const detail = store.executionSettings.detail(store.get(chat.id), conn);
    assert.equal(detail.executionSettings?.model.value, 'gemini-4-carbon');
    assert.equal(detail.executionSettings?.effort.value, 'high');

    const uiView = effectiveSettings(store.get(chat.id), {
      ...detail,
      execution: store.get(chat.id).currentExecution,
    }, true);
    assert.equal(uiView.current.model.text, 'gemini-4-carbon');
    assert.equal(uiView.current.effort.text, 'high');
  } finally {
    store.close();
  }
});
