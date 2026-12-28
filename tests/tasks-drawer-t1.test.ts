import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createElement as h} from 'react';
import {renderToStaticMarkup as render} from 'react-dom/server';
import type {Page} from '@playwright/test';
import {readUserTasks, UserTaskGroups} from '../ui/result-summary.tsx';
import {TaskCard, getTaskStateLabel, taskStates} from '../ui/task-card-compact.tsx';
import {TasksDrawer} from '../ui/tasks-drawer.tsx';

const start = Date.UTC(2026, 2, 7, 9, 5);
const minute = 60000;
const active = {
  id: 'work:goal', workId: 'work', status: 'running' as const, title: 'Review release',
  reason: 'Building the report.', updatedAt: start + minute, createdAt: start, originMessageId: 'message',
};
const deferred = {
  ...active, id: 'work:later', title: 'Follow up', status: 'deferred' as const, reason: 'After approval.',
};
const work = {
  id: active.workId, title: active.title, status: active.status, text: 'Write the release report.',
  updatedAt: active.updatedAt, createdAt: start, originMessageId: active.originMessageId,
  originCreatedAt: new Date(start).toISOString(), originPreview: 'Please review ' + 'release'.repeat(26),
  plan: [
    {status: 'completed', step: 'Historical step'},
    {status: 'completed', step: 'Prepare notes', startedAt: start, completedAt: start + 11 * minute},
    {status: 'in_progress', step: 'Review notes', startedAt: start + 12 * minute},
  ],
  checks: [
    {status: 'passed', text: 'Sources linked'},
    {status: 'failed', text: 'Approval recorded'},
    {status: 'not_run', text: 'Deployment verified'},
  ],
};

function snapshot(loaded = 10, chat = 'lane') {
  const history = Array.from({length: loaded}, (_, i) => ({
    id: 'old-' + i + ':goal', workId: 'old-' + i, title: 'Archive ' + i,
    status: i === 1 || i === 3 ? 'cancelled' as const : 'completed' as const,
    createdAt: start, completedAt: i === 1 ? undefined : start + 15 * minute,
    updatedAt: start + (40 - i) * minute, originMessageId: 'request-' + i,
    reasonCode: i === 2 ? 'owner_task_completed' : i === 3 ? 'owner_task_cancelled' : undefined,
    reason: i === 0 ? 'Task completed.' : i === 1 ? 'Task cancelled.' : 'Verified by owner.',
  }));
  return {
    chat, ready: true, totalCompletedCount: 14, hasMoreCompleted: loaded < 14,
    tasks: [work, ...history.map(item => ({...work, ...item, id: item.workId}))],
    userTasks: {
      version: 1 as const, revision: 'r' + loaded, chatId: chat, activeId: active.id, current: active,
      items: [active, deferred, ...history],
    },
  };
}

test('task projection preserves optional time and origin fields and accepts legacy rows', () => {
  const {userTasks} = snapshot();
  assert.deepEqual(readUserTasks(userTasks, [], 'lane'), userTasks);
  const legacy = {id: 'legacy', workId: 'old', title: 'Legacy', status: 'pending', reason: '', updatedAt: 0};
  const list = {version: 1, revision: 'old', items: [legacy]};
  assert.deepEqual(readUserTasks(list), list);
  for (const invalid of [{createdAt: -1}, {createdAt: 'today'}, {completedAt: Infinity},
    {completedAt: NaN}, {originMessageId: 1}, {originMessageId: ' '}]) {
    assert.equal(readUserTasks({...list, items: [{...legacy, ...invalid}]}), null);
    const step = {...legacy, id: 'sub', ...invalid};
    assert.equal(readUserTasks({...list, items: [{...legacy, steps: [step]}]}), null);
  }
});

test('groups render a single active row, true totals and no collapsed history content', () => {
  const tasks = snapshot().userTasks;
  const html = render(h(UserTaskGroups, {
    tasks, totalCompletedCount: 14, hasMoreCompleted: true, onLoadMoreCompleted: () => assert.fail(),
  }));
  assert.equal(html.split(active.title).length - 1, 1);
  assert.match(html, /Unfinished · 1/);
  assert.match(html, /Completed · 14/);
  assert.match(html, /class="user-task-time">Started /);
  assert.ok(html.includes(active.reason));
  assert.doesNotMatch(html, /user-task-current|Archive 0|tasks-load-|Load more/);
  assert.match(render(h(UserTaskGroups, {tasks})), /Completed · 10/);
  assert.match(render(h(UserTaskGroups, {tasks, hideCurrentBanner: false})), /user-task-current/);
  assert.match(render(h(UserTaskGroups, {tasks: {...tasks, items: []}})), /user-task-current/);
  assert.doesNotMatch(render(h(UserTaskGroups, {tasks, current: false, hideCurrentBanner: false})), /user-task-current/);
});

test('drawer starts on the task list and falls back to the scoped work when the list is unavailable', () => {
  const taskSnapshot = snapshot();
  const props = {scope: {chat: taskSnapshot.chat}, taskSnapshot, taskId: work.id, initialTab: 'files'};
  const html = render(h(TasksDrawer, props));
  assert.match(html, /user-task-select/);
  assert.doesNotMatch(html, /files|tablist|tabpanel|role="tab"|task-card|tasks-back-btn/i);
  const fallback = render(h(TasksDrawer, {...props, taskSnapshot: {...taskSnapshot, userTasks: null}}));
  assert.match(fallback, /class="task-card"/);
  assert.ok(fallback.includes(work.text));
  assert.doesNotMatch(fallback, /tasks-back-btn|user-task-select/);
  const foreign = render(h(TasksDrawer, {...props, scope: {chat: 'other'}}));
  assert.doesNotMatch(foreign, /Review release|Archive|task-card/);
});

test('task card renders origin, real timings and inline checks without automation controls', () => {
  const html = render(h(TaskCard, {task: {...work, limits: {}, limitUsage: {}}}));
  assert.doesNotMatch(html, /automation|loop protection|task-limit|task-usage|task-check-link|task-chat-actions/i);
  assert.match(html, /Origin request/);
  assert.ok(html.includes(work.originCreatedAt));
  assert.ok(html.includes(work.originPreview));
  assert.match(html, /class="task-meta"><small>Started /);
  assert.match(html, /<details class="task-checks"><summary>Checks · 1 \/ 3/);
  assert.equal(html.match(/class="task-plan-time"/g)?.length, 2);
  assert.match(html, /Historical step<\/span>/);
  const terminal = render(h(TaskCard, {task: {...work, status: 'cancelled', completedAt: start + 8 * minute}}));
  assert.match(terminal, /→ .* · 8m/);
  const legacy = render(h(TaskCard, {task: {id: 'old', status: 'completed', updatedAt: start}}));
  assert.match(legacy, /Updated <time/);
  assert.doesNotMatch(legacy, /task-origin-box|task-plan-time|task-checks/);
  assert.equal(getTaskStateLabel('completed'), 'Completed');
  assert.equal(taskStates.completed, 'Completed');
});

async function bundleDrawer() {
  const {build} = await import('vite');
  const root = path.resolve(import.meta.dirname, '..');
  const ui = (file: string) => JSON.stringify(path.join(root, 'ui', file));
  const entry = '\0tasks-drawer-test';
  const harness = `
    import {createElement as h} from 'react';
    import {createRoot} from 'react-dom/client';
    import ${ui('base.css')};
    import ${ui('chat-markdown.css')};
    import ${ui('theme.css')};
    import {TasksDrawer} from ${ui('tasks-drawer.tsx')};
    import {I18nProvider} from ${ui('i18n/index.ts')};
    import {enCore} from ${ui('i18n/locales/en/core.ts')};
    import {ruCore} from ${ui('i18n/locales/ru/core.ts')};
    import {arCore} from ${ui('i18n/locales/ar/core.ts')};
    import {zhCNCore} from ${ui('i18n/locales/zh-CN/core.ts')};

    const catalogs = {en: enCore, ru: ruCore, ar: arCore, 'zh-CN': zhCNCore};
    const root = createRoot(document.getElementById('root'));
    const calls = window.calls = [];
    const state = {locale: 'en', loadingMoreCompleted: false, activeFilterTaskId: ''};
    window.updateDrawer = (patch) => {
      Object.assign(state, patch);
      const {locale, taskSnapshot, loadingMoreCompleted, activeFilterTaskId} = state;
      const initial = {choice: locale, locale, catalog: catalogs[locale], pseudo: false, loadWarning: null};
      root.render(h(I18nProvider, {key: locale, initial}, h(TasksDrawer, {
        scope: {chat: taskSnapshot.chat}, taskSnapshot, taskId: 'work', activeFilterTaskId,
        api: async () => { calls.push(['api']); return {}; },
        onSelectTask: id => calls.push(['select', id]),
        onJumpToTask: (id, origin) => calls.push(['jump', id, origin]),
        onDetailTaskChange: id => calls.push(['detail', id]),
        onFilterTask: id => {
          calls.push(['filter', id]);
          window.updateDrawer({activeFilterTaskId: id});
        },
        loadingMoreCompleted,
        onLoadMoreCompleted: () => {
          calls.push(['load']);
          window.updateDrawer({loadingMoreCompleted: true});
        },
      })));
    };
  `;
  const result = await build({
    root, configFile: false, logLevel: 'silent',
    build: {
      write: false, minify: false, cssCodeSplit: false,
      rolldownOptions: {input: entry, output: {format: 'iife', codeSplitting: false}},
    },
    plugins: [{
      name: 'tasks-drawer-harness',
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

async function assertMobileLayout(page: Page, locale: string) {
  const overflow = await page.locator(
    'html,body,#root,.task-workspace-panel,.result-drawer-body,.user-task,.user-task-select,' +
    '.task-card,.task-card-heading,.task-meta,.task-origin-box,.task-chat-actions,.task-plan,.task-checks-list',
  ).evaluateAll(nodes => nodes.map(el => ({
    element: el.className || el.tagName, overflow: el.scrollWidth - el.clientWidth,
  })).filter(item => item.overflow > 0));
  assert.deepEqual(overflow, [], locale + ' horizontal overflow');
  const smallTargets = await page.locator('.task-workspace-panel :is(button,summary):visible')
    .evaluateAll(nodes => nodes.filter(el => el.getBoundingClientRect().height < 44 || el.getBoundingClientRect().width < 44)
      .map(el => el.className || el.textContent));
  assert.deepEqual(smallTargets, [], locale + ' touch targets');
}

test('Tasks drawer in headless Chrome at 360x715', async ctx => {
  const {chromium} = await import('@playwright/test');
  const executablePath = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    chromium.executablePath(),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  ].find((exe): exe is string => !!exe && fs.existsSync(exe));
  if (!executablePath) return ctx.skip('No Chromium browser installed');

  const {js, css} = await bundleDrawer();
  const browser = await chromium.launch({executablePath, headless: true});
  ctx.after(() => browser.close());

  async function mount(locale = 'en', observer = true) {
    const page = await browser.newPage({viewport: {width: 360, height: 715}, timezoneId: 'UTC'});
    page.setDefaultTimeout(5000);
    await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
    await page.addStyleTag({content: css});
    await page.addScriptTag({content: js});
    await page.evaluate(({locale, observer, taskSnapshot}) => {
      if (!observer) Reflect.deleteProperty(window, 'IntersectionObserver');
      (window as any).updateDrawer({locale, taskSnapshot});
    }, {locale, observer, taskSnapshot: snapshot()});
    await page.locator('html[lang="' + locale + '"] .user-task-history').waitFor();
    return page;
  }
  const calls = (page: Page) => page.evaluate(() => (window as any).calls);

  await ctx.test('scrolling Completed loads one page and keeps real counts, reasons and time windows', async () => {
    const page = await mount();
    const history = page.locator('.user-task-history');
    const heading = history.locator('summary');
    assert.equal(await heading.textContent(), 'Completed · 14');
    assert.equal(await page.locator('[role="tablist"], [role="tab"], .task-card, .user-task-current').count(), 0);
    assert.equal(await page.locator('.tasks-load-more, .tasks-load-sentinel').count(), 0);
    await page.locator('.user-task-deferred > summary').click();
    await page.locator('.deferred .user-task-time').waitFor();
    assert.equal(await page.locator('.deferred .user-task-time').textContent(), 'Started 07/03, 09:05');
    assert.equal(await page.locator('.deferred .user-task-reason').textContent(), deferred.reason);
    await heading.click();
    const button = history.locator('.tasks-load-more');
    await button.waitFor();
    assert.equal(await button.textContent(), 'Load more completed (4 remaining)');
    assert.equal(await history.locator('.tasks-load-sentinel[aria-hidden="true"]').count(), 1);
    const rows = history.locator('.user-task');
    assert.equal(await rows.count(), 10);
    assert.equal(await rows.nth(0).locator('.user-task-time').textContent(), '07/03, 09:05 → 09:20 · 15m');
    assert.equal(await rows.nth(1).locator('.user-task-time').textContent(), 'Started 07/03, 09:05');
    for (let i = 0; i < 4; i++) assert.equal(await rows.nth(i).locator('.user-task-reason').count(), 0);
    assert.equal(await rows.nth(4).locator('.user-task-reason').textContent(), 'Verified by owner.');
    assert.deepEqual(await calls(page), [['detail', '']]);
    await page.locator('.result-drawer-body').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await history.locator('.tasks-load-more:disabled').waitFor();
    assert.equal(await button.textContent(), 'Loading more tasks...');
    assert.deepEqual(await calls(page), [['detail', ''], ['load']]);
    await page.evaluate(taskSnapshot => (window as any).updateDrawer({taskSnapshot, loadingMoreCompleted: false}), snapshot(14));
    await rows.nth(13).waitFor();
    assert.equal(await heading.textContent(), 'Completed · 14');
    assert.equal(await page.locator('.tasks-load-more, .tasks-load-sentinel').count(), 0);
    // T2-10: even if server reports hasMoreCompleted=true due to pinned slice metadata, suppress load-more once all projected items are shown.
    await page.evaluate(taskSnapshot => (window as any).updateDrawer({taskSnapshot, loadingMoreCompleted: false}), {...snapshot(14), hasMoreCompleted: true});
    assert.equal(await page.locator('.tasks-load-more, .tasks-load-sentinel').count(), 0);
    assert.deepEqual(await calls(page), [['detail', ''], ['load']]);
    await page.close();
  });

  await ctx.test('fallback pagination, local detail navigation, explicit chat actions and all checks', async () => {
    const page = await mount('en', false);
    const heading = page.locator('.user-task-history > summary');
    await heading.click();
    await page.getByRole('button', {name: 'Load more completed (4 remaining)'}).click();
    await page.locator('.tasks-load-more:disabled').waitFor();
    assert.deepEqual(await calls(page), [['detail', ''], ['load']]);
    await heading.click();
    await page.locator('.tasks-load-more').waitFor({state: 'detached'});
    assert.equal(await page.locator('.tasks-load-sentinel').count(), 0);
    await heading.click();
    await page.getByRole('button', {name: /Archive 8/}).click();
    const back = page.getByRole('button', {name: 'All tasks'});
    await back.waitFor();
    assert.equal(await page.locator('.result-drawer-body').evaluate(el => el.scrollTop), 0);
    assert.ok(await back.evaluate(el => el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().bottom <= innerHeight));
    assert.equal(await page.locator('.task-card-heading strong').textContent(), 'Archive 8');
    assert.equal(await page.locator('.user-tasks, .task-limits, .task-usage').count(), 0);
    assert.equal(await page.locator('.task-origin-preview[dir=auto]').textContent(), work.originPreview);
    assert.equal(await page.locator('.task-meta small').textContent(), '07/03, 09:05 → 09:20 · 15m');
    assert.deepEqual(await calls(page), [['detail', ''], ['load'], ['detail', 'old-8']]);
    await page.getByRole('button', {name: 'Show in chat'}).click();
    assert.deepEqual(await calls(page), [['detail', ''], ['load'], ['detail', 'old-8'], ['jump', 'old-8', 'request-8']]);
    await page.getByRole('button', {name: 'Only task messages', pressed: false}).click();
    await page.getByRole('button', {name: 'Showing task messages', pressed: true}).click();
    assert.deepEqual(await calls(page), [['detail', ''], ['load'], ['detail', 'old-8'], ['jump', 'old-8', 'request-8'], ['filter', 'old-8'], ['filter', '']]);
    assert.deepEqual(await page.locator('.task-plan-time').allTextContents(), ['09:05 → 09:16 · 11m', 'started 09:17']);
    assert.equal(await page.locator('.task-plan li').first().locator('.task-plan-time').count(), 0);
    const checks = page.locator('.task-checks-list');
    assert.equal(await checks.isVisible(), false);
    await page.getByText('Checks · 1 / 3').click();
    assert.equal(await checks.isVisible(), true);
    assert.deepEqual(await checks.locator('li').allTextContents(), ['✓Sources linked', '✕Approval recorded', '○Deployment verified']);
    await back.click();
    await heading.click();
    await page.getByRole('button', {name: /Archive 8/, pressed: true}).waitFor();
    await page.getByRole('button', {name: /Review release/}).click();
    await back.waitFor();
    await page.evaluate(taskSnapshot => (window as any).updateDrawer({taskSnapshot}), snapshot(10, 'another'));
    await page.locator('.user-tasks').waitFor();
    assert.equal(await page.locator('.task-card,.tasks-back-btn').count(), 0);
    await page.close();
  });

  for (const locale of ['en', 'ru', 'ar', 'zh-CN']) {
    await ctx.test(locale + ' list and detail have zero horizontal overflow and mobile touch targets', async () => {
      const page = await mount(locale);
      const rtl = locale === 'ar';
      assert.equal(await page.locator('html').getAttribute('dir'), rtl ? 'rtl' : 'ltr');
      await page.locator('.user-task-history > summary').click();
      await page.locator('.tasks-load-more').waitFor();
      await assertMobileLayout(page, locale);
      await page.locator('.running .user-task-select').click();
      await page.locator('.task-checks > summary').click();
      await page.locator('.task-checks-list').waitFor();
      await assertMobileLayout(page, locale);
      const transform = await page.locator('.tasks-back-btn .rtl-flip').evaluate(el => getComputedStyle(el).transform);
      assert.equal(transform, rtl ? 'matrix(-1, 0, 0, 1, 0, 0)' : 'none');
      assert.ok((await page.locator('.task-plan-time').first().textContent())?.includes(rtl ? '←' : '→'));
      await page.close();
    });
  }
});
