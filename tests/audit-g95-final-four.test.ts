import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {safeAutoReconcileSettledChats} from '../src/safe-reconcile.ts';
import {laneResumeBlocker} from '../src/incoming-admission.ts';
import {laneDelegation, waitingLanes} from '../src/waiting-lanes.ts';
import {observeCurrentSession} from '../src/current-session.ts';
import {projectCurrentPolicy} from '../src/current-session.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';
import type {Conversation, EntitySpec} from '../src/types.ts';

function makeEnv(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  return {
    dir,
    store,
    mail,
    ownerTasks,
    cleanup() {
      try { store.db.close(); } catch {}
      fs.rmSync(dir, {recursive: true, force: true});
    },
  };
}

function createConv(store: Store, dir: string, overrides: Partial<Conversation> = {}): Conversation {
  const c = store.create({
    title: overrides.title ?? 'Test Lane',
    project: overrides.project ?? 'DemoProject',
    entity: overrides.entity ?? 'Worker',
    entityId: overrides.entityId ?? randomUUID(),
    engine: overrides.engine ?? 'codex',
    profile: overrides.profile ?? '.codex',
    cwd: overrides.cwd ?? dir,
    bootstrap: '',
  } as any);
  return Object.keys(overrides).length ? store.update(c.id, overrides) : c;
}

function makeSpec(dir: string, overrides: Partial<EntitySpec> = {}): EntitySpec {
  return {
    id: overrides.id ?? randomUUID(),
    project: overrides.project ?? 'DemoProject',
    entity: overrides.entity ?? 'Worker',
    charter: '',
    cwd: overrides.cwd ?? dir,
    defaultEngine: 'codex',
    lastEngine: 'codex',
    engines: {
      codex: {profile: '.codex', sessionId: ''},
      claude: {profile: '.claude', sessionId: ''},
      gemini: {profile: '.gemini', sessionId: ''},
    },
    ...overrides,
  } as EntitySpec;
}

test('G95 P2 #1: startup auto-reconcile with real laneResumeBlocker settles empty->idle, settled pair->completed, and keeps unknown/unsettled in reconciling', () => {
  const env = makeEnv('g95-p2-reconcile-');
  try {
    const cEmpty = createConv(env.store, env.dir, {entity: 'EmptyReconciling', status: 'reconciling'});

    const cDone = createConv(env.store, env.dir, {entity: 'DoneReconciling', status: 'reconciling'});
    const uDone = randomUUID();
    const aDone = randomUUID();
    env.store.enqueue(cDone.id, uDone, 'Finished prompt', []);
    env.store.patchMessage(uDone, {status: 'completed', completionPending: false});
    env.store.reply(cDone.id, aDone, 'Finished reply');

    const cUnknown = createConv(env.store, env.dir, {
      entity: 'UnknownReconciling',
      status: 'reconciling',
      error: 'Continuation held: application_or_effect_state_unknown',
    });

    // Exact predicate used by manager.ts on startup: evaluate laneResumeBlocker beneath reconciling itself
    const hasEffectBlocker = (conv: Conversation) => {
      const effectHold = conv.error === 'Continuation held: application_or_effect_state_unknown'
        ? 'APPLICATION_UNKNOWN' as const
        : undefined;
      return !!laneResumeBlocker(
        {...conv, status: 'idle'},
        env.store.messages(conv.id),
        env.mail.activeWorks().filter((w) => w.conversationId === conv.id),
        'rev',
        {busy: false, effectHold},
      );
    };

    const settled = safeAutoReconcileSettledChats(env.store, env.mail, env.ownerTasks, () => false, hasEffectBlocker);
    assert.equal(settled.includes(cEmpty.id), true, 'Empty reconciling chat MUST settle');
    assert.equal(env.store.get(cEmpty.id).status, 'idle');

    assert.equal(settled.includes(cDone.id), true, 'Settled prompt+reply reconciling chat MUST settle');
    assert.equal(env.store.get(cDone.id).status, 'completed');

    assert.equal(settled.includes(cUnknown.id), false, 'Unknown runRoundtrip MUST stay reconciling');
    assert.equal(env.store.get(cUnknown.id).status, 'reconciling');

    const eventsEmpty = env.store.db.prepare("SELECT count(*) AS n FROM events WHERE conversation_id=? AND type='auto_reconcile_settled'").get(cEmpty.id) as {n: number};
    const eventsDone = env.store.db.prepare("SELECT count(*) AS n FROM events WHERE conversation_id=? AND type='auto_reconcile_settled'").get(cDone.id) as {n: number};
    const eventsUnknown = env.store.db.prepare("SELECT count(*) AS n FROM events WHERE conversation_id=? AND type='auto_reconcile_settled'").get(cUnknown.id) as {n: number};
    assert.equal(eventsEmpty.n, 1);
    assert.equal(eventsDone.n, 1);
    assert.equal(eventsUnknown.n, 0);
  } finally {
    env.cleanup();
  }
});

test('G95 P2 #2 & #3: waitingLanes + attention.waitingFor + laneView.childrenProgress all show 1/2 excluding 1 and >100 drafts; missing sender catalog entry nulls fromConversationId', () => {
  const env = makeEnv('g95-p2-counts-and-origin-');
  try {
    const advisorId = randomUUID();
    const uiId = randomUUID();
    const orchId = randomUUID();
    const unknownSenderId = randomUUID(); // Deliberately NOT in workspace_entities!

    const insEnt = env.store.db.prepare('INSERT INTO workspace_entities(id,data) VALUES(?,?)');
    insEnt.run(advisorId, JSON.stringify({id: advisorId, project: 'DemoProject', entity: 'Lead'}));
    insEnt.run(uiId, JSON.stringify({id: uiId, project: 'DemoProject', entity: 'Worker-UI'}));
    insEnt.run(orchId, JSON.stringify({id: orchId, project: 'DemoProject', entity: 'Coordinator'}));

    const advChat = createConv(env.store, env.dir, {entity: 'Lead', entityId: advisorId, status: 'waiting_children'});
    const uiChat = createConv(env.store, env.dir, {entity: 'Worker-UI', entityId: uiId, status: 'running'});
    const orchChat = createConv(env.store, env.dir, {entity: 'Coordinator', entityId: orchId, status: 'idle'});

    const parentWorkId = randomUUID();
    const pIn = randomUUID();
    env.store.enqueue(advChat.id, pIn, 'Parent task', []);
    env.store.patchMessage(pIn, {status: 'completed', completionPending: false, taskId: parentWorkId});
    env.store.update(advChat.id, {activeTaskId: parentWorkId});

    const insWork = env.store.db.prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)');
    const now = new Date().toISOString();
    insWork.run(parentWorkId, 'chat:' + advChat.id, 'ik-' + parentWorkId, advisorId, null, 'waiting_children', JSON.stringify({
      id: parentWorkId, origin: 'chat', from: 'chat:' + advChat.id, to: advisorId,
      conversationId: advChat.id, messageId: pIn, status: 'waiting_children', createdAt: now, updatedAt: now,
    }));

    // 1 completed child + 1 active child + 1 unactivated draft
    const doneId = randomUUID();
    insWork.run(doneId, advisorId, 'ik-' + doneId, orchId, parentWorkId, 'completed', JSON.stringify({
      id: doneId, origin: 'work', parent: parentWorkId, root: parentWorkId, from: advisorId, to: orchId,
      conversationId: orchChat.id, status: 'completed', createdAt: now, updatedAt: now,
    }));
    const draft1 = randomUUID();
    insWork.run(draft1, advisorId, 'ik-' + draft1, orchId, parentWorkId, 'queued', JSON.stringify({
      id: draft1, origin: 'work', parent: parentWorkId, root: parentWorkId, from: advisorId, to: orchId,
      status: 'queued', createdAt: now, updatedAt: now,
    }));
    const activeId = randomUUID();
    insWork.run(activeId, advisorId, 'ik-' + activeId, uiId, parentWorkId, 'running', JSON.stringify({
      id: activeId, origin: 'work', parent: parentWorkId, root: parentWorkId, from: advisorId, to: uiId,
      conversationId: uiChat.id, status: 'running',
      manualActivation: {ownerTaskId: parentWorkId, ownerConversationId: advChat.id},
      createdAt: now, updatedAt: now,
    }));

    const checkAllProjections = (label: string) => {
      const freshAdv = env.store.get(advChat.id);
      const wl = waitingLanes(env.store, freshAdv);
      const del = laneDelegation(env.store, freshAdv);
      const att = env.store.ownerAttention.project(freshAdv, []);
      const obs = observeCurrentSession({
        spec: makeSpec(env.dir, {id: advisorId, entity: 'Lead'}),
        conversation: freshAdv,
        active: null,
        observedAt: now,
        localHostId: 'host-alpha',
        managed: true,
        policy: projectCurrentPolicy(freshAdv, eligibilityDecision('READY')),
        attention: att,
        delegation: del,
      });
      assert.deepEqual(wl?.summary, {completedCount: 1, activeCount: 1, totalCount: 2, unknownCount: 0}, `${label}: waitingLanes must be 1/2`);
      assert.equal(wl?.lanes.length, 1, `${label}: waitingLanes must exclude draft`);
      assert.deepEqual(att.waitingFor?.summary, {completedCount: 1, activeCount: 1, totalCount: 2, unknownCount: 0}, `${label}: attention.waitingFor must be 1/2`);
      assert.equal(att.waitingFor?.lanes.length, 1, `${label}: attention.waitingFor must exclude draft`);
      assert.equal(del?.waitingOn?.total, 2, `${label}: laneDelegation must be 1/2`);
      assert.equal(del?.waitingOn?.lanes.length, 1);
      assert.deepEqual(obs.laneView?.childrenProgress, {completed: 1, active: 1, total: 2, unknown: 0}, `${label}: laneView.childrenProgress must be 1/2`);
    };

    // Case 1: 1 unactivated draft in waiting_children AND running phases
    checkAllProjections('1 draft (waiting_children)');
    env.store.update(advChat.id, {status: 'running'});
    env.store.db.prepare("UPDATE workspace_work SET status='running', data=json_set(data,'$.status','running') WHERE id=?").run(parentWorkId);
    checkAllProjections('1 draft (running)');

    // Case 2: 121 unactivated drafts (> MAX_LANES=100) in BOTH running and waiting_children phases
    for (let i = 0; i < 120; i++) {
      const d = randomUUID();
      insWork.run(d, advisorId, 'ik-' + d, orchId, parentWorkId, 'queued', JSON.stringify({
        id: d, origin: 'work', parent: parentWorkId, root: parentWorkId, from: advisorId, to: orchId,
        status: 'queued', createdAt: now, updatedAt: now,
      }));
    }
    checkAllProjections('121 drafts (running)');
    env.store.update(advChat.id, {status: 'waiting_children'});
    env.store.db.prepare("UPDATE workspace_work SET status='waiting_children', data=json_set(data,'$.status','waiting_children') WHERE id=?").run(parentWorkId);
    checkAllProjections('121 drafts (waiting_children)');

    // P2 #3: missing sender catalog entry -> fromConversationId MUST be null (never link to foreign chat)
    const foreignParentWorkId = randomUUID();
    insWork.run(foreignParentWorkId, unknownSenderId, 'ik-' + foreignParentWorkId, unknownSenderId, null, 'waiting_children', JSON.stringify({
      id: foreignParentWorkId, origin: 'work', from: unknownSenderId, to: unknownSenderId,
      conversationId: orchChat.id, status: 'waiting_children', createdAt: now, updatedAt: now,
    }));
    const childFromUnknownId = randomUUID();
    const uiMsgUnknown = randomUUID();
    insWork.run(childFromUnknownId, unknownSenderId, 'ik-' + childFromUnknownId, uiId, foreignParentWorkId, 'running', JSON.stringify({
      id: childFromUnknownId, origin: 'work', parent: foreignParentWorkId, root: foreignParentWorkId,
      from: unknownSenderId, to: uiId, conversationId: uiChat.id, messageId: uiMsgUnknown, status: 'running',
      createdAt: now, updatedAt: now,
    }));
    env.store.enqueue(uiChat.id, uiMsgUnknown, 'Work from uncatalogued sender', []);
    env.store.patchMessage(uiMsgUnknown, {status: 'accepted', workId: childFromUnknownId});
    const delUnknownSender = laneDelegation(env.store, env.store.get(uiChat.id));
    assert.equal(delUnknownSender?.runOrigin?.kind, 'colleague');
    assert.equal(delUnknownSender?.runOrigin?.fromConversationId, null, 'Uncatalogued initiator MUST NOT preserve unverified/foreign conversationId');

    // Control: known initiator Lead preserves valid clickable fromConversationId
    env.store.patchMessage(uiMsgUnknown, {status: 'completed', completionPending: false});
    const uiMsgKnown = randomUUID();
    env.store.enqueue(uiChat.id, uiMsgKnown, 'Work from known Lead', []);
    env.store.patchMessage(uiMsgKnown, {status: 'accepted', workId: activeId});
    const delKnownSender = laneDelegation(env.store, env.store.get(uiChat.id));
    assert.equal(delKnownSender?.runOrigin?.fromEntity, 'Lead');
    assert.equal(delKnownSender?.runOrigin?.fromConversationId, advChat.id, 'Verified initiator MUST preserve clickable conversationId');
  } finally {
    env.cleanup();
  }
});
