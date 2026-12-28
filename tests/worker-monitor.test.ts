import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {WorkerPoolService} from '../src/worker-pool.ts';
import type {
  ActiveWorkerBatch, ActiveWorkersSnapshot, WorkerBatchCardSummary, WorkerCardItemSummary, WorkerLiveTelemetry,
} from '../src/worker-pool-schema.ts';
import type {WorkerPoolSettingsSnapshot} from '../src/worker-pool-settings.ts';
import {activeWorkerRefreshOptions, BatchList} from '../ui/active-workers-monitor.tsx';
import {publishResourceChange, resourceChanged, ResourceRefresh} from '../ui/resource-refresh.ts';
import {createTranslator, defaultCatalogLoader, getFormatter, I18nProvider, SUPPORTED_LOCALES, type SupportedLocale} from '../ui/i18n/index.ts';
import {formatBatchTimeWindow, formatTelemetryAge, formatTelemetryTokens, shortBatchId, WorkerBatchCard} from '../ui/worker-pool-card.tsx';
import {formatResetCountdown, WorkerPoolSettingsModal} from '../ui/worker-pool-settings-modal.tsx';

test('active pool GET shares batch membership with the chat and exposes only display metadata', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE conversations(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const cfg = {workerPool: {enabled: true, maxConcurrentGlobal: 7}};
  const store = {db};
  const workerPool = new WorkerPoolService({store, cfg} as any);
  const ctx = {
    cfg, store, workerPool, state: {shuttingDown: false}, sidecarAudit: {activeGlobalCount: () => 2},
    projectCatalog: {value: {projects: [{id: 'p', name: 'First'}, {id: 'q', name: 'Second'}]}},
  };
  async function get(): Promise<ActiveWorkersSnapshot> {
    let json = '', status = 0, cache = '';
    const res = {
      setHeader(k: string, v: string) { if (k.toLowerCase() === 'cache-control') cache = v; },
      writeHead(code: number) { status = code; },
      end(data: string) { json = String(data); },
    };
    const url = new URL('http://127.0.0.1/api/worker-pool/active');
    assert.equal(await handleManagerWorkspaceRoute({method: 'GET'} as any, res as any, url,
      ['api', 'worker-pool', 'active'], ctx as any), true);
    assert.equal(status, 200);
    assert.equal(cache, 'no-store');
    assert.doesNotMatch(json, /private-input|prompt|goal|transcript|diffStat|request_json|never-display/);
    return JSON.parse(json);
  }
  assert.deepEqual(await get(), {
    runtime: {activeGlobalCount: 0, queuedCount: 0, pendingFinalizationsCount: 0, activeAudits: 2,
      maxConcurrentGlobal: 7, shuttingDown: false}, batches: [],
  });
  const conversation = db.prepare('INSERT INTO conversations VALUES (?, ?)');
  conversation.run('a', JSON.stringify({title: 'Chat', entity: 'Lane', prompt: 'private-input'}));
  conversation.run('b', JSON.stringify({title: 'Review'}));
  const batch = db.prepare(`INSERT INTO worker_batches
    (id, conversation_id, project_id, intent_key, request_hash, status, created_at, card_message_id)
    VALUES (?, ?, ?, ?, 'hash', ?, ?, ?)`);
  const run = db.prepare(`INSERT INTO worker_runs
    (id,batch_id,conversation_id,project_id,label,workspace_mode,base_workdir,status,request_json,created_at,
     error_message,diff_stat,transcript_attachment_id,summary,engine,profile,model)
    VALUES (?,?,?,?,?,'worktree','private-input',?,?,?,?,'private-input','private-input','private-input','codex','default','small')`);
  function add(id: string, chat: string, project: string, status: string, states: string[]) {
    const time = '2026-01-0' + id + 'T00:00:00Z';
    batch.run(id, chat, project, id, status, time, 'card-' + id);
    states.forEach((state, index) => run.run(id + index, id, chat, project, 'Build', state,
      JSON.stringify({goal: 'private-input', prompt: 'private-input', wslDistro: 'Linux'}),
      time, state === 'failed' ? 'never-display private-input' : null));
  }
  add('1', 'a', 'p', 'completed', ['completed']);
  add('2', 'a', 'p', 'running', ['running', 'queued', 'completed', 'failed', 'cancelled']);
  add('3', 'b', 'q', 'stopping', ['stopping']);
  add('4', 'a', 'p', 'completed', ['queued']); // Last batch update is still pending.
  const secret = 'sk-' + 'Z'.repeat(30);
  db.prepare('UPDATE worker_runs SET label=? WHERE id=?').run('Build ' + secret, '20');
  // Database fixtures don't spawn processes. Verify that slot accounting uses
  // the scheduler, separately from workers still being finalized in storage.
  t.mock.method(workerPool, 'getRuntimeStats', () => ({
    activeGlobalCount: 2, queuedCount: 2, pendingFinalizationsCount: 1,
    activeByProfile: {'never-display': 2}, shuttingDown: false,
  }));
  db.exec('PRAGMA query_only=ON');
  const snapshot = await get();
  assert.deepEqual(snapshot.runtime, {
    activeGlobalCount: 2, queuedCount: 2, pendingFinalizationsCount: 1,
    maxConcurrentGlobal: 7, activeAudits: 2, shuttingDown: false,
  });
  assert.ok(!JSON.stringify(snapshot).includes(secret));
  assert.deepEqual(snapshot.batches.map(b => [b.batchId, b.status, b.projectName]),
    [['4', 'running', 'First'], ['3', 'stopping', 'Second'], ['2', 'running', 'First']]);
  const b = snapshot.batches[2];
  assert.deepEqual(b.counts, {total: 5, completed: 1, running: 1, queued: 1, failed: 1, cancelled: 1});
  assert.equal(b.chatTitle, 'Chat');
  assert.equal(b.entity, 'Lane');
  assert.equal(b.workers[0].wslDistro, 'Linux');
  assert.ok(b.workers.find(w => w.status === 'failed')?.errorMessage);
  assert.deepEqual(workerPool.activeSummaryForConversation('a'), {
    batchId: '4', cardMessageId: 'card-4', startedAt: snapshot.batches[0].createdAt,
    status: 'running', total: 6, running: 1, queued: 2, completed: 1, failed: 1,
  });
  assert.equal(workerPool.activeSummaryForConversation('b')?.status, 'stopping');
  const summaries = workerPool.activeSummaries();
  assert.equal(summaries.size, 2);
  for (const chat of ['a','b']) assert.deepEqual(summaries.get(chat), workerPool.activeSummaryForConversation(chat));
  assert.equal(workerPool.activeSummaryForConversation('other'), null);
  db.exec("PRAGMA query_only=OFF; UPDATE worker_runs SET status='completed'; UPDATE worker_batches SET status='completed'");
  assert.deepEqual((await get()).batches, []);
  assert.equal(workerPool.activeSummaryForConversation('a'), null);
});

test('WorkerBatchCard displays short batch ID and localized start/finish time window across all 4 locales', async () => {
  assert.equal(shortBatchId('b8a77b67-373b-4d3f-bdc7-4e0685581cf9'), '#b8a77b67');
  assert.equal(shortBatchId('batch-42'), '#batch-42');
  assert.equal(shortBatchId('  '), '');

  const enFmt = getFormatter('en');
  const startIso = '2026-12-25T07:16:00.000Z';
  const sameMinIso = '2026-12-25T07:16:35.000Z';
  const laterIso = '2026-12-25T07:26:02.000Z';
  const nextDayIso = '2026-12-26T08:05:00.000Z';

  const runningWin = formatBatchTimeWindow(startIso, null, enFmt);
  assert.ok(runningWin);
  assert.equal(runningWin.end, null);

  const sameMinWin = formatBatchTimeWindow(startIso, sameMinIso, enFmt);
  assert.ok(sameMinWin);
  assert.equal(sameMinWin.end, null);
  assert.ok(sameMinWin.title.includes('→'));

  const finishedWin = formatBatchTimeWindow(startIso, laterIso, enFmt);
  assert.ok(finishedWin && finishedWin.end && finishedWin.start !== finishedWin.end);

  const overnightWin = formatBatchTimeWindow(startIso, nextDayIso, enFmt);
  assert.ok(overnightWin && overnightWin.end && overnightWin.start !== overnightWin.end);
  assert.ok(overnightWin.start.length > runningWin.start.length);

  assert.equal(formatBatchTimeWindow('invalid', null, enFmt), null);

  const card: WorkerBatchCardSummary = {
    version: 1,
    batchId: 'b8a77b67-373b-4d3f-bdc7-4e0685581cf9',
    wakeOn: 'all',
    status: 'partial',
    total: 2,
    completed: 1,
    running: 0,
    queued: 0,
    failed: 1,
    cancelled: 0,
    createdAt: startIso,
    finishedAt: laterIso,
    workers: [
      {
        workerId: 'w1', label: 'audit-a', workspace: 'read_only', status: 'completed',
        engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon', branch: null, commitSha: null,
        changedFilesCount: 0, scopeViolationsCount: 0, verifyOk: null, summary: 'OK',
        errorMessage: null, transcriptAttachmentId: null, startedAt: startIso, finishedAt: laterIso,
      },
      {
        workerId: 'w2', label: 'audit-b', workspace: 'read_only', status: 'timeout',
        engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon', branch: null, commitSha: null,
        changedFilesCount: 0, scopeViolationsCount: 0, verifyOk: null, summary: '',
        errorMessage: 'Timed out after 600s.', transcriptAttachmentId: null, startedAt: startIso, finishedAt: laterIso,
      },
    ],
  };

  for (const locale of SUPPORTED_LOCALES) {
    const catalog = await defaultCatalogLoader.load(locale);
    const html = renderToStaticMarkup(React.createElement(
      I18nProvider,
      {initial: {choice: locale, locale, catalog, pseudo: false, loadWarning: null}},
      React.createElement(WorkerBatchCard, {value: card, chatId: 'c1'}),
    ));
    assert.ok(html.includes('class="worker-pool-code worker-pool-batch-id"'), `${locale}: missing batch id class`);
    assert.ok(html.includes('title="b8a77b67-373b-4d3f-bdc7-4e0685581cf9"'), `${locale}: missing full batch id title`);
    assert.ok(html.includes('#b8a77b67'), `${locale}: missing short batch id`);
    assert.ok(html.includes('class="worker-pool-time"'), `${locale}: missing time window`);
    assert.ok(html.includes('class="worker-pool-time-arrow" aria-hidden="true">→</span>'), `${locale}: missing arrow`);
  }
});

async function localizedRenderer(locale: SupportedLocale) {
  const catalog = await defaultCatalogLoader.load(locale);
  const {t} = createTranslator(locale, catalog);
  const render = (node: React.ReactElement) => renderToStaticMarkup(React.createElement(
    I18nProvider, {initial: {choice: locale, locale, catalog, pseudo: false, loadWarning: null}}, node,
  ));
  return {t, fmt: getFormatter(locale), render};
}

const nowMs = Date.parse('2026-01-10T12:00:00Z');
const ago = (seconds: number) => new Date(nowMs - seconds * 1000).toISOString();

function liveBatch() {
  const resolvedConfig = {
    role: 'audit' as const, checkWhitespace: true, wslDistro: 'Linux', timeoutSeconds: 900,
    idleTimeoutSeconds: 95, toolIdleTimeoutSeconds: 180, envKeys: ['BUILD_MODE'], env: {BUILD_MODE: 'hidden-setting'},
  };
  const checksSummary = {passed: 1, total: 1, warned: 0, failed: 0, skipped: 0, revisionVerified: true, schemaError: null};
  const telemetry: WorkerLiveTelemetry = {
    phase: 'tool', lastActivityAt: ago(4), activitySeq: 13, steps: 7, toolCalls: 2, openTools: 1,
    lastTool: 'read_file', tokens: 12_400,
  };
  const worker: WorkerCardItemSummary = {
    workerId: 'running', label: 'Build', workspace: 'read_only', status: 'running', engine: 'codex',
    profile: 'default', model: 'small', branch: null, commitSha: null, changedFilesCount: 0,
    scopeViolationsCount: 0, verifyOk: null, summary: '', errorMessage: null, transcriptAttachmentId: null,
    startedAt: ago(90), finishedAt: null, telemetry,
  };
  const workers: WorkerCardItemSummary[] = [
    {...worker, role: 'audit', resolvedConfig, whitespaceOk: true, checksSummary},
    {...worker, workerId: 'stopping', status: 'stopping', telemetry: {
      ...telemetry, phase: 'thinking', lastActivityAt: ago(60), lastTool: null, tokens: null,
      steps: 0, toolCalls: 0, openTools: 0,
    }},
    {...worker, workerId: 'queued', status: 'queued', telemetry: {...telemetry, lastTool: 'queued_tool'}},
    {...worker, workerId: 'done', status: 'completed', role: 'audit', finishedAt: ago(5),
      resolvedConfig: {...resolvedConfig, wslDistro: 'CompletedLinux', timeoutSeconds: 1200},
      whitespaceOk: true, checksSummary: {...checksSummary, passed: 2, total: 2},
      telemetry: {...telemetry, lastTool: 'finished_tool'}},
    {...worker, workerId: 'no-data', telemetry: null},
  ];
  const counts = {total: workers.length, completed: 1, running: 3, queued: 1, failed: 0, cancelled: 0};
  const card: WorkerBatchCardSummary = {
    version: 1, batchId: 'batch-1', wakeOn: 'all', status: 'running', createdAt: ago(100),
    finishedAt: null, workers, ...counts,
  };
  const batch: ActiveWorkerBatch = {
    batchId: card.batchId, cardMessageId: null, conversationId: 'chat', chatTitle: 'Review',
    projectId: 'project', projectName: 'Project', entity: '', status: 'running', wakeOn: card.wakeOn,
    createdAt: card.createdAt, counts,
    workers: workers.map(w => ({...w, effort: 'high', wslDistro: null, createdAt: card.createdAt})),
  };
  return {card, batch};
}

const telemetryChange = {topics: ['workers', 'chat:c1'], ids: ['c1'], list: false, workers: true};

test('worker telemetry targets the monitor and its chat without invalidating conversation or workspace lists', () => {
  const {topics} = activeWorkerRefreshOptions;
  assert.deepEqual(topics, ['conversations', 'workspace', 'workers']);
  assert.equal(resourceChanged(telemetryChange, '', false, topics), true);
  assert.equal(resourceChanged(telemetryChange, '', false, ['conversations', 'workspace']), false);
  assert.equal(resourceChanged(telemetryChange, '', false, ['chat:c1']), true);
  assert.equal(resourceChanged({workers: true}, '', false, topics), true);
  assert.equal(resourceChanged({topics: ['workers']}, '', false, topics), true);
});

test('a workers-only SSE burst refreshes the displayed telemetry once without polling', async ctx => {
  const {render, t} = await localizedRenderer('en');
  ctx.mock.timers.enable({apis: ['Date', 'setTimeout'], now: nowMs});
  const target = new EventTarget();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {configurable: true, value: target});
  ctx.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const {batch} = liveBatch();
  batch.conversationId = 'c1';
  const reads: string[] = [];
  const refresh = new ResourceRefresh(async () => {
    reads.push(render(React.createElement(BatchList, {batches: [batch], busyId: null, cancel() {}, onOpenChat() {}})));
  }, {...activeWorkerRefreshOptions, visibility: target, visible: () => true});
  ctx.after(() => refresh.dispose());
  ctx.mock.timers.tick(0);
  await Promise.resolve();
  assert.match(reads[0], /read_file/);
  batch.workers[0].telemetry = {...batch.workers[0].telemetry!, lastTool: 'write_file', steps: 8};
  publishResourceChange(telemetryChange);
  publishResourceChange(telemetryChange);
  ctx.mock.timers.tick(999);
  assert.equal(reads.length, 1);
  ctx.mock.timers.tick(1);
  await Promise.resolve();
  assert.match(reads[1], /write_file/);
  assert.ok(reads[1].includes(t('workers.telemetry.steps', {count: 8})));
  ctx.mock.timers.tick(60_000);
  assert.equal(reads.length, 2);
});

function quotaSettings(snapshotTime = nowMs): WorkerPoolSettingsSnapshot {
  const profile = {
    id: 'main', engine: 'codex', hasLogin: true, authStatus: 'authenticated', canAttempt: true,
    local: false, label: null, model: 'small', effort: 'high',
  } as const;
  const quota = {
    plan: 'promax', state: 'low', remainingPercent: 9, resetAt: snapshotTime + 167 * 3_600_000,
    fiveHourRemainingPercent: 20, fiveHourResetAt: null, effectiveMaxConcurrent: 2,
    configuredMaxConcurrent: 6, burnRatePerHour: 2 / 3, windowResetsSoon: false,
  } as const;
  return {
    workerPool: {
      enabled: true, useEphemeralScratch: true, maxConcurrentGlobal: 12, defaultTimeoutSeconds: 900,
      idleTimeoutSeconds: 270, toolIdleTimeoutSeconds: 510, spawnJitterMinMs: 0, spawnJitterMaxMs: 0,
      profiles: {main: {enabled: true, engine: 'codex', maxConcurrent: 6, weight: 20}},
      disallowedProfiles: [],
    },
    auditMaxConcurrentGlobal: 4, configSha256: 'rev', configFileName: 'config.json', writable: true,
    writableReason: null, persistedToFile: true, diskDiffersFromLive: false, diskSettings: null,
    runtime: {
      activeGlobalCount: 0, activeByProfile: {}, activeAudits: 0, pendingFinalizationsCount: 0,
      queuedCount: 0, auditMaxConcurrentGlobal: 4, shuttingDown: false,
    },
    discoveredProfiles: [
      {...profile, quota},
      {...profile, id: 'off', quota: {
        ...quota, plan: 'plus', state: 'exhausted', remainingPercent: 0, resetAt: snapshotTime + 3_600_000,
        windowResetsSoon: true, effectiveMaxConcurrent: 6, fiveHourRemainingPercent: null, burnRatePerHour: 9,
      }},
      {...profile, id: 'legacy'},
    ],
  };
}

for (const locale of SUPPORTED_LOCALES) {
  test(`active monitor retains redacted config and checks for live and completed workers (${locale})`, async () => {
    const {render, t} = await localizedRenderer(locale);
    const {batch} = liveBatch();
    const html = render(React.createElement(BatchList, {batches: [batch], busyId: null, cancel() {}, onOpenChat() {}}));
    assert.doesNotMatch(html, /BUILD_MODE|hidden-setting/);
    const rows = html.split('<li>').slice(1);
    for (const [index, distro, minutes, count] of [[0, 'Linux', 15, 1], [3, 'CompletedLinux', 20, 2]] as const) {
      const row = rows[index];
      assert.ok(row.includes(t('workers.role.audit')));
      assert.ok(row.includes(t('workers.whitespacePass')));
      assert.ok(row.includes(t('workers.checksSummary', {passed: count, total: count})));
      assert.ok(row.includes(`WSL: ${distro}`));
      assert.ok(row.includes(t('taskTime.minutesOnly', {minutes})));
      assert.ok(row.includes(t('workers.telemetry.sec', {s: 95})));
      assert.ok(row.includes(t('taskTime.minutesOnly', {minutes: 3})));
      assert.ok(row.includes(t('workers.configEnvCount', {count: 1})));
    }
  });

  test(`live telemetry in the batch card and active worker list (${locale})`, async ctx => {
    ctx.mock.method(Date, 'now', () => nowMs);
    const i18n = await localizedRenderer(locale);
    const {t, fmt, render} = i18n;
    assert.equal(formatTelemetryTokens(null, fmt), '');
    assert.equal(formatTelemetryTokens(undefined, fmt), '');
    assert.equal(formatTelemetryTokens(0, fmt), '0');
    assert.equal(formatTelemetryTokens(850, fmt), '850');
    assert.equal(formatTelemetryTokens(1_000, fmt), '1k');
    assert.equal(formatTelemetryTokens(12_400, fmt), fmt.number(12.4) + 'k');
    assert.equal(formatTelemetryTokens(999_950, fmt), '1M');
    assert.equal(formatTelemetryTokens(1_234_567, fmt), fmt.number(1.2) + 'M');
    assert.equal(formatTelemetryAge('invalid', nowMs, i18n), null);
    assert.deepEqual(formatTelemetryAge(ago(-4), nowMs, i18n), {
      text: t('workers.telemetry.activeAgo', {age: t('workers.telemetry.sec', {s: 0})}), silent: false,
    });
    assert.equal(formatTelemetryAge(ago(59), nowMs, i18n)?.silent, false);
    assert.deepEqual(formatTelemetryAge(ago(85), nowMs, i18n), {
      text: t('workers.telemetry.silentFor', {age: t('workers.telemetry.minSec', {m: 1, s: 25})}), silent: true,
    });

    const {card, batch} = liveBatch();
    const active = t('workers.telemetry.activeAgo', {age: t('workers.telemetry.sec', {s: 4})});
    const silent = t('workers.telemetry.silentFor', {age: t('workers.telemetry.minSec', {m: 1, s: 0})});
    for (const html of [
      render(React.createElement(WorkerBatchCard, {value: card, chatId: batch.conversationId})),
      render(React.createElement(BatchList, {batches: [batch], busyId: null, cancel() {}, onOpenChat() {}})),
    ]) {
      assert.equal(html.match(/class="worker-telemetry-line"/g)?.length, 2);
      assert.ok(html.includes(t('workers.telemetry.phase.tool')));
      assert.ok(html.includes(t('workers.telemetry.phase.thinking')));
      assert.ok(html.includes('<bdi class="worker-telemetry-tool" dir="ltr">read_file</bdi>'));
      assert.ok(html.includes(t('workers.telemetry.steps', {count: 7})));
      assert.ok(!html.includes(t('workers.telemetry.steps', {count: 0})));
      assert.ok(html.includes(`<bdi dir="ltr">${t('workers.telemetry.tokens', {tokens: fmt.number(12.4) + 'k'})}</bdi>`));
      assert.ok(html.includes(`class="worker-telemetry-age">${active}</span>`));
      assert.ok(html.includes(`class="worker-telemetry-age is-silent">${silent}</span>`));
      assert.doesNotMatch(html, /queued_tool|finished_tool|workers\.telemetry\./);
    }
  });

  test(`worker settings show default wall-clock and idle limits and read-only quota details (${locale})`, async ctx => {
    ctx.mock.method(Date, 'now', () => nowMs);
    const {t, fmt, render} = await localizedRenderer(locale);
    const html = render(React.createElement(WorkerPoolSettingsModal, {
      initialSnapshot: quotaSettings(), api: async () => ({}), post: async () => ({}), onClose() {},
    }));
    const timeoutLabel = t('workerPoolSettings.defaultTimeoutSeconds');
    if (locale === 'en') {
      assert.equal(timeoutLabel, 'Default wall-clock timeout (sec)');
    } else {
      assert.ok(timeoutLabel && timeoutLabel !== 'Default wall-clock timeout (sec)');
    }
    assert.ok(html.includes(`<span>${timeoutLabel}</span><input type="number" min="60" max="3600" step="30" dir="ltr" value="900"`));
    for (const [field, min, value] of [['idleTimeoutSeconds', 30, 270], ['toolIdleTimeoutSeconds', 60, 510]] as const) {
      const label = t(`workerPoolSettings.${field}`);
      assert.ok(html.includes(`<span>${label}</span><input type="number" min="${min}" max="1800" step="30" dir="ltr" value="${value}"`));
    }
    assert.equal(html.match(/class="wp-profile-quota"/g)?.length, 2);
    assert.ok(html.includes('<bdi class="wp-profile-badge" dir="ltr">promax</bdi>'));
    const time = t('workerPoolSettings.quotaDurationDaysHours', {days: 6, hours: 23});
    const remaining = t('workerPoolSettings.quotaRemaining', {percent: 9});
    assert.ok(html.includes(`class="wp-profile-badge warn">${remaining} · ${t('workerPoolSettings.quotaResetIn', {time})}`));
    assert.ok(html.includes(`class="wp-profile-badge danger">${t('workerPoolSettings.quotaExhausted')}`));
    assert.ok(html.includes(renderToStaticMarkup(t('workerPoolSettings.quotaResetSoon'))));
    assert.ok(html.includes(`class="wp-profile-badge warn">${t('workerPoolSettings.quotaFiveHour', {percent: 20})}`));
    assert.ok(html.includes(`class="wp-profile-badge warn">${t('workerPoolSettings.quotaCapThrottled', {effective: 2, configured: 6})}`));
    const rate = t('workerPoolSettings.quotaBurnRate', {rate: fmt.number(0.67)});
    assert.ok(html.includes(`<bdi class="wp-profile-badge" dir="ltr">${rate}</bdi>`));
    assert.ok(!html.includes(t('workerPoolSettings.quotaBurnRate', {rate: 9})));
    assert.equal(formatResetCountdown(nowMs + 14 * 3_600_000, nowMs, t),
      t('workerPoolSettings.quotaResetIn', {time: t('workerPoolSettings.quotaDurationHours', {hours: 14})}));
    assert.equal(formatResetCountdown(nowMs + 35 * 60_000, nowMs, t),
      t('workerPoolSettings.quotaResetIn', {time: t('workerPoolSettings.quotaDurationMinutes', {minutes: 35})}));
    assert.equal(formatResetCountdown(nowMs, nowMs, t), t('quota.resetElapsedCompact'));
    assert.doesNotMatch(html, /workerPoolSettings\./);
  });
}

test('built worker styles wrap telemetry and quotas at 360x715 in every locale', async ctx => {
  const assets = path.join(process.env.AW_UI_CANDIDATE || 'dist', 'assets');
  if (!fs.existsSync(assets)) return ctx.skip('Built UI assets not present');
  const {chromium} = await import('@playwright/test');
  const executablePath = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    chromium.executablePath(),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  ].find((exe): exe is string => !!exe && fs.existsSync(exe));
  if (!executablePath) return ctx.skip('No Chromium browser installed');

  const css = fs.readdirSync(assets)
    .filter(name => /^(index|worker-pool-settings-modal|active-workers-monitor)-.*\.css$/.test(name))
    .map(name => fs.readFileSync(path.join(assets, name), 'utf8')).join('\n');
  const browser = await chromium.launch({executablePath, headless: true});
  ctx.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 360, height: 715}});
  const {card, batch} = liveBatch();
  const settings = quotaSettings(Date.now());
  const longLabel = 'long_identifier_'.repeat(7);
  for (const worker of [card.workers[0], batch.workers[0]]) {
    worker.telemetry = {...worker.telemetry!, lastActivityAt: new Date().toISOString(), lastTool: longLabel};
  }
  settings.discoveredProfiles[0].quota!.plan = longLabel;
  for (const locale of SUPPORTED_LOCALES) {
    const {render} = await localizedRenderer(locale);
    const workerCard = render(React.createElement(WorkerBatchCard, {value: card, chatId: batch.conversationId}));
    const list = render(React.createElement(BatchList, {batches: [batch], busyId: null, cancel() {}, onOpenChat() {}}));
    const modal = render(React.createElement(WorkerPoolSettingsModal, {
      initialSnapshot: settings, api: async () => ({}), post: async () => ({}), onClose() {},
    }));
    await page.setContent(`<!doctype html><html lang="${locale}" dir="${locale === 'ar' ? 'rtl' : 'ltr'}">
      <style>${css}</style><body>${workerCard}
      <dialog open class="worker-monitor"><div class="worker-monitor-body">${list}</div></dialog>
      ${modal}</body></html>`);
    const widths = await page.locator([
      'html', '.worker-pool-card', '.worker-pool-row', '.worker-monitor-body', '.worker-telemetry-line',
      '.worker-pool-config-meta', '.worker-monitor-line', '.worker-telemetry-tool',
      '.wp-settings-dialog', '.wp-settings-body', '.wp-profile-quota', '.wp-profile-badge',
    ].join(',')).evaluateAll(nodes => nodes.map(el => ({
      name: el.className, width: el.clientWidth, overflow: el.scrollWidth - el.clientWidth,
    })));
    assert.deepEqual(widths.filter(w => !w.width || w.overflow > 0), [], locale);
  }
});
