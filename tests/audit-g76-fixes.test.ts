import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {projectLaneStatusView, conversationControlState} from '../ui/lane-status-view.ts';
import {currentSessionActivity, historyCoverageText} from '../ui/current-session-state.ts';
import {workspaceChildrenState} from '../ui/native-children-state.ts';
import {quotaSummary} from '../ui/quota-presentation.ts';
import {modelOptionSubtitle, detectModelVendor} from '../ui/ui-format-helpers.ts';

function makeCurrentSession(overrides: Record<string, any> = {}) {
  const base = {
    schemaVersion: 1,
    revision: 'rev-1',
    controlRevision: 'crev-1',
    observedAt: '2026-11-20T12:00:00.000Z',
    identity: {
      scope: 'entity_lane',
      projectId: 'Cohavero',
      entityId: 'ent-1',
      entityName: 'Advisor',
      conversationId: 'chat-1',
      nativeSessionId: 'native-1',
      runId: null,
      engine: 'gemini',
      profile: '.gemini',
      hostId: 'host-alpha',
    },
    execution: {
      kind: 'managed',
      state: 'idle',
      reason: 'Last confirmed input completed.',
    },
    ownership: {
      mode: 'managed',
    },
    policy: {
      control: {
        state: 'open',
        code: 'OPEN',
        title: 'Ready',
        reason: '',
      },
      blockers: [],
      task: {
        items: [],
      },
    },
    capabilities: {
      history: {status: 'supported', allowed: true, reason: ''},
      send: {status: 'supported', allowed: true, reason: 'Message will be queued.'},
      steer: {status: 'supported', allowed: true, reason: ''},
      interrupt: {status: 'supported', allowed: false, reason: ''},
      pauseQueue: {status: 'supported', allowed: true, reason: ''},
      resume: {status: 'supported', allowed: false, reason: ''},
      transfer: {status: 'unsupported', allowed: false, reason: ''},
    },
    attention: {
      ownerAction: 'none',
    },
    history: {
      state: 'unknown',
      reason: 'source_not_registered',
      observedAt: '2026-11-20T12:00:00.000Z',
    },
  };
  return {
    ...base,
    ...overrides,
    identity: {...base.identity, ...(overrides.identity || {})},
    execution: {...base.execution, ...(overrides.execution || {})},
    policy: {
      ...base.policy,
      ...(overrides.policy || {}),
      control: {...base.policy.control, ...(overrides.policy?.control || {})},
      task: {...base.policy.task, ...(overrides.policy?.task || {})},
    },
    capabilities: {...base.capabilities, ...(overrides.capabilities || {})},
    attention: {...base.attention, ...(overrides.attention || {})},
  };
}

test('G76 B1/LA-1: Stop + running renders unified "Stopping" in projector, header/control, and tree', () => {
  const cs = makeCurrentSession({
    execution: {kind: 'managed', state: 'running', reason: 'Executing confirmed input.'},
    policy: {
      control: {state: 'held', code: 'OWNER_LANE_STOP', title: 'Stopped', reason: 'Stopped by owner.', stopRevision: 'stop-1'},
      blockers: [
        {code: 'BUSY', title: 'Runner busy', reason: 'Executing confirmed input.', targetId: 'chat-1'},
        {code: 'DISPATCHER_STOPPED', title: 'Dispatcher stopped', reason: 'Manual mode', targetId: 'global'},
      ],
    },
  });
  const chat = {id: 'chat-1', project: 'Cohavero', entity: 'Advisor', status: 'running', currentSession: cs};

  const view = projectLaneStatusView(cs, chat);
  const control = conversationControlState(chat);
  const tree = currentSessionActivity(cs, chat);

  assert.equal(view.label, 'Stopping');
  assert.equal(control.label, 'Stopping');
  assert.equal(tree.label, 'Stopping');
  assert.equal(view.stopRequested, true);
  assert.equal(view.meaningfulBlockers.length, 0, 'BUSY while running and DISPATCHER_STOPPED are filtered out');
});

test('G76 B1/LA-1: Stop + UNKNOWN preserves both stop and unknown facts consistently everywhere', () => {
  const cs = makeCurrentSession({
    execution: {kind: 'managed', state: 'unknown', reason: 'Outcome of the last turn is unknown.'},
    policy: {
      control: {state: 'held', code: 'OWNER_LANE_STOP', title: 'Stopped', reason: 'Stopped by owner.', stopRevision: 'stop-2'},
      blockers: [
        {code: 'RESULT_UNKNOWN', title: 'Unknown outcome', reason: 'Last turn needs review.', targetId: 'chat-1'},
        {code: 'DISPATCHER_STOPPED', title: 'Dispatcher stopped', reason: 'Manual mode', targetId: 'global'},
      ],
    },
  });
  const chat = {id: 'chat-1', project: 'Cohavero', entity: 'Advisor', status: 'failed', currentSession: cs};

  const view = projectLaneStatusView(cs, chat);
  const control = conversationControlState(chat);
  const tree = currentSessionActivity(cs, chat);

  assert.equal(view.label, 'Stopped · check needed');
  assert.equal(control.label, 'Stopped · check needed');
  assert.equal(tree.label, 'Stopped · check needed');
  assert.match(view.reason, /New launches are stopped/);
  assert.match(view.reason, /outcome of the last turn is unknown/i);
  assert.deepEqual(view.meaningfulBlockers.map((b) => b.code), ['RESULT_UNKNOWN']);
});

test('G76 B1/LA-2: workspaceChildrenState rejects raw fallback when validAttention is absent or taskId mismatches', () => {
  const validShape = {
    version: 1,
    conversationId: 'chat-1',
    nativeSessionId: 'native-1',
    revision: '2026-11-20T12:00:00.000Z',
    ownerAction: 'none',
    waitKind: 'children',
    source: 'runtime_state',
    pendingQuestionCount: 0,
    waitingFor: {
      taskId: 'task-current',
      summary: {totalCount: 2, completedCount: 1, activeCount: 1, unknownCount: 0},
      lanes: [
        {
          workId: 'w-1',
          entityId: 'ent-sub',
          project: 'Cohavero',
          entity: 'Orchestration',
          conversationId: 'chat-sub',
          status: 'running',
          executionStatus: 'running',
          reason: 'Checking G76',
        },
      ],
    },
  };
  const chatForeign = {
    id: 'chat-1',
    nativeId: 'native-1',
    status: 'waiting_children',
    activeTaskId: 'task-current',
    attention: {
      ...validShape,
      conversationId: 'chat-OTHER',
    },
  };
  assert.equal(workspaceChildrenState(chatForeign), undefined, 'must not bypass validAttention for foreign conversationId');

  const chatInvalidVersion = {
    id: 'chat-1',
    nativeId: 'native-1',
    status: 'waiting_children',
    activeTaskId: 'task-current',
    attention: {
      waitingFor: validShape.waitingFor,
    },
  };
  assert.equal(workspaceChildrenState(chatInvalidVersion), undefined, 'must reject unversioned/invalid attention without raw fallback');

  const chatStaleTask = {
    id: 'chat-1',
    nativeId: 'native-1',
    status: 'waiting_children',
    activeTaskId: 'task-new',
    attention: {
      ...validShape,
      waitingFor: {...validShape.waitingFor, taskId: 'task-OLD'},
    },
  };
  assert.equal(workspaceChildrenState(chatStaleTask), undefined, 'must not show waiting children from a different taskId');

  const chatValid = {
    id: 'chat-1',
    nativeId: 'native-1',
    status: 'waiting_children',
    activeTaskId: 'task-current',
    attention: validShape,
  };
  const live = workspaceChildrenState(chatValid);
  assert.ok(live);
  assert.equal(live.kind, 'waiting');
  assert.equal(live.label, 'Reports 1 of 2');
});

test('G76 A1: compact quota badge omits "resets in" while keeping full wording in tooltip text', () => {
  const now = Date.now();
  const account = {
    id: '.gemini',
    engine: 'gemini',
    local: false,
    hasLogin: true,
    policy: {criticalPercent: 10, warnPercent: 20},
    windows: [
      {
        key: 'gemini-7d',
        scopeType: 'none',
        duration: 10080,
        bucket: 'gemini',
        used: 9,
        resetAt: now + (4 * 24 + 19) * 3600_000,
        observedAt: now - 30_000,
      },
    ],
  };
  const s: any = quotaSummary(account, 'gemini-4-neon', now);
  assert.equal(s.state, 'available');
  assert.ok(!s.compact.includes('resets in'), `compact must omit "resets in", got: ${s.compact}`);
  assert.match(s.compact, /^91% · /);
  assert.match(s.text, /resets in/);
});

test('G76 A2: modelOptionSubtitle keeps rows single-line and shows subtitle only for distinct resolvedModel aliases', () => {
  assert.equal(modelOptionSubtitle({id: 'gemini-4-neon', displayName: 'Gemini 4 Neon'}), '');
  assert.equal(modelOptionSubtitle({id: 'gpt-5.4', displayName: 'GPT-5.4'}), '');
  assert.equal(modelOptionSubtitle({id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)'}), '');
  assert.equal(modelOptionSubtitle({id: 'claude-sonnet-4-6', displayName: 'Sonnet'}), '');
  assert.equal(modelOptionSubtitle({id: 'auto', displayName: 'Auto', resolvedModel: 'gemini-2.5-pro'}), '→ gemini-2.5-pro');
});

test('G76 A5: detectModelVendor prioritizes model over engine', () => {
  assert.equal(detectModelVendor('gemini-4-neon', 'gemini'), 'google');
  assert.equal(detectModelVendor('gpt-5.4', 'codex'), 'openai');
  assert.equal(detectModelVendor('claude-sonnet-4-6', 'gemini'), 'anthropic');
  assert.equal(detectModelVendor('qwen2.5-coder', 'codex'), 'local');
  assert.equal(detectModelVendor('', 'gemini'), 'google');
  assert.equal(detectModelVendor('', 'codex'), 'openai');
  assert.equal(detectModelVendor('', 'claude'), 'anthropic');
  assert.equal(detectModelVendor('', ''), 'default');
});

test('G76 A7: historyCoverageText humanizes source_not_registered', () => {
  const txt = historyCoverageText({state: 'unknown', reason: 'source_not_registered'});
  assert.ok(!txt.includes('source_not_registered'));
  assert.match(txt, /local history source is not registered/);
});

test('G76 A0: manager-chat-routes.ts allows saving autoContinue=true on completed chat', () => {
  const src = fs.readFileSync(path.resolve('src/manager-chat-routes.ts'), 'utf8');
  assert.ok(
    !src.includes('Task is completed. Send a new message for a new task'),
    'A0: completed/cancelled block on saving autoContinue=true must be removed',
  );
});
