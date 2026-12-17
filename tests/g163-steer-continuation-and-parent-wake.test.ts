import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {handleManagerChatRoute} from '../src/manager-chat-routes.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {manualParentWake} from '../src/manual-parent-wake.ts';
import {unblockWaitingParents} from '../src/workflow/mail-lifecycle.ts';
import {autoDispatchRequestHash} from '../src/harness-workflow/manual-work.ts';
import {stopRevision} from '../src/lane-availability.ts';
import {settingsIdentity} from '../src/execution-settings.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function syncTestEntities(mail: WorkspaceMail, dir: string, specs: Array<{id: string; project: string; entity: string; title?: string}>) {
  mail.sync(
    specs.map((s) => ({
      id: s.id,
      project: s.project,
      entity: s.entity,
      title: s.title || s.entity,
      cwd: dir,
      charter: path.join(dir, `${s.entity}.md`),
      handoff: path.join(dir, 'Handoff.md'),
      memory: path.join(dir, 'MEMORY.md'),
      defaultEngine: 'codex',
      description: '',
      available: true,
      archived: false,
      engines: {
        codex: {sessionId: '', profile: '.codex-work', model: 'gpt-6.3-astra', filter: ''},
        claude: {sessionId: '', profile: '', model: '', filter: ''},
        gemini: {sessionId: '', profile: '', model: '', filter: ''},
      },
    })) as any,
  );
}

function makeChildCompletedFixture(
  store: Store,
  mail: WorkspaceMail,
  ownerStops: OwnerStopStore,
  parentChat: any,
  parentTask: any,
  parentInputId: string,
  childChat: any,
  childEntityId: string,
  parentEntityId: string,
) {
  const {work: childWork} = mail.submit(parentEntityId, {
    key: 'child-' + randomUUID(),
    to: childEntityId,
    kind: 'task',
    text: 'Configure DHCP reservation',
    parent: parentTask.id,
    cause: parentTask.id,
  });
  const childInputId = randomUUID();
  const childTurnId = 'turn-child-' + randomUUID().slice(0, 8);
  const childStopRev = stopRevision(ownerStops.snapshot(childChat, {laneControl: 'open', projectControl: 'open'}))!;
  const arBase = {
    version: 1 as const,
    workId: childWork.id,
    conversationId: childChat.id,
    inputId: childInputId,
    expectedStopRevision: childStopRev,
    policyUpdatedAt: Date.now() - 10_000,
    autoDispatchSince: Date.now() - 10_000,
    cutoffWorkRowId: 1,
    admittedAt: new Date().toISOString(),
    ownerConversationId: parentChat.id,
    ownerInputId: parentInputId,
    ownerTaskId: parentTask.id,
  };
  const autoDispatch = {
    ...arBase,
    requestHash: autoDispatchRequestHash(childWork.id, childChat.id, arBase),
  };

  store.enqueue(childChat.id, childInputId, 'Configure DHCP reservation', [], {
    role: 'system',
    sender: 'Host-Config',
  });
  store.patchMessage(childInputId, {
    workId: childWork.id,
    purpose: 'workspace_work',
    status: 'completed',
    completionPending: false,
    nativeTurnId: childTurnId,
  });
  store.update(childChat.id, {
    status: 'completed',
    executionBinding: {
      nativeSessionId: childChat.nativeId,
      engine: childChat.engine,
      profile: childChat.profile,
      executionHostId: null,
      pendingInputId: null,
      previousTurnId: null,
    },
    currentExecution: {
      version: 1,
      conversationId: childChat.id,
      nativeSessionId: childChat.nativeId,
      turnId: childTurnId,
      inputId: childInputId,
      phase: 'finished',
      startedAt: new Date().toISOString(),
      startStatus: 'known',
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });
  store.db
    .prepare('INSERT INTO workspace_attempts (id, work_id, data) VALUES (?, ?, ?)')
    .run(
      childInputId,
      childWork.id,
      JSON.stringify({id: childInputId, workId: childWork.id, conversationId: childChat.id, status: 'completed'}),
    );

  const freshChild = mail.get(childWork.id);
  freshChild.autoDispatch = autoDispatch;
  freshChild.conversationId = childChat.id;
  freshChild.messageId = childInputId;
  freshChild.status = 'completed';
  freshChild.reason = 'DHCP 192.0.2.50 reserved';
  freshChild.result = 'DHCP 192.0.2.50 reserved';
  freshChild.report = {
    settingsIdentity: settingsIdentity(store.get(childChat.id)),
    turnId: childTurnId,
    status: 'completed',
    summary: 'DHCP 192.0.2.50 reserved',
    nextStep: '',
    messageId: childInputId,
    attachments: [],
  };
  mail.save(freshChild);
  return mail.get(childWork.id);
}

test('G163-1: Confirmed owner steer preserves continuationAuth & autoContinue so refined turn continues, while Stop still revokes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g163-steer-preserve-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    mail.setParentWakeAdmission(() => true);
    const tasks = new OwnerTasks(store, mail);
    const ownerStops = new OwnerStopStore(store);

    const hostEntId = randomUUID();
    syncTestEntities(mail, dir, [{id: hostEntId, project: 'proj-host', entity: 'Host-Config'}]);
    const chat = store.create({
      id: randomUUID(),
      title: 'Host-Config',
      project: 'proj-host',
      entity: 'Host-Config',
      entityId: hostEntId,
      cwd: dir,
      engine: 'codex',
      profile: '.codex-work',
      model: 'gpt-6.3-astra',
      effort: 'high',
      autoContinue: true,
      status: 'running',
      nativeId: 'sess-host-1',
    });
    const mainInputId = randomUUID();
    store.enqueue(chat.id, mainInputId, 'Configure Workstation-A management in Lab-1', [], {deliveryMode: 'immediate'});
    store.patchMessage(mainInputId, {status: 'accepted', nativeTurnId: 'turn-host-1', continuationMode: 'continue'});
    tasks.bind(chat.id, mainInputId, {continuationMode: 'continue'});
    const task = tasks.update(chat.id, {title: 'Workstation-A Lab-1', goal: 'Remote mgmt in Lab-1'});

    class FakeCodex {
      turnId = 'turn-host-1';
      async steer() {
        return 'turn-host-1';
      }
    }
    const agent = new FakeCodex();
    const lanes = new LaneRuntime();
    lanes.setAgent(chat.id, agent as any);

    const steerId = randomUUID();
    const steerPayload = {
      id: steerId,
      text: 'Note that Workstation-A already connected to Lab-1 today',
      attachments: [],
      mode: 'steer',
      expectedTurnId: 'turn-host-1',
    };
    let statusCode = 0;
    const res: any = {writeHead(s: number) { statusCode = s; }, setHeader() {}, end() {}};
    await handleManagerChatRoute(
      {method: 'POST'} as any,
      res,
      new URL(`http://127.0.0.1/api/conversations/${chat.id}/messages`),
      ['api', 'conversations', chat.id, 'messages'],
      createTestManagerContext({
        cfg: {work: dir} as any,
        store,
        workspaceMail: mail,
        ownerTasks: tasks,
        ownerStops,
        lanes,
        body: async () => steerPayload,
        codexAgentClass: FakeCodex as any,
      }),
    );
    assert.equal(statusCode, 202);
    assert.equal(store.message(steerId)?.status, 'steered');
    assert.equal(store.get(chat.id).autoContinue, true, 'steer must NOT disable autoContinue');
    assert.equal(mail.get(task.id).continuationAuth?.revokedAt, undefined, 'steer must NOT revoke continuationAuth');

    // Agent incorporates refinement and calls report_task(status='continue')
    tasks.report(chat.id, {
      status: 'continue',
      summary: 'Noted that Workstation-A already connected to Lab-1; continuing setup.',
      nextStep: 'Configure WPA2/WPA3 on Workstation-A',
    });
    const engine = createTurnEngine(
      createTestManagerContext({
        cfg: {work: dir} as any,
        store,
        workspaceMail: mail,
        ownerTasks: tasks,
        isExplicitlyAdmittedManualInput: () => true,
        patch: (cid, patchVal) => store.update(cid, patchVal),
        dispatch: {accountChoice: () => ({profile: '.codex-work'})},
        pool: {ensureAgent: async () => agent as any},
        allProfiles: () => [{id: '.codex-work', engine: 'codex', hasLogin: true, provider: 'openai'}] as any,
        schedulePump: () => {},
      }),
    );
    await engine.finish(chat.id, {id: 'turn-host-1', status: 'completed'});

    // Next step MUST be enqueued cleanly (no single_step_pause!)
    assert.equal(store.message(steerId)?.status, 'steered_completed');
    const queued = store.queuedMessages(chat.id);
    assert.equal(queued.length, 1, 'continuationAuth preserved across steer must enqueue nextStep');
    assert.equal(queued[0].text, 'Configure WPA2/WPA3 on Workstation-A');
    assert.equal(mail.get(task.id).continuationAuth?.revokedAt, undefined);

    // Explicit Stop MUST still revoke continuationAuth and cancel queued step!
    tasks.disposition.revokeContinuation(chat.id, 'stop');
    assert.equal(mail.get(task.id).continuationAuth?.revokedReason, 'stop');
    assert.equal(store.queuedMessages(chat.id).length, 0);
  } finally {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G163-2: report_task(continue) pausing with open colleague child transitions to waiting_children and auto-wakes on child completion', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g163-pause-open-child-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    mail.setParentWakeAdmission(() => true);
    const tasks = new OwnerTasks(store, mail);
    const ownerStops = new OwnerStopStore(store);

    const hostEntId = randomUUID();
    const routerEntId = randomUUID();
    syncTestEntities(mail, dir, [
      {id: hostEntId, project: 'proj-host', entity: 'Host-Config'},
      {id: routerEntId, project: 'proj-net', entity: 'Router-Worker'},
    ]);

    const parentChat = store.create({
      id: randomUUID(),
      title: 'Host-Config',
      project: 'proj-host',
      entity: 'Host-Config',
      entityId: hostEntId,
      cwd: dir,
      engine: 'codex',
      profile: '.codex-work',
      model: 'gpt-6.3-astra',
      effort: 'high',
      autoContinue: false,
      status: 'running',
      nativeId: 'sess-parent-2',
    });
    const childChat = store.create({
      id: randomUUID(),
      title: 'Router-Worker',
      project: 'proj-net',
      entity: 'Router-Worker',
      entityId: routerEntId,
      cwd: dir,
      engine: 'codex',
      profile: '.codex-work',
      model: 'gpt-6.3-astra',
      effort: 'high',
      autoContinue: false,
      status: 'running',
      nativeId: 'sess-child-2',
    });

    const parentInputId = randomUUID();
    const parentTurnId = 'turn-parent-2';
    store.enqueue(parentChat.id, parentInputId, 'Setup Lab-1', [], {deliveryMode: 'immediate'});
    store.patchMessage(parentInputId, {
      status: 'accepted',
      nativeTurnId: parentTurnId,
      continuationMode: 'single_step',
    });
    tasks.bind(parentChat.id, parentInputId, {continuationMode: 'single_step'});
    const parentTask = tasks.update(parentChat.id, {title: 'Lab-1 Setup', goal: 'Lab-1 Setup'});

    // Submit an OPEN child work to Router-Worker BEFORE parent finishes
    const {work: childWork} = mail.submit(hostEntId, {
      key: 'lab1-dhcp-' + randomUUID(),
      to: routerEntId,
      kind: 'task',
      text: 'Reserve IP on Lab-1',
      parent: parentTask.id,
      cause: parentTask.id,
    });
    assert.equal(childWork.status, 'queued');

    // Parent finishes with report_task(status='continue') in single_step mode while child is open
    tasks.report(parentChat.id, {
      status: 'continue',
      summary: 'Delegated to Router-Worker, ready for next step',
      nextStep: 'Continue with Wi-Fi profile and Router-Worker IP',
    });
    store.patchMessage(parentInputId, {status: 'completed', completionPending: false});
    tasks.disposition.final(parentChat.id, parentInputId, parentTurnId);

    // Must transition to waiting_children (NOT completed + single_step_pause)!
    assert.equal(mail.get(parentTask.id).status, 'waiting_children');
    assert.equal(store.get(parentChat.id).status, 'waiting_children');
  } finally {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G163-3: Legacy/paused parent in single_step_pause (incl. historical steer revocation) wakes on completed colleague child, while Stop remains blocked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g163-legacy-steer-wake-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    mail.setParentWakeAdmission(() => true);
    const tasks = new OwnerTasks(store, mail);
    const ownerStops = new OwnerStopStore(store);

    const hostEntId = randomUUID();
    const routerEntId = randomUUID();
    syncTestEntities(mail, dir, [
      {id: hostEntId, project: 'proj-host', entity: 'Host-Config'},
      {id: routerEntId, project: 'proj-net', entity: 'Router-Worker'},
    ]);

    const parentChat = store.create({
      id: randomUUID(),
      title: 'Host-Config',
      project: 'proj-host',
      entity: 'Host-Config',
      entityId: hostEntId,
      cwd: dir,
      engine: 'codex',
      profile: '.codex-work',
      model: 'gpt-6.3-astra',
      effort: 'high',
      autoContinue: false,
      status: 'completed',
      nativeId: 'sess-parent-3',
    });
    const childChat = store.create({
      id: randomUUID(),
      title: 'Router-Worker',
      project: 'proj-net',
      entity: 'Router-Worker',
      entityId: routerEntId,
      cwd: dir,
      engine: 'codex',
      profile: '.codex-work',
      model: 'gpt-6.3-astra',
      effort: 'high',
      autoContinue: false,
      status: 'completed',
      nativeId: 'sess-child-3',
    });

    const parentInputId = randomUUID();
    const parentTurnId = 'turn-parent-3';
    store.enqueue(parentChat.id, parentInputId, 'Setup Lab-1 Workstation-A', [], {deliveryMode: 'immediate'});
    store.patchMessage(parentInputId, {
      status: 'accepted',
      nativeTurnId: parentTurnId,
      continuationMode: 'continue',
    });
    tasks.bind(parentChat.id, parentInputId, {continuationMode: 'continue'});
    const parentTask = tasks.update(parentChat.id, {title: 'Lab-1 Workstation-A', goal: 'Lab-1 Workstation-A'});
    store.patchMessage(parentInputId, {status: 'completed', completionPending: false});

    // Record a steered_completed message on the same turn (exact Host-Config scenario)
    const steerId = randomUUID();
    store.enqueue(parentChat.id, steerId, 'Workstation-A already connected to Lab-1', [], {
      deliveryMode: 'immediate',
      taskId: parentTask.id,
    });
    store.patchMessage(steerId, {status: 'steered_completed', nativeTurnId: parentTurnId, taskId: parentTask.id});

    store.update(parentChat.id, {
      status: 'completed',
      executionBinding: {
        nativeSessionId: parentChat.nativeId!,
        engine: parentChat.engine,
        profile: parentChat.profile,
        executionHostId: null,
        pendingInputId: null,
        previousTurnId: null,
      },
      currentExecution: {
        version: 1,
        conversationId: parentChat.id,
        nativeSessionId: parentChat.nativeId!,
        turnId: parentTurnId,
        inputId: parentInputId,
        phase: 'finished',
        startedAt: new Date().toISOString(),
        startStatus: 'known',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });

    // Simulate historical pre-G163 state: continuationAuth revoked by 'steer', report='continue', single_step_pause
    const pWork = mail.get(parentTask.id);
    pWork.status = 'running';
    pWork.continuationAuth = {
      ...pWork.continuationAuth!,
      revokedAt: Date.now() - 5000,
      revokedReason: 'steer',
    };
    pWork.report = {
      settingsIdentity: settingsIdentity(store.get(parentChat.id)),
      turnId: parentTurnId,
      status: 'continue',
      summary: 'Delegated to Router-Worker',
      nextStep: 'Continue Lab-1 setup',
      messageId: parentInputId,
      attachments: [],
    };
    pWork.taskDisposition = {
      version: 1,
      dispatches: 0,
      outcome: {
        version: 1,
        kind: 'single_step_pause',
        inputId: parentInputId,
        turnId: parentTurnId,
        ownerInputId: parentInputId,
        reason: 'Delegated to Router-Worker',
        nextStep: 'Continue Lab-1 setup',
        recordedAt: Date.now() - 4000,
      },
    };
    mail.save(pWork);

    // Child Router-Worker finishes with durable receipt
    makeChildCompletedFixture(store, mail, ownerStops, parentChat, pWork, parentInputId, childChat, routerEntId, hostEntId);

    // 1. Negative check: if revokedReason is 'stop' or 'project_stop', manualParentWake MUST return undefined!
    const stoppedWork = mail.get(parentTask.id);
    stoppedWork.continuationAuth = {...stoppedWork.continuationAuth!, revokedReason: 'stop'};
    mail.save(stoppedWork);
    assert.equal(manualParentWake(store, mail, mail.get(parentTask.id)), undefined, 'stop revocation must block wake');

    stoppedWork.continuationAuth = {...stoppedWork.continuationAuth!, revokedReason: 'project_stop'};
    mail.save(stoppedWork);
    assert.equal(manualParentWake(store, mail, mail.get(parentTask.id)), undefined, 'project_stop revocation must block wake');

    // 2. Restore historical 'steer' revocation -> manualParentWake & reconcileParentWorks MUST wake parent!
    stoppedWork.continuationAuth = {...stoppedWork.continuationAuth!, revokedReason: 'steer'};
    mail.save(stoppedWork);

    const wake = manualParentWake(store, mail, mail.get(parentTask.id));
    assert.ok(wake, 'historical single_step_pause with steer revocation must wake when colleague child completes');
    assert.equal(wake.events.length, 1);

    unblockWaitingParents(mail);
    const queued = store.queuedMessages(parentChat.id);
    assert.equal(queued.length, 1, 'unblockWaitingParents must enqueue colleague wake message');
    assert.equal(queued[0].sender, 'AgentWorkspace · continuation');
    assert.match(queued[0].text, /DHCP 192\.0\.2\.50 reserved/);
    assert.equal(store.get(parentChat.id).status, 'queued');
  } finally {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
