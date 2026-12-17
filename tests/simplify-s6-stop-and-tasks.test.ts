import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';

test('S6: retired task-disposition satellite modules and application-watchdog are deleted', () => {
  const retired = [
    'src/task-observation.ts',
    'src/task-scope-registration.ts',
    'src/task-wait-contract.ts',
    'src/owner-action-request.ts',
    'src/owner-wait-evidence.ts',
    'src/external-input-wait.ts',
    'src/workflow/task-disposition-read.ts',
    'src/application-watchdog.ts',
    'src/application-notices.ts',
    'src/clear-check.ts',
    'src/account-repair.ts',
    'src/task-owner-authority.ts',
    'src/task-stages.ts',
  ];
  for (const rel of retired) {
    assert.equal(fs.existsSync(new URL('../' + rel, import.meta.url)), false, `Expected retired file deleted: ${rel}`);
  }
});

test('S6: OwnerTasks + simple TaskDispositionEngine auto-continues when enabled, stops on ownerStop/new owner message, and completes cleanly', () => {
  const store = new Store(':memory:');
  try {
    const mail = new WorkspaceMail(store);
    const tasks = new OwnerTasks(store, mail);

    const c = store.create({
      project: 'p1',
      entity: 'Advisor',
      entityId: randomUUID(),
      title: 'Advisor',
      cwd: process.cwd(),
      engine: 'codex',
      profile: '.codex-1',
      model: 'gpt-5.4',
      autoContinue: true,
      status: 'running',
    });

    // 1. Direct owner input starts a simple task; update_task & report_task require zero ownerScope bureaucracy
    const in1 = randomUUID();
    store.enqueue(c.id, in1, 'Complete three steps', []);
    store.patchMessage(in1, {status: 'accepted', nativeTurnId: 'turn-1', continuationMode: 'continue'});
    tasks.bind(c.id, in1, {continuationMode: 'continue'});

    const updated = tasks.update(c.id, {
      title: 'Simplify Cohavero',
      goal: 'Complete 3 steps',
      plan: [
        {step: 'Step 1', status: 'completed'},
        {step: 'Step 2', status: 'in_progress'},
      ],
      checks: [{text: 'tsc --noEmit', status: 'passed'}],
    });
    assert.equal(updated.title, 'Simplify Cohavero');
    assert.equal(updated.plan?.length, 2);

    const rep1 = tasks.report(c.id, {
      status: 'continue',
      summary: 'Step 1 done',
      nextStep: 'Proceed to step 2',
    });
    assert.equal(rep1.recorded, true);
    assert.equal(rep1.effectiveReport?.status, 'continue');

    // Final with autoContinue=true and no Stop -> enqueues exactly 1 continuation step
    store.patchMessage(in1, {status: 'completed', completionPending: false});
    tasks.finished(c.id, in1, 'completed');
    tasks.disposition.final(c.id, in1, 'turn-1');
    const msgsAfterStep1 = store.messages(c.id);
    assert.equal(msgsAfterStep1.length, 2);
    assert.equal(msgsAfterStep1[1].text, 'Proceed to step 2');
    assert.equal(msgsAfterStep1[1].status, 'queued');

    // 2. If Stop is active, beforeSend cancels queued autoContinue dispatch and final NEVER enqueues new steps!
    store.update(c.id, {status: 'paused_by_owner', autoContinue: false});
    assert.equal(tasks.disposition.beforeSend(store.get(c.id), msgsAfterStep1[1]), false);
    assert.equal(store.message(msgsAfterStep1[1].id)?.status, 'cancelled');

    // 3. Resume with autoContinue=true and report completed -> completes task cleanly!
    const in2 = randomUUID();
    store.update(c.id, {status: 'running'});
    store.enqueue(c.id, in2, 'Finish the task', []);
    store.patchMessage(in2, {status: 'accepted', nativeTurnId: 'turn-2', continuationMode: 'continue'});
    tasks.bind(c.id, in2, {continuationMode: 'continue'});
    tasks.report(c.id, {status: 'completed', summary: 'All steps completed'});
    store.patchMessage(in2, {status: 'completed', completionPending: false});
    tasks.finished(c.id, in2, 'completed');
    tasks.disposition.final(c.id, in2, 'turn-2');
    assert.equal(store.get(c.id).status, 'completed');
    assert.equal(tasks.current(c.id)?.status, 'completed');
    assert.equal(tasks.current(c.id)?.result, 'All steps completed');
  } finally {
    store.close();
  }
});
