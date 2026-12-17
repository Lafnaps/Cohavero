import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {existingEntityConversation} from '../src/web-only.ts';
import {selectCurrentConversation} from '../src/current-session.ts';
import {entities} from '../src/catalog.ts';
import {createWorkspaceDispatch} from '../src/manager-dispatch-loop.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {EntitySpec} from '../src/types.ts';

const managerSource = fs.readFileSync(new URL('../src/manager.ts', import.meta.url), 'utf8');
const poolSource = fs.readFileSync(new URL('../src/manager-agent-pool.ts', import.meta.url), 'utf8');
const allManagerSources =
  managerSource +
  poolSource +
  fs.readFileSync(new URL('../src/manager-turn-engine.ts', import.meta.url), 'utf8') +
  fs.readFileSync(new URL('../src/manager-dispatch-loop.ts', import.meta.url), 'utf8') +
  fs.readFileSync(new URL('../src/manager-chat-routes.ts', import.meta.url), 'utf8') +
  fs.readFileSync(new URL('../src/manager-workspace-routes.ts', import.meta.url), 'utf8');

function privateStore(t: {after: (cb: () => void) => void}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  return store;
}

test('manager has no active-run polling, RunBridge or waiting_run/roundtrip scheduler', () => {
  assert.doesNotMatch(
    allManagerSources,
    /new (?:ActiveRuns|TerminalSender|RunTransfers|RunRoundtrips|RunWaiter|ActiveRunBinding|EntityLease)\(/,
  );
  assert.doesNotMatch(allManagerSources, /activeRuns\.|runWaiter\.|advanceRoundtrip\(|scanRunProcesses\(/);
  assert.doesNotMatch(allManagerSources, /status:\s*['"]waiting_run['"]/);
  assert.match(poolSource, /prepareEntitySession\(cfg, c, spec\)/);
  assert.doesNotMatch(allManagerSources, /verifyOwnerApplicationReturn/);
  assert.doesNotMatch(allManagerSources, /verifyExternalDeliveryReturn/);
});

test('retired terminal/RUN roundtrip handlers are removed from manager routes', () => {
  assert.doesNotMatch(allManagerSources, /run-roundtrip/);
  const internalSource = fs.readFileSync(new URL('../src/manager-internal-routes.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(internalSource, /prepare_run_roundtrip/);
});

const lanes = [
  {entity: 'SampleNetwork', profile: '.codex-secondary', native: '11111111-2222-4333-8444-555555555555'},
  {entity: 'SampleRouter', profile: '.codex-work', native: '22222222-3333-4444-8555-666666666666'},
];

test('actual catalog reads per-engine charter identity instead of legacy session/profile fields', () => {
  const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT!, 'charters-')),
    projects = path.join(root, 'projects');
  fs.mkdirSync(projects);
  for (const lane of lanes) {
    const project = path.join(projects, lane.entity);
    fs.mkdirSync(path.join(project, 'Entities'), {recursive: true});
    fs.mkdirSync(path.join(project, '.cohavero'));
    fs.writeFileSync(
      path.join(project, '.cohavero', 'project.json'),
      JSON.stringify({schemaVersion: 1, projectId: randomUUID(), name: lane.entity, description: 'private', revision: 1}),
    );
    fs.writeFileSync(
      path.join(project, 'Entities', lane.entity + '.md'),
      `---\nentity: ${lane.entity}\nentity_id: ${randomUUID()}\nproject: ${lane.entity}\nworkdir: ${project}\nsession_id: 33333333-4444-4555-8666-777777777777\nhome_profile: .claude-test1\nlast_engine: codex\ncodex_home_profile: ${lane.profile}\ncodex_session_id: ${lane.native}\n---\n`,
    );
  }
  const actual = entities({projects, userRoot: root, runtime: root} as never);
  for (const lane of lanes) {
    const spec = actual.find((s) => s.entity === lane.entity)!;
    assert.ok(spec);
    assert.equal(spec.lastEngine, 'codex');
    assert.equal(spec.engines.codex.profile, lane.profile);
    assert.equal(spec.engines.codex.sessionId, lane.native);
  }
});

for (const lane of lanes)
  test(lane.entity + ': exact charter/profile reopens history without a new chat or historical rewrite', (t) => {
    const store = privateStore(t),
      project = randomUUID(),
      cwd = path.join(process.env.AW_TEST_ROOT!, lane.entity);
    const spec = {
      id: randomUUID(),
      project,
      entity: lane.entity,
      title: lane.entity,
      cwd,
      charter: 'private fixture',
      lastEngine: 'codex',
      defaultEngine: 'codex',
      engines: {
        codex: {profile: lane.profile, sessionId: lane.native, model: 'private'},
        claude: {profile: '.claude', sessionId: randomUUID(), model: 'private'},
      },
    } as EntitySpec;
    const c = store.create({
      engine: 'codex',
      profile: lane.profile,
      nativeId: lane.native,
      model: 'private',
      cwd,
      project,
      entity: lane.entity,
      canonicalBinding: JSON.stringify([cwd, lane.native, '.codex-historical', 'private']),
      nativeHistoryProfiles: ['.codex-historical'],
    });
    const before = JSON.stringify(c);
    assert.equal(existingEntityConversation(spec, 'codex', store.conversations())?.id, c.id);
    assert.equal(selectCurrentConversation(spec, null, store.conversations(), new Set())?.id, c.id);
    const {assertCurrentEntity} = createWorkspaceDispatch(
      createTestManagerContext({
        store,
        entitySpec: () => spec,
        patch: () => {},
      }),
    );
    assert.throws(() => assertCurrentEntity(store.get(c.id), [spec]), /binding changed/i); // old binding is readable, never permission to send
    assert.equal(JSON.stringify(store.get(c.id)), before);
    store.update(c.id, {profile: '.codex-historical'});
    assert.equal(existingEntityConversation(spec, 'codex', store.conversations())?.id, c.id);
    assert.equal(store.get(c.id).profile, '.codex-historical'); // explicit rebind required; no silent adoption
    store.create({engine: 'codex', profile: '.codex-another', nativeId: lane.native, cwd, project, entity: lane.entity});
    assert.throws(() => existingEntityConversation(spec, 'codex', store.conversations()), /Ambiguous/);
  });

test('actual pump: writer contention holds queued input, repeated ticks and Stop/UNKNOWN do not send', async (t) => {
  const store = privateStore(t),
    c = store.create({engine: 'codex', profile: 'private', cwd: '.'});
  store.enqueue(c.id, 'private-input', 'Never send', []);
  let starts = 0,
    sends = 0;
  const patch = (id: string, value: any) => {
    if (store.get(id).status === 'paused_by_owner' && value.status && value.status !== 'paused_by_owner') return;
    store.update(id, value);
  };
  const holdNativeWriter = (id: string, error: {message?: string}) => {
    if (store.get(id).status === 'paused_by_owner') return;
    patch(id, {
      status: 'waiting_owner',
      retryAt: null,
      error: error.message || 'Session is held by another runner.',
    });
  };
  const {pump} = createTurnEngine(
    createTestManagerContext({
      cfg: {work: '.', profiles: [], projects: '.', runtime: '.', cache: '.', testMode: true} as any,
      store,
      workspaceMail: {started: () => {}, finished: () => {}, get: () => ({status: 'queued'})} as any,
      ownerTasks: {disposition: {beforeSend: () => true, beginSend: () => {}, nativeStarted: () => {}}, bind: () => {}, current: () => undefined} as any,
      isExplicitlyAdmittedManualInput: () => true,
      holdNativeWriter,
      patch,
      dispatch: {accountChoice: () => ({profile: 'private'})},
      pool: {
        ensureAgent: async () => {
          starts++;
          throw Object.assign(Error('Private writer lock is held'), {runBusy: true, locks: ['private.lock']});
        },
      },
      allProfiles: () => [],
      schedulePump: () => {},
    }),
  );
  await pump(c.id);
  assert.equal(store.get(c.id).status, 'waiting_owner');
  assert.equal(store.message('private-input')?.status, 'queued');
  for (let i = 0; i < 3; i++) await pump(c.id);
  assert.equal(starts, 1);
  assert.equal(sends, 0);
  store.update(c.id, {status: 'paused_by_owner'});
  await pump(c.id);
  assert.equal(starts, 1);
  assert.equal(store.get(c.id).status, 'paused_by_owner');
  holdNativeWriter(c.id, {message: 'still busy'});
  assert.equal(store.get(c.id).status, 'paused_by_owner');
  store.update(c.id, {status: 'reconciling'});
  store.patchMessage('private-input', {status: 'accepted'});
  await pump(c.id);
  assert.equal(starts, 1);
});
