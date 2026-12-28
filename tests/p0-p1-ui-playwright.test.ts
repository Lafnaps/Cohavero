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
import {PitfallsInboxModal} from '../ui/pitfalls-inbox-modal.tsx';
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
  workerId: 'build', label: 'Build', workspace: 'worktree', status: 'completed', engine: 'codex',
  profile: 'default', model: 'small', branch: 'release', commitSha: sha, changedFilesCount: 1,
  scopeViolationsCount: 0, verifyOk: true, summary: 'Ready', errorMessage: null, transcriptAttachmentId: null,
  startedAt: date, finishedAt: date, role: 'code', revision, whitespaceOk: true, checksSummary, resolvedConfig: config,
};
const workers: WorkerCardItemSummary[] = [
  worker,
  {...worker, workerId: 'audit', label: 'Review', role: 'audit', status: 'failed', whitespaceOk: false,
    revision: {...revision, actualSha: 'ef'.repeat(20), verified: false}, checksSummary: {...checksSummary, revisionVerified: false}},
  {...worker, workerId: 'arch', label: 'Design', role: 'arch', status: 'queued', whitespaceOk: null,
    revision: {...revision, actualSha: null, verified: false}, checksSummary: null, resolvedConfig: null, verifyOk: null},
];
const counts = {total: 3, completed: 1, failed: 1, running: 0, queued: 1, cancelled: 0};
const card: WorkerBatchCardSummary = {
  version: 1, batchId: 'batch', wakeOn: 'all', status: 'running', workers, ...counts, createdAt: date, finishedAt: null,
};
const batch: ActiveWorkerBatch = {
  batchId: 'batch', cardMessageId: null, conversationId: 'chat', chatTitle: 'Review', projectId: 'a',
  projectName: 'Alpha', entity: '', status: 'running', wakeOn: 'all', createdAt: date, counts,
  workers: workers.map(w => ({...w, effort: 'high', wslDistro: null, createdAt: date})),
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
const projects = [{id: 'a', name: 'Alpha'}];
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
      assert.ok(output.includes(`status-queued" title="release · ${sha}"><bdi dir="ltr">abcd1234</bdi>`));
      assert.equal(output.split(`<span>${t('workers.revisionMismatch')}</span>`).length, 2);
    }
    assert.ok(html.includes(`status-completed">${t('workers.whitespacePass')}`));
    assert.ok(html.includes(`status-verify_failed">${t('workers.whitespaceFail')}`));
    assert.ok(html.includes(`status-partial"><bdi dir="ltr">${t('workers.checksSummary', {passed: 2, total: 3})}`));
    assert.ok(html.includes(t('workers.checksRevisionMismatch')));
    assert.ok(html.includes('WSL: Linux'));
    assert.ok(html.includes(t('taskTime.minutesOnly', {minutes: 15})));
    assert.ok(html.includes(t('workers.telemetry.sec', {s: 90})));
    assert.ok(html.includes(t('taskTime.minutesOnly', {minutes: 3})));
    assert.ok(html.includes(t('workers.configEnvCount', {count: 2})));
    assert.doesNotMatch(html, /BUILD_MODE|CACHE_MODE|hidden-setting/);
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

  test(`task checks combine legacy and structured results with inert artifacts (${locale})`, async () => {
    const {t, fmt, render} = await localized(locale);
    const html = render(h(TaskCard, {task}));
    assert.ok(html.includes(t('taskCard.checksHeading', {passed: 2, total: 4})));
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
    import {TaskCard} from ${ui('task-card-compact.tsx')};
    import {ToolsModal} from ${ui('tools-modal.tsx')};
    import {PitfallsInboxButton} from ${ui('pitfalls-inbox-button.tsx')};

    async function api(path, body) {
      const {status, json} = await window.inboxRequest('/api' + path, body);
      const response = Response.json(json, {status});
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error(data.error), {status, code: data.code});
      return data;
    }
    function App({card, task, projects}) {
      const {t} = useI18n();
      const [open, setOpen] = useState(false);
      return h('main', null,
        h('button', {onClick: () => setOpen(true)}, t('sidebar.tools')),
        h(ToolsModal, {open, onClose: () => setOpen(false), modelsTools: null, dataTools: null,
          projectTools: h(PitfallsInboxButton, {api, post: api, projects, defaultProjectId: 'a'})}),
        h(WorkerBatchCard, {value: card, chatId: 'chat'}),
        h('div', {className: 'task-workspace-panel', style: {maxWidth: '420px'}},
          h('div', {className: 'result-drawer-body'}, h(TaskCard, {task})))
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
      return {status: 200, json: {
        items: scoped.filter(item => status === 'all' || item.status === status), counts,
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
  return {reads, writes, release};
}

async function assertFits(page: Page, selectors: string) {
  const widths = await page.locator('html,body,#root,' + selectors).evaluateAll(nodes =>
    nodes.map(el => ({name: el.className || el.tagName, width: el.clientWidth, overflow: el.scrollWidth - el.clientWidth})));
  assert.deepEqual(widths.filter(w => !w.width || w.overflow > 0), []);
}

const inboxSelectors = '.pitfalls-inbox-backdrop,.pitfalls-inbox-dialog,.pitfalls-inbox-head,.pitfalls-inbox-filters,' +
  '.pitfalls-inbox-segments,.pitfalls-inbox-body,.pitfalls-inbox-list,.pitfalls-inbox-item,.pitfalls-inbox-meta,.pitfalls-inbox-actions';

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
        const {reads, writes, release} = await mockInbox(page);
        await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
        await page.addStyleTag({content: css + '\n#root {overflow-y: auto}'});
        await page.addScriptTag({content: js});
        await page.evaluate(props => (window as any).mountUi(props), {locale, catalog, card, task, projects});
        await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
        const rows = page.locator('.worker-pool-row');
        await expect(rows).toHaveCount(3);
        await expect(rows.first().locator('.worker-pool-role')).toHaveText(t('workers.role.code'));
        await expect(rows.first().locator('.worker-pool-revision bdi[dir=ltr]')).toHaveText('abcd1234');
        await expect(rows.first()).toContainText(t('workers.whitespacePass'));
        await expect(rows.first()).toContainText(t('workers.checksSummary', {passed: 2, total: 3}));
        await expect(rows.nth(1)).toContainText(t('workers.revisionMismatch'));
        await expect(rows.nth(1)).toContainText(t('workers.whitespaceFail'));
        await page.locator('.task-checks summary').click();
        const table = page.locator('.task-check-metrics-table');
        await expect(table).toBeVisible();
        await expect(table.locator('tbody tr').first().locator('td bdi[dir=ltr]')).toHaveText(
          [12.25, 13, -0.75].map(n => fmt.number(n) + ' MB'));
        await expect(table.locator('tbody tr').nth(1).locator('td')).toHaveText(['-', '-', '-']);
        await expect(page.locator('.task-check-artifacts code')).toHaveText(report.artifactRefs[0].path);
        await assertFits(page, '.worker-pool-card,.worker-pool-row,.worker-pool-row-title,.worker-pool-config-meta,' +
          '.task-card,.task-checks,.task-check-reports,.task-check-report,.task-check-header,.task-check-artifacts,.task-check-metrics-scroll');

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
        assert.deepEqual(errors, []);
      });
    }
  }
});
