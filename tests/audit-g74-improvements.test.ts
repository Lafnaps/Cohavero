import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {identifyNativeMessage} from '../src/harness-history/native-identity.ts';
import {observeCurrentSession} from '../src/current-session.ts';
import {projectCurrentPolicy} from '../src/current-session.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';
import {conversationControlState} from '../ui/lane-status-view.ts';
import {nativeChildrenState} from '../ui/native-children-state.ts';
import {insightsRoute} from '../ui/unread-insights.ts';

const historySchema = fs.readFileSync(new URL('../src/harness-history/schema.sql', import.meta.url), 'utf8');

test('H-OPT-1: HistoryRepository.listMessages batches logicalIdentity lookup into <= 6 SQL calls for 60 messages', () => {
  const db = new DatabaseSync(':memory:');
  try {
    HistoryRepository.initialize(db, historySchema);
    const repo = new HistoryRepository(db);
    const projectId = randomUUID();
    const sessionId = randomUUID();
    repo.project({projectId, name: 'P', description: '', manifestRevision: '1', manifestSource: 'test', manifestSourceHash: null});
    const conv = {namespace: 'native:codex:.codex', id: sessionId};
    repo.conversation({ref: conv, projectId, entityId: 'e1', title: 'T'});
    for (let i = 0; i < 60; i++) {
      const ref = {namespace: conv.namespace, id: `m-${i}`};
      repo.putMessage(
        {ref, conversation: conv, position: i, kind: 'user', authorId: 'u', sourceCreatedAt: '2026-11-20T00:00:00Z', receivedAt: '2026-11-20T00:00:00Z'},
        {ref: {...ref, version: 1}, blocks: [{type: 'text', text: 'msg ' + i}], editedAt: null, completeness: 'complete'},
      );
      if (i % 2 === 0) {
        identifyNativeMessage(db, {...ref, version: 1}, {
          engine: 'codex', sessionId, providerId: `prov-${i}`, rawSha256: String(i).padStart(64, 'a'),
        }, {directWebLink: false});
      }
    }
    let prepareCalls = 0;
    const origPrepare = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => { prepareCalls++; return origPrepare(sql); };
    const page = repo.listMessages(conv, {limit: 60});
    assert.equal(page.items.length, 60);
    assert.ok(prepareCalls <= 6, `Expected <= 6 SQL prepare calls for 60-message page, got ${prepareCalls}`);
    assert.ok((page.items[0] as any).logicalIdentity?.id, 'Even message must retain logicalIdentity');
    assert.equal((page.items[1] as any).logicalIdentity, undefined, 'Odd message has no logicalIdentity');
  } finally {
    db.close();
  }
});

test('Store.progressEvents returns only progress/error/recovery/task events without bulky tool/native rows', () => {
  const store = new Store(':memory:');
  try {
    const c = store.create({engine: 'gemini', profile: '.gemini', cwd: '.'});
    store.event(c.id, 'tool', 'Heavy tool', {big: 'x'.repeat(2000)});
    store.event(c.id, 'native', 'Raw ACP', {frame: 1});
    store.event(c.id, 'progress', 'Step 1', {text: 'working'});
    store.event(c.id, 'error', 'Err 1', {message: 'boom'});
    store.event(c.id, 'recovery', 'Rec 1', {text: 'ok'});
    const rows = store.progressEvents(c.id, 30);
    assert.deepEqual(rows.map(r => r.type), ['progress', 'error', 'recovery']);
  } finally {
    store.close();
  }
});

test('UI-04: confirmed manual paused_by_owner shows explicit Stopped instead of generic Waiting', () => {
  const chat: any = {id: 'c1', project: 'project', entity: 'Lane', status: 'paused_by_owner', engine: 'codex', profile: '.codex', nativeId: 'n1'};
  const spec: any = {id: 'e1', project: 'project', entity: 'Lane', lastEngine: 'codex', engines: {codex: {profile: '.codex', sessionId: 'n1'}}};
  chat.currentSession = observeCurrentSession({
    spec, conversation: chat, active: null, managed: true, managedRunning: false,
    localHostId: 'fixture', observedAt: '2026-11-20T00:00:00Z',
    policy: projectCurrentPolicy(chat, eligibilityDecision('OWNER_LANE_STOP')),
    allowed: {send: false, resume: true, interrupt: true},
  });
  const state = conversationControlState(chat);
  assert.equal(state.kind, 'stopped');
  assert.equal(state.label, 'Stopped');
});

test('Parent-child visibility: nativeChildrenState reports received count (X of Y)', () => {
  const chat = {
    id: 'c1',
    nativeId: 'n1',
    activeTaskId: 'task-1',
    engine: 'codex',
    profile: '.codex',
    updatedAt: '2026-11-20T00:00:00Z',
    activity: {
      version: 1,
      conversationId: 'c1',
      nativeSessionId: 'n1',
      engine: 'codex',
      profile: '.codex',
      executionHostId: null,
      revision: '2026-11-20T00:00:00Z',
      conversationUpdatedAt: '2026-11-20T00:00:00Z',
      status: 'waiting_children',
      autoContinue: false,
      execution: {state: 'waiting_children', inputId: null, turnId: null},
      queue: [],
      openTasks: [],
      incomingQueue: {workIds: [], recipientConversationId: null, blockedBy: null},
      nativeChildren: {
        taskId: 'task-1',
        sourceInputId: 'in1',
        rootTurnId: 't1',
        rootState: 'completed',
        activeCount: 2,
        completedCount: 2,
        unknownCount: 0,
        children: [
          {threadId: 'th1', turnId: 'ct1', state: 'running'},
          {threadId: 'th2', turnId: 'ct2', state: 'running'},
          {threadId: 'th3', turnId: 'ct3', state: 'completed'},
          {threadId: 'th4', turnId: 'ct4', state: 'completed'},
        ],
      },
    },
  };
  const state = nativeChildrenState(chat);
  assert.equal(state?.label, 'Reports 2 of 4');
  assert.match(state?.detail || '', /Received 2 of 4 reports/);
});

test('insightsRoute bounds full dashboard fetch to limit=150 instead of unbounded full dump', () => {
  assert.equal(insightsRoute({full: true}), '/insights?limit=150');
  assert.equal(insightsRoute({full: true, limit: 50}), '/insights?limit=50');
  assert.equal(insightsRoute({chat: 'c1'}), '/insights?view=summary&chat=c1');
});
