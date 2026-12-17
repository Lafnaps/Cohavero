import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {chatProgress} from '../src/chat-progress.ts';
import {chatContext, chatProgressScope} from '../src/chat-context.ts';
import {
  completedWorkspaceProgress,
  mergeProgressMessage,
  publicProgressKind,
  workspaceProgressType,
} from '../src/public-progress.ts';
import {messageFactFingerprint, recordSystemFact} from '../src/system-facts.ts';
import {completedProgress} from '../ui/completed-progress.ts';

const at = (n: number) => new Date(Date.parse('2026-12-17T10:00:00Z') + n * 1000).toISOString();
const stepId = (seed: string) => 'task-step-' + createHash('sha256').update(seed).digest('hex').slice(0, 24);

function makeTaskStep(seed: string, extra: any = {}) {
  const id = extra.id ?? stepId(seed);
  const taskId = extra.taskId ?? 'task-1';
  const kind = extra.dispatchKind ?? 'scheduled';
  const row: any = {
    id,
    role: 'system',
    status: 'completed',
    sender: 'AgentWorkspace · task',
    taskId,
    nativeTurnId: 'gemini-' + id,
    createdAt: at(1),
    text: 'Check step ' + seed,
    attachments: [],
    taskDispatch: {
      version: 1,
      id,
      taskId,
      kind,
      decisionKey: `${taskId}:1:owner:${seed}`,
      stopRevision: 'secret-stop-revision-token',
    },
    ...extra,
  };
  delete row.dispatchKind;
  return row;
}

function makeHandover(extra: any = {}) {
  const id = extra.id ?? 'handover-g175-abcdef123456';
  const taskId = extra.taskId ?? 'task-1';
  return {
    id,
    role: 'system',
    status: 'completed',
    sender: 'AgentWorkspace · handover',
    taskId,
    nativeTurnId: 'gemini-' + id,
    createdAt: at(2),
    text: 'Resume after handover',
    attachments: [],
    selfContinue: {
      version: 1,
      kind: 'handover_resume',
      taskId,
      resumeId: id,
      facts: 'internal-handover-facts-digest',
    },
    ...extra,
  };
}

function makeAuditResume(extra: any = {}) {
  const id = extra.id ?? randomUUID();
  const taskId = extra.taskId ?? 'task-1';
  return {
    id,
    role: 'system',
    status: 'completed',
    sender: 'AgentWorkspace · audit',
    taskId,
    nativeTurnId: 'gemini-' + id,
    createdAt: at(3),
    text: 'Sidecar audit finished',
    attachments: [],
    selfContinue: {
      version: 1,
      kind: 'audit_resume',
      auditId: randomUUID(),
      taskId,
      resumeId: id,
    },
    ...extra,
  };
}

function makeFixture(t: any) {
  assert(process.env.AW_TEST_ROOT);
  const root = path.join(process.env.AW_TEST_ROOT!, 'g175-step-fold-' + randomUUID());
  fs.mkdirSync(root, {recursive: true});
  const cfg: any = {runtime: root, userRoot: path.join(root, 'users')};
  const db = new Store(path.join(root, 'workspace.sqlite'));
  t.after(() => db.close());
  const c = db.create({engine: 'codex', profile: '.codex-fixture', cwd: root, nativeId: randomUUID(), createdAt: at(0)});
  const dir = path.join(cfg.userRoot, c.profile, 'sessions', '2026', '12', '17');
  fs.mkdirSync(dir, {recursive: true});
  const primary = path.join(dir, 'rollout-' + c.nativeId + '.jsonl');
  fs.writeFileSync(primary, JSON.stringify({type: 'session_meta', payload: {id: c.nativeId}}) + '\n');
  const save = (row: any) => {
    db.enqueue(c.id, row.id, row.text, row.attachments || []);
    db.patchMessage(row.id, row);
    return row;
  };
  return {root, cfg, db, c, dir, save};
}

test('G175-1: workspaceProgressType strictly validates task-step, handover_resume, and audit_resume', () => {
  const scheduled = makeTaskStep('sched', {dispatchKind: 'scheduled'});
  const immediate = makeTaskStep('imm', {dispatchKind: 'immediate'});
  const handover = makeHandover();
  const audit = makeAuditResume();

  for (const row of [scheduled, immediate, handover, audit]) {
    assert.equal(workspaceProgressType(row), 'continuation', row.id);
    assert.equal(completedWorkspaceProgress(row), true, row.id);
    assert.equal(publicProgressKind(row), 'notice', row.id);
  }

  // JSON-encoded receipts (as returned by SQLite json_extract) are also accepted.
  assert.equal(
    workspaceProgressType({...scheduled, taskDispatch: JSON.stringify(scheduled.taskDispatch)}),
    'continuation',
  );
  assert.equal(
    workspaceProgressType({...handover, selfContinue: JSON.stringify(handover.selfContinue)}),
    'continuation',
  );
  assert.equal(
    workspaceProgressType({...audit, selfContinue: JSON.stringify(audit.selfContinue)}),
    'continuation',
  );

  // Legacy localized sender is accepted ONLY with a verified operational factCode/originCode.
  const legacyTask = makeTaskStep('legacy', {sender: 'LegacySender', originCode: 'task_continuation'});
  assert.equal(workspaceProgressType(legacyTask), 'continuation');
  assert.equal(workspaceProgressType({...legacyTask, originCode: undefined}), null);
  assert.equal(workspaceProgressType({...legacyTask, originCode: 'acceptance_continuation'}), null);

  // Fail-closed negative checks for task-step.
  for (const patch of [
    {role: 'user'},
    {id: 'task-step-short'},
    {sender: 'Unknown'},
    {recipient: 'Project/Peer'},
    {purpose: 'workspace_work'},
    {workId: 'peer-work'},
    {taskId: null},
    {nativeTurnId: null},
    {parentTurnId: 'other-turn'},
    {authorKind: 'child'},
    {taskDispatch: null},
    {taskDispatch: {...scheduled.taskDispatch, version: 2}},
    {taskDispatch: {...scheduled.taskDispatch, id: stepId('other')}},
    {taskDispatch: {...scheduled.taskDispatch, taskId: 'other-task'}},
    {taskDispatch: {...scheduled.taskDispatch, kind: 'manual'}},
  ]) {
    assert.equal(workspaceProgressType({...scheduled, ...patch}), null, JSON.stringify(patch));
    assert.equal(publicProgressKind({...scheduled, ...patch}), null, JSON.stringify(patch));
  }

  // Fail-closed negative checks for handover_resume and audit_resume.
  for (const patch of [
    {sender: 'Unknown'},
    {selfContinue: null},
    {selfContinue: {...handover.selfContinue, kind: 'other'}},
    {selfContinue: {...handover.selfContinue, taskId: 'wrong-task'}},
    {selfContinue: {...handover.selfContinue, resumeId: 'wrong-id'}},
  ]) {
    assert.equal(workspaceProgressType({...handover, ...patch}), null, JSON.stringify(patch));
  }
  for (const patch of [
    {sender: 'Unknown'},
    {selfContinue: {...audit.selfContinue, auditId: ''}},
    {selfContinue: {...audit.selfContinue, taskId: 'wrong-task'}},
    {selfContinue: {...audit.selfContinue, resumeId: 'wrong-id'}},
  ]) {
    assert.equal(workspaceProgressType({...audit, ...patch}), null, JSON.stringify(patch));
  }

  // Non-completed and completionPending continuations stay non-public; errors remain errors.
  for (const status of ['queued', 'sending', 'accepted', 'streaming', 'uncertain', 'interrupted', 'waiting_children']) {
    for (const kind of [undefined, 'notice']) {
      assert.equal(publicProgressKind(makeTaskStep('pending-' + status, {status, kind})), null);
    }
  }
  assert.equal(publicProgressKind(makeTaskStep('cp', {completionPending: true})), null);
  assert.equal(publicProgressKind(makeTaskStep('err', {status: 'uncertain', kind: 'error'})), 'error');
});

test('G175-2: chatProgress exposes task-step/handover/audit notices without leaking receipts and resets v6 cursors', async (t) => {
  const f = makeFixture(t);
  const step1 = f.save(makeTaskStep('s1', {createdAt: at(1)}));
  const legacyStep = f.save(makeTaskStep('legacy-s2', {sender: 'LegacyTaskSender', createdAt: at(2)}));
  recordSystemFact(f.db.db, {
    scope: 'operational',
    objectType: 'message',
    objectId: legacyStep.id,
    versionOrSeq: '0',
    conversationId: f.c.id,
    factKind: 'message_origin',
    code: 'task_continuation',
    ruleVersion: 1,
    basis: 'test_g175',
    sourceFingerprint: messageFactFingerprint({...legacyStep, conversationId: f.c.id}),
  });
  const hand = f.save(makeHandover({createdAt: at(3)}));
  const aud = f.save(makeAuditResume({createdAt: at(4)}));
  const unfinished = f.save(makeTaskStep('active', {status: 'accepted', createdAt: at(5)}));

  const beforeDb = f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all();

  const v6Source = createHash('sha256')
    .update(JSON.stringify(['progress-v6', f.c.id, f.c.engine, f.c.profile, f.c.nativeId, f.c.createdAt]))
    .digest('hex');
  const v6Cursor = Buffer.from(JSON.stringify({source: v6Source, db: null, event: 1, native: null})).toString('base64url');
  await assert.rejects(chatProgress(f.cfg, f.c.id, v6Cursor), (err: any) => err?.status === 400 && err?.code === 'INVALID_PROGRESS_CURSOR');

  const page = await chatProgress(f.cfg, f.c.id);
  const byId = new Map(page.entries.map((e: any) => [e.id, e]));
  for (const row of [step1, legacyStep, hand, aud]) {
    const e = byId.get(row.id);
    assert.ok(e, 'Expected entry in /progress: ' + row.id);
    assert.equal(e.kind, 'notice');
    assert.equal(e.progressType, 'continuation');
    assert.equal('taskDispatch' in e, false);
    assert.equal('selfContinue' in e, false);
    assert.equal('factCode' in e, false);
  }
  assert.equal(byId.get(legacyStep.id).originCode, 'task_continuation');
  assert.equal(byId.has(unfinished.id), false, 'Unfinished task-step must stay out of /progress');
  const serialized = JSON.stringify(page);
  assert.equal(serialized.includes('secret-stop-revision-token'), false);
  assert.equal(serialized.includes('internal-handover-facts-digest'), false);

  assert.deepEqual(f.db.db.prepare('SELECT data FROM messages ORDER BY rowid').all(), beforeDb);
});

test('G175-2b: chatContext and chatProgressScope attribute helpers spawned under task-step/handover/audit turns', async (t) => {
  const f = makeFixture(t);
  const step1 = f.save(makeTaskStep('ctx-s1', {createdAt: at(1)}));
  const hand = f.save(makeHandover({createdAt: at(2)}));
  const aud = f.save(makeAuditResume({createdAt: at(3)}));

  const childThread = randomUUID();
  const childFile = path.join(f.dir, 'rollout-' + childThread + '.jsonl');
  fs.writeFileSync(
    childFile,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: {id: childThread, timestamp: at(6), source: {subagent: {thread_spawn: {parent_thread_id: f.c.nativeId, agent_path: '/root/helper'}}}},
      }),
      JSON.stringify({
        type: 'turn_context',
        timestamp: at(7),
        payload: {turn_id: 'helper-turn-1', root_turn_id: step1.nativeTurnId},
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: at(7),
        payload: {type: 'message', role: 'assistant', id: 'h1', phase: 'final_answer', internal_chat_message_metadata_passthrough: {turn_id: 'helper-turn-1'}},
      }),
    ].join('\n') + '\n',
  );
  f.save({
    id: 'native-h1',
    role: 'assistant',
    authorKind: 'child',
    status: 'completed',
    nativeTurnId: 'helper-turn-1',
    createdAt: at(7),
    text: 'Helper output',
  });
  const ctx = await chatContext(f.cfg, f.c.id);
  assert.equal(ctx.tasks.find((x: any) => x.id === step1.nativeTurnId)?.title, 'Task continuation');
  assert.equal(ctx.tasks.find((x: any) => x.id === hand.nativeTurnId)?.title, 'Shift handover');
  assert.equal(ctx.tasks.find((x: any) => x.id === aud.nativeTurnId)?.title, 'Audit continuation');
  const scope = await chatProgressScope(f.cfg, f.c.id);
  assert.equal(scope.messages['native-h1']?.taskId, step1.taskId);
  assert.equal(scope.messages['native-h1']?.parentTurnId, step1.nativeTurnId);
});

test('G175-3: completedProgress folds finished system continuation triggers immediately per finished step and preserves guards', () => {
  const runningTask = {id: 'task-1', status: 'running', createdAt: at(0), updatedAt: at(50)};
  const completedTask = {id: 'task-1', status: 'completed', createdAt: at(0), updatedAt: at(100)};

  const s1 = makeTaskStep('one', {createdAt: at(1)});
  const s1Prog = {
    id: 'prog-1',
    role: 'assistant',
    status: 'commentary',
    authorKind: 'primary',
    turnProgress: true,
    taskId: 'task-1',
    nativeTurnId: s1.nativeTurnId,
    createdAt: at(2),
    text: 'Working on step 1',
  };
  const s1Final = {
    id: 'final-1',
    role: 'assistant',
    status: 'completed',
    authorKind: 'primary',
    taskId: 'task-1',
    nativeTurnId: s1.nativeTurnId,
    createdAt: at(3),
    text: 'Step 1 done',
  };
  const s2Active = makeTaskStep('two', {status: 'accepted', createdAt: at(4)});
  const handDone = makeHandover({createdAt: at(5)});
  const handFinal = {
    id: 'final-hand',
    role: 'assistant',
    status: 'completed',
    authorKind: 'primary',
    taskId: 'task-1',
    nativeTurnId: handDone.nativeTurnId,
    createdAt: at(6),
    text: 'Handover step done',
  };
  const audDone = makeAuditResume({createdAt: at(7)});
  const audFinal = {
    id: 'final-aud',
    role: 'assistant',
    status: 'completed',
    authorKind: 'primary',
    taskId: 'task-1',
    nativeTurnId: audDone.nativeTurnId,
    createdAt: at(8),
    text: 'Audit step done',
  };
  const withAttach = makeTaskStep('att', {createdAt: at(9), attachments: ['file-1']});
  const withAttachFinal = {
    id: 'final-att',
    role: 'assistant',
    status: 'completed',
    authorKind: 'primary',
    taskId: 'task-1',
    nativeTurnId: withAttach.nativeTurnId,
    createdAt: at(10),
    text: 'Attachment step done',
  };

  const rows = [s1, s1Prog, s1Final, s2Active, handDone, handFinal, audDone, audFinal, withAttach, withAttachFinal];
  const available = new Set([s1.id, s1Prog.id, handDone.id, audDone.id, withAttach.id]);

  // While task is still running, every finished step continuation folds with its turn immediately.
  const whileRunning = completedProgress(rows, true, [runningTask], available);
  assert.equal(whileRunning.get(s1.id), 2, 'Step 1 system trigger and turnProgress group together');
  assert.equal(whileRunning.get(s1Prog.id), 0);
  assert.equal(whileRunning.get(handDone.id), 1);
  assert.equal(whileRunning.get(audDone.id), 1);
  assert.equal(whileRunning.has(s2Active.id), false, 'Active step stays visible');
  assert.equal(whileRunning.has(withAttach.id), false, 'Attachment-bearing step stays visible');
  assert.equal(whileRunning.has(s1Final.id), false, 'Primary assistant replies never fold');

  // While tasks snapshot is still loading (null), finished step continuations also stay folded without flashing.
  const whileLoading = completedProgress(rows, true, null, available);
  assert.equal(whileLoading.get(s1.id), 2);
  assert.equal(whileLoading.get(handDone.id), 1);
  assert.equal(whileLoading.get(audDone.id), 1);
  assert.equal(whileLoading.has(s2Active.id), false);

  // If progress entries are not yet loaded (empty availableIds), system continuations are NOT hidden.
  const notLoaded = completedProgress(rows, true, [runningTask], new Set());
  assert.equal(notLoaded.has(s1.id), false);
  assert.equal(notLoaded.has(handDone.id), false);
  assert.equal(notLoaded.has(audDone.id), false);
  assert.equal(notLoaded.get(s1Prog.id), 1, 'turnProgress still folds independently');

  // When the whole task is completed (no active accepted/streaming rows), all finished steps merge into a single task fold.
  const settledRows = rows.filter((r) => r !== s2Active);
  const whenCompleted = completedProgress(settledRows, true, [completedTask], available);
  assert.equal(whenCompleted.get(s1.id), 4);
  assert.equal(whenCompleted.get(s1Prog.id), 0);
  assert.equal(whenCompleted.get(handDone.id), 0);
  assert.equal(whenCompleted.get(audDone.id), 0);
  assert.equal(whenCompleted.has(withAttach.id), false);

  // If a reopened accepted step exists, task-level grouping stays disabled while already-finished turns stay per-turn folded.
  const reopenedFold = completedProgress(rows, true, [completedTask], available);
  assert.equal(reopenedFold.get(s1.id), 2);
  assert.equal(reopenedFold.has(s2Active.id), false);

  // Disabling collapse unfolds everything.
  assert.equal(completedProgress(rows, false, [completedTask], available).size, 0);

  // Merged database progress entry (without raw taskDispatch) also folds via progressType.
  const dbEntry = {
    id: s1.id,
    source: 'database',
    role: 'system',
    status: 'completed',
    kind: 'notice',
    progressType: 'continuation',
    taskId: 'task-1',
    nativeTurnId: s1.nativeTurnId,
    createdAt: at(1),
    text: s1.text,
  };
  const merged = mergeProgressMessage(dbEntry, {...s1, taskDispatch: undefined});
  const fromDbEntry = completedProgress([merged, s1Final], true, [runningTask], new Set([s1.id]));
  assert.equal(fromDbEntry.get(s1.id), 1);

  // Sanitized Gemini/Claude ?view=chat payloads put the turn ID in adapterTurnId (nativeTurnId=null).
  const sanitizedStep = mergeProgressMessage(
    dbEntry,
    {...s1, nativeTurnId: null, adapterTurnId: s1.nativeTurnId},
  );
  const sanitizedProg = {...s1Prog, nativeTurnId: null, adapterTurnId: s1.nativeTurnId};
  const sanitizedFinal = {...s1Final, nativeTurnId: null, adapterTurnId: s1.nativeTurnId};
  const geminiRunningFold = completedProgress(
    [sanitizedStep, sanitizedProg, sanitizedFinal],
    true,
    [runningTask],
    new Set([s1.id, s1Prog.id]),
  );
  assert.equal(geminiRunningFold.get(s1.id), 2, 'Sanitized Gemini step + turnProgress must fold immediately while task is running');
  assert.equal(geminiRunningFold.get(s1Prog.id), 0);
  assert.equal(geminiRunningFold.has(sanitizedFinal.id), false);
});
