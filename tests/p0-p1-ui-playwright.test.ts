import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {createElement as h, type ReactElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {Page} from '@playwright/test';
import type {StoredTaskCheckReport} from '../src/checks-v1';
import type {PitfallInboxRecord, PitfallStatus} from '../src/pitfalls-inbox';
import type {ActiveWorkerBatch, WorkerBatchCardSummary, WorkerCardItemSummary} from '../src/worker-pool-schema';
import {BatchList} from '../ui/active-workers-monitor.tsx';
import {
  createTranslator, defaultCatalogLoader, getFormatter, I18nProvider, SUPPORTED_LOCALES,
  type CoreCatalog, type MessageEntryAny, type SupportedLocale,
} from '../ui/i18n/index.ts';
import {PitfallsInboxModal, PitfallsInboxPagination} from '../ui/pitfalls-inbox-modal.tsx';
import {TaskCard} from '../ui/task-card-compact.tsx';
import {WorkerBatchCard} from '../ui/worker-pool-card.tsx';

const date = '2026-03-14T09:30:00Z';
const sha = 'abcd1234'.repeat(5);
const revision = {requestedRef: 'release', resolvedSha: sha, actualSha: sha, verified: true};
const checksSummary = {passed: 2, total: 3, warned: 1, failed: 0, skipped: 0, revisionVerified: true, schemaError: null};
const config = {
  role: 'code' as const, wslDistro: 'Linux', checkWhitespace: true, timeoutSeconds: 900,
  idleTimeoutSeconds: 90, toolIdleTimeoutSeconds: 180, envKeys: ['BUILD_MODE', 'CACHE_MODE'],
  env: {BUILD_MODE: 'hidden-setting'},
};
const worker: WorkerCardItemSummary = {
  workerId: 'build', label: 'Build', workspace: 'read_only', status: 'completed', engine: 'codex',
  profile: 'default', model: 'small', branch: 'release', commitSha: sha, changedFilesCount: 1,
  scopeViolationsCount: 0, verifyOk: true, summary: 'Ready', errorMessage: null, transcriptAttachmentId: null,
  startedAt: date, finishedAt: date, role: 'code', revision, whitespaceOk: true, checksSummary, resolvedConfig: config,
};
function uncheckedWorker(status: WorkerCardItemSummary['status']): WorkerCardItemSummary {
  const live = status === 'running' || status === 'stopping' || status === 'queued';
  return {
    ...worker, workerId: status, label: status, role: 'arch', status, finishedAt: live ? null : date,
    revision: {...revision, actualSha: null, verified: false}, verifyOk: null, whitespaceOk: null,
    checksSummary: null, resolvedConfig: null, summary: '',
  };
}
const workers: WorkerCardItemSummary[] = [
  worker,
  {...worker, workerId: 'audit', label: 'Review', role: 'audit', status: 'failed', whitespaceOk: false,
    revision: {...revision, actualSha: 'ef'.repeat(20), verified: false}, checksSummary: {...checksSummary, revisionVerified: false}},
  uncheckedWorker('queued'),
  {...uncheckedWorker('running'), resolvedConfig: {...config, wslDistro: 'Linux'.repeat(16)}, whitespaceOk: true,
    checksSummary: {...checksSummary, passed: 3, warned: 0}},
  uncheckedWorker('stopping'),
  uncheckedWorker('cancelled'),
  uncheckedWorker('timeout'),
  {...uncheckedWorker('failed'), revision: {...revision, verified: false}},
];
const counts = {total: workers.length, completed: 1, failed: 3, running: 2, queued: 1, cancelled: 1};
const card: WorkerBatchCardSummary = {
  version: 1, batchId: 'batch', wakeOn: 'all', status: 'running', workers, ...counts, createdAt: date, finishedAt: null,
};
const batch: ActiveWorkerBatch = {
  batchId: 'batch', cardMessageId: null, conversationId: 'chat', chatTitle: 'Review', projectId: 'a',
  projectName: 'Alpha', entity: '', status: 'running', wakeOn: 'all', createdAt: date, counts,
  workers: workers.map(w => ({...w, effort: 'high', wslDistro: w.resolvedConfig?.wslDistro ?? null, createdAt: date})),
};
const report: StoredTaskCheckReport = {
  id: 'report', conversationId: 'chat', projectId: 'a', taskId: 'task', workerId: 'build', batchId: 'batch',
  checkId: 'build.output', baseSha: null, headSha: sha, expectedHeadSha: sha, revisionVerified: true, status: 'pass',
  durationMs: 1250, summary: 'Measured output', generatedAt: date, createdAt: date,
  metrics: [
    {name: 'Size', value: 12.25, baseline: 13, delta: -0.75, unit: 'MB', status: 'pass'},
    {name: 'Pending', value: null, baseline: null, status: 'info'},
    {name: 'items_'.repeat(10), value: 0, delta: 0, status: 'warn'},
  ],
  artifactRefs: [{label: 'Report', path: 'reports/' + 'build'.repeat(12) + '.json'}],
};
const task = {
  id: 'task', title: 'Build', text: 'Measure output', status: 'completed',
  checks: [{status: 'passed', text: 'Prepared'}, {status: 'failed', text: 'Signed'}],
  checkReports: [report, {...report, id: 'second', checkId: 'other', revisionVerified: false,
    status: 'warn', summary: '', durationMs: 96, metrics: [], artifactRefs: []}],
};
const truncatedTask = {
  ...task, id: 'truncated', checks: [],
  checkReports: Array.from({length: 50}, (_, i) => ({
    ...report, id: `report-${i}`, taskId: 'truncated', verifyOk: true, metrics: [], artifactRefs: [],
  })),
  checkReportsMeta: {total: 56, passed: 55, shown: 50, truncated: true},
};
const hostFailures = [
  {revisionVerified: false, verifyOk: true, key: 'checksV1.revisionMismatch', tone: 'warn'},
  {revisionVerified: true, verifyOk: false, key: 'checksV1.verifyCommandFailed', tone: 'fail'},
] as const;
const rejectedTasks = hostFailures.map(({revisionVerified, verifyOk, key}) => ({
  ...task, id: key, checks: [], checkReports: [{...report, revisionVerified, verifyOk}],
}));
const projects = [{id: 'a', name: 'Alpha'}];
const cursor = 'next/+?&page=2 #';
const empty = {items: [], counts: {pending: 0, promoted: 0, dismissed: 0, total: 0}};

async function localized(locale: SupportedLocale) {
  const catalog = await defaultCatalogLoader.load(locale);
  const {t} = createTranslator(locale, catalog);
  const render = (node: ReactElement) => renderToStaticMarkup(h(I18nProvider, {
    initial: {choice: locale, locale, catalog, pseudo: false, loadWarning: null},
  }, node));
  return {t, fmt: getFormatter(locale), render, catalog};
}

test('worker, check and pitfall catalogs have identical keys and placeholders in all four locales', async () => {
  const keys = (catalog: CoreCatalog) => (Object.keys(catalog) as (keyof CoreCatalog)[])
    .filter(key => /^(workers|checksV1|pitfallsInbox)\./.test(key)).sort();
  function params(entry: MessageEntryAny) {
    const forms = typeof entry === 'string' ? [entry] : Object.values(entry);
    const names = new Set<string>();
    for (const form of forms) {
      assert.ok(form.trim());
      assert.doesNotMatch(form, /[\u2013\u2014]/);
      assert.doesNotMatch(form.replace(/\{\w+\}/g, ''), /[{}]/);
      for (const match of form.matchAll(/\{(\w+)\}/g)) names.add(match[1]);
    }
    return [...names].sort();
  }
  const en = await defaultCatalogLoader.load('en');
  assert.deepEqual(params(en['checksV1.truncatedNotice']), ['shown', 'total']);
  for (const locale of ['en', 'ru', 'ar', 'zh-CN'] as const) {
    const catalog = await defaultCatalogLoader.load(locale);
    assert.deepEqual(keys(catalog), keys(en), locale);
    for (const key of keys(en)) assert.deepEqual(params(catalog[key]), params(en[key]), locale + '.' + key);
  }
});

for (const locale of SUPPORTED_LOCALES) {
  test(`worker card and active monitor render roles and pinned revisions (${locale})`, async () => {
    const {t, render} = await localized(locale);
    const renderCard = (value = card) => render(h(WorkerBatchCard, {value, chatId: 'chat'}));
    const html = renderCard();
    const monitor = render(h(BatchList, {batches: [batch], busyId: null, cancel() {}, onOpenChat() {}}));
    for (const output of [html, monitor]) {
      for (const role of ['code', 'audit', 'arch'] as const) assert.ok(output.includes(t(`workers.role.${role}`)));
      assert.ok(output.includes(`status-completed" title="release · ${sha}"><bdi dir="ltr">abcd1234</bdi>`));
      assert.ok(output.includes(`status-failed" title="release · ${'ef'.repeat(20)}"><bdi dir="ltr">efefefef</bdi>`));
      assert.equal(output.split(`status-queued" title="release · ${sha}"><bdi dir="ltr">abcd1234</bdi></span>`).length - 1, 3);
      assert.equal(output.split(`status-partial" title="release · ${sha}"><bdi dir="ltr">abcd1234</bdi><span>${t('workers.revisionUnverified')}</span>`).length - 1, 2);
      assert.ok(output.includes(`status-failed" title="release · ${sha}"><bdi dir="ltr">abcd1234</bdi><span>${t('workers.revisionMutated')}</span>`));
      assert.equal(output.split(`<span>${t('workers.revisionMismatch')}</span>`).length, 2);
      assert.ok(output.includes(`status-completed">${t('workers.whitespacePass')}`));
      assert.ok(output.includes(`status-verify_failed">${t('workers.whitespaceFail')}`));
      assert.ok(output.includes(`status-partial"><bdi dir="ltr">${t('workers.checksSummary', {passed: 2, total: 3})}`));
      assert.ok(output.includes(t('workers.checksRevisionMismatch')));
      assert.ok(output.includes('WSL: Linux'));
      assert.ok(output.includes(t('taskTime.minutesOnly', {minutes: 15})));
      assert.ok(output.includes(t('workers.telemetry.sec', {s: 90})));
      assert.ok(output.includes(t('taskTime.minutesOnly', {minutes: 3})));
      assert.ok(output.includes(t('workers.configEnvCount', {count: 2})));
      assert.doesNotMatch(output, /BUILD_MODE|CACHE_MODE|hidden-setting/);
    }
    const variant = renderCard({...card, workers: [
      {...worker, checksSummary: {...checksSummary, schemaError: 'Invalid report', revisionVerified: false}},
      {...worker, workerId: 'failed', checksSummary: {...checksSummary, failed: 1, warned: 0}},
      {...worker, workerId: 'passed', checksSummary: {...checksSummary, passed: 3, warned: 0}},
    ]});
    assert.ok(variant.includes(`status-failed" title="Invalid report">${t('workers.checksSchemaError')}`));
    assert.ok(!variant.includes(t('workers.checksRevisionMismatch')));
    assert.ok(variant.includes(`status-verify_failed"><bdi dir="ltr">${t('workers.checksSummary', {passed: 2, total: 3})}`));
    assert.ok(variant.includes(`status-completed"><bdi dir="ltr">${t('workers.checksSummary', {passed: 3, total: 3})}`));
  });

  test(`host failures exclude producer passes without hiding diagnostics (${locale})`, async () => {
    const {t, fmt, render} = await localized(locale);
    for (const [index, {tone, key}] of hostFailures.entries()) {
      const html = render(h(TaskCard, {task: rejectedTasks[index]}));
      assert.ok(html.includes(`<summary>${t('taskCard.checksHeading', {passed: 0, total: 1})}</summary>`));
      assert.ok(html.includes(`task-check-pill status-pass">${t('checksV1.status.pass')}</span>`));
      assert.ok(html.includes(`task-check-pill status-${tone}">${t(key)}</span>`));
      assert.ok(html.includes(report.summary));
      assert.ok(html.includes('<table class="task-check-metrics-table"'));
      assert.ok(html.includes(fmt.number(12.25) + ' MB'));
      assert.ok(html.includes(report.artifactRefs[0].path));
    }
  });

  test(`task checks count all reports and disclose truncation (${locale})`, async () => {
    const {t, fmt, render} = await localized(locale);
    const html = render(h(TaskCard, {task: truncatedTask}));
    const heading = t('taskCard.checksHeading', {passed: fmt.number(55), total: fmt.number(56)});
    const notice = t('checksV1.truncatedNotice', {shown: fmt.number(50), total: fmt.number(56)});
    assert.ok(html.includes(`<summary>${heading}</summary>`));
    assert.ok(html.includes(`<p class="task-check-truncated" role="note">${notice}</p>`));
    assert.equal(html.match(/class="task-check-report"/g)?.length, 50);

    const meta = {total: 3, passed: 2, shown: 2, truncated: true};
    const mixed = render(h(TaskCard, {task: {...task, checkReportsMeta: meta}}));
    assert.ok(mixed.includes(`<summary>${t('taskCard.checksHeading', {passed: 3, total: 5})}</summary>`));
    assert.ok(mixed.includes(t('checksV1.truncatedNotice', {shown: 2, total: 3})));

    for (const checkReportsMeta of [
      {total: 2, passed: 1, shown: 2, truncated: false},
      {...meta, total: Infinity}, {...meta, passed: -1}, {...meta, shown: 1.5}, {...meta, truncated: 'true'},
    ]) {
      const card = render(h(TaskCard, {task: {...task, checkReportsMeta}}));
      assert.ok(card.includes(`<summary>${t('taskCard.checksHeading', {passed: 2, total: 4})}</summary>`));
      assert.doesNotMatch(card, /task-check-truncated/);
    }
  });

  test(`task checks combine legacy and structured results with inert artifacts (${locale})`, async () => {
    const {t, fmt, render} = await localized(locale);
    const html = render(h(TaskCard, {task}));
    assert.ok(html.includes(t('taskCard.checksHeading', {passed: 2, total: 4})));
    assert.doesNotMatch(html, /task-check-truncated/);
    assert.match(html, /task-checks-list.*Prepared.*Signed.*task-check-reports/);
    assert.match(html, /class="task-check-id" dir="ltr">build.output/);
    assert.match(html, /class="task-check-sha" dir="ltr"[^>]*>abcd1234/);
    assert.ok(html.includes(t('checksV1.revisionMismatch')));
    assert.ok(html.includes(t('checksV1.durationMs', {ms: 96})));
    assert.ok(html.includes(t('audit.elapsedSec', {seconds: fmt.number(1.25)})));
    assert.ok(html.includes('<p dir="auto">Measured output</p>'));
    for (const col of ['Metric', 'Value', 'Baseline', 'Delta'] as const) assert.ok(html.includes(t(`checksV1.col${col}`)));
    for (const n of [12.25, 13, -0.75]) assert.ok(html.includes(`<bdi dir="ltr">${fmt.number(n)} MB</bdi>`));
    assert.match(html, /status-info.*<bdi dir="ltr">-<\/bdi>/);
    assert.ok(html.includes(`<code dir="ltr">${report.artifactRefs[0].path}</code>`));
    for (const status of ['pass', 'warn', 'fail', 'error', 'skipped', 'inconclusive'] as const) {
      const single = render(h(TaskCard, {task: {...task, checks: [], checkReports: [{
        ...report, status, durationMs: 120000, artifactRefs: [{label: 'Untrusted', path: 'javascript:void(0)'}],
      }]}}));
      assert.ok(single.includes(`status-${status}">${t(`checksV1.status.${status}`)}`));
      assert.ok(single.includes(t('taskTime.minutesOnly', {minutes: 2})));
      assert.ok(single.includes('Untrusted'));
      assert.doesNotMatch(single, /<a\b|href=|task-checks-list/);
    }
  });

  test(`pitfalls inbox initially shows pending across projects with a manual promotion notice (${locale})`, async () => {
    const {t, render} = await localized(locale);
    const html = render(h(PitfallsInboxModal, {
      api: async () => empty, post: async () => ({}), projects, defaultProjectId: 'a', onClose() {},
    }));
    assert.match(html, /role="dialog" aria-modal="true" aria-labelledby="pitfalls-inbox-title"/);
    assert.ok(html.includes(t('pitfallsInbox.manualOnlyNotice')));
    assert.ok(html.includes(t('pitfallsInbox.title')));
    assert.ok(html.includes(`aria-pressed="true">${t('pitfallsInbox.status.pending')}`));
    assert.ok(html.includes(t('common.loading')));
    assert.match(html, /<option value="" selected="">/);
    assert.match(html, /<option value="a"[^>]*>Alpha/);
  });

  test(`pitfalls pagination hides exhausted cursors and localizes loading and retry states (${locale})`, async () => {
    const {t, render} = await localized(locale);
    const footer = (nextCursor?: string | null, loadingMore = false, loadError = false) =>
      render(h(PitfallsInboxPagination, {nextCursor, loadingMore, loadError, onLoadMore() {}}));
    for (const value of [undefined, null, '']) assert.equal(footer(value), '');
    const busy = footer(cursor, true);
    assert.match(busy, /<button type="button"[^>]*disabled/);
    assert.ok(busy.includes(t('pitfallsInbox.loadingMore')));
    const retry = footer(cursor, false, true);
    assert.ok(retry.includes(`role="alert">${t('pitfallsInbox.loadError')}`));
    assert.ok(retry.includes(t('pitfallsInbox.loadMore')));
    assert.doesNotMatch(retry, /disabled|next\//);
  });
}

async function bundleUi() {
  const {build} = await import('vite');
  const root = path.resolve(import.meta.dirname, '..');
  const ui = (file: string) => JSON.stringify(path.join(root, 'ui', file));
  const entry = '\0worker-checks-inbox-test';
  const harness = `
    import {createElement as h, useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import ${ui('base.css')};
    import ${ui('chat-markdown.css')};
    import ${ui('theme.css')};
    import ${ui('tasks-drawer.css')};
    import {I18nProvider, useI18n} from ${ui('i18n/index.ts')};
    import {WorkerBatchCard} from ${ui('worker-pool-card.tsx')};
    import {ActiveWorkersModal} from ${ui('active-workers-monitor.tsx')};
    import {TaskCard} from ${ui('task-card-compact.tsx')};
    import {ToolsModal} from ${ui('tools-modal.tsx')};
    import {PitfallsInboxButton} from ${ui('pitfalls-inbox-button.tsx')};

    async function request(path, body) {
      const {status, json} = await window.inboxRequest('/api' + path, body);
      const response = Response.json(json, {status});
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error(data.error), {status, code: data.code});
      return data;
    }
    function api(path, body) {
      const response = request(path, body);
      if (path.includes('&cursor=')) window.lastContinuation = response;
      return response;
    }
    function App({card, batch, tasks, projects}) {
      const {t} = useI18n();
      const [open, setOpen] = useState(false);
      const [monitor, setMonitor] = useState(false);
      return h('main', null,
        h('button', {onClick: () => setOpen(true)}, t('sidebar.tools')),
        h('button', {onClick: () => setMonitor(true)}, t('workers.monitor.title')),
        monitor && h(ActiveWorkersModal, {
          api: async path => {
            if (path !== '/worker-pool/active') throw new Error('Unexpected request');
            return {batches: [batch], runtime: {activeGlobalCount: 2, maxConcurrentGlobal: 4, queuedCount: 1, activeAudits: 0}};
          },
          onClose: () => setMonitor(false),
        }),
        h(ToolsModal, {open, onClose: () => setOpen(false), modelsTools: null, dataTools: null,
          projectTools: h(PitfallsInboxButton, {api, post: api, projects, defaultProjectId: 'a'})}),
        h(WorkerBatchCard, {value: card, chatId: 'chat'}),
        h('div', {className: 'task-workspace-panel', style: {maxWidth: '420px'}},
          h('div', {className: 'result-drawer-body'}, tasks.map(task => h(TaskCard, {task, key: task.id}))))
      );
    }
    window.mountUi = ({locale, catalog, ...props}) => {
      const initial = {choice: locale, locale, catalog, pseudo: false, loadWarning: null};
      createRoot(document.getElementById('root')).render(h(I18nProvider, {initial}, h(App, props)));
    };
  `;
  const result = await build({
    root, configFile: false, logLevel: 'silent',
    build: {
      write: false, minify: false, cssCodeSplit: false,
      rolldownOptions: {input: entry, output: {format: 'iife', codeSplitting: false}},
    },
    plugins: [{
      name: 'worker-checks-inbox-harness',
      resolveId: id => id === entry ? id : null,
      load: id => id === entry ? harness : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const js = bundle.output.find(file => file.type === 'chunk');
  const css = bundle.output.find(file => file.type === 'asset' && file.fileName.endsWith('.css'));
  assert.ok(js && css?.type === 'asset');
  return {js: js.code, css: String(css.source)};
}

const pitfall: PitfallInboxRecord = {
  id: 'item/1', projectId: 'a', conversationId: 'chat', taskId: 'task', sourceId: 'build', fingerprint: 'one',
  sourceKind: 'worker', sourceLabel: 'Build', text: 'Keep the manifest in sync.', occurrencesCount: 3,
  status: 'pending', kbTargetRef: null, createdAt: date, lastSeenAt: date, reviewedAt: null, reviewedBy: null,
};

async function mockInbox(page: Page) {
  const items: PitfallInboxRecord[] = [
    {...pitfall},
    {...pitfall, id: 'two', projectId: 'b&c', sourceKind: 'audit', sourceLabel: '',
      occurrencesCount: 1, text: 'review_'.repeat(28)},
  ];
  const reads: string[] = [];
  const writes: unknown[] = [];
  let release!: () => void;
  const waitForRelease = new Promise<void>(resolve => { release = resolve; });
  let gate: Promise<number> | undefined;
  function holdContinuation() {
    let finish!: (status: number) => void;
    gate = new Promise<number>(resolve => { finish = resolve; });
    return finish;
  }
  function seedPages() {
    for (let i = 2; i <= 55; i++) items.push({...pitfall, id: 'alpha-' + i, text: 'Alpha pitfall ' + i});
  }
  type Decision = {status: PitfallStatus; kbTargetRef?: string | null};
  await page.exposeFunction('inboxRequest', async (path: string, body?: Decision) => {
    const {pathname, searchParams} = new URL(path, 'https://example.invalid');
    if (!body) {
      reads.push(path);
      assert.equal(pathname, '/api/pitfalls-inbox');
      assert.equal(searchParams.get('limit'), '50');
      const projectId = searchParams.get('projectId');
      const status = searchParams.get('status');
      const scoped = items.filter(item => !projectId || projectId === item.projectId);
      const counts = {...empty.counts, total: scoped.length};
      for (const item of scoped) counts[item.status]++;
      const filtered = scoped.filter(item => status === 'all' || item.status === status);
      if (searchParams.has('cursor')) {
        assert.equal(searchParams.get('cursor'), cursor);
        const held = gate;
        gate = undefined;
        if (held && await held !== 200) return {status: 503, json: {error: 'Internal details'}};
        // Repeat the boundary row and simulate a new dismissed item between reads.
        return {status: 200, json: {
          items: filtered.slice(49), nextCursor: null,
          counts: {...counts, dismissed: counts.dismissed + 1, total: counts.total + 1},
        }};
      }
      return {status: 200, json: {
        items: filtered.slice(0, 50), counts, nextCursor: filtered.length > 50 ? cursor : null,
        projects: [{id: 'b&c', name: 'Beta'}],
      }};
    }
    writes.push({path, body});
    const item = items.find(row => pathname === '/api/pitfalls-inbox/' + encodeURIComponent(row.id) + '/resolve');
    assert.ok(item);
    if (body.kbTargetRef === 'bad-ref') {
      await waitForRelease;
      return {status: 400, json: {error: 'Invalid KB target reference', code: 'PITFALL_INVALID_KB_REF'}};
    }
    item.status = body.status;
    item.kbTargetRef = body.kbTargetRef || null;
    return {status: 200, json: {item}};
  });
  return {reads, writes, release, seedPages, holdContinuation};
}

async function assertFits(page: Page, selectors: string) {
  const widths = await page.locator('html,body,#root,' + selectors).evaluateAll(nodes =>
    nodes.map(el => ({name: el.className || el.tagName, width: el.clientWidth, overflow: el.scrollWidth - el.clientWidth})));
  assert.deepEqual(widths.filter(w => !w.width || w.overflow > 0), []);
}

const inboxSelectors = '.pitfalls-inbox-backdrop,.pitfalls-inbox-dialog,.pitfalls-inbox-head,.pitfalls-inbox-filters,' +
  '.pitfalls-inbox-segments,.pitfalls-inbox-body,.pitfalls-inbox-list,.pitfalls-inbox-item,.pitfalls-inbox-meta,' +
  '.pitfalls-inbox-actions,.pitfalls-inbox-more';

test('worker badges, structured checks and manual pitfall moderation in Chromium', async ctx => {
  const {chromium, expect} = await import('@playwright/test');
  const executablePath = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    chromium.executablePath(),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  ].find((exe): exe is string => !!exe && fs.existsSync(exe));
  assert.ok(executablePath, 'The UI tests require Chromium, Chrome or Edge');
  const {js, css} = await bundleUi();
  const browser = await chromium.launch({executablePath, headless: true});
  ctx.after(() => browser.close());

  for (const locale of SUPPORTED_LOCALES) {
    const {t, fmt, catalog} = await localized(locale);
    for (const viewport of [{width: 1440, height: 900}, {width: 360, height: 715}]) {
      await ctx.test(`${locale} ${viewport.width}x${viewport.height}`, async sub => {
        const page = await browser.newPage({viewport, timezoneId: 'UTC'});
        sub.after(() => page.close());
        page.setDefaultTimeout(5000);
        const errors: string[] = [];
        page.on('pageerror', err => errors.push(err.message));
        page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
        const {reads, writes, release, seedPages, holdContinuation} = await mockInbox(page);
        await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
        await page.addStyleTag({content: css + '\n#root {overflow-y: auto}'});
        await page.addScriptTag({content: js});
        await page.evaluate(props => (window as any).mountUi(props), {
          locale, catalog, card, batch, tasks: [task, ...rejectedTasks, truncatedTask], projects,
        });
        await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
        async function checkWorkerRows(selector: string) {
          const rows = page.locator(selector);
          await expect(rows).toHaveCount(workers.length);
          await expect(rows.first().locator('.worker-pool-role')).toHaveText(t('workers.role.code'));
          await expect(rows.first().locator('.worker-pool-revision.status-completed bdi[dir=ltr]')).toHaveText('abcd1234');
          await expect(rows.first()).toContainText(t('workers.whitespacePass'));
          await expect(rows.first()).toContainText(t('workers.checksSummary', {passed: 2, total: 3}));
          await expect(rows.nth(1).locator('.worker-pool-revision.status-failed span')).toHaveText(t('workers.revisionMismatch'));
          await expect(rows.nth(1)).toContainText(t('workers.whitespaceFail'));
          await expect(rows.nth(1)).toContainText(t('workers.checksRevisionMismatch'));
          await expect(rows.locator('.worker-pool-revision.status-queued')).toHaveText(['abcd1234', 'abcd1234', 'abcd1234']);
          await expect(rows.nth(3)).toContainText(t('workers.whitespacePass'));
          await expect(rows.nth(3)).toContainText(t('workers.checksSummary', {passed: 3, total: 3}));
          for (const index of [5, 6]) {
            await expect(rows.nth(index).locator('.worker-pool-revision.status-partial span')).toHaveText(t('workers.revisionUnverified'));
          }
          await expect(rows.last().locator('.worker-pool-revision.status-failed span')).toHaveText(t('workers.revisionMutated'));
          for (const index of [0, 1, 3]) {
            const meta = rows.nth(index).locator('.worker-pool-config-meta');
            await expect(meta).toBeVisible();
            await expect(meta).toContainText('WSL: ' + workers[index].resolvedConfig!.wslDistro);
            await expect(meta).toContainText(t('taskTime.minutesOnly', {minutes: 15}));
            await expect(meta).toContainText(t('workers.telemetry.sec', {s: 90}));
            await expect(meta).toContainText(t('taskTime.minutesOnly', {minutes: 3}));
            await expect(meta).toContainText(t('workers.configEnvCount', {count: 2}));
            assert.equal((await rows.nth(index).innerText()).match(/WSL:/g)?.length, 1);
          }
          const markup = await rows.evaluateAll(nodes => nodes.map(node => node.outerHTML).join(''));
          assert.doesNotMatch(markup, /BUILD_MODE|CACHE_MODE|hidden-setting/);
        }
        await checkWorkerRows('.worker-pool-row');
        await page.getByRole('button', {name: t('workers.monitor.title'), exact: true}).click();
        const monitor = page.getByRole('dialog', {name: t('workers.monitor.title')});
        await expect(monitor).toBeVisible();
        await checkWorkerRows('.worker-monitor-batch li');
        await assertFits(page, '.worker-monitor,.worker-monitor-body,.worker-monitor-batch,.worker-monitor-batch li,' +
          '.worker-monitor-line,.worker-monitor-meta,.worker-pool-badge,.worker-pool-config-meta');
        await page.keyboard.press('Escape');
        await expect(monitor).toBeHidden();

        const checks = page.locator('.task-checks');
        await checks.first().locator('summary').click();
        const table = checks.first().locator('.task-check-metrics-table');
        await expect(table).toBeVisible();
        await expect(table.locator('tbody tr').first().locator('td bdi[dir=ltr]')).toHaveText(
          [12.25, 13, -0.75].map(n => fmt.number(n) + ' MB'));
        await expect(table.locator('tbody tr').nth(1).locator('td')).toHaveText(['-', '-', '-']);
        await expect(checks.first().locator('.task-check-artifacts code')).toHaveText(report.artifactRefs[0].path);
        for (const [index, {tone, key}] of hostFailures.entries()) {
          const detail = checks.nth(index + 1);
          await expect(detail.locator('summary')).toHaveText(t('taskCard.checksHeading', {passed: 0, total: 1}));
          await detail.locator('summary').click();
          await expect(detail.locator('.task-check-pill.status-pass')).toHaveText(t('checksV1.status.pass'));
          await expect(detail.locator('.task-check-pill.status-' + tone)).toHaveText(t(key));
          await expect(detail.locator('.task-check-report p')).toHaveText(report.summary);
          await expect(detail.getByRole('table')).toBeVisible();
          await expect(detail.getByRole('table')).toContainText(fmt.number(12.25) + ' MB');
          await expect(detail.locator('.task-check-artifacts code')).toHaveText(report.artifactRefs[0].path);
        }
        const truncated = checks.last();
        const heading = truncated.locator('summary');
        await expect(heading).toHaveText(t('taskCard.checksHeading', {passed: fmt.number(55), total: fmt.number(56)}));
        await heading.click();
        const notice = truncated.getByRole('note');
        await expect(notice).toBeVisible();
        await expect(notice).toHaveText(t('checksV1.truncatedNotice', {shown: fmt.number(50), total: fmt.number(56)}));
        await expect(truncated.locator('.task-check-pill.status-pass')).toHaveCount(50);
        await assertFits(page, '.worker-pool-card,.worker-pool-row,.worker-pool-row-title,.worker-pool-config-meta,' +
          '.task-card,.task-checks,.task-checks > summary,.task-check-truncated,.task-check-reports,' +
          '.task-check-report,.task-check-header,.task-check-pill,' +
          '.task-check-artifacts,.task-check-metrics-scroll');

        async function openInbox() {
          await page.getByRole('button', {name: t('sidebar.tools'), exact: true}).click();
          await page.getByRole('tab', {name: t('toolsModal.projectLabel')}).click();
          await page.locator('.tools-modal-group button').filter({hasText: t('pitfallsInbox.button')}).click();
          await expect(dialog).toBeVisible();
        }
        const dialog = page.getByRole('dialog', {name: t('pitfallsInbox.title')});
        const items = dialog.locator('.pitfalls-inbox-item');
        const select = dialog.getByRole('combobox');
        const segments = dialog.locator('.pitfalls-inbox-segments button');
        const refresh = dialog.getByRole('button', {name: t('common.refresh')});
        const first = items.filter({hasText: pitfall.text});
        const input = first.getByPlaceholder(t('pitfallsInbox.kbTargetPlaceholder'));
        const promote = first.getByRole('button', {name: t('pitfallsInbox.promote')});
        const dismiss = first.getByRole('button', {name: t('pitfallsInbox.dismiss')});
        const reopen = first.getByRole('button', {name: t('pitfallsInbox.reopen')});
        await openInbox();
        await expect(items).toHaveCount(2);
        await expect(dialog).toBeFocused();
        await expect(dialog).toContainText(t('pitfallsInbox.manualOnlyNotice'));
        assert.deepEqual(reads, ['/api/pitfalls-inbox?status=pending&limit=50']);
        await expect(select).toHaveValue('');
        await expect(first).toContainText(t('pitfallsInbox.occurrences', {count: 3}));
        await expect(first).toContainText('Alpha');
        await expect(items.last()).toContainText('Beta');
        await expect(items.last()).toContainText(t('pitfallsInbox.source.audit'));
        await expect(first.locator('time')).toHaveAttribute('datetime', date);
        await expect(input).toHaveAttribute('maxlength', '256');
        await assertFits(page, inboxSelectors);
        await page.keyboard.press('Shift+Tab');
        await expect(items.last().getByRole('button').last()).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(refresh).toBeFocused();
        await refresh.click();
        await expect.poll(() => reads.length).toBe(2);

        await select.selectOption('b&c');
        await expect(items).toHaveCount(1);
        await expect(items.first()).toContainText('Beta');
        assert.equal(new URL(reads.at(-1)!, 'https://example.invalid').searchParams.get('projectId'), 'b&c');
        await select.selectOption('a');
        await expect(first).toBeVisible();
        await expect(segments.locator('bdi')).toHaveText(['1', '0', '0', '1']);
        await input.fill('bad-ref');
        await promote.click();
        await expect(dismiss).toBeDisabled();
        await expect(promote).toBeDisabled();
        release();
        await expect(first.getByRole('alert')).toHaveText('Invalid KB target reference');
        await expect(input).toHaveValue('bad-ref');
        const target = 'KB/' + 'review'.repeat(12) + '.md';
        await input.fill(target);
        await promote.click();
        await expect(dialog.getByRole('status')).toHaveText(t('pitfallsInbox.empty'));
        await expect(segments.locator('bdi')).toHaveText(['0', '1', '0', '1']);
        await segments.nth(1).click();
        await expect(first.locator('code[dir=ltr]')).toHaveText(target);
        await assertFits(page, inboxSelectors);
        await reopen.click();
        await expect(segments.locator('bdi')).toHaveText(['1', '0', '0', '1']);
        await segments.nth(0).click();
        await dismiss.click();
        await expect(segments.locator('bdi')).toHaveText(['0', '0', '1', '1']);
        await segments.nth(2).click();
        await expect(first.locator('.pitfalls-inbox-status')).toHaveText(t('pitfallsInbox.status.dismissed'));
        await reopen.click();
        await expect(segments.locator('bdi')).toHaveText(['1', '0', '0', '1']);
        await segments.nth(3).click();
        await expect(input).toBeVisible();
        assert.equal(reads.at(-1), '/api/pitfalls-inbox?status=all&projectId=a&limit=50');
        const path = '/api/pitfalls-inbox/item%2F1/resolve';
        assert.deepEqual(writes, [
          {path, body: {status: 'promoted', kbTargetRef: 'bad-ref'}},
          {path, body: {status: 'promoted', kbTargetRef: target}},
          {path, body: {status: 'pending'}}, {path, body: {status: 'dismissed'}}, {path, body: {status: 'pending'}},
        ]);
        await input.focus();
        await input.dispatchEvent('keydown', {key: 'Escape', isComposing: true});
        await expect(dialog).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await openInbox();
        await expect(items).toHaveCount(2);
        await page.mouse.click(2, 2);
        await expect(dialog).toBeHidden();

        seedPages();
        await openInbox();
        await expect(items).toHaveCount(50);
        const more = dialog.locator('.pitfalls-inbox-more');
        await expect(more).toHaveAccessibleName(t('pitfallsInbox.loadMore'));
        await page.keyboard.press('Shift+Tab');
        await expect(more).toBeFocused();
        await assertFits(page, inboxSelectors);
        const fail = holdContinuation();
        await page.keyboard.press('Enter');
        await expect(more).toBeDisabled();
        await expect(more).toHaveText(t('pitfallsInbox.loadingMore'));
        const suffix = '&cursor=' + encodeURIComponent(cursor);
        await expect.poll(() => reads.at(-1)).toBe('/api/pitfalls-inbox?status=pending&limit=50' + suffix);
        fail(503);
        await expect(dialog.getByRole('alert')).toHaveText(t('pitfallsInbox.loadError'));
        await expect(items).toHaveCount(50);
        await expect(more).toBeEnabled();
        await expect(more).toBeFocused();
        await page.keyboard.press('Space');
        await expect(items).toHaveCount(56);
        await expect(items.nth(50)).toBeFocused();
        await expect(more).toHaveCount(0);
        await expect(dialog.getByRole('alert')).toHaveCount(0);
        await expect(items.nth(1)).toContainText('Beta');
        await expect(items.last()).toContainText('Alpha pitfall 55');
        await expect(segments.locator('bdi')).toHaveText(['56', '0', '1', '57']);
        await assertFits(page, inboxSelectors);

        await select.selectOption('a');
        const alpha = '/api/pitfalls-inbox?status=pending&projectId=a&limit=50';
        await expect(items).toHaveCount(50);
        assert.equal(reads.at(-1), alpha);
        await more.click();
        await expect(items).toHaveCount(55);
        assert.equal(reads.at(-1), alpha + suffix);
        await expect(items.filter({hasText: 'Alpha pitfall 50'})).toHaveCount(1);
        await expect(items.last()).toContainText('Alpha pitfall 55');
        await segments.nth(1).click();
        await expect(dialog.getByRole('status')).toHaveText(t('pitfallsInbox.empty'));
        await expect(more).toHaveCount(0);
        assert.equal(reads.at(-1), '/api/pitfalls-inbox?status=promoted&projectId=a&limit=50');
        await segments.first().click();
        await expect(items).toHaveCount(50);
        for (const reset of ['refresh', 'project'] as const) {
          const finish = holdContinuation();
          await more.click();
          await expect(more).toBeDisabled();
          if (reset === 'refresh') await refresh.click();
          else await select.selectOption('b&c');
          await expect(dialog.locator('.pitfalls-inbox-body')).toHaveAttribute('aria-busy', 'false');
          assert.equal(reads.at(-1), reset === 'refresh' ? alpha : '/api/pitfalls-inbox?status=pending&projectId=b%26c&limit=50');
          finish(200);
          await page.evaluate(async () => {
            await (window as any).lastContinuation;
            await new Promise(requestAnimationFrame);
          });
          await expect(items).toHaveCount(reset === 'refresh' ? 50 : 1);
          if (reset === 'refresh') await expect(more).toBeEnabled();
          else await expect(items.first()).toContainText('Beta');
        }
        await expect(more).toHaveCount(0);
        await expect(segments.locator('bdi')).toHaveText(['1', '0', '0', '1']);
        assert.deepEqual(errors, []);
      });
    }
  }
});
