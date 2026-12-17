import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import {bindingToken, entities} from '../src/catalog.ts';
import {selectCurrentConversation} from '../src/current-session.ts';
import {createWorkspaceDispatch} from '../src/manager-dispatch-loop.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function createUnboundFixture(
  t: test.TestContext,
  opts: {
    codexProfile?: string;
    codexSessionId?: string;
    codexFilter?: string;
    profiles?: Array<{id: string; hasLogin?: boolean; model?: string; effort?: string}>;
    missingCwd?: boolean;
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-unbound-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));

  const userRoot = path.join(root, 'home');
  const projects = path.join(root, 'vault', 'Projects');
  const work = path.join(root, 'work');
  const projectDir = path.join(projects, 'DemoProject');
  const entitiesDir = path.join(projectDir, 'Entities');
  const workdir = path.join(root, 'repos', 'WorkerProxy');
  fs.mkdirSync(entitiesDir, {recursive: true});
  fs.mkdirSync(path.join(projectDir, '.cohavero'), {recursive: true});
  fs.mkdirSync(work, {recursive: true});
  fs.mkdirSync(userRoot, {recursive: true});
  if (!opts.missingCwd) fs.mkdirSync(workdir, {recursive: true});

  const projectId = randomUUID();
  fs.writeFileSync(
    path.join(projectDir, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId, name: 'DemoProject', description: '', revision: 1}, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(projects, 'PROJECT-MAP.md'),
    '| [[Projects/DemoProject/DemoProject|DemoProject]] | 🟢 | DemoProject |\n',
    'utf8',
  );

  for (const prof of opts.profiles ?? [
    {id: '.codex', hasLogin: true, model: 'gpt-6-astra', effort: 'xhigh'},
    {id: '.codex-test1', hasLogin: true, model: 'gpt-6-luna', effort: 'medium'},
    {id: '.codex-work', hasLogin: true, model: 'gpt-6-astra', effort: 'xhigh'},
  ]) {
    const pdir = path.join(userRoot, prof.id);
    fs.mkdirSync(pdir, {recursive: true});
    if (prof.hasLogin !== false) {
      fs.writeFileSync(path.join(pdir, 'auth.json'), JSON.stringify({auth_mode: 'chatgpt'}), 'utf8');
    }
    if (prof.model || prof.effort) {
      fs.writeFileSync(
        path.join(pdir, 'config.toml'),
        `model = "${prof.model || 'gpt-6-astra'}"\nmodel_reasoning_effort = "${prof.effort || 'xhigh'}"\n`,
        'utf8',
      );
    }
  }

  const entityId = randomUUID();
  const charterPath = path.join(entitiesDir, 'WorkerProxy.md');
  fs.writeFileSync(
    charterPath,
    [
      '---',
      `entity_id: ${entityId}`,
      'entity: WorkerProxy',
      'project: DemoProject',
      'title: WorkerProxy',
      'engine: codex',
      'default_engine: codex',
      `workdir: ${workdir}`,
      `codex_session_id: ${opts.codexSessionId ?? ''}`,
      `codex_home_profile: ${opts.codexProfile ?? ''}`,
      'codex_model: ',
      ...(opts.codexFilter ? [`codex_profile_filter: ${opts.codexFilter}`] : []),
      '---',
      '# WorkerProxy',
      '',
    ].join('\n'),
    'utf8',
  );

  const cfg: any = {
    userRoot,
    projects,
    work,
    data: root,
    runtime: root,
    testMode: false,
    dispatcherEnabled: true,
    manualMode: true,
    autoDispatchEnabled: true,
    models: [],
  };

  const store = new Store(':memory:');
  t.after(() => store.close());

  const mail = new WorkspaceMail(store);
  const dispatcher = new Dispatcher(cfg, store, {
    specs: () => entities(cfg),
    changed: () => {},
  });
  let catalogRefreshes = 0;
  let notifyCalls = 0;
  const pumped: string[] = [];

  const ctx = createTestManagerContext({
    cfg,
    store,
    workspaceMail: mail,
    dispatcher,
    ownerStops: {project: () => null, lane: () => null} as any,
    ownerTasks: {disposition: {tick: () => []}} as any,
    projectCatalog: {
      refresh: () => {
        catalogRefreshes++;
      },
      value: {entities: entities(cfg)},
    } as any,
    allEntities: () => entities(cfg),
    entitySpec: (c) => entities(cfg).find((e) => e.id === c.id || (e.project === c.project && e.entity === c.entity)),
    isProjectStopped: () => false,
    laneStopDecision: () => null,
    continuationStopSnapshot: (c) => ({
      laneId: c.id,
      projectId: c.project,
      lane: null,
      project: null,
      laneControl: 'open',
      projectControl: 'open',
    }) as any,
    notify: () => {
      notifyCalls++;
    },
    turnEngine: {
      pump: async (cid: string) => {
        pumped.push(cid);
      },
    },
  });

  const dispatch = createWorkspaceDispatch(ctx);
  mail.sync(entities(cfg));
  return {
    cfg,
    store,
    mail,
    dispatcher,
    dispatch,
    charterPath,
    workdir,
    entityId,
    projectId,
    pumped,
    getCatalogRefreshes: () => catalogRefreshes,
    getNotifyCalls: () => notifyCalls,
  };
}

test('workspaceConversation selects canonical healthy profile for brand-new unbound entity, persists charter, and keeps selectCurrentConversation bound', async (t) => {
  const f = createUnboundFixture(t);
  const spec = entities(f.cfg).find((e) => e.entity === 'WorkerProxy')!;
  assert.equal(spec.engines.codex.profile, '');

  const conv = await f.dispatch.workspaceConversation(spec);
  assert.equal(conv.profile, '.codex');
  assert.equal(conv.model, 'gpt-6-astra');
  assert.equal(conv.effort, 'xhigh');
  assert.equal(f.getCatalogRefreshes(), 1);

  const charterText = fs.readFileSync(f.charterPath, 'utf8');
  assert.match(charterText, /^codex_home_profile:\s*\.codex$/m);
  assert.match(charterText, /^codex_model:\s*gpt-6-astra$/m);

  const freshSpec = entities(f.cfg).find((e) => e.entity === 'WorkerProxy')!;
  assert.equal(conv.canonicalBinding, bindingToken(freshSpec, 'codex'));
  assert.equal(
    selectCurrentConversation(freshSpec, null, f.store.conversations(), new Set())?.id,
    conv.id,
    'auto-created chat must immediately appear bound in currentSessions',
  );
});

test('workspaceConversation skips authError/free profiles and respects charter profile filter', async (t) => {
  const f = createUnboundFixture(t);
  f.store.setProfileState('.codex', {authError: true});
  f.store.setProfileState('.codex-test1', {rateLimits: {planType: 'free'}});

  const spec = entities(f.cfg).find((e) => e.entity === 'WorkerProxy')!;
  const conv = await f.dispatch.workspaceConversation(spec);
  assert.equal(conv.profile, '.codex-work');

  // Charter filter overrides default canonical .codex preference
  const f2 = createUnboundFixture(t, {codexFilter: '.codex-work'});
  const spec2 = entities(f2.cfg).find((e) => e.entity === 'WorkerProxy')!;
  const conv2 = await f2.dispatch.workspaceConversation(spec2);
  assert.equal(conv2.profile, '.codex-work');
});

test('workspaceConversation fails closed for missing explicit profile or session without profile', async (t) => {
  const fMissing = createUnboundFixture(t, {codexProfile: '.codex-nonexistent'});
  const specMissing = entities(fMissing.cfg).find((e) => e.entity === 'WorkerProxy')!;
  const before = fs.readFileSync(fMissing.charterPath, 'utf8');
  await assert.rejects(
    () => fMissing.dispatch.workspaceConversation(specMissing),
    /Current profile requires login or is missing/,
  );
  assert.equal(fs.readFileSync(fMissing.charterPath, 'utf8'), before);

  const fOrphanSession = createUnboundFixture(t, {codexSessionId: randomUUID(), codexProfile: ''});
  const specOrphan = entities(fOrphanSession.cfg).find((e) => e.entity === 'WorkerProxy')!;
  await assert.rejects(
    () => fOrphanSession.dispatch.workspaceConversation(specOrphan),
    /specifies a session without a profile/,
  );
});

test('workspaceTick surfaces auto-dispatch failure reason on fresh queued work and auto-dispatches once fixed', async (t) => {
  // Start with explicit missing profile so auto-dispatch fails with an explicit reason
  const f = createUnboundFixture(t, {codexProfile: '.codex-broken'});
  const {work} = f.mail.submit('owner', {
    to: f.entityId,
    key: 'audit-workerproxy-reason-check',
    kind: 'task',
    text: 'Run audit',
  });

  await f.dispatch.workspaceTick();
  const blocked = f.mail.get(work.id);
  assert.equal(blocked.status, 'queued');
  assert.match(blocked.reason, /Current profile requires login or is missing/);
  const updatedAfterFirst = blocked.updatedAt;

  // Repeat tick does not spam DB with identical reason writes
  await f.dispatch.workspaceTick();
  assert.equal(f.mail.get(work.id).updatedAt, updatedAfterFirst);

  // Now clear explicit broken profile to unbound -> next tick auto-selects .codex, dispatches, and clears reason!
  const fixedCharter = fs
    .readFileSync(f.charterPath, 'utf8')
    .replace('codex_home_profile: .codex-broken', 'codex_home_profile: ');
  fs.writeFileSync(f.charterPath, fixedCharter, 'utf8');

  await f.dispatch.workspaceTick();
  await new Promise((r) => setImmediate(r));
  const dispatched = f.mail.get(work.id);
  assert.equal(dispatched.status, 'dispatched');
  assert.equal(dispatched.reason, '');
  assert.ok(dispatched.conversationId);
  assert.equal(f.store.get(dispatched.conversationId!).profile, '.codex');
  assert.equal(f.pumped.includes(dispatched.conversationId!), true);
});
