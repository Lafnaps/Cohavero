import test from 'node:test';
import assert from 'node:assert/strict';
import React, {act, createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {renderToStaticMarkup as render} from 'react-dom/server';
import {taskLimits, type TaskLimits} from '../src/task-limits.ts';
import {ActiveRequestBar, partitionPendingItems} from '../ui/active-request-bar.tsx';
import {ChatEventLogDialog, isTechnicalEventEntry} from '../ui/chat-event-log-dialog.tsx';
import {ExecutionClock} from '../ui/execution-clock.ts';
import {createTranslator, getFormatter, I18nProvider} from '../ui/i18n/index.ts';
import {enCore} from '../ui/i18n/locales/en/core.ts';
import {arCore} from '../ui/i18n/locales/ar/core.ts';
import {enPanels} from '../ui/i18n/locales/en/panels.ts';
import {ruPanels} from '../ui/i18n/locales/ru/panels.ts';
import {arPanels} from '../ui/i18n/locales/ar/panels.ts';
import {zhCNPanels} from '../ui/i18n/locales/zh-CN/panels.ts';
import {TaskLimitsDialog} from '../ui/task-limits-dialog.tsx';
import {formatCompactDuration, formatPlanStepTiming, formatTaskTimeWindow} from '../ui/task-time.ts';
import {useProgressFeed, type ProgressFeedState} from '../ui/use-progress-feed.ts';

const fmt = getFormatter('en');
const {t} = createTranslator('en', enCore);
const options = {fmt, t};
const noop = () => {};
const minute = 60000;
const start = new Date(2026, 2, 7, 9, 5).getTime();

test('compact durations round down to whole minutes and omit zero units', () => {
  const format = (ms: number) => formatCompactDuration(ms, t, fmt);
  assert.equal(format(0), '<1m');
  assert.equal(format(minute - 1), '<1m');
  assert.equal(format(8 * minute + 900), '8m');
  assert.equal(format(60 * minute), '1h');
  assert.equal(format(125 * minute), '2h 5m');
  assert.equal(format(48 * 60 * minute), '48h');
  assert.equal(format(NaN), '');
  assert.equal(format(-1), '');
});

test('task windows use local days, a single stamp for one minute and no invented endpoints', () => {
  const terminal = {...options, terminal: true};
  assert.equal(formatTaskTimeWindow(start, start + 75 * minute, terminal), '07/03, 09:05 → 10:20 · 1h 15m');
  assert.equal(formatTaskTimeWindow(start, start + 42000, terminal), '07/03, 09:05');
  const late = new Date(2026, 11, 31, 23, 58).getTime();
  assert.equal(formatTaskTimeWindow(late, late + 3 * minute, terminal), '31/12 23:58 → 01/01 00:01 · 3m');
  assert.equal(formatTaskTimeWindow(start, undefined, options), 'Started 07/03, 09:05');
  assert.equal(formatTaskTimeWindow(start, start + minute, {...options, terminal: false}), 'Started 07/03, 09:05');
  assert.equal(formatTaskTimeWindow(undefined, start, terminal), '');
  assert.equal(formatTaskTimeWindow(start, undefined, terminal), '');
  assert.equal(formatTaskTimeWindow(undefined, undefined, options), '');
  assert.equal(formatTaskTimeWindow(NaN, start, terminal), '');
  assert.equal(formatTaskTimeWindow(start, start - minute, terminal), '');
});

test('step timing keeps legacy steps empty and uses only available timestamps', () => {
  const completed = {status: 'completed', startedAt: start};
  assert.equal(formatPlanStepTiming({}, options), '');
  assert.equal(formatPlanStepTiming({status: 'in_progress'}, options), '');
  assert.equal(formatPlanStepTiming({status: 'completed'}, options), '');
  assert.equal(formatPlanStepTiming({status: 'in_progress', startedAt: start}, options), 'started 09:05');
  assert.equal(formatPlanStepTiming({...completed, completedAt: start + 11 * minute}, options), '09:05 → 09:16 · 11m');
  assert.equal(formatPlanStepTiming({...completed, completedAt: start + 55000}, options), '09:05');
  assert.equal(formatPlanStepTiming({status: 'completed', completedAt: start}, options), '09:05');
  assert.equal(formatPlanStepTiming({...completed, completedAt: NaN}, options), '');
});

test('Arabic time ranges use isolated Western digits with a leftward arrow', () => {
  const arabic = {fmt: getFormatter('ar'), t: createTranslator('ar', arCore).t, dir: 'rtl' as const};
  const text = formatTaskTimeWindow(start, start + 3 * minute, {...arabic, terminal: true});
  assert.equal(text, '\u206607/03, 09:05\u2069 ← \u206609:08\u2069 · ' + arabic.t('taskTime.minutesOnly', {minutes: 3}));
  assert.match(formatPlanStepTiming({status: 'completed', startedAt: start, completedAt: start + minute}, arabic), /←/);
});

const queued = {deliveryState: 'queued', deliveryMode: 'after_step', createdAt: '2026-03-07T10:00:00Z'};
const first = {...queued, id: 'm1', role: 'user', text: 'First owner message'};
const second = {...queued, id: 'm2', role: 'user', isOwnerMessage: true, sender: 'owner', text: 'Second owner message'};
const system = {...queued, id: 'sys', role: 'system', text: 'System follow-up'};
const work = {...queued, id: 'work', role: 'user', text: 'Assignment from colleague',
  workId: 'w1', purpose: 'workspace_work', canCancelWork: true};
const items = [first, system, second, work];
const pendingSnapshot = {conversationId: 'chat', complete: true, items};
const chat = {id: 'chat', nativeId: 'session', status: 'running'};
const serverNow = '2026-03-07T12:05:10.000Z';
const clock = new ExecutionClock({serverNow, receivedAt: 0}, () => 0);
const execution = {
  version: 1, conversationId: chat.id, nativeSessionId: chat.nativeId, inputId: 'input', turnId: 'turn',
  phase: 'running', startStatus: 'known', precision: 'milliseconds', startSource: 'native_task_started_event',
  startedAt: '2026-03-07T12:04:00.000Z',
};
const activeOwnerRequest = {messageId: 'm0', text: 'Review the task', startedAt: '2026-03-07T10:00:00.000Z'};
const active = {chat, clock, serverNow, phase: 'ready', execution, activeOwnerRequest, onJumpToMessage: noop};
const idle = {...chat, status: 'idle'};

test('owner flag and bare user messages are partitioned in queue order', () => {
  const other = [{role: 'user', sender: 'sender'}, {role: 'user', workId: 'work'}, {role: 'user', purpose: 'note'}, {role: 'assistant'}];
  assert.deepEqual(partitionPendingItems([...items, ...other]), {owner: [first, second], system: [system, work, ...other]});
  assert.deepEqual(partitionPendingItems([]), {owner: [], system: []});
  assert.deepEqual(items.map(item => item.id), ['m1', 'sys', 'm2', 'work']);
});

test('idle bar occupies no space and never accepts a partial or foreign snapshot', () => {
  for (const snapshot of [undefined, {...pendingSnapshot, items: []}, {...pendingSnapshot, complete: false},
    {...pendingSnapshot, conversationId: 'elsewhere'}, {...pendingSnapshot, items: [{id: 'bad'}]}]) {
    assert.equal(render(h(ActiveRequestBar, {chat: idle, pendingSnapshot: snapshot, activeOwnerRequest})), '');
  }
  const queuedOnly = render(h(ActiveRequestBar, {chat: idle, pendingSnapshot}));
  assert.match(queuedOnly, /Queue: 4/);
  assert.doesNotMatch(queuedOnly, /Working|Review the task/);
});

test('running bar shows the total, keeps the current turn in the title and separates pending groups', () => {
  const html = render(h(ActiveRequestBar, {...active, pendingSnapshot, post: async () => ({})}));
  assert.match(html, /data-work-clock="running" title="Total time on request: 2:05:10 · Current turn: 01:10"/);
  assert.match(html, /<time dir="ltr">2:05:10<\/time>/);
  assert.match(html, /Jump to active request in chat"[^>]*>Review the task/);
  assert.match(html, /Queue: 4/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /Currently working on.*Review the task.*2:05:10.*01:10.*Show in chat/);
  const owners = html.split('data-queue="owner"')[1].split('data-queue="system"')[0];
  assert.match(owners, /Your queued messages \(2\).*#1.*After step.*First owner message.*#2.*Second owner message/);
  assert.doesNotMatch(owners, /System follow-up|Assignment from colleague/);
  assert.match(html, /data-queue="system".*Pending system and colleague items \(2\).*System follow-up.*Assignment from colleague/);
  assert.equal(html.split(t('pendingDeliv.cancelWorkTitle')).length - 1, 1);
});

test('bar falls back to the proven turn clock, guards cancellation and handles attachment-only requests', () => {
  const html = render(h(ActiveRequestBar, {...active, activeOwnerRequest: {messageId: 'm0', text: ''},
    pendingSnapshot: {...pendingSnapshot, items: [{...work, deliveryState: 'sending'}]}, post: async () => ({})}));
  assert.match(html, /<time dir="ltr">01:10<\/time>/);
  assert.match(html, /Attachment/);
  assert.doesNotMatch(html, /Cancel this queued/);
  assert.doesNotMatch(render(h(ActiveRequestBar, {...active, phase: 'paused'})), /2:05:10|01:10/);
});

test('ActiveRequestBar uses centered inline SVG chevrons without raw Unicode arrow glyphs', () => {
  const noQueueHtml = render(h(ActiveRequestBar, {
    ...active,
    pendingSnapshot: {conversationId: 'chat', complete: true, items: []},
  }));
  assert.doesNotMatch(noQueueHtml, /[\u2303\u2304]/);
  assert.equal(noQueueHtml.match(/class="request-bar-chevron"/g)?.length, 1);
  assert.match(noQueueHtml, /<button[^>]*class="request-bar-clock"[^>]*>[\s\S]*?<svg class="request-bar-chevron"[^>]*viewBox="0 0 24 24"[^>]*><path d="m6 9 6 6 6-6"><\/path><\/svg><\/button>/);

  const withQueueHtml = render(h(ActiveRequestBar, {...active, pendingSnapshot}));
  assert.doesNotMatch(withQueueHtml, /[\u2303\u2304]/);
  assert.equal(withQueueHtml.match(/class="request-bar-chevron"/g)?.length, 1);
  assert.match(withQueueHtml, /<button[^>]*class="request-bar-toggle"[^>]*><span>Queue: 4<\/span><svg class="request-bar-chevron"[^>]*viewBox="0 0 24 24"[^>]*><path d="m6 9 6 6 6-6"><\/path><\/svg><\/button>/);
});

const task = {
  id: 'task', title: 'Release checklist', status: 'running',
  limits: taskLimits({maxDispatches: 0, maxFailures: 10}),
  limitUsage: {openTasks: 5, createdLastMinute: 4, repeated: 0, failures: 9, dispatches: 23, stages: 17},
};
const dialog = {chatId: chat.id, onClose: noop, post: async () => ({})};

test('loop protection renders all seven limits with mapped counters, missing depth and unlimited dispatches', () => {
  const html = render(h(TaskLimitsDialog, {...dialog, activeTaskId: task.id, task}));
  assert.match(html, /role="dialog" aria-modal="true"/);
  assert.match(html, /<table>.*>Limit<.*>Used<.*>Max</);
  assert.equal(html.match(/<tr data-limit=/g)?.length, 7);
  const expected: Record<keyof TaskLimits, string> = {
    maxDepth: '-', maxOpenTasks: '5', maxCreatedPerMinute: '4', maxNoProgress: '0',
    maxFailures: '9', maxDispatches: '23', maxStages: '17',
  };
  for (const key of Object.keys(expected) as (keyof TaskLimits)[]) {
    const row = html.split(`data-limit="${key}"`)[1].split('</tr>')[0];
    assert.ok(row.includes(t(`taskCard.limitName.${key}`)));
    assert.ok(row.includes(t(`taskCard.limitHelp.${key}`)));
    assert.match(row, new RegExp(`<td[^>]*>${expected[key]}<`));
    assert.ok(row.includes(`<output>${task.limits[key] || 'Unlimited'}</output>`));
  }
  assert.match(html, /Near limit/);
  assert.match(html, /Edit limits/);
});

test('limits handle no task, fetching, completed and cancelled states without exposing an editor', () => {
  const none = render(h(TaskLimitsDialog, {...dialog, task: null}));
  assert.match(none, /No active task in this chat/);
  assert.doesNotMatch(none, /<table|Edit limits/);
  const loading = render(h(TaskLimitsDialog, {...dialog, task: {id: task.id}, api: async () => ({})}));
  assert.match(loading, /Loading/);
  assert.doesNotMatch(loading, /<input|Edit limits/);
  for (const status of ['completed', 'cancelled']) {
    const html = render(h(TaskLimitsDialog, {...dialog, task: {...task, status}}));
    assert.match(html, /This task is finished. Limits are read-only/);
    assert.equal(html.match(/<output>/g)?.length, 7);
    assert.doesNotMatch(html, /Edit limits|Save limits|<input/);
  }
});

const entries = [
  {id: 'plain', role: 'assistant', kind: 'commentary', text: 'Hidden commentary'},
  {id: 'err', kind: 'error', text: 'Logged error'},
  {id: 'notice', kind: 'notice', text: 'Logged notice'},
  {id: 'sys', role: 'system', text: 'System action'},
  {id: 'origin', originCode: 'owner_continuation', text: 'Marked origin'},
  {id: 'localized', i18n: {key: 'progress.RUN_CONFLICT', params: {}}, text: 'Untranslated fallback'},
];

test('technical events include errors, notices, system, origin and server-localized rows', () => {
  assert.deepEqual(entries.map(isTechnicalEventEntry), [false, true, true, true, true, true]);
  assert.equal(isTechnicalEventEntry({kind: 'helper_result', originCode: '', i18n: null}), false);
});

test('event log starts filtered, localizes technical rows, offers older pages and a request filter', () => {
  const html = render(h(ChatEventLogDialog, {...dialog, entries, cursor: 'older', loadEarlier: noop,
    context: {tasks: [{id: 'turn', title: 'Selected request'}]}}));
  assert.match(html, /role="dialog" aria-modal="true"/);
  assert.match(html, /aria-pressed="true">Events &amp; errors/);
  assert.match(html, /aria-pressed="false">All steps/);
  assert.doesNotMatch(html, /Hidden commentary|Untranslated fallback/);
  for (const text of ['Logged error', 'Logged notice', 'System action', 'Marked origin', 'An open RUN session',
    'Selected request', 'Show earlier progress', 'Hide archived error']) assert.ok(html.includes(text), text);
  assert.equal(html.match(/data-progress-id=/g)?.length, 5);
  const empty = render(h(ChatEventLogDialog, {...dialog, entries: [entries[0]]}));
  assert.match(empty, /No system events or errors recorded yet/);
  assert.doesNotMatch(empty, /Show earlier progress|Hidden commentary/);
});

test('only archived errors in the selected chat are hidden and can be restored', () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const localStorage = {
    getItem: (key: string) => key === 'aw-progress-errors-chat' ? JSON.stringify(['err', 'sys']) : null,
  };
  Object.assign(globalThis, {window: {localStorage}});
  try {
    const html = render(h(ChatEventLogDialog, {...dialog, entries}));
    assert.doesNotMatch(html, /Logged error/);
    assert.match(html, /System action/);
    assert.match(html, /Show again/);
    const other = render(h(ChatEventLogDialog, {...dialog, chatId: 'other', entries}));
    assert.match(other, /Logged error/);
    assert.doesNotMatch(other, /Show again/);
  } finally {
    if (prior) Object.defineProperty(globalThis, 'window', prior);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('the progress hook can seed the modal without a sidebar or a request during SSR', () => {
  let calls = 0;
  function Feed() {
    const feed = useProgressFeed({chatId: chat.id, live: true, api: async () => {calls++;}});
    assert.deepEqual(feed.entries, []);
    assert.equal(feed.cursor, null);
    assert.equal(feed.busy, false);
    return h(ChatEventLogDialog, {...dialog, ...feed});
  }
  const html = render(h(Feed));
  assert.match(html, /Loading progress/);
  assert.doesNotMatch(html, /chat-progress|progress-panel/);
  assert.equal(calls, 0);
});

test('headless feed consumes prefetch, recovers invalid cursors, and fences late responses across chats', async () => {
  // The host never receives DOM children. React only needs event targets for this hook.
  const doc = Object.assign(new EventTarget(), {visibilityState: 'visible', nodeType: 9});
  const win = Object.assign(new EventTarget(), {
    document: doc, HTMLIFrameElement: class {}, setInterval, clearInterval, setTimeout, clearTimeout,
  });
  Object.assign(doc, {defaultView: win});
  const host = Object.assign(new EventTarget(), {
    nodeType: 1, tagName: 'DIV', nodeName: 'DIV', ownerDocument: doc, namespaceURI: 'http://www.w3.org/1999/xhtml',
  });
  const globals = {window: win, document: doc, IS_REACT_ACT_ENVIRONMENT: true};
  const prior = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const calls: string[] = [];
  let resolveStale!: (data: unknown) => void;
  const stale = new Promise(resolve => {resolveStale = resolve;});
  const api = async (url: string) => {
    calls.push(url);
    if (url.endsWith('?cursor=old%2B%3F')) throw {code: 'INVALID_PROGRESS_CURSOR'};
    if (url.endsWith('?cursor=slow')) return stale;
    if (url.includes('/next/')) return {entries: [{id: 'next'}]};
    return {entries: [{id: 'fresh'}], cursor: 'slow', source: 'events'};
  };
  const initialPage = {
    chatId: 'first', cancel: noop,
    result: Promise.resolve({data: {entries: [{id: 'prefetched'}], source: 'db', cursor: 'old+?'}}),
  };
  let state: ProgressFeedState;
  const published: string[][] = [];
  function Feed({chatId}: {chatId: string}) {
    state = useProgressFeed({chatId, api, initialPage, onEntries: rows => published.push(rows.map(row => row.id))});
    return null;
  }
  Object.assign(globalThis, globals);
  try {
    const root = createRoot(host as unknown as HTMLElement);
    try {
      await act(async () => root.render(h(Feed, {chatId: 'first'})));
      assert.deepEqual(calls, []);
      assert.deepEqual(published.at(-1), ['prefetched']);
      await act(async () => state.loadEarlier());
      assert.deepEqual(calls, ['/conversations/first/progress?cursor=old%2B%3F', '/conversations/first/progress']);
      assert.deepEqual(published.at(-1), ['fresh']);
      assert.equal(state!.error, '');
      await act(async () => state.loadEarlier());
      assert.equal(state!.busy, true);
      doc.visibilityState = 'hidden';
      await act(async () => root.render(h(Feed, {chatId: 'next'})));
      assert.deepEqual(published.at(-1), []);
      assert.equal(calls.length, 3);
      doc.visibilityState = 'visible';
      await act(async () => {doc.dispatchEvent(new Event('visibilitychange'));});
      assert.equal(calls.at(-1), '/conversations/next/progress');
      await act(async () => resolveStale({entries: [{id: 'late'}]}));
      assert.deepEqual(published.at(-1), ['next']);
      assert.equal(state!.busy, false);
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    for (const [key, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('Arabic SSR sets RTL on all three surfaces and preserves LTR clocks', () => {
  const html = render(h(I18nProvider, {
    initial: {locale: 'ar', choice: 'ar', catalog: arCore, pseudo: false, loadWarning: null},
  }, h(React.Fragment, null, h(ActiveRequestBar, {...active, pendingSnapshot}),
    h(TaskLimitsDialog, {...dialog, task}), h(ChatEventLogDialog, {...dialog, entries}))));
  assert.equal(html.match(/dir="rtl"/g)?.length, 3);
  assert.ok(html.includes(arPanels['eventLog.title']));
  assert.ok(html.includes(arPanels['taskLimitsDialog.title']));
  assert.ok(html.includes(arPanels['requestBar.workingLabel']));
  assert.match(html, /<time dir="ltr">2:05:10<\/time>/);
});

test('all four panel catalogs agree on Wave 1 keys, placeholders and punctuation', () => {
  const keys = Object.keys(enPanels).filter(key =>
    /^(taskTime|requestBar|eventLog|taskLimitsDialog)\./.test(key) ||
    /^tasksDrawer\.(backToList|loadMoreCompleted|loadingMore)$/.test(key) ||
    /^taskCard\.(originHeading|jumpToChat|filterTaskMessages|showingTaskOnly|checksHeading|noChecks)$/.test(key),
  ) as (keyof typeof enPanels)[];
  assert.equal(keys.length, 44);
  const placeholders = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort();
  for (const catalog of [enPanels, ruPanels, arPanels, zhCNPanels]) {
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(enPanels).sort());
    for (const key of keys) {
      const value = catalog[key];
      assert.ok(value.trim(), key);
      assert.doesNotMatch(value, /[\u2013\u2014]/u, key);
      if (catalog !== ruPanels) assert.doesNotMatch(value, /\p{Script=Cyrillic}/u, key);
      assert.deepEqual(placeholders(value), placeholders(enPanels[key]), key);
    }
  }
});

test('P2-01: stale prefetched progress head schedules one catch-up GET when initial detail is newer on idle chat', async () => {
  const doc = Object.assign(new EventTarget(), {visibilityState: 'visible', nodeType: 9});
  const win = Object.assign(new EventTarget(), {
    document: doc, HTMLIFrameElement: class {}, setInterval, clearInterval, setTimeout, clearTimeout,
  });
  Object.assign(doc, {defaultView: win});
  const host = Object.assign(new EventTarget(), {
    nodeType: 1, tagName: 'DIV', nodeName: 'DIV', ownerDocument: doc, namespaceURI: 'http://www.w3.org/1999/xhtml',
  });
  const globals = {window: win, document: doc, IS_REACT_ACT_ENVIRONMENT: true};
  const prior = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const calls: string[] = [];
  const api = async (url: string) => {
    calls.push(url);
    return {
      entries: [{id: 'ev-1'}, {id: 'ev-2'}],
      source: 'events',
      progressVersion: {messages: 10, events: 2},
    };
  };
  const initialPage = {
    chatId: 'idle-chat',
    cancel: noop,
    result: Promise.resolve({
      data: {
        entries: [{id: 'ev-1'}],
        source: 'events',
        progressVersion: {messages: 5, events: 1},
      },
    }),
  };
  const published: string[][] = [];
  const newerInitialDetail = {
    conversation: {id: 'idle-chat', engine: 'codex', profile: '.codex', nativeId: 'n1'},
    progressVersion: {messages: 10, events: 2},
  };
  function Feed() {
    useProgressFeed({
      chatId: 'idle-chat',
      api,
      revision: newerInitialDetail,
      initialPage,
      live: false,
      visible: false,
      onEntries: rows => published.push(rows.map(row => row.id)),
    });
    return null;
  }
  Object.assign(globalThis, globals);
  try {
    const root = createRoot(host as unknown as HTMLElement);
    try {
      await act(async () => root.render(h(Feed)));
      await act(async () => { await new Promise(r => setTimeout(r, 30)); });
      assert.deepEqual(calls, ['/conversations/idle-chat/progress']);
      assert.deepEqual(published.at(-1), ['ev-1', 'ev-2']);
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    for (const [key, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('LIMITS-01, LIMITS-02 and LIMITS2-01: unconfirmed or inactive task is read-only and maxDepth uses descendant usage', () => {
  const unconfirmedHtml = render(h(TaskLimitsDialog, {
    ...dialog,
    task: {...task, depth: 0, limitUsage: {...task.limitUsage, depth: 3}},
    post: async () => ({}),
  }));
  assert.doesNotMatch(unconfirmedHtml, /Edit limits/);

  const explicitNullHtml = render(h(TaskLimitsDialog, {
    ...dialog,
    activeTaskId: null,
    task: {...task, depth: 0, limitUsage: {...task.limitUsage, depth: 3}},
    post: async () => ({}),
  }));
  assert.doesNotMatch(explicitNullHtml, /Edit limits/);

  const inactiveHtml = render(h(TaskLimitsDialog, {
    ...dialog,
    activeTaskId: 'other-active-task',
    task: {...task, depth: 0, limitUsage: {...task.limitUsage, depth: 3}},
    post: async () => ({}),
  }));
  assert.doesNotMatch(inactiveHtml, /Edit limits/);
  assert.match(inactiveHtml, /data-limit="maxDepth"[\s\S]*?<td[^>]*>3<\/td>/);

  const untrackedDepthHtml = render(h(TaskLimitsDialog, {
    ...dialog,
    activeTaskId: task.id,
    task: {...task, depth: 0, limitUsage: {...task.limitUsage, depth: undefined}},
    post: async () => ({}),
  }));
  assert.match(untrackedDepthHtml, /data-limit="maxDepth"[\s\S]*?<td[^>]*>-<\/td>/);
});

test('P2-02: facts-only progressVersion advance triggers catch-up GET on idle chat while staying compatible with 2-counter payloads', async () => {
  const doc = Object.assign(new EventTarget(), {visibilityState: 'visible', nodeType: 9});
  const win = Object.assign(new EventTarget(), {
    document: doc, HTMLIFrameElement: class {}, setInterval, clearInterval, setTimeout, clearTimeout,
  });
  Object.assign(doc, {defaultView: win});
  const host = Object.assign(new EventTarget(), {
    nodeType: 1, tagName: 'DIV', nodeName: 'DIV', ownerDocument: doc, namespaceURI: 'http://www.w3.org/1999/xhtml',
  });
  const globals = {window: win, document: doc, IS_REACT_ACT_ENVIRONMENT: true};
  const prior = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const calls: string[] = [];
  const api = async (url: string) => {
    calls.push(url);
    return {
      entries: [{id: 'ev-1'}, {id: 'ev-fact'}],
      source: 'events',
      progressVersion: {messages: 10, events: 2, facts: 2},
    };
  };
  const initialPage = {
    chatId: 'facts-chat',
    cancel: noop,
    result: Promise.resolve({
      data: {
        entries: [{id: 'ev-1'}],
        source: 'events',
        progressVersion: {messages: 10, events: 2, facts: 1},
      },
    }),
  };
  const published: string[][] = [];
  const detailWithNewerFacts = {
    conversation: {id: 'facts-chat', engine: 'codex', profile: '.codex', nativeId: 'n1'},
    progressVersion: {messages: 10, events: 2, facts: 2},
  };
  function Feed() {
    useProgressFeed({
      chatId: 'facts-chat',
      api,
      revision: detailWithNewerFacts,
      initialPage,
      live: false,
      visible: false,
      onEntries: rows => published.push(rows.map(row => row.id)),
    });
    return null;
  }
  Object.assign(globalThis, globals);
  try {
    const root = createRoot(host as unknown as HTMLElement);
    try {
      await act(async () => root.render(h(Feed)));
      await act(async () => { await new Promise(r => setTimeout(r, 30)); });
      assert.deepEqual(calls, ['/conversations/facts-chat/progress']);
      assert.deepEqual(published.at(-1), ['ev-1', 'ev-fact']);
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    for (const [key, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
