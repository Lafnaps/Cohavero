import test from 'node:test';
import assert from 'node:assert/strict';
import {describeEntitySessionActions, describeEntitySessionSource} from './project-session-copy.ts';
import {buildChatTimeline, pickDefaultSplitChat, readRightPanel} from './chat-reading-helpers.ts';
import {isUncertainAnswerError} from './chat-question.tsx';
import {browserStorage} from './local-store.ts';

test('Wave 3: project session copy accurately reflects activeRun, not_sampled, and disabled transfer', () => {
  const fmt = (e: string) => (e === 'codex' ? 'Codex' : e);

  // 1. Active RUN
  assert.match(
    describeEntitySessionSource(
      {activeRun: {engine: 'codex', profile: '.codex-1'}, source: 'active_run'},
      fmt,
    ),
    /^Open in Terminal: Codex · \.codex-1\. Current history selected\.$/,
  );

  // 2. Saved history with processObservation = not_sampled (must NOT claim no RUN found!)
  const notSampledSource = describeEntitySessionSource(
    {activeRun: null, currentSession: {processObservation: 'not_sampled', capabilities: {transfer: {allowed: false}}}},
    fmt,
  );
  assert.match(notSampledSource, /Saved history/);
  assert.doesNotMatch(notSampledSource, /No open RUN detected on this server/);

  // 3. Disabled transfer action (must NOT promise transfer or release-chat!)
  const closedAction = describeEntitySessionActions({
    currentSession: {
      processObservation: 'not_sampled',
      capabilities: {transfer: {allowed: false, reason: 'Transfer has been retired from web mode.'}},
    },
  });
  assert.match(closedAction, /Handoff from an external RUN is unavailable/);
  assert.match(closedAction, /Transfer has been retired from web mode\./);
  assert.doesNotMatch(closedAction, /release the chat/i);
  assert.doesNotMatch(closedAction, /Handoff runs as a separate confirmed action/);

  // 4. Discovery error & loading states (never promise closed transfer!)
  assert.match(describeEntitySessionSource({discoveryError: 'offline'}, fmt), /Current session is unconfirmed/);
  assert.match(describeEntitySessionSource(null, fmt), /Checking session state/);

  // 4b. Delayed/503 snapshot with known fallbackCurrentSession (not_sampled / transfer.allowed=false)
  const pendingWithFallback = describeEntitySessionActions(null, {
    processObservation: 'not_sampled',
    capabilities: {transfer: {allowed: false}},
  });
  assert.match(pendingWithFallback, /Handoff from an external RUN is unavailable/);
  assert.doesNotMatch(pendingWithFallback, /Handoff runs as a separate confirmed action/);
  assert.doesNotMatch(pendingWithFallback, /release the chat/i);

  // 4c. Delayed/503 snapshot with NO known session at all -> neutral checking copy, never promises transfer
  const pendingUnknown = describeEntitySessionActions(null, null);
  assert.match(pendingUnknown, /Available actions will appear once session state is checked/);
  assert.doesNotMatch(pendingUnknown, /Handoff runs as a separate confirmed action/);
  assert.doesNotMatch(pendingUnknown, /release the chat/i);

  // 5. Legacy sampled session without activeRun and with transfer allowed
  assert.equal(
    describeEntitySessionSource({activeRun: null, currentSession: {processObservation: 'sampled'}}, fmt),
    'Saved history. No open RUN detected on this server.',
  );
  assert.match(
    describeEntitySessionActions({currentSession: {processObservation: 'sampled', capabilities: {transfer: {allowed: true}}}}),
    /Handoff runs as a separate confirmed action/,
  );
});

test('Wave 3: buildChatTimeline merges progress and messages, clamps bounds, filters by task, and sorts', () => {
  const detail = {
    hasMore: true,
    hasNewer: true,
    messages: [
      {id: 'm2', createdAt: '2026-11-24T10:02:00.000Z', position: 2, role: 'user', text: 'Hi', taskId: 't1'},
      {id: 'm3', createdAt: '2026-11-24T10:05:00.000Z', position: 3, role: 'assistant', text: 'Done', taskId: 't1'},
    ],
  };
  const progressRows = [
    {id: 'p-before', createdAt: '2026-11-24T10:00:00.000Z', text: 'too early', taskId: 't1'},
    {id: 'p-in', createdAt: '2026-11-24T10:03:00.000Z', text: 'in window', taskId: 't1'},
    {id: 'p-other-task', createdAt: '2026-11-24T10:04:00.000Z', text: 'other task', taskId: 't2'},
    {id: 'p-after', createdAt: '2026-11-24T10:09:00.000Z', text: 'too late', taskId: 't1'},
  ];

  const full = buildChatTimeline(progressRows, detail, '');
  assert.deepEqual(
    full.map((x) => x.id),
    ['m2', 'p-in', 'p-other-task', 'm3'],
  );

  const filtered = buildChatTimeline(progressRows, detail, 't1');
  assert.deepEqual(
    filtered.map((x) => x.id),
    ['m2', 'p-in', 'm3'],
  );
});

test('Wave 3: readRightPanel, pickDefaultSplitChat, and isUncertainAnswerError preserve contracts', () => {
  const originalGet = browserStorage.getItem.bind(browserStorage);
  const store = new Map<string, string>();
  (browserStorage as any).getItem = (k: string) => store.get(k) ?? null;
  try {
    store.set('aw-pane-chat1', JSON.stringify({panel: 'results'}));
    assert.equal(readRightPanel('chat1'), 'results');
    assert.equal(readRightPanel(''), null);

    store.set('aw-recent-views', JSON.stringify([{chat: 'c2'}, {chat: 'c1'}]));
    assert.equal(
      pickDefaultSplitChat('c1', [{id: 'c1'}, {id: 'c2'}, {id: 'c3'}], [{id: 'c1'}, {id: 'c2'}, {id: 'c3'}]),
      'c2',
    );
  } finally {
    (browserStorage as any).getItem = originalGet;
  }

  assert.equal(isUncertainAnswerError({code: 'ANSWER_DELIVERY_UNKNOWN'}), true);
  assert.equal(isUncertainAnswerError({status: 503}), true);
  assert.equal(isUncertainAnswerError({message: 'action outcome is unknown'}), true);
  assert.equal(isUncertainAnswerError({status: 400, message: 'Bad request'}), false);
});
