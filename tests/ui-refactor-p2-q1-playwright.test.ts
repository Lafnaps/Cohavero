import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {Page} from '@playwright/test';
import {build} from 'vite';
import {completedProgressGroups} from '../ui/completed-progress.ts';
import {acceptWorkspaceDetail} from '../ui/attention-state.ts';
import {
  mergeCappedTasksRefresh,
  mergeOlderTaskPageWithBridge,
  readRightPanel,
  reconcileTaskOlderOnLiveUpdate,
  recordLiveTailIntoPendingBridge,
  type PendingOlderTaskBridge,
} from '../ui/chat-reading-helpers.ts';
import {browserStorage} from '../ui/local-store.ts';
import {messageWindowKey, messageWindowRoute} from '../ui/message-window.ts';

const root = path.resolve(import.meta.dirname, '..');

test('messageWindowRoute and messageWindowKey support anchorTaskId and server task filter pagination', () => {
  assert.equal(
    messageWindowRoute('chat-1', {direction: 'around', anchorTaskId: 'task-9'}),
    '/conversations/chat-1?view=chat&window=bounded&direction=around&anchorTaskId=task-9',
  );
  assert.equal(messageWindowKey({direction: 'around', anchorTaskId: 'task-9'}), '');

  assert.equal(
    messageWindowRoute('chat-1', {direction: 'task', taskId: 'task-9'}),
    '/conversations/chat-1?view=chat&window=task&taskId=task-9',
  );
  assert.equal(
    messageWindowKey({direction: 'task', taskId: 'task-9'}),
    JSON.stringify(['task-v1', 'task-9', 0]),
  );

  assert.equal(
    messageWindowRoute('chat-1', {direction: 'task', taskId: 'task-9', before: 42}),
    '/conversations/chat-1?view=chat&window=task&taskId=task-9&before=42',
  );
  assert.equal(
    messageWindowKey({direction: 'task', taskId: 'task-9', before: 42}),
    JSON.stringify(['task-v1', 'task-9', 42]),
  );
});

test('readRightPanel migrates legacy progress right-panel preference to null while keeping results', () => {
  const key = 'aw-pane-panel-migration-chat';
  const prev = browserStorage.getItem(key);
  try {
    browserStorage.setItem(key, JSON.stringify({panel: 'progress', open: true}));
    assert.equal(readRightPanel('panel-migration-chat'), null);

    browserStorage.setItem(key, JSON.stringify({panel: 'results', open: true}));
    assert.equal(readRightPanel('panel-migration-chat'), 'results');

    browserStorage.setItem(key, JSON.stringify({panel: null, open: false}));
    assert.equal(readRightPanel('panel-migration-chat'), null);
  } finally {
    if (prev === null) browserStorage.removeItem(key);
    else browserStorage.setItem(key, prev);
  }
});

test('completedProgressGroups expands and collapses one folded progress group independently', () => {
  const tasks = [
    {id: 't1', status: 'completed', createdAt: 1000, updatedAt: 5000},
    {id: 't2', status: 'completed', createdAt: 6000, updatedAt: 9000},
  ];
  const messages = [
    {id: 'p1', role: 'assistant', status: 'commentary', taskId: 't1', createdAt: new Date(2000).toISOString()},
    {id: 'p2', role: 'assistant', status: 'commentary', taskId: 't1', createdAt: new Date(3000).toISOString()},
    {id: 'p3', role: 'assistant', status: 'commentary', taskId: 't2', createdAt: new Date(7000).toISOString()},
    {id: 'p4', role: 'assistant', status: 'commentary', taskId: 't2', createdAt: new Date(8000).toISOString()},
  ];
  const available = new Set(messages.map(m => m.id));

  const folded = completedProgressGroups(messages, true, tasks, available);
  assert.equal(folded.folds.get('p1'), 2);
  assert.equal(folded.folds.get('p2'), 0);
  assert.equal(folded.folds.get('p3'), 2);
  assert.equal(folded.folds.get('p4'), 0);
  assert.equal(folded.countByHead.get('p1'), 2);
  assert.equal(folded.countByHead.get('p3'), 2);
  assert.equal(folded.headByMember.get('p2'), 'p1');

  const expandedFirst = completedProgressGroups(messages, true, tasks, available, new Set(['p1']));
  assert.equal(expandedFirst.folds.has('p1'), false);
  assert.equal(expandedFirst.folds.has('p2'), false);
  assert.equal(expandedFirst.folds.get('p3'), 2);
  assert.equal(expandedFirst.folds.get('p4'), 0);
  assert.equal(expandedFirst.countByHead.get('p1'), 2);
});

test('ui/main.tsx wires P2, T1, Q1, and menu loop protection without legacy progress sidebar or Files entry', () => {
  const mainSrc = fs.readFileSync(path.join(root, 'ui/main.tsx'), 'utf8');
  assert.doesNotMatch(mainSrc, /\bprogress-toggle\b/);
  assert.doesNotMatch(mainSrc, /\bprogress-panel\b/);
  assert.doesNotMatch(mainSrc, /menuFilesAndResults/);
  assert.doesNotMatch(mainSrc, /<WorkElapsed\b/);
  assert.doesNotMatch(mainSrc, /<PendingDelivery\b/);
  assert.match(mainSrc, /<ActiveRequestBar\b/);
  assert.match(mainSrc, /<ChatEventLogDialog\b/);
  assert.match(mainSrc, /<TaskLimitsDialog\b/);
  assert.match(mainSrc, /\buseProgressFeed\(/);
  assert.match(mainSrc, /\bcompletedProgressGroups\(/);
  assert.match(mainSrc, /\bfolded-progress-expanded\b/);
  assert.match(mainSrc, /\bjumpToTask\(/);
  assert.match(mainSrc, /\bfilterChatByTask\(/);
  assert.match(mainSrc, /\bloadMoreCompletedTasks\(/);
  assert.match(mainSrc, /\bdismissOverlayDrawerAfterNav\(/);
  assert.match(mainSrc, /\bMAX_COMPLETED_LIMIT\s*=\s*1000\b/);
  assert.match(mainSrc, /\bonNavigateTail\s*:/);
  assert.match(mainSrc, /\[detail,\s*taskOlder,\s*progressRows/);
});

test('T1-01: acceptWorkspaceDetail accepts validated cached 304 navigation windows while preserving fresher clock metadata', () => {
  const updatedAt = '2026-07-03T10:00:00.000Z';
  const taskPage = {
    conversation: {id: 'c1', updatedAt, status: 'idle'},
    serverNow: '2026-07-03T10:05:00.000Z',
    execution: {phase: 'idle'},
    messageWindow: JSON.stringify(['task-v1', 'task-1', 0]),
    taskFilterId: 'task-1',
    messages: [{id: 't1-m1', position: 5}],
    clockSample: {serverNow: '2026-07-03T10:05:00.000Z', receivedAt: 2000},
  };
  const cached304Tail = {
    conversation: {id: 'c1', updatedAt, status: 'idle'},
    serverNow: '2026-07-03T10:01:00.000Z',
    execution: {phase: 'idle'},
    messageWindow: JSON.stringify(['bounded-v1', 'tail', 0]),
    messages: [{id: 'tail-m1', position: 1}, {id: 'tail-m2', position: 20}],
  };
  const accepted = acceptWorkspaceDetail(taskPage, cached304Tail, 3000, {navigation: true});
  assert.equal(accepted.messageWindow, cached304Tail.messageWindow);
  assert.deepEqual(accepted.messages.map((m: {id: string}) => m.id), ['tail-m1', 'tail-m2']);
  assert.equal(accepted.serverNow, '2026-07-03T10:05:00.000Z');
  assert.equal(accepted.clockSample.receivedAt, 2000);
});

test('T1-02: reconcileTaskOlderOnLiveUpdate preserves displaced left-edge messages and attachments across live tail deltas', () => {
  const prevOlder = {
    chat: 'c1',
    taskId: 't1',
    messages: [{id: 'm1', position: 1}, {id: 'm2', position: 2}],
    attachments: {a1: {id: 'a1', name: 'old.txt'}},
    oldestCursor: 1,
    hasMore: false,
  };
  const prevDetail = {
    conversation: {id: 'c1'},
    taskFilterId: 't1',
    messages: [
      {id: 'm3', position: 3, attachments: ['a3']},
      {id: 'm4', position: 4, attachments: ['a4']},
      {id: 'm5', position: 5},
    ],
    attachments: {a3: {id: 'a3', name: 'evicted-1.txt'}, a4: {id: 'a4', name: 'evicted-2.txt'}},
    hasMore: true,
  };
  const nextDetail1 = {
    conversation: {id: 'c1'},
    taskFilterId: 't1',
    messages: [{id: 'm4', position: 4, attachments: ['a4']}, {id: 'm5', position: 5}, {id: 'm6', position: 6}],
    attachments: {a4: {id: 'a4', name: 'evicted-2.txt'}},
    hasMore: true,
  };
  const afterDelta1 = reconcileTaskOlderOnLiveUpdate(prevDetail, nextDetail1, prevOlder);
  assert.ok(afterDelta1);
  assert.deepEqual(afterDelta1.messages.map(m => m.id), ['m1', 'm2', 'm3']);
  assert.ok(afterDelta1.attachments.a3);

  const nextDetail2 = {
    conversation: {id: 'c1'},
    taskFilterId: 't1',
    messages: [{id: 'm5', position: 5}, {id: 'm6', position: 6}, {id: 'm7', position: 7}],
    attachments: {},
    hasMore: true,
  };
  const afterDelta2 = reconcileTaskOlderOnLiveUpdate(nextDetail1, nextDetail2, afterDelta1);
  assert.ok(afterDelta2);
  assert.deepEqual(afterDelta2.messages.map(m => m.id), ['m1', 'm2', 'm3', 'm4']);
  assert.ok(afterDelta2.attachments.a4);

  // Zero-overlap burst (>1 full window jumped) drops stale older range instead of hiding a gap.
  const burstDetail = {
    conversation: {id: 'c1'},
    taskFilterId: 't1',
    messages: [{id: 'm500', position: 500}],
    attachments: {},
    hasMore: true,
  };
  assert.equal(reconcileTaskOlderOnLiveUpdate(nextDetail2, burstDetail, afterDelta2), null);
});

test('T2-02: live tail deltas during the first older-page GET are bridged without losing evicted messages or attachments', () => {
  const bridge: PendingOlderTaskBridge = {
    chat: 'c1',
    taskId: 't1',
    epoch: 1,
    evicted: new Map(),
    attachments: {},
    broken: false,
  };
  const tail0 = {
    conversation: {id: 'c1'},
    taskFilterId: 't1',
    messages: [
      {id: 'm121', position: 121, attachments: ['att-121']},
      {id: 'm122', position: 122, attachments: ['att-122']},
      {id: 'm123', position: 123},
    ],
    attachments: {
      'att-121': {id: 'att-121', name: 'first.log'},
      'att-122': {id: 'att-122', name: 'second.log'},
    },
    hasMore: true,
  };
  const tail1 = {
    conversation: {id: 'c1'},
    taskFilterId: 't1',
    messages: [
      {id: 'm122', position: 122, attachments: ['att-122']},
      {id: 'm123', position: 123},
      {id: 'm124', position: 124},
    ],
    attachments: {'att-122': {id: 'att-122', name: 'second.log'}},
    hasMore: true,
  };
  const tail2 = {
    conversation: {id: 'c1'},
    taskFilterId: 't1',
    messages: [{id: 'm123', position: 123}, {id: 'm124', position: 124}, {id: 'm125', position: 125}],
    attachments: {},
    hasMore: true,
  };
  assert.equal(recordLiveTailIntoPendingBridge(tail0, tail1, bridge), false);
  assert.equal(recordLiveTailIntoPendingBridge(tail1, tail2, bridge), false);
  const olderPage = {
    messages: [{id: 'm119', position: 119}, {id: 'm120', position: 120}],
    attachments: {'att-119': {id: 'att-119', name: 'older.log'}},
    oldestCursor: 119,
    hasMore: false,
  };
  const merged = mergeOlderTaskPageWithBridge('c1', 't1', olderPage, null, bridge, tail2);
  assert.deepEqual(merged.messages.map((m) => m.id), ['m119', 'm120', 'm121', 'm122']);
  assert.ok(merged.attachments['att-121']);
  assert.ok(merged.attachments['att-122']);
  assert.equal(merged.hasMore, false);

  // Zero-overlap burst marks bridge broken so stale older page is never committed.
  const burst = {
    conversation: {id: 'c1'},
    taskFilterId: 't1',
    messages: [{id: 'm900', position: 900}],
    attachments: {},
    hasMore: true,
  };
  assert.equal(recordLiveTailIntoPendingBridge(tail2, burst, bridge), true);
  assert.equal(bridge.broken, true);
});

test('T2-08: acceptWorkspaceDetail retains previous clockSample when serverNow is unchanged on cached 304 reads', () => {
  const updatedAt = '2026-07-03T10:00:00.000Z';
  const prev = {
    conversation: {id: 'c1', updatedAt, status: 'running'},
    serverNow: '2026-07-03T10:05:00.000Z',
    execution: null,
    messageWindow: JSON.stringify(['bounded-v1', 'tail', 0]),
    messages: [{id: 'm1', position: 1}],
    clockSample: {serverNow: '2026-07-03T10:05:00.000Z', receivedAt: 1234},
  };
  const repeated304 = {
    conversation: {id: 'c1', updatedAt, status: 'running'},
    serverNow: '2026-07-03T10:05:00.000Z',
    execution: null,
    messageWindow: JSON.stringify(['bounded-v1', 'tail', 0]),
    messages: [{id: 'm1', position: 1}],
  };
  const accepted = acceptWorkspaceDetail(prev, repeated304, 9999);
  assert.equal(accepted.clockSample.receivedAt, 1234);
});

test('T2-11: mergeCappedTasksRefresh preserves both history and unsatisfied deferred rows of retained older works', () => {
  const oldState = {
    chat: 'c1',
    tasks: [
      {id: 'w-recent', status: 'completed', updatedAt: 200},
      {id: 'w-old-1005', status: 'completed', updatedAt: 100},
    ],
    userTasks: {
      version: 1,
      revision: 'old',
      items: [
        {id: 'w-recent', workId: 'w-recent', title: 'Recent', status: 'completed', section: 'history', updatedAt: 200},
        {id: 'w-old-1005:g1', workId: 'w-old-1005', title: 'Old done', status: 'completed', section: 'history', updatedAt: 100},
        {id: 'w-old-1005:d1', workId: 'w-old-1005', title: 'Old deferred', status: 'deferred', section: 'deferred', updatedAt: 100},
      ],
    },
  };
  const freshData = {
    tasks: [{id: 'w-recent', status: 'completed', updatedAt: 250}],
    totalCompletedCount: 1050,
  };
  const freshProjection = {
    version: 1,
    revision: 'new',
    items: [{id: 'w-recent', workId: 'w-recent', title: 'Recent updated', status: 'completed', section: 'history', updatedAt: 250}],
  };
  const merged = mergeCappedTasksRefresh('c1', oldState, freshData, freshProjection);
  assert.deepEqual(
    merged.userTasks.items.map((i: {id: string}) => i.id),
    ['w-recent', 'w-old-1005:g1', 'w-old-1005:d1'],
  );
  assert.equal(merged.userTasksFresh, true);
  assert.equal(merged.hasMoreCompleted, true);
});

async function bundlePanelsHarness() {
  const entry = path.join(root, 'ui/__p2-q1-harness.tsx');
  const ui = (file: string) => JSON.stringify(path.join(root, 'ui', file));
  const harness = `
    import React, {createElement as h} from 'react';
    import {createRoot} from 'react-dom/client';
    import ${ui('base.css')};
    import ${ui('theme.css')};
    import {ActiveRequestBar} from ${ui('active-request-bar.tsx')};
    import {TaskLimitsDialog} from ${ui('task-limits-dialog.tsx')};
    import {ChatEventLogDialog} from ${ui('chat-event-log-dialog.tsx')};
    import {COMPOSER_RESIZED_EVENT, mountVisibleViewport} from ${ui('viewport.ts')};
    import {I18nProvider} from ${ui('i18n/index.ts')};
    import {enCore} from ${ui('i18n/locales/en/core.ts')};
    import {ruCore} from ${ui('i18n/locales/ru/core.ts')};
    import {arCore} from ${ui('i18n/locales/ar/core.ts')};
    import {zhCNCore} from ${ui('i18n/locales/zh-CN/core.ts')};

    const catalogs = {en: enCore, ru: ruCore, ar: arCore, 'zh-CN': zhCNCore};
    const root = createRoot(document.getElementById('root'));
    const calls = window.calls = [];
    window.viewportTools = {mountVisibleViewport, COMPOSER_RESIZED_EVENT};
    window.mountScenario = (opts) => {
      const {locale, mode, idle = false, queued = true} = opts;
      const initial = {choice: locale, locale, catalog: catalogs[locale], pseudo: false, loadWarning: null};
      const now = Date.parse('2026-07-03T10:12:00.000Z');
      const chat = {
        id: 'chat-demo',
        title: 'Demo lane',
        status: idle ? 'ready' : 'running',
        engine: 'codex',
        updatedAt: new Date(now).toISOString(),
      };
      const pendingSnapshot = (idle || !queued)
        ? {conversationId: 'chat-demo', complete: true, items: []}
        : {
            conversationId: 'chat-demo',
            complete: true,
            items: [
              {
                id: 'q-owner-1',
                role: 'user',
                isOwnerMessage: true,
                text: 'After current task, run full release checks.',
                deliveryState: 'queued',
                deliveryMode: 'after_step',
                createdAt: '2026-07-03T10:08:00.000Z',
              },
              {
                id: 'q-sys-1',
                role: 'user',
                isOwnerMessage: false,
                sender: 'Reviewer',
                workId: 'w-child-1',
                purpose: 'workspace_work',
                text: 'Helper follow-up verification note.',
                deliveryState: 'queued',
                deliveryMode: 'after_step',
                createdAt: '2026-07-03T10:09:00.000Z',
              },
            ],
          };
      const task = {
        id: 'task-active',
        title: 'Refactor Tasks and Progress panels',
        status: 'running',
        updatedAt: now,
        depth: 1,
        limits: {
          maxDepth: 8,
          maxOpenTasks: 32,
          maxCreatedPerMinute: 32,
          maxNoProgress: 3,
          maxFailures: 4,
          maxDispatches: 0,
          maxStages: 200,
        },
        limitUsage: {
          depth: 1,
          openTasks: 2,
          createdLastMinute: 1,
          repeated: 0,
          failures: 3,
          dispatches: 12,
          stages: 4,
        },
      };
      const entries = [
        {
          id: 'ev-commentary',
          kind: 'commentary',
          role: 'assistant',
          createdAt: '2026-07-03T10:01:00.000Z',
          text: 'Inspecting files and running unit checks.',
        },
        {
          id: 'ev-error',
          kind: 'error',
          role: 'system',
          createdAt: '2026-07-03T10:02:00.000Z',
          title: 'Adapter retry',
          text: 'Temporary stream disconnect recovered.',
        },
        {
          id: 'ev-notice',
          kind: 'notice',
          role: 'system',
          createdAt: '2026-07-03T10:03:00.000Z',
          text: 'Session checkpoint verified.',
        },
      ];

      let node = null;
      if (mode === 'requestBar') {
        node = h('div', {className: 'composer-aux-stack'},
          h(ActiveRequestBar, {
            chat,
            phase: 'ready',
            serverNow: now,
            execution: idle ? null : {phase: 'running', startedAt: now - 95_000},
            activeOwnerRequest: idle
              ? null
              : {
                  messageId: 'msg-owner-active',
                  text: 'Implement T1, P2, Q1 and move loop protection to menu.',
                  startedAt: '2026-07-03T10:00:00.000Z',
                },
            onJumpToMessage: (mid) => calls.push(['jump', mid]),
            pendingSnapshot,
            post: async (url, value) => { calls.push(['post', url, value]); return {}; },
          }),
        );
      } else if (mode === 'desktopShell') {
        node = h('div', {className: 'workspace', style: {position: 'fixed', inset: 0, display: 'flex'}},
          h('main', {style: {flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0}},
            h('div', {className: 'workspace-stage', style: {flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0}},
              h('div', {className: 'conversation-column', style: {flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0}},
                h('div', {className: 'messages', style: {flex: 1, minHeight: 0, overflowY: 'auto'}},
                  h('div', {className: 'message-inner'}, h('p', null, 'Stable message body')),
                ),
                h('div', {className: 'composer-aux-stack'},
                  h(ActiveRequestBar, {
                    chat,
                    phase: 'ready',
                    serverNow: now,
                    execution: {phase: 'running', startedAt: now - 95_000},
                    activeOwnerRequest: {
                      messageId: 'msg-owner-active',
                      text: 'Check desktop Firefox chat stability and chevron alignment.',
                      startedAt: '2026-07-03T10:00:00.000Z',
                    },
                    onJumpToMessage: (mid) => calls.push(['jump', mid]),
                    pendingSnapshot,
                  }),
                ),
                h('footer', {style: {flex: '0 0 auto', padding: '10px 12px'}},
                  h('textarea', {className: 'composer-probe-input', rows: 1, defaultValue: ''}),
                ),
              ),
            ),
          ),
        );
      } else if (mode === 'limits') {
        const revalApi = opts.revalidateInactive
          ? async () => ({
              active: 'other-active-task',
              tasks: [{...task, status: 'completed'}],
            })
          : undefined;
        node = h(TaskLimitsDialog, {
          chatId: 'chat-demo',
          activeTaskId: opts.activeTaskId !== undefined ? opts.activeTaskId : task.id,
          task,
          api: revalApi,
          post: opts.fail409
            ? async () => { throw Object.assign(new Error('Task is no longer active'), {status: 409, code: 'TASK_LIMITS_NOT_ACTIVE'}); }
            : async (url, value) => { calls.push(['post', url, value]); return {}; },
          onSaved: () => calls.push(['saved']),
          onClose: () => calls.push(['close']),
        });
      } else if (mode === 'stickyFilter') {
        const longItems = Array.from({length: 40}, (_, i) =>
          h('article', {key: 'm-' + i, style: {height: '60px', borderBottom: '1px solid #333'}}, 'Task message ' + i),
        );
        node = h('div', {className: 'messages', style: {height: '500px', overflowY: 'auto'}},
          h('div', {className: 'message-inner'},
            h('div', {className: 'task-filter-notice', role: 'status', tabIndex: -1},
              h('span', null, 'Showing conversation for task: Demo task'),
              h('button', {type: 'button'}, 'Show full conversation'),
            ),
            ...longItems,
          ),
        );
      } else if (mode === 'eventLog') {
        node = h(ChatEventLogDialog, {
          chatId: 'chat-demo',
          entries,
          ready: true,
          busy: false,
          cursor: null,
          error: '',
          warning: '',
          loadEarlier: () => calls.push(['earlier']),
          refresh: () => calls.push(['refresh']),
          onClose: () => calls.push(['close']),
        });
      }
      root.render(h(I18nProvider, {key: locale + ':' + mode + ':' + idle + ':' + queued + ':' + Boolean(opts.fail409), initial}, node));
    };
  `;
  const result = await build({
    root,
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      cssCodeSplit: false,
      rolldownOptions: {input: entry, output: {format: 'iife', codeSplitting: false}},
    },
    plugins: [{
      name: 'p2-q1-harness',
      resolveId(id) { return id === entry ? id : null; },
      load(id) { return id === entry ? harness : null; },
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const js = bundle.output.find(file => file.type === 'chunk');
  const css = bundle.output.find(file => file.type === 'asset' && file.fileName.endsWith('.css'));
  assert.ok(js && css?.type === 'asset');
  return {js: js.code, css: String(css.source)};
}

async function assertNoOverflow(page: Page, selector: string, label: string) {
  const issues = await page.locator(selector).evaluateAll(nodes =>
    nodes
      .map(el => ({
        tag: el.tagName,
        cls: el.className || '',
        overflow: Math.round(el.scrollWidth - el.clientWidth),
      }))
      .filter(item => item.overflow > 1),
  );
  assert.deepEqual(issues, [], label + ' horizontal overflow');
}

test('P2 EventLog, Q1 ActiveRequestBar, and TaskLimitsDialog pass Playwright Chrome checks across 4 locales and 360px', async ctx => {
  const {chromium} = await import('@playwright/test');
  const executablePath = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    chromium.executablePath(),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  ].find((exe): exe is string => !!exe && fs.existsSync(exe));
  if (!executablePath) return ctx.skip('No Chromium browser installed');

  const {js, css} = await bundlePanelsHarness();
  const browser = await chromium.launch({executablePath, headless: true});
  ctx.after(() => browser.close());

  async function openPage(width: number, height: number) {
    const page = await browser.newPage({viewport: {width, height}, timezoneId: 'UTC'});
    page.setDefaultTimeout(5000);
    await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
    await page.addStyleTag({content: css});
    await page.addScriptTag({content: js});
    return page;
  }

  for (const viewport of [{width: 1440, height: 900, tag: 'desktop'}, {width: 360, height: 715, tag: '360px'}]) {
    for (const locale of ['en', 'ru', 'ar', 'zh-CN'] as const) {
      await ctx.test(`${viewport.tag} ${locale}: ActiveRequestBar, TaskLimitsDialog table, and ChatEventLogDialog`, async () => {
        const rtl = locale === 'ar';
        const page = await openPage(viewport.width, viewport.height);

        // 1. Q1 ActiveRequestBar: idle renders nothing
        await page.evaluate((loc) => (window as any).mountScenario({locale: loc, mode: 'requestBar', idle: true}), locale);
        await page.locator(`html[lang="${locale}"]`).waitFor();
        assert.equal(await page.locator('.active-request-bar').count(), 0);

        // 2a. Q1 ActiveRequestBar (clock-only, no queue): SVG chevron centered in both collapsed & expanded states
        await page.evaluate((loc) => (window as any).mountScenario({locale: loc, mode: 'requestBar', idle: false, queued: false}), locale);
        await page.locator('.active-request-bar').waitFor();
        assert.equal(await page.locator('html').getAttribute('dir'), rtl ? 'rtl' : 'ltr');
        const measureChevron = async (btnSelector: string) =>
          page.evaluate((sel) => {
            const bar = document.querySelector<HTMLElement>('.active-request-bar');
            const row = document.querySelector<HTMLElement>('.request-bar-row');
            const btn = document.querySelector<HTMLElement>(sel);
            const svg = btn?.querySelector<SVGSVGElement>('svg.request-bar-chevron');
            if (!bar || !row || !btn || !svg) return null;
            const br = btn.getBoundingClientRect();
            const sr = svg.getBoundingClientRect();
            const barRect = bar.getBoundingClientRect();
            const rowRect = row.getBoundingClientRect();
            return {
              text: bar.textContent || '',
              expanded: btn.getAttribute('aria-expanded'),
              barHeight: barRect.height,
              rowHeight: rowRect.height,
              svgW: sr.width,
              svgH: sr.height,
              centerOffset: (sr.top + sr.height / 2) - (br.top + br.height / 2),
              transform: getComputedStyle(svg).transform,
            };
          }, btnSelector);

        const clockCollapsed = await measureChevron('.request-bar-clock');
        assert.ok(clockCollapsed, `${viewport.tag} ${locale} clock chevron missing`);
        assert.doesNotMatch(clockCollapsed.text, /[\u2303\u2304]/);
        assert.equal(clockCollapsed.expanded, 'false');
        assert.ok(Math.abs(clockCollapsed.centerOffset) <= 1.0, `${viewport.tag} ${locale} clock chevron off-center collapsed: ${clockCollapsed.centerOffset}`);
        assert.ok(Math.abs(clockCollapsed.barHeight - Math.round(clockCollapsed.barHeight)) < 0.01, `${viewport.tag} ${locale} non-integer collapsed bar height: ${clockCollapsed.barHeight}`);
        assert.ok(Math.abs(clockCollapsed.rowHeight - Math.round(clockCollapsed.rowHeight)) < 0.01, `${viewport.tag} ${locale} non-integer row height: ${clockCollapsed.rowHeight}`);

        await page.locator('.request-bar-clock').click();
        await page.locator('.request-bar-tray:not([hidden])').waitFor();
        await page.waitForTimeout(220);
        const clockExpanded = await measureChevron('.request-bar-clock');
        assert.ok(clockExpanded);
        assert.equal(clockExpanded.expanded, 'true');
        assert.notEqual(clockExpanded.transform, 'none', 'expanded chevron must rotate 180deg');
        assert.ok(Math.abs(clockExpanded.centerOffset) <= 1.0, `${viewport.tag} ${locale} clock chevron off-center expanded: ${clockExpanded.centerOffset}`);
        assert.ok(
          Math.abs(clockExpanded.centerOffset - clockCollapsed.centerOffset) <= 0.5,
          `${viewport.tag} ${locale} clock chevron vertical shift on toggle: ${clockCollapsed.centerOffset} -> ${clockExpanded.centerOffset}`,
        );
        assert.ok(Math.abs(clockExpanded.barHeight - Math.round(clockExpanded.barHeight)) < 0.01, `${viewport.tag} ${locale} non-integer expanded bar height: ${clockExpanded.barHeight}`);

        // 2b. Q1 ActiveRequestBar: running + queued owner & system items (chevron inside queue toggle)
        await page.evaluate((loc) => (window as any).mountScenario({locale: loc, mode: 'requestBar', idle: false, queued: true}), locale);
        await page.locator('.active-request-bar').waitFor();
        const toggleCollapsed = await measureChevron('.request-bar-toggle');
        assert.ok(toggleCollapsed, `${viewport.tag} ${locale} queue toggle chevron missing`);
        assert.doesNotMatch(toggleCollapsed.text, /[\u2303\u2304]/);
        assert.ok(Math.abs(toggleCollapsed.centerOffset) <= 1.0, `${viewport.tag} ${locale} toggle chevron off-center collapsed: ${toggleCollapsed.centerOffset}`);
        await page.locator('.request-bar-preview').click();
        await page.locator('.request-bar-toggle').click();
        await page.locator('.request-bar-tray:not([hidden])').waitFor();
        await page.waitForTimeout(220);
        const toggleExpanded = await measureChevron('.request-bar-toggle');
        assert.ok(toggleExpanded);
        assert.ok(Math.abs(toggleExpanded.centerOffset) <= 1.0, `${viewport.tag} ${locale} toggle chevron off-center expanded: ${toggleExpanded.centerOffset}`);
        assert.equal(await page.locator('.request-queue[data-queue="owner"] li').count(), 1);
        assert.equal(await page.locator('.request-queue[data-queue="system"] li').count(), 1);
        await assertNoOverflow(
          page,
          'html,body,#root,.active-request-bar,.request-bar-row,.request-bar-tray,.request-queue',
          `${viewport.tag} ${locale} ActiveRequestBar`,
        );

        // 3. Automation TaskLimitsDialog: structured 3-column table with zero glued columns
        await page.evaluate((loc) => (window as any).mountScenario({locale: loc, mode: 'limits'}), locale);
        const limitsDialog = page.locator('dialog.task-limits-dialog[open]');
        await limitsDialog.waitFor();
        assert.equal(await limitsDialog.locator('tbody tr').count(), 7);
        assert.equal(await limitsDialog.locator('thead th').count(), 3);
        const colRects = await limitsDialog.locator('tbody tr').first().locator('th, td').evaluateAll(cells =>
          cells.map(c => {
            const r = c.getBoundingClientRect();
            return {left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width)};
          }),
        );
        assert.equal(colRects.length, 3);
        assert.ok(colRects.every(c => c.width >= 20), `${viewport.tag} ${locale} limits columns must have visible width`);
        if (rtl) {
          assert.ok(colRects[0].left >= colRects[1].right - 2, 'RTL column 0 should sit to the right of column 1');
          assert.ok(colRects[1].left >= colRects[2].right - 2, 'RTL column 1 should sit to the right of column 2');
        } else {
          assert.ok(colRects[0].right <= colRects[1].left + 2, 'LTR column 0 should sit to the left of column 1');
          assert.ok(colRects[1].right <= colRects[2].left + 2, 'LTR column 1 should sit to the left of column 2');
        }
        await assertNoOverflow(
          page,
          'html,body,dialog.task-limits-dialog,.limits-body',
          `${viewport.tag} ${locale} TaskLimitsDialog`,
        );
        if (viewport.tag === 'desktop' && locale === 'en') {
          await limitsDialog.getByRole('button', {name: 'Edit'}).click();
          const depthInput = limitsDialog.locator('tr[data-limit="maxDepth"] input[type="number"]');
          await depthInput.fill('10');
          await limitsDialog.getByRole('button', {name: 'Save limits'}).click();
          const savedCalls = await page.evaluate(() => (window as any).calls);
          assert.ok(savedCalls.some((c: any[]) => c[0] === 'jump' && c[1] === 'msg-owner-active'));
          assert.ok(savedCalls.some((c: any[]) => c[0] === 'post' && c[2]?.limits?.maxDepth === 10));
          assert.ok(savedCalls.some((c: any[]) => c[0] === 'saved'));

          // LIMITS2-01: 409 conflict invalidates editing and keeps dialog read-only after revalidation.
          await page.evaluate(() => (window as any).mountScenario({
            locale: 'en',
            mode: 'limits',
            fail409: true,
            revalidateInactive: true,
          }));
          await limitsDialog.waitFor();
          await limitsDialog.getByRole('button', {name: 'Edit'}).click();
          await limitsDialog.getByRole('button', {name: 'Save limits'}).click();
          await limitsDialog.locator('[role="alert"]').waitFor();
          assert.equal(await limitsDialog.getByRole('button', {name: 'Edit'}).count(), 0);
        }

        // 3b. T2-06: Sticky task-filter-notice stays inside visible viewport even when scrolled to bottom at 360px.
        if (viewport.tag === '360px' && locale === 'en') {
          await page.evaluate(() => (window as any).mountScenario({locale: 'en', mode: 'stickyFilter'}));
          const notice = page.locator('.task-filter-notice');
          await notice.waitFor();
          await page.locator('.messages').evaluate(el => { el.scrollTop = el.scrollHeight; });
          const rect = await notice.evaluate(el => {
            const r = el.getBoundingClientRect();
            return {top: r.top, bottom: r.bottom, vh: window.innerHeight};
          });
          assert.ok(rect.top >= 0 && rect.bottom <= rect.vh, 'sticky task-filter-notice must remain in visible viewport');
        }

        // 4. P2 ChatEventLogDialog: default technical filter hides commentary, All steps shows all
        await page.evaluate((loc) => (window as any).mountScenario({locale: loc, mode: 'eventLog'}), locale);
        const logDialog = page.locator('dialog.chat-event-log-dialog[open]');
        await logDialog.waitFor();
        assert.equal(await logDialog.locator('.event-log-filters button').nth(0).getAttribute('aria-pressed'), 'true');
        assert.equal(await logDialog.locator('.event-log-entry').count(), 2);
        await logDialog.locator('.event-log-filters button').nth(1).click();
        assert.equal(await logDialog.locator('.event-log-filters button').nth(1).getAttribute('aria-pressed'), 'true');
        assert.equal(await logDialog.locator('.event-log-entry').count(), 3);
        await assertNoOverflow(
          page,
          'html,body,dialog.chat-event-log-dialog,.event-log-shell,.event-log-content',
          `${viewport.tag} ${locale} ChatEventLogDialog`,
        );

        await page.close();
      });
    }
  }

  await ctx.test('Desktop Windows Firefox UA at 125% DPI produces zero chat paddingBottom jitter across focus and tray events', async () => {
    const context = await browser.newContext({
      viewport: {width: 1600, height: 900},
      deviceScaleFactor: 1.25,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:148.0) Gecko/20100101 Firefox/148.0',
      timezoneId: 'UTC',
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
      await page.addStyleTag({content: css});
      await page.addScriptTag({content: js});
      await page.evaluate(() => (window as any).mountScenario({locale: 'en', mode: 'desktopShell', idle: false, queued: false}));
      await page.locator('.active-request-bar').waitFor();

      const stats = await page.evaluate(async () => {
        const {mountVisibleViewport, COMPOSER_RESIZED_EVENT} = (window as any).viewportTools;
        const unmount = mountVisibleViewport({userAgent: navigator.userAgent});
        const targets = Array.from(
          document.querySelectorAll<HTMLElement>('.workspace, .workspace > main, main > .workspace-stage, .conversation-column'),
        );
        let styleMutations = 0;
        const mo = new MutationObserver(() => {
          styleMutations += 1;
        });
        for (const el of targets) {
          mo.observe(el, {attributes: true, attributeFilter: ['style']});
        }
        const msg = document.querySelector<HTMLElement>('.messages')!;
        const initialBottom = msg.getBoundingClientRect().bottom;
        let maxShift = 0;

        const textarea = document.querySelector<HTMLTextAreaElement>('.composer-probe-input')!;
        textarea.focus();
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event(COMPOSER_RESIZED_EVENT));
        textarea.blur();
        textarea.focus();
        const deadline = performance.now() + 900;
        while (performance.now() < deadline) {
          await new Promise((r) => requestAnimationFrame(r));
          const shift = Math.abs(msg.getBoundingClientRect().bottom - initialBottom);
          if (shift > maxShift) maxShift = shift;
        }

        mo.disconnect();
        unmount();
        return {styleMutations, maxShift, targetCount: targets.length};
      });

      assert.equal(stats.targetCount, 4);
      assert.equal(stats.styleMutations, 0, 'Desktop Firefox must incur 0 inline style mutations on shell wrappers');
      assert.equal(stats.maxShift, 0, 'Messages bottom edge must not shift on Desktop Firefox focus/resize');
    } finally {
      await context.close();
    }
  });
});
