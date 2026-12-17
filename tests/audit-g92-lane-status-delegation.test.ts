import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {registerHooks} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {laneDelegation} from '../src/waiting-lanes.ts';
import {observeCurrentSession} from '../src/current-session.ts';
import {projectCurrentPolicy} from '../src/current-session.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';
import {currentSessionActivity} from '../ui/current-session-state.ts';
import {WaitingLanes} from '../ui/waiting-lanes.tsx';

registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return {format: 'module', source: '', shortCircuit: true};
    return next(url, context);
  },
});

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-g92-lane-status-'));
  const store = new Store(path.join(dir, 'test.sqlite'));
  const mail = new WorkspaceMail(store);
  const proj = 'proj-cohavero';
  const advSpec = {id: 'ent-adv', project: proj, entity: 'Advisor', title: 'Advisor', lastEngine: 'gemini', engines: {gemini: {profile: '.gemini', sessionId: 'nat-adv'}}};
  const uiSpec = {id: 'ent-ui', project: proj, entity: 'Worker-UI', title: 'Worker-UI', lastEngine: 'codex', engines: {codex: {profile: '.codex', sessionId: 'nat-ui'}}};
  const orchSpec = {id: 'ent-orch', project: proj, entity: 'Orchestration', title: 'Orchestration', lastEngine: 'codex', engines: {codex: {profile: '.codex', sessionId: 'nat-orch'}}};
  for (const s of [advSpec, uiSpec, orchSpec]) {
    store.db.prepare('INSERT INTO workspace_entities(id,data) VALUES(?,?)')
      .run(s.id, JSON.stringify(s));
  }
  const advChat = store.create({project: proj, entity: 'Advisor', entityId: advSpec.id, title: 'Advisor', engine: 'gemini', profile: '.gemini', nativeId: 'nat-adv', cwd: dir});
  const uiChat = store.create({project: proj, entity: 'Worker-UI', entityId: uiSpec.id, title: 'Worker-UI', engine: 'codex', profile: '.codex', nativeId: 'nat-ui', cwd: dir});
  const orchChat = store.create({project: proj, entity: 'Orchestration', entityId: orchSpec.id, title: 'Orchestration', engine: 'codex', profile: '.codex', nativeId: 'nat-orch', cwd: dir});
  return {dir, store, mail, proj, advSpec, uiSpec, orchSpec, advChat, uiChat, orchChat};
}

test('G92-1: laneDelegation distinguishes owner-started vs colleague-started running lanes and ignores unactivated queued drafts', () => {
  const {dir, store, advSpec, uiSpec, orchSpec, advChat, uiChat, orchChat} = setupEnv();
  try {
    // 1. Direct owner running turn on Advisor (depth = 0)
    const rootWorkId = randomUUID();
    const ownerInput = store.enqueue(advChat.id, randomUUID(), 'Run acceptance checks', []).message;
    store.patchMessage(ownerInput.id, {status: 'accepted', taskId: rootWorkId});
    store.update(advChat.id, {status: 'running', activeTaskId: rootWorkId});
    store.db.prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)').run(
      rootWorkId, 'chat:' + advChat.id, 'key-root', advSpec.id, null, 'running',
      JSON.stringify({id: rootWorkId, origin: 'chat', from: 'chat:' + advChat.id, to: advSpec.id, conversationId: advChat.id, messageId: ownerInput.id, depth: 0, status: 'running'}),
    );

    const ownerDel = laneDelegation(store, store.get(advChat.id));
    assert.equal(ownerDel?.runOrigin?.kind, 'owner');
    assert.equal(ownerDel?.runOrigin?.depth, 0);
    assert.equal(ownerDel?.waitingOn, undefined);

    // 2. Advisor settles to completed/idle in manualMode while 2 activated children exist (1 completed, 1 running) + 1 unactivated queued draft
    store.patchMessage(ownerInput.id, {status: 'completed', completionPending: false});
    store.update(advChat.id, {status: 'completed'});

    const uiWorkId = randomUUID();
    const uiInput = store.enqueue(uiChat.id, randomUUID(), 'Inspect UI', []).message;
    store.patchMessage(uiInput.id, {role: 'system', purpose: 'workspace_work', workId: uiWorkId, status: 'accepted'});
    store.update(uiChat.id, {status: 'running'});
    store.db.prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)').run(
      uiWorkId, advSpec.id, 'key-ui', uiSpec.id, rootWorkId, 'running',
      JSON.stringify({
        id: uiWorkId, parent: rootWorkId, root: rootWorkId, from: advSpec.id, to: uiSpec.id, depth: 1,
        conversationId: uiChat.id, messageId: uiInput.id, status: 'running',
        manualActivation: {ownerConversationId: advChat.id, workId: uiWorkId},
      }),
    );

    const orchDoneId = randomUUID();
    store.db.prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)').run(
      orchDoneId, advSpec.id, 'key-orch-done', orchSpec.id, rootWorkId, 'completed',
      JSON.stringify({
        id: orchDoneId, parent: rootWorkId, root: rootWorkId, from: advSpec.id, to: orchSpec.id, depth: 1,
        conversationId: orchChat.id, status: 'completed',
        manualActivation: {ownerConversationId: advChat.id, workId: orchDoneId},
      }),
    );

    // Unactivated queued draft should NOT appear in waitingOn when parent is not waiting_children
    const draftId = randomUUID();
    store.db.prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)').run(
      draftId, advSpec.id, 'key-draft', orchSpec.id, rootWorkId, 'queued',
      JSON.stringify({
        id: draftId, parent: rootWorkId, root: rootWorkId, from: advSpec.id, to: orchSpec.id, depth: 1,
        status: 'queued',
      }),
    );

    // Check child delegation (Worker-UI running by Advisor)
    const uiFresh = store.get(uiChat.id);
    const uiDel = laneDelegation(store, uiFresh);
    assert.equal(uiDel?.runOrigin?.kind, 'colleague');
    assert.equal(uiDel?.runOrigin?.fromEntity, 'Advisor');
    assert.equal(uiDel?.runOrigin?.fromConversationId, advChat.id);
    assert.equal(uiDel?.runOrigin?.depth, 1);

    // Check parent delegation (Advisor settled idle/completed, yet awaiting active Worker-UI: 1/2)
    const advFresh = store.get(advChat.id);
    const advDel = laneDelegation(store, advFresh);
    assert.equal(advDel?.runOrigin, undefined);
    assert.equal(advDel?.waitingOn?.completed, 1);
    assert.equal(advDel?.waitingOn?.active, 1);
    assert.equal(advDel?.waitingOn?.total, 2);
    assert.deepEqual(advDel?.waitingOn?.lanes.map((l) => l.entity), ['Worker-UI']);
    assert.equal(advDel?.waitingOn?.lanes[0].executionStatus, 'running');

    // Verify observeCurrentSession + controlRevision invariance
    const now = new Date().toISOString();
    const policy = projectCurrentPolicy(advFresh, eligibilityDecision('READY'));
    const obsWithout = observeCurrentSession({
      spec: advSpec as any, conversation: advFresh, active: null, observedAt: now,
      localHostId: 'host', managed: true, managedRunning: false, policy,
    });
    const obsWith = observeCurrentSession({
      spec: advSpec as any, conversation: advFresh, active: null, observedAt: now,
      localHostId: 'host', managed: true, managedRunning: false, policy, delegation: advDel,
    });
    assert.equal(obsWith.controlRevision, obsWithout.controlRevision, 'delegation projection must never alter controlRevision');
    assert.equal(obsWith.laneView?.runState, 'waiting_children');
    assert.equal(obsWith.laneView?.label, 'Reports 1 of 2');
    assert.match(obsWith.laneView?.reason || '', /Worker-UI/);

    const advActivity = currentSessionActivity(obsWith, advFresh);
    assert.equal(advActivity.kind, 'waiting');
    assert.equal(advActivity.waitKind, 'children');
    assert.equal(advActivity.waitingFor?.lanes.length, 1);
    assert.equal(advActivity.delegation?.waitingOn?.total, 2);
  } finally {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G92-2: UI renders distinct checking (?) glyph, colleague-wait icon, delegated origin chip, progress chip, clickable WaitingLanes, and envelope colleague icon', async () => {
  const {ActivityIndicator} = await import('../ui/activity-indicator.tsx');
  const {ProjectTree} = await import('../ui/project-tree.tsx');
  const {ReadMarkIcon} = await import('../ui/unread-summary.tsx');
  const checkingMarkup = renderToStaticMarkup(createElement(ActivityIndicator, {
    state: {kind: 'checking', label: 'Check needed', detail: 'Pause saved'},
  }));
  assert.match(checkingMarkup, /<svg[^>]*activity-glyph/, 'needs_check must render a distinct SVG glyph instead of a plain dot');
  assert.match(checkingMarkup, /a2 2 0 0 1 3\.85\.65/, 'needs_check SVG must contain question mark path');
  assert.match(checkingMarkup, /cy="11\.85" r="0\.95"/, 'needs_check SVG must render a clearly visible separated question dot');

  const waitChildrenMarkup = renderToStaticMarkup(createElement(ActivityIndicator, {
    state: {kind: 'waiting', waitKind: 'children', label: 'Reports 1 of 2'},
  }));
  assert.match(waitChildrenMarkup, /data-wait-kind="children"/);
  assert.match(waitChildrenMarkup, /circle cx="4" cy="4\.5"/);

  const colleagueIcon = renderToStaticMarkup(createElement(ReadMarkIcon, {kind: 'colleague'}));
  assert.match(colleagueIcon, /<svg/);
  assert.doesNotMatch(colleagueIcon, /⇄/);

  const waitingLanesHtml = renderToStaticMarkup(createElement(WaitingLanes, {
    waitingFor: {
      taskId: 't1',
      summary: {completedCount: 1, activeCount: 1, totalCount: 2, unknownCount: 0},
      lanes: [{workId: 'w1', entityId: 'e1', project: 'Cohavero', entity: 'Worker-UI', conversationId: 'c-ui', status: 'running', executionStatus: 'running', reason: ''}],
    },
    onOpenChat: () => {},
  }));
  assert.match(waitingLanesHtml, /waiting-lane-link/);
  assert.match(waitingLanesHtml, /Cohavero \/ Worker-UI<\/bdi>\s*<span[^>]*>→<\/span>/);

  const now = new Date().toISOString();
  const baseSpec = (id: string, entity: string, engine = 'codex') => ({
    id, project: 'P', entity, title: entity, lastEngine: engine, defaultEngine: engine,
    engines: {[engine]: {profile: '.' + engine, sessionId: 'nat-' + entity}},
  });
  const advSpec = baseSpec('e-adv', 'Advisor', 'gemini');
  const uiSpec = baseSpec('e-ui', 'Worker-UI', 'codex');
  const ownSpec = baseSpec('e-own', 'DirectLane', 'codex');

  const advChat: any = {id: 'c-adv', project: 'P', entity: 'Advisor', title: 'Advisor', engine: 'gemini', profile: '.gemini', nativeId: 'nat-Advisor', status: 'completed'};
  const uiChat: any = {id: 'c-ui', project: 'P', entity: 'Worker-UI', title: 'Worker-UI', engine: 'codex', profile: '.codex', nativeId: 'nat-Worker-UI', status: 'running'};
  const ownChat: any = {id: 'c-own', project: 'P', entity: 'DirectLane', title: 'DirectLane', engine: 'codex', profile: '.codex', nativeId: 'nat-DirectLane', status: 'running'};

  advChat.currentSession = observeCurrentSession({
    spec: advSpec as any, conversation: advChat, active: null, observedAt: now, localHostId: 'h', managed: true, managedRunning: false,
    policy: projectCurrentPolicy(advChat, eligibilityDecision('READY')),
    delegation: {waitingOn: {taskId: 't1', completed: 1, active: 1, total: 2, unknown: 0, lanes: [
      {workId: 'w-ui', entityId: 'e-ui', project: 'P', entity: 'Worker-UI', conversationId: 'c-ui', status: 'running', executionStatus: 'running', reason: ''},
    ]}},
  });
  uiChat.currentSession = observeCurrentSession({
    spec: uiSpec as any, conversation: uiChat, active: null, observedAt: now, localHostId: 'h', managed: true, managedRunning: true,
    policy: projectCurrentPolicy(uiChat, eligibilityDecision('BUSY')),
    delegation: {runOrigin: {kind: 'colleague', depth: 1, workId: 'w-ui', fromEntity: 'Advisor', fromProject: 'P', fromConversationId: 'c-adv'}},
  });
  ownChat.currentSession = observeCurrentSession({
    spec: ownSpec as any, conversation: ownChat, active: null, observedAt: now, localHostId: 'h', managed: true, managedRunning: true,
    policy: projectCurrentPolicy(ownChat, eligibilityDecision('BUSY')),
    delegation: {runOrigin: {kind: 'owner', depth: 0, workId: 't-own'}},
  });

  const treeHtml = renderToStaticMarkup(createElement(ProjectTree, {
    projects: [{id: 'P', name: 'Cohavero', description: '', entities: [advSpec, uiSpec, ownSpec]}],
    chats: [advChat, uiChat, ownChat],
    selected: 'c-adv',
    search: '',
    focusProject: 'P',
    focusEntity: 'Advisor',
    onProject: () => {},
    onEntity: () => {},
    onChat: () => {},
  }));

  assert.match(treeHtml, /state-waiting-children/, 'parent awaiting active peer must get state-waiting-children');
  assert.match(treeHtml, /chip-waiting[^>]*>1\/2</, 'parent row must display compact 1/2 progress chip');
  assert.match(treeHtml, /state-running-delegated/, 'colleague-started running lane must get state-running-delegated');
  assert.match(treeHtml, /chip-origin[^>]*>↳ Advisor</, 'colleague-started running lane must display origin chip');
  assert.match(treeHtml, /data-run-origin="colleague"/);
  assert.match(treeHtml, /data-run-origin="owner"/);
  assert.match(treeHtml, /data-delegation-linked="true"/);
});
