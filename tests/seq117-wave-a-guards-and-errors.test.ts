import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {CommandRejectedError, isCommandRejectedError, rejectCommand} from '../src/command-errors.ts';
import {
  assertLaneActionAllowed,
  evaluateLaneAction,
  projectBlockingOverrideActions,
  type LaneActionSnapshot,
} from '../src/lane-action-guards.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {handleManagerChatRoute} from '../src/manager-chat-routes.ts';
import type {Config} from '../src/config.ts';
import type {Agent} from '../src/types.ts';

function fakeHttpPair(method: string, urlPath: string, payload?: unknown) {
  let statusCode = 0;
  let bodyText = '';
  const req = {
    method,
    url: urlPath,
    headers: {},
    [Symbol.asyncIterator]: async function* () {
      if (payload !== undefined) yield Buffer.from(JSON.stringify(payload), 'utf8');
    },
  } as any;
  const res = {
    destroyed: false,
    setHeader() {},
    writeHead(code: number) {
      statusCode = code;
    },
    end(chunk?: string) {
      bodyText = chunk || '';
    },
  } as any;
  return {
    req,
    res,
    url: new URL(urlPath, 'http://127.0.0.1:47831'),
    status: () => statusCode,
    json: () => (bodyText ? JSON.parse(bodyText) : null),
  };
}

function makeBaseSnapshot(overrides: Partial<LaneActionSnapshot> = {}): LaneActionSnapshot {
  return {
    externalActive: false,
    historicalError: undefined,
    busy: false,
    conversationStatus: 'completed',
    stopped: false,
    lanePaused: false,
    blockingIncomingCount: 1,
    ...overrides,
  };
}

test('SEQ 117 Wave A: CommandRejectedError guarantees notAccepted:true and typed code/status', () => {
  const err = new CommandRejectedError('EMPTY_INPUT', 'Add a message or file', 400);
  assert.equal(err.name, 'CommandRejectedError');
  assert.equal(err.code, 'EMPTY_INPUT');
  assert.equal(err.status, 400);
  assert.equal(err.notAccepted, true);
  assert.equal(isCommandRejectedError(err), true);
  assert.equal(isCommandRejectedError(new Error('plain')), false);
  assert.throws(
    () => rejectCommand('STOPPED', 'Stopped', 409),
    (e: unknown) => isCommandRejectedError(e) && e.code === 'STOPPED' && e.status === 409 && e.notAccepted === true,
  );
});

test('SEQ 117 Wave A: LaneRuntime distinguishes hasIdleAdapter from hasActiveTurn', () => {
  const lanes = new LaneRuntime();
  const idleAgent = {turnId: null, close: async () => {}} as unknown as Agent;
  lanes.setAgent('c1', idleAgent);

  assert.equal(lanes.hasAgent('c1'), true);
  assert.equal(lanes.hasActiveTurn('c1', 'completed'), false);
  assert.equal(lanes.hasIdleAdapter('c1', 'completed'), true);

  // Persisted status === 'running' counts as active turn
  assert.equal(lanes.hasActiveTurn('c1', 'running'), true);
  assert.equal(lanes.hasIdleAdapter('c1', 'running'), false);

  // Live agent.turnId counts as active turn
  (idleAgent as any).turnId = 'turn-123';
  assert.equal(lanes.hasActiveTurn('c1', 'completed'), true);
  assert.equal(lanes.hasIdleAdapter('c1', 'completed'), false);

  // Clearing turnId returns to idle adapter; starting/finishing flips back to active turn
  (idleAgent as any).turnId = null;
  assert.equal(lanes.hasIdleAdapter('c1', 'idle'), true);
  lanes.setFinishing('c1', true);
  assert.equal(lanes.hasActiveTurn('c1', 'idle'), true);
  assert.equal(lanes.hasIdleAdapter('c1', 'idle'), false);
  lanes.setFinishing('c1', false);
  assert.equal(lanes.hasIdleAdapter('c1', 'idle'), true);
});

test('SEQ 117 Wave A: evaluateLaneAction, projectBlockingOverrideActions, and assertLaneActionAllowed stay 1-to-1', () => {
  const cases: Array<{
    name: string;
    snap: LaneActionSnapshot;
    expected: {
      resume: string | null;
      cancel: string | null;
      cancelAndSend: string | null;
    };
  }> = [
    {
      name: 'calm single blocker',
      snap: makeBaseSnapshot(),
      expected: {resume: null, cancel: null, cancelAndSend: null},
    },
    {
      name: 'external terminal active blocks all 3',
      snap: makeBaseSnapshot({externalActive: true}),
      expected: {
        resume: 'EXTERNAL_SESSION_ACTIVE',
        cancel: 'EXTERNAL_SESSION_ACTIVE',
        cancelAndSend: 'EXTERNAL_SESSION_ACTIVE',
      },
    },
    {
      name: 'historical conversation blocks all 3 (even if also stopped)',
      snap: makeBaseSnapshot({historicalError: 'Chat is outdated', stopped: true}),
      expected: {
        resume: 'HISTORICAL_CONVERSATION',
        cancel: 'HISTORICAL_CONVERSATION',
        cancelAndSend: 'HISTORICAL_CONVERSATION',
      },
    },
    {
      name: 'busy lane blocks all 3',
      snap: makeBaseSnapshot({busy: true}),
      expected: {resume: 'BUSY', cancel: 'BUSY', cancelAndSend: 'BUSY'},
    },
    {
      name: 'paused_by_owner blocks resume & cancel_and_send, allows standalone cancel',
      snap: makeBaseSnapshot({conversationStatus: 'paused_by_owner', stopped: true, lanePaused: true}),
      expected: {resume: 'STOPPED', cancel: null, cancelAndSend: 'STOPPED'},
    },
    {
      name: 'project stop blocks cancel_and_send, allows resume & standalone cancel',
      snap: makeBaseSnapshot({conversationStatus: 'completed', stopped: true, lanePaused: false}),
      expected: {resume: null, cancel: null, cancelAndSend: 'STOPPED'},
    },
    {
      name: 'reconciling blocks resume, cancel and cancel_and_send',
      snap: makeBaseSnapshot({conversationStatus: 'reconciling'}),
      expected: {resume: 'NEEDS_RECOVERY', cancel: 'NEEDS_RECOVERY', cancelAndSend: 'NEEDS_RECOVERY'},
    },
    {
      name: '2+ blockers blocks cancel_and_send only',
      snap: makeBaseSnapshot({blockingIncomingCount: 2}),
      expected: {resume: null, cancel: null, cancelAndSend: 'INCOMING_WORK_UNCONFIRMED'},
    },
  ];

  for (const tc of cases) {
    const projected = projectBlockingOverrideActions(tc.snap);
    const checks: Array<['resume_incoming_work' | 'cancel_incoming_work' | 'cancel_and_send', string | null, boolean, string | undefined]> = [
      ['resume_incoming_work', tc.expected.resume, projected.canResume, projected.resumeReason],
      ['cancel_incoming_work', tc.expected.cancel, projected.canCancel, projected.cancelReason],
      ['cancel_and_send', tc.expected.cancelAndSend, projected.canCancelAndSend, projected.cancelAndSendReason],
    ];
    for (const [action, wantCode, canFlag, projectedReason] of checks) {
      const decision = evaluateLaneAction(action, tc.snap);
      if (wantCode === null) {
        assert.equal(decision.allowed, true, `${tc.name} / ${action} should be allowed`);
        assert.equal(canFlag, true, `${tc.name} / ${action} projected canFlag should be true`);
        assert.equal(projectedReason, undefined);
        assert.doesNotThrow(() => assertLaneActionAllowed(action, tc.snap));
      } else {
        assert.equal(decision.allowed, false, `${tc.name} / ${action} should be denied`);
        assert.equal(decision.code, wantCode, `${tc.name} / ${action} code mismatch`);
        assert.equal(decision.notAccepted, true);
        assert.equal(canFlag, false, `${tc.name} / ${action} projected canFlag should be false`);
        assert.equal(projectedReason, decision.reason);
        assert.throws(
          () => assertLaneActionAllowed(action, tc.snap),
          (e: unknown) =>
            isCommandRejectedError(e) &&
            e.code === wantCode &&
            e.status === decision.httpStatus &&
            e.notAccepted === true,
        );
      }
    }
  }
});

test('SEQ 117 Wave A (116-V6-P2-01 & 116-V6-P2-02): late resume on already-stopped lane does NOT close idle adapter; empty POST /messages returns 400 EMPTY_INPUT', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-seq117-wavea-'));
  const dbPath = path.join(tmpRoot, 'workspace.sqlite');
  const store = new Store(dbPath);
  t.after(() => {
    try {
      store.close();
    } catch {}
    try {
      fs.rmSync(tmpRoot, {recursive: true, force: true});
    } catch {}
  });

  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const ownerStops = new OwnerStopStore(store);
  const lanes = new LaneRuntime();
  const cfg = {
    dataDir: tmpRoot,
    projects: [],
    testMode: true,
    managerPort: 47831,
  } as unknown as Config;

  const projectId = randomUUID();
  const entityId = randomUUID();
  const chat = store.create({
    project: projectId,
    entity: 'Worker',
    entityId,
    title: 'Worker',
    cwd: tmpRoot,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5',
  });
  store.update(chat.id, {status: 'completed'});

  mail.sync([
    {
      id: entityId,
      project: projectId,
      entity: 'Worker',
      title: 'Worker',
      cwd: tmpRoot,
      charter: '',
      lastEngine: 'codex',
      defaultEngine: 'codex',
      engines: {
        codex: {profile: '.codex', sessionId: '', model: 'gpt-5'},
        claude: {profile: '.claude', sessionId: '', model: ''},
        gemini: {profile: '.gemini', sessionId: '', model: ''},
      },
    } as any,
  ]);

  const work = mail.submit('owner', {
    to: entityId,
    key: 'k-' + randomUUID(),
    text: 'Check Wave A',
  }).work;
  const savedWork = mail.get(work.id);
  mail.save({
    ...savedWork,
    conversationId: chat.id,
    status: 'waiting_owner',
    reason: 'Waiting for owner decision',
    updatedAt: savedWork.updatedAt + 10,
  });
  const wSnap = mail.get(work.id);
  const expected = {
    updatedAt: wSnap.updatedAt,
    key: wSnap.key,
    root: wSnap.root,
    reportStatus: wSnap.report?.status || '',
    reportMessageId: wSnap.report?.messageId || '',
    nextStep: wSnap.report?.nextStep || '',
  };

  let closeCalls = 0;
  let onCloseHook: (() => void) | null = null;
  const idleAdapter = {
    turnId: null,
    close: async () => {
      closeCalls += 1;
      onCloseHook?.();
    },
  } as unknown as Agent;
  lanes.setAgent(chat.id, idleAdapter);

  const ctx = {
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    ownerStops,
    lanes,
    state: {shuttingDown: false, handoverFrozen: false, notificationSeq: 0},
    body: async (req: any) => {
      let s = '';
      for await (const ch of req) s += ch.toString();
      return s ? JSON.parse(s) : {};
    },
    notify: () => {},
    patch: (id: string, p: any) => store.update(id, p),
    event: (id: string, kind: string, text: string, data?: any) => store.event(id, kind, text, data),
    assertNotChanging: (id: string) => {
      if (lanes.isChanging(id)) {
        throw new CommandRejectedError('BUSY', 'Session is changing settings or releasing; wait for completion', 409);
      }
    },
    laneStopDecision: () => null,
    isProjectStopped: () => false,
    continuationStopRevision: () => 'rev-1',
    dispatch: {
      assertCurrentEntity: () => {},
      workspaceTick: async () => {},
    },
    turnEngine: {
      pump: async () => {},
    },
  } as any;

  // --- 116-V6-P2-01 (Part 1): Lane ALREADY paused_by_owner before resume arrives ---
  store.update(chat.id, {status: 'paused_by_owner'});
  assert.equal(lanes.hasIdleAdapter(chat.id, store.get(chat.id).status), true);

  const lateResume = fakeHttpPair('POST', `/api/workspace/work/${work.id}/resume`, {
    resolution: 'Continue',
    expected,
  });
  await assert.rejects(
    () =>
      handleManagerWorkspaceRoute(
        lateResume.req,
        lateResume.res,
        lateResume.url,
        ['api', 'workspace', 'work', work.id, 'resume'],
        ctx,
      ),
    (e: unknown) => isCommandRejectedError(e) && e.status === 409 && e.code === 'STOPPED' && e.notAccepted === true,
  );
  assert.equal(closeCalls, 0, 'idle adapter MUST NOT be closed when lane is already paused_by_owner');
  assert.equal(lanes.getAgent(chat.id), idleAdapter, 'idle adapter MUST remain registered');
  assert.equal(mail.get(work.id).status, 'waiting_owner', 'work must stay waiting_owner');
  assert.equal(store.events(chat.id).filter((ev) => ev.type === 'work_resolution').length, 0);

  // --- 116-V6-P2-01 (Part 2): Stop arrives concurrently DURING await agent.close() ---
  store.update(chat.id, {status: 'completed'});
  onCloseHook = () => {
    store.update(chat.id, {status: 'paused_by_owner'});
  };
  const midCloseResume = fakeHttpPair('POST', `/api/workspace/work/${work.id}/resume`, {
    resolution: 'Continue during Stop',
    expected,
  });
  await assert.rejects(
    () =>
      handleManagerWorkspaceRoute(
        midCloseResume.req,
        midCloseResume.res,
        midCloseResume.url,
        ['api', 'workspace', 'work', work.id, 'resume'],
        ctx,
      ),
    (e: unknown) => isCommandRejectedError(e) && e.status === 409 && e.code === 'STOPPED' && e.notAccepted === true,
  );
  assert.equal(closeCalls, 1, 'adapter closed once because lane was calm when resume began');
  assert.equal(mail.get(work.id).status, 'waiting_owner', 'post-close guard preserved waiting_owner');
  assert.equal(store.events(chat.id).filter((ev) => ev.type === 'work_resolution').length, 0);

  // --- 116-V6-P2-02: Whitespace-only POST /messages returns 400 notAccepted:true + code:EMPTY_INPUT ---
  store.update(chat.id, {status: 'completed'});
  const emptyMsg = fakeHttpPair('POST', `/api/conversations/${chat.id}/messages`, {
    id: 'msg-empty-' + randomUUID().slice(0, 8),
    text: '   \n\t  ',
    attachments: [],
    mode: 'after_step',
  });
  await assert.rejects(
    () =>
      handleManagerChatRoute(
        emptyMsg.req,
        emptyMsg.res,
        emptyMsg.url,
        ['api', 'conversations', chat.id, 'messages'],
        ctx,
      ),
    (e: unknown) =>
      isCommandRejectedError(e) &&
      e.status === 400 &&
      e.code === 'EMPTY_INPUT' &&
      e.notAccepted === true,
  );
  assert.equal(store.messages(chat.id).length, 0, 'empty message must not enqueue any row');
});
