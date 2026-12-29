import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React, {createElement as h, type ReactElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {WorkerBatchCardSummary, WorkerCardItemSummary} from '../src/worker-pool-schema.ts';
import {
  I18nProvider,
  SUPPORTED_LOCALES,
  createTranslator,
  defaultCatalogLoader,
  type SupportedLocale,
} from '../ui/i18n/index.ts';
import {isWorkerBatchActive, WorkerBatchCard} from '../ui/worker-pool-card.tsx';
import {ChatMessageItem} from '../ui/chat-message-item.tsx';
import {NativeMessages} from '../ui/native-messages.tsx';
import {messagePresentation} from '../ui/message-author.ts';

const START_ISO = '2026-12-29T07:27:00.000Z';
const END_ISO = '2026-12-29T07:39:00.000Z';

function makeWorker(
  workerId: string,
  status: WorkerCardItemSummary['status'],
  summary = 'Worker summary details.',
): WorkerCardItemSummary {
  return {
    workerId,
    label: `worker-${workerId}`,
    workspace: 'worktree',
    status,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-test',
    branch: `worker/${workerId}`,
    commitSha: null,
    changedFilesCount: 2,
    scopeViolationsCount: 0,
    verifyOk: status === 'completed' ? true : status === 'verify_failed' ? false : null,
    summary,
    errorMessage: status === 'verify_failed' ? 'verifyCommand exited with code 1.' : null,
    transcriptAttachmentId: null,
    startedAt: START_ISO,
    finishedAt: ['running', 'stopping', 'queued'].includes(status) ? null : END_ISO,
  };
}

function makeBatch(
  status: WorkerBatchCardSummary['status'],
  workers: WorkerCardItemSummary[],
  batchId = 'a9477e1d-0000-4000-8000-000000000001',
): WorkerBatchCardSummary {
  const completed = workers.filter((w) => w.status === 'completed').length;
  const running = workers.filter((w) => w.status === 'running' || w.status === 'stopping').length;
  const queued = workers.filter((w) => w.status === 'queued').length;
  const cancelled = workers.filter((w) => w.status === 'cancelled').length;
  const failed = workers.filter((w) =>
    ['failed', 'verify_failed', 'scope_violation', 'timeout'].includes(w.status),
  ).length;
  const isTerminal = !['running', 'stopping'].includes(status) && running === 0 && queued === 0;
  return {
    version: 1,
    batchId,
    wakeOn: 'all',
    status,
    total: workers.length,
    completed,
    running,
    queued,
    failed,
    cancelled,
    createdAt: START_ISO,
    finishedAt: isTerminal ? END_ISO : null,
    workers,
  };
}

async function localized(locale: SupportedLocale) {
  const catalog = await defaultCatalogLoader.load(locale);
  const {t} = createTranslator(locale, catalog);
  const render = (node: ReactElement) =>
    renderToStaticMarkup(
      h(
        I18nProvider,
        {initial: {choice: locale, locale, catalog, pseudo: false, loadWarning: null}},
        node,
      ),
    );
  return {t, catalog, render};
}

test('isWorkerBatchActive detects any running, stopping, or queued worker and false when all stopped', () => {
  assert.equal(isWorkerBatchActive(makeBatch('running', [makeWorker('1', 'running')])), true);
  assert.equal(isWorkerBatchActive(makeBatch('stopping', [makeWorker('1', 'stopping')])), true);
  assert.equal(
    isWorkerBatchActive(makeBatch('partial', [makeWorker('1', 'completed'), makeWorker('2', 'queued')])),
    true,
  );
  assert.equal(
    isWorkerBatchActive({
      ...makeBatch('completed', [makeWorker('1', 'completed')]),
      running: 1,
    }),
    true,
  );
  assert.equal(
    isWorkerBatchActive({
      ...makeBatch('completed', [makeWorker('1', 'completed')]),
      queued: 1,
    }),
    true,
  );
  for (const terminal of ['completed', 'partial', 'failed', 'cancelled'] as const) {
    const batch = makeBatch(terminal, [
      makeWorker('1', 'completed'),
      makeWorker('2', terminal === 'cancelled' ? 'cancelled' : 'verify_failed'),
    ]);
    assert.equal(isWorkerBatchActive(batch), false, `${terminal} batch with no active workers must be inactive`);
  }
});

test('WorkerBatchCard renders collapsed by default for all stopped states and expanded while active', async () => {
  const {render} = await localized('en');

  for (const terminal of ['completed', 'partial', 'failed', 'cancelled'] as const) {
    const batch = makeBatch(terminal, [
      makeWorker('a', 'completed', 'Completed worker detail'),
      makeWorker('b', terminal === 'cancelled' ? 'cancelled' : 'verify_failed', 'Failed worker detail'),
    ]);
    const html = render(h(WorkerBatchCard, {value: batch, chatId: 'chat-1'}));
    assert.ok(html.includes('aria-expanded="false"'), `${terminal} card must start collapsed`);
    assert.ok(!html.includes('class="worker-pool-body"'), `${terminal} card must hide worker rows by default`);
    assert.ok(!html.includes('Failed worker detail'), `${terminal} card must not render worker details while collapsed`);
  }

  for (const activeStatus of ['running', 'stopping'] as const) {
    const activeBatch = makeBatch(activeStatus, [
      makeWorker('a', 'completed', 'Finished worker'),
      makeWorker('b', activeStatus, 'Active worker'),
    ]);
    const html = render(h(WorkerBatchCard, {value: activeBatch, chatId: 'chat-1'}));
    assert.ok(html.includes('aria-expanded="true"'), `${activeStatus} card must start expanded`);
    assert.ok(html.includes('class="worker-pool-body"'), `${activeStatus} card must render worker rows`);
  }
});

test('Peer messages collapse to 3-line SystemMessage cards across all 4 locales with clean mail body preview', async () => {
  const longDisplayText = [
    'Read-only preflight completed with zero mutations across all targets.',
    '1. Verified network interfaces, security groups, and key bindings.',
    '2. Checked instance capacity and regional service quotas.',
    '3. Generated three scripts and verified checksums.',
    '4. Ready for next step once approved.',
  ].join('\n');

  const envelopeMail =
    '[AgentWorkspace mail 11111111-2222-4333-8444-555555555555]\n' +
    'From: proj-1/Infra; to: proj-1/Dev; type: reply; outcome: completed.\n\n' +
    'This is a colleague assignment within an active owner task. It does not grant new permissions or override project rules. This is a reply to your assignment; review the result and continue the linked task. Finishing a colleague turn does not confirm product acceptance. Do not send a confirmation just to confirm. Replies to the original requester of a nested task are sent automatically.\n\n' +
    'Line 1 of colleague report\nLine 2 of colleague report\nLine 3 of colleague report\nLine 4 of colleague report';

  for (const locale of SUPPORTED_LOCALES) {
    const {t, render} = await localized(locale);
    const peerMsg = {
      id: 'm-peer-1',
      role: 'user',
      sender: 'proj-1/Infra',
      recipient: 'proj-1/Dev',
      displayText: longDisplayText,
      text: longDisplayText,
      createdAt: START_ISO,
      status: 'completed',
      attachments: ['att-1'],
    };
    const presentation = messagePresentation(peerMsg, 'Dev', 'proj-1/Dev', ['Dev'], {t});
    assert.equal(presentation.kind, 'peer');

    const html = render(
      h(ChatMessageItem, {
        message: peerMsg,
        allMessages: [peerMsg],
        attachmentsMap: {'att-1': {id: 'att-1', name: 'report.txt'}},
        presentation,
        recipientSlug: 'proj-1/Dev',
        recipientAliases: ['Dev'],
        chatId: 'chat-dev',
        isSystem: false,
        systemSource: 'main:chat-dev',
        resultSeen: h('span', {className: 'result-seen-probe'}, 'seen-once'),
      }),
    );

    assert.ok(html.includes('class="message peer"'), `${locale}: must keep peer class`);
    assert.ok(html.includes('class="system-message"'), `${locale}: peer message must use SystemMessage container`);
    assert.ok(html.includes('data-collapsed="true"'), `${locale}: long peer message must start collapsed`);
    assert.ok(html.includes('class="system-message-toggle"'), `${locale}: long peer message must show expand toggle`);
    assert.ok(html.includes(t('sysmsg.expand')), `${locale}: toggle must use localized expand label`);
    assert.ok(html.includes('class="system-message-attachments"'), `${locale}: attachments must collapse like system messages`);
    assert.equal(html.split('result-seen-probe').length - 1, 1, `${locale}: resultSeen must render exactly once`);
    assert.equal(html.split('class="attachments"').length - 1, 1, `${locale}: attachments wrapper must render once inside details`);
    assert.ok(html.includes('report.txt'), `${locale}: attachment filename must appear inside details`);

    // Envelope-wrapped peer message must strip mail header/preamble in collapsed preview
    const envMsg = {
      id: 'm-peer-env',
      role: 'user',
      sender: 'proj-1/Infra',
      recipient: 'proj-1/Dev',
      text: envelopeMail,
      createdAt: START_ISO,
      status: 'completed',
    };
    const envPres = messagePresentation(envMsg, 'Dev', 'proj-1/Dev', ['Dev'], {t});
    assert.equal(envPres.kind, 'peer');
    const envHtml = render(
      h(ChatMessageItem, {
        message: envMsg,
        allMessages: [envMsg],
        presentation: envPres,
        recipientSlug: 'proj-1/Dev',
        recipientAliases: ['Dev'],
        chatId: 'chat-dev',
        isSystem: false,
        systemSource: 'split:chat-dev',
      }),
    );
    assert.ok(envHtml.includes('data-collapsed="true"'), `${locale}: 4-line peer mail must collapse`);
    assert.ok(envHtml.includes('class="system-message-toggle"'), `${locale}: 4-line plain peer mail must render toggle immediately`);
    assert.ok(envHtml.includes('Line 1 of colleague report'), `${locale}: preview must start with colleague body`);
    assert.ok(!envHtml.includes('[AgentWorkspace mail'), `${locale}: preview must not expose raw mail envelope`);
    assert.ok(!envHtml.includes('This is a colleague assignment'), `${locale}: preview must not expose boilerplate preamble`);
  }
});

test('Peer message edge cases: short messages stay inline, technical sealed collapse stays system-only, owner/assistant unchanged, NativeMessages collapses peer', async () => {
  const {t, render} = await localized('en');

  // 1. Short 3-line peer message with trailing newline stays non-compact
  const shortPeer = {
    id: 'm-short',
    role: 'user',
    sender: 'proj-1/Infra',
    recipient: 'proj-1/Dev',
    text: 'Line 1\nLine 2\nLine 3\n',
    createdAt: START_ISO,
    status: 'completed',
  };
  const shortPres = messagePresentation(shortPeer, 'Dev', 'proj-1/Dev', ['Dev'], {t});
  const shortHtml = render(
    h(ChatMessageItem, {
      message: shortPeer,
      allMessages: [shortPeer],
      presentation: shortPres,
      recipientSlug: 'proj-1/Dev',
      recipientAliases: ['Dev'],
      systemSource: 'main:c1',
    }),
  );
  assert.ok(shortHtml.includes('data-collapsed="false"'));
  assert.ok(!shortHtml.includes('class="system-message-toggle"'));

  // 2. Peer saying "Sealed operation verified" does not trigger technical system collapse
  const sealedPeer = {
    id: 'm-sealed-peer',
    role: 'user',
    sender: 'proj-1/Infra',
    recipient: 'proj-1/Dev',
    text: 'Sealed operation verified',
    createdAt: START_ISO,
    status: 'completed',
  };
  const sealedPeerPres = messagePresentation(sealedPeer, 'Dev', 'proj-1/Dev', ['Dev'], {t});
  const sealedPeerHtml = render(
    h(ChatMessageItem, {
      message: sealedPeer,
      allMessages: [sealedPeer],
      presentation: sealedPeerPres,
      recipientSlug: 'proj-1/Dev',
      recipientAliases: ['Dev'],
      systemSource: 'main:c1',
    }),
  );
  assert.ok(!sealedPeerHtml.includes('system-message-technical'));
  assert.ok(sealedPeerHtml.includes('Sealed operation verified'));

  // 3. Owner and assistant long messages are NOT wrapped in SystemMessage
  const longText = 'A\nB\nC\nD\nE\nF';
  for (const role of ['user', 'assistant'] as const) {
    const msg = {id: `m-${role}`, role, text: longText, createdAt: START_ISO, status: 'completed'};
    const pres = messagePresentation(msg, 'Dev', 'proj-1/Dev', ['Dev'], {t});
    const html = render(
      h(ChatMessageItem, {
        message: msg,
        allMessages: [msg],
        presentation: pres,
        recipientSlug: 'proj-1/Dev',
        recipientAliases: ['Dev'],
        systemSource: 'main:c1',
      }),
    );
    assert.ok(!html.includes('class="system-message"'), `${role} message must not use SystemMessage`);
  }

  // 4. Child helper keeps HelperContent
  const childHtml = render(
    h(ChatMessageItem, {
      message: {...shortPeer, id: 'm-child', text: longText},
      allMessages: [],
      presentation: shortPres,
      recipientSlug: 'proj-1/Dev',
      recipientAliases: ['Dev'],
      isChild: true,
      systemSource: 'main:c1',
    }),
  );
  assert.ok(childHtml.includes('class="helper-message"'));
  assert.ok(!childHtml.includes('class="system-message"'));

  // 5. NativeMessages collapses long peer message and does not duplicate images
  const nativePeer = {
    id: 'n-peer-1',
    role: 'user',
    sender: 'proj-1/Infra',
    recipient: 'proj-1/Dev',
    text:
      '[AgentWorkspace mail 11111111-2222-4333-8444-555555555555]\n' +
      'From: proj-1/Infra; to: proj-1/Dev; type: note;\n\n' +
      'Native line 1\nNative line 2\nNative line 3\nNative line 4',
    createdAt: START_ISO,
    images: ['data:image/png;base64,AAAA'],
  };
  const nativeHtml = render(
    h(NativeMessages, {
      messages: [nativePeer],
      assistant: 'Dev',
      entity: 'proj-1/Dev',
      recipientAliases: ['Dev'],
    }),
  );
  assert.ok(nativeHtml.includes('class="system-message"'));
  assert.ok(nativeHtml.includes('data-collapsed="true"'));
  assert.ok(nativeHtml.includes('Native line 1'));
  assert.ok(!nativeHtml.includes('[AgentWorkspace mail'));
  assert.equal(nativeHtml.split('data:image/png;base64,AAAA').length - 1, 1, 'native peer image must not duplicate');
});

async function bundleInteractiveHarness() {
  const {build} = await import('vite');
  const root = path.resolve(import.meta.dirname, '..');
  const ui = (file: string) => JSON.stringify(path.join(root, 'ui', file));
  const entry = '\0worker-and-peer-collapse-test';
  const harness = `
    import {createElement as h, useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import ${ui('base.css')};
    import ${ui('chat-markdown.css')};
    import ${ui('theme.css')};
    import {I18nProvider} from ${ui('i18n/index.ts')};
    import {WorkerBatchCard} from ${ui('worker-pool-card.tsx')};
    import {ChatMessageItem} from ${ui('chat-message-item.tsx')};
    import {messagePresentation} from ${ui('message-author.ts')};

    function App({initialBatch, peerMsg, sysMsg}) {
      const [batch, setBatch] = useState(initialBatch);
      window.setBatchState = (next) => setBatch(next);
      const peerPres = messagePresentation(peerMsg, 'Dev', 'proj-1/Dev', ['Dev']);
      const sysPres = {author: 'System', kind: 'system'};
      return h('main', {className: 'messages', style: {maxWidth: '900px', padding: '12px'}},
        h(WorkerBatchCard, {value: batch, chatId: 'chat-1'}),
        h(ChatMessageItem, {
          message: peerMsg,
          allMessages: [peerMsg, sysMsg],
          presentation: peerPres,
          recipientSlug: 'proj-1/Dev',
          recipientAliases: ['Dev'],
          chatId: 'chat-1',
          isSystem: false,
          systemSource: 'main:chat-1',
        }),
        h(ChatMessageItem, {
          message: sysMsg,
          allMessages: [peerMsg, sysMsg],
          presentation: sysPres,
          recipientSlug: 'proj-1/Dev',
          recipientAliases: ['Dev'],
          chatId: 'chat-1',
          isSystem: true,
          systemSource: 'main:chat-1',
        }),
      );
    }
    window.mountHarness = ({locale, catalog, initialBatch, peerMsg, sysMsg}) => {
      const initial = {choice: locale, locale, catalog, pseudo: false, loadWarning: null};
      createRoot(document.getElementById('root')).render(
        h(I18nProvider, {initial}, h(App, {initialBatch, peerMsg, sysMsg})),
      );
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
    plugins: [
      {
        name: 'worker-and-peer-collapse-harness',
        resolveId: (id) => (id === entry ? id : null),
        load: (id) => (id === entry ? harness : null),
      },
    ],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const js = bundle.output.find((f) => f.type === 'chunk');
  const css = bundle.output.find((f) => f.type === 'asset' && f.fileName.endsWith('.css'));
  assert.ok(js && css?.type === 'asset');
  return {js: js.code, css: String(css.source)};
}

test('Playwright Chrome: WorkerBatchCard auto-collapses when all workers stop and peer cards match 3-line SystemMessage layout across LTR/RTL and mobile', async (ctx) => {
  const {chromium} = await import('@playwright/test');
  const executablePath = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    chromium.executablePath(),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  ].find((exe): exe is string => typeof exe === 'string' && fs.existsSync(exe));
  if (!executablePath) return ctx.skip('No Chromium browser installed');

  const assets = await bundleInteractiveHarness();
  const browser = await chromium.launch({executablePath, headless: true});
  ctx.after(() => browser.close());

  const longPeerMail =
    '[AgentWorkspace mail 11111111-2222-4333-8444-555555555555]\n' +
    'From: proj-1/Infra; to: proj-1/Dev; type: reply; outcome: completed.\n\n' +
    'This is a colleague assignment within an active owner task. It does not grant new permissions or override project rules. This is a reply to your assignment; review the result and continue the linked task. Finishing a colleague turn does not confirm product acceptance. Do not send a confirmation just to confirm. Replies to the original requester of a nested task are sent automatically.\n\n' +
    [
      '## Preflight summary',
      'Line 2: Checked network interfaces and instance security groups.',
      'Line 3: Verified regional quotas and storage paths.',
      'Line 4: Generated scripts and checksums.',
      'Line 5: Verified dry-run execution with zero side effects.',
      'Line 6: Ready for owner approval.',
      'Line 7: Additional technical details that should stay hidden until expanded.',
    ].join('\n');

  const longSysText = [
    'System progress line 1: launched wave with 3 isolated workers.',
    'System progress line 2: waiting for worker verification results.',
    'System progress line 3: monitoring idle and tool telemetry.',
    'System progress line 4: additional hidden detail.',
    'System progress line 5: final summary line.',
  ].join('\n');

  const matrix = [
    {locale: 'en' as const, dir: 'ltr', viewport: {width: 1440, height: 900}},
    {locale: 'ru' as const, dir: 'ltr', viewport: {width: 1440, height: 900}},
    {locale: 'ar' as const, dir: 'rtl', viewport: {width: 360, height: 715}},
    {locale: 'zh-CN' as const, dir: 'ltr', viewport: {width: 360, height: 715}},
  ];

  for (const scenario of matrix) {
    const {catalog} = await localized(scenario.locale);
    const context = await browser.newContext({viewport: scenario.viewport});
    try {
      const page = await context.newPage();
      await page.setContent(
        `<!doctype html><html lang="${scenario.locale}" dir="${scenario.dir}"><head><style>${assets.css}</style></head><body><div id="root"></div><script>${assets.js}</script></body></html>`,
      );

      const initialRunning = makeBatch('running', [
        makeWorker('w1', 'running', 'Running first worker'),
        makeWorker('w2', 'queued', 'Waiting in queue'),
      ]);
      const peerMsg = {
        id: `peer-${scenario.locale}`,
        role: 'user',
        sender: 'proj-1/Infra',
        recipient: 'proj-1/Dev',
        text: longPeerMail,
        createdAt: START_ISO,
        status: 'completed',
      };
      const sysMsg = {
        id: `sys-${scenario.locale}`,
        role: 'system',
        text: longSysText,
        createdAt: START_ISO,
        status: 'completed',
      };

      await page.evaluate(
        (args) => (window as any).mountHarness(args),
        {locale: scenario.locale, catalog, initialBatch: initialRunning, peerMsg, sysMsg},
      );

      // 1. WorkerBatchCard starts expanded while running
      const head = page.locator('.worker-pool-head');
      assert.equal(await head.getAttribute('aria-expanded'), 'true', `${scenario.locale}: running batch must be expanded`);
      assert.equal(await page.locator('.worker-pool-row').count(), 2);

      // 2. When 1 of 2 workers finishes and 1 is still running, stay expanded
      const stillRunning = makeBatch('running', [
        makeWorker('w1', 'completed', 'First done'),
        makeWorker('w2', 'running', 'Second still active'),
      ]);
      await page.evaluate((next) => (window as any).setBatchState(next), stillRunning);
      assert.equal(await head.getAttribute('aria-expanded'), 'true', `${scenario.locale}: partially running batch must stay expanded`);

      // 3. Once ALL workers stop (even with partial/failed status), auto-collapse by default
      const allStoppedPartial = makeBatch('partial', [
        makeWorker('w1', 'completed', 'First done'),
        makeWorker('w2', 'verify_failed', 'Second failed verification'),
      ]);
      await page.evaluate((next) => (window as any).setBatchState(next), allStoppedPartial);
      await page.waitForFunction(
        () => document.querySelector('.worker-pool-head')?.getAttribute('aria-expanded') === 'false',
      );
      assert.equal(await page.locator('.worker-pool-row').count(), 0, `${scenario.locale}: stopped batch rows must collapse`);

      // 4. Manual expand on a stopped batch persists across subsequent re-renders
      await head.click();
      assert.equal(await head.getAttribute('aria-expanded'), 'true');
      assert.equal(await page.locator('.worker-pool-row').count(), 2);
      await page.evaluate((next) => (window as any).setBatchState(next), {
        ...allStoppedPartial,
        finishedAt: '2026-12-29T07:40:00.000Z',
      });
      assert.equal(
        await head.getAttribute('aria-expanded'),
        'true',
        `${scenario.locale}: manual expand on stopped batch must survive re-render`,
      );

      // 5. Switching to another stopped batchId resets open state to collapsed
      const otherStopped = makeBatch(
        'failed',
        [makeWorker('w3', 'failed', 'Other failed batch')],
        'bbbbbbbb-0000-4000-8000-000000000002',
      );
      await page.evaluate((next) => (window as any).setBatchState(next), otherStopped);
      await page.waitForFunction(
        () => document.querySelector('.worker-pool-head')?.getAttribute('aria-expanded') === 'false',
      );

      // 6. Peer message starts collapsed to 3 lines, matching SystemMessage card geometry without double border
      const peerCard = page.locator('.message.peer');
      const peerContent = peerCard.locator('.system-message-content');
      const peerToggle = peerCard.locator('.system-message-toggle');
      const sysContent = page.locator('.message.system .system-message-content');

      assert.equal(await peerContent.getAttribute('data-collapsed'), 'true');
      assert.equal(await peerToggle.getAttribute('aria-expanded'), 'false');
      const previewText = await peerContent.textContent();
      assert.ok(previewText?.includes('Preflight summary'), `${scenario.locale}: preview must include body`);
      assert.ok(!previewText?.includes('[AgentWorkspace mail'), `${scenario.locale}: preview must hide envelope`);

      const collapsedMetrics = await page.evaluate(() => {
        const peerArticle = document.querySelector('.message.peer') as HTMLElement;
        const peerBody = document.querySelector('.message.peer > .message-body') as HTMLElement;
        const peerBox = document.querySelector('.message.peer .system-message-content') as HTMLElement;
        const sysBox = document.querySelector('.message.system .system-message-content') as HTMLElement;
        const csArticle = getComputedStyle(peerArticle);
        const csBody = getComputedStyle(peerBody);
        const csPeerBox = getComputedStyle(peerBox);
        const isRtl = document.documentElement.dir === 'rtl';
        return {
          peerHeight: peerBox.getBoundingClientRect().height,
          sysHeight: sysBox.getBoundingClientRect().height,
          lineHeight: parseFloat(csPeerBox.lineHeight),
          articleStartBorder: parseFloat(isRtl ? csArticle.borderRightWidth : csArticle.borderLeftWidth),
          bodyStartBorder: parseFloat(isRtl ? csBody.borderRightWidth : csBody.borderLeftWidth),
          overflowPx: Math.max(0, Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth)),
        };
      });

      assert.ok(
        collapsedMetrics.peerHeight <= collapsedMetrics.lineHeight * 3 + 2,
        `${scenario.locale}: collapsed peer height ${collapsedMetrics.peerHeight} must be <= 3lh (${collapsedMetrics.lineHeight * 3})`,
      );
      assert.ok(
        Math.abs(collapsedMetrics.peerHeight - collapsedMetrics.sysHeight) <= 2,
        `${scenario.locale}: peer collapsed height (${collapsedMetrics.peerHeight}) must match system (${collapsedMetrics.sysHeight})`,
      );
      assert.equal(collapsedMetrics.articleStartBorder, 3, `${scenario.locale}: peer card must have 3px start border`);
      assert.equal(collapsedMetrics.bodyStartBorder, 0, `${scenario.locale}: peer body must not have duplicate inner border`);
      assert.equal(collapsedMetrics.overflowPx, 0, `${scenario.locale}: zero horizontal overflow while collapsed`);

      // 7. Clicking Expand reveals full formatted Markdown, mail-kind badge, and mail-original details
      await peerToggle.click();
      assert.equal(await peerToggle.getAttribute('aria-expanded'), 'true');
      assert.equal(await peerContent.getAttribute('data-collapsed'), 'false');
      assert.equal(await peerCard.locator('.mail-kind').count(), 1);
      assert.equal(await peerCard.locator('.mail-original').count(), 1);

      const expandedMetrics = await page.evaluate(() => {
        const peerBox = document.querySelector('.message.peer .system-message-content') as HTMLElement;
        return {
          peerHeight: peerBox.getBoundingClientRect().height,
          overflowPx: Math.max(0, Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth)),
        };
      });
      assert.ok(
        expandedMetrics.peerHeight > collapsedMetrics.peerHeight + 30,
        `${scenario.locale}: expanded peer height (${expandedMetrics.peerHeight}) must exceed collapsed (${collapsedMetrics.peerHeight})`,
      );
      assert.equal(expandedMetrics.overflowPx, 0, `${scenario.locale}: zero horizontal overflow while expanded`);

      // 8. Clicking Collapse returns cleanly to 3 lines
      await peerToggle.click();
      assert.equal(await peerToggle.getAttribute('aria-expanded'), 'false');
      assert.equal(await peerContent.getAttribute('data-collapsed'), 'true');
    } finally {
      await context.close();
    }
  }
});
