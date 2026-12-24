import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  describeStatusBanner,
  dismissStatusBannerMap,
  isStatusBannerVisible,
  toggleStatusBannerMap,
} from '../ui/status-banner.ts';

import {currentChatSnapshots, laneActivity, projectActivity} from '../ui/activity-state.ts';
import {entityView} from '../ui/workbench.tsx';
import {workerAccent} from '../ui/worker-activity.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function makeChat(id: string, status: string) {
  return {id, project: 'proj-1', entity: 'Worker-Lead', entityId: 'ent-1', status};
}

function makeCurrentSession(
  conversationId: string,
  laneViewOverrides: Record<string, any> = {},
  extras: Record<string, any> = {},
) {
  const cap = (allowed: boolean) => ({status: 'supported', allowed, reason: ''});
  return {
    schemaVersion: 1,
    revision: 'rev-1',
    controlRevision: 'crev-1',
    observedAt: '2026-12-01T17:00:00.000Z',
    identity: {
      projectId: 'proj-1',
      entityId: 'ent-1',
      entityName: 'Worker-Lead',
      conversationId,
      runId: null,
      engine: 'gemini',
      profile: '.gemini',
    },
    ownership: {mode: 'managed'},
    execution: {kind: 'managed', state: 'idle', reason: ''},
    history: {coverage: 'full'},
    policy: {
      control: {state: 'open', title: '', reason: ''},
      task: {items: []},
    },
    capabilities: {
      history: cap(true),
      send: cap(true),
      steer: cap(false),
      interrupt: cap(true),
      pauseQueue: cap(false),
      resume: cap(false),
      transfer: cap(false),
    },
    laneView: {
      version: 1,
      runState: 'idle',
      mode: 'until_done',
      labelCode: 'ready',
      label: 'Ready',
      reason: '',
      blockers: [],
      paused: false,
      historical: false,
      externalTerminal: false,
      stopping: false,
      ownerRequired: false,
      canSwitchEngine: true,
      ...laneViewOverrides,
    },
    ...extras,
  };
}

test('describeStatusBanner hides normal ready/running states and exposes waiting_owner with warning tone', () => {
  const ready = describeStatusBanner(makeChat('chat-1', 'idle'), makeCurrentSession('chat-1'));
  assert.equal(ready.hasBanner, false);
  assert.equal(ready.key, '');

  const running = describeStatusBanner(
    makeChat('chat-1', 'running'),
    makeCurrentSession('chat-1', {runState: 'running', labelCode: 'running', label: 'Working', reason: ''}),
  );
  assert.equal(running.hasBanner, false);

  const waitingOwner = describeStatusBanner(
    makeChat('chat-1', 'waiting_owner'),
    makeCurrentSession('chat-1', {
      runState: 'waiting_input',
      labelCode: 'waiting_you',
      label: 'Waiting for you',
      reason: 'Confirm the plan',
      ownerRequired: true,
      taskWait: {
        version: 1,
        kind: 'owner_decision',
        taskId: 't-1',
        label: 'Waiting for you',
        reason: 'Confirm the plan',
      },
    }),
  );
  assert.equal(waitingOwner.hasBanner, true);
  assert.equal(waitingOwner.defaultExpanded, false);
  assert.equal(waitingOwner.tone, 'warning');
  assert.equal(waitingOwner.label, 'Waiting for you');
  assert.equal(waitingOwner.pillLabel, 'Waiting for you');
  assert.ok(waitingOwner.key.includes('owner_decision'));
  assert.ok(waitingOwner.key.includes('t-1'));
  assert.ok(waitingOwner.key.includes('warning'));
  // Semantic disclosure key stays stable across display copy changes.
  const waitingOwnerDifferentCopy = describeStatusBanner(
    makeChat('chat-1', 'waiting_owner'),
    makeCurrentSession('chat-1', {
      runState: 'waiting_input',
      labelCode: 'waiting_you',
      label: 'Waiting for you',
      reason: 'Different localized copy',
      ownerRequired: true,
      taskWait: {
        version: 1,
        kind: 'owner_decision',
        taskId: 't-1',
        label: 'Waiting for you',
        reason: 'Different localized copy',
      },
    }),
  );
  assert.equal(waitingOwnerDifferentCopy.key, waitingOwner.key);
});

test('non-error banners start collapsed by default and open/close cleanly on pill toggle or × dismiss', () => {
  const waitingKids = describeStatusBanner(
    makeChat('chat-1', 'waiting_children'),
    makeCurrentSession('chat-1', {
      runState: 'waiting_children',
      labelCode: 'waiting_colleagues',
      label: 'Waiting for colleagues',
      reason: 'Waiting for lanes: Worker-Peer.',
      delegation: {
        waitingOn: {active: true, taskId: 't-1', completed: 0, activeCount: 1, total: 1, unknown: 0, lanes: []},
      },
    }),
  );
  assert.equal(waitingKids.hasBanner, true);
  assert.equal(waitingKids.tone, 'info');
  assert.equal(waitingKids.defaultExpanded, false);

  let overrides: Record<string, string> = {};
  assert.equal(isStatusBannerVisible(waitingKids, overrides, 'chat-1'), false, 'Non-error banner must start collapsed');

  // Clicking the header pill expands it
  overrides = toggleStatusBannerMap(overrides, 'chat-1', waitingKids.key, waitingKids.defaultExpanded);
  assert.equal(isStatusBannerVisible(waitingKids, overrides, 'chat-1'), true);

  // Clicking × collapses it
  overrides = dismissStatusBannerMap(overrides, 'chat-1', waitingKids.key);
  assert.equal(isStatusBannerVisible(waitingKids, overrides, 'chat-1'), false);

  // Clicking header pill re-opens, clicking again collapses
  overrides = toggleStatusBannerMap(overrides, 'chat-1', waitingKids.key, waitingKids.defaultExpanded);
  assert.equal(isStatusBannerVisible(waitingKids, overrides, 'chat-1'), true);
  overrides = toggleStatusBannerMap(overrides, 'chat-1', waitingKids.key, waitingKids.defaultExpanded);
  assert.equal(isStatusBannerVisible(waitingKids, overrides, 'chat-1'), false);

  // New non-error reason stays collapsed by default - INCLUDING waiting_owner/external where server stores the wait summary in chat.error!
  const waitingExternalWithSummaryInError = describeStatusBanner(
    {
      ...makeChat('chat-1', 'waiting_owner'),
      error: 'One-shot handover is running and waiting for lanes to become idle.',
    },
    makeCurrentSession('chat-1', {
      runState: 'waiting_children',
      labelCode: 'waiting_external',
      label: 'Waiting for external event',
      pillLabel: 'Waiting for external event',
      reason: 'One-shot handover is running and waiting for lanes to become idle.',
      ownerRequired: false,
      taskWait: {
        version: 1,
        kind: 'external',
        taskId: 't-ext',
        label: 'Waiting for external event',
        reason: 'One-shot handover is running and waiting for lanes to become idle.',
      },
    }),
  );
  assert.equal(waitingExternalWithSummaryInError.hasBanner, true);
  assert.equal(waitingExternalWithSummaryInError.tone, 'info');
  assert.equal(waitingExternalWithSummaryInError.defaultExpanded, false);
  assert.equal(
    isStatusBannerVisible(waitingExternalWithSummaryInError, overrides, 'chat-1'),
    false,
    'waiting_owner/external with summary text in chat.error must stay collapsed by default',
  );

  const waitingOwner = describeStatusBanner(
    {...makeChat('chat-1', 'waiting_owner'), error: 'Follow-up question 2'},
    makeCurrentSession('chat-1', {runState: 'waiting_input', labelCode: 'waiting_you', label: 'Waiting for you', reason: 'Follow-up question 2', ownerRequired: true}),
  );
  assert.equal(waitingOwner.tone, 'warning');
  assert.equal(waitingOwner.defaultExpanded, false);
  assert.equal(isStatusBannerVisible(waitingOwner, overrides, 'chat-1'), false);
});

test('error banners (danger tone or status=failed) auto-expand by default, dismiss via ×, and auto-reopen on a new error', () => {
  const err1 = describeStatusBanner(
    {...makeChat('chat-err', 'failed'), error: 'Last turn ended with an error: Gemini error'},
    makeCurrentSession('chat-err', {
      runState: 'needs_check',
      labelCode: 'error_needs_check',
      label: 'Error · check needed',
      reason: 'Last turn ended with an error: Gemini error',
      ownerRequired: false,
    }),
  );
  assert.equal(err1.tone, 'danger');
  assert.equal(err1.defaultExpanded, true);

  let overrides: Record<string, string> = {};
  assert.equal(isStatusBannerVisible(err1, overrides, 'chat-err'), true);

  // Dismiss via × button
  overrides = dismissStatusBannerMap(overrides, 'chat-err', err1.key);
  assert.equal(isStatusBannerVisible(err1, overrides, 'chat-err'), false);

  // Toggle via header button re-opens
  overrides = toggleStatusBannerMap(overrides, 'chat-err', err1.key, err1.defaultExpanded);
  assert.equal(isStatusBannerVisible(err1, overrides, 'chat-err'), true);

  // Toggle again hides
  overrides = toggleStatusBannerMap(overrides, 'chat-err', err1.key, err1.defaultExpanded);
  assert.equal(isStatusBannerVisible(err1, overrides, 'chat-err'), false);

  // Brand-new error automatically re-opens even while old error key was dismissed
  const err2 = describeStatusBanner(
    makeChat('chat-err', 'reconciling'),
    makeCurrentSession('chat-err', {
      runState: 'needs_check',
      labelCode: 'needs_reconcile',
      pillCode: 'needs_reconcile_short',
      label: 'History check needed',
      reason: 'Reconciliation required',
    }),
  );
  assert.equal(err2.tone, 'danger');
  assert.equal(err2.defaultExpanded, true);
  assert.notEqual(err2.key, err1.key);
  assert.equal(isStatusBannerVisible(err2, overrides, 'chat-err'), true);
});

test('describeStatusBanner maps stopped, reconciling, and waiting_children tones and pill labels cleanly', () => {
  const stopped = describeStatusBanner(
    makeChat('chat-2', 'paused_by_owner'),
    makeCurrentSession('chat-2', {
      runState: 'idle',
      paused: true,
      labelCode: 'stopped',
      label: 'Stopped',
      reason: 'Stopped by owner',
    }),
  );
  assert.equal(stopped.hasBanner, true);
  assert.equal(stopped.tone, 'muted');
  assert.equal(stopped.pillLabel, 'Stopped');

  const reconciling = describeStatusBanner(
    makeChat('chat-3', 'reconciling'),
    makeCurrentSession('chat-3', {
      runState: 'needs_check',
      labelCode: 'needs_reconcile',
      pillCode: 'needs_reconcile_short',
      label: 'History check needed',
      reason: 'Reconciliation required',
    }),
  );
  assert.equal(reconciling.hasBanner, true);
  assert.equal(reconciling.tone, 'danger');
  assert.equal(reconciling.pillLabel, 'Needs check');

  const waitingKids = describeStatusBanner(
    makeChat('chat-4', 'waiting_children'),
    makeCurrentSession('chat-4', {
      runState: 'waiting_children',
      labelCode: 'waiting_colleagues',
      pillCode: 'waiting_colleagues_count',
      labelParams: {completed: 1, total: 2},
      label: 'Waiting for colleagues',
      reason: 'Waiting on 1 lane',
      delegation: {
        waitingOn: {active: true, taskId: 't-2', completed: 1, activeCount: 1, total: 2, unknown: 0, lanes: []},
      },
    }),
  );
  assert.equal(waitingKids.hasBanner, true);
  assert.equal(waitingKids.tone, 'info');
  assert.equal(waitingKids.pillLabel, 'Waiting for colleagues · 1/2');
});

test('UI wiring exposes header toggle pill and banner dismiss button in CSS/TSX', () => {
  const mainTsx = fs.readFileSync(path.join(ROOT, 'ui/main.tsx'), 'utf8');
  const sessionTsx = fs.readFileSync(path.join(ROOT, 'ui/session-status.tsx'), 'utf8');
  const themeCss = fs.readFileSync(path.join(ROOT, 'ui/theme.css'), 'utf8');

  assert.match(mainTsx, /header-status-banner-toggle/);
  assert.match(mainTsx, /aria-expanded=\{statusBannerVisible\}/);
  assert.match(sessionTsx, /className="control-dismiss"/);
  assert.match(themeCss, /\.header-status-banner-toggle\.tone-warning/);
  assert.match(themeCss, /\.conversation-controls\s+\.control-dismiss/);
});

test('115-P2-04: tone escalation (info -> danger) with identical label and reason auto-expands dismissed banner, while info -> warning keeps non-error collapsed', () => {
  const infoBanner = describeStatusBanner(
    makeChat('chat-esc', 'running'),
    makeCurrentSession('chat-esc', {
      runState: 'running',
      stopping: true,
      labelCode: 'stopping',
      label: 'Stopping',
      reason: 'Stop requested; the current turn is still finishing.',
      ownerRequired: false,
    }),
  );
  assert.equal(infoBanner.tone, 'info');
  assert.equal(infoBanner.defaultExpanded, false);

  const dismissed = dismissStatusBannerMap({}, 'chat-esc', infoBanner.key);
  assert.equal(isStatusBannerVisible(infoBanner, dismissed, 'chat-esc'), false);

  const warningBanner = describeStatusBanner(
    makeChat('chat-esc', 'running'),
    makeCurrentSession('chat-esc', {
      runState: 'running',
      stopping: true,
      labelCode: 'stopping',
      label: 'Stopping',
      reason: 'Stop requested; the current turn is still finishing.',
      ownerRequired: true,
    }),
  );
  assert.equal(warningBanner.tone, 'warning');
  assert.notEqual(warningBanner.key, infoBanner.key);
  assert.equal(isStatusBannerVisible(warningBanner, dismissed, 'chat-esc'), false);

  const dangerBanner = describeStatusBanner(
    makeChat('chat-esc', 'running'),
    makeCurrentSession('chat-esc', {
      runState: 'needs_check',
      stopping: true,
      labelCode: 'stopping',
      label: 'Stopping',
      reason: 'Stop requested; the current turn is still finishing.',
      ownerRequired: true,
    }),
  );
  assert.equal(dangerBanner.tone, 'danger');
  assert.equal(dangerBanner.defaultExpanded, true);
  assert.notEqual(dangerBanner.key, infoBanner.key);
  assert.equal(isStatusBannerVisible(dangerBanner, dismissed, 'chat-esc'), true);
});

const pool = {batchId: 'batch', status: 'running', total: 5, completed: 1, failed: 0, queued: 1, running: 3};
const entity = {project: 'proj-1', entity: 'Worker-Lead', id: 'ent-1'};
function waitingChat(lane: Record<string, unknown> = {}, status = 'waiting_children') {
  return {...makeChat('c', status), activeWorkers: pool, currentSession: makeCurrentSession('c', {
    runState: 'waiting_children', labelCode: 'waiting_colleagues', label: 'Waiting for colleagues',
    reason: 'Waiting for lanes', ...lane,
  })};
}

test('a worker-only wait counts as work without a duplicate colleagues banner', () => {
  const chat = waitingChat();
  const state = laneActivity(chat);
  assert.equal(state.waitKind, 'workers');
  assert.match(state.label, /1\/5/);
  assert.equal(workerAccent(state), true);
  assert.equal(describeStatusBanner(chat, chat.currentSession).hasBanner, false);
  const view = entityView(entity, [chat], []);
  assert.equal(view.working, true);
  const legacy = {...makeChat('c', 'waiting_children'), activeWorkers: pool};
  const idle = {...makeChat('old','idle'), updatedAt: '2026-12-01T22:00:00Z'};
  const selected = entityView(entity, [idle, legacy], []);
  assert.equal(selected.chat?.id, legacy.id);
  assert.equal(selected.working, true);
  assert.equal(workerAccent(selected.activity), true);
  assert.equal(view.activity.activeWorkers, pool);
  assert.equal(view.activeWorkers, pool);
  const other = {activity: {kind: 'waiting', label: 'Other'}};
  assert.equal(projectActivity([other, view]).activeWorkers, pool);
  const fresh = {...chat, currentSession: {...chat.currentSession, observedAt: '2026-12-01T18:00:00Z'}, activeWorkers: null};
  assert.equal(currentChatSnapshots([fresh], chat)[0].activeWorkers, null);
  assert.equal(currentChatSnapshots([chat], fresh)[0].activeWorkers, null);
  const done = {...chat, activeWorkers: null};
  assert.equal(describeStatusBanner(done, done.currentSession).hasBanner, true);
});

test('workers preserve other waits, concurrent audit, owner decisions, Stop and uncertain execution', () => {
  const delegation = {waitingOn: {active: true, completed: 1, total: 2, lanes: []}};
  const audit = {id: 'audit', status: 'running'};
  for (const wait of [{delegation}, {childrenProgress: {completed: 0, total: 2}}, {taskWait: {kind: 'external'}}]) {
    const chat = {...waitingChat(wait), activeAudit: audit};
    const view = entityView(entity, [chat], []);
    assert.ok(view.working);
    assert.equal(view.activity.activeAudit, audit);
    assert.equal(view.activity.activeWorkers, pool);
    assert.notEqual(view.activity.waitKind, 'workers');
    assert.equal(describeStatusBanner(chat, chat.currentSession).hasBanner, true);
  }
  const owner = waitingChat({ownerRequired: true, runState: 'waiting_input', labelCode: 'waiting_you'}, 'waiting_owner');
  const ownerView = entityView(entity, [owner], []);
  assert.equal(projectActivity([entityView(entity, [waitingChat()], []), ownerView]).waitKind, 'owner');
  for (const chat of [owner, waitingChat({paused: true, runState: 'idle', labelCode: 'stopped'}, 'paused_by_owner'),
    waitingChat({runState: 'needs_check', labelCode: 'needs_check'}, 'reconciling')]) {
    const view = entityView(entity, [chat], []);
    assert.equal(workerAccent(laneActivity(chat)), false);
    assert.equal(workerAccent(view.activity), false);
    assert.equal(describeStatusBanner(chat, chat.currentSession).hasBanner, true);
  }
});

test('a late generic waiting observation cannot override a newer Stop, check or decision', () => {
  for (const [status, kind] of [['paused_by_owner', 'paused'], ['uncertain', 'checking'], ['reconciling', 'checking']]) {
    const chat = waitingChat({}, status);
    assert.equal(laneActivity(chat).kind, kind);
    const banner = describeStatusBanner(chat, chat.currentSession);
    assert.equal(banner.hasBanner, true);
    assert.doesNotMatch(banner.pillLabel, /colleagues/i);
  }
  const owner = waitingChat({ownerRequired:true});
  assert.equal(laneActivity(owner).waitKind, 'owner');
  assert.equal(entityView(entity, [owner], []).attention, true);
});
