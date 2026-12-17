import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {
  evaluateParentWakeEligibility,
  verifyColleagueChildWakeReceipt,
} from '../src/manual-parent-wake.ts';

test('SEQ 117 Wave C: verifyColleagueChildWakeReceipt relies on durable receipts and ignores unrelated/null peer.currentExecution', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-seq117-wavec-'));
  const store = new Store(path.join(tmpRoot, 'workspace.sqlite'));
  t.after(() => {
    try {
      store.close();
    } catch {}
    try {
      fs.rmSync(tmpRoot, {recursive: true, force: true});
    } catch {}
  });

  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  // Hold automatic wake during setup so we can assert verifyColleagueChildWakeReceipt across all 3 peer states.
  mail.setParentWakeAdmission(() => false);

  const projectId = randomUUID();
  const parentEntityId = randomUUID();
  const childEntityId = randomUUID();
  mail.sync([
    {
      id: parentEntityId,
      project: projectId,
      entity: 'Advisor',
      title: 'Advisor',
      cwd: tmpRoot,
      charter: '',
      lastEngine: 'codex',
      defaultEngine: 'codex',
      engines: {
        codex: {profile: '.codex', sessionId: 'nat-parent', model: 'gpt-5'},
        claude: {profile: '.claude', sessionId: '', model: ''},
        gemini: {profile: '.gemini', sessionId: '', model: ''},
      },
    } as any,
    {
      id: childEntityId,
      project: projectId,
      entity: 'Worker',
      title: 'Worker',
      cwd: tmpRoot,
      charter: '',
      lastEngine: 'codex',
      defaultEngine: 'codex',
      engines: {
        codex: {profile: '.codex', sessionId: 'nat-child', model: 'gpt-5'},
        claude: {profile: '.claude', sessionId: '', model: ''},
        gemini: {profile: '.gemini', sessionId: '', model: ''},
      },
    } as any,
  ]);

  const parentChat = store.create({
    project: projectId,
    entity: 'Advisor',
    entityId: parentEntityId,
    title: 'Advisor',
    cwd: tmpRoot,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5',
    nativeId: 'nat-parent',
  });
  const childChat = store.create({
    project: projectId,
    entity: 'Worker',
    entityId: childEntityId,
    title: 'Worker',
    cwd: tmpRoot,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5',
    nativeId: 'nat-child',
  });

  const ownerMsgId = 'owner-msg-' + randomUUID().slice(0, 8);
  store.enqueue(parentChat.id, ownerMsgId, 'Run audit', []);
  ownerTasks.bind(parentChat.id, ownerMsgId, {continuationMode: 'continue', stopRevision: 'rev-1'});
  const parentTask = ownerTasks.current(parentChat.id)!;
  store.patchMessage(ownerMsgId, {
    status: 'completed',
    completionPending: false,
    nativeTurnId: 'turn-parent-1',
    taskId: parentTask.id,
  });
  store.update(parentChat.id, {
    status: 'waiting_children',
    activeTaskId: parentTask.id,
    executionBinding: {
      engine: 'codex',
      profile: '.codex',
      nativeSessionId: 'nat-parent',
      executionHostId: null,
      previousTurnId: null,
      pendingInputId: null,
    },
    currentExecution: {
      version: 1,
      conversationId: parentChat.id,
      nativeSessionId: 'nat-parent',
      inputId: ownerMsgId,
      turnId: 'turn-parent-1',
      phase: 'finished',
      startStatus: 'known',
      startedAt: new Date().toISOString(),
    } as any,
  });
  mail.save({...mail.get(parentTask.id), status: 'waiting_children', messageId: ownerMsgId});

  const childWork = mail.submit(parentEntityId, {
    to: childEntityId,
    key: 'child-wavec-' + randomUUID().slice(0, 8),
    text: 'Check Wave C',
    parent: parentTask.id,
  }).work;
  const dispatchedMsgId = mail.attachAutoDispatch(childWork.id, childChat.id, () => {}, {
    expectedStopRevision: 'rev-1',
    policyUpdatedAt: 1,
    autoDispatchSince: 1,
    cutoffWorkRowId: 0,
    ownerConversationId: parentChat.id,
    ownerInputId: ownerMsgId,
    ownerTaskId: parentTask.id,
  })!;
  assert.ok(dispatchedMsgId);
  mail.started(store.message(dispatchedMsgId)!);
  store.patchMessage(dispatchedMsgId, {
    status: 'accepted',
    nativeTurnId: 'turn-child-1',
  });
  mail.report(childChat.id, {status: 'completed', summary: 'Done', attachments: []});
  store.patchMessage(dispatchedMsgId, {
    status: 'completed',
    completionPending: false,
  });
  mail.finished(store.message(dispatchedMsgId)!, 'completed');
  mail.setParentWakeAdmission(() => true);

  // Case 1: peer.currentExecution is null (e.g. after model switch) -> durable receipt still proves wake
  store.update(childChat.id, {
    status: 'completed',
    currentExecution: undefined,
    executionBinding: {
      engine: 'codex',
      profile: '.codex',
      nativeSessionId: 'nat-child',
      executionHostId: null,
      previousTurnId: 'turn-child-1',
      pendingInputId: null,
    },
  });
  const ctx = evaluateParentWakeEligibility(store, mail, mail.get(parentTask.id));
  assert.ok(ctx, 'parent wake context should be eligible');
  const evNullExec = verifyColleagueChildWakeReceipt(store, mail, ctx, mail.get(childWork.id));
  assert.ok(evNullExec, 'durable receipt must succeed when peer.currentExecution is null');
  assert.equal(evNullExec.event, 'completed');

  // Case 2: peer moved to a newer unrelated input -> durable receipt still proves wake
  store.update(childChat.id, {
    currentExecution: {
      version: 1,
      conversationId: childChat.id,
      nativeSessionId: 'nat-child',
      inputId: 'other-later-input',
      turnId: 'turn-later',
      phase: 'running',
      startStatus: 'known',
      startedAt: new Date().toISOString(),
    } as any,
  });
  const evLaterExec = verifyColleagueChildWakeReceipt(store, mail, ctx, mail.get(childWork.id));
  assert.ok(evLaterExec, 'durable receipt must succeed when peer moved to a later task');

  // Case 3: fail-closed when THIS exact input is still pending in executionBinding.pendingInputId
  store.update(childChat.id, {
    executionBinding: {
      engine: 'codex',
      profile: '.codex',
      nativeSessionId: 'nat-child',
      executionHostId: null,
      previousTurnId: null,
      pendingInputId: dispatchedMsgId,
    },
  });
  const evPending = verifyColleagueChildWakeReceipt(store, mail, ctx, mail.get(childWork.id));
  assert.equal(evPending, null, 'must fail closed while exact input is still pending in executionBinding');
});

test('SEQ 117 Wave C: decomposed server modules stay compact and within size budgets', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const lines = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8').split(/\r?\n/).length;

  assert.ok(lines('src/workspace-mail.ts') < 500, `src/workspace-mail.ts got ${lines('src/workspace-mail.ts')}`);
  assert.ok(lines('src/manager-chat-routes.ts') < 600, `src/manager-chat-routes.ts got ${lines('src/manager-chat-routes.ts')}`);
  assert.ok(lines('src/task-disposition.ts') < 800, `src/task-disposition.ts got ${lines('src/task-disposition.ts')}`);
  assert.ok(lines('ui/split-pane.tsx') < 450, `ui/split-pane.tsx got ${lines('ui/split-pane.tsx')}`);
  for (const rel of [
    'src/workflow/mail-store.ts',
    'src/workflow/mail-dispatch.ts',
    'src/workflow/mail-lifecycle.ts',
    'src/manager-chat-settings-routes.ts',
    'src/manager-chat-control-routes.ts',
  ]) {
    assert.ok(fs.existsSync(path.join(root, rel)), `Expected extracted module ${rel}`);
  }
});
