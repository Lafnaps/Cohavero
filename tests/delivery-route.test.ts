import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {handleManagerChatRoute} from '../src/manager-chat-routes.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function makeRes() {
  const state = {status: 0, body: ''};
  const res: any = {
    writeHead(status: number) {
      state.status = status;
    },
    setHeader() {},
    end(chunk?: string) {
      if (chunk) state.body += String(chunk);
    },
  };
  return {
    res,
    json: () => ({status: state.status, ...(state.body ? JSON.parse(state.body) : {})}),
  };
}

function fixture(engine: 'codex' | 'claude' = 'codex') {
  const store = new Store(':memory:'),
    mail = new WorkspaceMail(store),
    tasks = new OwnerTasks(store, mail),
    ownerStops = new OwnerStopStore(store);
  const c = store.create({engine, profile: 'fixture', cwd: '.', status: 'running'});
  store.enqueue(c.id, 'initial-input', 'task', []);
  store.patchMessage('initial-input', {status: 'accepted', nativeTurnId: 'turn-1'});
  tasks.bind(c.id, 'initial-input');
  let steers = 0,
    interrupts = 0;
  class FakeCodexAgent {
    turnId = 'turn-1';
    async steer() {
      steers++;
      return this.turnId;
    }
    async interrupt() {
      interrupts++;
    }
  }
  const agent: any =
    engine === 'codex'
      ? new FakeCodexAgent()
      : {
          async interrupt() {
            interrupts++;
          },
        };
  const lanes = new LaneRuntime();
  lanes.setAgent(c.id, agent as any);

  const send = async (data: any) => {
    const {res, json} = makeRes();
    const url = new URL(`http://127.0.0.1/api/conversations/${c.id}/messages`);
    await handleManagerChatRoute(
      {method: 'POST'} as any,
      res,
      url,
      ['api', 'conversations', c.id, 'messages'],
      createTestManagerContext({
        cfg: {work: '.'} as any,
        store,
        workspaceMail: mail,
        ownerTasks: tasks,
        ownerStops,
        lanes,
        body: async () => data,
        codexAgentClass: FakeCodexAgent as any,
      }),
    );
    return json();
  };

  const resume = async (data: any) => {
    const {res, json} = makeRes();
    const url = new URL(`http://127.0.0.1/internal/conversations/${c.id}/continue_after_update`);
    const handled = await handleManagerInternalRoute(
      {method: 'POST', socket: {remoteAddress: '127.0.0.1'}} as any,
      res,
      url,
      ['internal', 'conversations', c.id, 'continue_after_update'],
      createTestManagerContext({
        cfg: {work: '.'} as any,
        store,
        workspaceMail: mail,
        ownerTasks: tasks,
        lanes,
        body: async () => data,
        dispatch: {workspaceConversation: async () => c},
      }),
    );
    return {handled, body: handled ? json() : null};
  };

  return {store, mail, tasks, c, send, resume, counts: () => ({steers, interrupts})};
}

test('actual route: Codex immediate steer confirms once; stale native turn rejected before enqueue', async () => {
  const f = fixture();
  try {
    const input = {id: 'steer-message', text: 'Correction', mode: 'immediate', expectedTurnId: 'turn-1'};
    assert.equal((await f.send(input)).message.status, 'steered');
    assert.equal((await f.send(input)).duplicate, true);
    assert.equal(f.counts().steers, 1);
    assert.equal((await f.send({...input, id: 'stale-message', expectedTurnId: 'old'})).notAccepted, true);
    assert.equal(f.store.message('stale-message'), null);
  } finally {
    f.store.close();
  }
});

test('actual route: Claude persists immediate receipt before interruption, duplicate never interrupts again', async () => {
  const f = fixture('claude');
  try {
    const input = {id: 'now-message', text: 'Correction', mode: 'immediate'};
    await f.send(input);
    assert.equal(f.store.message(input.id)?.interruptTurnId, 'turn-1');
    assert.equal(f.counts().interrupts, 1);
    await f.send(input);
    assert.equal(f.counts().interrupts, 1);
    assert.equal(f.store.get(f.c.id).status, 'running');
  } finally {
    f.store.close();
  }
});

test('actual route: queued step message continues waiting-owner', async () => {
  const f = fixture();
  try {
    f.store.update(f.c.id, {status: 'waiting_owner'});
    await f.send({id: 'step-message', text: 'Answer', mode: 'after_step'});
    assert.equal(f.store.get(f.c.id).status, 'idle');
  } finally {
    f.store.close();
  }
});

test('retired internal continue_after_update route is no longer handled', async () => {
  const f = fixture();
  try {
    await assert.rejects(
      () => f.resume({id: 'update-resume', expectedMessage: 'initial-input', text: 'Continue'}),
      /Unknown tool/,
    );
    assert.equal(f.store.message('update-resume'), null);
  } finally {
    f.store.close();
  }
});
