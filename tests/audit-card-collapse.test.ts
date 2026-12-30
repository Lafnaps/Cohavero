import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {SidecarAuditCardSummary, SidecarAuditStatus} from '../src/sidecar-audit-schema.ts';
import {AuditCard, isAuditActive} from '../ui/audit-card.tsx';
import {
  I18nProvider, SUPPORTED_LOCALES, createTranslator, defaultCatalogLoader, getFormatter,
  type BootstrapLocaleState, type SupportedLocale,
} from '../ui/i18n/index.ts';

const running: SidecarAuditCardSummary = {
  version: 1,
  auditId: 'original',
  initiator: 'owner',
  round: 1,
  maxRounds: 2,
  engine: 'codex',
  profile: '.codex',
  model: 'test',
  modelLabel: 'Test',
  effort: 'high',
  goal: 'Review the patch',
  status: 'running',
  counts: {p0: 0, p1: 0, p2: 0},
  startedAt: '2026-12-29T08:00:00Z',
};

const completed: SidecarAuditCardSummary = {
  ...running,
  status: 'completed',
  verdict: 'approved',
  summary: 'Audit summary details',
  finishedAt: '2026-12-29T08:02:15Z',
};

const changes: SidecarAuditCardSummary = {
  ...completed,
  verdict: 'changes_requested',
  counts: {p0: 0, p1: 4, p2: 1},
  findings: Array.from({length: 5}, (_, i) => ({
    id: String(i),
    severity: i < 4 ? 'P1' : 'P2',
    title: `Finding number ${i}`,
    issue: 'Missing guard',
    evidence: 'Regression',
    suggestedFix: 'Add guard',
  })),
};

test('isAuditActive includes only running and stopping', () => {
  const active: Record<SidecarAuditStatus, boolean> = {
    running: true,
    stopping: true,
    completed: false,
    failed: false,
    failed_parse: false,
    cancelled: false,
    timeout: false,
  };
  for (const status of Object.keys(active) as SidecarAuditStatus[]) {
    assert.equal(isAuditActive({status}), active[status], status);
  }
});

async function localized(locale: SupportedLocale) {
  const catalog = await defaultCatalogLoader.load(locale);
  const initial: BootstrapLocaleState = {choice: locale, locale, catalog, pseudo: false, loadWarning: null};
  return {initial, t: createTranslator(locale, catalog).t, fmt: getFormatter(locale)};
}

test('AuditCard SSR opens only live audits and retains localized header badges in all four locales', async () => {
  const cards: SidecarAuditCardSummary[] = [
    running,
    {...running, status: 'stopping'},
    completed,
    changes,
    {...changes, counts: {p0: 2, p1: 4, p2: 1}},
    {...completed, verdict: 'blocked'},
    {...completed, gitDirtyChanged: true},
    ...(['failed', 'failed_parse', 'timeout', 'cancelled'] as const).map(status => ({
      ...completed, status, verdict: null, errorMessage: 'Terminal details',
    })),
  ];
  for (const locale of SUPPORTED_LOCALES) {
    const {initial, t, fmt} = await localized(locale);
    for (const value of cards) {
      const html = renderToStaticMarkup(
        h(I18nProvider, {initial}, h(AuditCard, {value, chatId: 'chat'})),
      );
      const status = value.status === 'completed' ? value.verdict : value.status;
      assert.ok(status);
      const label = `${locale} ${status}`;
      const open = value.status === 'running' || value.status === 'stopping';
      assert.deepEqual(html.match(/aria-expanded="\w+"/g), Array(2).fill(`aria-expanded="${open}"`), label);
      assert.equal(html.includes(' is-open'), open, label);
      assert.equal(html.includes('sidecar-audit-body'), open, label);
      assert.ok(html.includes('sidecar-audit-timer'), label);
      const badges = html.split('class="sidecar-audit-badges">')[1]?.split('</button>')[0];
      assert.ok(badges?.includes(t(`audit.status.${status}`)), label);
      if (!open) {
        assert.doesNotMatch(html, /sidecar-audit-(summary|findings)|Audit summary details|Finding number|Terminal details/, label);
        assert.ok(html.includes('2:15'), label);
      }
      for (const severity of ['p0', 'p1', 'p2'] as const) {
        const count = value.counts[severity];
        if (count) assert.ok(badges.includes(`>${fmt.number(count)} ${severity.toUpperCase()}</span>`), label);
      }
      assert.equal(badges.includes(t('audit.gitDirtyBadge')), Boolean(value.gitDirtyChanged), label);
    }
  }
});

async function bundleAuditCard() {
  const {build} = await import('vite');
  const root = path.resolve(import.meta.dirname, '..');
  const ui = (file: string) => JSON.stringify(path.join(root, 'ui', file));
  const entry = '\0audit-card-collapse-test';
  const harness = `
    import {createElement as h} from 'react';
    import {createRoot} from 'react-dom/client';
    import {flushSync} from 'react-dom';
    import ${ui('base.css')};
    import ${ui('theme.css')};
    import {I18nProvider} from ${ui('i18n/index.ts')};
    import {AuditCard} from ${ui('audit-card.tsx')};

    const root = createRoot(document.getElementById('root'));
    const deferredCancels = [];
    window.settleDeferredCancel = (outcome) => {
      const item = deferredCancels.shift();
      if (!item) throw new Error('No pending deferred cancel');
      if (outcome.reject) item.reject(Object.assign(new Error(outcome.reject), {uncertain: true}));
      else item.resolve(outcome.resolve);
    };
    const post = async url => {
      if (url.endsWith('/pending/cancel')) return {status: 'stopping'};
      if (url.endsWith('/deferred/cancel')) {
        return await new Promise((resolve, reject) => {
          deferredCancels.push({resolve, reject});
        });
      }
      throw Object.assign(new Error('Cancel unavailable'), {status: 503, notAccepted: true});
    };
    const onInsertFixDraft = text => document.getElementById('draft').textContent = text;
    window.mountAudit = (initial, first) => {
      window.renderAudit = value => flushSync(() => root.render(
        h(I18nProvider, {initial},
          h('main', {className: 'messages'},
            h('article', null, h(AuditCard, {value, chatId: 'chat', post, onInsertFixDraft}))))
      ));
      window.unmountAudit = () => flushSync(() => root.unmount());
      window.renderAudit(first);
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
      name: 'audit-card-collapse-harness',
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

declare function mountAudit(initial: BootstrapLocaleState, first: SidecarAuditCardSummary): void;
declare function renderAudit(value: SidecarAuditCardSummary): void;
declare function unmountAudit(): void;
declare function settleDeferredCancel(outcome: {resolve?: {status?: SidecarAuditCardSummary['status']}; reject?: string}): void;

test('Playwright Chrome: AuditCard collapses on completion, preserves manual choices and isolates audit IDs', async ctx => {
  const {chromium, expect} = await import('@playwright/test');
  const executablePath = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    chromium.executablePath(),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  ].find((exe): exe is string => typeof exe === 'string' && fs.existsSync(exe));
  assert.ok(executablePath, 'AuditCard interaction coverage requires Chrome or Chromium');
  const assets = await bundleAuditCard();
  const browser = await chromium.launch({executablePath, headless: true});
  ctx.after(() => browser.close());

  const matrix = [
    {locale: 'en', dir: 'ltr', viewport: {width: 1440, height: 900}},
    {locale: 'ru', dir: 'ltr', viewport: {width: 1440, height: 900}},
    {locale: 'ar', dir: 'rtl', viewport: {width: 360, height: 715}},
    {locale: 'zh-CN', dir: 'ltr', viewport: {width: 360, height: 715}},
  ] as const;

  for (const {locale, dir, viewport} of matrix) {
    const {initial, t, fmt} = await localized(locale);
    const page = await browser.newPage({viewport});
    try {
      await page.route('https://audit.test/', route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html lang="${locale}" dir="${dir}"><body><div id="root"></div><output id="draft"></output></body></html>`,
      }));
      let auditFetchCount = 0;
      await page.route('https://audit.test/api/conversations/chat/audits', route => {
        auditFetchCount += 1;
        return route.fulfill({
          json: {audits: [{
            id: 'refresh', status: 'completed', verdictKind: changes.verdict, countP1: 4, countP2: 1,
            verdict: {summary: 'Observed summary', findings: changes.findings}, finishedAt: changes.finishedAt,
          }]},
        });
      });
      await page.goto('https://audit.test/');
      await page.addStyleTag({content: assets.css});
      await page.addScriptTag({content: assets.js});
      await page.evaluate(args => mountAudit(args.initial, args.first), {initial, first: running});
      const update = (value: SidecarAuditCardSummary) => page.evaluate(next => renderAudit(next), value);
      const card = page.locator('.sidecar-audit-card');
      const toggle = card.locator('.sidecar-audit-toggle');
      const chevron = card.locator('.sidecar-audit-chevron-btn');
      const body = card.locator('.sidecar-audit-body');
      const cancel = card.locator('.sidecar-audit-cancel-btn');
      const checkState = card.getByRole('button', {name: t('audit.checkState')});
      const checkCard = async (value: SidecarAuditCardSummary, open: boolean) => {
        await expect(card, locale).toHaveAttribute('data-audit-id', value.auditId);
        await expect(card, locale).toHaveAttribute('data-audit-status', value.status);
        await expect(toggle, locale).toHaveAttribute('aria-expanded', String(open));
        await expect(chevron, locale).toHaveAttribute('aria-expanded', String(open));
        assert.equal(await card.evaluate(node => node.classList.contains('is-open')), open, locale);
        if (open) await expect(body, locale).toBeVisible();
        else await expect(body, locale).toHaveCount(0);
      };

      await checkCard(running, true);
      assert.equal(await card.evaluate(node => getComputedStyle(node).direction), dir, locale);
      await update(changes);
      await checkCard(changes, false);
      const badges = card.locator('.sidecar-audit-badges');
      for (const text of [t('audit.status.changes_requested'), `${fmt.number(4)} P1`, `${fmt.number(1)} P2`]) {
        await expect(badges.getByText(text, {exact: true}), locale).toBeVisible();
      }
      const overflow = await card.evaluate(node => {
        const containers = [document.documentElement, node.closest('.messages')!, node];
        return Math.max(...containers.map(el => el.scrollWidth - el.clientWidth));
      });
      assert.equal(overflow, 0, `${locale} collapsed card horizontal overflow in px`);

      await chevron.click();
      await checkCard(changes, true);
      await expect(body.locator('.sidecar-audit-finding')).toHaveCount(5);
      await update({...changes, transcriptAttachmentId: 'transcript'});
      await expect(body.getByRole('link', {name: t('audit.downloadLog')})).toHaveAttribute('href', '/api/files/transcript');
      await checkCard(changes, true);
      await body.getByRole('button', {name: t('audit.insertFixDraft')}).click();
      await expect(page.locator('#draft')).toContainText('Finding number 0');

      // Reuse the same mounted card across IDs, including two finished audits.
      const failed = {...completed, auditId: 'failed', status: 'failed', verdict: null} as const;
      await update(failed);
      await checkCard(failed, false);
      const refresh = {...running, auditId: 'refresh'};
      await update(refresh);
      await checkCard(refresh, true);

      // SplitPane checks the record while its parent still reports a running audit.
      const observed = {...changes, auditId: refresh.auditId};
      await cancel.click();
      await checkState.click();
      await checkCard(observed, false);
      await toggle.click();
      await expect(body.locator('.sidecar-audit-summary')).toHaveText('Observed summary');
      await update(observed);
      await expect(body.locator('.sidecar-audit-summary')).toHaveText('Audit summary details');
      await checkCard(observed, true);

      const next = {...running, auditId: 'next'};
      await update(next);
      await checkCard(next, true);
      await toggle.click();
      const stopping = {...next, status: 'stopping'} as const;
      await checkCard(next, false);
      await update(stopping);
      await checkCard(stopping, false);
      await expect(cancel).toBeDisabled();
      await chevron.click();
      await update({...next, status: 'cancelled'});
      await checkCard({...next, status: 'cancelled'}, false);

      // Props remain live when the observed audit is replaced. Its snapshot must be discarded.
      await update(refresh);
      await checkCard(refresh, true);
      await cancel.click();
      await checkState.click();
      await checkCard(observed, false);
      await update({...refresh, status: 'stopping'});
      await checkCard(observed, false);
      await update(next);
      await checkCard(next, true);
      await cancel.click();
      await expect(checkState).toBeVisible();
      await update(refresh);
      await checkCard(refresh, true);
      await expect(checkState).toHaveCount(0);
      await expect(cancel).toBeEnabled();
      const pending = {...running, auditId: 'pending'};
      await update(pending);
      await cancel.click();
      await checkCard({...pending, status: 'stopping'}, true);
      await expect(cancel).toBeDisabled();
      await update(next);
      await checkCard(next, true);
      await expect(cancel).toBeEnabled();
      await update(failed);
      await checkCard(failed, false);

      // R1-P2-01: A -> B -> A reuse and unmount invalidate in-flight cancel callbacks without stray refreshes.
      const deferred = {...running, auditId: 'deferred'};
      await update(deferred);
      await checkCard(deferred, true);
      await cancel.click();
      await expect(cancel).toBeDisabled();
      await update(next);
      await checkCard(next, true);
      await expect(cancel).toBeEnabled();
      await update(deferred);
      await checkCard(deferred, true);
      await expect(cancel).toBeEnabled();
      const fetchesBeforeStale = auditFetchCount;
      await page.evaluate(() => settleDeferredCancel({resolve: {status: 'completed'}}));
      await page.evaluate(() => new Promise(r => setTimeout(r, 20)));
      assert.equal(auditFetchCount, fetchesBeforeStale, `${locale} stale A->B->A cancel must not trigger refresh`);
      await checkCard(deferred, true);
      await expect(cancel).toBeEnabled();

      // Unmount during in-flight cancel must not trigger a post-unmount refresh on uncertain error.
      await cancel.click();
      await expect(cancel).toBeDisabled();
      await page.evaluate(() => unmountAudit());
      await page.evaluate(() => settleDeferredCancel({reject: 'Network timeout'}));
      await page.evaluate(() => new Promise(r => setTimeout(r, 20)));
      assert.equal(auditFetchCount, fetchesBeforeStale, `${locale} post-unmount cancel error must not trigger refresh`);
    } finally {
      await page.close();
    }
  }
});
