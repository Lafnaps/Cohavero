import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {nextQueued} from '../src/delivery.ts';

function fixture(t: any) {
  const store = new Store(':memory:'), mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  t.after(() => store.close());
  const c = store.create({engine: 'codex', profile: 'fixture', cwd: '.'});
  store.update(c.id, {nativeId: 'native', autoContinue: false, status: 'running', error: null});
  store.enqueue(c.id, 'first-owner-input', 'Finish the authorized change', []);
  store.patchMessage('first-owner-input', {status: 'accepted', nativeTurnId: 'first-turn'});
  const w = tasks.bind(c.id, 'first-owner-input')!;
  tasks.update(c.id, {title: 'Finish the change', goal: 'Finish the authorized change'});
  const queue = (extra: any = {}) => {
    store.enqueue(c.id, 'next-owner-input', 'Do the remaining authorized work', [], {
      taskId: w.id,
      deliveryMode: 'after_step',
      ...extra,
    });
  };
  const finish = () => {
    tasks.report(c.id, {status: 'continue', summary: 'The first step is done', nextStep: 'Check the saved change'});
    store.patchMessage('first-owner-input', {status: 'completed', completionPending: false});
    store.update(c.id, {
      status: 'completed',
      error: null,
      executionBinding: {nativeSessionId: 'native', engine: 'codex', profile: 'fixture', executionHostId: null},
      currentExecution: {
        version: 1,
        conversationId: c.id,
        inputId: 'first-owner-input',
        nativeSessionId: 'native',
        turnId: 'first-turn',
        phase: 'finished',
        startedAt: '2026-11-07T01:00:00.000Z',
        startStatus: 'known',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });
    tasks.finished(c.id, 'first-owner-input', 'completed');
  };
  const final = () => tasks.disposition.final(c.id, 'first-owner-input', 'first-turn');
  const automatic = () => store.messages(c.id).filter((m) => m.taskDispatch || m.role === 'system');
  return {store, mail, tasks, c, w, queue, finish, final, automatic};
}

test('managed final leaves an already queued direct owner deliverable with autoContinue off, without a duplicate', (t) => {
  const f = fixture(t);
  f.queue();
  f.finish();
  f.final();
  assert.equal(f.store.get(f.c.id).status, 'idle');
  assert.equal(f.store.get(f.c.id).error, null);
  assert.equal(nextQueued(f.store, f.c.id)?.id, 'next-owner-input');
  assert.equal(f.store.get(f.c.id).autoContinue, false);
  assert.equal(f.automatic().length, 0);
  const messages = f.store.messages(f.c.id);
  f.final();
  f.tasks.disposition.tick();
  assert.deepEqual(f.store.messages(f.c.id), messages);
  assert.equal(f.store.get(f.c.id).status, 'idle');
});

test('single_step without a direct ready owner stays held as single_step_pause (not false waiting_owner); system and work input do not bypass policy', (t) => {
  for (const queued of [null, {role: 'system', sender: 'AgentWorkspace'}, {workId: 'incoming-work'}]) {
    const f = fixture(t);
    if (queued) f.queue(queued);
    f.finish();
    f.final();
    const expectedStatus = queued ? 'idle' : 'completed';
    assert.equal(f.store.get(f.c.id).status, expectedStatus);
    assert.equal(f.store.get(f.c.id).autoContinue, false);
    assert.equal(f.store.messages(f.c.id).filter((m) => m.taskDispatch).length, 0);
    if (!queued) {
      assert.equal(f.mail.get(f.w.id).taskDisposition?.outcome?.kind, 'single_step_pause');
    }
  }
});

test('a real owner Stop or manager stop keeps precedence over a queued owner', (t) => {
  for (const stop of ['owner', 'manager'] as const) {
    const f = fixture(t);
    f.queue();
    f.finish();
    if (stop === 'owner') f.store.update(f.c.id, {status: 'paused_by_owner'});
    else f.mail.stopped = true;
    f.final();
    assert.equal(f.store.get(f.c.id).status, stop === 'owner' ? 'paused_by_owner' : 'waiting_owner');
    assert.equal(f.store.message('next-owner-input')!.status, 'queued');
    assert.equal(f.automatic().length, 0);
  }
});

test('a repeated old final cannot overwrite a newer active owner execution or deliver it again', (t) => {
  const f = fixture(t);
  f.queue();
  f.finish();
  f.final();
  f.store.patchMessage('next-owner-input', {status: 'accepted', nativeTurnId: 'next-turn'});
  f.tasks.bind(f.c.id, 'next-owner-input');
  f.store.update(f.c.id, {
    status: 'running',
    currentExecution: {
      ...f.store.get(f.c.id).currentExecution!,
      inputId: 'next-owner-input',
      turnId: 'next-turn',
      phase: 'running',
    },
  });
  const before = f.store.get(f.c.id), messages = f.store.messages(f.c.id), work = f.mail.get(f.w.id);
  f.final();
  f.tasks.disposition.tick();
  assert.deepEqual(f.store.get(f.c.id), before);
  assert.deepEqual(f.store.messages(f.c.id), messages);
  assert.deepEqual(f.mail.get(f.w.id), work);
  assert.equal(nextQueued(f.store, f.c.id), undefined);
  assert.equal(f.automatic().length, 0);
});
