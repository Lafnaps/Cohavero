import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {waitingLanes} from '../src/waiting-lanes.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {identifyNativeMessage} from '../src/harness-history/native-identity.ts';
import {observeCurrentSession} from '../src/current-session.ts';
import {projectCurrentPolicy} from '../src/current-session.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';
import {conversationControlState} from '../ui/lane-status-view.ts';
import {workspaceChildrenState} from '../ui/native-children-state.ts';
import {waitingDependencyState} from '../ui/waiting-lanes.tsx';

const historySchema = fs.readFileSync(new URL('../src/harness-history/schema.sql', import.meta.url), 'utf8');

test('G75 P1-1: WorkspaceInsights.attentionPage filters by project & kind BEFORE limit and paginates via cursor', () => {
  const store = new Store(':memory:');
  try {
    const mail = new WorkspaceMail(store);
    const insights = new WorkspaceInsights(store, mail);
    // Insert 1 older result in SmallProj, followed by 180 newer results in BigProj.
    insights.notice('result:small-1', {
      kind: 'result', project: 'SmallProj', entity: 'E', title: 'Small Result', text: 'kept', status: 'completed',
    }, ['small-1']);
    for (let i = 1; i <= 180; i++) {
      insights.notice(`result:big-${i}`, {
        kind: 'result', project: 'BigProj', entity: 'E', title: `Big ${i}`, text: `body ${i}`, status: 'completed',
      }, [`big-${i}`]);
    }
    // SmallProj result is position 181 globally, but MUST be visible with project filter!
    const smallPage = insights.attentionPage({project: 'SmallProj', kind: 'result', limit: 100});
    assert.equal(smallPage.total, 1);
    assert.equal(smallPage.hasMore, false);
    assert.equal(smallPage.nextCursor, null);
    assert.equal(smallPage.items.length, 1);
    assert.equal(smallPage.items[0].topic, 'result:small-1');

    // BigProj paginates cleanly: 100 + 80 = 180 unique items.
    const page1 = insights.attentionPage({project: 'BigProj', kind: 'result', limit: 100});
    assert.equal(page1.total, 180);
    assert.equal(page1.items.length, 100);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor);

    const page2 = insights.attentionPage({
      project: 'BigProj', kind: 'result', limit: 100, beforeSeq: Number(page1.nextCursor),
    });
    assert.equal(page2.total, 180);
    assert.equal(page2.items.length, 80);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.nextCursor, null);
    assert.equal(new Set([...page1.items, ...page2.items].map((x) => x.topic)).size, 180);
    insights.close();
  } finally {
    store.close();
  }
});

test('G75 P2-1: waitingLanes projects completed/active Workspace Work summary and UI shows Waiting for colleagues · 1/2', () => {
  const store = new Store(':memory:');
  try {
    new WorkspaceMail(store);
    const parent = store.create({
      project: 'Cohavero', entity: 'Orchestration', title: 'Orchestration',
      engine: 'codex', profile: '.codex', cwd: '.',
    });
    const enqueued = store.enqueue(parent.id, randomUUID(), 'Audit', []);
    const input = enqueued.message;
    const parentWorkId = randomUUID();
    store.patchMessage(input.id, {status: 'completed', taskId: parentWorkId});
    store.update(parent.id, {status: 'waiting_children', activeTaskId: parentWorkId, nativeId: 'nat-parent'});
    store.db.prepare('INSERT INTO workspace_entities(id,data) VALUES(?,?)').run('ent-ui', JSON.stringify({id: 'ent-ui', project: 'Cohavero', entity: 'Worker-UI'}));
    store.db.prepare('INSERT INTO workspace_entities(id,data) VALUES(?,?)').run('ent-hist', JSON.stringify({id: 'ent-hist', project: 'Cohavero', entity: 'Worker-History'}));
    store.db.prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)').run(
      parentWorkId, 'chat:' + parent.id, 'key-parent', 'ent-orch', null, 'waiting_children',
      JSON.stringify({id: parentWorkId, origin: 'chat', conversationId: parent.id, messageId: input.id, status: 'waiting_children'}),
    );
    store.db.prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)').run(
      randomUUID(), 'ent-orch', 'key-child-1', 'ent-ui', parentWorkId, 'completed',
      JSON.stringify({id: 'child-1', parent: parentWorkId, to: 'ent-ui', status: 'completed', reason: 'done'}),
    );
    store.db.prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)').run(
      randomUUID(), 'ent-orch', 'key-child-2', 'ent-hist', parentWorkId, 'running',
      JSON.stringify({id: 'child-2', parent: parentWorkId, to: 'ent-hist', status: 'running', reason: 'checking'}),
    );

    const freshParent = store.get(parent.id);
    const wf = waitingLanes(store, freshParent);
    assert.ok(wf, 'waitingLanes must return projection for waiting_children parent');
    assert.deepEqual(wf.summary, {completedCount: 1, activeCount: 1, totalCount: 2, unknownCount: 0});
    assert.equal(wf.lanes.length, 1);

    const dep = waitingDependencyState(wf);
    assert.equal(dep.label, 'Reports 1 of 2');

    const attention = store.ownerAttention.project(freshParent, []);
    const spec: any = {id: 'ent-orch', project: 'Cohavero', entity: 'Orchestration', lastEngine: 'codex', engines: {codex: {profile: '.codex', sessionId: 'nat-parent'}}};
    const chatDto: any = {
      ...freshParent,
      attention,
      currentSession: observeCurrentSession({
        spec, conversation: freshParent, active: null, managed: true, managedRunning: false,
        localHostId: 'host-alpha', observedAt: '2026-11-20T00:00:00Z',
        policy: projectCurrentPolicy(freshParent, eligibilityDecision('READY')),
        attention,
        allowed: {send: true, resume: false, interrupt: true},
      }),
    };
    const wsState = workspaceChildrenState(chatDto);
    assert.equal(wsState?.label, 'Reports 1 of 2');
    const control = conversationControlState(chatDto);
    assert.equal(control.kind, 'waiting');
    assert.equal(control.label, 'Waiting for colleagues · 1/2');
  } finally {
    store.close();
  }
});

test('G75 P2-5a: UNKNOWN execution/blocker keeps priority over paused_by_owner in conversationControlState', () => {
  const chat: any = {id: 'c1', project: 'project', entity: 'Lane', status: 'paused_by_owner', engine: 'codex', profile: '.codex', nativeId: 'n1'};
  const spec: any = {id: 'e1', project: 'project', entity: 'Lane', lastEngine: 'codex', engines: {codex: {profile: '.codex', sessionId: 'n1'}}};
  const openPolicy = projectCurrentPolicy(chat, eligibilityDecision('READY'));
  const sessionWithUnknown = observeCurrentSession({
    spec, conversation: chat, active: null, managed: true, managedRunning: false,
    localHostId: 'fixture', observedAt: '2026-11-20T00:00:00Z',
    policy: {
      ...openPolicy,
      blockers: [...(openPolicy.blockers || []), {
        code: 'RESULT_UNKNOWN', title: 'Result unconfirmed', reason: 'Outcome is unconfirmed',
        scope: 'task', targetId: 'c1', stopRevision: null, action: {kind: 'inspect', label: 'Check result'},
      }],
    },
    allowed: {send: false, resume: false, interrupt: true},
  });
  sessionWithUnknown.execution.state = 'unknown';
  chat.currentSession = sessionWithUnknown;
  const state = conversationControlState(chat);
  assert.equal(state.kind, 'help');
  assert.equal(state.label, 'Needs check');
  const legacy = conversationControlState({...chat, currentSession:{...sessionWithUnknown,laneView:undefined}});
  assert.equal(legacy.kind, 'help');
  assert.equal(legacy.label, 'Needs check');
});

test('G75 P2-5b: HistoryRepository.listMessages preserves distinct logicalIdentities for Refs containing NUL characters', () => {
  const db = new DatabaseSync(':memory:');
  try {
    HistoryRepository.initialize(db, historySchema);
    const repo = new HistoryRepository(db);
    const projectId = randomUUID();
    const sessionId = randomUUID();
    repo.project({projectId, name: 'P', description: '', manifestRevision: '1', manifestSource: 'test', manifestSourceHash: null});

    // Exact NUL-collision reproduction from Orchestration G74 review:
    // ("native:codex:C", "D\0E", 1) vs ("native:codex:C\0D", "E", 1)
    const convA = {namespace: 'native:codex:C', id: sessionId};
    const convB = {namespace: 'native:codex:C\u0000D', id: sessionId};
    repo.conversation({ref: convA, projectId, entityId: 'e1', title: 'A'});
    repo.conversation({ref: convB, projectId, entityId: 'e1', title: 'B'});

    const refA = {namespace: 'native:codex:C', id: 'D\u0000E'};
    const refB = {namespace: 'native:codex:C\u0000D', id: 'E'};
    repo.putMessage(
      {ref: refA, conversation: convA, position: 1, kind: 'user', authorId: 'u', sourceCreatedAt: '2026-11-20T00:00:00Z', receivedAt: '2026-11-20T00:00:00Z'},
      {ref: {...refA, version: 1}, blocks: [{type: 'text', text: 'A'}], editedAt: null, completeness: 'complete'},
    );
    repo.putMessage(
      {ref: refB, conversation: convA, position: 2, kind: 'user', authorId: 'u', sourceCreatedAt: '2026-11-20T00:00:01Z', receivedAt: '2026-11-20T00:00:01Z'},
      {ref: {...refB, version: 1}, blocks: [{type: 'text', text: 'B'}], editedAt: null, completeness: 'complete'},
    );

    const idA = identifyNativeMessage(db, {...refA, version: 1}, {
      engine: 'codex', sessionId, providerId: 'prov-A', rawSha256: '1'.repeat(64),
    }, {directWebLink: false});
    const idB = identifyNativeMessage(db, {...refB, version: 1}, {
      engine: 'codex', sessionId, providerId: 'prov-B', rawSha256: '2'.repeat(64),
    }, {directWebLink: false});
    assert.equal(idA.identified, true);
    assert.equal(idB.identified, true);
    assert.notEqual(idA.logicalId, idB.logicalId);

    const page = repo.listMessages(convA, {limit: 10});
    assert.equal(page.items.length, 2);
    assert.equal((page.items[0] as any).logicalIdentity?.id, idA.logicalId);
    assert.equal((page.items[1] as any).logicalIdentity?.id, idB.logicalId);
    assert.notEqual((page.items[0] as any).logicalIdentity?.id, (page.items[1] as any).logicalIdentity?.id);
  } finally {
    db.close();
  }
});
